import test from 'node:test';
import assert from 'node:assert/strict';
import {
  EVIDENCE_STATES,
  FAILURE_ROOT_CAUSES,
  REASONING_TIERS,
  assessReasoningEffort,
  assessUncertainty,
  buildContextRetrievalHints,
  classifyOutcomeEvidence,
  diagnoseFailureAndAdapt,
  evaluateAlternatives,
  evaluatePlanConsistency,
  evaluateReasoningEfficiency,
  validateLessonCandidate,
  verifyPreExecutionDecision
} from '../apps/agent/reasoning.mjs';

test('adaptive reasoning effort scales across trivial, standard, complex, and failing tasks', () => {
  const trivial = assessReasoningEffort({ goal: 'hey', purpose: 'task', toolCount: 0 });
  assert.equal(trivial.tier, REASONING_TIERS.MINIMAL);
  assert.equal(trivial.providerEffort, 'low');

  const review = assessReasoningEffort({ goal: 'Audit auth flow', purpose: 'response_review', priorErrors: 0 });
  assert.equal(review.providerEffort, 'low');

  const complex = assessReasoningEffort({
    goal: 'Architect and implement a distributed security audit and database schema migration with benchmark verification',
    purpose: 'task',
    toolCount: 8,
    hasPlan: true,
    todoCount: 5,
    priorErrors: 2
  });
  assert.equal(complex.tier, REASONING_TIERS.DEEP);
  assert.equal(complex.providerEffort, 'high');
  assert.equal(complex.precisionSensitive, true);
});

test('plan consistency detects dependency violations, drift, missing verification, and stalled plans', () => {
  const inv = evaluatePlanConsistency({
    goal: 'Refactor backend',
    activePlan: [
      { id: 's1', title: 'Inspect code', status: 'pending' },
      { id: 's2', title: 'Patch module', status: 'completed', dependsOn: ['s1'] }
    ]
  });
  assert.equal(inv.consistent, false);
  assert.ok(inv.issues.some(i => i.code === 'DEPENDENCY_ORDER_VIOLATION'));

  const drift = evaluatePlanConsistency({
    goal: 'Fix bug',
    activePlan: [{ id: 's1', title: 'Fix', status: 'pending' }],
    todoList: [{ id: 't1', title: 'Fix', status: 'completed' }]
  });
  assert.ok(drift.issues.some(i => i.code === 'PLAN_TODO_DRIFT'));

  const noVerify = evaluatePlanConsistency({
    goal: 'Architect and migrate database schema',
    activePlan: [
      { id: 's1', title: 'Read files', status: 'completed' },
      { id: 's2', title: 'Edit schema', status: 'pending' },
      { id: 's3', title: 'Ship', status: 'pending' }
    ]
  });
  assert.ok(noVerify.issues.some(i => i.code === 'MISSING_VERIFICATION_STEP'));

  const stalled = evaluatePlanConsistency({
    goal: 'Investigate error',
    activePlan: [{ id: 's1', title: 'Check logs', status: 'pending' }],
    toolResults: Array.from({ length: 6 }, () => ({ tool: 'run_command' }))
  });
  assert.ok(stalled.issues.some(i => i.code === 'PLAN_STALLED'));
});

test('pre-execution decision verification and post-execution evidence hierarchy work strictly', () => {
  const blocked = verifyPreExecutionDecision({
    tool: 'write_file',
    args: { path: '' },
    goal: 'update config',
    priorFailedSameSignature: true
  });
  assert.equal(blocked.proceed, false);
  assert.equal(blocked.recommendation, 'rethink_or_verify');

  const unverifiedAll = verifyPreExecutionDecision({
    tool: 'whatsapp_operation',
    args: { operation: 'send_text', mentionAll: true },
    goal: 'Reply to Mike about dinner'
  });
  assert.equal(unverifiedAll.proceed, false);
  assert.ok(unverifiedAll.concerns.some(c => c.code === 'UNJUSTIFIED_MENTION_ALL'));

  assert.equal(classifyOutcomeEvidence({ hasPlan: true, toolResults: [] }).state, EVIDENCE_STATES.PLANNED);
  assert.equal(classifyOutcomeEvidence({ toolResults: [{ tool: 'write_file' }], hasUnresolvedError: true }).state, EVIDENCE_STATES.ATTEMPTED);
  assert.equal(classifyOutcomeEvidence({ toolResults: [{ tool: 'write_file' }], hasMutation: true, verificationPassed: false }).state, EVIDENCE_STATES.COMPLETED);
  assert.equal(classifyOutcomeEvidence({ toolResults: [{ tool: 'write_file' }], hasMutation: true, verificationPassed: true }).state, EVIDENCE_STATES.VERIFIED);
});

