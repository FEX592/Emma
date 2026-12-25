import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  normalizeTodoStatus,
  normalizeTodoList,
  applyTodoAction,
  summarizeTodoList,
  mergePlanIntoTodoList,
  estimateTodoProgressPct,
  getActiveTodoFocus,
  reconcilePlanWithTodoList
} from '../apps/agent/todo.mjs';
import { Store } from '../apps/server/lib/store.mjs';
import { evaluateTaskConfirmation } from '../apps/agent/task-review.mjs';
import { AgentRuntime, validateProposal, toolsFor } from '../apps/agent/engine.mjs';
import { createApp } from '../apps/server/server.mjs';
import { ChatSelector } from '../apps/agent/chat-selector.mjs';
import { DEFAULT_CHAT_ACCESS } from '../apps/server/lib/settings.mjs';
import {
  extractOggOpusDurationMs,
  computeNaturalRecordingDurationMs,
  runWithNaturalRecording,
  WhatsAppAntiBanRegulator
} from '../apps/gateway/anti-ban.mjs';

const OWNER_TOOLS = toolsFor('owner');

test('pure todo helpers normalize aliases, perform CRUD, summarize, and estimate progress', () => {
  assert.equal(normalizeTodoStatus('done'), 'completed');
  assert.equal(normalizeTodoStatus('ongoing'), 'in_progress');
  assert.equal(normalizeTodoStatus('waiting'), 'blocked');
  assert.equal(normalizeTodoStatus('cancelled'), 'skipped');
  assert.equal(normalizeTodoStatus('todo'), 'pending');

  const created = applyTodoAction([], {
    action: 'todo_set',
    items: [
      { id: 'step1', title: 'Inspect failing module', status: 'in_progress', priority: 'high' },
      { id: 'step2', title: 'Patch root cause', status: 'pending' }
    ]
  });
  assert.equal(created.changed, true);
  assert.equal(created.todoList.length, 2);
  assert.equal(created.summary.open, 2);
  assert.equal(estimateTodoProgressPct(created.todoList), 25);

  const added = applyTodoAction(created.todoList, {
    action: 'todo_add',
    title: 'Run regression tests',
    status: 'pending'
  });
  assert.equal(added.todoList.length, 3);
  assert.equal(added.added.length, 1);

  const updated = applyTodoAction(added.todoList, {
    action: 'todo_update',
    todoId: 'step1',
    status: 'done',
    evidence: 'Found null dereference on line 42'
  });
  assert.equal(updated.updated.status, 'completed');
  assert.equal(updated.updated.evidence, 'Found null dereference on line 42');
  assert.equal(updated.summary.completed, 1);
  assert.equal(updated.summary.open, 2);

  const removed = applyTodoAction(updated.todoList, { action: 'todo_remove', todoId: 'step2' });
  assert.equal(removed.todoList.length, 2);

  const cleared = applyTodoAction(removed.todoList, { action: 'todo_clear' });
  assert.equal(cleared.todoList.length, 0);
  assert.equal(cleared.summary.allDone, false);
});

test('mergePlanIntoTodoList preserves completed items, evidence, and custom TODOs across adaptive replanning', () => {
  const existing = normalizeTodoList([
    { id: 'p1', title: 'Read config file', status: 'completed', evidence: 'config.json had port 8080', source: 'plan' },
    { id: 'c1', title: 'Double-check owner note', status: 'pending', source: 'user' },
    { id: 'p2', title: 'Try workaround A', status: 'blocked', notes: 'Permission denied', source: 'plan' }
  ]);
  const revisedPlan = [
    { description: 'Read config file', status: 'pending' },
    { description: 'Update deployment script cleanly', status: 'in_progress' },
    { description: 'Verify service responds 200', status: 'pending' }
  ];
  const merged = mergePlanIntoTodoList(existing, revisedPlan);
  const readConfig = merged.find(item => item.title === 'Read config file');
  assert.ok(readConfig, 'matched step retained');
  assert.equal(readConfig.status, 'completed', 'completed status must not regress to pending');
  assert.equal(readConfig.evidence, 'config.json had port 8080', 'gathered evidence preserved');
  assert.ok(merged.some(item => item.title === 'Update deployment script cleanly' && item.status === 'in_progress'));
  assert.ok(merged.some(item => item.title === 'Double-check owner note'), 'custom non-plan TODO preserved');
  assert.equal(summarizeTodoList(merged).completed, 1);
});

