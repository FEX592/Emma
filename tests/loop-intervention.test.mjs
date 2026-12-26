import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../apps/server/lib/store.mjs';
import { AgentRuntime } from '../apps/agent/engine.mjs';
import {
  TASK_STATES,
  VALID_TASK_STATES,
  DEFAULT_LOOP_INTERVENTION_POLICY,
  deriveTaskState,
  computeSemanticSignature,
  extractCoreApproachFingerprint,
  AdaptiveLoopTracker,
  evaluateAlternativeStrategy,
  extractStructuredInterventionResponse,
  buildLoopInterventionPrompt,
  classifyExhaustionOutcome
} from '../apps/agent/loop-intervention.mjs';
import {
  TaskCommunicationService,
  TASK_COMM_EVENTS
} from '../apps/agent/task-communication/index.mjs';

const BASE_SETTINGS = {
  provider: 'custom',
  model: 'mock-emma',
  endpoint: 'https://example.invalid/v1',
  requestTimeoutMs: 5000,
  maxRetries: 0
};

async function makeTempEnv(t) {
  const home = await mkdtemp(join(tmpdir(), 'emma-loop-int-'));
  const workspace = join(home, 'workspace');
  await mkdir(workspace, { recursive: true });
  const store = await new Store(join(home, 'data', 'emma.sqlite')).open();
  t.after(async () => {
    try { store.close(); } catch {}
    await rm(home, { recursive: true, force: true });
  });
  return { home, workspace, store };
}

function makeTask(store, goal, extra = {}) {
  return store.createTask({
    goal,
    title: goal,
    actorId: 'whatsapp:15550001111',
    actorRole: 'owner',
    conversationId: '15550001111@s.whatsapp.net',
    ...extra
  });
}

test('Unit: canonical 8 task states and deriveTaskState mapping across lifecycle & blockers', () => {
  assert.equal(VALID_TASK_STATES.size, 8);
  assert.deepEqual([...VALID_TASK_STATES].sort(), [
    'awaiting_user_input',
    'completed',
    'failed',
    'paused_by_user',
    'reasoning_intervention',
    'recovering',
    'running',
    'waiting_external_dependency'
  ]);

  assert.equal(deriveTaskState({ status: 'running' }), TASK_STATES.RUNNING);
  assert.equal(deriveTaskState({ status: 'reasoning_intervention' }), TASK_STATES.REASONING_INTERVENTION);
  assert.equal(deriveTaskState({ status: 'recovering' }), TASK_STATES.RECOVERING);
  assert.equal(deriveTaskState({ status: 'completed' }), TASK_STATES.COMPLETED);
  assert.equal(deriveTaskState({ status: 'failed' }), TASK_STATES.FAILED);
  assert.equal(deriveTaskState({ status: 'paused', checkpoint: { pausedAtPhase: 'cooperative_pause' } }), TASK_STATES.PAUSED_BY_USER);
  assert.equal(deriveTaskState({ status: 'paused', checkpoint: { pausedAtPhase: 'dependency_wait' }, pauseReason: 'WHATSAPP_RATE_LIMITED' }), TASK_STATES.WAITING_EXTERNAL_DEPENDENCY);
  assert.equal(deriveTaskState({ status: 'paused', checkpoint: { pausedAtPhase: 'loop_guard' } }), TASK_STATES.AWAITING_USER_INPUT);
});

