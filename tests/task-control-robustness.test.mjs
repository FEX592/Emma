import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../apps/server/lib/store.mjs';
import { AgentRuntime } from '../apps/agent/engine.mjs';

function makeTempSettings() {
  return {
    get: () => ({}),
    getSafe: () => ({}),
    resolveModel: () => ({ provider: 'mock', model: 'mock-1' })
  };
}

function makeTempStore(t, prefix = 'emma-task-ctrl-') {
  return (async () => {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    const store = new Store(join(dir, 'emma.sqlite'));
    await store.open();
    t.after(async () => {
      try { store.close(); } catch {}
      await rm(dir, { recursive: true, force: true });
    });
    return { dir, store };
  })();
}

test('Store.controlTask is idempotent for pause/cancel requests and updates pauseReason only on new explicit note', async t => {
  const { store } = await makeTempStore(t);
  const owner = 'whatsapp:15550001111';
  const task = store.createTask({ goal: 'Compile weekly summary', actorId: owner, actorRole: 'owner', conversationId: 'chat-a' });

  // Pause from queued -> immediately paused
  const p1 = store.controlTask(task.id, { action: 'pause', actorId: owner, isOwner: true, note: 'Waiting on file' });
  assert.equal(p1.changed, true);
  assert.equal(p1.cooperative, false);
  assert.equal(p1.task.status, 'paused');
  assert.equal(p1.task.pauseReason, 'Waiting on file');
  assert.ok(p1.task.checkpoint.pausedAt);

  // Repeat pause with same note or no note -> no-op idempotent
  const p2 = store.controlTask(task.id, { action: 'pause', actorId: owner, isOwner: true });
  assert.equal(p2.changed, false);
  assert.equal(p2.alreadyPaused, true);
  const p3 = store.controlTask(task.id, { action: 'pause', actorId: owner, isOwner: true, note: 'Waiting on file' });
  assert.equal(p3.changed, false);
  assert.equal(p3.alreadyPaused, true);

  // Repeat pause with NEW explicit note -> updates pauseReason
  const p4 = store.controlTask(task.id, { action: 'pause', actorId: owner, isOwner: true, note: 'Waiting on Alice reply' });
  assert.equal(p4.changed, true);
  assert.equal(p4.alreadyPaused, true);
  assert.equal(p4.task.pauseReason, 'Waiting on Alice reply');
  assert.ok(p4.task.checkpoint.pauseReasonUpdatedAt);

  // Resume and simulate running task with cooperative pause/cancel
  store.controlTask(task.id, { action: 'resume', actorId: owner, isOwner: true });
  store.updateTask(task.id, { status: 'running' });

  const pr1 = store.controlTask(task.id, { action: 'pause', actorId: owner, isOwner: true, isLive: true, note: 'Hold on' });
  assert.equal(pr1.changed, true);
  assert.equal(pr1.cooperative, true);
  assert.equal(pr1.task.controlSignal, 'pause');
  assert.ok(pr1.task.checkpoint.pausedRequestedAt);

  const pr2 = store.controlTask(task.id, { action: 'pause', actorId: owner, isOwner: true, isLive: true });
  assert.equal(pr2.changed, false);
  assert.equal(pr2.alreadyRequested, true);

  const pr3 = store.controlTask(task.id, { action: 'pause', actorId: owner, isOwner: true, isLive: true, note: 'Hold until noon' });
  assert.equal(pr3.changed, true);
  assert.equal(pr3.alreadyRequested, true);
  assert.equal(pr3.task.pauseReason, 'Hold until noon');

  // Cancel cooperative request idempotency
  const cr1 = store.controlTask(task.id, { action: 'cancel', actorId: owner, isOwner: true, isLive: true, note: 'Never mind' });
  assert.equal(cr1.changed, true);
  assert.equal(cr1.cooperative, true);
  assert.equal(cr1.task.controlSignal, 'cancel');
  assert.ok(cr1.task.checkpoint.cancelRequestedAt);

  const cr2 = store.controlTask(task.id, { action: 'cancel', actorId: owner, isOwner: true, isLive: true });
  assert.equal(cr2.changed, false);
  assert.equal(cr2.alreadyRequested, true);

  // Forced cancel transitions to cancelled; repeating cancel is idempotent
  const cf = store.controlTask(task.id, { action: 'cancel', actorId: owner, isOwner: true, force: true });
  assert.equal(cf.changed, true);
  assert.equal(cf.forced, true);
  assert.equal(cf.task.status, 'cancelled');
  assert.ok(cf.task.checkpoint.cancelledAt);

  const cf2 = store.controlTask(task.id, { action: 'cancel', actorId: owner, isOwner: true });
  assert.equal(cf2.changed, false);
  assert.equal(cf2.alreadyCancelled, true);
});

