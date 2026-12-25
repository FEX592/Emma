import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  normalizeStepStatus,
  normalizeExecutionPlan,
  applyExecutionPlanAction,
  summarizeExecutionPlan,
  getActiveExecutionStep,
  estimateExecutionProgressPct,
  hasDistinctMultiOutboundPlan,
  canTransitionTaskStatus,
  assertValidTaskTransition,
  createOutboundLedgerEntry,
  upsertOutboundLedgerEntry,
  summarizeOutboundLedger,
  findDeliveredOutboundMatch,
  attachOutboundRefToStep,
  isProgressTextDuplicate,
  shouldEmitMidTaskUpdate,
  buildMidTaskProgressMessage
} from '../apps/agent/task-plan.mjs';
import { Store } from '../apps/server/lib/store.mjs';
import { evaluateTaskConfirmation } from '../apps/agent/task-review.mjs';
import { AgentRuntime, toolsFor } from '../apps/agent/engine.mjs';
import { createApp } from '../apps/server/server.mjs';
import { ChatSelector } from '../apps/agent/chat-selector.mjs';
import { DEFAULT_CHAT_ACCESS } from '../apps/server/lib/settings.mjs';

const OWNER_TOOLS = toolsFor('owner');

function makeTempSettings() {
  return {
    get: () => ({}),
    getSafe: () => ({}),
    resolveModel: () => ({ provider: 'mock', model: 'mock-1' })
  };
}

test('pure task-plan helpers enforce sequential steps, dependsOn, advance, and preserve completed evidence on revision', () => {
  assert.equal(normalizeStepStatus('fail'), 'failed');
  assert.equal(normalizeStepStatus('errored'), 'failed');
  assert.equal(normalizeStepStatus('done'), 'completed');
  assert.equal(normalizeStepStatus('ongoing'), 'in_progress');

  const created = applyExecutionPlanAction([], {
    action: 'plan_set',
    steps: [
      { id: 's1', title: 'Inspect recipients', status: 'pending' },
      { id: 's2', title: 'Send summary to Alice', target: 'alice@s.whatsapp.net', dependsOn: ['s1'], isOutbound: true },
      { id: 's3', title: 'Send summary to Bob', target: 'bob@s.whatsapp.net', dependsOn: ['s1'], isOutbound: true }
    ]
  });
  assert.equal(created.changed, true);
  assert.equal(created.executionPlan.length, 3);
  assert.equal(hasDistinctMultiOutboundPlan(created.executionPlan), true);
  assert.equal(estimateExecutionProgressPct(created.executionPlan), 0);

  // Starting s2 before dependency s1 is closed must throw TASK_INVALID_STATE
  assert.throws(() => applyExecutionPlanAction(created.executionPlan, {
    action: 'plan_step_start',
    stepId: 's2'
  }), err => err.code === 'TASK_INVALID_STATE' && /waiting on step/i.test(err.message));

  // Start s1
  const startedS1 = applyExecutionPlanAction(created.executionPlan, {
    action: 'plan_step_start',
    stepId: 's1'
  });
  assert.equal(startedS1.executionPlan[0].status, 'in_progress');
  assert.equal(startedS1.executionPlan[0].attempts, 1);
  assert.equal(getActiveExecutionStep(startedS1.executionPlan).id, 's1');

  // Complete s1 with evidence
  const doneS1 = applyExecutionPlanAction(startedS1.executionPlan, {
    action: 'plan_step_complete',
    stepId: 's1',
    evidence: 'Verified Alice and Bob JIDs'
  });
  assert.equal(doneS1.executionPlan[0].status, 'completed');
  assert.equal(doneS1.executionPlan[0].evidence, 'Verified Alice and Bob JIDs');

  // Advance should move directly to s2 and mark it in_progress
  const adv = applyExecutionPlanAction(doneS1.executionPlan, { action: 'plan_advance' });
  assert.equal(adv.executionPlan[1].status, 'in_progress');
  assert.equal(getActiveExecutionStep(adv.executionPlan).id, 's2');

  // Revising the plan preserves completed step s1 and its evidence
  const withRef = attachOutboundRefToStep(adv.executionPlan, 's2', 'out-1');
  const revised = applyExecutionPlanAction(withRef, {
    action: 'plan_set',
    steps: [
      { id: 's1', title: 'Inspect recipients', status: 'pending' },
      { id: 's2', title: 'Send summary to Alice', target: 'alice@s.whatsapp.net', status: 'pending' },
      { id: 's3', title: 'Send summary to Bob', target: 'bob@s.whatsapp.net', status: 'pending' },
      { id: 's4', title: 'Report final confirmation', status: 'pending' }
    ]
  });
  const s1After = revised.executionPlan.find(s => s.id === 's1');
  const s2After = revised.executionPlan.find(s => s.id === 's2');
  assert.equal(s1After.status, 'completed');
  assert.equal(s1After.evidence, 'Verified Alice and Bob JIDs');
  assert.ok(s2After.outboundRefs.includes('out-1'));
  assert.equal(revised.executionPlan.length, 4);

  // Starting s3 while s2 is in_progress without allowParallel must throw TASK_INVALID_STATE
  assert.throws(() => applyExecutionPlanAction(revised.executionPlan, {
    action: 'plan_step_start',
    stepId: 's3'
  }), err => err.code === 'TASK_INVALID_STATE' && /already in_progress/i.test(err.message));

  // Summary reports accurate totals
  const summary = summarizeExecutionPlan(revised.executionPlan);
  assert.equal(summary.total, 4);
  assert.equal(summary.completed, 1);
  assert.equal(summary.open, 3);
});

