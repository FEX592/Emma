import {
  CONTEXT_CATEGORIES,
  classifyTextSegment,
  extractQueryTerms,
  isProtectedCategory,
  scoreSegmentRelevance,
  splitPromptSections
} from './context-classifier.mjs';
import { ContextHierarchyStore } from './context-hierarchy.mjs';
import {
  COMPRESSION_ENGINE_RESEARCH,
  COMPRESSION_INTENSITY,
  compressContextSegment
} from './context-compression.mjs';
import { verifyContextIntegrity } from './context-integrity.mjs';
import {
  computeBudgetPlan,
  estimateMessageTokens,
  estimateToolsTokens
} from './context-budget.mjs';
import { ContextCacheManager } from './context-cache.mjs';
import {
  REASONING_PROFILES,
  ReasoningEffortController,
  normalizeReasoningProfile
} from './reasoning-effort-controller.mjs';

/**
 * Unified Context Intelligence Orchestrator for EMMA.
 *
 * Connects classification, protection invariants, 4-level hierarchical storage,
 * budget management, loss-aware compression, integrity verification,
 * provider-aware prompt caching, and adaptive outcome feedback without
 * duplicating EMMA's existing memory, task-review, or execution loops.
 */

const INTENSITY_ORDER = [
  COMPRESSION_INTENSITY.NONE,
  COMPRESSION_INTENSITY.LIGHT,
  COMPRESSION_INTENSITY.MODERATE,
  COMPRESSION_INTENSITY.AGGRESSIVE
];

function downgradeIntensity(intensity) {
  const idx = INTENSITY_ORDER.indexOf(intensity);
  return idx > 1 ? INTENSITY_ORDER[idx - 1] : COMPRESSION_INTENSITY.LIGHT;
}

export class ContextIntelligenceEngine {
  constructor({
    hierarchyStore = null,
    cacheManager = null,
    externalCompressor = null,
    rateRegulator = null,
    reasoningController = null,
    enabled = true,
    maxTaskInputTarget = null
  } = {}) {
    this.hierarchy = hierarchyStore || new ContextHierarchyStore();
    this.cache = cacheManager || new ContextCacheManager();
    this.externalCompressor = externalCompressor; // optional async hook
    this.rateRegulator = rateRegulator || null;
    this.reasoningController = reasoningController || new ReasoningEffortController({ rateRegulator: this.rateRegulator });
    this.enabled = enabled !== false;
    this.maxTaskInputTarget = maxTaskInputTarget;
    this.adaptiveBias = 0; // -1 = more conservative, 0 = default (never modifies protected policies!)
    this.metrics = {
      requestsOptimized: 0,
      tokensBeforeTotal: 0,
      tokensAfterTotal: 0,
      segmentsCompressed: 0,
      segmentsRestored: 0,
      protectedSegmentsUntouched: 0,
      sourceRecordsArchived: 0,
      totalPrepMs: 0,
      byPurpose: {},
      outcomes: { verifiedSuccess: 0, failed: 0, integrityTriggeredFallback: 0 }
    };
  }

