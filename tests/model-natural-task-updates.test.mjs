import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../apps/server/lib/store.mjs';
import { AgentRuntime, validateProposal } from '../apps/agent/engine.mjs';
import { PROPOSAL_TYPE_SET, detectLeakedInternalOutput } from '../apps/agent/outbound-guard.mjs';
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
  const home = await mkdtemp(join(tmpdir(), 'emma-natural-updates-'));
  const workspace = join(home, 'workspace');
  await mkdir(workspace, { recursive: true });
  const store = await new Store(join(home, 'data', 'emma.sqlite')).open();
  t.after(async () => {
    try { store.close(); } catch {}
    await rm(home, { recursive: true, force: true });
  });
  return { home, workspace, store };
}

test('validateProposal and outbound-guard support pause and optional userUpdate on tool_call/tool_calls/plan_review', () => {
  assert.equal(PROPOSAL_TYPE_SET.has('pause'), true);
  assert.equal(PROPOSAL_TYPE_SET.has('pause_and_inform'), true);
  assert.equal(detectLeakedInternalOutput('{"type":"pause","text":"hi"}').leaked, true);

  const pauseProp = validateProposal({ type: 'pause', text: 'Pausing until the staging token is ready.' }, 't1', 's1');
  assert.equal(pauseProp.type, 'pause');
  assert.equal(pauseProp.text, 'Pausing until the staging token is ready.');

  const pauseAlias = validateProposal({ type: 'pause_and_inform', reason: 'Need your OK before deleting old backups.' }, 't1', 's1');
  assert.equal(pauseAlias.type, 'pause');
  assert.equal(pauseAlias.text, 'Need your OK before deleting old backups.');

  const progressPause = validateProposal({ type: 'progress', text: 'Stopping here for now.', pause: true }, 't1', 's1');
  assert.equal(progressPause.type, 'progress');
  assert.equal(progressPause.pause, true);

  const singleWithUpdate = validateProposal({
    type: 'tool_call',
    tool: 'read_file',
    arguments: { path: 'a.txt' },
    userUpdate: 'Found the config mismatch, checking the backup copy next.'
  }, 't1', 's1');
  assert.equal(singleWithUpdate.type, 'tool_call');
  assert.equal(singleWithUpdate.userUpdate, 'Found the config mismatch, checking the backup copy next.');

  const batchWithUpdate = validateProposal({
    type: 'tool_calls',
    statusUpdate: 'Inspecting both logs in parallel before patching.',
    calls: [
      { tool: 'read_file', arguments: { path: 'a.txt' } },
      { tool: 'read_file', arguments: { path: 'b.txt' } }
    ]
  }, 't1', 's1');
  assert.equal(batchWithUpdate.type, 'tool_calls');
  assert.equal(batchWithUpdate.userUpdate, 'Inspecting both logs in parallel before patching.');
});

test('default task execution emits zero automatic robotic progress updates even with onProgress wired', async t => {
  const { workspace, store } = await makeTempEnv(t);
  await writeFile(join(workspace, 'a.txt'), 'alpha');
  const updates = [];
  const notifCalls = [];
  let turn = 0;

  const runtime = new AgentRuntime({
    workspace,
    store,
    settings: BASE_SETTINGS,
    rethinkActions: false,
    provider: {
      async complete(messages) {
        const sys = String(messages?.[0]?.content || '');
        if (/task_progress|notification/i.test(sys)) {
          notifCalls.push(sys);
          return { shouldSend: true, text: 'Automatic robotic update' };
        }
        turn += 1;
        if (turn === 1) {
          return {
            type: 'plan_review',
            steps: [
              { id: 's1', title: 'Read file' },
              { id: 's2', title: 'Run check' }
            ]
          };
        }
        if (turn === 2) return { type: 'tool_call', tool: 'read_file', arguments: { path: 'a.txt' } };
        if (turn === 3) return { type: 'tool_call', tool: 'manage_tasks', arguments: { action: 'plan_step_complete', stepId: 's1', evidence: 'Read alpha' } };
        if (turn === 4) return { type: 'tool_call', tool: 'run_command', arguments: { command: 'echo ok' } };
        if (turn === 5) return { type: 'tool_call', tool: 'manage_tasks', arguments: { action: 'plan_step_complete', stepId: 's2', evidence: 'echo ok' } };
        return { type: 'final', text: 'Done reading alpha and running the check.' };
      }
    }
  });

  const task = await runtime.createTask({
    goal: 'Read alpha and run check',
    actorId: 'whatsapp:15550001111',
    actorRole: 'owner',
    conversationId: '15550001111@s.whatsapp.net',
    onProgress: async (text) => {
      updates.push(text);
      return { ok: true, messageId: `p-${updates.length}` };
    }
  });
  await runtime.running.get(task.id);
  const done = store.getTask(task.id);
  assert.equal(done.status, 'completed');
  assert.equal(updates.length, 0, 'expected zero automatic updates when model stays silent');
  assert.equal(notifCalls.length, 0, 'expected zero side-channel task_progress notification API calls');
});

