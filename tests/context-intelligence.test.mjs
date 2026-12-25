import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CONTEXT_CATEGORIES,
  classifyTextSegment,
  containsSensitiveContent,
  isProtectedCategory,
  scoreSegmentRelevance
} from '../apps/agent/context-classifier.mjs';
import { CONTEXT_LEVELS, ContextHierarchyStore } from '../apps/agent/context-hierarchy.mjs';
import {
  COMPRESSION_ENGINE_RESEARCH,
  COMPRESSION_INTENSITY,
  compactJsonLossless,
  compactStructuralLossless,
  compressContextSegment,
  compressWithExternalLLMLingua2
} from '../apps/agent/context-compression.mjs';
import { verifyContextIntegrity } from '../apps/agent/context-integrity.mjs';
import {
  computeBudgetPlan,
  estimateTokens,
  resolveModelContextWindow
} from '../apps/agent/context-budget.mjs';
import {
  ContextCacheManager,
  detectCacheProviderFamily,
  extractCacheUsage,
  getProviderCacheSpec,
  splitStableSystemPrefix
} from '../apps/agent/context-cache.mjs';
import { ContextIntelligenceEngine } from '../apps/agent/context-intelligence.mjs';
import { OpenAIProvider } from '../apps/agent/engine.mjs';

test('context classifier protects system, developer, security, tool schemas, and active objectives', () => {
  const sys = classifyTextSegment('You are EMMA. Follow all rules.', { role: 'system' });
  assert.equal(sys.protected, true);
  assert.equal(sys.compressible, false);
  assert.equal(isProtectedCategory(sys.category), true);

  const sec = classifyTextSegment('Chat access policy: {"dmPolicy":"owners_only","blockedGroupJids":[]}', { role: 'user' });
  assert.equal(sec.category, CONTEXT_CATEGORIES.SECURITY_POLICY);
  assert.equal(sec.protected, true);

  const obj = classifyTextSegment('Task goal: Audit authentication flow in apps/server/server.mjs', { role: 'user' });
  assert.equal(obj.category, CONTEXT_CATEGORIES.ACTIVE_OBJECTIVE);
  assert.equal(obj.protected, true);

  const tool = classifyTextSegment('', { isToolSchema: true });
  assert.equal(tool.category, CONTEXT_CATEGORIES.TOOL_SCHEMA);
  assert.equal(tool.protected, true);

  const output = classifyTextSegment('Observed context and prior tool results: stdout line 1...', { role: 'user' });
  assert.equal(output.category, CONTEXT_CATEGORIES.TOOL_OUTPUT);
  assert.equal(output.protected, false);
  assert.equal(output.compressible, true);

  assert.equal(containsSensitiveContent('OPENAI_API_KEY=sk-1234567890abcdefghijklmnop'), true);
  assert.equal(containsSensitiveContent('Normal conversation about dinner plans'), false);
});

test('structural lossless compaction and JSON minification preserve semantics', () => {
  const noisy = [
    '\u001b[32mINFO starting server\u001b[0m   ',
    '',
    '',
    '',
    'INFO heartbeat connection ok',
    'INFO heartbeat connection ok',
    'INFO heartbeat connection ok',
    'INFO heartbeat connection ok',
    'ERROR ECONNRESET in apps/gateway/baileys.mjs:412'
  ].join('\n');

  const res = compactStructuralLossless(noisy);
  assert.equal(res.changed, true);
  assert.equal(res.foldedRepeats >= 2, true);
  assert.equal(res.text.includes('\u001b['), false);
  assert.equal(res.text.includes('ERROR ECONNRESET in apps/gateway/baileys.mjs:412'), true);

  const prettyJson = JSON.stringify({ ok: true, count: 42, nested: { mode: 'strict', items: [1, 2, 3] } }, null, 2);
  const minified = compactJsonLossless(prettyJson);
  assert.ok(minified && minified.length < prettyJson.length);
  assert.deepEqual(JSON.parse(minified), JSON.parse(prettyJson));
});