test('Store.controlTask recovers orphaned running tasks with force or isLive=false', async t => {
  const { store } = await makeTempStore(t);
  const owner = 'whatsapp:15550001111';
  const t1 = store.createTask({ goal: 'Orphan pause test', actorId: owner, actorRole: 'owner', conversationId: 'chat-a' });
  store.updateTask(t1.id, { status: 'running' });

  const paused = store.controlTask(t1.id, { action: 'pause', actorId: owner, isOwner: true, isLive: false });
  assert.equal(paused.changed, true);
  assert.equal(paused.forced, true);
  assert.equal(paused.cooperative, false);
  assert.equal(paused.task.status, 'paused');
  assert.equal(paused.task.controlSignal, 'none');
  assert.equal(paused.task.checkpoint.pausedAtPhase, 'forced');

  const t2 = store.createTask({ goal: 'Orphan resume test', actorId: owner, actorRole: 'owner', conversationId: 'chat-a' });
  store.updateTask(t2.id, { status: 'running', controlSignal: 'pause' });

  // Without force/isLive=false, resume reports alreadyRunning
  const skip = store.controlTask(t2.id, { action: 'resume', actorId: owner, isOwner: true, isLive: true });
  assert.equal(skip.changed, false);
  assert.equal(skip.alreadyRunning, true);

  // With force=true, orphaned running task is recovered to queued cleanly
  const recovered = store.controlTask(t2.id, { action: 'resume', actorId: owner, isOwner: true, force: true });
  assert.equal(recovered.changed, true);
  assert.equal(recovered.readyToRun, true);
  assert.equal(recovered.task.status, 'queued');
  assert.equal(recovered.task.controlSignal, 'none');
  assert.equal(recovered.task.checkpoint.resumedFromStatus, 'running');
  assert.ok(recovered.task.checkpoint.resumedAt);
});

test('Store.controlTask cascades pause and cancel to active subtasks and respects cascade on resume', async t => {
  const { store } = await makeTempStore(t);
  const owner = 'whatsapp:15550001111';
  const parent = store.createTask({ goal: 'Parent workflow', actorId: owner, actorRole: 'owner', conversationId: 'chat-a' });
  const childQueued = store.createTask({ goal: 'Queued child', actorId: owner, actorRole: 'owner', conversationId: 'chat-a', parentTaskId: parent.id });
  const childRunning = store.createTask({ goal: 'Running child', actorId: owner, actorRole: 'owner', conversationId: 'chat-a', parentTaskId: parent.id });
  const childDone = store.createTask({ goal: 'Done child', actorId: owner, actorRole: 'owner', conversationId: 'chat-a', parentTaskId: parent.id });
  store.updateTask(childRunning.id, { status: 'running' });
  store.completeTask(childDone.id, 'Already done');

  // Pause cascades to queued child (paused) and running child (cooperative signal), leaves completed child alone
  const paused = store.controlTask(parent.id, { action: 'pause', actorId: owner, isOwner: true, note: 'Holding parent' });
  assert.equal(paused.task.status, 'paused');
  assert.equal(paused.subtasksPaused, 2);
  assert.equal(store.getTask(childQueued.id).status, 'paused');
  assert.equal(store.getTask(childRunning.id).controlSignal, 'pause');
  assert.equal(store.getTask(childDone.id).status, 'completed');

  // Resume with cascade: false reports pausedSubtasks without auto-resuming them
  const resumedNoCascade = store.controlTask(parent.id, { action: 'resume', actorId: owner, isOwner: true, cascade: false });
  assert.equal(resumedNoCascade.task.status, 'queued');
  assert.equal(resumedNoCascade.pausedSubtasks, 1);
  assert.equal(resumedNoCascade.subtasksResumed, 0);
  assert.equal(store.getTask(childQueued.id).status, 'paused');

  // Pause again then resume with cascade: true resumes paused subtask
  store.controlTask(parent.id, { action: 'pause', actorId: owner, isOwner: true, cascade: false });
  const resumedCascade = store.controlTask(parent.id, { action: 'resume', actorId: owner, isOwner: true, cascade: true });
  assert.equal(resumedCascade.pausedSubtasks, 1);
  assert.equal(resumedCascade.subtasksResumed, 1);
  assert.equal(store.getTask(childQueued.id).status, 'queued');

  // Forced cancel cascades forcibly to active subtasks
  const cancelled = store.controlTask(parent.id, { action: 'cancel', actorId: owner, isOwner: true, force: true });
  assert.equal(cancelled.task.status, 'cancelled');
  assert.equal(cancelled.subtasksCancelled, 2);
  assert.equal(store.getTask(childQueued.id).status, 'cancelled');
  assert.equal(store.getTask(childRunning.id).status, 'cancelled');
  assert.equal(store.getTask(childDone.id).status, 'completed');
});

