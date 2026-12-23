import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../apps/server/server.mjs';
import { ChatSelector } from '../apps/agent/chat-selector.mjs';

function makeAdapter({ botNumber = '15559990001' } = {}) {
  const sent = [];
  const typing = [];
  const adapter = {
    kind: 'baileys',
    liveIntegration: true,
    onMessage: null,
    onEvent: null,
    onState: null,
    state: () => ({ state: 'paired', adapter: 'baileys', liveIntegration: true }),
    async initialize() { return { state: 'paired' }; },
    async shutdown() {},
    selfIdentity: () => ({ botJid: `${botNumber}@s.whatsapp.net`, botNumber, botLid: null, botName: 'EMMA' }),
    isSelfMessage: msg => Boolean(msg?.senderJid?.startsWith(botNumber)),
    getChatParticipants: () => [{ id: '15551234567@s.whatsapp.net', phoneNumber: '15551234567', name: 'Owner' }],
    async sendTyping(chatId, state) {
      typing.push({ chatId, state, at: Date.now() });
    },
    async sendText(chatId, text, opts = {}) {
      const entry = { chatId, text, opts, messageId: `BOT-${sent.length + 1}`, at: Date.now() };
      sent.push(entry);
      return { ok: true, messageId: entry.messageId };
    },
    async receive(message) {
      return adapter.onMessage?.(message);
    }
  };
  return { adapter, sent, typing };
}

test('same-chat casual message responds immediately while a real task is still running in that DM', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-same-chat-dm-'));
  const { adapter, sent } = makeAdapter();
  const owner = '15551234567';
  const dm = `${owner}@s.whatsapp.net`;

  let releaseSlowTask;
  let markSlowTaskStarted;
  const slowTaskStarted = new Promise(resolve => { markSlowTaskStarted = resolve; });
  const slowTaskGate = new Promise(resolve => { releaseSlowTask = resolve; });

  const agentProvider = {
    async complete(messages) {
      const sys = String(messages?.[0]?.content || '');
      const user = String(messages?.[1]?.content || '');
      if (sys.includes('## Inbound WhatsApp message screening')) {
        const parsed = JSON.parse(user);
        if (parsed.incomingText.includes('slow audit')) {
          return { shouldReply: true, decision: 'engage', isTask: true, ack: 'Starting that audit now.' };
        }
        return { shouldReply: true, decision: 'engage', isTask: false, reply: 'Yep, still right here talking to you!' };
      }
      const goalLine = user.split('\n')[0] || '';
      if (goalLine.includes('slow audit')) {
        markSlowTaskStarted();
        await slowTaskGate;
        return { type: 'final', text: 'Audit finished completely.' };
      }
      return { type: 'final', text: 'Yep, still right here talking to you!' };
    }
  };

  const app = await createApp({
    home,
    host: '127.0.0.1',
    port: 0,
    adapter,
    agentProvider,
    chatSelector: new ChatSelector()
  });
  t.after(async () => {
    releaseSlowTask?.();
    await app.close();
    await rm(home, { recursive: true, force: true });
  });
  app.store.setSetting('whatsapp.allowedNumbers', [owner]);

  const taskPromise = adapter.receive({
    messageId: 'DM-TASK-1',
    senderJid: dm,
    chatId: dm,
    text: 'Run a slow audit on the logs'
  });
  await slowTaskStarted;

  // Send a casual message in the EXACT SAME DM while the task is still blocked.
  await adapter.receive({
    messageId: 'DM-CHAT-2',
    senderJid: dm,
    chatId: dm,
    text: 'Hey Emma are you still there?'
  });

  // The second message must be answered BEFORE the slow task is released.
  assert.ok(
    sent.some(m => m.text.includes('still right here talking to you')),
    `Expected immediate same-chat reply while task is running. Sent: ${JSON.stringify(sent.map(m => m.text))}`
  );
  assert.equal(sent.some(m => m.text.includes('Audit finished completely')), false);

  // Now finish the background task and confirm it delivers cleanly quoting the original request.
  releaseSlowTask();
  await taskPromise;

  const finalAudit = sent.find(m => m.text.includes('Audit finished completely'));
  assert.ok(finalAudit, 'Expected background task to still deliver its final reply');
  assert.equal(finalAudit.opts?.quotedMessageId, 'DM-TASK-1');
  assert.equal(app.store.getInboundMessage(dm, 'DM-TASK-1')?.status, 'completed');
  assert.equal(app.store.getInboundMessage(dm, 'DM-CHAT-2')?.status, 'completed');
});

