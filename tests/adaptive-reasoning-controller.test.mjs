import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../apps/server/lib/store.mjs';
import { ApiTrafficRegulator } from '../apps/server/lib/api-rate-regulator.mjs';
import { ContextIntelligenceEngine } from '../apps/agent/context-intelligence.mjs';
import {
  ESCALATION_TRIGGERS,
  PROFILE_ORDER,
  REASONING_PROFILES,
  REDUCTION_TRIGGERS,
  ReasoningEffortController,
  coordinateBudgetAndReasoning,
  profileRank,
  resolveProviderReasoningParams
} from '../apps/agent/reasoning-effort-controller.mjs';
import {
  REASONING_TIERS,
  assessReasoningEffort,
  buildEscalationRequest,
  evaluateReasoningEfficiency
} from '../apps/agent/reasoning.mjs';
import { AgentRuntime, OpenAIProvider, executeTool } from '../apps/agent/engine.mjs';

async function makeTempRuntimeEnv(t, { provider = 'openai', model = 'gpt-5', endpoint = '' } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'emma-reasoning-ctrl-'));
  const workspace = join(home, 'workspace');
  await mkdir(workspace, { recursive: true });
  const store = await new Store(join(home, 'data', 'emma.sqlite')).open();
  t.after(async () => {
    store.close();
    await rm(home, { recursive: true, force: true });
  });
  return {
    home,
    workspace,
    store,
    settings: {
      provider,
      model,
      endpoint,
      requestTimeoutMs: 5000,
      maxRetries: 0
    }
  };
}

test('1. Supports all 5 reasoning profiles accurately and preserves REASONING_TIERS.DEEP alias', () => {
  assert.deepEqual(PROFILE_ORDER, ['minimal', 'low', 'medium', 'high', 'maximum']);
  assert.equal(REASONING_TIERS.MAXIMUM, REASONING_PROFILES.MAXIMUM);
  assert.equal(REASONING_TIERS.DEEP, REASONING_PROFILES.MAXIMUM);

  const controller = new ReasoningEffortController();

  const minimal = controller.allocateForRequest({
    goal: 'hey!',
    toolCount: 0,
    provider: 'openai',
    model: 'gpt-5'
  });
  assert.equal(minimal.profile, REASONING_PROFILES.MINIMAL);

  const low = controller.allocateForRequest({
    goal: 'Summarize the timezone difference between Lagos and Tokyo.',
    toolCount: 0,
    provider: 'openai',
    model: 'gpt-5'
  });
  assert.equal(low.profile, REASONING_PROFILES.LOW);

  const medium = controller.allocateForRequest({
    goal: 'Check recent workspace logs, filter warning entries from today, and summarize affected routes cleanly.',
    toolCount: 5,
    hasPlan: true,
    planSteps: 2,
    provider: 'openai',
    model: 'gpt-5'
  });
  assert.equal(medium.profile, REASONING_PROFILES.MEDIUM);

  const high = controller.allocateForRequest({
    goal: 'Architect and refactor the session scheduler module to eliminate concurrency race conditions and verify unit tests pass.',
    toolCount: 8,
    hasPlan: true,
    planSteps: 4,
    precisionSensitive: true,
    provider: 'openai',
    model: 'gpt-5'
  });
  assert.equal(high.profile, REASONING_PROFILES.HIGH);

  const maximum = controller.allocateForRequest({
    goal: 'Audit the authentication OAuth and database schema migration across production services, isolate the security deadlock root cause, verify token encryption constraints, and confirm rollback safety.',
    toolCount: 10,
    hasPlan: true,
    planSteps: 6,
    blockedTodos: 1,
    priorErrors: 2,
    isConsequential: true,
    precisionSensitive: true,
    uncertainty: {
      hasContradictions: true,
      contradictions: [{ tool: 'diagnose', detail: 'Schema mismatch detected' }],
      missingCriticalInfo: ['production migration lock status']
    },
    provider: 'openai',
    model: 'gpt-5'
  });
  assert.equal(maximum.profile, REASONING_PROFILES.MAXIMUM);
});

