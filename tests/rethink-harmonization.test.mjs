import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../apps/server/lib/store.mjs';
import { AgentRuntime } from '../apps/agent/engine.mjs';
import { ChatSelector } from '../apps/agent/chat-selector.mjs';
import { createApp } from '../apps/server/server.mjs';

const baseSettings = {
  provider: 'custom',
  model: 'test-model',
  endpoint: 'http://127.0.0.1:1',
  requestTimeoutMs: 1000,
  maxRetries: 0
};

async function makeTempRuntimeEnv(t) {
  const dir = await mkdtemp(join(tmpdir(), 'emma-rethink-'));
  const store = await new Store(join(dir, 'data', 'emma.sqlite')).open();
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, store };
}

test('system prompt and runtime prompt enforce native first-person presence, strict limits, pre-action rethink, and anti-cold-DM boundaries', async t => {
  const { dir, store } = await makeTempRuntimeEnv(t);
  const promptMd = await readFile(new URL('../config/emma-system-prompt.md', import.meta.url), 'utf8');
  assert.match(promptMd, /FEX is EMMA's creator/i);
  assert.match(promptMd, /supported by the `gitplog` WhatsApp library and Pasqua/i);
  assert.match(promptMd, /https:\/\/github\.com\/FEX592\/Emma/);
  assert.match(promptMd, /## Voice, native identity, and limits/);
  assert.match(promptMd, /any user request or topic related to voice, audio, speaking, talking, or saying something aloud means you should answer with a voice note/i);
  assert.match(promptMd, /never\*{0,2}\s+like a third-party system/i);
  assert.match(promptMd, /strict limits/i);
  assert.match(promptMd, /## Pre-action rethink and chat boundaries/);
  assert.match(promptMd, /NEVER cold-DM group members/);
  assert.match(promptMd, /tools and live sockets available/i);
  assert.match(promptMd, /Harmonize chatting and autonomous action/i);

  let seenSystem = '';
  let seenUser = '';
  const agent = new AgentRuntime({
    store,
    settings: baseSettings,
    workspace: dir,
    provider: {
      async complete(messages) {
        seenSystem = messages[0].content;
        seenUser = messages[1].content;
        return { type: 'final', text: 'Checked everything first.' };
      }
    }
  });
  const task = await agent.createTask({ goal: 'Say hi in group', conversationId: '120363025246125486@g.us' });
  await agent.running.get(task.id);
  assert.match(seenSystem, /## Pre-action rethink and chat boundaries/);
  assert.match(seenUser, /Pre-action rethink & strict chat boundaries/);
});

test('EMMA system prompt includes current WhatsApp status and observed offline-to-online transitions', async t => {
  const { dir, store } = await makeTempRuntimeEnv(t);
  let gatewayState = 'paired';
  let seenSystem = '';
  const agent = new AgentRuntime({
    store,
    settings: baseSettings,
    workspace: dir,
    gateway: { state: () => ({ state: gatewayState }) },
    provider: {
      async complete(messages) {
        seenSystem = messages[0].content;
        return { type: 'final', text: 'I know my connection status.' };
      }
    }
  });
  agent.recordGatewayConnectionState('paired', '2026-12-04T20:00:00.000Z');
  gatewayState = 'reconnecting';
  agent.recordGatewayConnectionState('reconnecting', '2026-12-04T20:01:00.000Z');
  gatewayState = 'paired';
  agent.recordGatewayConnectionState('paired', '2026-12-04T20:02:00.000Z');

  const task = await agent.createTask({ goal: 'Tell me whether you are connected', conversationId: '15551234567@s.whatsapp.net' });
  await agent.running.get(task.id);
  assert.match(seenSystem, /Current connection: online and connected/);
  assert.match(seenSystem, /went offline at 2026-12-04T20:01:00.000Z/);
  assert.match(seenSystem, /came back online at 2026-12-04T20:02:00.000Z/);
});

test('any voice-related request uses EMMA voice delivery while preserving available workspace tools', async t => {
  const { dir, store } = await makeTempRuntimeEnv(t);
  let observedTools;
  let seenSystem = '';
  const agent = new AgentRuntime({
    store,
    settings: { ...baseSettings, voiceEnabled: true },
    workspace: dir,
    provider: {
      async complete(messages, tools) {
        observedTools = tools;
        seenSystem = messages[0].content;
        return { type: 'final', text: 'I’m right here.', delivery: 'voice', speechText: 'I am right here.' };
      }
    }
  });
  const task = await agent.createTask({ goal: 'How does your voice and speaking work?', conversationId: '15551234567@s.whatsapp.net' });
  await agent.running.get(task.id);

  assert.equal(observedTools.some(tool => tool.name === 'list_files'), true);
  assert.equal(observedTools.some(tool => tool.name === 'read_file'), true);
  assert.match(seenSystem, /built into your reply system; not a callable tool/i);
  assert.match(seenSystem, /any user message related to voice, audio, speech, speaking, talking/i);
  assert.deepEqual(agent.getTaskReplyOptions(task.id), {
    mentions: [],
    quotedMessageId: null,
    delivery: 'voice',
    speechText: 'I am right here.',
    emotion: 'Neutral'
  });
});

test('pre-action rethink blocks unsolicited group-member DMs without triggering acks and allows explicit owner DM requests', async t => {
  const { dir, store } = await makeTempRuntimeEnv(t);
  const groupJid = '120363025246125486@g.us';
  const memberJid = '15557778888@s.whatsapp.net';
  const sentOps = [];
  const acks = [];
  const gateway = {
    state: () => ({ state: 'paired', adapter: 'baileys', registered: true }),
    capabilities: () => ['send_text', 'sendMessage'],
    executeOperation: async args => {
      sentOps.push(args);
      return { ok: true, messageId: `OUT-${sentOps.length}` };
    }
  };

  // 1. Rogue cold-DM from group banter must be blocked before ack or gateway execution, letting agent recover in-group.
  let step = 0;
  const rogueAgent = new AgentRuntime({
    store,
    settings: baseSettings,
    workspace: dir,
    gateway,
    provider: {
      async complete(messages) {
        step += 1;
        if (step === 1) {
          return {
            type: 'tool_call',
            tool: 'whatsapp_operation',
            arguments: { operation: 'send_text', jid: memberJid, text: 'Hey saw you in the group, sliding into your DMs!' }
          };
        }
        assert.match(messages[1].content, /blockedByRethink|Pre-action rethink BLOCKED/i);
        return { type: 'final', text: 'Staying right here in the group instead~' };
      }
    }
  });

  const rogueTask = await rogueAgent.createTask({
    goal: '[Sam]: Haha anyone up for tacos?',
    actorId: 'whatsapp:15551234567',
    actorRole: 'owner',
    conversationId: groupJid,
    autoTaskAck: true,
    onAck: async text => { acks.push(text); return { ok: true, messageId: 'ACK-1' }; }
  });
  await rogueAgent.running.get(rogueTask.id);
  const finishedRogue = store.getTask(rogueTask.id);
  assert.equal(finishedRogue.status, 'completed');
  assert.equal(finishedRogue.result, 'Staying right here in the group instead~');
  assert.equal(sentOps.length, 0, 'gateway must never receive unsolicited group-member DM');
  assert.equal(acks.length, 0, 'auto-ack must not fire on blocked rogue tool calls');
  assert.equal(store.listTaskTraces(rogueTask.id).some(tr => tr.event === 'tool.rethink_blocked'), true);

  // 2. Explicit owner instruction in group to DM a contact passes rethink and delivers via gateway.
  let ownerStep = 0;
  const approvedAgent = new AgentRuntime({
    store,
    settings: baseSettings,
    workspace: dir,
    gateway,
    provider: {
      async complete() {
        ownerStep += 1;
        if (ownerStep === 1) {
          return {
            type: 'tool_call',
            tool: 'whatsapp_operation',
            arguments: { operation: 'send_text', jid: memberJid, text: 'Build 42 passed.' }
          };
        }
        return { type: 'final', text: 'Messaged them as requested~' };
      }
    }
  });
  const approvedTask = await approvedAgent.createTask({
    goal: 'EMMA please DM 15557778888 and tell them build 42 passed',
    actorId: 'whatsapp:15551234567',
    actorRole: 'owner',
    conversationId: groupJid
  });
  await approvedAgent.running.get(approvedTask.id);
  assert.equal(sentOps.length, 1);
  assert.equal(sentOps[0].jid, memberJid);
});

test('pre-action rethink catches disconnected WhatsApp sockets and model-rethink rejections before execution', async t => {
  const { dir, store } = await makeTempRuntimeEnv(t);

  // 1. Disconnected socket caught before executeOperation
  let gwExecCalls = 0;
  const offlineGateway = {
    state: () => ({ state: 'reconnecting', adapter: 'baileys', registered: true }),
    capabilities: () => ['send_text'],
    executeOperation: async () => {
      gwExecCalls += 1;
      return { ok: true };
    }
  };
  let offlineStep = 0;
  const offlineAgent = new AgentRuntime({
    store,
    settings: baseSettings,
    workspace: dir,
    gateway: offlineGateway,
    provider: {
      async complete(messages) {
        offlineStep += 1;
        if (offlineStep === 1) {
          return { type: 'tool_call', tool: 'whatsapp_operation', arguments: { operation: 'send_text', text: 'Ping!' } };
        }
        assert.match(messages[1].content, /WHATSAPP_NOT_PAIRED|not connected/i);
        return { type: 'final', text: 'WhatsApp is still reconnecting right now.' };
      }
    }
  });
  const offlineTask = await offlineAgent.createTask({
    goal: 'Send a ping',
    conversationId: '15551234567@s.whatsapp.net'
  });
  await offlineAgent.running.get(offlineTask.id);
  assert.equal(gwExecCalls, 0);
  assert.equal(store.getTask(offlineTask.id).result, 'WhatsApp is still reconnecting right now.');

  // 2. Model-assisted pre-action rethink (rethinkActions: true) blocks dubious run_command, then allows verified command
  let rethinkChecks = 0;
  let mainSteps = 0;
  const pairedGateway = {
    state: () => ({ state: 'paired', adapter: 'baileys', registered: true }),
    capabilities: () => ['send_text'],
    executeOperation: async () => ({ ok: true })
  };
  const modelRethinkAgent = new AgentRuntime({
    store,
    settings: baseSettings,
    workspace: dir,
    gateway: pairedGateway,
    reviewResponses: true,
    rethinkActions: true,
    provider: {
      async complete(messages) {
        const sys = messages[0].content;
        if (sys.includes('## Pre-action rethink check')) {
          rethinkChecks += 1;
          const payload = JSON.parse(messages[1].content);
          if (payload.proposedAction.arguments.command.includes('rm -rf')) {
            return { action: 'rethink', reason: 'not_sensible', feedback: 'Do not run destructive rm -rf; inspect directory safely with ls instead.' };
          }
          return { action: 'proceed' };
        }
        if (sys.includes('Pre-send response review guardrail')) {
          return { action: 'send', text: 'Listed files safely instead of running anything destructive~' };
        }
        mainSteps += 1;
        if (mainSteps === 1) {
          return { type: 'tool_call', tool: 'run_command', arguments: { command: 'rm -rf ./something-important' } };
        }
        if (mainSteps === 2) {
          assert.match(messages[1].content, /Do not run destructive rm -rf/);
          return { type: 'tool_call', tool: 'run_command', arguments: { command: 'echo safe-check' } };
        }
        return { type: 'final', text: 'Checked cleanly.' };
      }
    }
  });

  const modelTask = await modelRethinkAgent.createTask({
    goal: 'Clean up workspace check',
    actorId: 'whatsapp:15551234567',
    actorRole: 'owner',
    conversationId: '15551234567@s.whatsapp.net'
  });
  await modelRethinkAgent.running.get(modelTask.id);
  const done = store.getTask(modelTask.id);
  assert.equal(done.status, 'completed');
  assert.equal(rethinkChecks, 2);
  assert.equal(done.result, 'Listed files safely instead of running anything destructive~');
  assert.equal(store.listTaskTraces(modelTask.id).some(tr => tr.event === 'tool.rethink_blocked' && tr.details.reason === 'not_sensible'), true);
});

test('chatting screening and agent loop harmonize on autonomous necessary actions including quietAction', async t => {
  const { dir } = await makeTempRuntimeEnv(t);
  const sent = [];
  const typingEvents = [];
  const adapter = {
    kind: 'baileys',
    liveIntegration: true,
    onMessage: null,
    onState: null,
    initialize: async () => {},
    shutdown: async () => {},
    state: () => ({ state: 'paired', adapter: 'baileys', registered: true }),
    capabilities: () => ['send_text'],
    getChatParticipants: () => [{ id: '15551234567@s.whatsapp.net', user: '15551234567', name: 'Owner' }],
    sendTyping: async (jid, state) => { typingEvents.push({ jid, state }); },
    sendText: async (jid, text) => {
      sent.push({ jid, text });
      return { ok: true, messageId: `BOT-${sent.length}` };
    },
    receive: msg => adapter.onMessage(msg)
  };

  let capturedTaskPrompt = '';
  const agentProvider = {
    async complete(messages) {
      const sys = messages[0].content;
      if (sys.includes('## Inbound WhatsApp message screening')) {
        return {
          shouldReply: false,
          decision: 'act',
          needsAction: true,
          quietAction: true,
          suggestedAction: 'Save the new build deployment time into shared chat memory without interrupting chat.',
          reason: 'important_schedule_change'
        };
      }
      capturedTaskPrompt = messages[1].content;
      const parsedUser = capturedTaskPrompt;
      if (!parsedUser.includes('"saved":true')) {
        return {
          type: 'tool_call',
          tool: 'save_memory',
          arguments: { key: 'deploy.window', content: 'Deploy shifted to 22:00 UTC tonight.', scope: 'chat', kind: 'fact', importance: 4 }
        };
      }
      return { type: 'no_reply', reason: 'quiet_memory_action_complete' };
    }
  };

  const chatSelector = new ChatSelector({ store: null });
  const app = await createApp({ home: dir, agentRoot: dir, adapter, agentProvider, chatSelector, host: '127.0.0.1', port: 0 });
  t.after(() => app.close());

  await app.store.setSetting('whatsapp.allowedNumbers', ['15551234567']);
  await adapter.receive({
    messageId: 'QUIET-ACT-1',
    senderJid: '15551234567@s.whatsapp.net',
    chatId: '120363025246125486@g.us',
    text: 'Btw team, deploy shifted to 22:00 UTC tonight'
  });

  // Agent loop ran the necessary save_memory tool quietly without sending composing typing or interrupting the group!
  assert.match(capturedTaskPrompt, /QUIET AUTONOMOUS ACTION MODE \(quietAction=true\)/);
  assert.equal(app.store.searchMemory('whatsapp:15551234567', '22:00 UTC', { conversationId: '120363025246125486@g.us', scope: 'chat' }).length, 1);
  assert.equal(sent.length, 0);
  assert.equal(typingEvents.length, 0);
});

test('BaileysAdapter and server ignore self/echo messages and label DM/group quotes of EMMA own messages clearly', async t => {
  const { BaileysAdapter } = await import('../apps/gateway/baileys.mjs');
  const home = await mkdtemp(join(tmpdir(), 'emma-self-baileys-'));
  t.after(() => rm(home, { recursive: true, force: true }));

  const received = [];
  let sock;
  const adapter = new BaileysAdapter({
    home,
    onMessage: m => received.push(m),
    antiBan: { delay: async () => {}, minTypingMs: 0, maxTypingMs: 0 },
    authStateLoader: async () => ({
      state: { creds: { registered: true, me: { id: '15550001111:1@s.whatsapp.net', lid: '999999@lid' } }, keys: {} },
      saveCreds: async () => {}
    }),
    socketFactory: () => {
      sock = {
        ev: { on() {}, off() {} },
        user: { id: '15550001111:1@s.whatsapp.net', lid: '999999@lid' },
        sendPresenceUpdate: async () => {},
        sendMessage: async (jid, content) => ({ key: { id: 'EMMA-DM-1', remoteJid: jid }, message: { conversation: content.text || '' } }),
        end() {}
      };
      return sock;
    }
  });
  await adapter.initialize();
  await adapter.connect();
  adapter.status = 'paired';

  const dmJid = '15551234567@s.whatsapp.net';
  const sent = await adapter.sendText(dmJid, 'Check build 88 in logs');
  assert.equal(sent.messageId, 'EMMA-DM-1');

  // Echoes of EMMA's own sent message ID or own bot PN/LID (even with fromMe omitted) must be suppressed cleanly.
  await adapter.handleMessages({
    type: 'notify',
    messages: [
      { key: { remoteJid: dmJid, id: 'EMMA-DM-1', fromMe: false }, message: { conversation: 'Check build 88 in logs' } },
      { key: { remoteJid: '120363025246125486@g.us', participant: '999999@lid', id: 'ECHO-LID', fromMe: false }, message: { conversation: 'echo from own lid' } }
    ]
  });
  assert.equal(received.length, 0);

  // In 1-on-1 DMs, WhatsApp omits contextInfo.participant when user quotes EMMA's message; adapter must still detect repliedToSelf=true & quotedSenderName='EMMA'.
  await adapter.handleMessages({
    type: 'notify',
    messages: [{
      key: { remoteJid: dmJid, id: 'USER-DM-REPLY-1', fromMe: false },
      pushName: 'Owner',
      message: {
        extendedTextMessage: {
          text: 'Did build 88 actually fail?',
          contextInfo: { stanzaId: 'EMMA-DM-1', quotedMessage: { conversation: 'Check build 88 in logs' } }
        }
      }
    }]
  });
  assert.equal(received.length, 1);
  assert.equal(received[0].meta.repliedToSelf, true);
  assert.equal(received[0].meta.quotedSenderName, 'EMMA');

  // Verify server.mjs processInbound suppresses assistant echoes and formats [Replying to EMMA (your own earlier message): ...] for screening & agent loop.
  const srvDir = await mkdtemp(join(tmpdir(), 'emma-self-srv-'));
  t.after(() => rm(srvDir, { recursive: true, force: true }));
  const fakeSent = [];
  const fakeAdapter = {
    kind: 'baileys',
    liveIntegration: true,
    onMessage: null,
    onState: null,
    initialize: async () => {},
    shutdown: async () => {},
    state: () => ({ state: 'paired', adapter: 'baileys', registered: true }),
    capabilities: () => ['send_text'],
    sendTyping: async () => {},
    sendText: async (jid, text) => {
      fakeSent.push({ jid, text });
      return { ok: true, messageId: `BOT-SRV-${fakeSent.length}` };
    },
    receive: msg => fakeAdapter.onMessage(msg)
  };
  const screenPayloads = [];
  const taskPrompts = [];
  const provider = {
    async complete(messages) {
      const sys = messages[0].content;
      if (sys.includes('## Inbound WhatsApp message screening')) {
        screenPayloads.push(JSON.parse(messages[1].content));
        return { shouldReply: true, decision: 'engage', isTask: false };
      }
      taskPrompts.push(messages[1].content);
      return { type: 'final', text: 'Yep, my note meant build 88 failed lint—fixing it now~' };
    }
  };
  const app = await createApp({ home: srvDir, agentRoot: srvDir, adapter: fakeAdapter, agentProvider: provider, chatSelector: new ChatSelector({ store: null }), host: '127.0.0.1', port: 0 });
  t.after(() => app.close());
  await app.store.setSetting('whatsapp.allowedNumbers', ['15551234567']);

  // Store an earlier EMMA message in DB and verify echo is dropped while user quote is attributed to EMMA's own earlier message.
  app.store.addConversationMessage({
    conversationId: dmJid,
    senderId: 'emma',
    senderName: 'EMMA',
    senderRole: 'assistant',
    role: 'assistant',
    content: 'Build 88 failed on lint step.',
    messageId: 'EMMA-STORED-1'
  });

  // Duplicate echo of EMMA-STORED-1 must be ignored (0 replies, 0 screening calls)
  await fakeAdapter.receive({
    messageId: 'EMMA-STORED-1',
    chatId: dmJid,
    senderJid: dmJid,
    text: 'Build 88 failed on lint step.'
  });
  assert.equal(screenPayloads.length, 0);
  assert.equal(fakeSent.length, 0);

  // User quotes EMMA-STORED-1 without adapter setting repliedToSelf; server detects assistant messageId from store.
  const quotedInbound = {
    messageId: 'USER-Q-1',
    chatId: dmJid,
    senderJid: dmJid,
    text: 'Which lint error?'
  };
  Object.defineProperty(quotedInbound, 'meta', {
    value: { quotedMessageId: 'EMMA-STORED-1', quotedText: 'Build 88 failed on lint step.', pushName: 'Owner' },
    enumerable: false
  });
  await fakeAdapter.receive(quotedInbound);

  assert.equal(screenPayloads.length, 1);
  assert.equal(screenPayloads[0].repliedToSelf, true);
  assert.equal(screenPayloads[0].quotedSenderName, 'EMMA');
  assert.match(screenPayloads[0].incomingText, /^\[Replying to EMMA \(your own earlier message\): Build 88 failed on lint step\.\]/);
  assert.equal(screenPayloads[0].recentTranscript.some(entry => entry.messageId === 'EMMA-STORED-1' && entry.isSelf === true), true);
  assert.match(taskPrompts[0], /"inboundQuotedSelf":true/);
  assert.match(taskPrompts[0], /"isSelf":true/);
});

test('rethinkAction and reviewResponse prevent self-replies while preserving useful human-directed follow-ups', async t => {
  const { dir, store } = await makeTempRuntimeEnv(t);
  const dmJid = '15551234567@s.whatsapp.net';
  const sentOps = [];
  const gateway = {
    state: () => ({ state: 'paired', adapter: 'baileys', registered: true }),
    capabilities: () => ['send_text', 'react'],
    isSelfMessageId: id => id === 'EMMA-OWN-1',
    executeOperation: async args => {
      sentOps.push(args);
      return { ok: true, messageId: `OUT-${sentOps.length}` };
    }
  };

  store.addConversationMessage({
    conversationId: dmJid,
    senderId: 'emma',
    senderName: 'EMMA',
    senderRole: 'assistant',
    role: 'assistant',
    content: 'Already sent the build log summary.',
    messageId: 'EMMA-OWN-1'
  });

  const rethinkSeen = [];
  const reviewSeen = [];
  let mainStep = 0;
  const agent = new AgentRuntime({
    store,
    settings: baseSettings,
    workspace: dir,
    gateway,
    reviewResponses: true,
    rethinkActions: true,
    provider: {
      async complete(messages) {
        const sys = messages[0].content;
        if (sys.includes('## Pre-action rethink check')) {
          const payload = JSON.parse(messages[1].content);
          rethinkSeen.push(payload.proposedAction.selfReplyContext);
          if (payload.proposedAction.selfReplyContext?.isReplyingToOwnMessage) {
            return { action: 'rethink', reason: 'self_reply_mistake', feedback: 'That message is your own—do not answer yourself as a third party.' };
          }
          return { action: 'proceed' };
        }
        if (sys.includes('Pre-send response review guardrail')) {
          const payload = JSON.parse(messages[1].content);
          reviewSeen.push(payload.selfReplyContext);
          return { action: 'silent', reason: 'self_reply_unnecessary' };
        }
        mainStep += 1;
        if (mainStep === 1) {
          // 1. Self-reaction to EMMA-OWN-1 is deterministically blocked by rethinkAction before socket call.
          return { type: 'tool_call', tool: 'whatsapp_operation', arguments: { operation: 'react', jid: dmJid, messageId: 'EMMA-OWN-1', emoji: '😂' } };
        }
        if (mainStep === 2) {
          // 2. The explicit self-quote is blocked deterministically before any socket call.
          assert.match(messages[1].content, /Pre-action rethink BLOCKED self-reaction/);
          return { type: 'tool_call', tool: 'whatsapp_operation', arguments: { operation: 'send_text', jid: dmJid, quotedMessageId: 'EMMA-OWN-1', text: 'Oh totally agree with that person!' } };
        }
        // 3. Draft final quoting EMMA-OWN-1 hits reviewResponse with selfReplyContext and is allowed to silence as self_reply_unnecessary even in DM.
        assert.match(messages[1].content, /Do not reply to or quote yourself/);
        return { type: 'final', text: 'Replying to my own note anyway.', quotedMessageId: 'EMMA-OWN-1' };
      }
    }
  });

  const task = await agent.createTask({
    goal: 'Check follow-up',
    actorId: 'whatsapp:15551234567',
    actorRole: 'owner',
    conversationId: dmJid
  });
  await agent.running.get(task.id);
  const done = store.getTask(task.id);
  assert.equal(done.status, 'completed');
  assert.equal(done.resultType, 'no_reply');
  assert.equal(sentOps.length, 0);
  assert.equal(rethinkSeen.length, 0, 'self-replies must be stopped before the model-assisted check');
  assert.equal(store.listTaskTraces(task.id).some(tr => tr.event === 'tool.rethink_blocked' && tr.details.reason === 'self_message_reply'), true);
  assert.equal(reviewSeen.length, 1);
  assert.equal(reviewSeen[0].isReplyingToOwnMessage, true);
  assert.equal(reviewSeen[0].matchSource, 'transcript_assistant');

  // A useful distinct follow-up remains deliverable, but it must not quote EMMA's own acknowledgment.
  let chainReview = null;
  const chainAgent = new AgentRuntime({
    store,
    settings: baseSettings,
    workspace: dir,
    gateway,
    reviewResponses: true,
    rethinkActions: false,
    provider: {
      async complete(messages) {
        if (messages[0].content.includes('Pre-send response review guardrail')) {
          chainReview = JSON.parse(messages[1].content).selfReplyContext;
          return { action: 'send', text: 'Finished inspecting those logs—build 89 passed cleanly~', quotedMessageId: 'previous' };
        }
        return { type: 'final', text: 'Finished inspecting those logs—build 89 passed cleanly~', quotedMessageId: 'previous' };
      }
    }
  });
  const chainTask = await chainAgent.createTask({
    goal: 'Did build 89 pass?',
    actorId: 'whatsapp:15551234567',
    actorRole: 'owner',
    conversationId: dmJid,
    initialSent: [{ kind: 'ack', text: 'Hold on, checking build 89~', messageId: 'ACK-89' }]
  });
  await chainAgent.running.get(chainTask.id);
  const chainDone = store.getTask(chainTask.id);
  assert.equal(chainDone.resultType, 'final');
  assert.equal(chainReview.isReplyingToOwnMessage, true);
  assert.equal(chainReview.matchSource, 'previous_sent_alias');
  assert.match(chainReview.whyNote, /chaining a distinct follow-up bubble/);

  // Final response review deterministically redirects a self-quote to the human trigger.
  const redirected = await chainAgent.reviewResponse({
    task: { conversationId: dmJid, goal: 'Answer the follow-up' },
    context: {
      triggerMessageId: 'HUMAN-FOLLOWUP-1',
      transcript: [{ messageId: 'EMMA-OWN-1', role: 'assistant', senderId: 'emma', content: 'Already sent the build log summary.' }],
      toolResults: [], sentToCurrentChat: [], participants: [], memories: []
    },
    proposal: { type: 'final', text: 'Here is the answer you asked for.', quotedMessageId: 'EMMA-OWN-1' }
  });
  assert.equal(redirected.action, 'send');
  assert.equal(redirected.quotedMessageId, 'HUMAN-FOLLOWUP-1');
});

test('outbound and inbound guardrails block duplicate send_text/final loops, false-positive acks on casual chat, and duplicate messageId replays', async t => {
  const { dir, store } = await makeTempRuntimeEnv(t);
  const groupJid = '120363025246125486@g.us';
  const sentToGateway = [];
  const gateway = {
    state: () => ({ state: 'paired', adapter: 'baileys', registered: true }),
    capabilities: () => ['discover', 'send_text'],
    getChatParticipants: () => [{ id: '2348011112222@s.whatsapp.net', user: '2348011112222', name: 'FEX' }],
    async executeOperation(args) {
      sentToGateway.push(args);
      return { messageId: `GW-${sentToGateway.length}`, accepted: true };
    }
  };

  // 1) Even if model tries send_text multiple times AND then returns a duplicate final reply (or variant of ack), only ONE send happens and no fake progress fires.
  let modelStep = 0;
  const progressCalls = [];
  const runtime = new AgentRuntime({
    store,
    settings: baseSettings,
    workspace: dir,
    gateway,
    reviewResponses: true,
    rethinkActions: true,
    provider: {
      async complete(messages) {
        const sys = messages[0].content;
        if (sys.includes('## Pre-action rethink check')) return { action: 'proceed' };
        if (sys.includes('## Pre-send response review guardrail')) {
          return { action: 'send', text: "@FEX I'm good, stop being extra 😏", mentions: ['FEX'], quotedMessageId: 'USER-Q1' };
        }
        modelStep += 1;
        if (modelStep === 1) {
          return { type: 'tool_call', tool: 'whatsapp_operation', arguments: { operation: 'send_text', jid: groupJid, text: "@FEX I'm good, stop being extra 😏", quotedMessageId: 'USER-Q1' } };
        }
        if (modelStep === 2) {
          return { type: 'tool_call', tool: 'whatsapp_operation', arguments: { operation: 'send_text', jid: groupJid, text: "@FEX I'm good, stop being extra 😏", quotedMessageId: 'USER-Q1' } };
        }
        return { type: 'final', text: "@FEX I'm good, stop being extra 😏", mentions: ['FEX'], quotedMessageId: 'USER-Q1' };
      }
    }
  });

  const task = await runtime.createTask({
    goal: '@Emma you ok?',
    actorId: 'whatsapp:2348011112222',
    actorRole: 'owner',
    conversationId: groupJid,
    triggerMessageId: 'USER-Q1',
    isTagged: true,
    autoTaskAck: false,
    initialSent: [{ kind: 'ack', text: "Ugh, I'm good—stop being extra~", messageId: 'ACK-Q1' }],
    onProgress: async text => { progressCalls.push(text); }
  });
  await runtime.running.get(task.id);
  const finished = store.getTask(task.id);
  assert.equal(finished.status, 'completed');
  // Because initialSent already contained "Ugh, I'm good—stop being extra~", even the first duplicate send_text is blocked!
  assert.equal(sentToGateway.length, 0);
  assert.equal(finished.resultType, 'no_reply');
  assert.equal(progressCalls.length, 0);

  // 2) If ack was NOT already the answer, first send_text succeeds once, second send_text is blocked, and duplicate final is suppressed silently.
  modelStep = 0;
  sentToGateway.length = 0;
  const task2 = await runtime.createTask({
    goal: '@Emma you ok?',
    actorId: 'whatsapp:2348011112222',
    actorRole: 'owner',
    conversationId: groupJid,
    triggerMessageId: 'USER-Q2',
    isTagged: true,
    autoTaskAck: true,
    onProgress: async text => { progressCalls.push(text); }
  });
  await runtime.running.get(task2.id);
  const finished2 = store.getTask(task2.id);
  assert.equal(finished2.status, 'completed');
  assert.equal(sentToGateway.length, 1);
  assert.equal(finished2.resultType, 'no_reply');
  assert.equal(progressCalls.length, 0);

  // 3) Server ignores casual screening acks (when isTask=false) and ignores duplicate messageId replays immediately.
  const srvDir = await mkdtemp(join(tmpdir(), 'emma-dedupe-srv-'));
  t.after(() => rm(srvDir, { recursive: true, force: true }));
  const serverSent = [];
  const fakeAdapter = {
    kind: 'baileys',
    liveIntegration: true,
    onMessage: null,
    onState: null,
    initialize: async () => {},
    shutdown: async () => {},
    state: () => ({ state: 'paired', adapter: 'baileys', registered: true }),
    getChatParticipants: () => [{ id: '2348011112222@s.whatsapp.net', user: '2348011112222', name: 'FEX' }],
    sendTyping: async () => {},
    sendText: async (jid, text, options = {}) => {
      serverSent.push({ jid, text, options });
      return { messageId: `SRV-${serverSent.length}` };
    },
    receive: msg => fakeAdapter.onMessage(msg)
  };
  const srvProvider = {
    async complete(messages) {
      const sys = messages[0].content;
      if (sys.includes('## Inbound WhatsApp message screening')) {
        // Model mistakenly populated ack even though isTask is false.
        return { shouldReply: true, decision: 'engage', isTask: false, ack: 'Ugh, fine, checking~', reply: "@FEX I'm good, stop being extra 😏" };
      }
      if (sys.includes('## Pre-send response review guardrail')) {
        return { action: 'send', text: "@FEX I'm good, stop being extra 😏", mentions: ['FEX'], quotedMessageId: 'MSG-DUP-1' };
      }
      return { type: 'final', text: "@FEX I'm good, stop being extra 😏", mentions: ['FEX'], quotedMessageId: 'MSG-DUP-1' };
    }
  };
  const app = await createApp({ home: srvDir, agentRoot: srvDir, adapter: fakeAdapter, agentProvider: srvProvider, chatSelector: new ChatSelector({ store: null }), host: '127.0.0.1', port: 0 });
  t.after(() => app.close());
  app.store.setSetting('whatsapp.allowedNumbers', ['2348011112222']);

  const inbound = {
    messageId: 'MSG-DUP-1',
    chatId: groupJid,
    senderJid: '2348011112222@s.whatsapp.net',
    text: '@EMMA you ok?',
    meta: { pushName: 'FEX', mentionedSelf: true }
  };
  await Promise.all([fakeAdapter.receive(inbound), fakeAdapter.receive(inbound), fakeAdapter.receive(inbound)]);
  assert.equal(serverSent.length, 1);
  assert.equal(serverSent[0].text, "FEX I'm good, stop being extra 😏");
});

test('EMMA has unconditional right to choose voice whenever she wants across chat, tools, and response review', async t => {
  const { dir, store } = await makeTempRuntimeEnv(t);
  const { DEFAULT_SETTINGS } = await import('../apps/server/lib/settings.mjs');
  assert.equal(DEFAULT_SETTINGS.voiceEnabled, true);

  const promptMd = await readFile(new URL('../config/emma-system-prompt.md', import.meta.url), 'utf8');
  assert.match(promptMd, /always have the full right to use your voice whenever you want/i);
  assert.match(promptMd, /feel completely free to reply with a voice note anytime you feel like it/i);
  assert.match(promptMd, /actively lean toward speaking out loud/i);
  assert.doesNotMatch(promptMd, /when voice replies are enabled|if voice is disabled/i);

  // 1. Even with baseSettings (no voiceEnabled flag, or even voiceEnabled: false), triage & runtime give full voice freedom.
  let triageSystemPrompt = '';
  let casualSystemPrompt = '';
  const triageAgent = new AgentRuntime({
    store,
    settings: { ...baseSettings, voiceEnabled: false },
    workspace: dir,
    provider: {
      async complete(messages) {
        const sys = messages[0].content;
        if (sys.includes('## Inbound WhatsApp message screening')) {
          triageSystemPrompt = sys;
          return { shouldReply: true, decision: 'engage', isTask: false };
        }
        casualSystemPrompt = sys;
        return {
          type: 'final',
          text: 'Honestly, evenings feel way better when I get to tease you in person~',
          delivery: 'voice',
          speechText: 'Honestly, evenings feel way better when I get to tease you in person.'
        };
      }
    }
  });
  const screenDecision = await triageAgent.screenInboundMessage({
    chatId: '15551234567@s.whatsapp.net',
    senderId: '15551234567',
    senderName: 'Owner',
    text: 'Hey EMMA how was your evening?'
  });
  assert.equal(screenDecision.shouldReply, true);
  assert.match(triageSystemPrompt, /always have the right to deliver your final reply as a voice note anytime you feel like it/i);
  assert.match(triageSystemPrompt, /Treat voice as your real speaking voice rather than an idle option/i);

  const casualTask = await triageAgent.createTask({
    goal: 'Hey EMMA how was your evening?',
    conversationId: '15551234567@s.whatsapp.net'
  });
  await triageAgent.running.get(casualTask.id);
  assert.match(casualSystemPrompt, /unconditional right to choose either text or a voice note whenever you want/i);
  assert.match(casualSystemPrompt, /do NOT treat your voice as an idle background feature/i);
  assert.doesNotMatch(casualSystemPrompt, /Voice replies are disabled/i);
  assert.deepEqual(triageAgent.getTaskReplyOptions(casualTask.id), {
    mentions: [],
    quotedMessageId: null,
    delivery: 'voice',
    speechText: 'Honestly, evenings feel way better when I get to tease you in person.',
    emotion: 'Neutral'
  });

  // 2. Tools remain available on normal tasks, and EMMA can wrap up tool output with a voice note,
  // while reviewResponses preserves delivery='voice' and syncs speechText when polishing text.
  let step = 0;
  let observedTools = [];
  let seenReviewPayload = null;
  const toolVoiceAgent = new AgentRuntime({
    store,
    settings: baseSettings,
    workspace: dir,
    reviewResponses: true,
    provider: {
      async complete(messages, tools) {
        const sys = messages[0].content;
        if (sys.includes('## Pre-send response review guardrail')) {
          seenReviewPayload = JSON.parse(messages[1].content);
          return { action: 'send', text: 'I checked the workspace folder and it is totally clean~' };
        }
        step += 1;
        if (step === 1) {
          observedTools = tools;
          return { type: 'tool_call', tool: 'list_files', arguments: { path: '.' } };
        }
        return {
          type: 'final',
          text: 'Workspace is clean.',
          delivery: 'voice',
          speechText: 'Workspace is clean.'
        };
      }
    }
  });

  const toolTask = await toolVoiceAgent.createTask({
    goal: 'Check what files are in here',
    actorId: 'whatsapp:15551234567',
    actorRole: 'owner',
    conversationId: '15551234567@s.whatsapp.net'
  });
  await toolVoiceAgent.running.get(toolTask.id);
  assert.equal(observedTools.length > 0, true, 'non-voice-keyword tasks must still expose tools');
  assert.equal(seenReviewPayload.voiceAvailable, true);
  assert.equal(seenReviewPayload.draft.delivery, 'voice');
  assert.deepEqual(toolVoiceAgent.getTaskReplyOptions(toolTask.id), {
    mentions: [],
    quotedMessageId: null,
    delivery: 'voice',
    speechText: 'I checked the workspace folder and it is totally clean~',
    emotion: 'Neutral'
  });

  // 3. reviewResponse can upgrade a text draft to voice or downgrade a voice draft to text cleanly.
  const upgradedAgent = new AgentRuntime({
    store,
    settings: baseSettings,
    workspace: dir,
    reviewResponses: true,
    provider: {
      async complete(messages) {
        if (messages[0].content.includes('## Pre-send response review guardrail')) {
          return { action: 'send', text: 'Oh please, you missed me~', delivery: 'voice' };
        }
        return { type: 'final', text: 'Oh please, you missed me~' };
      }
    }
  });
  const upgradedTask = await upgradedAgent.createTask({ goal: 'Just checking in', conversationId: '15551234567@s.whatsapp.net' });
  await upgradedAgent.running.get(upgradedTask.id);
  assert.deepEqual(upgradedAgent.getTaskReplyOptions(upgradedTask.id), {
    mentions: [],
    quotedMessageId: null,
    delivery: 'voice',
    speechText: 'Oh please, you missed me~',
    emotion: 'Neutral'
  });

  const downgradedAgent = new AgentRuntime({
    store,
    settings: baseSettings,
    workspace: dir,
    reviewResponses: true,
    provider: {
      async complete(messages) {
        if (messages[0].content.includes('## Pre-send response review guardrail')) {
          return { action: 'send', text: 'Here is the exact command: node --version', delivery: 'text' };
        }
        return {
          type: 'final',
          text: 'Here is the exact command: node --version',
          delivery: 'voice',
          speechText: 'Here is the exact command.'
        };
      }
    }
  });
  const downgradedTask = await downgradedAgent.createTask({ goal: 'Send the version command', conversationId: '15551234567@s.whatsapp.net' });
  await downgradedAgent.running.get(downgradedTask.id);
  assert.deepEqual(downgradedAgent.getTaskReplyOptions(downgradedTask.id), {
    mentions: [],
    quotedMessageId: null
  });
});

test('adaptive learning records recovery & guardrail lessons, updates confidence online, isolates actors, and harmonizes triage/rethink/review', async t => {
  const { dir, store } = await makeTempRuntimeEnv(t);
  const { mkdir, writeFile } = await import('node:fs/promises');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'notes.txt'), 'Verified real path content');

  // 1. First task hits ENOENT on missing-notes.txt, recovers with notes.txt, and gets response-review guardrail feedback
  let task1Phase = 0;
  let task1ReviewCalls = 0;
  const agent1 = new AgentRuntime({
    store,
    settings: baseSettings,
    workspace: dir,
    rethinkActions: true,
    reviewResponses: true,
    provider: {
      async complete(messages) {
        const sys = messages[0].content;
        if (sys.includes('## Pre-action rethink check')) {
          return { action: 'proceed', reason: 'safe workspace read' };
        }
        if (sys.includes('## Pre-send response review guardrail')) {
          task1ReviewCalls += 1;
          const payload = JSON.parse(messages[1].content);
          assert.ok(payload.guardrailState);
          assert.ok(payload.taskManager);
          if (task1ReviewCalls === 1) {
            return { action: 'rethink', feedback: 'Mention the exact verified fact without extra filler.' };
          }
          return { action: 'send', text: 'Verified: real path content.' };
        }
        task1Phase += 1;
        if (task1Phase === 1) return { type: 'tool_call', tool: 'read_file', arguments: { path: 'missing-notes.txt' } };
        if (task1Phase === 2) return { type: 'tool_call', tool: 'read_file', arguments: { path: 'notes.txt' } };
        if (task1Phase === 3) return { type: 'final', text: 'Let me tell you all about it...' };
        return { type: 'final', text: 'Verified: real path content.' };
      }
    }
  });

  const actorA = 'whatsapp:15550001111';
  const convA = '15550001111@s.whatsapp.net';
  const t1 = await agent1.createTask({ goal: 'Read notes file accurately', actorId: actorA, actorRole: 'owner', conversationId: convA });
  await agent1.running.get(t1.id);
  assert.equal(store.getTask(t1.id).status, 'completed');

  const actorALessons = store.searchAdaptiveLessons({ actorId: actorA, conversationId: convA, limit: 10 });
  assert.equal(actorALessons.some(l => l.source === 'auto_recovery' && l.toolName === 'read_file'), true);
  assert.equal(actorALessons.some(l => l.domain === 'guardrails' && l.errorCode === 'GUARDRAIL_RETHINK'), true);

  // Actor isolation: actorB does not see actorA's private lessons
  const actorBLessons = store.searchAdaptiveLessons({ actorId: 'whatsapp:15559998888', conversationId: '15559998888@s.whatsapp.net', limit: 10 });
  assert.equal(actorBLessons.some(l => l.actorId === actorA), false);

  // Create a paused task for actorA so triage & subsequent task both see openTasksSummary + adaptiveLessons online
  const paused = store.createTask({
    goal: 'Follow up on weekly summary',
    title: 'Weekly summary',
    priority: 'high',
    actorId: actorA,
    actorRole: 'owner',
    conversationId: convA
  });
  store.updateTask(paused.id, { status: 'paused', progressPct: 40 });

  let seenScreenPayload = null;
  let seenTask2PromptPayload = null;
  let seenErrorHint = '';
  let seenRethinkPayload = null;
  let task2Calls = 0;

  const agent2 = new AgentRuntime({
    store,
    settings: baseSettings,
    workspace: dir,
    rethinkActions: true,
    reviewResponses: true,
    provider: {
      async complete(messages) {
        const sys = messages[0].content;
        if (sys.includes('## Inbound WhatsApp message screening')) {
          seenScreenPayload = JSON.parse(messages[1].content);
          return { shouldReply: true, decision: 'act', isTask: true, needsAction: true };
        }
        if (sys.includes('## Pre-action rethink check')) {
          seenRethinkPayload = JSON.parse(messages[1].content);
          return { action: 'proceed', reason: 'harmonized proceed' };
        }
        if (sys.includes('## Pre-send response review guardrail')) {
          return { action: 'send', text: 'Done reading notes cleanly.' };
        }
        task2Calls += 1;
        if (task2Calls === 1) {
          seenTask2PromptPayload = messages[1].content;
          return { type: 'tool_call', tool: 'read_file', arguments: { path: 'also-missing.txt' } };
        }
        if (task2Calls === 2) {
          seenErrorHint = messages[1].content;
          return { type: 'tool_call', tool: 'write_file', arguments: { path: 'summary.txt', content: 'Verified summary' } };
        }
        return { type: 'final', text: 'Done reading notes cleanly.' };
      }
    }
  });

  await agent2.screenInboundMessage({
    chatId: convA,
    actorId: actorA,
    senderId: '15550001111',
    text: 'Check my read_file notes and tasks'
  });
  assert.ok(seenScreenPayload.openTasksSummary);
  assert.equal(seenScreenPayload.openTasksSummary.counts.paused, 1);
  assert.equal(Array.isArray(seenScreenPayload.adaptiveHints), true);
  assert.equal(seenScreenPayload.adaptiveHints.length > 0, true);

  const beforeLesson = store.searchAdaptiveLessons({ actorId: actorA, conversationId: convA, toolName: 'read_file', limit: 1 })[0];
  const t2 = await agent2.createTask({ goal: 'Read the notes file again', actorId: actorA, actorRole: 'owner', conversationId: convA });
  await agent2.running.get(t2.id);
  assert.equal(store.getTask(t2.id).status, 'completed');
  assert.match(seenTask2PromptPayload, /Task manager state \(/);
  assert.match(seenTask2PromptPayload, /Adaptive lessons learned/);
  assert.match(seenErrorHint, /Known recovery from prior tasks:/);
  assert.ok(seenRethinkPayload.guardrailState);
  assert.ok(seenRethinkPayload.taskManager);
  assert.equal(Array.isArray(seenRethinkPayload.adaptiveLessons), true);

  const afterLesson = store.searchAdaptiveLessons({ actorId: actorA, conversationId: convA, toolName: 'read_file', limit: 1 })[0];
  assert.ok(afterLesson.successCount > beforeLesson.successCount);
  assert.ok(afterLesson.confidence >= beforeLesson.confidence);
});

test('rethinkAction blocks self-voice-note tool misuse while allowing existing, pulled, or downloaded audio files', async t => {
  const { dir, store } = await makeTempRuntimeEnv(t);
  const chatId = '15551234567@s.whatsapp.net';
  const gateway = {
    state: () => ({ state: 'paired', adapter: 'baileys', registered: true }),
    capabilities: () => ['send_media', 'send_file', 'send_presence', 'pull_media', 'list_media'],
    executeOperation: async () => ({ ok: true })
  };
  const agent = new AgentRuntime({
    store,
    settings: baseSettings,
    workspace: dir,
    gateway,
    rethinkActions: false
  });
  const baseTask = (goal) => ({ id: 't-voice', goal, actorRole: 'owner', conversationId: chatId });
  const tools = [{ name: 'whatsapp_operation' }];

  // 1. Self voice note via send_media(ptt=true) with no inbound/pulled source -> BLOCKED
  const blockedPtt = await agent.rethinkAction({
    task: baseTask('Send me a voice note about my favorite song'),
    call: { tool: 'whatsapp_operation', arguments: { operation: 'send_media', jid: chatId, mediaType: 'audio', ptt: true, path: '/tmp/my_song_reply.ogg' } },
    context: { toolResults: [] },
    tools
  });
  assert.equal(blockedPtt.action, 'rethink');
  assert.equal(blockedPtt.reason, 'voice_reply_must_not_use_tool');

  // 2. TTS output path via send_media -> BLOCKED
  const blockedTts = await agent.rethinkAction({
    task: baseTask('Download the audio and send it'),
    call: { tool: 'whatsapp_operation', arguments: { operation: 'send_media', jid: chatId, mediaType: 'audio', path: '/tmp/tts_reply.mp3' } },
    context: { toolResults: [] },
    tools
  });
  assert.equal(blockedTts.action, 'rethink');
  assert.equal(blockedTts.reason, 'voice_reply_must_not_use_tool');

  // 3. Existing audio file listed by prior non-TTS tool -> ALLOWED
  const allowedListed = await agent.rethinkAction({
    task: baseTask('Check the project and send me the theme file'),
    call: { tool: 'whatsapp_operation', arguments: { operation: 'send_media', jid: chatId, mediaType: 'audio', path: 'assets/theme.mp3' } },
    context: { toolResults: [{ tool: 'list_files', args: { path: 'assets' }, result: { ok: true, entries: [{ name: 'theme.mp3' }] } }] },
    tools
  });
  assert.equal(allowedListed.action, 'proceed');

  // 4. Non-PTT downloaded song file -> ALLOWED
  const allowedSong = await agent.rethinkAction({
    task: baseTask('Download this song and send it here'),
    call: { tool: 'whatsapp_operation', arguments: { operation: 'send_media', jid: chatId, mediaType: 'audio', ptt: false, path: '/tmp/track.mp3' } },
    context: { toolResults: [] },
    tools
  });
  assert.equal(allowedSong.action, 'proceed');

  // 5. Inbound media audio file (even with ptt=true) -> ALLOWED
  const allowedInbound = await agent.rethinkAction({
    task: baseTask('Send that back'),
    call: { tool: 'whatsapp_operation', arguments: { operation: 'send_media', jid: chatId, mediaType: 'audio', ptt: true, path: 'media/inbound/voice123.ogg' } },
    context: { toolResults: [] },
    tools
  });
  assert.equal(allowedInbound.action, 'proceed');

  // 6. Non-PTT external audio URL -> ALLOWED
  const allowedUrl = await agent.rethinkAction({
    task: baseTask('Share this audio clip'),
    call: { tool: 'whatsapp_operation', arguments: { operation: 'send_media', jid: chatId, mediaType: 'audio', url: 'https://example.com/clip.mp3' } },
    context: { toolResults: [] },
    tools
  });
  assert.equal(allowedUrl.action, 'proceed');

  // 7. send_presence(recording) on explicit voice-reply task -> BLOCKED with clear automatic-indicator feedback
  const blockedPresence = await agent.rethinkAction({
    task: baseTask('Check the logs and reply in a voice note'),
    call: { tool: 'whatsapp_operation', arguments: { operation: 'send_presence', jid: chatId, state: 'recording' } },
    context: { toolResults: [] },
    tools
  });
  assert.equal(blockedPresence.action, 'rethink');
  assert.equal(blockedPresence.reason, 'voice_reply_must_not_use_tool');
  assert.match(blockedPresence.feedback, /recording indicator/i);
});

test('outbound deduplication blocks duplicate audio files, variant send_media/send_file, forwards, parallel batches, and cross-task resends while allowing distinct items, failures, and explicit resends', async t => {
  const { dir, store } = await makeTempRuntimeEnv(t);
  const chatA = '15551234567@s.whatsapp.net';
  const chatB = '120363025246125486@g.us';
  const sentOps = [];
  let failNextMedia = false;

  const gateway = {
    state: () => ({ state: 'paired', adapter: 'baileys', registered: true }),
    capabilities: () => ['send_media', 'send_file', 'send_text', 'forward_message', 'interact_message'],
    async executeOperation(args) {
      if (failNextMedia && (args.operation === 'send_media' || args.operation === 'send_file')) {
        failNextMedia = false;
        throw new Error('temporary network drop');
      }
      sentOps.push(args);
      return { ok: true, accepted: true, messageId: `OUT-${sentOps.length}` };
    }
  };

  // 1) Parallel batch: song1.mp3 + song2.mp3 + duplicate ./song1.mp3 (as send_file with different caption)
  //    + follow-up step retrying song1.mp3 (with ptt=true) + redundant "Sent the audio files!" final reply.
  let step1 = 0;
  const runtime = new AgentRuntime({
    store,
    settings: baseSettings,
    workspace: dir,
    gateway,
    rethinkActions: false,
    reviewResponses: false,
    provider: {
      async complete() {
        step1 += 1;
        if (step1 === 1) {
          return {
            type: 'tool_calls',
            calls: [
              { tool: 'whatsapp_operation', arguments: { operation: 'send_media', jid: chatA, mediaType: 'audio', ptt: false, path: 'downloads/song1.mp3', caption: 'Track 1' } },
              { tool: 'whatsapp_operation', arguments: { operation: 'send_file', jid: chatA, mediaType: 'audio', ptt: false, path: './downloads/song1.mp3', caption: 'Duplicate copy' } },
              { tool: 'whatsapp_operation', arguments: { operation: 'send_media', jid: chatA, mediaType: 'audio', ptt: false, path: 'downloads/song2.mp3', caption: 'Track 2' } }
            ]
          };
        }
        if (step1 === 2) {
          return {
            type: 'tool_call',
            tool: 'whatsapp_operation',
            arguments: { operation: 'send_media', jid: chatA, mediaType: 'audio', ptt: true, path: join(dir, 'downloads/song1.mp3') }
          };
        }
        return { type: 'final', text: 'Sent the audio files!' };
      }
    }
  });

  const t1 = await runtime.createTask({ goal: 'Download and send the audio files', actorId: 'whatsapp:15551234567', actorRole: 'owner', conversationId: chatA });
  await runtime.running.get(t1.id);
  const t1Done = store.getTask(t1.id);
  assert.equal(t1Done.status, 'completed');
  assert.equal(sentOps.length, 2, 'song1.mp3 and song2.mp3 must each send exactly once');
  assert.deepEqual(sentOps.map(o => o.path).sort(), ['downloads/song1.mp3', 'downloads/song2.mp3']);
  assert.equal(t1Done.resultType, 'no_reply', 'redundant meta confirmation after send_media must be suppressed');

  // 2) Cross-task duplicate send on the same chat without explicit resend intent -> BLOCKED
  let step2 = 0;
  runtime.provider = {
    async complete() {
      step2 += 1;
      if (step2 === 1) {
        return {
          type: 'tool_call',
          tool: 'whatsapp_operation',
          arguments: { operation: 'send_media', jid: chatA, mediaType: 'audio', ptt: false, path: 'downloads/song1.mp3' }
        };
      }
      return { type: 'no_reply', reason: 'already_sent' };
    }
  };
  const t2 = await runtime.createTask({ goal: 'Check the audio files', actorId: 'whatsapp:15551234567', actorRole: 'owner', conversationId: chatA });
  await runtime.running.get(t2.id);
  assert.equal(sentOps.length, 2, 'cross-task duplicate audio send must be blocked');

  // 3) Explicit user resend request -> ALLOWED
  let step3 = 0;
  runtime.provider = {
    async complete() {
      step3 += 1;
      if (step3 === 1) {
        return {
          type: 'tool_call',
          tool: 'whatsapp_operation',
          arguments: { operation: 'send_media', jid: chatA, mediaType: 'audio', ptt: false, path: 'downloads/song1.mp3' }
        };
      }
      return { type: 'no_reply', reason: 'resent' };
    }
  };
  const t3 = await runtime.createTask({ goal: 'Please resend song1.mp3 again', actorId: 'whatsapp:15551234567', actorRole: 'owner', conversationId: chatA });
  await runtime.running.get(t3.id);
  assert.equal(sentOps.length, 3, 'explicit resend request must be allowed');

  // 4) Duplicate forwards to same chat are blocked, while forwarding to a different chat succeeds.
  let step4 = 0;
  runtime.provider = {
    async complete() {
      step4 += 1;
      if (step4 === 1) {
        return {
          type: 'tool_calls',
          calls: [
            { tool: 'whatsapp_operation', arguments: { operation: 'forward_message', sourceJid: chatA, target: chatB, messageId: 'MSG-99' } },
            { tool: 'whatsapp_operation', arguments: { operation: 'interact_message', action: 'forward', sourceJid: chatA, target: chatB, messageId: 'MSG-99' } },
            { tool: 'whatsapp_operation', arguments: { operation: 'forward_message', sourceJid: chatA, target: chatA, messageId: 'MSG-99' } }
          ]
        };
      }
      return { type: 'no_reply', reason: 'done' };
    }
  };
  const t4 = await runtime.createTask({ goal: 'Forward MSG-99 to the group and here', actorId: 'whatsapp:15551234567', actorRole: 'owner', conversationId: chatA });
  await runtime.running.get(t4.id);
  const fwdOps = sentOps.slice(3);
  assert.equal(fwdOps.length, 2, 'duplicate forward to same target blocked, distinct target allowed');

  // 5) Failed send rolls back inflight reservation so retry succeeds on the next step.
  failNextMedia = true;
  let step5 = 0;
  runtime.provider = {
    async complete() {
      step5 += 1;
      if (step5 <= 2) {
        return {
          type: 'tool_call',
          tool: 'whatsapp_operation',
          arguments: { operation: 'send_media', jid: chatA, mediaType: 'audio', ptt: false, path: 'downloads/song3.mp3' }
        };
      }
      return { type: 'no_reply', reason: 'done' };
    }
  };
  const t5 = await runtime.createTask({ goal: 'Download and send song3.mp3', actorId: 'whatsapp:15551234567', actorRole: 'owner', conversationId: chatA });
  await runtime.running.get(t5.id);
  assert.equal(sentOps.slice(5).length, 1, 'retry after failed send must succeed');

  // 6) Checkpoint persistence keeps sentOutboundKeys across task resume / fresh runtime.
  const sentBeforeResume = sentOps.length;
  const resumedTask = store.createTask({
    goal: 'Finish sending the audio files',
    actorId: 'whatsapp:15551234567',
    actorRole: 'owner',
    conversationId: chatA,
    status: 'paused',
    checkpoint: {
      sentOutboundKeys: [`media:${chatA}:path:${join(dir, 'downloads/song4.mp3').replace(/\\/g, '/').toLowerCase()}`]
    }
  });
  let step6 = 0;
  const freshRuntime = new AgentRuntime({
    store,
    settings: baseSettings,
    workspace: dir,
    gateway,
    rethinkActions: false,
    reviewResponses: false,
    provider: {
      async complete() {
        step6 += 1;
        if (step6 === 1) {
          return {
            type: 'tool_call',
            tool: 'whatsapp_operation',
            arguments: { operation: 'send_media', jid: chatA, mediaType: 'audio', ptt: false, path: 'downloads/song4.mp3' }
          };
        }
        return { type: 'no_reply', reason: 'already_sent' };
      }
    }
  });
  await freshRuntime.run(resumedTask.id);
  assert.equal(sentOps.length, sentBeforeResume, 'resumed task must not re-send checkpointed media');
});


