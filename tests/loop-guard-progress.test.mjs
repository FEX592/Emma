import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../apps/server/lib/store.mjs';
import { AgentRuntime } from '../apps/agent/engine.mjs';
import { createReplyBreaker } from '../apps/server/lib/reply-breaker.mjs';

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

test('cosmetic argument changes do not hide a repeat, and a report is written', async t => {
  const { error, seen, task } = await drive(t, n => run('echo same', { timeoutMs: 1000 + n }));
  assert.equal(error?.code, 'AGENT_LOOP_STUCK');
  assert.ok(seen.steps <= 10, `took ${seen.steps} steps`);
  assert.equal(seen.wrapUps, 1);
  assert.match(task.result, /stuck on the last part/);
});

test('edit then failing test can continue, but not forever', async t => {
  const cycle = n => n % 2
    ? { type: 'tool_call', tool: 'write_file', arguments: { path: 'a.txt', content: `fix ${n}` } }
    : run('exit 1');
  const short = await drive(t, n => n > 12 ? done : cycle(n));
  assert.notEqual(short.error?.code, 'AGENT_LOOP_STUCK');
  const endless = await drive(t, cycle);
  assert.equal(endless.error?.code, 'AGENT_LOOP_STUCK');
  assert.ok(endless.seen.steps < 30, `took ${endless.seen.steps} steps`);
});

test('a long TODO item survives distinct work but has a ceiling', async t => {
  const plan = { type: 'tool_call', tool: 'manage_tasks', arguments: { action: 'todo_set', items: [{ title: 'Audit all modules', status: 'in_progress' }] } };
  const short = await drive(t, n => n === 1 ? plan : n > 20 ? done : run(`echo module ${n}`));
  assert.notEqual(short.error?.code, 'AGENT_LOOP_STUCK');
  const endless = await drive(t, n => n === 1 ? plan : run(`echo module ${n}`));
  assert.equal(endless.error?.code, 'AGENT_LOOP_STUCK');
  assert.ok(endless.seen.steps <= 31);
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