test('Unit: AdaptiveLoopTracker detects repeated conclusions without evidence and equivalent static/failing approaches', () => {
  const tracker = new AdaptiveLoopTracker({ maxRepeatedConclusions: 3, maxApproachFailuresBeforePivot: 3 });

  // 1. Repeated reasoning conclusion without advancing toolResultsCount
  const c1 = tracker.recordReasoningConclusion({ type: 'clarification', text: 'I cannot read that file right now.', toolResultsCount: 1, step: 1 });
  const c2 = tracker.recordReasoningConclusion({ type: 'clarification', text: 'I cannot read that file right now.', toolResultsCount: 1, step: 2 });
  const c3 = tracker.recordReasoningConclusion({ type: 'clarification', text: 'I cannot read that file right now.', toolResultsCount: 1, step: 3 });
  assert.equal(c1.tripped, false);
  assert.equal(c2.tripped, false);
  assert.equal(c3.tripped, true);

  // New evidence resets conclusion key
  const cNew = tracker.recordReasoningConclusion({ type: 'clarification', text: 'I cannot read that file right now.', toolResultsCount: 2, step: 4 });
  assert.equal(cNew.tripped, false);

  // 2. Equivalent failing command ignoring comments & cosmetic timeoutMs
  const t2 = new AdaptiveLoopTracker();
  const s1 = t2.recordToolOutcome({ tool: 'run_command', args: { command: 'npm test # try 1', timeoutMs: 1000 }, outcomeHash: 'err1', ok: false, errorCode: 'NONZERO_EXIT', errorMessage: 'exit 1', step: 1 });
  const s2 = t2.recordToolOutcome({ tool: 'run_command', args: { command: 'npm test # try 2', timeoutMs: 2000 }, outcomeHash: 'err1', ok: false, errorCode: 'NONZERO_EXIT', errorMessage: 'exit 1', step: 2 });
  const s3 = t2.recordToolOutcome({ tool: 'run_command', args: { command: 'npm test # try 3', timeoutMs: 3000 }, outcomeHash: 'err1', ok: false, errorCode: 'NONZERO_EXIT', errorMessage: 'exit 1', step: 3 });
  assert.equal(s1.adaptiveIndicators.shouldInterveneAdaptively, false);
  assert.equal(s2.adaptiveIndicators.shouldInterveneAdaptively, false);
  assert.equal(s3.adaptiveIndicators.shouldInterveneAdaptively, true);
  assert.ok(s3.adaptiveIndicators.activeSignals.some(sig => sig.startsWith('repeated_error')));
});

test('Unit: evaluateAlternativeStrategy rejects counter-reset repeats & accepts genuine pivots and evidence-unlocked retries', () => {
  const tracker = new AdaptiveLoopTracker();
  const failingArgs = { command: 'curl https://bad.local/api' };
  const trippedSig = computeSemanticSignature('run_command', failingArgs);

  tracker.recordFailedApproach({ tool: 'run_command', args: failingArgs, signature: trippedSig, errorCode: 'NONZERO_EXIT', message: 'connection refused', step: 1 });
  tracker.recordFailedApproach({ tool: 'run_command', args: failingArgs, signature: trippedSig, errorCode: 'NONZERO_EXIT', message: 'connection refused', step: 2 });

  // Rejects meta-churn & immediate pause
  assert.equal(evaluateAlternativeStrategy({ proposal: { type: 'pause', text: 'pausing' }, tracker }).isGenuineAlternative, false);
  assert.equal(evaluateAlternativeStrategy({ proposal: { type: 'plan_review', steps: ['step'] }, tracker }).isGenuineAlternative, false);
  assert.equal(evaluateAlternativeStrategy({ proposal: { type: 'progress', text: 'working' }, tracker }).isGenuineAlternative, false);
  assert.equal(evaluateAlternativeStrategy({
    proposal: { type: 'tool_call', tool: 'manage_tasks', arguments: { action: 'todo_add', title: 'more chores' } },
    tracker
  }).rejectionCategory, 'meta_churn');

  // Rejects exact same tripped call and cosmetic variant
  assert.equal(evaluateAlternativeStrategy({
    proposal: { type: 'tool_call', tool: 'run_command', arguments: { command: 'curl https://bad.local/api', timeoutMs: 9999 } },
    trippedSignature: trippedSig,
    tracker
  }).isGenuineAlternative, false);

  // Accepts tool switch (run_python), diagnostic investigation (diagnose / list_files), step decomposition
  const diagEval = evaluateAlternativeStrategy({
    proposal: { type: 'tool_call', tool: 'diagnose', arguments: { scope: 'system' } },
    trippedSignature: trippedSig,
    tracker
  });
  assert.equal(diagEval.isGenuineAlternative, true);
  assert.equal(diagEval.differenceType, 'diagnostic_investigation');

  const toolSwitchEval = evaluateAlternativeStrategy({
    proposal: { type: 'tool_call', tool: 'run_python', arguments: { code: 'print("checking local config")' } },
    trippedSignature: trippedSig,
    tracker
  });
  assert.equal(toolSwitchEval.isGenuineAlternative, true);
  assert.equal(toolSwitchEval.differenceType, 'tool_switch');

  // Retrying previously failed approach becomes allowed ONLY after new evidence unlocks it
  tracker.markNewEvidenceDiscovered({ tool: 'diagnose', summary: 'service started on port 8080', step: 3 });
  const unlockedEval = evaluateAlternativeStrategy({
    proposal: { type: 'tool_call', tool: 'run_command', arguments: { command: 'curl http://127.0.0.1:8080/health' } },
    trippedSignature: trippedSig,
    tracker
  });
  assert.equal(unlockedEval.isGenuineAlternative, true);
});