test('2. Bounded dynamic escalation handles contradictions, failures, verification rejections, and stops at escalation cap', () => {
  const ctxIntel = new ContextIntelligenceEngine({
    reasoningController: new ReasoningEffortController({ maxEscalationsPerTask: 2, minStepsBetweenEscalations: 1 })
  });
  const taskId = 'task-bounded-escalation';

  // Step 1 starts at LOW for a simple lookup
  const s1 = ctxIntel.optimizeRequest({
    taskId,
    taskGoal: 'Check service config value.',
    messages: [{ role: 'user', content: 'Check the service port value.' }],
    provider: 'openai',
    model: 'gpt-5',
    reasoningContext: { step: 1, toolCount: 2 }
  });
  assert.equal(s1.reasoningPlan.profile, REASONING_PROFILES.LOW);

  // Unexpected failure + Reasoning Intelligence escalation request -> Escalation #1
  const req1 = buildEscalationRequest({
    taskId,
    trigger: ESCALATION_TRIGGERS.CONTRADICTORY_EVIDENCE,
    reason: 'Config file says 3000 but runtime diagnostics says 8080.',
    requestedProfile: REASONING_PROFILES.HIGH,
    step: 2
  });
  const res1 = ctxIntel.requestReasoningEscalation(req1);
  assert.equal(res1.approved, true);

  const s2 = ctxIntel.optimizeRequest({
    taskId,
    taskGoal: 'Check service config value.',
    messages: [{ role: 'user', content: 'Check why port mismatches.' }],
    provider: 'openai',
    model: 'gpt-5',
    reasoningContext: {
      step: 2,
      toolCount: 4,
      uncertainty: { hasContradictions: true, contradictions: [{ tool: 'read_file' }] }
    }
  });
  assert.equal(s2.reasoningPlan.changed, true);
  assert.equal(s2.reasoningPlan.changeDirection, 'escalated');
  assert.ok(profileRank(s2.reasoningPlan.profile) >= profileRank(REASONING_PROFILES.HIGH));
  assert.equal(s2.reasoningPlan.escalationsUsed, 1);

  // Failed verification at step 3 -> Escalation #2 (to MAXIMUM)
  ctxIntel.markVerificationOutcome({ taskId, verified: false });
  const res2 = ctxIntel.requestReasoningEscalation(buildEscalationRequest({
    taskId,
    trigger: ESCALATION_TRIGGERS.FAILED_VERIFICATION,
    requestedProfile: REASONING_PROFILES.MAXIMUM,
    step: 3
  }));
  assert.equal(res2.approved, true);

  const s3 = ctxIntel.optimizeRequest({
    taskId,
    taskGoal: 'Check service config value.',
    messages: [{ role: 'user', content: 'Re-check after failed verification.' }],
    provider: 'openai',
    model: 'gpt-5',
    reasoningContext: {
      step: 3,
      toolCount: 4,
      rethinkCount: 1,
      needsVerification: true
    }
  });
  assert.equal(s3.reasoningPlan.profile, REASONING_PROFILES.MAXIMUM);
  assert.equal(s3.reasoningPlan.escalationsUsed, 2);
  assert.equal(s3.reasoningPlan.escalationsRemaining, 0);

  // Attempt #3 must be cleanly blocked by the escalation cap — no endless escalation loop!
  const res3 = ctxIntel.requestReasoningEscalation(buildEscalationRequest({
    taskId,
    trigger: ESCALATION_TRIGGERS.REPEATED_FAILURES,
    requestedProfile: REASONING_PROFILES.MAXIMUM,
    step: 4
  }));
  assert.equal(res3.approved, false);
  assert.match(res3.reason, /escalation_cap_reached/);

  // Protected permission rejections also must NOT trigger pointless escalation loops
  const permDenied = ctxIntel.requestReasoningEscalation(buildEscalationRequest({
    taskId: 'task-perm-guard',
    trigger: ESCALATION_TRIGGERS.REPEATED_FAILURES,
    failureDiagnosis: { rootCause: 'permission' },
    touchesProtectedPolicy: true,
    step: 2
  }));
  assert.equal(permDenied.approved, false);
  assert.match(permDenied.reason, /permission_boundary/);
});

