import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../apps/server/lib/store.mjs';
import { AgentRuntime } from '../apps/agent/engine.mjs';
import {
  TaskCommunicationService,
  TASK_COMM_EVENTS,
  PAUSE_REASONS,
  ERROR_STATES,
  TaskAwarenessState,
  TaskCommDeliveryQueue,
  buildRecipientContext,
  buildTaskCommBriefing,
  classifyTaskError,
  computeDynamicEta,
  evaluateCommPolicy,
  splitMessageForWhatsApp,
  validateModelUpdateHonesty
} from '../apps/agent/task-communication/index.mjs';

async function makeTempEnv() {
  const dir = mkdtempSync(join(tmpdir(), 'emma-task-comm-'));
  const store = await new Store(join(dir, 'emma.sqlite')).open();
  const cleanup = () => {
    try { store.close(); } catch {}
    rmSync(dir, { recursive: true, force: true });
  };
  return { dir, store, cleanup };
}

function makeTask(store, overrides = {}) {
  return store.createTask({
    conversationId: overrides.conversationId || '15550001111@s.whatsapp.net',
    actorId: overrides.actorId || '15550001111@s.whatsapp.net',
    actorRole: overrides.actorRole || 'owner',
    goal: overrides.goal || 'Process project report',
    status: overrides.status || 'running'
  });
}

test('Scenario 1: Short task stays quiet with no unnecessary updates', async () => {
  const { store, cleanup } = await makeTempEnv();
  try {
    const task = makeTask(store, { goal: 'Check current time' });
    const sent = [];
    let modelCalls = 0;

    const svc = new TaskCommunicationService({
      store,
      deliverFn: async payload => { sent.push(payload); return { ok: true, messageId: 'm1' }; },
      completeFn: async () => {
        modelCalls += 1;
        return JSON.stringify({ shouldSend: true, text: 'Started your quick task.' });
      }
    });

    const startRes = await svc.handleEvent({
      taskId: task.id,
      task,
      eventType: TASK_COMM_EVENTS.TASK_INITIATED,
      summary: task.goal
    });
    assert.equal(startRes.communicated, false);
    assert.equal(modelCalls, 0);
    assert.equal(sent.length, 0);

    const elapsedShort = await svc.handleEvent({
      taskId: task.id,
      task,
      eventType: TASK_COMM_EVENTS.PROGRESS_UPDATE,
      summary: 'Still quick',
      nowMs: Date.parse(task.createdAt) + 2_000
    });
    assert.equal(elapsedShort.communicated, false);
    assert.equal(modelCalls, 0);
    assert.equal(sent.length, 0);
  } finally {
    cleanup();
  }
});

test('Scenario 2: Long-running task receives meaningful model-mediated progress updates', async () => {
  const { store, cleanup } = await makeTempEnv();
  try {
    const task = makeTask(store, { goal: 'Audit 12 service repositories and build summary' });
    const sent = [];
    const seenBriefings = [];

    const svc = new TaskCommunicationService({
      store,
      deliverFn: async payload => { sent.push(payload); return { ok: true, messageId: `msg-${sent.length}` }; },
      completeFn: async messages => {
        seenBriefings.push(messages[1].content);
        return JSON.stringify({
          shouldSend: true,
          text: 'I finished auditing the first 4 repositories and found two outdated dependencies. Moving onto the API services next.'
        });
      }
    });

    const state = svc.getOrCreateState(task);
    state.addMilestone({ id: 's1', title: 'Audited 4 core repositories', durationMs: 25_000 });
    state.setCurrentOperation('Auditing API services', {
      remainingWork: ['Audit API services', 'Generate summary report'],
      meaningful: true
    });
    state.updateEta({ remainingSteps: 2, completedSteps: 1 });
    svc.persistState(task.id);

    const res = await svc.handleEvent({
      taskId: task.id,
      task,
      eventType: TASK_COMM_EVENTS.STAGE_COMPLETED,
      summary: 'Audited 4 core repositories',
      meaningful: true,
      nowMs: Date.now() + 30_000
    });

    assert.equal(res.communicated, true);
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /4 repositories/i);
    assert.equal(seenBriefings.length, 1);
    assert.match(seenBriefings[0], /Audited 4 core repositories/);
    assert.equal(svc.getOrCreateState(task.id).previousUpdates.length, 1);
  } finally {
    cleanup();
  }
});