test('Store persists todoList across reopen, redacts secrets, enforces ownership, and exposes todoSummary', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'emma-todo-store-'));
  const dbPath = join(dir, 'emma.sqlite');
  let store = new Store(dbPath);
  await store.open();
  t.after(async () => {
    try { store?.close?.(); } catch {}
    await rm(dir, { recursive: true, force: true });
  });

  const task = store.createTask({
    goal: 'Investigate auth timeout bug',
    actorId: 'whatsapp:owner@s.whatsapp.net',
    actorRole: 'owner',
    conversationId: '120363000000000001@g.us'
  });

  const res = store.updateTaskTodoList(task.id, {
    action: 'todo_set',
    actorId: 'whatsapp:owner@s.whatsapp.net',
    isOwner: true,
    items: [
      { id: 't1', title: 'Inspect token loader', status: 'completed', evidence: 'Bearer sk-1234567890abcdefghijklmnop' },
      { id: 't2', title: 'Fix retry backoff', status: 'in_progress' }
    ]
  });
  assert.equal(res.changed, true);
  assert.equal(res.todoSummary.total, 2);
  assert.equal(res.todoSummary.open, 1);
  assert.doesNotMatch(res.todoList[0].evidence || '', /sk-1234567890abcdefghijklmnop/);

  assert.throws(() => {
    store.updateTaskTodoList(task.id, {
      action: 'todo_add',
      title: 'Unauthorized edit',
      actorId: 'whatsapp:other@s.whatsapp.net',
      isOwner: false
    });
  }, err => err.code === 'ACCESS_DENIED');

  const summary = store.getTaskSummary({ conversationId: '120363000000000001@g.us' });
  assert.equal(summary.activeTasks[0].todoSummary.total, 2);
  assert.equal(summary.activeTasks[0].todoSummary.open, 1);

  const traces = store.listTaskTraces(task.id);
  assert.ok(traces.some(tr => tr.event === 'task.todo_updated'));

  store.close();
  store = new Store(dbPath);
  await store.open();
  const reloaded = store.getTask(task.id);
  assert.equal(reloaded.todoList.length, 2);
  assert.equal(reloaded.todoList[0].status, 'completed');
  assert.equal(reloaded.todoList[1].status, 'in_progress');
  assert.equal(reloaded.todoSummary.open, 1);
});

test('evaluateTaskConfirmation blocks premature success while persistent TODO items remain open', () => {
  const blocked = evaluateTaskConfirmation({
    task: { goal: 'Investigate and fix webhook bug' },
    context: {
      todoList: [
        { id: '1', title: 'Inspect logs', status: 'completed' },
        { id: '2', title: 'Fix retry handler', status: 'in_progress' }
      ],
      toolResults: []
    },
    proposal: { type: 'final', text: 'All done, everything is fixed!' }
  });
  assert.ok(blocked.hardBlockers.some(b => b.code === 'OPEN_TODO_ITEMS'));

  const honestBlocker = evaluateTaskConfirmation({
    task: { goal: 'Investigate and fix webhook bug' },
    context: {
      todoList: [
        { id: '1', title: 'Inspect logs', status: 'completed' },
        { id: '2', title: 'Fix retry handler', status: 'blocked', notes: 'Waiting for credentials' }
      ],
      toolResults: []
    },
    proposal: { type: 'final', text: 'Logs are checked, but I am blocked on missing credentials so fixing the retry handler is still pending.' }
  });
  assert.ok(!honestBlocker.hardBlockers.some(b => b.code === 'OPEN_TODO_ITEMS'));

  const complete = evaluateTaskConfirmation({
    task: { goal: 'Investigate and fix webhook bug' },
    context: {
      todoList: [
        { id: '1', title: 'Inspect logs', status: 'completed' },
        { id: '2', title: 'Fix retry handler', status: 'completed' },
        { id: '3', title: 'Optional cleanup', status: 'skipped' }
      ],
      toolResults: []
    },
    proposal: { type: 'final', text: 'All done, everything is fixed!' }
  });
  assert.ok(!complete.hardBlockers.some(b => b.code === 'OPEN_TODO_ITEMS'));
  assert.ok(complete.verifiedItems.some(v => /TODO items completed/i.test(v)));
});