test('3. Proactive effort reduction scales down after verification passes or on established clean paths', () => {
  const ctxIntel = new ContextIntelligenceEngine();
  const taskId = 'task-proactive-reduction';

  const s1 = ctxIntel.optimizeRequest({
    taskId,
    taskGoal: 'Refactor payment retry queue and verify all unit tests.',
    messages: [{ role: 'user', content: 'Refactor retry queue and run verification.' }],
    provider: 'openai',
    model: 'gpt-5',
    reasoningContext: {
      step: 1,
      toolCount: 6,
      hasPlan: true,
      planSteps: 4,
      needsVerification: true,
      precisionSensitive: true
    }
  });
  assert.ok(profileRank(s1.reasoningPlan.profile) >= profileRank(REASONING_PROFILES.HIGH));

  // Mark independent verification passed after mutation -> final synthesis should proactively step down to LOW
  ctxIntel.markVerificationOutcome({ taskId, verified: true, hasMutation: true });
  const s2 = ctxIntel.optimizeRequest({
    taskId,
    taskGoal: 'Refactor payment retry queue and verify all unit tests.',
    messages: [{ role: 'user', content: 'All checks passed, summarize the final result.' }],
    provider: 'openai',
    model: 'gpt-5',
    reasoningContext: {
      step: 4,
      toolCount: 6,
      hasPlan: true,
      planSteps: 4,
      establishedPath: true,
      verificationPassed: true,
      openTodoCount: 0
    }
  });
  assert.equal(s2.reasoningPlan.profile, REASONING_PROFILES.LOW);
  assert.equal(s2.reasoningPlan.changeDirection, 'reduced');
  assert.ok(s2.reasoningPlan.triggersApplied.includes(REDUCTION_TRIGGERS.VERIFICATION_PASSED));
});

test('4. Budget coordination trims optional reasoning before ever sacrificing protected instructions or tool schemas', () => {
  const reg = new ApiTrafficRegulator({ enabled: true });
  // Tight 8,192-token model where protected instructions + tools occupy ~6,800 tokens
  reg.setModelMetadataOverride({
    provider: 'custom',
    endpoint: 'https://tight.example/v1',
    model: 'tight-reasoning-8k',
    maxContextTokens: 8192,
    maxOutputTokens: 2048,
    reasoningSupported: true,
    reasoningMode: 'openai_reasoning_effort',
    supportedEfforts: ['low', 'medium', 'high']
  });

  const cap = reg.getModelCapacity({ provider: 'custom', endpoint: 'https://tight.example/v1', model: 'tight-reasoning-8k' });
  const coord = coordinateBudgetAndReasoning({
    profile: REASONING_PROFILES.MAXIMUM,
    inputTokens: 6900,
    protectedTokens: 5400,
    toolTokens: 1500,
    modelCapacity: cap
  });

  assert.equal(coord.protectedFloorTokens, 6900);
  assert.equal(coord.capacityConstrained, true);
  assert.equal(coord.downgradedByCapacity, true);
  assert.ok(profileRank(coord.profile) < profileRank(REASONING_PROFILES.MAXIMUM));
  assert.ok(coord.allocatedReasoningTokens <= Math.max(0, 8192 - 6900));

  // Verify end-to-end inside ContextIntelligenceEngine.optimizeRequest that protected segments stay verbatim!
  const ctxIntel = new ContextIntelligenceEngine({ rateRegulator: reg });
  const protectedRules = 'Rule 1: Never leak credentials.\nRule 2: Obey owner approval policies strictly.';
  const fillerHistory = Array.from({ length: 40 }, (_, i) => `Historical non-critical log note line ${i}: routine heartbeat OK.`).join('\n');
  const res = ctxIntel.optimizeRequest({
    provider: 'custom',
    endpoint: 'https://tight.example/v1',
    model: 'tight-reasoning-8k',
    taskGoal: 'Architect distributed lock recovery and verify security policies.',
    messages: [
      { role: 'system', content: protectedRules },
      { role: 'user', content: `## Conversation History\n${fillerHistory}\n\nAnalyze carefully.` }
    ],
    tools: [
      { name: 'read_file', description: 'Read file from workspace', arguments: { type: 'object', properties: { path: { type: 'string' } } } }
    ],
    reasoningContext: { step: 1, precisionSensitive: true, isConsequential: true }
  });

  assert.ok(res.messages[0].content.includes(protectedRules), 'Protected instructions must NEVER be trimmed for reasoning tokens');
  assert.equal(res.tools.length, 1);
  assert.equal(res.report.protectedUntouched >= 1, true);
});