  /**
   * Optimizes an outgoing LLM request (messages + tools) cleanly, preserving
   * every protected instruction/policy/schema/identifier and storing original
   * payloads in Level 4 before applying any loss-aware compression.
   */
  optimizeRequest({
    messages = [],
    tools = [],
    provider = '',
    endpoint = '',
    model = '',
    purpose = 'task',
    taskId = null,
    taskGoal = '',
    effort = 'medium',
    precisionSensitive = false,
    reuseExpected = true,
    forceIntensity = null,
    rateRegulator = null,
    fallbackModel = null,
    reasoningContext = null
  } = {}) {
    const startNs = process.hrtime.bigint();
    const origMessages = Array.isArray(messages) ? messages : [];
    const safeTools = Array.isArray(tools) ? tools : [];
    const activeRegulator = rateRegulator || this.rateRegulator;
    if (activeRegulator && !this.reasoningController.rateRegulator) {
      this.reasoningController.rateRegulator = activeRegulator;
    }

    const toolTokens = estimateToolsTokens(safeTools, provider);
    const inputTokensBefore = origMessages.reduce((sum, m) => sum + estimateMessageTokens(m, provider), 0) + toolTokens;

    if (!this.enabled || origMessages.length === 0) {
      const fallbackPlan = this.reasoningController.allocateForRequest({
        ...(reasoningContext || {}),
        taskId,
        goal: taskGoal || reasoningContext?.goal || '',
        purpose,
        provider,
        endpoint,
        model,
        toolCount: reasoningContext?.toolCount ?? safeTools.length,
        precisionSensitive,
        inputTokens: inputTokensBefore,
        protectedTokens: toolTokens,
        toolTokens,
        rateRegulator: activeRegulator,
        overrideProfile: reasoningContext?.overrideProfile || (reasoningContext ? null : effort)
      });
      return {
        messages: origMessages,
        tools: safeTools,
        cachePlan: null,
        budget: null,
        reasoningPlan: fallbackPlan,
        report: {
          enabled: this.enabled,
          reasoningProfile: fallbackPlan.profile,
          reasoningMode: fallbackPlan.providerMapping.mode,
          reasoningSupported: fallbackPlan.providerMapping.supported,
          inputTokensBefore,
          inputTokensAfter: inputTokensBefore,
          tokensSaved: 0,
          compressionRatio: 1,
          segmentsCompressed: 0,
          segmentsRestored: 0,
          protectedUntouched: 0,
          sourceRefs: [],
          prepMs: 0
        }
      };
    }

    // 1. Classify messages & sections and estimate protected token floor.
    let protectedTokens = toolTokens;
    let protectedUntouched = safeTools.length > 0 ? 1 : 0;
    const classifiedMessages = origMessages.map((msg, msgIdx) => {
      const role = String(msg?.role || 'user').toLowerCase();
      if (typeof msg?.content !== 'string') {
        const isProt = role === 'system' || role === 'developer';
        if (isProt) protectedTokens += estimateMessageTokens(msg, provider);
        return { msg, role, isString: false, sections: [] };
      }
      const sections = splitPromptSections(msg.content).map((sec, secIdx) => {
        const cls = classifyTextSegment(sec.text, { role, label: sec.header });
        const secTokens = Math.max(1, Math.ceil(sec.text.length / 3.9));
        if (cls.protected) protectedTokens += secTokens;
        return {
          ...sec,
          ...cls,
          index: secIdx,
          msgIdx,
          tokens: secTokens,
          alreadyCompressed: Boolean(msg?.__contextCompressed || /\[ref:ctx_[a-f0-9]{12}/.test(sec.text))
        };
      });
      return { msg, role, isString: true, sections };
    });

    // 2. Centralized budget evaluation via single authoritative registry/regulator.
    const initialEffortProfile = normalizeReasoningProfile(
      reasoningContext?.initialProfile || effort || REASONING_PROFILES.MEDIUM
    );
    const budget = computeBudgetPlan({
      provider,
      endpoint,
      model,
      purpose,
      effort: initialEffortProfile,
      totalInputTokens: inputTokensBefore,
      protectedTokens,
      toolTokens,
      maxTaskInputTarget: this.maxTaskInputTarget,
      precisionSensitive,
      rateRegulator: activeRegulator,
      fallbackModel
    });

    let effectiveIntensity = forceIntensity || budget.recommendedIntensity;
    if (!forceIntensity && this.adaptiveBias < 0 && effectiveIntensity !== COMPRESSION_INTENSITY.NONE && budget.utilizationHard < 0.85) {
      effectiveIntensity = downgradeIntensity(effectiveIntensity);
    }

    const queryText = taskGoal || origMessages.find(m => m?.role === 'user' && typeof m.content === 'string')?.content?.slice(0, 600) || '';
    const queryTerms = extractQueryTerms(queryText);

    // 3. Archive oversized non-protected source payloads into L4 + compress + verify integrity.
    let segmentsCompressed = 0;
    let segmentsRestored = 0;
    const sourceRefs = [];
    const optimizedMessages = classifiedMessages.map(entry => {
      if (!entry.isString) return entry.msg;

      const totalSections = entry.sections.length;
      const rebuiltSections = entry.sections.map((sec, idx) => {
        if (sec.protected || isProtectedCategory(sec.category)) {
          protectedUntouched += 1;
          return sec.text;
        }
        if (sec.alreadyCompressed || effectiveIntensity === COMPRESSION_INTENSITY.NONE) {
          return sec.text;
        }

        // Only archive raw L4 originals when substantial (>= 600 chars) so small snippets stay zero-overhead.
        let sourcePointer = null;
        if (sec.text.length >= 600) {
          const archived = this.hierarchy.storeSource(sec.text, {
            taskId,
            category: sec.category,
            label: sec.header
          });
          sourcePointer = archived.pointer;
          sourceRefs.push({ id: archived.id, category: sec.category, chars: archived.chars, label: sec.header });
          this.metrics.sourceRecordsArchived += archived.deduplicated ? 0 : 1;
        }

        const relevance = scoreSegmentRelevance(sec.text, queryTerms, {
          category: sec.category,
          recencyRatio: (idx + 1) / Math.max(1, totalSections)
        });
        // Protect high-relevance execution state / error traces from aggressive pruning.
        const sectionIntensity = (sec.category === CONTEXT_CATEGORIES.EXECUTION_STATE && relevance >= 0.7)
          ? COMPRESSION_INTENSITY.LIGHT
          : (precisionSensitive && effectiveIntensity === COMPRESSION_INTENSITY.AGGRESSIVE)
            ? COMPRESSION_INTENSITY.MODERATE
            : (relevance >= 0.85 && effectiveIntensity === COMPRESSION_INTENSITY.AGGRESSIVE)
              ? COMPRESSION_INTENSITY.MODERATE
              : effectiveIntensity;

        const comp = compressContextSegment(sec.text, {
          category: sec.category,
          isProtected: sec.protected,
          isCompressed: sec.alreadyCompressed,
          intensity: sectionIntensity,
          query: queryText,
          sourcePointer
        });

        if (!comp.compressed) return sec.text;

        const verification = verifyContextIntegrity(sec.text, comp.text, {
          category: sec.category,
          protected: sec.protected
        });

        if (verification.action === 'restore_original' || !verification.ok) {
          segmentsRestored += 1;
          this.metrics.outcomes.integrityTriggeredFallback += 1;
          return sec.text;
        }

        segmentsCompressed += 1;
        return comp.text;
      });

      const rebuilt = rebuiltSections.join('\n');
      if (rebuilt === entry.msg.content) return entry.msg;
      return { ...entry.msg, content: rebuilt, __contextCompressed: true };
    });

    // 4. Separate cache planning (strictly independent from compression!).
    const systemText = optimizedMessages
      .filter(m => m?.role === 'system' && typeof m.content === 'string')
      .map(m => m.content)
      .join('\n\n');

    const cachePlan = this.cache.planCache({
      provider,
      endpoint,
      model,
      systemText,
      tools: safeTools,
      purpose,
      reuseExpected,
      useLongTtl: purpose === 'task'
    });

    const inputTokensAfter = optimizedMessages.reduce((sum, m) => sum + estimateMessageTokens(m, provider), 0) + toolTokens;
    const tokensSaved = Math.max(0, inputTokensBefore - inputTokensAfter);

    // 5. Adaptive Reasoning Effort allocation coordinated against compressed context & protected floor.
    const reasoningPlan = this.reasoningController.allocateForRequest({
      ...(reasoningContext || {}),
      taskId,
      goal: taskGoal || reasoningContext?.goal || queryText,
      purpose,
      provider,
      endpoint,
      model,
      toolCount: reasoningContext?.toolCount ?? safeTools.length,
      precisionSensitive: Boolean(precisionSensitive || reasoningContext?.precisionSensitive),
      compressedSegmentsCount: segmentsCompressed,
      sourceRefsCount: sourceRefs.length,
      inputTokens: inputTokensAfter,
      protectedTokens,
      toolTokens,
      budget,
      rateRegulator: activeRegulator,
      overrideProfile: reasoningContext?.overrideProfile || null
    });

    const prepMs = Number(process.hrtime.bigint() - startNs) / 1e6;

    // 6. Update telemetry
    this.metrics.requestsOptimized += 1;
    this.metrics.tokensBeforeTotal += inputTokensBefore;
    this.metrics.tokensAfterTotal += inputTokensAfter;
    this.metrics.segmentsCompressed += segmentsCompressed;
    this.metrics.segmentsRestored += segmentsRestored;
    this.metrics.protectedSegmentsUntouched += protectedUntouched;
    this.metrics.totalPrepMs += prepMs;
    const pBucket = this.metrics.byPurpose[purpose] || { calls: 0, before: 0, after: 0, compressed: 0, restored: 0 };
    pBucket.calls += 1;
    pBucket.before += inputTokensBefore;
    pBucket.after += inputTokensAfter;
    pBucket.compressed += segmentsCompressed;
    pBucket.restored += segmentsRestored;
    this.metrics.byPurpose[purpose] = pBucket;

    return {
      messages: optimizedMessages,
      tools: safeTools,
      cachePlan,
      budget,
      reasoningPlan,
      report: {
        enabled: true,
        purpose,
        reasoningProfile: reasoningPlan.profile,
        reasoningMode: reasoningPlan.providerMapping.mode,
        reasoningSupported: reasoningPlan.providerMapping.supported,
        reasoningChanged: reasoningPlan.changed,
        reasoningChangeDirection: reasoningPlan.changeDirection,
        reasoningTokensBudget: reasoningPlan.budgetCoordination.allocatedReasoningTokens,
        capacityStatus: budget.capacityStatus,
        contextWindow: budget.contextWindow,
        effectiveBudgetWindow: budget.effectiveBudgetWindow,
        intensity: effectiveIntensity,
        inputTokensBefore,
        inputTokensAfter,
        tokensSaved,
        remainingCapacityAfter: budget.contextWindow !== null
          ? Math.max(0, budget.contextWindow - inputTokensAfter - reasoningPlan.budgetCoordination.outputReserve - (budget.separateIoLimits ? 0 : reasoningPlan.budgetCoordination.allocatedReasoningTokens))
          : null,
        requiresStagedRetrieval: inputTokensAfter > budget.hardInputLimit,
        compressionRatio: inputTokensBefore > 0 ? Number((inputTokensAfter / inputTokensBefore).toFixed(3)) : 1,
        segmentsCompressed,
        segmentsRestored,
        protectedUntouched,
        sourceRefs,
        warnings: budget.warnings,
        prepMs: Number(prepMs.toFixed(2))
      }
    };
  }

  /**
   * Progressive retrieval hook: fetches unmodified Level 4 source records.
   */
  retrieveSource(id, options = {}) {
    return this.hierarchy.retrieve(id, options);
  }

  searchSources(options = {}) {
    return this.hierarchy.search(options);
  }

  requestReasoningEscalation(options = {}) {
    return this.reasoningController.requestEscalation(options);
  }

  markVerificationOutcome(options = {}) {
    return this.reasoningController.markVerificationOutcome(options);
  }

  recordReasoningStepTelemetry(options = {}) {
    return this.reasoningController.recordStepTelemetry(options);
  }

  recordProviderUsage(args = {}) {
    return this.cache.recordUsage(args);
  }

  /**
   * Adaptive outcome feedback: adjusts compression intensity conservatively
   * if tasks struggle, while NEVER modifying protected instructions, security
   * policies, or permission boundaries, and calibrates reasoning efficiency.
   */
  recordTaskOutcome({
    success = false,
    verified = false,
    hadIntegrityFallback = false,
    taskId = null,
    goal = '',
    purpose = 'task',
    profile = null,
    decisionAccurate = null,
    toolSelectedCorrectly = null,
    failureRecovered = false,
    steps = 1,
    totalTokens = 0,
    reasoningTokens = 0,
    latencyMs = 0
  } = {}) {
    if (success && verified) {
      this.metrics.outcomes.verifiedSuccess += 1;
      if (this.adaptiveBias < 0 && this.metrics.outcomes.verifiedSuccess >= 3) {
        this.adaptiveBias = 0;
      }
    } else if (!success || hadIntegrityFallback) {
      this.metrics.outcomes.failed += 1;
      this.adaptiveBias = -1; // Become more conservative on compression
    }
    try {
      return this.reasoningController.recordTaskOutcome({
        taskId,
        goal,
        purpose,
        profile,
        decisionAccurate: decisionAccurate ?? (success && verified),
        completed: Boolean(success),
        toolSelectedCorrectly: toolSelectedCorrectly ?? Boolean(success),
        verificationPassed: Boolean(verified),
        failureRecovered: Boolean(failureRecovered),
        steps,
        totalTokens,
        reasoningTokens,
        latencyMs
      });
    } catch {
      return null;
    }
  }

  getMetrics() {
    const savedTotal = Math.max(0, this.metrics.tokensBeforeTotal - this.metrics.tokensAfterTotal);
    return {
      ...this.metrics,
      tokensSavedTotal: savedTotal,
      overallCompressionRatio: this.metrics.tokensBeforeTotal > 0
        ? Number((this.metrics.tokensAfterTotal / this.metrics.tokensBeforeTotal).toFixed(3))
        : 1,
      avgPrepMs: this.metrics.requestsOptimized > 0
        ? Number((this.metrics.totalPrepMs / this.metrics.requestsOptimized).toFixed(2))
        : 0,
      adaptiveBias: this.adaptiveBias,
      hierarchy: this.hierarchy.getStats(),
      cache: this.cache.getMetrics(),
      reasoningController: this.reasoningController.getTelemetry(),
      research: COMPRESSION_ENGINE_RESEARCH
    };
  }
}

let DEFAULT_CONTEXT_ENGINE = null;
export function getDefaultContextIntelligence() {
  if (!DEFAULT_CONTEXT_ENGINE) {
    DEFAULT_CONTEXT_ENGINE = new ContextIntelligenceEngine();
  }
  return DEFAULT_CONTEXT_ENGINE;
}
