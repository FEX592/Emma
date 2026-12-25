import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../apps/server/lib/store.mjs';
import { AgentRuntime } from '../apps/agent/engine.mjs';
import { createReplyBreaker } from '../apps/server/lib/reply-breaker.mjs';
import { createApp } from '../apps/server/server.mjs';
import { ChatSelector } from '../apps/agent/chat-selector.mjs';

const settings = { provider: 'custom', model: 'm', endpoint: 'https://example.invalid/v1', requestTimeoutMs: 5000, maxRetries: 0 };

async function drive(t, next, extra = {}) {
  const home = await mkdtemp(join(tmpdir(), 'emma-guard-'));
  const workspace = join(home, 'w');
  await mkdir(workspace);
  const store = await new Store(join(home, 'data', 'e.sqlite')).open();
  t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  const seen = { steps: 0, wrapUps: 0 };
  const provider = {
    async complete(messages, tools) {
      if (!tools.length) { seen.wrapUps += 1; return { type: 'final', text: 'I checked what I could, but I am stuck on the last part.' }; }
      seen.steps += 1;
      return next(seen.steps);
    }
  };
  const runtime = new AgentRuntime({ workspace, store, settings: { ...settings, ...extra }, provider, rethinkActions: false });
  const task = store.createTask({ goal: 'probe', title: 'probe', actorId: 'whatsapp:15550000001', actorRole: 'owner', conversationId: '15550000001@s.whatsapp.net' });
  let error = null;
  try { await runtime.run(task.id); } catch (caught) { error = caught; }
  return { error, seen, task: store.getTask(task.id) };
}
const run = (command, more = {}) => ({ type: 'tool_call', tool: 'run_command', arguments: { command, ...more } });
const done = { type: 'final', text: 'All finished.' };

test('polling with changing output is not treated as stuck', async t => {
  const { error } = await drive(t, n => n > 14 ? done : run('date +%s%N'));
  assert.equal(error, null);
});

test('cosmetic argument changes do not hide a repeat, and a pause warning report is written', async t => {
  const { error, seen, task } = await drive(t, n => run('echo same', { timeoutMs: 1000 + n }));
  assert.equal(error, null);
  assert.equal(task.status, 'paused');
  assert.equal(task.checkpoint?.pausedAtPhase, 'loop_guard');
  assert.equal(task.checkpoint?.loopWarning?.code, 'AGENT_LOOP_STUCK');
  assert.ok(seen.steps <= 11, `took ${seen.steps} steps`);
  assert.equal(seen.wrapUps, 1);
  assert.match(task.result, /stuck on the last part/);
});

test('edit then failing test can continue, but pauses with warning instead of looping forever', async t => {
  const cycle = n => n % 2
    ? { type: 'tool_call', tool: 'write_file', arguments: { path: 'a.txt', content: `fix ${n}` } }
    : run('exit 1');
  const short = await drive(t, n => n > 12 ? done : cycle(n));
  assert.equal(short.error, null);
  assert.equal(short.task.status, 'completed');
  const endless = await drive(t, cycle);
  assert.equal(endless.error, null);
  assert.equal(endless.task.status, 'paused');
  assert.equal(endless.task.checkpoint?.loopWarning?.code, 'AGENT_LOOP_STUCK');
  assert.ok(endless.seen.steps < 45, `took ${endless.seen.steps} steps`);
});

test('a long TODO item survives distinct work but pauses with warning at its ceiling', async t => {
  const plan = { type: 'tool_call', tool: 'manage_tasks', arguments: { action: 'todo_set', items: [{ title: 'Audit all modules', status: 'in_progress' }] } };
  const short = await drive(t, n => n === 1 ? plan : n > 20 ? done : run(`echo module ${n}`));
  assert.equal(short.error, null);
  assert.equal(short.task.status, 'completed');
  const endless = await drive(t, n => n === 1 ? plan : run(`echo module ${n}`));
  assert.equal(endless.error, null);
  assert.equal(endless.task.status, 'paused');
  assert.equal(endless.task.checkpoint?.loopWarning?.code, 'AGENT_LOOP_STUCK');
  assert.ok(endless.seen.steps <= 55, `took ${endless.seen.steps} steps`);
});

