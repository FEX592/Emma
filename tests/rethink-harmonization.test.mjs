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

test('system prompt and runtime prompt enforce pre-action rethink, socket availability checks, and anti-cold-DM boundaries', async t => {
  const { dir, store } = await makeTempRuntimeEnv(t);
  const promptMd = await readFile(new URL('../config/emma-system-prompt.md', import.meta.url), 'utf8');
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
  assert.equal(app.store.searchMemory('whatsapp:15551234567', '22:00 UTC', { conversationId: '120363025246125486@g.us' }).length, 1);
  assert.equal(sent.length, 0);
  assert.equal(typingEvents.length, 0);
});