test('same-group stop command cancels a running task immediately without stale final reply or tool execution', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-same-group-kill-'));
  const { adapter, sent } = makeAdapter();
  const owner = '15551234567';
  const groupJid = '120363025246125486@g.us';

  let releaseSlowModel;
  let markSlowModelStarted;
  const slowModelStarted = new Promise(resolve => { markSlowModelStarted = resolve; });
  const slowModelGate = new Promise(resolve => { releaseSlowModel = resolve; });
  let slowTaskToolExecuted = false;
  let sawActiveTaskInTriage = false;
  let cancelToolCalled = false;

  const agentProvider = {
    async complete(messages) {
      const sys = String(messages?.[0]?.content || '');
      const user = String(messages?.[1]?.content || '');
      if (sys.includes('## Inbound WhatsApp message screening')) {
        const parsed = JSON.parse(user);
        if (parsed.incomingText.includes('kill that task')) {
          sawActiveTaskInTriage = Boolean(parsed.openTasksSummary?.activeTasks?.some(t => t.status === 'running'));
          return { shouldReply: true, decision: 'engage', isTask: true };
        }
        return { shouldReply: true, decision: 'engage', isTask: true, ack: 'On it, digging into the group task.' };
      }

      const goalLine = user.split('\n')[0] || '';
      if (goalLine.includes('kill that task')) {
        if (!cancelToolCalled) {
          cancelToolCalled = true;
          const runningTask = app.store.listTasks().find(tsk => tsk.status === 'running' && tsk.goal.includes('long group job'));
          assert.ok(runningTask, 'Expected running task to be visible to same-group cancel turn');
          return {
            type: 'tool_call',
            tool: 'manage_tasks',
            arguments: { action: 'cancel', taskId: runningTask.id }
          };
        }
        return { type: 'final', text: 'Killed the running task right away.' };
      }

      if (goalLine.includes('long group job')) {
        markSlowModelStarted();
        await slowModelGate;
        // Return a tool call AFTER cancellation to ensure checkCooperativeControl('after_model') blocks it!
        return {
          type: 'tool_call',
          tool: 'list_files',
          arguments: { path: '.' }
        };
      }
      slowTaskToolExecuted = true;
      return { type: 'final', text: 'Should never be sent after kill.' };
    }
  };

  const app = await createApp({
    home,
    host: '127.0.0.1',
    port: 0,
    adapter,
    agentProvider,
    chatSelector: new ChatSelector()
  });
  t.after(async () => {
    releaseSlowModel?.();
    await app.close();
    await rm(home, { recursive: true, force: true });
  });
  app.store.setSetting('whatsapp.allowedNumbers', [owner]);
  app.store.setSetting('whatsapp.chatAccess', {
    dmPolicy: 'owners_only',
    groupPolicy: 'all',
    groupReadMode: 'tagged_only',
    groupJids: [],
    blockedGroupJids: [],
    directNumbers: [],
    blockedNumbers: [],
    groupTagging: { mode: 'anyone', numbers: [] },
    nonOwnerTools: 'none',
    customPolicies: { global: '', chats: {} },
    groupSettings: {}
  });

  const taskPromise = adapter.receive({
    messageId: 'GRP-TASK-1',
    senderJid: `${owner}@s.whatsapp.net`,
    chatId: groupJid,
    text: '@EMMA run a long group job',
    meta: { mentionedSelf: true }
  });
  await slowModelStarted;

  await adapter.receive({
    messageId: 'GRP-KILL-2',
    senderJid: `${owner}@s.whatsapp.net`,
    chatId: groupJid,
    text: '@EMMA kill that task',
    meta: { mentionedSelf: true }
  });

  assert.equal(sawActiveTaskInTriage, true, 'Triage in the same group must see the active running task');
  assert.ok(
    sent.some(m => m.chatId === groupJid && m.text.includes('Killed the running task')),
    `Expected cancel confirmation in same group. Sent: ${JSON.stringify(sent.map(m => m.text))}`
  );

  // Release the killed task's in-flight model call; it must halt immediately without running tools or replying.
  releaseSlowModel();
  await taskPromise;

  const cancelledTask = app.store.listTasks().find(tsk => tsk.goal.includes('long group job'));
  assert.equal(cancelledTask?.status, 'cancelled');
  assert.equal(slowTaskToolExecuted, false, 'Cancelled task must not execute another tool after model returns');
  assert.equal(sent.some(m => m.text.includes('Should never be sent')), false);
  assert.equal(app.store.getInboundMessage(groupJid, 'GRP-TASK-1')?.status, 'completed');
});

