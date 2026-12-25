import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../apps/server/lib/store.mjs';
import { AgentRuntime } from '../apps/agent/engine.mjs';
import { createApp } from '../apps/server/server.mjs';
import { ChatSelector } from '../apps/agent/chat-selector.mjs';

const BASE_SETTINGS = {
  provider: 'custom',
  model: 'test-model',
  endpoint: 'https://example.invalid/v1',
  requestTimeoutMs: 5000,
  maxRetries: 0
};

async function makeTempEnv(t) {
  const home = await mkdtemp(join(tmpdir(), 'emma-loop-pause-'));
  const workspace = join(home, 'workspace');
  await mkdir(workspace, { recursive: true });
  const store = await new Store(join(home, 'data', 'emma.sqlite')).open();
  t.after(async () => {
    try { store.close(); } catch {}
    await rm(home, { recursive: true, force: true });
  });
  return { home, workspace, store };
}

function makeTask(store, goal = 'Test task') {
  return store.createTask({
    goal,
    title: goal,
    actorId: 'local-owner',
    actorRole: 'owner',
    conversationId: 'local-dashboard'
  });
}

test('loop break pauses task, warns the model with tools, and resumes cleanly when model pivots', async t => {
  const { workspace, store } = await makeTempEnv(t);
  await writeFile(join(workspace, 'answer.txt'), 'verified-42');
  let sawWarningWithTools = false;
  let sawCompactLedgerOnWarning = false;
  let step = 0;

  const provider = {
    async complete(messages, tools) {
      const userPrompt = String(messages?.[1]?.content || '');
      if (!sawWarningWithTools && tools.length > 0 && /LOOP WARNING \(task paused/i.test(userPrompt)) {
        sawWarningWithTools = true;
        sawCompactLedgerOnWarning = /Previous tool calls in this task/i.test(userPrompt) && /run_command\(echo same\) -> ok/.test(userPrompt);
        return { type: 'tool_call', tool: 'read_file', arguments: { path: 'answer.txt' } };
      }
      step += 1;
      if (sawWarningWithTools) {
        return { type: 'final', text: 'Recovered after reading verified-42.' };
      }
      return { type: 'tool_call', tool: 'run_command', arguments: { command: 'echo same' } };
    }
  };

  const runtime = new AgentRuntime({ workspace, store, settings: BASE_SETTINGS, provider, rethinkActions: false });
  const task = makeTask(store, 'Recover from loop warning');
  const finished = await runtime.run(task.id);

  assert.equal(sawWarningWithTools, true);
  assert.equal(sawCompactLedgerOnWarning, true);
  assert.equal(finished.status, 'completed');
  assert.match(finished.result, /verified-42/);
  const traces = store.listTaskTraces(task.id).map(tr => tr.event);
  assert.ok(traces.includes('task.paused'), 'expected task.paused trace on loop break');
  assert.ok(traces.includes('task.resumed'), 'expected task.resumed trace after model pivoted');
});

test('compact previousToolCalls ledger tracks older calls beyond PROMPT_RESULT_KEEP and summarizes counts', async t => {
  const { workspace, store } = await makeTempEnv(t);
  let capturedLastPrompt = '';
  let step = 0;

  const provider = {
    async complete(messages) {
      const userPrompt = String(messages?.[1]?.content || '');
      step += 1;
      if (step <= 28) {
        return { type: 'tool_call', tool: 'run_command', arguments: { command: `echo item-${step}` } };
      }
      capturedLastPrompt = userPrompt;
      return { type: 'final', text: 'Done counting items.' };
    }
  };

  const runtime = new AgentRuntime({ workspace, store, settings: BASE_SETTINGS, provider, rethinkActions: false });
  const task = makeTask(store, 'Run 28 distinct commands');
  const done = await runtime.run(task.id);

  assert.equal(done.status, 'completed');
  assert.match(capturedLastPrompt, /Previous tool calls in this task/);
  assert.match(capturedLastPrompt, /earlier\(4\): run_command\(x4\)/);
  assert.match(capturedLastPrompt, /s28 run_command\(echo item-28\) -> ok/);
  assert.ok(!capturedLastPrompt.includes('s1 run_command(echo item-1)'), 'older calls should be rolled up into earlier(...)');
});

test('parallel tool batches under the same task expose [pN] markers and sibling running calls to rethinkAction and next prompt', async t => {
  const { workspace, store } = await makeTempEnv(t);
  await writeFile(join(workspace, 'one.txt'), 'first');
  await writeFile(join(workspace, 'two.txt'), 'second');

  const seenRethinkLedgers = [];
  let capturedAfterBatch = '';
  let step = 0;

  const provider = {
    async complete(messages) {
      const sys = String(messages?.[0]?.content || '');
      if (sys.includes('pre-action checker')) {
        const payload = JSON.parse(String(messages?.[1]?.content || '{}'));
        seenRethinkLedgers.push(payload.previousToolCalls || '');
        return { action: 'proceed' };
      }
      step += 1;
      if (step === 1) {
        return {
          type: 'tool_calls',
          calls: [
            { tool: 'read_file', arguments: { path: 'one.txt' } },
            { tool: 'read_file', arguments: { path: 'two.txt' } },
            { tool: 'run_command', arguments: { command: 'echo parallel-ok' } }
          ]
        };
      }
      capturedAfterBatch = String(messages?.[1]?.content || '');
      return { type: 'final', text: 'Read all in parallel.' };
    }
  };

  const runtime = new AgentRuntime({ workspace, store, settings: BASE_SETTINGS, provider, rethinkActions: true });
  const task = makeTask(store, 'Parallel read and command');
  const done = await runtime.run(task.id);

  assert.equal(done.status, 'completed');
  assert.ok(seenRethinkLedgers.length >= 1, 'expected rethink check for run_command in parallel batch');
  assert.match(seenRethinkLedgers[0], /\[p3\] read_file\(one\.txt\)/);
  assert.match(seenRethinkLedgers[0], /\[p3\] read_file\(two\.txt\)/);
  assert.match(seenRethinkLedgers[0], /\[p3\] run_command\(echo parallel-ok\)/);
  assert.match(capturedAfterBatch, /s1 \[p3\] read_file\(one\.txt\) -> ok/);
  assert.match(capturedAfterBatch, /s1 \[p3\] read_file\(two\.txt\) -> ok/);
  assert.match(capturedAfterBatch, /s1 \[p3\] run_command\(echo parallel-ok\) -> ok/);
});

test('server delivers pause warning note and marks inbound needs_attention when loop guard pauses a WhatsApp task', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-server-loop-pause-'));
  const sent = [];
  const adapter = {
    kind: 'baileys',
    liveIntegration: true,
    onMessage: null,
    onEvent: null,
    onState: null,
    state: () => ({ state: 'paired', adapter: 'baileys', liveIntegration: true }),
    async initialize() { return { state: 'paired' }; },
    async shutdown() {},
    selfIdentity: () => ({ botJid: '15559990001@s.whatsapp.net', botNumber: '15559990001', botLid: null, botName: 'EMMA' }),
    isSelfMessage: msg => Boolean(msg?.senderJid?.startsWith('15559990001')),
    getChatParticipants: () => [{ id: '15551234567@s.whatsapp.net', phoneNumber: '15551234567', name: 'Owner' }],
    async sendTyping() {},
    async sendText(chatId, text) {
      sent.push({ chatId, text });
      return { ok: true, messageId: `BOT-${sent.length}` };
    },
    async receive(message) {
      return adapter.onMessage?.(message);
    }
  };
  const agentProvider = {
    async complete(messages, tools) {
      const sys = String(messages?.[0]?.content || '');
      if (sys.includes('## Inbound WhatsApp message screening')) {
        return { shouldReply: true, decision: 'engage', isTask: true };
      }
      if (!tools.length) {
        return { type: 'final', text: 'I paused because the same command kept repeating. Let me know how you want to proceed.' };
      }
      return { type: 'tool_call', tool: 'run_command', arguments: { command: 'echo repeat-me' } };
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
    await app.close();
    await rm(home, { recursive: true, force: true });
  });
  app.store.setSetting('whatsapp.allowedNumbers', ['15551234567']);
  app.store.setSetting('whatsapp.chatAccess', { dmPolicy: 'owners_only', groupPolicy: 'all', groupTagging: { mode: 'anyone', numbers: [] }, nonOwnerTools: 'chat', blockedGroupJids: [], allowedGroupJids: [] });

  await adapter.receive({
    messageId: 'm-loop-1',
    chatId: '15551234567@s.whatsapp.net',
    senderJid: '15551234567@s.whatsapp.net',
    text: 'run the repeating check'
  });

  const inbound = app.store.getInboundMessage('15551234567@s.whatsapp.net', 'm-loop-1');
  assert.equal(inbound?.status, 'needs_attention');
  assert.ok(sent.some(m => /paused because the same command kept repeating/i.test(m.text)), `expected pause warning reply, got ${JSON.stringify(sent)}`);
});