test('Store.completeTask and failTask respect pending controlSignal and never overwrite paused/cancelled tasks', async t => {
  const { store } = await makeTempStore(t);
  const owner = 'whatsapp:15550001111';

  // Pending pause signal during completeTask preserves redacted pendingFinalDraft
  const t1 = store.createTask({ goal: 'Race pause complete', actorId: owner, actorRole: 'owner', conversationId: 'chat-a' });
  store.updateTask(t1.id, { status: 'running', controlSignal: 'pause' });
  const r1 = store.completeTask(t1.id, 'Draft using sk-1234567890abcdefghijklmnop done');
  assert.equal(r1.status, 'paused');
  assert.equal(r1.controlSignal, 'none');
  assert.equal(r1.checkpoint.pausedAtPhase, 'before_complete');
  assert.doesNotMatch(r1.checkpoint.pendingFinalDraft, /sk-1234567890/);

  // Calling completeTask or failTask on already paused task leaves it paused
  assert.equal(store.completeTask(t1.id, 'Overwrite attempt').status, 'paused');
  assert.equal(store.failTask(t1.id, new Error('late failure')).status, 'paused');

  // Pending cancel signal during completeTask cancels instead of completing
  const t2 = store.createTask({ goal: 'Race cancel complete', actorId: owner, actorRole: 'owner', conversationId: 'chat-a' });
  store.updateTask(t2.id, { status: 'running', controlSignal: 'cancel' });
  const r2 = store.completeTask(t2.id, 'Too late');
  assert.equal(r2.status, 'cancelled');
  assert.equal(r2.checkpoint.pausedAtPhase, 'before_complete');
  assert.equal(store.failTask(t2.id, new Error('late error')).status, 'cancelled');

  // Pending pause/cancel signal during failTask pauses/cancels instead of failing
  const t3 = store.createTask({ goal: 'Race pause fail', actorId: owner, actorRole: 'owner', conversationId: 'chat-a' });
  store.updateTask(t3.id, { status: 'running', controlSignal: 'pause' });
  const r3 = store.failTask(t3.id, new Error('aborted'));
  assert.equal(r3.status, 'paused');
  assert.equal(r3.checkpoint.pausedAtPhase, 'error_guard');

  const t4 = store.createTask({ goal: 'Race cancel fail', actorId: owner, actorRole: 'owner', conversationId: 'chat-a' });
  store.updateTask(t4.id, { status: 'running', controlSignal: 'cancel' });
  const r4 = store.failTask(t4.id, new Error('aborted'));
  assert.equal(r4.status, 'cancelled');
  assert.equal(r4.checkpoint.pausedAtPhase, 'error_guard');
});

test('Store.controlTask steer validates state, redacts secrets, and records live guidance', async t => {
  const { store } = await makeTempStore(t);
  const owner = 'whatsapp:15550001111';
  const task = store.createTask({ goal: 'Draft release note', actorId: owner, actorRole: 'owner', conversationId: 'chat-a' });

  // Blank steer rejected
  assert.throws(() => store.controlTask(task.id, { action: 'steer', actorId: owner, isOwner: true, note: '   ' }), err => err.code === 'TASK_INVALID');

  const steered = store.controlTask(task.id, {
    action: 'steer',
    actorId: owner,
    isOwner: true,
    note: 'Skip beta users; include token sk-abcdef123456789012345678 only in summary? Actually omit secrets.'
  });
  assert.equal(steered.changed, true);
  assert.equal(steered.steered, true);
  assert.ok(steered.task.checkpoint.lastSteeredAt);
  assert.doesNotMatch(steered.task.checkpoint.pendingSteer, /sk-abcdef/);
  const lastNote = steered.task.notes.at(-1);
  assert.equal(lastNote.kind, 'steer');
  assert.doesNotMatch(lastNote.text, /sk-abcdef/);

  const msgs = store.listTaskMessages(task.id);
  assert.ok(msgs.some(m => m.role === 'system' && /^LIVE TASK STEER\/REDIRECT from /i.test(m.content)));

  // Terminal tasks reject steer
  store.controlTask(task.id, { action: 'cancel', actorId: owner, isOwner: true });
  assert.throws(() => store.controlTask(task.id, { action: 'steer', actorId: owner, isOwner: true, note: 'Redirect' }), err => err.code === 'TASK_INVALID_STATE');
});