test('Scenario 3: Paused task explains all 6 required elements and blocks false "still running" claims', async () => {
  const { store, cleanup } = await makeTempEnv();
  try {
    const task = makeTask(store, { goal: 'Deploy database migration' });
    const state = TaskAwarenessState.hydrate(null, {
      taskId: task.id,
      conversationId: task.conversationId,
      actorId: task.actorId,
      actorRole: 'owner',
      originalGoal: task.goal
    });
    state.addMilestone({ id: 'm1', title: 'Backed up schema snapshot' });
    state.markPaused({
      reason: PAUSE_REASONS.AWAITING_USER_APPROVAL,
      requiresApproval: true,
      message: 'Waiting for owner confirmation before applying destructive schema migration.'
    });

    const briefing = buildTaskCommBriefing({
      state,
      eventType: TASK_COMM_EVENTS.APPROVAL_REQUIRED,
      eventSummary: 'Approval needed for schema migration'
    });

    // Briefing carries factual context for all 6 elements
    assert.equal(briefing.pause.reason, PAUSE_REASONS.AWAITING_USER_APPROVAL);
    assert.equal(briefing.pause.stillRunning, false);
    assert.equal(briefing.pause.requiresUserAction, true);
    assert.ok(briefing.pause.expectedResumeCondition);
    assert.equal(briefing.completedMilestones[0].title, 'Backed up schema snapshot');

    // Honesty guard rejects false "still running" claim when paused
    const badCheck = validateModelUpdateHonesty({
      text: 'I paused the migration, but it is still running in the background.',
      state,
      eventType: TASK_COMM_EVENTS.TASK_PAUSED
    });
    assert.equal(badCheck.ok, false);
    assert.equal(badCheck.reason, 'false_still_running_claim');

    // Honesty guard rejects generic boilerplate
    const genericCheck = validateModelUpdateHonesty({
      text: 'Task paused.',
      state,
      eventType: TASK_COMM_EVENTS.TASK_PAUSED
    });
    assert.equal(genericCheck.ok, false);
    assert.equal(genericCheck.reason, 'generic_boilerplate');

    // Honest complete pause message passes
    const goodCheck = validateModelUpdateHonesty({
      text: 'I backed up the schema and paused before applying the migration because it removes an old column. Nothing is running right now—I am holding here until you confirm. Reply approve to resume.',
      state,
      eventType: TASK_COMM_EVENTS.TASK_PAUSED
    });
    assert.equal(goodCheck.ok, true);
  } finally {
    cleanup();
  }
});

test('Scenario 4: External dependency unavailable classifies accurately and marks ETA unavailable', () => {
  const err = Object.assign(new Error('connect ECONNREFUSED 10.0.0.4:5432'), { code: 'ECONNREFUSED' });
  const classified = classifyTaskError(err);
  assert.equal(classified.pauseReason, PAUSE_REASONS.DEPENDENCY_UNAVAILABLE);
  assert.equal(classified.recoverable, true);

  const eta = computeDynamicEta({
    remainingSteps: 3,
    completedSteps: 1,
    stepDurationsMs: [20_000],
    externalWait: true,
    previousEta: { reliable: true, estimatedMinMs: 40_000, estimatedMaxMs: 80_000 }
  });
  assert.equal(eta.reliable, false);
  assert.equal(eta.reason, 'external_dependency_unknown');
  assert.equal(eta.changedSignificantly, true);
});

test('Scenario 5: API rate limiting is classified separately with recoverable wait state', () => {
  const err = Object.assign(new Error('429 Too Many Requests: rate limit exceeded'), { statusCode: 429 });
  const state = new TaskAwarenessState({
    taskId: 't-rate',
    originalGoal: 'Sync API records'
  });
  const pauseMeta = state.markPaused({
    code: 'HTTP_429',
    message: err.message,
    retryable: true
  });
  assert.equal(pauseMeta.reason, PAUSE_REASONS.RATE_LIMITED);
  assert.equal(pauseMeta.stillRunning, true);
  assert.equal(pauseMeta.recoverable, true);
  assert.equal(pauseMeta.requiresUserAction, false);
});