test('validateProposal supports adaptive plan_review steps and manage_tasks TODO aliases', () => {
  const plan = validateProposal({
    type: 'plan_review',
    steps: [
      { id: 's1', description: 'Inspect config directly', status: 'done', evidence: 'Found typo' },
      { description: 'Patch config and verify', status: 'in_progress', notes: 'Editing port' }
    ]
  }, 'task-1', 'step-1', OWNER_TOOLS);
  assert.equal(plan.type, 'plan_review');
  assert.equal(plan.steps[0].status, 'completed');
  assert.equal(plan.steps[0].evidence, 'Found typo');
  assert.equal(plan.steps[1].status, 'in_progress');

  const todoAlias = validateProposal({
    type: 'tool_call',
    tool: 'manage_tasks',
    arguments: { action: 'update_todo', todo_id: 's1', status: 'done', findings: 'Verified with read_file' }
  }, 'task-1', 'step-2', OWNER_TOOLS);
  assert.equal(todoAlias.arguments.action, 'todo_update');
  assert.equal(todoAlias.arguments.todoId, 's1');
  assert.equal(todoAlias.arguments.status, 'completed');
  assert.equal(todoAlias.arguments.evidence, 'Verified with read_file');

  const listAlias = validateProposal({
    type: 'tool_call',
    tool: 'manage_tasks',
    arguments: { action: 'list', status: 'in_progress' }
  }, 'task-1', 'step-3', OWNER_TOOLS);
  assert.equal(listAlias.arguments.status, 'running');

  const updateTodoRedirect = validateProposal({
    type: 'tool_call',
    tool: 'manage_tasks',
    arguments: { action: 'update', todo_id: 's1', status: 'in_progress', note: 'Working on it' }
  }, 'task-1', 'step-4', OWNER_TOOLS);
  assert.equal(updateTodoRedirect.arguments.action, 'todo_update');
  assert.equal(updateTodoRedirect.arguments.todoId, 's1');
  assert.equal(updateTodoRedirect.arguments.status, 'in_progress');
  assert.equal(updateTodoRedirect.arguments.notes, 'Working on it');

  assert.throws(() => validateProposal({
    type: 'tool_call',
    tool: 'manage_tasks',
    arguments: { action: 'list', status: 'bogus_status' }
  }, 'task-1', 'step-5', OWNER_TOOLS), { code: 'MODEL_PROPOSAL_INVALID' });
});

test('AgentRuntime supports adaptive tool-assisted planning with persistent TODO tracking and direct-investigation prompts', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'emma-adaptive-plan-'));
  await writeFile(join(dir, 'service.json'), JSON.stringify({ timeoutMs: 500 }, null, 2));
  const store = new Store(join(dir, 'emma.sqlite'));
  await store.open();
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  let turn = 0;
  const capturedPrompts = [];
  const provider = {
    async complete(messages) {
      capturedPrompts.push(messages.map(m => String(m?.content || '')).join('\n'));
      turn += 1;
      if (turn === 1) {
        return {
          type: 'tool_call',
          tool: 'read_file',
          arguments: { path: 'service.json' },
          intent: 'Investigate service.json directly before planning.'
        };
      }
      if (turn === 2) {
        return {
          type: 'plan_review',
          steps: [
            { id: 's1', description: 'Inspect service.json', status: 'completed', evidence: 'timeoutMs is 500' },
            { id: 's2', description: 'Report timeout finding', status: 'in_progress' }
          ],
          intent: 'Build adaptive plan from direct tool findings.'
        };
      }
      if (turn === 3) {
        return {
          type: 'tool_call',
          tool: 'manage_tasks',
          arguments: { action: 'todo_update', todoId: 's2', status: 'completed', evidence: 'Finding ready to report' },
          intent: 'Mark final TODO item complete with evidence.'
        };
      }
      return {
        type: 'final',
        text: 'Checked service.json directly—timeoutMs is set to 500.'
      };
    }
  };

  const runtime = new AgentRuntime({ store, provider, workspace: dir, reviewResponses: false });
  const task = store.createTask({
    goal: 'Deep investigate why service.json is timing out',
    actorId: 'whatsapp:owner@s.whatsapp.net',
    actorRole: 'owner',
    conversationId: '120363000000000001@g.us'
  });

  const finished = await runtime.run(task.id);
  assert.equal(finished.status, 'completed');
  assert.match(capturedPrompts[0], /never stop at discover or treat it as the final source of truth/i);
  assert.match(capturedPrompts[0], /raw sockets or anything else/i);
  assert.match(capturedPrompts[0], /make the smallest tool that fits dynamically/i);
  assert.match(capturedPrompts[0], /manage_capabilities\(action="stage_tool"\)/i);
  assert.match(capturedPrompts[2], /Persistent TODO list/i);
  assert.match(capturedPrompts[2], /ACTIVE TODO LEASH/i);
  assert.match(capturedPrompts[2], /adapt\/revise the plan/i);
  assert.equal(finished.todoList.length, 2);
  assert.equal(finished.todoSummary.allDone, true);
  assert.equal(finished.todoList[0].evidence, 'timeoutMs is 500');
  const traces = store.listTaskTraces(task.id);
  assert.ok(traces.some(tr => tr.event === 'agent.plan_set'));
  assert.ok(traces.some(tr => tr.event === 'task.todo_updated'));
});