test('task state transitions reject invalid moves and allow explicit retry', () => {
  assert.equal(canTransitionTaskStatus('running', 'paused'), true);
  assert.equal(canTransitionTaskStatus('paused', 'queued'), true);
  assert.equal(canTransitionTaskStatus('cancelled', 'completed'), false);
  assert.equal(canTransitionTaskStatus('completed', 'running'), false);
  assert.equal(canTransitionTaskStatus('completed', 'queued', { explicitRetry: false }), false);
  assert.equal(canTransitionTaskStatus('completed', 'queued', { explicitRetry: true }), true);
  assert.equal(canTransitionTaskStatus('cancelled', 'queued', { explicitRetry: true }), true);

  assert.throws(() => assertValidTaskTransition('cancelled', 'completed', { action: 'complete' }), err => err.code === 'TASK_INVALID_STATE');
  assert.throws(() => assertValidTaskTransition('completed', 'running', { action: 'resume' }), err => err.code === 'TASK_INVALID_STATE');
});

test('outbound ledger and mid-task progress gating work deterministically', () => {
  const e1 = createOutboundLedgerEntry({
    stepId: 's2',
    operation: 'send_text',
    kind: 'send_text',
    targetJid: 'alice@s.whatsapp.net',
    text: 'Quarterly update attached',
    dedupeKey: 'text:alice:hash1',
    status: 'pending'
  });
  let ledger = upsertOutboundLedgerEntry([], e1).ledger;
  ledger = upsertOutboundLedgerEntry(ledger, {
    id: e1.id,
    stepId: 's2',
    operation: 'send_text',
    targetJid: 'alice@s.whatsapp.net',
    text: 'Quarterly update attached',
    dedupeKey: 'text:alice:hash1',
    messageId: 'wa-msg-1',
    status: 'sent'
  }).ledger;
  ledger = upsertOutboundLedgerEntry(ledger, {
    stepId: 's3',
    operation: 'send_text',
    targetJid: 'bob@s.whatsapp.net',
    text: 'Quarterly update attached',
    status: 'failed',
    errorCode: 'RECIPIENT_UNREACHABLE',
    error: 'Network timeout'
  }).ledger;

  const sum = summarizeOutboundLedger(ledger);
  assert.equal(sum.total, 2);
  assert.equal(sum.sent, 1);
  assert.equal(sum.failed, 1);
  assert.ok(findDeliveredOutboundMatch(ledger, { targetJid: 'alice@s.whatsapp.net', operation: 'send_text', text: 'Quarterly update attached' }));
  assert.equal(findDeliveredOutboundMatch(ledger, { targetJid: 'bob@s.whatsapp.net', operation: 'send_text', text: 'Quarterly update attached' }), null);

  // Progress update gating
  const oneStepSummary = summarizeExecutionPlan(normalizeExecutionPlan([{ id: 's1', title: 'Quick reply', status: 'completed' }]));
  const multiSummary = summarizeExecutionPlan(normalizeExecutionPlan([
    { id: 's1', title: 'Gather stats', status: 'completed' },
    { id: 's2', title: 'Send Alice', status: 'in_progress' },
    { id: 's3', title: 'Send Bob', status: 'pending' }
  ]));

  // Suppress trivial 1-step, quiet, pure-voice, duplicate, and capped updates
  assert.equal(shouldEmitMidTaskUpdate({ reason: 'step_milestone', enabled: true, planSummary: oneStepSummary, step: 2, toolResultsCount: 2 }).shouldSend, false);
  assert.equal(shouldEmitMidTaskUpdate({ reason: 'step_milestone', enabled: true, quietAction: true, planSummary: multiSummary, step: 3, toolResultsCount: 3 }).shouldSend, false);
  assert.equal(shouldEmitMidTaskUpdate({ reason: 'step_milestone', enabled: true, pureVoiceRequest: true, planSummary: multiSummary, step: 3, toolResultsCount: 3 }).shouldSend, false);
  assert.equal(shouldEmitMidTaskUpdate({ reason: 'step_milestone', enabled: true, updatesSent: 4, maxUpdates: 4, planSummary: multiSummary, step: 4, toolResultsCount: 4 }).shouldSend, false);
  assert.equal(isProgressTextDuplicate('Step 1 of 3 done — moving to next step.', ['Step 1 of 3 done, moving to next step!']), true);

  // Allow first milestone on multi-step plan
  assert.equal(shouldEmitMidTaskUpdate({
    reason: 'step_milestone',
    enabled: true,
    now: 5_000,
    taskStartedAtMs: 1_000,
    lastUpdateAtMs: 0,
    updatesSent: 0,
    maxUpdates: 4,
    planSummary: multiSummary,
    step: 3,
    toolResultsCount: 2
  }).shouldSend, true);

  // Enforce cooldown on subsequent milestone
  assert.equal(shouldEmitMidTaskUpdate({
    reason: 'step_milestone',
    enabled: true,
    now: 9_000,
    taskStartedAtMs: 1_000,
    lastUpdateAtMs: 5_000,
    updatesSent: 1,
    maxUpdates: 4,
    minCooldownMs: 8_000,
    planSummary: multiSummary,
    step: 4,
    toolResultsCount: 3
  }).shouldSend, false);

  const builtMsg = buildMidTaskProgressMessage({ planSummary: multiSummary, outboundSummary: sum, reason: 'step_milestone' });
  assert.match(builtMsg, /step\s+\d+\/3/i);
});