test('Scenario 6: Execution error triggers recovery and marks recovered only when verified', () => {
  const state = new TaskAwarenessState({ taskId: 't-rec', originalGoal: 'Fetch config' });
  const initialErr = state.recordError(
    { code: 'ETIMEDOUT', message: 'Upstream timed out' },
    { action: 'retry with backoff', recovered: false, verified: false, attempts: 1 }
  );
  assert.equal(initialErr.state, ERROR_STATES.INVESTIGATING);
  assert.equal(initialErr.verified, false);

  const unverifiedClaim = validateModelUpdateHonesty({
    text: 'I have fixed the error and everything is resolved.',
    state,
    eventType: TASK_COMM_EVENTS.ERROR_ENCOUNTERED
  });
  assert.equal(unverifiedClaim.ok, false);
  assert.equal(unverifiedClaim.reason, 'unverified_fix_claim');

  const recoveredErr = state.recordError(
    { code: 'ETIMEDOUT', message: 'Upstream timed out' },
    { action: 'retried via backup endpoint', recovered: true, verified: true, attempts: 2 }
  );
  assert.equal(recoveredErr.state, ERROR_STATES.RECOVERED);
  assert.equal(recoveredErr.verified, true);
});

test('Scenario 7: Recovery fails and escalates to user intervention', () => {
  const authErr = classifyTaskError(
    { code: 'UNAUTHORIZED', message: '401 invalid API token', retryable: false },
    { recoveryAttempted: true, recovered: false, attempts: 2 }
  );
  assert.equal(authErr.pauseReason, PAUSE_REASONS.AUTHENTICATION_FAILURE);
  assert.equal(authErr.state, ERROR_STATES.REQUIRES_USER_INTERVENTION);
  assert.equal(authErr.requiresUserAction, true);

  const exhaustedErr = classifyTaskError(
    { code: 'ETIMEDOUT', message: 'Timed out after retries', retryable: true },
    { recoveryAttempted: true, recovered: false, attempts: 3, maxRetries: 2 }
  );
  assert.equal(exhaustedErr.state, ERROR_STATES.REQUIRES_USER_INTERVENTION);
  assert.equal(exhaustedErr.requiresUserAction, true);
});

test('Scenario 8: ETA changes meaningfully on unexpected delay and suppresses minor jitter', () => {
  const state = new TaskAwarenessState({ taskId: 't-eta', originalGoal: 'Render exports' });
  state.recordStepDuration(15_000);
  state.recordStepDuration(16_000);
  const firstEta = state.updateEta({ remainingSteps: 2, completedSteps: 2 });
  assert.equal(firstEta.reliable, true);
  assert.ok(firstEta.formattedRange);

  // Tiny jitter should NOT trigger changedSignificantly
  const minorEta = state.updateEta({ remainingSteps: 2, completedSteps: 2, stepDurationsMs: [15_000, 16_000, 16_500] });
  assert.equal(minorEta.changedSignificantly, false);

  // Unexpected huge delay / retries SHOULD trigger changedSignificantly
  const delayedEta = state.updateEta({
    remainingSteps: 2,
    completedSteps: 2,
    stepDurationsMs: [15_000, 16_000, 120_000],
    retryCount: 2,
    complexityFactor: 1.5
  });
  assert.equal(delayedEta.reliable, true);
  assert.equal(delayedEta.changedSignificantly, true);
  assert.ok(state.eventLog.some(e => e.type === TASK_COMM_EVENTS.ETA_UPDATED));
});

test('Scenario 9: Process restart marks interrupted task cleanly without losing communication history', async () => {
  const { store, cleanup } = await makeTempEnv();
  try {
    const task = makeTask(store, { goal: 'Long data migration' });
    const svc = new TaskCommunicationService({ store });
    const st = svc.getOrCreateState(task);
    st.addMilestone({ id: 'step-1', title: 'Exported records batch 1' });
    st.recordUserFacingUpdate({ text: 'Finished exporting batch 1; starting batch 2.', eventType: TASK_COMM_EVENTS.PROGRESS_UPDATE });
    svc.persistState(task.id);

    const swept = store.sweepStuckTasks();
    assert.equal(swept, 1);
    const afterRestart = store.getTask(task.id);
    assert.equal(afterRestart.status, 'failed');
    assert.equal(afterRestart.errorCode, 'TASK_INTERRUPTED');

    const comm = afterRestart.checkpoint?.communicationAwareness;
    assert.ok(comm);
    assert.equal(comm.executionStatus, 'interrupted');
    assert.equal(comm.pauseReason, PAUSE_REASONS.PROCESS_TERMINATION);
    assert.equal(comm.pauseMeta?.stillRunning, false);
    assert.equal(comm.completedMilestones[0].title, 'Exported records batch 1');
    assert.equal(comm.previousUpdates.length, 1);
    assert.match(comm.previousUpdates[0].text, /batch 1/i);
  } finally {
    cleanup();
  }
});