test('concurrent messages in the same group chat run in parallel while background task keeps running and typing stays ref-counted', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'emma-gc-parallel-'));
  const chatId = '120363431035040465@g.us';
  const sent = [];
  const typing = [];
  const screeningActive = new Set();
  let maxConcurrentScreening = 0;
  let releaseBothScreenings;
  const bothScreeningGate = new Promise(r => { releaseBothScreenings = r; });

  const adapter = {
    kind: 'baileys',
    liveIntegration: true,
    onMessage: null,
    onEvent: null,
    onState: null,
    async initialize() { return { state: 'paired' }; },
    async shutdown() {},
    state() { return { connected: true, state: 'paired', adapter: 'baileys', liveIntegration: true }; },
    selfIdentity() { return { botJid: '15559990000@s.whatsapp.net', botNumber: '15559990000', botLid: null, botName: 'EMMA' }; },
    isSelfMessage() { return false; },
    getChatParticipants() { return [{ id: '15550001111@s.whatsapp.net', phoneNumber: '15550001111', name: 'Owner' }]; },
    capabilities() { return ['discover', 'send_text']; },
    async sendText(target, text, opts = {}) {
      sent.push({ target, text, quotedMessageId: opts?.quotedMessageId || null });
      return { ok: true, messageId: `out-${sent.length}` };
    },
    async sendTyping(target, state) {
      typing.push({ target, state, at: Date.now() });
    }
  };

  let bgTaskStartedResolve;
  const bgTaskStarted = new Promise(r => { bgTaskStartedResolve = r; });
  let releaseBgTask;
  const bgTaskGate = new Promise(r => { releaseBgTask = r; });

  const provider = {
    async complete(messages) {
      const user = String(messages?.[1]?.content || '');
      let payload = null;
      try { payload = JSON.parse(user); } catch {}
      if (payload && typeof payload === 'object' && Object.hasOwn(payload, 'incomingText')) {
        const msgId = payload.messageId;
        if (msgId === 'MSG-PAR-1' || msgId === 'MSG-PAR-2') {
          const tag = msgId === 'MSG-PAR-1' ? 'm1' : 'm2';
          screeningActive.add(tag);
          maxConcurrentScreening = Math.max(maxConcurrentScreening, screeningActive.size);
          if (screeningActive.size >= 2) releaseBothScreenings();
          await Promise.race([bothScreeningGate, new Promise(r => setTimeout(r, 2000))]);
          screeningActive.delete(tag);
          return {
            decision: tag === 'm1' ? 'ignore' : 'engage',
            shouldReply: tag === 'm2',
            isTask: false,
            needsAction: false,
            reply: tag === 'm2' ? 'Parallel GC reply landed!' : undefined,
            reason: tag === 'm1' ? 'silent check' : 'parallel reply'
          };
        }
        return { decision: 'engage', shouldReply: true, isTask: true, needsAction: true, reason: 'background job' };
      }
      if (user.includes('long background check')) {
        bgTaskStartedResolve();
        await bgTaskGate;
        return { type: 'final', text: 'Background job finished without pausing!' };
      }
      return { type: 'final', text: 'Parallel GC reply landed!' };
    }
  };

  const app = await createApp({
    home: dir,
    host: '127.0.0.1',
    port: 0,
    adapter,
    agentProvider: provider,
    chatSelector: new ChatSelector(),
    logger: { route() {}, task() {}, warn() {}, error() {}, info() {}, waIn() {}, waOut() {}, gateway() {}, provider() {}, tool() {}, system() {}, security() {} }
  });
  t.after(async () => {
    releaseBgTask();
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });

  app.store.setSetting('whatsapp.allowedNumbers', ['15550001111']);
  app.store.setSetting('whatsapp.chatAccess', {
    ...DEFAULT_CHAT_ACCESS,
    groupPolicy: 'all',
    groupReadMode: 'continuous',
    groupTagging: { ...DEFAULT_CHAT_ACCESS.groupTagging, mode: 'anyone' },
    nonOwnerTools: 'owners_only'
  });

  const bgPromise = adapter.onMessage({
    chatId,
    senderJid: '15550001111@s.whatsapp.net',
    senderName: 'Owner',
    isGroup: true,
    isTagged: true,
    messageId: 'MSG-BG-1',
    text: 'Emma run a long background check'
  });

  await Promise.race([bgTaskStarted, new Promise((_, rej) => setTimeout(() => rej(new Error('Background task did not start')), 3000))]);

  const p1 = adapter.onMessage({
    chatId,
    senderJid: '15550001111@s.whatsapp.net',
    senderName: 'Owner',
    isGroup: true,
    isTagged: false,
    messageId: 'MSG-PAR-1',
    text: 'first-gc-msg check'
  });
  const p2 = adapter.onMessage({
    chatId,
    senderJid: '15550001111@s.whatsapp.net',
    senderName: 'Owner',
    isGroup: true,
    isTagged: true,
    messageId: 'MSG-PAR-2',
    text: 'second-gc-msg ping'
  });

  await Promise.all([p1, p2]);

  assert.ok(maxConcurrentScreening >= 2, `Expected concurrent screening in the same GC, observed max=${maxConcurrentScreening}`);
  assert.ok(sent.some(item => item.text.includes('Parallel GC reply landed!')), 'Second concurrent GC message replied');
  assert.ok(!sent.some(item => item.text.includes('Background job finished')), 'Background task was still running, not cancelled or forced finished');

  // Verify duplicate messageId is still ignored.
  const sentBeforeDup = sent.length;
  await adapter.onMessage({
    chatId,
    senderJid: '15550001111@s.whatsapp.net',
    senderName: 'Owner',
    isGroup: true,
    isTagged: true,
    messageId: 'MSG-PAR-2',
    text: 'second-gc-msg ping'
  });
  assert.equal(sent.length, sentBeforeDup, 'Duplicate messageId must remain deduplicated');

  releaseBgTask();
  await bgPromise;
  assert.ok(sent.some(item => item.text.includes('Background job finished')), 'Background task finished cleanly after parallel replies');
});