test('task stops at its token budget', async t => {
  const { error } = await drive(t, n => run(`echo ${n}`), { maxTaskTokens: 1 });
  assert.equal(error?.code, 'AGENT_BUDGET_EXCEEDED');
});

test('reply breaker pauses a rapid sender and recovers later', () => {
  let clock = 0;
  const breaker = createReplyBreaker({ maxReplies: 3, windowMs: 1000, now: () => clock });
  assert.deepEqual([1, 2, 3, 4].map(() => breaker.allow('chat', 'bot')), [true, true, true, false]);
  assert.equal(breaker.allow('chat', 'someone-else'), true);
  clock = 1500;
  assert.equal(breaker.allow('chat', 'bot'), true);
});

test('identical-byte writes do not reset the failing-command breaker', async t => {
  const sameWriteThenFail = n => n % 2
    ? { type: 'tool_call', tool: 'write_file', arguments: { path: 'same.txt', content: 'unchanged content' } }
    : run('exit 1');
  const { error, seen, task } = await drive(t, sameWriteThenFail);
  assert.equal(error, null);
  assert.equal(task.status, 'paused');
  assert.equal(task.checkpoint?.loopWarning?.code, 'AGENT_LOOP_STUCK');
  assert.ok(seen.steps <= 20, `expected early pause <= 20 steps for unchanged writes, got ${seen.steps}`);
});

test('server inbound pipeline pauses rapid replies via wired replyBreakerOptions and recovers later', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-server-breaker-'));
  let clock = 0;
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
    getChatParticipants: () => [
      { id: '15551234567@s.whatsapp.net', phoneNumber: '15551234567', name: 'Owner' },
      { id: '15552223333@s.whatsapp.net', phoneNumber: '15552223333', name: 'Peer' }
    ],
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
    async complete(messages) {
      const sys = String(messages?.[0]?.content || '');
      if (sys.includes('## Inbound WhatsApp message screening')) {
        return { shouldReply: true, decision: 'engage', isTask: false, reply: 'Got it.' };
      }
      return { type: 'final', text: 'Got it.' };
    }
  };
  const app = await createApp({
    home,
    host: '127.0.0.1',
    port: 0,
    adapter,
    agentProvider,
    chatSelector: new ChatSelector(),
    replyBreakerOptions: { maxReplies: 2, windowMs: 1000, now: () => clock }
  });
  t.after(async () => {
    await app.close();
    await rm(home, { recursive: true, force: true });
  });
  app.store.setSetting('whatsapp.allowedNumbers', ['15551234567']);
  app.store.setSetting('whatsapp.chatAccess', { dmPolicy: 'owners_only', groupPolicy: 'all', groupTagging: { mode: 'anyone', numbers: [] }, nonOwnerTools: 'chat', blockedGroupJids: [], allowedGroupJids: [] });

  const groupJid = '120363000000000777@g.us';
  await adapter.receive({ messageId: 'm1', chatId: groupJid, senderJid: '15552223333@s.whatsapp.net', text: 'EMMA ping 1' });
  await adapter.receive({ messageId: 'm2', chatId: groupJid, senderJid: '15552223333@s.whatsapp.net', text: 'EMMA ping 2' });
  await adapter.receive({ messageId: 'm3', chatId: groupJid, senderJid: '15552223333@s.whatsapp.net', text: 'EMMA ping 3' });
  assert.equal(sent.length, 2, 'third rapid message from same sender should be paused');
  assert.ok(app.store.listDiagnostics(10).some(d => d.code === 'WHATSAPP_REPLY_BREAKER_TRIPPED'));

  // Different sender in the same chat still gets a reply
  await adapter.receive({ messageId: 'm4', chatId: groupJid, senderJid: '15551234567@s.whatsapp.net', text: 'EMMA owner check' });
  assert.equal(sent.length, 3);

  // After window expires, the original sender recovers
  clock = 1500;
  await adapter.receive({ messageId: 'm5', chatId: groupJid, senderJid: '15552223333@s.whatsapp.net', text: 'EMMA ping after cooldown' });
  assert.equal(sent.length, 4);
});