test('Store persists executionPlan, outboundLog, retryCount, pauseReason, redacts secrets, enforces ownership & transitions', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'emma-task-plan-store-'));
  const dbPath = join(dir, 'emma.sqlite');
  let store = new Store(dbPath);
  await store.open();
  t.after(async () => {
    try { store?.close?.(); } catch {}
    await rm(dir, { recursive: true, force: true });
  });

  const ownerActor = 'whatsapp:15550001111';
  const otherActor = 'whatsapp:15559998888';
  const task = store.createTask({
    goal: 'Send monthly updates to Alice and Bob',
    actorId: ownerActor,
    actorRole: 'owner',
    conversationId: '120363000000000001@g.us'
  });

  // Non-owner cannot mutate owner's execution plan
  assert.throws(() => store.updateTaskExecutionPlan(task.id, {
    action: 'plan_set',
    actorId: otherActor,
    isOwner: false,
    steps: [{ id: 's1', title: 'Hijack' }]
  }), err => err.code === 'ACCESS_DENIED');

  // Set plan with secret inside evidence -> must be redacted
  const planRes = store.updateTaskExecutionPlan(task.id, {
    action: 'plan_set',
    actorId: ownerActor,
    isOwner: true,
    steps: [
      { id: 's1', title: 'Check token config', status: 'completed', evidence: 'Found sk-1234567890abcdefghijklmnop in env' },
      { id: 's2', title: 'Notify Alice', target: 'alice@s.whatsapp.net', status: 'in_progress' }
    ]
  });
  assert.equal(planRes.planSummary.total, 2);
  assert.equal(planRes.planSummary.completed, 1);
  assert.doesNotMatch(planRes.executionPlan[0].evidence, /sk-1234567890/);
  assert.equal(planRes.task.todoList.length, 2, 'plan projects to todoList for compatibility');

  // Record outbound entry linked to active step s2
  const outRes = store.recordTaskOutbound(task.id, {
    operation: 'send_text',
    kind: 'send_text',
    targetJid: 'alice@s.whatsapp.net',
    text: 'Update sent with key sk-abcdef123456789012345678',
    messageId: 'wa-out-1',
    status: 'sent'
  });
  assert.equal(outRes.outboundSummary.sent, 1);
  assert.doesNotMatch(outRes.entry.textPreview, /sk-abcdef/);
  const s2WithRef = outRes.task.executionPlan.find(s => s.id === 's2');
  assert.ok(s2WithRef.outboundRefs.includes(outRes.entry.id));

  // Pause stores pauseReason, resume clears it, cancel -> complete throws TASK_INVALID_STATE, retry increments retryCount
  const pausedRes = store.controlTask(task.id, { action: 'pause', actorId: ownerActor, isOwner: true, note: 'Waiting for Bob number' });
  assert.equal(pausedRes.task.status, 'paused');
  assert.equal(pausedRes.task.pauseReason, 'Waiting for Bob number');

  const resumedRes = store.controlTask(task.id, { action: 'resume', actorId: ownerActor, isOwner: true });
  assert.equal(resumedRes.task.status, 'queued');
  assert.equal(resumedRes.task.pauseReason, null);

  const cancelledRes = store.controlTask(task.id, { action: 'cancel', actorId: ownerActor, isOwner: true, note: 'Stopped' });
  assert.equal(cancelledRes.task.status, 'cancelled');
  assert.throws(() => store.controlTask(task.id, { action: 'complete', actorId: ownerActor, isOwner: true }), err => err.code === 'TASK_INVALID_STATE');

  const retriedRes = store.controlTask(task.id, { action: 'retry', actorId: ownerActor, isOwner: true });
  assert.equal(retriedRes.task.status, 'queued');
  assert.equal(retriedRes.task.retryCount, 1);

  // Persist across DB reopen
  store.close();
  store = new Store(dbPath);
  await store.open();
  const reloaded = store.getTask(task.id);
  assert.equal(reloaded.retryCount, 1);
  assert.equal(reloaded.executionPlan.length, 2);
  assert.equal(reloaded.outboundLog.length, 1);
  assert.equal(reloaded.planSummary.total, 2);
  assert.equal(reloaded.outboundSummary.sent, 1);
  const summary = store.getTaskSummary({ actorId: ownerActor });
  assert.ok(Array.isArray(summary.activeTasks));
  const summaryItem = summary.activeTasks.find(item => item.id === task.id);
  assert.ok(summaryItem);
  assert.equal(summaryItem.planSummary.total, 2);
  assert.equal(summaryItem.outboundSummary.sent, 1);
  assert.equal(summaryItem.retryCount, 1);
  assert.ok(reloaded.checkpoint.outboundSummary);
  assert.ok(reloaded.checkpoint.planSummary);
});