test('Scenario 10: Task resumes without losing communication history or prior updates', async () => {
  const { store, cleanup } = await makeTempEnv();
  try {
    const task = makeTask(store, { goal: 'Migrate analytics tables' });
    const svc1 = new TaskCommunicationService({ store });
    const st1 = svc1.getOrCreateState(task);
    st1.addMilestone({ id: 'm1', title: 'Created backup snapshot' });
    st1.recordUserFacingUpdate({ text: 'Backup snapshot done; paused before swap.', eventType: TASK_COMM_EVENTS.TASK_PAUSED });
    st1.markPaused({ reason: PAUSE_REASONS.USER_REQUESTED_PAUSE });
    svc1.persistState(task.id);

    // Simulate a fresh service instance after resume
    const svc2 = new TaskCommunicationService({ store });
    const resumedState = svc2.getOrCreateState(store.getTask(task.id));
    resumedState.markResumed({ fromStatus: 'paused', note: 'User asked to continue' });
    svc2.persistState(task.id);

    assert.equal(resumedState.isResumed, true);
    assert.equal(resumedState.resumeCount, 1);
    assert.equal(resumedState.completedMilestones.length, 1);
    assert.equal(resumedState.previousUpdates.length, 1);
    assert.equal(resumedState.pauseReason, null);
    assert.match(svc2.getPromptSection(task.id), /resumed|Resumed/i);
  } finally {
    cleanup();
  }
});

test('Scenario 11: Different recipients get adapted briefings and non-technical users never receive raw stack traces', async () => {
  const { store, cleanup } = await makeTempEnv();
  try {
    store.saveMemory('owner-1', 'communication_style', 'concise technical developer updates with api details', { kind: 'preference', scope: 'actor' });
    const ownerProfile = buildRecipientContext({
      actorId: 'owner-1',
      actorRole: 'owner',
      conversationId: 'owner-1@s.whatsapp.net',
      store
    });
    const groupMemberProfile = buildRecipientContext({
      actorId: 'member-2',
      actorRole: 'participant',
      conversationId: '120363000111222@g.us',
      store
    });

    assert.equal(ownerProfile.appearsTechnical, true);
    assert.equal(ownerProfile.chatKind, 'dm');
    assert.equal(groupMemberProfile.appearsTechnical, false);
    assert.equal(groupMemberProfile.chatKind, 'group');

    const state = new TaskAwarenessState({ taskId: 't-rec-diff', originalGoal: 'Sync files' });
    const stackCheck = validateModelUpdateHonesty({
      text: 'Something crashed:\n    at uploadFile (/app/uploader.js:42:11)\n    at main (/app/index.js:10:3)',
      state,
      eventType: TASK_COMM_EVENTS.ERROR_ENCOUNTERED,
      allowTechnical: false
    });
    assert.equal(stackCheck.ok, false);
    assert.equal(stackCheck.reason, 'raw_stack_trace');
  } finally {
    cleanup();
  }
});

test('Scenario 12: Multiple simultaneous tasks maintain independent communication states', async () => {
  const { store, cleanup } = await makeTempEnv();
  try {
    const tA = makeTask(store, { goal: 'Generate Q1 report', actorId: 'a@s.whatsapp.net', conversationId: 'a@s.whatsapp.net' });
    const tB = makeTask(store, { goal: 'Restart staging cache', actorId: 'b@s.whatsapp.net', conversationId: 'b@s.whatsapp.net' });
    const svc = new TaskCommunicationService({ store });

    const sA = svc.getOrCreateState(tA);
    const sB = svc.getOrCreateState(tB);
    sA.addMilestone({ id: 'a1', title: 'Fetched Q1 revenue rows' });
    sB.markPaused({ reason: PAUSE_REASONS.DEPENDENCY_UNAVAILABLE, message: 'Redis staging unreachable' });
    svc.persistState(tA.id);
    svc.persistState(tB.id);

    const reloadedA = store.getTask(tA.id).checkpoint.communicationAwareness;
    const reloadedB = store.getTask(tB.id).checkpoint.communicationAwareness;

    assert.equal(reloadedA.completedMilestones[0].title, 'Fetched Q1 revenue rows');
    assert.equal(reloadedA.pauseReason, null);
    assert.equal(reloadedB.completedMilestones.length, 0);
    assert.equal(reloadedB.pauseReason, PAUSE_REASONS.DEPENDENCY_UNAVAILABLE);
  } finally {
    cleanup();
  }
});