test('Unit: structured intervention envelope parser & exhaustion outcome classification', () => {
  const structured = extractStructuredInterventionResponse({
    analysis: 'Shell build script kept failing due to missing env var',
    rootCause: 'Missing build config file',
    alternativeStrategy: 'Write config directly with write_file then verify',
    userUpdate: 'Hit a build snag, generating the missing config and continuing.',
    nextAction: { type: 'tool_call', tool: 'write_file', arguments: { path: 'config.json', content: '{"ok":true}' } }
  });
  assert.equal(structured.rootCause, 'Missing build config file');
  assert.equal(structured.candidateProposal.type, 'tool_call');
  assert.equal(structured.candidateProposal.tool, 'write_file');
  assert.equal(structured.candidateProposal.userUpdate, 'Hit a build snag, generating the missing config and continuing.');

  assert.equal(classifyExhaustionOutcome({
    loopWarning: { code: 'WHATSAPP_RATE_LIMITED', message: 'rate-overlimit' }
  }).taskState, TASK_STATES.WAITING_EXTERNAL_DEPENDENCY);

  assert.equal(classifyExhaustionOutcome({
    loopWarning: { code: 'AGENT_LOOP_STUCK', message: 'ENOMEM: cannot allocate' }
  }).taskState, TASK_STATES.FAILED);

  assert.equal(classifyExhaustionOutcome({
    loopWarning: { code: 'AGENT_LOOP_STUCK', message: 'Exhausted alternatives for ambiguous requirement' }
  }).taskState, TASK_STATES.AWAITING_USER_INPUT);
});

test('Runtime E2E: loop detection does NOT auto-pause, preserves state/work, pivots strategy, recovers, and completes', async t => {
  const { workspace, store } = await makeTempEnv(t);
  let callIndex = 0;
  let capturedInterventionPrompt = '';
  const observedStatuses = [];

  const provider = {
    async complete(messages, tools, opts = {}) {
      callIndex += 1;
      const userPrompt = String(messages[messages.length - 1]?.content || '');
      if (userPrompt.includes('REASONING INTERVENTION REQUIRED')) {
        capturedInterventionPrompt = userPrompt;
        return {
          analysis: 'Running nonexistent helper command repeatedly fails',
          rootCause: 'nonexistent-helper binary is missing in this environment',
          alternativeStrategy: 'Create artifact directly using write_file instead of shell helper',
          nextAction: {
            type: 'tool_call',
            tool: 'write_file',
            arguments: { path: 'artifact_b.txt', content: 'recovered-via-write-file' }
          }
        };
      }
      if (callIndex === 1) {
        return { type: 'tool_call', tool: 'write_file', arguments: { path: 'milestone_1.txt', content: 'completed milestone 1' } };
      }
      if (callIndex === 2) {
        return {
          type: 'tool_call',
          tool: 'manage_tasks',
          arguments: {
            action: 'todo_set',
            items: [
              { id: 't1', title: 'Write milestone 1', status: 'completed', evidence: 'milestone_1.txt written' },
              { id: 't2', title: 'Create artifact B', status: 'in_progress' }
            ]
          }
        };
      }
      if (callIndex <= 5) {
        return { type: 'tool_call', tool: 'run_command', arguments: { command: 'echo fail >&2 && exit 2' } };
      }
      if (callIndex === 7) {
        return {
          type: 'tool_call',
          tool: 'manage_tasks',
          arguments: { action: 'todo_update', todoId: 't2', status: 'completed', evidence: 'artifact_b.txt written' }
        };
      }
      return { type: 'final', text: 'Completed milestone 1 and recovered to create artifact_b.txt using write_file.' };
    }
  };

  const origUpdateTask = store.updateTask.bind(store);
  store.updateTask = (id, patch) => {
    if (patch?.status || patch?.taskState) {
      observedStatuses.push({ status: patch.status, taskState: patch.taskState });
    }
    return origUpdateTask(id, patch);
  };

  const runtime = new AgentRuntime({
    workspace,
    store,
    settings: { ...BASE_SETTINGS, maxLoopInterventionRounds: 3 },
    provider,
    rethinkActions: false
  });
  const task = makeTask(store, 'Produce milestone 1 and artifact B without hanging');
  const finished = await runtime.run(task.id);

  assert.equal(finished.status, 'completed');
  assert.equal(finished.taskState, TASK_STATES.COMPLETED);
  assert.match(finished.result, /artifact_b\.txt/);

  // Must pass loop evidence & already-achieved work into reasoning intervention
  assert.match(capturedInterventionPrompt, /REASONING INTERVENTION REQUIRED/);
  assert.match(capturedInterventionPrompt, /Already accomplished.*Write milestone 1/);
  assert.match(capturedInterventionPrompt, /Failed approaches to AVOID/);

  // Must transition through reasoning_intervention -> recovering -> running -> completed, NEVER paused!
  const traces = store.listTaskTraces(task.id);
  const events = traces.map(tr => tr.event);
  assert.ok(events.includes('task.reasoning_intervention_started'));
  assert.ok(events.includes('task.recovering'));
  assert.ok(events.includes('task.recovered'));
  assert.equal(events.includes('task.paused'), false, 'Loop detection must NOT pause the task');
  assert.ok(observedStatuses.some(s => s.taskState === TASK_STATES.REASONING_INTERVENTION));
  assert.ok(observedStatuses.some(s => s.taskState === TASK_STATES.RECOVERING));
  assert.ok(!observedStatuses.some(s => s.taskState === TASK_STATES.PAUSED_BY_USER));
});