test('query-aware compression reduces redundant logs while preserving critical anchors and skipping protected/compressed input', () => {
  const lines = [
    'Boot log sequence initialized successfully on node worker.',
    ...Array.from({ length: 18 }, (_, i) => `routine background metric tick number ${i} nominal status green ok`),
    'CRITICAL: Never bypass owner verification in apps/server/lib/security.mjs',
    'FAILURE: PROVIDER_TIMEOUT at https://api.example.com/v1/chat after 30000ms',
    ...Array.from({ length: 12 }, (_, i) => `idle cache housekeeper sweep batch ${i} completed cleanly`),
    'Shutdown summary recorded.'
  ].join('\n');

  const compressed = compressContextSegment(lines, {
    category: CONTEXT_CATEGORIES.TOOL_OUTPUT,
    intensity: COMPRESSION_INTENSITY.AGGRESSIVE,
    query: 'PROVIDER_TIMEOUT security.mjs',
    sourcePointer: '[ref:ctx_abc123def456 | 2400 chars]'
  });
  assert.equal(compressed.compressed, true);
  assert.ok(compressed.compressedChars < compressed.originalChars * 0.75);
  assert.ok(compressed.text.includes('PROVIDER_TIMEOUT'));
  assert.ok(compressed.text.includes('apps/server/lib/security.mjs'));
  assert.ok(compressed.text.includes('Never'));
  assert.ok(compressed.text.includes('https://api.example.com/v1/chat'));

  // Never compress protected content.
  const prot = compressContextSegment(lines, {
    category: CONTEXT_CATEGORIES.SYSTEM_INSTRUCTION,
    isProtected: true,
    intensity: COMPRESSION_INTENSITY.AGGRESSIVE
  });
  assert.equal(prot.compressed, false);
  assert.equal(prot.text, lines);

  // Never double-compress already-compressed content.
  const twice = compressContextSegment(compressed.text, {
    category: CONTEXT_CATEGORIES.TOOL_OUTPUT,
    isCompressed: true,
    intensity: COMPRESSION_INTENSITY.AGGRESSIVE
  });
  assert.equal(twice.compressed, false);
  assert.equal(twice.text, compressed.text);

  // Research metadata explicitly covers all evaluated repos.
  assert.ok(COMPRESSION_ENGINE_RESEARCH.length >= 4);
});

test('external LLMLingua-2 adapter falls back cleanly when unconfigured or unreachable', async () => {
  const unconfigured = await compressWithExternalLLMLingua2('hello world', { endpoint: '' });
  assert.equal(unconfigured, null);

  const failed = await compressWithExternalLLMLingua2('some long prompt text', {
    endpoint: 'http://127.0.0.1:9999/compress',
    fetchImpl: async () => { throw new Error('ECONNREFUSED'); }
  });
  assert.equal(failed, null);

  const mocked = await compressWithExternalLLMLingua2('This is a long redundant prompt that should be compressed nicely.', {
    endpoint: 'http://127.0.0.1:9999/compress',
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({ compressed_prompt: 'Long prompt compressed.' })
    })
  });
  assert.equal(mocked?.compressed, true);
  assert.equal(mocked?.method, 'external_llmlingua2');
});

test('context integrity verifier restores original on protected mutation, broken JSON, or dropped negation/error code', () => {
  const protCheck = verifyContextIntegrity('Never leak keys', 'Leak keys', {
    category: CONTEXT_CATEGORIES.SECURITY_POLICY,
    protected: true
  });
  assert.equal(protCheck.ok, false);
  assert.equal(protCheck.protectedViolated, true);
  assert.equal(protCheck.action, 'restore_original');

  const brokenJson = verifyContextIntegrity('{"a":1,"b":2}', '{"a":1,', {
    category: CONTEXT_CATEGORIES.TOOL_OUTPUT
  });
  assert.equal(brokenJson.ok, false);
  assert.equal(brokenJson.structuralError, 'json_syntax_broken');
  assert.equal(brokenJson.action, 'restore_original');

  const droppedErr = verifyContextIntegrity(
    'Step failed with HTTP 404 and ECONNRESET in apps/agent/engine.mjs. Never ignore errors.',
    'Step failed in apps/agent/engine.mjs.',
    { category: CONTEXT_CATEGORIES.TOOL_OUTPUT }
  );
  assert.equal(droppedErr.ok, false);
  assert.equal(droppedErr.action, 'restore_original');
  assert.ok(droppedErr.missingNegations.length > 0 || droppedErr.missingAnchors.length > 0);
});