test('5. Provider & model compatibility emits exact supported params and NEVER leaks unsupported params on non-reasoning or unknown models', async () => {
  const reg = new ApiTrafficRegulator({ enabled: true });

  // A. Verify direct parameter mapping across supported providers
  const gpt5 = resolveProviderReasoningParams({
    profile: REASONING_PROFILES.MAXIMUM,
    provider: 'openai',
    model: 'gpt-5',
    modelCapacity: reg.getModelCapacity({ provider: 'openai', model: 'gpt-5' }),
    allocatedReasoningTokens: 10240
  });
  assert.equal(gpt5.supported, true);
  assert.deepEqual(gpt5.apiParams, { reasoning_effort: 'high' });

  const o3 = resolveProviderReasoningParams({
    profile: REASONING_PROFILES.HIGH,
    provider: 'openai',
    model: 'o3',
    modelCapacity: reg.getModelCapacity({ provider: 'openai', model: 'o3' }),
    allocatedReasoningTokens: 4096
  });
  assert.equal(o3.supported, true);
  assert.equal(o3.omitTemperature, true);
  assert.deepEqual(o3.apiParams, { reasoning_effort: 'high' });

  const claude4 = resolveProviderReasoningParams({
    profile: REASONING_PROFILES.MAXIMUM,
    provider: 'anthropic',
    model: 'claude-opus-4-6',
    modelCapacity: reg.getModelCapacity({ provider: 'anthropic', model: 'claude-opus-4-6' }),
    allocatedReasoningTokens: 10240
  });
  assert.equal(claude4.supported, true);
  assert.deepEqual(claude4.apiParams, { thinking: { type: 'adaptive' }, output_config: { effort: 'max' } });

  const claude37 = resolveProviderReasoningParams({
    profile: REASONING_PROFILES.HIGH,
    provider: 'anthropic',
    model: 'claude-3-7-sonnet-20250219',
    modelCapacity: reg.getModelCapacity({ provider: 'anthropic', model: 'claude-3-7-sonnet-20250219' }),
    allocatedReasoningTokens: 4096
  });
  assert.equal(claude37.supported, true);
  assert.deepEqual(claude37.apiParams, { thinking: { type: 'enabled', budget_tokens: 4096 } });

  const gemini25 = resolveProviderReasoningParams({
    profile: REASONING_PROFILES.MEDIUM,
    provider: 'custom',
    endpoint: 'https://generativelanguage.googleapis.com/v1beta',
    model: 'gemini-2.5-pro',
    modelCapacity: reg.getModelCapacity({ provider: 'custom', endpoint: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-2.5-pro' }),
    allocatedReasoningTokens: 1024
  });
  assert.equal(gemini25.supported, true);
  assert.deepEqual(gemini25.apiParams, { generationConfig: { thinkingConfig: { thinkingBudget: 1024 } } });

  // B. Verify known non-reasoning AND unknown custom models NEVER send unsupported params
  const unsupportedTargets = [
    { provider: 'openai', model: 'gpt-4o', endpoint: '' },
    { provider: 'openai', model: 'gpt-4.1', endpoint: '' },
    { provider: 'anthropic', model: 'claude-3-5-sonnet-20241022', endpoint: '' },
    { provider: 'custom', model: 'llama-3.3-70b-versatile', endpoint: 'https://api.groq.com/openai/v1' },
    { provider: 'custom', model: 'deepseek-ai/deepseek-r1', endpoint: 'https://integrate.api.nvidia.com/v1' },
    { provider: 'custom', model: 'custom-unknown-local-model', endpoint: 'https://local.example/v1' }
  ];

  const ctxIntel = new ContextIntelligenceEngine({ rateRegulator: reg });
  for (const target of unsupportedTargets) {
    const opt = ctxIntel.optimizeRequest({
      ...target,
      taskGoal: 'Audit complex architecture and security dependencies across system components.',
      messages: [
        { role: 'system', content: 'System prompt' },
        { role: 'user', content: 'Perform complex multi-step audit.' }
      ],
      reasoningContext: { step: 1, precisionSensitive: true, hasPlan: true, planSteps: 4 }
    });
    assert.equal(opt.reasoningPlan.providerMapping.supported, false, `Expected unsupported for ${target.model}`);
    assert.deepEqual(opt.reasoningPlan.providerMapping.apiParams, {});
    assert.ok(['staged_decomposition', 'output_budget_only'].includes(opt.reasoningPlan.providerMapping.fallbackStrategy));

    // Exercise actual OpenAIProvider HTTP serialization to prove NO unsupported field reaches the network!
    let sentBody = null;
    const prov = new OpenAIProvider({
      settings: {
        provider: target.provider,
        model: target.model,
        endpoint: target.endpoint,
        requestTimeoutMs: 2000
      },
      env: { OPENAI_API_KEY: 'sk-test', ANTHROPIC_API_KEY: 'sk-ant-test', CUSTOM_API_KEY: 'sk-cust-test' },
      rateRegulator: reg,
      fetchImpl: async (_url, opts) => {
        sentBody = JSON.parse(opts.body);
        if (target.provider === 'anthropic') {
          return new Response(JSON.stringify({ content: [{ type: 'text', text: '{"type":"final","text":"ok"}' }] }), { status: 200 });
        }
        return new Response(JSON.stringify({ choices: [{ message: { content: '{"type":"final","text":"ok"}' } }] }), { status: 200 });
      }
    });
    await prov.complete(opt.messages, [], { reasoningPlan: opt.reasoningPlan });
    assert.equal(Object.hasOwn(sentBody, 'reasoning_effort'), false, `${target.model} must not receive reasoning_effort`);
    assert.equal(Object.hasOwn(sentBody, 'thinking'), false, `${target.model} must not receive thinking`);
    assert.equal(Object.hasOwn(sentBody, 'output_config'), false, `${target.model} must not receive output_config`);
  }
});

test('6. Reasoning quality feedback detects over-thinking vs under-thinking and proves budget efficiency vs fixed high baseline', () => {
  const ctxIntel = new ContextIntelligenceEngine();

  // Record a clear over-thinking episode (single-step simple chat that used high effort)
  const overCheck = evaluateReasoningEfficiency({ steps: 1, effortHistory: ['maximum'], verified: true, totalTokens: 3200, reasoningTokens: 2400, latencyMs: 1800 });
  assert.equal(overCheck.overThinking, true);
  assert.equal(overCheck.underThinking, false);

  const taskOver = 't-over-1';
  ctxIntel.optimizeRequest({
    taskId: taskOver,
    taskGoal: 'Quick greeting',
    messages: [{ role: 'user', content: 'Say hi' }],
    provider: 'openai',
    model: 'gpt-5',
    reasoningContext: { overrideProfile: REASONING_PROFILES.HIGH, step: 1 }
  });
  ctxIntel.recordReasoningStepTelemetry({ taskId: taskOver, profile: REASONING_PROFILES.HIGH, inputTokens: 200, outputTokens: 50, reasoningTokens: 1500, latencyMs: 900 });
  const rOver = ctxIntel.recordTaskOutcome({
    taskId: taskOver,
    goal: 'Quick greeting',
    profile: REASONING_PROFILES.HIGH,
    success: true,
    verified: true,
    steps: 1
  });
  assert.equal(rOver.overThinking, true);

  // Record an under-thinking failure (multi-step engineering failure at low effort) -> bumps positive bias conservatively
  const taskUnder = 't-under-1';
  ctxIntel.optimizeRequest({
    taskId: taskUnder,
    taskGoal: 'Fix database schema bug',
    messages: [{ role: 'user', content: 'Fix database schema bug' }],
    provider: 'openai',
    model: 'gpt-5',
    reasoningContext: { overrideProfile: REASONING_PROFILES.LOW, step: 1 }
  });
  const rUnder = ctxIntel.recordTaskOutcome({
    taskId: taskUnder,
    goal: 'Fix database schema bug',
    profile: REASONING_PROFILES.LOW,
    success: false,
    verified: false,
    steps: 3
  });
  assert.equal(rUnder.underThinking, true);
  assert.ok(rUnder.archetypeBias > 0);

  // Mixed workload efficiency comparison: Adaptive vs Fixed-HIGH baseline across 8 representative requests
  const workload = [
    { goal: 'hi!', toolCount: 0 },
    { goal: 'thanks!', toolCount: 0 },
    { goal: 'List files in workspace', toolCount: 2 },
    { goal: 'Summarize recent messages cleanly', toolCount: 1 },
    { goal: 'Compare server.mjs and store.mjs error handling', toolCount: 4, hasPlan: true, planSteps: 3 },
    { goal: 'Fix lint warning in quick action script', toolCount: 3 },
    { goal: 'Architect OAuth token refresh migration and verify tests', toolCount: 8, hasPlan: true, planSteps: 5, precisionSensitive: true },
    { goal: 'Audit database security policies with conflicting traces', toolCount: 8, priorErrors: 2, isConsequential: true, precisionSensitive: true, uncertainty: { hasContradictions: true, contradictions: [{ tool: 'diagnose' }] } }
  ];

  const adaptive = new ReasoningEffortController();
  let adaptiveReasoningBudgetSum = 0;
  let fixedHighBudgetSum = 0;
  const allocatedProfiles = [];

  for (let i = 0; i < workload.length; i += 1) {
    const plan = adaptive.allocateForRequest({
      ...workload[i],
      taskId: `bench-${i}`,
      provider: 'openai',
      model: 'gpt-5'
    });
    allocatedProfiles.push(plan.profile);
    adaptiveReasoningBudgetSum += plan.budgetCoordination.allocatedReasoningTokens;
    fixedHighBudgetSum += 4096;
  }

  assert.ok(
    adaptiveReasoningBudgetSum < fixedHighBudgetSum * 0.75,
    `Expected adaptive controller to save >=25% reasoning budget vs always-HIGH (${adaptiveReasoningBudgetSum} vs ${fixedHighBudgetSum})`
  );
  assert.equal(allocatedProfiles[0], REASONING_PROFILES.MINIMAL);
  assert.ok(profileRank(allocatedProfiles[6]) >= profileRank(REASONING_PROFILES.HIGH));
  assert.equal(allocatedProfiles[7], REASONING_PROFILES.MAXIMUM);

  const telemetry = ctxIntel.getMetrics().reasoningController;
  assert.equal(telemetry.quality.tasksRecorded, 2);
  assert.equal(telemetry.quality.unnecessaryOverheadCount, 1);
  assert.equal(telemetry.quality.underThinkingCount, 1);
});

test('7. End-to-end AgentRuntime escalates on tool failure, reduces on passing verification, avoids gpt-4o unsupported params, and exposes context diagnostics', async t => {
  const { workspace, store, settings } = await makeTempRuntimeEnv(t, { provider: 'openai', model: 'gpt-5' });
  const seenBodies = [];
  let modelCall = 0;

  const rateRegulator = new ApiTrafficRegulator({ store, enabled: true });
  const provider = new OpenAIProvider({
    settings,
    env: { OPENAI_API_KEY: 'sk-test-e2e' },
    rateRegulator,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      seenBodies.push(body);
      modelCall += 1;

      // Step 1: pick a failing file read (creates tool failure -> bounded escalation!)
      if (modelCall === 1) {
        return new Response(JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ type: 'tool_call', tool: 'read_file', arguments: { path: 'missing-config.json' } }) } }],
          usage: { prompt_tokens: 300, completion_tokens: 40, total_tokens: 340 }
        }), { status: 200 });
      }
      // Step 2: run_command verification succeeds -> triggers markVerificationOutcome({ verified: true })!
      if (modelCall === 2) {
        return new Response(JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ type: 'tool_call', tool: 'run_command', arguments: { command: 'node -e "console.log(42)"' } }) } }],
          usage: { prompt_tokens: 340, completion_tokens: 45, total_tokens: 385 }
        }), { status: 200 });
      }
      // Step 3: final synthesis after verification passed -> should proactively reduce effort!
      return new Response(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ type: 'final', text: 'Verified command output is 42 after recovering from missing file.' }) } }],
        usage: { prompt_tokens: 360, completion_tokens: 55, total_tokens: 415 }
      }), { status: 200 });
    }
  });

  const agent = new AgentRuntime({ store, settings, workspace, provider, rateRegulator });
  const created = await agent.createTask({
    goal: 'Inspect missing-config.json and run a quick node check.',
    actorId: 'local-owner',
    actorRole: 'owner'
  });

  for (let i = 0; i < 120 && !['completed', 'failed'].includes(store.getTask(created.id).status); i += 1) {
    await new Promise(r => setTimeout(r, 15));
  }

  const finished = store.getTask(created.id);
  assert.equal(finished.status, 'completed');
  assert.equal(seenBodies.length, 3);
  assert.ok(seenBodies.every(b => typeof b.reasoning_effort === 'string'));

  const taskState = agent.contextIntelligence.reasoningController.getTaskState(created.id);
  assert.ok(taskState);
  assert.ok(taskState.escalationsCount >= 1, 'Tool error must trigger bounded mid-task reasoning escalation');
  assert.equal(taskState.verificationPassed, true, 'Passing run_command must mark task verified');
  assert.ok(profileRank(seenBodies[2].reasoning_effort) <= profileRank(seenBodies[1].reasoning_effort));

  const traces = store.listTaskTraces(created.id);
  assert.ok(traces.some(tr => tr.event === 'task.reasoning_allocated'));

  const ctxMetrics = agent.getContextMetrics();
  assert.ok(ctxMetrics.reasoningController.quality.tasksRecorded >= 1);
  assert.equal(ctxMetrics.reasoningController.quality.failureRecoveryRate, 1);

  const diag = await executeTool('diagnose', { scope: 'context' }, {
    store,
    settings,
    workspace,
    rateRegulator,
    contextIntelligence: agent.contextIntelligence
  });
  assert.ok(diag.reasoningController);
  assert.equal(diag.reasoningController.allocationsTotal >= 3, true);

  // Now run a complex task against non-reasoning gpt-4o and verify NO reasoning_effort leaves the runtime!
  const env4o = await makeTempRuntimeEnv(t, { provider: 'openai', model: 'gpt-4o' });
  const bodies4o = [];
  const reg4o = new ApiTrafficRegulator({ store: env4o.store, enabled: true });
  const prov4o = new OpenAIProvider({
    settings: env4o.settings,
    env: { OPENAI_API_KEY: 'sk-test-4o' },
    rateRegulator: reg4o,
    fetchImpl: async (_url, init) => {
      bodies4o.push(JSON.parse(init.body));
      return new Response(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ type: 'final', text: 'Completed audit safely without unsupported reasoning fields.' }) } }],
        usage: { prompt_tokens: 400, completion_tokens: 60, total_tokens: 460 }
      }), { status: 200 });
    }
  });
  const agent4o = new AgentRuntime({ store: env4o.store, settings: env4o.settings, workspace: env4o.workspace, provider: prov4o, rateRegulator: reg4o });
  const task4o = await agent4o.createTask({
    goal: 'Audit authentication security and database schema architecture thoroughly.',
    actorId: 'local-owner',
    actorRole: 'owner'
  });
  for (let i = 0; i < 100 && !['completed', 'failed'].includes(env4o.store.getTask(task4o.id).status); i += 1) {
    await new Promise(r => setTimeout(r, 15));
  }
  assert.equal(env4o.store.getTask(task4o.id).status, 'completed');
  assert.equal(bodies4o.length, 1);
  assert.equal(Object.hasOwn(bodies4o[0], 'reasoning_effort'), false, 'gpt-4o must never receive unsupported reasoning_effort');
  assert.match(bodies4o[0].messages[0].content, /Adaptive Reasoning Strategy/);
});