test('Scenario 13: Delivery failure persists in SQLite queue, retries with backoff, deduplicates, and splits code blocks safely', async () => {
  const { store, cleanup } = await makeTempEnv();
  try {
    const task = makeTask(store, { goal: 'Send detailed status update' });
    let failCount = 0;
    const delivered = [];

    const queue = new TaskCommDeliveryQueue({
      store,
      baseDelayMs: 50,
      maxAttempts: 3,
      deliverFn: async item => {
        if (failCount < 1) {
          failCount += 1;
          throw new Error('WhatsApp socket temporarily closed');
        }
        delivered.push(item);
        return { ok: true, messageId: `wa-${delivered.length}` };
      }
    });

    const first = await queue.deliver({
      taskId: task.id,
      conversationId: task.conversationId,
      eventType: TASK_COMM_EVENTS.PROGRESS_UPDATE,
      text: 'Important progress update',
      dedupeKey: `dedupe:${task.id}:1`
    });
    assert.equal(first.ok, false);
    assert.equal(delivered.length, 0);

    // Confirm persisted in SQLite queue
    const pendingLater = store.listPendingTaskComms({ nowIso: new Date(Date.now() + 60_000).toISOString(), limit: 10 });
    assert.equal(pendingLater.length, 1);
    assert.equal(pendingLater[0].status, 'retrying');

    // Dedupe prevents duplicate enqueue
    const dup = queue.enqueue({
      taskId: task.id,
      conversationId: task.conversationId,
      eventType: TASK_COMM_EVENTS.PROGRESS_UPDATE,
      text: 'Important progress update',
      dedupeKey: `dedupe:${task.id}:1`
    });
    assert.equal(dup.length, 0);

    // Retry succeeds after backoff window
    const flushed = await queue.flushPending({ nowMs: Date.now() + 60_000 });
    assert.equal(flushed.sent, 1);
    assert.equal(delivered.length, 1);

    // Verify fenced code blocks stay balanced when splitting long messages
    const longMsg = `Summary intro.\n\n\`\`\`js\n${Array.from({ length: 40 }, (_, i) => `const line${i} = ${i};`).join('\n')}\n\`\`\`\n\nClosing note.`;
    const chunks = splitMessageForWhatsApp(longMsg, 220);
    assert.ok(chunks.length >= 2);
    for (const chunk of chunks) {
      const fenceCount = (chunk.match(/```/g) || []).length;
      assert.equal(fenceCount % 2, 0, `Unbalanced code fence in chunk:\n${chunk}`);
    }
  } finally {
    cleanup();
  }
});

test('Scenario 14: AgentRuntime tracks completed task state end-to-end and keeps short task quiet', async () => {
  const { dir, store, cleanup } = await makeTempEnv();
  try {
    const task = makeTask(store, { goal: 'Say hello quickly' });
    const progressSent = [];
    const runtime = new AgentRuntime({
      store,
      settings: { provider: 'mock', model: 'mock' },
      workspace: dir,
      provider: {
        complete: async () => ({
          type: 'final',
          text: 'Done — checked everything and it looks good.'
        })
      }
    });

    const completed = await runtime.run(task.id, {
      onProgress: async text => { progressSent.push(text); return { ok: true, messageId: 'p1' }; }
    });

    assert.equal(completed.status, 'completed');
    assert.equal(progressSent.length, 0);
    const comm = store.getTask(task.id).checkpoint?.communicationAwareness;
    assert.ok(comm);
    assert.equal(comm.executionStatus, 'completed');
    assert.ok(comm.eventLog.some(e => e.type === TASK_COMM_EVENTS.TASK_INITIATED));
    assert.ok(comm.eventLog.some(e => e.type === TASK_COMM_EVENTS.TASK_COMPLETED));
  } finally {
    cleanup();
  }
});

test('Policy suppresses rapid spam updates unless critical or explicit', () => {
  const state = new TaskAwarenessState({
    taskId: 't-pol',
    originalGoal: 'Long build',
    createdAt: new Date(40_000).toISOString()
  });
  state.lastUpdateSentAt = new Date(100_000).toISOString();

  const spam = evaluateCommPolicy({
    state,
    eventType: TASK_COMM_EVENTS.PROGRESS_UPDATE,
    nowMs: 105_000
  });
  assert.equal(spam.shouldConsider, false);
  assert.equal(spam.reason, 'cooldown_active');

  const critical = evaluateCommPolicy({
    state,
    eventType: TASK_COMM_EVENTS.APPROVAL_REQUIRED,
    nowMs: 105_000
  });
  assert.equal(critical.shouldConsider, true);
  assert.equal(critical.allowSuppress, false);
});