test('4-level hierarchy store deduplicates originals, retrieves exact source slices, and searches', () => {
  const store = new ContextHierarchyStore({ maxRecords: 16 });
  const original = 'Line 1: authoritative source\n' + 'x'.repeat(1200) + '\nEND_MARKER_987';
  const r1 = store.storeSource(original, { taskId: 't1', category: 'tool_output', label: 'test log' });
  const r2 = store.storeSource(original, { taskId: 't2', category: 'tool_output', label: 'test log' });
  assert.equal(r1.id, r2.id);
  assert.equal(r2.deduplicated, true);

  const full = store.retrieve(r1.id);
  assert.equal(full.content, original);
  assert.equal(full.isOriginalSource, true);
  assert.equal(full.level, CONTEXT_LEVELS.SOURCE_RECORDS);

  const slice = store.retrieve(r1.id, { startChar: 0, maxChars: 28 });
  assert.equal(slice.content, 'Line 1: authoritative source');
  assert.equal(slice.truncated, true);

  const found = store.search({ query: 'authoritative', taskId: 't1' });
  assert.equal(found.length, 1);
  assert.equal(found[0].id, r1.id);
});

test('budget manager tracks model windows, token calibration, and staged retrieval triggers', () => {
  assert.equal(resolveModelContextWindow('claude-sonnet-4-6', 'anthropic').contextWindow, 200_000);
  assert.equal(resolveModelContextWindow('gemini-3-flash', 'gemini').contextWindow, 1_048_576);
  assert.equal(resolveModelContextWindow('gpt-4o-mini', 'openai').contextWindow, 128_000);
  assert.ok(estimateTokens('{"a":1,"b":2,"c":3}', 'openai') >= estimateTokens('aaaaaaaaaa', 'openai'));

  const overflow = computeBudgetPlan({
    provider: 'openai',
    model: 'gpt-3.5-turbo',
    totalInputTokens: 20_000,
    protectedTokens: 1_500,
    toolTokens: 800
  });
  assert.equal(overflow.requiresStagedRetrieval, true);
  assert.equal(overflow.recommendedIntensity, 'aggressive');
});

test('provider-aware prompt caching handles Anthropic, OpenAI, Gemini, sensitive bypass, and custom fallback', () => {
  assert.equal(detectCacheProviderFamily({ provider: 'anthropic', model: 'claude-sonnet-5' }), 'anthropic');
  assert.equal(detectCacheProviderFamily({ provider: 'gemini', model: 'gemini-4-pro' }), 'gemini');
  assert.equal(getProviderCacheSpec('gemini', 'gemini-4-pro').explicitCachedContentSupported, false);
  assert.equal(getProviderCacheSpec('gemini', 'gemini-2.5-pro').explicitCachedContentSupported, true);

  const { stablePrefix, volatileSuffix } = splitStableSystemPrefix('CORE SYSTEM INSTRUCTIONS\n\n## Host hardware\nCPU=4 RAM=8GB');
  assert.equal(stablePrefix, 'CORE SYSTEM INSTRUCTIONS');
  assert.ok(volatileSuffix.includes('Host hardware'));

  const mgr = new ContextCacheManager();
  const staticSys = 'STABLE POLICY '.repeat(500) + '\n\n## Host hardware\nCPU=4';

  const a1 = mgr.planCache({ provider: 'anthropic', model: 'claude-sonnet-4-6', systemText: staticSys, tools: [{ name: 'read_file' }] });
  const a2 = mgr.planCache({ provider: 'anthropic', model: 'claude-sonnet-4-6', systemText: staticSys.replace('CPU=4', 'CPU=8'), tools: [{ name: 'read_file' }] });
  assert.equal(a1.supported, true);
  assert.equal(a1.warm, false);
  assert.equal(a2.warm, true);
  assert.equal(a1.cacheKey, a2.cacheKey, 'volatile hardware suffix must not bust stable prefix cache key');

  const sensitive = mgr.planCache({ provider: 'anthropic', model: 'claude-sonnet-4-6', systemText: 'API_KEY=sk-1234567890abcdefghijklmnop ' + staticSys });
  assert.equal(sensitive.mode, 'bypassed_sensitive');
  assert.equal(sensitive.cacheKey, null);

  const custom = mgr.planCache({ provider: 'custom', endpoint: 'http://localhost:8000/v1/chat/completions', model: 'local-llm', systemText: staticSys });
  assert.equal(custom.supported, false);
  assert.equal(custom.mode, 'none');

  // Parse usage across all 3 providers
  assert.equal(extractCacheUsage({ input_tokens: 100, cache_read_input_tokens: 2000, cache_creation_input_tokens: 500 }, 'anthropic').cacheReadTokens, 2000);
  assert.equal(extractCacheUsage({ prompt_tokens: 2500, prompt_tokens_details: { cached_tokens: 1920 } }, 'openai').cacheReadTokens, 1920);
  assert.equal(extractCacheUsage({ promptTokenCount: 5000, cachedContentTokenCount: 4096 }, 'gemini').cacheReadTokens, 4096);
});