test('alternative evaluator only triggers for multiple viable approaches and respects weighting', () => {
  const single = evaluateAlternatives({ candidates: [{ id: 'only_one', effectiveness: 0.8 }] });
  assert.equal(single.triggered, false);

  const multi = evaluateAlternatives({
    candidates: [
      { id: 'risky_fast', effectiveness: 0.9, safety: 0.3, reversibility: 0.2, costEfficiency: 0.9, simplicity: 0.8 },
      { id: 'safe_reversible', effectiveness: 0.85, safety: 0.95, reversibility: 0.95, costEfficiency: 0.7, simplicity: 0.75 }
    ],
    precisionSensitive: true
  });
  assert.equal(multi.triggered, true);
  assert.equal(multi.selected.id, 'safe_reversible');
});

test('uncertainty detection flags contradictions, missing info, assumptions, and builds L4 retrieval hints', () => {
  const unc = assessUncertainty({
    goal: 'Check exact security policy in config',
    toolResults: [
      { tool: 'read_file', result: { ok: true } },
      { tool: 'read_file', result: { ok: false, error: 'ENOENT' } }
    ],
    compressedSegmentsCount: 2,
    sourceRefs: [{ id: 'ctx_111122223333', category: 'tool_output', chars: 4200, label: 'policy output' }]
  });
  assert.equal(unc.hasContradictions, true);
  assert.equal(unc.needsSourceDetail, true);
  assert.equal(unc.action, 'retrieve_context');
  assert.ok(unc.confidence < 0.75);

  const hints = buildContextRetrievalHints({
    uncertainty: unc,
    sourceRefs: [{ id: 'ctx_111122223333', category: 'tool_output', chars: 4200, label: 'policy output' }],
    query: 'security policy'
  });
  assert.equal(hints.length, 1);
  assert.equal(hints[0].id, 'ctx_111122223333');
});

test('failure-driven reconsideration classifies root causes and circuit-breaks repeated failures', () => {
  assert.equal(diagnoseFailureAndAdapt({ errorCode: 'OWNER_ONLY_ACTION' }).rootCause, FAILURE_ROOT_CAUSES.PERMISSION);
  assert.equal(diagnoseFailureAndAdapt({ errorCode: 'PROVIDER_TIMEOUT' }).retryable, true);
  assert.equal(diagnoseFailureAndAdapt({ errorCode: 'PROVIDER_TIMEOUT', retryCount: 2, maxRetries: 2 }).circuitBreak, true);
  assert.equal(diagnoseFailureAndAdapt({ errorCode: 'ENOENT', errorMessage: 'no such file' }).rootCause, FAILURE_ROOT_CAUSES.CONTEXT);
  assert.equal(diagnoseFailureAndAdapt({ errorCode: 'AGENT_LOOP_STUCK' }).rootCause, FAILURE_ROOT_CAUSES.PLANNING);
  assert.equal(diagnoseFailureAndAdapt({ errorCode: 'SYNTAXERROR', errorMessage: 'unexpected token' }).rootCause, FAILURE_ROOT_CAUSES.IMPLEMENTATION);
  assert.equal(diagnoseFailureAndAdapt({ errorCode: 'WHATSAPP_NOT_CONNECTED' }).rootCause, FAILURE_ROOT_CAUSES.EXTERNAL_SERVICE);
  assert.equal(diagnoseFailureAndAdapt({ errorCode: 'CAPABILITY_UNSUPPORTED' }).rootCause, FAILURE_ROOT_CAUSES.TOOL);
});

test('post-task learning validation gate and reasoning efficiency evaluator enforce safety', () => {
  assert.equal(validateLessonCandidate({ evidenceState: EVIDENCE_STATES.VERIFIED, verificationPassed: true, touchesProtectedPolicy: true, summary: 'change policy' }).accepted, false);
  assert.equal(validateLessonCandidate({ evidenceState: EVIDENCE_STATES.VERIFIED, verificationPassed: true, touchesWorkingCodeAutonomously: true, summary: 'edit core' }).accepted, false);
  assert.equal(validateLessonCandidate({ evidenceState: EVIDENCE_STATES.COMPLETED, verificationPassed: false, summary: 'unverified lesson' }).accepted, false);
  assert.equal(validateLessonCandidate({ evidenceState: EVIDENCE_STATES.VERIFIED, verificationPassed: true, summary: 'Verified fix via targeted test' }).accepted, true);

  const over = evaluateReasoningEfficiency({ steps: 1, effortHistory: ['high'], verified: true });
  assert.equal(over.overThinking, true);
  const under = evaluateReasoningEfficiency({ steps: 4, effortHistory: ['low', 'low'], failed: true });
  assert.equal(under.underThinking, true);
});