test('model can inform and continue in the same turn via userUpdate while filler and rapid per-step spam are suppressed', async t => {
  const { workspace, store } = await makeTempEnv(t);
  await writeFile(join(workspace, 'one.txt'), 'first');
  await writeFile(join(workspace, 'two.txt'), 'second');
  const updates = [];
  let seenPrompts = [];
  let turn = 0;

  const runtime = new AgentRuntime({
    workspace,
    store,
    settings: BASE_SETTINGS,
    rethinkActions: false,
    provider: {
      async complete(messages) {
        seenPrompts.push(String(messages?.[1]?.content || ''));
        turn += 1;
        // Turn 1: generic filler must be suppressed
        if (turn === 1) {
          return {
            type: 'tool_call',
            tool: 'read_file',
            arguments: { path: 'one.txt' },
            userUpdate: 'Still working on it'
          };
        }
        // Turn 2: real natural update on parallel batch executes tools AND emits update on the same turn
        if (turn === 2) {
          return {
            type: 'tool_calls',
            userUpdate: 'Found the first file, checking the second and verifying the script now.',
            calls: [
              { tool: 'read_file', arguments: { path: 'two.txt' } },
              { tool: 'run_command', arguments: { command: 'echo check-done' } }
            ]
          };
        }
        // Turn 3: immediate follow-up update within cooldown must be suppressed (no per-step spam)
        if (turn === 3) {
          return {
            type: 'tool_call',
            tool: 'run_command',
            arguments: { command: 'echo step-3' },
            userUpdate: 'Now running one more tiny check right after that.'
          };
        }
        return { type: 'final', text: 'All checks passed.' };
      }
    }
  });

  const task = await runtime.createTask({
    goal: 'Check files naturally',
    actorId: 'whatsapp:15550001111',
    actorRole: 'owner',
    conversationId: '15550001111@s.whatsapp.net',
    onProgress: async (text) => {
      updates.push(text);
      return { ok: true, messageId: `p-${updates.length}` };
    }
  });
  await runtime.running.get(task.id);
  const done = store.getTask(task.id);
  assert.equal(done.status, 'completed');
  assert.equal(turn, 4, 'userUpdate must not consume extra API turns');
  assert.deepEqual(updates, ['Found the first file, checking the second and verifying the script now.']);
  assert.ok(seenPrompts[0].includes('continue silently') && seenPrompts[0].includes('{"type":"pause","text":"..."}'));
});

test('model can pause here and inform the user via type=pause with checkpoint and trace', async t => {
  const { workspace, store } = await makeTempEnv(t);
  await writeFile(join(workspace, 'status.txt'), 'needs-restart-token');
  const updates = [];
  let turn = 0;

  const runtime = new AgentRuntime({
    workspace,
    store,
    settings: BASE_SETTINGS,
    rethinkActions: false,
    provider: {
      async complete() {
        turn += 1;
        if (turn === 1) {
          return { type: 'tool_call', tool: 'read_file', arguments: { path: 'status.txt' } };
        }
        return {
          type: 'pause',
          text: 'Paused here after checking status.txt — it needs a restart token before I can go further. Send it over when you are ready.'
        };
      }
    }
  });

  const task = await runtime.createTask({
    goal: 'Check status and proceed if ready',
    actorId: 'whatsapp:15550001111',
    actorRole: 'owner',
    conversationId: '15550001111@s.whatsapp.net',
    onProgress: async (text) => {
      updates.push(text);
      return { ok: true, messageId: `p-${updates.length}` };
    }
  });
  await runtime.running.get(task.id);
  const paused = store.getTask(task.id);
  assert.equal(paused.status, 'paused');
  assert.equal(paused.checkpoint?.pausedAtPhase, 'model_decision');
  assert.match(paused.result, /needs a restart token/i);
  assert.equal(updates.length, 1);
  assert.match(updates[0], /needs a restart token/i);

  const pauseTrace = store.listTaskTraces(task.id).find(tr => tr.event === 'task.paused');
  assert.ok(pauseTrace, 'expected task.paused trace');
  assert.equal(pauseTrace.details?.phase, 'model_decision');
});

test('server delivers model pause message exactly once without double-sending', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-server-model-pause-'));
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

  let turn = 0;
  const agentProvider = {
    async complete(messages) {
      const sys = String(messages?.[0]?.content || '');
      if (sys.includes('## Inbound WhatsApp message screening')) {
        return { shouldReply: true, decision: 'engage', isTask: true };
      }
      turn += 1;
      if (turn === 1) {
        return { type: 'tool_call', tool: 'run_command', arguments: { command: 'echo checked' } };
      }
      return {
        type: 'pause',
        text: 'I ran the check and paused here before making changes. Confirm if you want me to deploy.'
      };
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
    messageId: 'm-pause-once-1',
    chatId: '15551234567@s.whatsapp.net',
    senderJid: '15551234567@s.whatsapp.net',
    text: 'check and deploy if ready'
  });

  const inbound = app.store.getInboundMessage('15551234567@s.whatsapp.net', 'm-pause-once-1');
  assert.equal(inbound?.status, 'needs_attention');
  const matching = sent.filter(m => /paused here before making changes/i.test(m.text));
  assert.equal(matching.length, 1, `expected exactly one pause message, got ${JSON.stringify(sent)}`);
});