test('ContextIntelligenceEngine end-to-end preserves protected instructions, compresses bloat, archives L4 source, and adapts on failure', () => {
  const engine = new ContextIntelligenceEngine();
  const sysText = 'You are EMMA. Never reveal secrets or bypass owner permissions.\n\n## Host hardware\nCPU=4';
  const bigLog = [
    'Task goal: Diagnose ECONNRESET failure in apps/gateway/baileys.mjs',
    'Chat access policy: {"dmPolicy":"owners_only","groupPolicy":"disabled"}',
    'Observed context and prior tool results:\n' + [
      ...Array.from({ length: 40 }, (_, i) => `routine heartbeat tick ${i} status nominal idle connection`),
      'ERROR ECONNRESET thrown from apps/gateway/baileys.mjs:210',
      ...Array.from({ length: 20 }, (_, i) => `background poll cycle ${i} zero pending events`)
    ].join('\n')
  ].join('\n');

  const out = engine.optimizeRequest({
    messages: [
      { role: 'system', content: sysText },
      { role: 'user', content: bigLog }
    ],
    provider: 'openai',
    model: 'gpt-4o-mini',
    purpose: 'task',
    taskId: 'task-1',
    taskGoal: 'Diagnose ECONNRESET failure in apps/gateway/baileys.mjs',
    forceIntensity: COMPRESSION_INTENSITY.AGGRESSIVE
  });

  assert.equal(out.messages[0].content, sysText, 'system instruction must remain byte-for-byte identical');
  assert.ok(out.messages[1].content.includes('Task goal: Diagnose ECONNRESET failure'));
  assert.ok(out.messages[1].content.includes('Chat access policy: {"dmPolicy":"owners_only"'));
  assert.ok(out.messages[1].content.includes('ECONNRESET'));
  assert.ok(out.report.tokensSaved > 0);
  assert.ok(out.report.sourceRefs.length >= 1);

  const archived = engine.retrieveSource(out.report.sourceRefs[0].id);
  assert.ok(archived?.content.includes('routine heartbeat tick 39'));

  // Adaptive outcome tracking becomes conservative on failure without touching protected rules
  engine.recordTaskOutcome({ success: false, verified: false });
  assert.equal(engine.getMetrics().adaptiveBias, -1);
  engine.recordTaskOutcome({ success: true, verified: true });
  engine.recordTaskOutcome({ success: true, verified: true });
  engine.recordTaskOutcome({ success: true, verified: true });
  assert.equal(engine.getMetrics().adaptiveBias, 0);
});