test('Store.controlTasksBatch enforces RBAC, excludes caller task, and scopes pause_all/cancel_all accurately', async t => {
  const { store } = await makeTempStore(t);
  const owner = 'whatsapp:15550001111';
  const guest = 'whatsapp:15559998888';

  const caller = store.createTask({ goal: 'Caller control task', actorId: owner, actorRole: 'owner', conversationId: 'chat-a' });
  const a1 = store.createTask({ goal: 'Chat A owner task', actorId: owner, actorRole: 'owner', conversationId: 'chat-a' });
  const a2 = store.createTask({ goal: 'Chat A guest task', actorId: guest, actorRole: 'member', conversationId: 'chat-a' });
  const b1 = store.createTask({ goal: 'Chat B owner task', actorId: owner, actorRole: 'owner', conversationId: 'chat-b' });

  // Non-owner blocked from scope "all"
  assert.throws(() => store.controlTasksBatch({
    action: 'pause_all',
    scope: 'all',
    actorId: guest,
    isOwner: false,
    conversationId: 'chat-a'
  }), err => err.code === 'ACCESS_DENIED');

  // Non-owner current_chat only pauses their own task
  const guestBatch = store.controlTasksBatch({
    action: 'pause_all',
    scope: 'current_chat',
    actorId: guest,
    isOwner: false,
    conversationId: 'chat-a'
  });
  assert.equal(guestBatch.affectedCount, 1);
  assert.equal(store.getTask(a2.id).status, 'paused');
  assert.equal(store.getTask(a1.id).status, 'queued');

  // Owner scope "all" with excludeTaskId cancels remaining tasks except caller
  const ownerBatch = store.controlTasksBatch({
    action: 'cancel_all',
    scope: 'all',
    actorId: owner,
    isOwner: true,
    excludeTaskId: caller.id
  });
  assert.equal(ownerBatch.affectedCount, 3);
  assert.equal(store.getTask(caller.id).status, 'queued', 'caller task must be excluded');
  assert.equal(store.getTask(a1.id).status, 'cancelled');
  assert.equal(store.getTask(a2.id).status, 'cancelled');
  assert.equal(store.getTask(b1.id).status, 'cancelled');
});

test('AgentRuntime.controlTask aborts in-flight model wait immediately without failing task', async t => {
  const { dir, store } = await makeTempStore(t, 'emma-model-abort-');
  let resolveModel;
  let modelCallCount = 0;

  const agent = new AgentRuntime({
    store,
    settings: makeTempSettings(),
    workspace: dir,
    rethinkActions: false,
    reviewResponses: false,
    provider: {
      async complete() {
        modelCallCount += 1;
        return new Promise((resolve) => {
          resolveModel = resolve;
          // Intentionally hang for 30s unless AbortController interrupts it
          const timer = setTimeout(() => resolve({ type: 'final', text: 'Should never finish' }), 30_000);
          timer.unref?.();
        });
      }
    }
  });

  const task = await agent.createTask({ goal: 'Long thinking task', actorId: 'local-owner', actorRole: 'owner', conversationId: 'local-dashboard' });
  // Wait briefly until the task enters model phase
  for (let i = 0; i < 40 && agent.taskPhases.get(task.id) !== 'model'; i += 1) {
    await new Promise(r => setTimeout(r, 15));
  }
  assert.equal(agent.taskPhases.get(task.id), 'model');

  const startMs = Date.now();
  const res = agent.controlTask(task.id, { action: 'pause', actorId: 'local-owner', isOwner: true, note: 'Pause during thought' });
  assert.equal(res.cooperative, true);

  await agent.running.get(task.id);
  const elapsedMs = Date.now() - startMs;
  assert.ok(elapsedMs < 3000, `Expected immediate model interrupt, took ${elapsedMs}ms`);
  assert.equal(modelCallCount, 1);

  const paused = store.getTask(task.id);
  assert.equal(paused.status, 'paused');
  assert.equal(paused.pauseReason, 'Pause during thought');
  assert.equal(paused.checkpoint.pausedAtPhase, 'model_interrupted');
  assert.ok(paused.checkpoint.pausedAt);
  // Release dangling promise cleanly
  resolveModel?.({ type: 'final', text: 'Released' });
});