test('typing and recording indicators fire only when sending messages/voice notes and scale with recording length', async t => {
  // 1. Exact OGG/Opus duration parser (48 kHz granule position minus preSkip)
  const fakeOgg = Buffer.alloc(72, 0);
  fakeOgg.write('OggS', 0, 'ascii');
  fakeOgg.write('OpusHead', 28, 'ascii');
  fakeOgg.writeUInt16LE(312, 38); // preSkip at bytes 38..39
  fakeOgg.write('OggS', 42, 'ascii'); // second OggS page safely after OpusHead
  fakeOgg.writeBigInt64LE(BigInt(48_000 * 4 + 312), 42 + 6); // exactly 4 seconds
  assert.equal(extractOggOpusDurationMs(fakeOgg), 4000);

  // 2. computeNaturalRecordingDurationMs prefers exact OGG duration, scales by audioBytes/text, and clamps cleanly
  const fromOgg = computeNaturalRecordingDurationMs({ audio: fakeOgg, random: () => 0.5 });
  assert.equal(fromOgg, 4000);
  const shortBytes = computeNaturalRecordingDurationMs({ audioBytes: 4000, random: () => 0.5 });
  const longBytes = computeNaturalRecordingDurationMs({ audioBytes: 32000, random: () => 0.5 });
  assert.ok(longBytes > shortBytes, `Expected longer audio (${longBytes}) > shorter (${shortBytes})`);
  const fromText = computeNaturalRecordingDurationMs({ text: 'Hey there, just checking in on that quick update for you!', random: () => 0.5 });
  assert.ok(fromText >= 1500);

  // 3. runWithNaturalRecording emits recording -> periodic refresh -> paused
  const states = [];
  const sleeps = [];
  const recResult = await runWithNaturalRecording({
    jid: '15550001111@s.whatsapp.net',
    durationMs: 12_000,
    refreshIntervalMs: 5000,
    recordingOptions: { random: () => 0.5 },
    sendPresence: async state => { states.push(state); },
    sleep: async ms => { sleeps.push(ms); }
  });
  assert.equal(recResult.presenceState, 'recording');
  assert.equal(recResult.durationMs, 12_000);
  assert.deepEqual(states, ['recording', 'recording', 'recording', 'paused']);
  assert.deepEqual(sleeps, [5000, 5000, 2000]);

  // 4. WhatsAppAntiBanRegulator.schedule supports recording presence state before sending PTT
  const timeline = [];
  const reg = new WhatsAppAntiBanRegulator({ random: () => 0.5, sleep: async ms => { timeline.push(`sleep:${ms}`); } });
  await reg.schedule(
    {
      chatId: '15550001111@s.whatsapp.net',
      kind: 'message',
      typing: true,
      presenceState: 'recording',
      presenceDurationMs: 3200,
      sendPresence: async state => { timeline.push(`presence:${state}`); }
    },
    async () => { timeline.push('send:voice'); }
  );
  assert.deepEqual(timeline, ['sleep:600', 'presence:recording', 'sleep:3200', 'presence:paused', 'send:voice']);

  // 5. Server does NOT emit composing typing while thinking/running tools on a quiet/no_reply or slow task
  const dir = await mkdtemp(join(tmpdir(), 'emma-no-idle-typing-'));
  const events = [];
  const adapter = {
    kind: 'baileys',
    liveIntegration: true,
    onMessage: null,
    onEvent: null,
    onState: null,
    async initialize() { return { state: 'paired' }; },
    async shutdown() {},
    state() { return { connected: true, state: 'paired', adapter: 'baileys', liveIntegration: true }; },
    selfIdentity() { return { botJid: '15559990000@s.whatsapp.net', botNumber: '15559990000', botLid: null, botName: 'EMMA' }; },
    isSelfMessage() { return false; },
    getChatParticipants() { return [{ id: '15550001111@s.whatsapp.net', phoneNumber: '15550001111', name: 'Owner' }]; },
    capabilities() { return ['discover', 'send_text']; },
    async sendTyping(_chat, state) { events.push(`typing:${state}`); },
    async sendText(_chat, text) { events.push(`send:${text}`); return { ok: true, messageId: `m-${events.length}` }; }
  };
  let duringWorkEvents = null;
  const provider = {
    async complete(messages) {
      const user = String(messages?.[1]?.content || '');
      let payload = null;
      try { payload = JSON.parse(user); } catch {}
      if (payload && Object.hasOwn(payload, 'incomingText')) {
        return { decision: 'engage', shouldReply: true, isTask: true, needsAction: true, reason: 'task' };
      }
      duringWorkEvents = [...events];
      return { type: 'final', text: 'Done!' };
    }
  };
  const app = await createApp({
    home: dir,
    host: '127.0.0.1',
    port: 0,
    adapter,
    agentProvider: provider,
    chatSelector: new ChatSelector(),
    logger: { route() {}, task() {}, warn() {}, error() {}, info() {}, waIn() {}, waOut() {}, gateway() {}, provider() {}, tool() {}, system() {}, security() {} }
  });
  t.after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });
  app.store.setSetting('whatsapp.allowedNumbers', ['15550001111']);
  app.store.setSetting('whatsapp.chatAccess', { ...DEFAULT_CHAT_ACCESS, dmPolicy: 'owners_only' });

  await adapter.onMessage({
    chatId: '15550001111@s.whatsapp.net',
    senderJid: '15550001111@s.whatsapp.net',
    senderName: 'Owner',
    isGroup: false,
    messageId: 'NO-IDLE-TYPING-1',
    text: 'Check status'
  });
  assert.deepEqual(duringWorkEvents, [], 'Must NOT emit typing indicator while thinking/running task');
  assert.deepEqual(events, ['typing:composing', 'typing:paused', 'send:Done!'], 'Typing indicator fires ONLY right when sending');
});