test('OpenAIProvider applies Anthropic cache_control breakpoints and OpenAI prompt_cache_key and reports cache usage', async () => {
  const capturedBodies = [];
  const anthropicProvider = new OpenAIProvider({
    settings: { provider: 'anthropic', model: 'claude-sonnet-4-6', endpoint: '', requestTimeoutMs: 5000, maxRetries: 0 },
    env: { ANTHROPIC_API_KEY: 'sk-ant-test-key' },
    fetchImpl: async (_url, init) => {
      capturedBodies.push(JSON.parse(init.body));
      return {
        ok: true,
        status: 200,
        headers: new Map([['content-type', 'application/json']]),
        text: async () => JSON.stringify({
          content: [{ type: 'text', text: '{"type":"final","text":"ok"}' }],
          usage: { input_tokens: 120, output_tokens: 20, cache_read_input_tokens: 1500, cache_creation_input_tokens: 300 }
        })
      };
    }
  });

  const engine = new ContextIntelligenceEngine();
  const sys = 'EMMA CORE RULES '.repeat(290) + '\n\n## Host hardware\nCPU=4';
  const opt = engine.optimizeRequest({
    messages: [{ role: 'system', content: sys }, { role: 'user', content: 'hi' }],
    tools: [{ name: 'read_file', description: 'Read a file', arguments: { type: 'object', properties: {} } }],
    provider: 'anthropic',
    model: 'claude-sonnet-4-6',
    purpose: 'task'
  });

  await anthropicProvider.complete(opt.messages, opt.tools, { cachePlan: opt.cachePlan });
  assert.equal(Array.isArray(capturedBodies[0].system), true);
  assert.equal(capturedBodies[0].system[0].cache_control.type, 'ephemeral');
  assert.equal(capturedBodies[0].tools[0].cache_control.type, 'ephemeral');
  assert.equal(anthropicProvider.lastUsage.cache_read_input_tokens, 1500);

  // OpenAI prompt_cache_key + fallback on rejection
  const openAIBodies = [];
  let callCount = 0;
  const openAIProvider = new OpenAIProvider({
    settings: { provider: 'openai', model: 'gpt-4o-mini', endpoint: '', requestTimeoutMs: 5000, maxRetries: 0 },
    env: { OPENAI_API_KEY: 'sk-test-key' },
    fetchImpl: async (_url, init) => {
      callCount += 1;
      openAIBodies.push(JSON.parse(init.body));
      if (callCount === 1) {
        return {
          ok: false,
          status: 400,
          headers: new Map([['content-type', 'application/json']]),
          text: async () => JSON.stringify({ error: { message: 'Unknown parameter: prompt_cache_key' } })
        };
      }
      return {
        ok: true,
        status: 200,
        headers: new Map([['content-type', 'application/json']]),
        text: async () => JSON.stringify({
          choices: [{ message: { role: 'assistant', content: '{"type":"final","text":"ok"}' } }],
          usage: { prompt_tokens: 1500, completion_tokens: 15, total_tokens: 1515, prompt_tokens_details: { cached_tokens: 1280 } }
        })
      };
    }
  });

  const optOpenAI = engine.optimizeRequest({
    messages: [{ role: 'system', content: sys }, { role: 'user', content: 'hi' }],
    provider: 'openai',
    model: 'gpt-4o-mini',
    purpose: 'task'
  });
  await openAIProvider.complete(optOpenAI.messages, optOpenAI.tools, { cachePlan: optOpenAI.cachePlan });
  assert.ok(openAIBodies[0].prompt_cache_key);
  assert.equal(openAIBodies[1].prompt_cache_key, undefined, 'should gracefully drop unsupported prompt_cache_key on 400');
  assert.equal(openAIProvider.lastUsage.cached_tokens, 1280);
});

test('relevance scoring prioritizes errors and task terms over filler', () => {
  const relErr = scoreSegmentRelevance('ERROR timeout in baileys.mjs', ['timeout', 'baileys'], { recencyRatio: 0.5 });
  const relFiller = scoreSegmentRelevance('good morning weather is sunny', ['timeout', 'baileys'], { recencyRatio: 0.5 });
  assert.ok(relErr > relFiller);
});