test('AgentRuntime.controlTask never aborts an active outbound WhatsApp send mid-flight, then pauses cleanly after tool completes', async t => {
  const { dir, store } = await makeTempStore(t, 'emma-outbound-safe-');
  let sendStarted = false;
  let sendFinished = false;
  let resolveSend;
  const sentMessages = [];

  const gateway = {
    state: () => ({ state: 'paired', adapter: 'baileys', registered: true }),
    capabilities: () => ['send_text'],
    executeOperation: async (args) => {
      if (args?.operation === 'send_text') {
        sendStarted = true;
        await new Promise((resolve) => { resolveSend = resolve; });
        sentMessages.push({ jid: args.jid, text: args.text });
        sendFinished = true;
        return { ok: true, messageId: 'wa-safe-1' };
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
      async complete() {
        turn += 1;
        if (turn === 1) {
          return {
            type: 'tool_call',
            tool: 'whatsapp_operation',
            arguments: { operation: 'send_text', jid: 'alice@s.whatsapp.net', text: 'Important message in flight' }
          };
        }
        return { type: 'final', text: 'Should not run after pause' };
      }
    }
  });

  const task = await agent.createTask({ goal: 'Send important message to Alice', actorId: 'local-owner', actorRole: 'owner', conversationId: 'local-dashboard' });
  for (let i = 0; i < 60 && !sendStarted; i += 1) {
    await new Promise(r => setTimeout(r, 15));
  }
  assert.equal(sendStarted, true);
  assert.equal(agent.taskPhases.get(task.id), 'outbound');

  const controller = agent.taskAbortControllers.get(task.id);
  const pauseRes = agent.controlTask(task.id, { action: 'pause', actorId: 'local-owner', isOwner: true, note: 'Pause after send' });
  assert.equal(pauseRes.cooperative, true);
  assert.equal(controller?.signal?.aborted, false, 'AbortController must NOT fire during outbound socket write');

  // Now let the outbound send complete cleanly
  resolveSend();
  await agent.running.get(task.id);
  assert.equal(sendFinished, true);
  assert.equal(sentMessages.length, 1);

  const paused = store.getTask(task.id);
  assert.equal(paused.status, 'paused');
  assert.equal(paused.outboundLog.length, 1);
  assert.equal(paused.outboundSummary.sent, 1);
  assert.equal(turn, 1, 'Model must not be called again after cooperative pause following outbound send');
});