test('evaluateTaskConfirmation allows discover dynamically without accepting it as final truth when tracing or verifying', () => {
  // 1) Tracing task with ONLY discover must be blocked as non-final truth
  const discoverOnlyTrace = evaluateTaskConfirmation({
    task: { goal: 'Trace why the group webhook stopped firing' },
    context: {
      toolResults: [
        { step: 1, tool: 'whatsapp_operation', args: { operation: 'discover' }, result: ['group_metadata', 'send_text'] }
      ]
    },
    proposal: { type: 'final', text: 'I checked everything and confirmed it looks fine.' }
  });
  assert.equal(discoverOnlyTrace.confirmed, false);
  assert.equal(discoverOnlyTrace.hardBlockers.some(b => b.code === 'DISCOVER_ONLY_NOT_FINAL_TRUTH'), true);

  // 2) Using discover dynamically followed by a real trace check passes
  const discoverThenRealCheck = evaluateTaskConfirmation({
    task: { goal: 'Trace why the group webhook stopped firing' },
    context: {
      toolResults: [
        { step: 1, tool: 'whatsapp_operation', args: { operation: 'discover' }, result: ['group_metadata', 'send_text'] },
        { step: 2, tool: 'diagnose', args: { scope: 'whatsapp' }, result: { ok: true, gateway: { state: 'paired' } } }
      ]
    },
    proposal: { type: 'final', text: 'Traced the webhook and confirmed the gateway is paired.' }
  });
  assert.equal(discoverThenRealCheck.confirmed, true);
  assert.equal(discoverThenRealCheck.hardBlockers.length, 0);

  // 3) Calling discover after a mutation does NOT verify that mutation
  const discoverAfterMutation = evaluateTaskConfirmation({
    task: { goal: 'Change group subject to Ops' },
    context: {
      toolResults: [
        { step: 1, tool: 'whatsapp_operation', args: { operation: 'group_update', jid: '120363025246125486@g.us', groupAction: 'subject', subject: 'Ops' }, result: { ok: true } },
        { step: 2, tool: 'whatsapp_operation', args: { operation: 'discover' }, result: ['group_update', 'group_metadata'] }
      ]
    },
    proposal: { type: 'final', text: "Done, I've updated the group name to Ops." }
  });
  assert.equal(discoverAfterMutation.confirmed, false);
  assert.equal(discoverAfterMutation.hardBlockers.some(b => b.code === 'UNVERIFIED_MUTATION_CLAIM'), true);

  // 4) Pure capability-lookup request using discover still passes cleanly
  const capabilityLookup = evaluateTaskConfirmation({
    task: { goal: 'List available WhatsApp socket methods' },
    context: {
      toolResults: [
        { step: 1, tool: 'whatsapp_operation', args: { operation: 'discover' }, result: ['group_metadata', 'send_text'] }
      ]
    },
    proposal: { type: 'final', text: 'Available methods include group_metadata and send_text.' }
  });
  assert.equal(capabilityLookup.confirmed, true);
  assert.equal(capabilityLookup.hardBlockers.length, 0);
});

