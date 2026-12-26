import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../apps/server/lib/store.mjs';
import { AgentRuntime } from '../apps/agent/engine.mjs';
import { AdaptiveLoopTracker, evaluateAlternativeStrategy, extractStructuredInterventionResponse } from '../apps/agent/loop-intervention.mjs';

const BASE_SETTINGS = {
  provider: 'custom',
  model: 'test-model',
  endpoint: 'https://example.invalid/v1',
  requestTimeoutMs: 5000,
  maxRetries: 0
};

async function makeEnv(t) {
  const home = await mkdtemp(join(tmpdir(), 'emma-aer-test-'));
  const workspace = join(home, 'workspace');
  await mkdir(workspace, { recursive: true });
  const store = await new Store(join(home, 'data', 'emma.sqlite')).open();
  t.after(async () => {
    try { store.close(); } catch {}
    await rm(home, { recursive: true, force: true });
  });
  return { workspace, store };
}

test('AdaptiveLoopTracker detects repeated tool failure and static no-progress outcomes', () => {
  const tracker = new AdaptiveLoopTracker();
  tracker.recordToolOutcome({
    tool: 'run_command',
    args: { command: 'exit 1' },
    outcomeHash: 'hash-err',
    ok: false,
    errorCode: 'NONZERO_EXIT',
    errorMessage: 'Command failed with exit code 1',
    step: 1
  });
  tracker.recordToolOutcome({
    tool: 'run_command',
    args: { command: 'exit 1' },
    outcomeHash: 'hash-err',
    ok: false,
    errorCode: 'NONZERO_EXIT',
    errorMessage: 'Command failed with exit code 1',
    step: 2
  });
  const indicators = tracker.computeAdaptiveIndicators({ sig: 'run_command:command=exit 1', coreKey: 'run_command:command=exit 1' });
  assert.equal(indicators.shouldInterveneAdaptively, true);
  assert.ok(indicators.activeSignals.some(s => s.includes('repeated_error')));
});

test('extractStructuredInterventionResponse parses 5-part diagnosis and candidate proposal', () => {
  const raw = JSON.stringify({
    whatWentWrong: 'The previous command failed because the file was locked.',
    whyPreviousFailed: 'File lock prevented write access.',
    assumptionsToReconsider: 'Assuming the file is always writable.',
    alternativeStrategy: 'Release lock or write to a tmp file first.',
    verificationPlan: 'Verify file content after writing.',
    nextAction: { type: 'tool_call', tool: 'run_command', arguments: { command: 'echo recovery' } }
  });
  const parsed = extractStructuredInterventionResponse(raw);
  assert.equal(parsed.whatWentWrong.includes('file was locked'), true);
  assert.equal(parsed.hasExplicitDiagnosis, true);
  assert.equal(parsed.candidateProposal.tool, 'run_command');
});

test('evaluateAlternativeStrategy rejects unchanged plans and security violations while accepting genuine pivots', () => {
  const previousPlan = [
    { id: 's1', title: 'Step A', status: 'pending' },
    { id: 's2', title: 'Step B', status: 'pending' }
  ];

  // 1. Reject unchanged plan
  const unchangedEval = evaluateAlternativeStrategy({
    proposal: { type: 'plan_review', steps: [{ id: 's1', title: 'Step A', status: 'pending' }, { id: 's2', title: 'Step B', status: 'pending' }] },
    previousPlan,
    rationale: { alternativeStrategy: 'replan same' }
  });
  assert.equal(unchangedEval.isGenuineAlternative, false);
  assert.equal(unchangedEval.rejectionCategory, 'unchanged_plan');

  // 2. Reject security boundary violation (unauthorized tool)
  const secEval = evaluateAlternativeStrategy({
    proposal: { type: 'tool_call', tool: 'run_command', arguments: { command: 'rm -rf /' } },
    allowedToolNames: ['read_file', 'write_file'],
    securityCheckFn: () => ({ allowed: false, reason: 'Disallowed sensitive command' }),
    rationale: { alternativeStrategy: 'delete root' }
  });
  assert.equal(secEval.isGenuineAlternative, false);
  assert.equal(secEval.rejectionCategory, 'security_boundary_violation');

  // 3. Accept genuine alternative tool call
  const validEval = evaluateAlternativeStrategy({
    proposal: { type: 'tool_call', tool: 'diagnose', arguments: { scope: 'system' } },
    allowedToolNames: ['diagnose', 'read_file', 'write_file'],
    securityCheckFn: () => ({ allowed: true }),
    rationale: { alternativeStrategy: 'Diagnose system health' }
  });
  assert.equal(validEval.isGenuineAlternative, true);
  assert.equal(validEval.differenceType, 'diagnostic_investigation');
});

test('Runtime E2E: loop detection triggers AER intervention, validates strategy, recovers, and completes task', async t => {
  const { workspace, store } = await makeEnv(t);
  let step = 0;
  const provider = {
    async complete(messages) {
      step += 1;
      const prompt = String(messages?.[1]?.content || '');
      if (step <= 3) {
        return { type: 'tool_call', tool: 'run_command', arguments: { command: 'exit 1' } };
      }
      if (/REASONING INTERVENTION REQUIRED/i.test(prompt)) {
        return {
          type: 'final',
          text: JSON.stringify({
            whatWentWrong: 'The build command returned exit code 1 repeatedly.',
            whyPreviousFailed: 'Syntax error in source file preventing successful compilation.',
            assumptionsToReconsider: 'Assuming raw exit 1 would clear itself without edits.',
            alternativeStrategy: 'Use diagnose tool to check logs and inspect syntax.',
            verificationPlan: 'Run diagnose and report clean system health.',
            nextAction: { type: 'tool_call', tool: 'diagnose', arguments: { scope: 'system' } }
          })
        };
      }
      return { type: 'final', text: 'Recovered and verified system health.' };
    }
  };

  const runtime = new AgentRuntime({ workspace, store, settings: BASE_SETTINGS, provider, rethinkActions: false });
  const task = store.createTask({ goal: 'Fix build failure loop', actorId: 'local-owner', actorRole: 'owner', conversationId: 'local-dashboard' });
  const done = await runtime.run(task.id);

  assert.equal(done.status, 'completed');
  assert.match(done.result, /Recovered and verified system health/);
  const traces = store.listTaskTraces(task.id).map(tr => tr.event);
  assert.ok(traces.includes('task.reasoning_intervention_started'));
  assert.ok(traces.includes('task.recovering'));
});