test('AgentRuntime injects live steer guidance and resume briefing without duplicating delivered outbound messages', async t => {
  const { dir, store } = await makeTempStore(t, 'emma-steer-resume-');
  const seenSystemMsgs = [];
  const sent = [];

  const gateway = {
    state: () => ({ state: 'paired', adapter: 'baileys', registered: true }),
    capabilities: () => ['send_text'],
    executeOperation: async (args) => {
      if (args?.operation === 'send_text') {
        sent.push({ jid: args.jid, text: args.text });
        return { ok: true, messageId: `m-${sent.length}` };
      }
      return { ok: true };
    }
  };

  let turn = 0;
  let taskIdRef = '';
  const agent = new AgentRuntime({
    store,
    settings: makeTempSettings(),
    workspace: dir,
    gateway,
    rethinkActions: false,
    reviewResponses: false,
    provider: {
      async complete(messages) {
        turn += 1;
        seenSystemMsgs.push(messages.map(m => `${m.role}:${m.content}`).join('\n---\n'));
        if (turn === 1) {
          return {
            type: 'tool_call',
            tool: 'manage_tasks',
            arguments: {
              action: 'plan_set',
              steps: [
                { id: 's1', title: 'Notify Alice', target: 'alice@s.whatsapp.net', status: 'in_progress' },
                { id: 's2', title: 'Notify Bob', target: 'bob@s.whatsapp.net', status: 'pending' }
              ]
            }
          };
        }
        if (turn === 2) {
          // Inject live steer while running
          agent.controlTask(taskIdRef, { action: 'steer', actorId: 'local-owner', isOwner: true, note: 'Keep Alice message brief and mention Tuesday' });
          return { type: 'tool_call', tool: 'whatsapp_operation', arguments: { operation: 'send_text', jid: 'alice@s.whatsapp.net', text: 'Brief Tuesday update' } };
        }
        if (turn === 3) {
          agent.controlTask(taskIdRef, { action: 'pause', actorId: 'local-owner', isOwner: true, note: 'Paused before Bob' });
          return { type: 'tool_call', tool: 'manage_tasks', arguments: { action: 'plan_step_complete', stepId: 's1', evidence: 'Sent Alice' } };
        }
        if (turn === 4) {
          return { type: 'tool_call', tool: 'whatsapp_operation', arguments: { operation: 'send_text', jid: 'bob@s.whatsapp.net', text: 'Update for Bob' } };
        }
        return { type: 'final', text: 'Sent to Alice and Bob.' };
      }
    }
  });

  const task = await agent.createTask({ goal: 'Notify Alice and Bob', actorId: 'local-owner', actorRole: 'owner', conversationId: 'local-dashboard' });
  taskIdRef = task.id;
  await agent.running.get(task.id);
  assert.equal(store.getTask(task.id).status, 'paused');

  // Turn 3 must have seen the live steer guidance injected into context.messages
  assert.match(seenSystemMsgs[2], /LIVE TASK STEER\/REDIRECT/i);
  assert.match(seenSystemMsgs[2], /mention Tuesday/i);

  // Resume and verify RESUME BRIEFING summarizes completed plan & delivered outbound count
  store.controlTask(task.id, { action: 'resume', actorId: 'local-owner', isOwner: true });
  await agent.run(task.id);
  const done = store.getTask(task.id);
  assert.equal(done.status, 'completed');
  assert.match(seenSystemMsgs[3], /RESUME BRIEFING/i);
  assert.match(seenSystemMsgs[3], /1\/2|1 completed|1 delivered|already delivered/i);
  assert.equal(sent.length, 2);
});

test('AgentRuntime supports manage_tasks aliases (hold, redirect, unpause, stop, pause_all, cancel_all)', async t => {
  const { dir, store } = await makeTempStore(t, 'emma-aliases-');
  const owner = 'local-owner';
  const sibling = store.createTask({ goal: 'Sibling task', actorId: owner, actorRole: 'owner', conversationId: 'local-dashboard' });

  let turn = 0;
  const agent = new AgentRuntime({
    store,
    settings: makeTempSettings(),
    workspace: dir,
    rethinkActions: false,
    reviewResponses: false,
    provider: {
      async complete() {
        turn += 1;
        if (turn === 1) {
          return { type: 'tool_call', tool: 'manage_tasks', arguments: { action: 'hold', taskId: sibling.id, note: 'Alias hold' } };
        }
        if (turn === 2) {
          return { type: 'tool_call', tool: 'manage_tasks', arguments: { action: 'redirect', taskId: sibling.id, note: 'Alias steer guidance' } };
        }
        if (turn === 3) {
          return { type: 'tool_call', tool: 'manage_tasks', arguments: { action: 'unpause', taskId: sibling.id } };
        }
        if (turn === 4) {
          return { type: 'tool_call', tool: 'manage_tasks', arguments: { action: 'pause_all', scope: 'current_chat', note: 'Batch pause' } };
        }
        if (turn === 5) {
          return { type: 'tool_call', tool: 'manage_tasks', arguments: { action: 'stop', taskId: sibling.id, note: 'Alias cancel' } };
        }
        return { type: 'final', text: 'All manage_tasks aliases succeeded.' };
      }
    }
  });

  const task = await agent.createTask({ goal: 'Exercise manage_tasks aliases', actorId: owner, actorRole: 'owner', conversationId: 'local-dashboard' });
  await agent.running.get(task.id);

  assert.equal(store.getTask(task.id).status, 'completed', 'caller task must stay unpaused by pause_all');
  const sib = store.getTask(sibling.id);
  assert.equal(sib.status, 'cancelled');
  assert.ok(sib.notes.some(n => n.kind === 'steer' && /Alias steer guidance/.test(n.text)));
});