test('todo helpers deduplicate open items, preserve completed work on todo_set, focus next item, and reconcile activePlan', () => {
  const initial = applyTodoAction([], {
    action: 'todo_set',
    items: [
      { id: 't1', title: 'Inspect gateway logs', status: 'completed', evidence: 'Checked logs cleanly' },
      { id: 't2', title: 'Fix retry handler', status: 'pending' },
      { id: 't3', title: 'Verify with tests', status: 'in_progress' }
    ]
  });
  const focus = getActiveTodoFocus(initial.todoList);
  assert.equal(focus?.id, 't3', 'in_progress item wins focus before pending');

  // todo_add skips open item matching by normalized title/punctuation
  const dup = applyTodoAction(initial.todoList, {
    action: 'todo_add',
    title: 'fix retry handler!'
  });
  assert.equal(dup.changed, false);
  assert.equal(dup.added.length, 0);
  assert.deepEqual(dup.skippedDuplicates, ['fix retry handler!']);

  // todo_set with preserveCompleted retains completed t1 unless replaceCompleted is explicitly enabled
  const replacedPreserving = applyTodoAction(initial.todoList, {
    action: 'todo_set',
    items: [{ id: 't4', title: 'Restart gateway', status: 'pending' }]
  }, { preserveCompleted: true });
  assert.ok(replacedPreserving.todoList.some(item => item.id === 't1' && item.status === 'completed'));
  assert.ok(replacedPreserving.todoList.some(item => item.title === 'Restart gateway'));

  const replacedHard = applyTodoAction(initial.todoList, {
    action: 'todo_set',
    items: [{ id: 't4', title: 'Fresh start only', status: 'pending' }]
  }, { preserveCompleted: false });
  assert.equal(replacedHard.todoList.length, 1);

  // reconcilePlanWithTodoList + evaluateTaskConfirmation clears OPEN_PLAN_STEPS once TODOs close
  const reconciledPlan = reconcilePlanWithTodoList(
    [
      { id: 't1', order: 1, description: 'Inspect gateway logs', status: 'pending' },
      { id: 't2', order: 2, description: 'Fix retry handler', status: 'in_progress' }
    ],
    [
      { id: 't1', title: 'Inspect gateway logs', status: 'completed', evidence: 'OK' },
      { id: 't2', title: 'Fix retry handler', status: 'completed', evidence: 'Patched' }
    ]
  );
  assert.equal(reconciledPlan[0].status, 'completed');
  assert.equal(reconciledPlan[1].status, 'completed');

  const confirmation = evaluateTaskConfirmation({
    task: { goal: 'Fix retry handler' },
    context: {
      activePlan: [
        { id: 't1', order: 1, description: 'Inspect gateway logs', status: 'pending' },
        { id: 't2', order: 2, description: 'Fix retry handler', status: 'in_progress' }
      ],
      todoList: [
        { id: 't1', title: 'Inspect gateway logs', status: 'completed', evidence: 'OK' },
        { id: 't2', title: 'Fix retry handler', status: 'completed', evidence: 'Patched' }
      ],
      toolResults: []
    },
    proposal: { type: 'final', text: 'Inspecting logs and patching the retry handler succeeded.' }
  });
  assert.equal(confirmation.hardBlockers.some(b => b.code === 'OPEN_PLAN_STEPS'), false);
});