test('message arriving while a real task is still in screening does not stall once task launches', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-same-chat-race-'));
  const { adapter, sent } = makeAdapter();
  const owner = '15551234567';
  const dm = `${owner}@s.whatsapp.net`;

  let releaseScreen1;
  let markScreen1Started;
  const screen1Started = new Promise(resolve => { markScreen1Started = resolve; });
  const screen1Gate = new Promise(resolve => { releaseScreen1 = resolve; });

  let releaseSlowTask;
  const slowTaskGate = new Promise(resolve => { releaseSlowTask = resolve; });

  const agentProvider = {
    async complete(messages) {
      const sys = String(messages?.[0]?.content || '');
      const user = String(messages?.[1]?.content || '');
      if (sys.includes('## Inbound WhatsApp message screening')) {
        const parsed = JSON.parse(user);
        if (parsed.incomingText.includes('race task')) {
          markScreen1Started();
          await screen1Gate;
          return { shouldReply: true, decision: 'engage', isTask: true };
        }
        return { shouldReply: true, decision: 'engage', isTask: false, reply: 'Fast reply passed right through!' };
      }
      const goalLine = user.split('\n')[0] || '';
      if (goalLine.includes('race task')) {
        await slowTaskGate;
        return { type: 'final', text: 'Race task done.' };
      }
      return { type: 'final', text: 'Fast reply passed right through!' };
    }
  };

  const app = await createApp({
    home,
    host: '127.0.0.1',
    port: 0,
    adapter,
    agentProvider,
    chatSelector: new ChatSelector()
  });
  t.after(async () => {
    releaseScreen1?.();
    releaseSlowTask?.();
    await app.close();
    await rm(home, { recursive: true, force: true });
  });
  app.store.setSetting('whatsapp.allowedNumbers', [owner]);

  const p1 = adapter.receive({ messageId: 'RACE-1', senderJid: dm, chatId: dm, text: 'Start race task' });
  await screen1Started;

  // msg2 arrives BEFORE msg1 finishes screening / creates the task!
  const p2 = adapter.receive({ messageId: 'RACE-2', senderJid: dm, chatId: dm, text: 'Quick ping' });
  await new Promise(r => setTimeout(r, 20));
  releaseScreen1();

  await p2;
  assert.ok(sent.some(m => m.text.includes('Fast reply passed right through!')));
  assert.equal(sent.some(m => m.text.includes('Race task done.')), false);

  releaseSlowTask();
  await p1;
  assert.ok(sent.some(m => m.text.includes('Race task done.')));
});

test('sendSafeReply handles sendText failure cleanly without ReferenceError on dedupeKey', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-send-fail-'));
  const { adapter } = makeAdapter();
  const owner = '15551234567';
  const dm = `${owner}@s.whatsapp.net`;
  let sendAttempts = 0;
  adapter.sendText = async () => {
    sendAttempts += 1;
    throw new Error('temporary socket drop');
  };

  const agentProvider = {
    async complete(messages) {
      const sys = String(messages?.[0]?.content || '');
      if (sys.includes('## Inbound WhatsApp message screening')) {
        return { shouldReply: true, decision: 'engage', isTask: false, reply: 'Testing send error recovery.' };
      }
      return { type: 'final', text: 'Testing send error recovery.' };
    }
  };

  const app = await createApp({
    home,
    host: '127.0.0.1',
    port: 0,
    adapter,
    agentProvider,
    chatSelector: new ChatSelector(),
    typingOptions: { minDelayMs: 0, maxDelayMs: 0 }
  });
  t.after(async () => {
    await app.close();
    await rm(home, { recursive: true, force: true });
  });
  app.store.setSetting('whatsapp.allowedNumbers', [owner]);

  await adapter.receive({ messageId: 'SEND-FAIL-1', senderJid: dm, chatId: dm, text: 'Hello' });
  assert.equal(sendAttempts >= 1, true);
  assert.equal(app.store.getInboundMessage(dm, 'SEND-FAIL-1')?.status, 'retryable');
  const outbound = app.store.db.prepare('SELECT status, last_error FROM outbound_messages WHERE conversation_id=?').get(dm);
  assert.equal(outbound?.status, 'retryable');
  assert.match(outbound?.last_error || '', /temporary socket drop/);
});