test('evaluateTaskConfirmation blocks success claims with unresolved outbound failures and open execution plan steps', () => {
  const plan = normalizeExecutionPlan([
    { id: 's1', title: 'Notify Alice', status: 'completed' },
    { id: 's2', title: 'Notify Bob', status: 'pending' }
  ]);
  const outbound = [
    createOutboundLedgerEntry({ operation: 'send_text', targetJid: 'alice@s.whatsapp.net', status: 'sent', messageId: 'm1' }),
    createOutboundLedgerEntry({ operation: 'send_text', targetJid: 'bob@s.whatsapp.net', status: 'failed', errorCode: 'SEND_FAILED', error: 'timeout' })
  ];

  const badDraft = evaluateTaskConfirmation({
    task: { goal: 'Send updates to Alice and Bob', executionPlan: plan, outboundLog: outbound },
    context: { toolResults: [], executionPlan: plan, outboundLog: outbound },
    proposal: { type: 'final', text: 'Done! All messages were sent successfully to both Alice and Bob.' }
  });
  assert.equal(badDraft.confirmed, false);
  const blockerCodes = badDraft.hardBlockers.map(b => b.code);
  assert.ok(blockerCodes.includes('UNRESOLVED_OUTBOUND_FAILURE'));
  assert.ok(blockerCodes.includes('OPEN_PLAN_STEPS'));

  const honestPlan = [
    { id: 's1', title: 'Notify Alice', status: 'completed' },
    { id: 's2', title: 'Notify Bob', status: 'failed', error: 'timeout' }
  ];
  const honestDraft = evaluateTaskConfirmation({
    task: { goal: 'Send updates to Alice and Bob', executionPlan: honestPlan, outboundLog: outbound },
    context: { toolResults: [], executionPlan: honestPlan, outboundLog: outbound },
    proposal: { type: 'final', text: 'I sent the update to Alice, but sending to Bob failed due to a timeout (still pending retry).' }
  });
  assert.equal(honestDraft.hardBlockers.some(b => b.code === 'UNRESOLVED_OUTBOUND_FAILURE'), false);
});