test('AgentRuntime tight TODO leash stops TODO-only churn, open-TODO stagnation, and status flip-flops', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'emma-todo-leash-'));
  await writeFile(join(dir, 'a.txt'), 'alpha');
  const store = new Store(join(dir, 'emma.sqlite'));
  await store.open();
  t.after(async () => {
    try { store.close(); } catch {}
    await rm(dir, { recursive: true, force: true });
  });

  // 1) Consecutive TODO-only churn stops within 4 turns and preserves focus checkpoint
  let churnTurn = 0;
  const churnRuntime = new AgentRuntime({
    store,
    workspace: dir,
    rethinkActions: false,
    provider: {
      async complete() {
        churnTurn += 1;
        if (churnTurn === 1) {
          return {
            type: 'tool_call',
            tool: 'manage_tasks',
            arguments: { action: 'todo_set', items: [{ id: 'f1', title: 'Finish concrete step', status: 'in_progress' }] }
          };
        }
        return {
          type: 'tool_call',
          tool: 'manage_tasks',
          arguments: { action: 'todo_add', title: `Extra chore ${churnTurn}` }
        };
      }
    }
  });
  const churnTask = store.createTask({
    goal: 'Complete churn test',
    actorId: 'whatsapp:owner@s.whatsapp.net',
    actorRole: 'owner',
    conversationId: '120363000000000001@g.us'
  });
  const churnPaused = await churnRuntime.run(churnTask.id);
  assert.equal(churnPaused.status, 'paused');
  assert.equal(churnPaused.checkpoint?.loopWarning?.code, 'AGENT_LOOP_STUCK');
  assert.match(churnPaused.checkpoint?.loopWarning?.message || '', /consecutive TODO-only/i);
  assert.equal(churnTurn, 5, 'loop_warning recovery rejects another todo_add instead of burning a second 3-turn churn cycle');
  const churnReloaded = store.getTask(churnTask.id);
  assert.equal(churnReloaded.checkpoint?.activeTodoFocus?.id, 'f1');

  // 2) Open TODO stagnation stops after 12 steps of varying read calls without closing open TODO
  let stagTurn = 0;
  const stagRuntime = new AgentRuntime({
    store,
    workspace: dir,
    rethinkActions: false,
    provider: {
      async complete() {
        stagTurn += 1;
        if (stagTurn === 1) {
          return {
            type: 'tool_call',
            tool: 'manage_tasks',
            arguments: { action: 'todo_set', items: [{ id: 's1', title: 'Never closed step', status: 'in_progress' }] }
          };
        }
        return {
          type: 'tool_call',
          tool: 'read_file',
          arguments: { path: 'a.txt', startLine: stagTurn, endLine: stagTurn }
        };
      }
    }
  });
  const stagTask = store.createTask({
    goal: 'Stagnate with open TODO',
    actorId: 'whatsapp:owner@s.whatsapp.net',
    actorRole: 'owner',
    conversationId: '120363000000000001@g.us'
  });
  const stagPaused = await stagRuntime.run(stagTask.id);
  assert.equal(stagPaused.status, 'paused');
  assert.equal(stagPaused.checkpoint?.loopWarning?.code, 'AGENT_LOOP_STUCK');
  assert.match(stagPaused.checkpoint?.loopWarning?.message || '', /No TODO item progressed/i);
  assert.equal(stagTurn <= 28, true, `Expected stagnation pause <= 28 steps, got ${stagTurn}`);

  // 3) Flip-flopping a TODO item status (completed <-> in_progress) trips AGENT_LOOP_STUCK
  let flipTurn = 0;
  const flipRuntime = new AgentRuntime({
    store,
    workspace: dir,
    rethinkActions: false,
    provider: {
      async complete() {
        flipTurn += 1;
        if (flipTurn === 1) {
          return {
            type: 'tool_call',
            tool: 'manage_tasks',
            arguments: { action: 'todo_set', items: [{ id: 'flip1', title: 'Toggle target', status: 'in_progress' }] }
          };
        }
        if (flipTurn % 2 === 0) {
          return {
            type: 'tool_call',
            tool: 'read_file',
            arguments: { path: 'a.txt', startLine: flipTurn, endLine: flipTurn }
          };
        }
        const cycleStatus = ((Math.floor(flipTurn / 2)) % 2 === 1) ? 'completed' : 'in_progress';
        return {
          type: 'tool_call',
          tool: 'manage_tasks',
          arguments: { action: 'todo_update', todoId: 'flip1', status: cycleStatus }
        };
      }
    }
  });
  const flipTask = store.createTask({
    goal: 'Flip TODO status endlessly',
    actorId: 'whatsapp:owner@s.whatsapp.net',
    actorRole: 'owner',
    conversationId: '120363000000000001@g.us'
  });
  const flipPaused = await flipRuntime.run(flipTask.id);
  assert.equal(flipPaused.status, 'paused');
  assert.equal(flipPaused.checkpoint?.loopWarning?.code, 'AGENT_LOOP_STUCK');
  assert.match(flipPaused.checkpoint?.loopWarning?.message || '', /repeatedly flipped status/i);
});