test('Runtime E2E: multi-round configurable intervention budget tracks failed approaches A then B, avoids both, and succeeds with C', async t => {
  const { workspace, store } = await makeTempEnv(t);
  let interventionPrompts = [];
  let stage = 0;

  const provider = {
    async complete(messages) {
      const prompt = String(messages[messages.length - 1]?.content || '');
      if (prompt.includes('REASONING INTERVENTION REQUIRED')) {
        interventionPrompts.push(prompt);
        if (interventionPrompts.length === 1) {
          // Round 1: Switch from failing run_command(A) to failing run_python(B)
          return {
            rootCause: 'Command A failed repeatedly',
            alternativeStrategy: 'Try approach B via run_python',
            nextAction: { type: 'tool_call', tool: 'run_python', arguments: { code: 'raise RuntimeError("B failed")' } }
          };
        }
        // Round 2: Both A and B failed -> switch to C (write_file)
        return {
          rootCause: 'Both A and B failed; write result directly',
          alternativeStrategy: 'Use write_file for approach C',
          nextAction: { type: 'tool_call', tool: 'write_file', arguments: { path: 'c_done.txt', content: 'success C' } }
        };
      }

      stage += 1;
      if (interventionPrompts.length === 0) {
        return { type: 'tool_call', tool: 'run_command', arguments: { command: 'exit 11' } };
      }
      if (interventionPrompts.length === 1) {
        return { type: 'tool_call', tool: 'run_python', arguments: { code: 'raise RuntimeError("B failed")' } };
      }
      return { type: 'final', text: 'Recovered on round 2 using approach C.' };
    }
  };

  const runtime = new AgentRuntime({
    workspace,
    store,
    settings: { ...BASE_SETTINGS, maxLoopInterventionRounds: 2 },
    provider,
    rethinkActions: false
  });
  const task = makeTask(store, 'Complete task across multi-round strategy pivots');
  const finalTask = await runtime.run(task.id);

  assert.equal(finalTask.status, 'completed');
  assert.equal(finalTask.taskState, TASK_STATES.COMPLETED);
  assert.equal(interventionPrompts.length, 2);
  // Round 2 intervention prompt must know about BOTH earlier failed approaches
  assert.match(interventionPrompts[1], /run_command/);
  assert.match(interventionPrompts[1], /run_python/);

  const traces = store.listTaskTraces(task.id);
  const recoverEvents = traces.filter(tr => tr.event === 'task.recovering');
  assert.equal(recoverEvents.length, 2);
  assert.equal(traces.some(tr => tr.event === 'task.paused'), false);
});

test('Runtime E2E: repeated reasoning conclusions without new evidence trigger intervention and recover via investigation', async t => {
  const { workspace, store } = await makeTempEnv(t);
  let calls = 0;

  const provider = {
    async complete(messages) {
      calls += 1;
      const prompt = String(messages[messages.length - 1]?.content || '');
      if (prompt.includes('REASONING INTERVENTION REQUIRED')) {
        return {
          rootCause: 'Repeated conclusion without checking workspace files',
          alternativeStrategy: 'Inspect workspace first with list_files',
          nextAction: { type: 'tool_call', tool: 'list_files', arguments: { path: '.' } }
        };
      }
      if (calls <= 3) {
        return { type: 'progress', text: 'Still analyzing the exact same thing without running tools.' };
      }
      return { type: 'final', text: 'Inspected workspace after intervention and completed.' };
    }
  };

  const runtime = new AgentRuntime({
    workspace,
    store,
    settings: { ...BASE_SETTINGS, maxLoopInterventionRounds: 2 },
    provider,
    rethinkActions: false
  });
  const task = makeTask(store, 'Investigate workspace properly');
  const result = await runtime.run(task.id);

  assert.equal(result.status, 'completed');
  const traces = store.listTaskTraces(task.id);
  assert.ok(traces.some(tr => tr.event === 'task.reasoning_intervention_started' && tr.details?.indicator === 'repeated_conclusion_without_evidence'));
  assert.ok(traces.some(tr => tr.event === 'task.recovering' && tr.details?.differenceType === 'diagnostic_investigation'));
});