test('AgentRuntime executes step-first multi-outbound plan, tracks sent & failed sends, emits milestone updates, and never types while thinking', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'emma-task-plan-agent-'));
  const store = new Store(join(dir, 'emma.sqlite'));
  await store.open();
  t.after(async () => {
    try { store.close(); } catch {}
    await rm(dir, { recursive: true, force: true });
  });

  const chatId = '120363000000000099@g.us';
  const outboundCalls = [];
  const presenceCalls = [];
  const progressUpdates = [];
  const seenPrompts = [];

  const gateway = {
    state: () => ({ state: 'paired', adapter: 'baileys', registered: true }),
    capabilities: () => ['send_text', 'send_presence'],
    executeOperation: async (args) => {
      const op = args?.operation;
      if (op === 'send_presence') {
        presenceCalls.push(args);
        return { ok: true };
      }
      if (op === 'send_text') {
        outboundCalls.push(args);
        if (String(args.jid).includes('bob')) {
          throw new Error('Recipient offline');
        }
        return { ok: true, messageId: `wa-${outboundCalls.length}` };
      }
      return { ok: true };
    }
  };

  let turn = 0;
  const agent = new AgentRuntime({
    store,
    settings: makeTempSettings(),
    workspace: dir,
    gateway,
    rethinkActions: false,
    reviewResponses: false,
    provider: {
      async complete(messages) {
        seenPrompts.push(messages[1]?.content || '');
        turn += 1;
        if (turn === 1) {
          return {
            type: 'tool_call',
            tool: 'manage_tasks',
            arguments: {
              action: 'plan_set',
              steps: [
                { id: 's1', title: 'Send first update to current chat', target: chatId, status: 'pending' },
                { id: 's2', title: 'Send second update to current chat', target: chatId, status: 'pending' },
                { id: 's3', title: 'Notify Bob', target: 'bob@s.whatsapp.net', status: 'pending' }
              ]
            }
          };
        }
        if (turn === 2) {
          return { type: 'tool_call', tool: 'manage_tasks', arguments: { action: 'plan_step_start', stepId: 's1' } };
        }
        if (turn === 3) {
          return { type: 'tool_call', tool: 'whatsapp_operation', arguments: { operation: 'send_text', jid: chatId, text: 'First distinct update.' } };
        }
        if (turn === 4) {
          return { type: 'tool_call', tool: 'manage_tasks', arguments: { action: 'plan_step_complete', stepId: 's1', evidence: 'Sent first update' } };
        }
        if (turn === 5) {
          // Second distinct message to SAME chat under multi-outbound plan must NOT be blocked by already_sent_to_current_chat
          return { type: 'tool_call', tool: 'whatsapp_operation', arguments: { operation: 'send_text', jid: chatId, text: 'Second distinct update.' } };
        }
        if (turn === 6) {
          return { type: 'tool_call', tool: 'manage_tasks', arguments: { action: 'plan_step_start', stepId: 's3' } };
        }
        if (turn === 7) {
          // Thrown error on Bob MUST be captured in outboundLog as failed
          return { type: 'tool_call', tool: 'whatsapp_operation', arguments: { operation: 'send_text', jid: 'bob@s.whatsapp.net', text: 'Update for Bob' } };
        }
        if (turn === 8) {
          return { type: 'tool_call', tool: 'manage_tasks', arguments: { action: 'plan_step_fail', stepId: 's3', error: 'Recipient offline' } };
        }
        if (turn === 9) {
          // Verify outbound_list tool works
          return { type: 'tool_call', tool: 'manage_tasks', arguments: { action: 'outbound_list' } };
        }
        return { type: 'final', text: 'Sent both updates here, and sending to Bob failed because he is offline.' };
      }
    }
  });

  const task = await agent.createTask({
    goal: 'Send two separate updates here and notify Bob too',
    actorId: 'whatsapp:15550001111',
    actorRole: 'owner',
    conversationId: chatId,
    autoTaskProgress: true,
    onProgress: async (text) => {
      progressUpdates.push(text);
      return { ok: true, messageId: `prog-${progressUpdates.length}` };
    }
  });
  await agent.running.get(task.id);
  const done = store.getTask(task.id);
  assert.equal(done.status, 'completed');
  assert.equal(outboundCalls.length, 3, 'both distinct current-chat sends and Bob attempt should execute');
  assert.ok(seenPrompts.some(p => /Defined execution plan/i.test(p)));
  assert.ok(seenPrompts.some(p => /DEFINED STEP EXECUTION/i.test(p)));
  assert.ok(seenPrompts.some(p => /Outbound delivery ledger/i.test(p)));
  assert.equal(done.outboundSummary.failed, 1, 'thrown outbound failure must be tracked in outboundLog');
  assert.ok(done.outboundSummary.sent >= 3, 'two send_text + progress update should be recorded as sent');
  assert.ok(progressUpdates.length >= 1, 'multi-step milestone should emit mid-task update');
  assert.equal(presenceCalls.length, 0, 'AgentRuntime must never emit typing indicator while thinking/running tools');
});