test('Runtime E2E: exhausted recovery budget preserves state, rejects identical repeats, classifies awaiting_user_input vs paused_by_user, and integrates TaskCommunicationService', async t => {
  const { workspace, store } = await makeTempEnv(t);
  const deliveredUpdates = [];

  const commProvider = {
    async complete(messages) {
      const userPrompt = String(messages[messages.length - 1]?.content || '');
      let parsed = null;
      try { parsed = JSON.parse(userPrompt); } catch { parsed = null; }
      const briefing = parsed?.briefing;
      if (briefing) {
        const ev = briefing.eventType || 'update';
        return JSON.stringify({
          shouldSend: true,
          delivery: 'text',
          text: ev === 'loop_intervention_started'
            ? 'Hit a snag running the command repeatedly, checking another way forward.'
            : (ev === 'recovery_strategy_selected'
              ? 'Switching away from the failing command to inspect workspace diagnostics.'
              : 'Current execution update based on observed progress.')
        });
      }
      return JSON.stringify({ shouldSend: false, text: '' });
    }
  };

  const taskComm = new TaskCommunicationService({
    store,
    provider: commProvider,
    policy: {
      silentShortTaskMs: 0,
      minCooldownMs: 0,
      blockerCooldownMs: 0
    },
    deliverFn: async payload => {
      deliveredUpdates.push(payload.text);
      return { ok: true, messageId: `m-${deliveredUpdates.length}` };
    }
  });

  let modelTurn = 0;
  const provider = {
    async complete(messages) {
      modelTurn += 1;
      const prompt = String(messages[messages.length - 1]?.content || '');
      if (modelTurn === 1) {
        return { type: 'tool_call', tool: 'write_file', arguments: { path: 'partial.txt', content: 'preserved work' } };
      }
      if (prompt.includes('REASONING INTERVENTION REQUIRED')) {
        // Stubbornly repeats the exact failed command — evaluator must reject it and exhaust cleanly!
        return { type: 'tool_call', tool: 'run_command', arguments: { command: 'exit 7' } };
      }
      return { type: 'tool_call', tool: 'run_command', arguments: { command: 'exit 7' } };
    }
  };

  const runtime = new AgentRuntime({
    workspace,
    store,
    taskComm,
    settings: {
      ...BASE_SETTINGS,
      maxLoopInterventionRounds: 1,
      taskCommunication: { silentShortTaskMs: 0, minCooldownMs: 0, blockerCooldownMs: 0 }
    },
    provider,
    rethinkActions: false
  });

  const task = makeTask(store, 'Run stubbornly failing step');
  const stopped = await runtime.run(task.id);

  assert.equal(stopped.status, 'paused');
  assert.equal(stopped.taskState, TASK_STATES.AWAITING_USER_INPUT, 'Exhausted loop recovery must NOT be labeled paused_by_user');
  assert.notEqual(stopped.taskState, TASK_STATES.PAUSED_BY_USER);
  assert.ok(Array.isArray(stopped.checkpoint?.failedApproaches) && stopped.checkpoint.failedApproaches.length >= 1);
  assert.equal(stopped.checkpoint?.recoveryExhausted, true);

  const traces = store.listTaskTraces(task.id);
  assert.ok(traces.some(tr => tr.event === 'task.intervention_rejected'));
  assert.ok(traces.some(tr => tr.event === 'task.loop_intervention_exhausted'));
  assert.ok(deliveredUpdates.some(msg => /snag/i.test(msg)), 'Expected model-mediated natural loop intervention update');

  // Verify explicit user pause still cleanly sets paused_by_user
  const manualTask = makeTask(store, 'User-paused task', { status: 'running' });
  const pausedByUser = store.controlTask(manualTask.id, { action: 'pause', reason: 'user_requested_pause' });
  assert.equal(pausedByUser.task.status, 'paused');
  assert.equal(pausedByUser.task.taskState, TASK_STATES.PAUSED_BY_USER);
});