test('AgentRuntime cooperative pause/resume preserves executionPlan and sentOutboundKeys so delivered sends are not repeated', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'emma-task-plan-resume-'));
  const store = new Store(join(dir, 'emma.sqlite'));
  await store.open();
  t.after(async () => {
    try { store.close(); } catch {}
    await rm(dir, { recursive: true, force: true });
  });

  const sentTo = [];
  const gateway = {
    state: () => ({ state: 'paired', adapter: 'baileys', registered: true }),
    capabilities: () => ['send_text'],
    executeOperation: async (args) => {
      if (args?.operation === 'send_text') {
        sentTo.push({ jid: args.jid, text: args.text });
        return { ok: true, messageId: `m-${sentTo.length}` };
      }
      return { ok: true };
    }
  };

  let runTurn = 0;
  let taskIdRef = '';
  const agent = new AgentRuntime({
    store,
    settings: makeTempSettings(),
    workspace: dir,
    gateway,
    rethinkActions: false,
    reviewResponses: false,
    provider: {
      async complete() {
        runTurn += 1;
        if (runTurn === 1) {
          return {
            type: 'tool_call',
            tool: 'manage_tasks',
            arguments: {
              action: 'plan_set',
              steps: [
                { id: 's1', title: 'Send note to Alice', target: 'alice@s.whatsapp.net', status: 'in_progress' },
                { id: 's2', title: 'Send note to Carol', target: 'carol@s.whatsapp.net', status: 'pending' }
              ]
            }
          };
        }
        if (runTurn === 2) {
          return { type: 'tool_call', tool: 'whatsapp_operation', arguments: { operation: 'send_text', jid: 'alice@s.whatsapp.net', text: 'Hello Alice' } };
        }
        if (runTurn === 3) {
          store.controlTask(taskIdRef, { action: 'pause', actorId: 'local-owner', isOwner: true, note: 'Manual pause' });
          return { type: 'tool_call', tool: 'manage_tasks', arguments: { action: 'plan_step_complete', stepId: 's1', evidence: 'Sent to Alice' } };
        }
        // After resume: try repeating Alice (must be blocked) then send Carol
        if (runTurn === 4) {
          return { type: 'tool_call', tool: 'whatsapp_operation', arguments: { operation: 'send_text', jid: 'alice@s.whatsapp.net', text: 'Hello Alice' } };
        }
        if (runTurn === 5) {
          return { type: 'tool_call', tool: 'whatsapp_operation', arguments: { operation: 'send_text', jid: 'carol@s.whatsapp.net', text: 'Hello Carol' } };
        }
        return { type: 'final', text: 'Done sending to Alice and Carol.' };
      }
    }
  });

  const task = await agent.createTask({ goal: 'Notify Alice and Carol separately', actorId: 'local-owner', actorRole: 'owner', conversationId: 'local-dashboard' });
  taskIdRef = task.id;
  await agent.running.get(task.id);
  const paused = store.getTask(task.id);
  assert.equal(paused.status, 'paused');
  assert.equal(paused.outboundLog.length, 1);

  store.controlTask(task.id, { action: 'resume', actorId: 'local-owner', isOwner: true });
  await agent.run(task.id);
  const finished = store.getTask(task.id);
  assert.equal(finished.status, 'completed');
  assert.equal(sentTo.filter(s => s.jid === 'alice@s.whatsapp.net').length, 1, 'Alice must NOT receive a duplicate message after resume');
  assert.equal(sentTo.filter(s => s.jid === 'carol@s.whatsapp.net').length, 1);
});

test('server.mjs allows multiple mid-task progress updates with unique dedupe keys (not capped at 1)', async () => {
  const { readFile } = await import('node:fs/promises');
  const src = await readFile(join(process.cwd(), 'apps/server/server.mjs'), 'utf8');
  assert.match(src, /progressCount >= 4/);
  assert.match(src, /:progress:\$\{seq\}/);
  assert.match(src, /lastProgressAt > 0 && now - lastProgressAt < 8_000/);
  assert.match(src, /progressInFlight/);
  assert.doesNotMatch(src, /if \(progressCount >= 1 \|\| now - lastProgressAt < 8_000\) return null;/);
});

test('AgentRuntime meta-churn guard pauses consecutive plan-only edits with no real tool work', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'emma-plan-churn-'));
  const store = new Store(join(dir, 'emma.sqlite'));
  await store.open();
  t.after(async () => {
    try { store.close(); } catch {}
    await rm(dir, { recursive: true, force: true });
  });

  let step = 0;
  const agent = new AgentRuntime({
    store,
    settings: makeTempSettings(),
    workspace: dir,
    rethinkActions: false,
    reviewResponses: false,
    provider: {
      async complete() {
        step += 1;
        if (step <= 6) {
          return {
            type: 'tool_call',
            tool: 'manage_tasks',
            arguments: {
              action: 'plan_set',
              steps: [{ id: 's1', title: `Plan iteration ${step}`, status: 'pending' }]
            }
          };
        }
        return { type: 'final', text: 'Stopped planning and reporting honestly.' };
      }
    }
  });

  const task = await agent.createTask({ goal: 'Edit plan endlessly', actorId: 'local-owner', actorRole: 'owner', conversationId: 'local-dashboard' });
  await agent.running.get(task.id);
  const traces = store.db.prepare('SELECT event, details_json FROM task_traces WHERE task_id = ?').all(task.id);
  assert.ok(traces.some(tr => tr.event === 'task.paused' && /planning, progress, or TODO/i.test(tr.details_json)), 'meta-churn guard must pause plan-only churn');
});
