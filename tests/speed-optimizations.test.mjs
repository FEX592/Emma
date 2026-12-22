import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../apps/server/lib/store.mjs';
import { validateSettings } from '../apps/server/lib/settings.mjs';
import { createHardwareCoordinator } from '../apps/server/lib/hardware-parallel.mjs';
import { OpenAIProvider, executeTool, runtimeTriageSystemPrompt } from '../apps/agent/engine.mjs';
import { inspectQuickActions, saveQuickAction, deleteQuickAction } from '../apps/agent/quick-actions.mjs';
import { ScheduledTaskService } from '../apps/server/lib/scheduler.mjs';
import { createApp } from '../apps/server/server.mjs';

class LiveAdapterFixture {
  kind = 'baileys';
  liveIntegration = true;
  status = 'paired';
  onMessage = null;
  onEvent = null;
  onState = null;
  async initialize() { return { state: 'paired' }; }
  state() { return { state: 'paired', adapter: 'baileys', liveIntegration: true }; }
  selfIdentity() { return { botJid: '15559990002@s.whatsapp.net', botNumber: '15559990002', botLid: null, botName: 'EMMA' }; }
  async sendTyping() {}
  async sendText() { return { ok: true, messageId: 'txt-1' }; }
  async executeOperation(payload) { return { ok: true, operation: payload?.operation }; }
  isSelfMessage() { return false; }
  getChatParticipants() { return []; }
}

test('WarmPythonPool executes run_python across warm workers with exact output, isolated env, and timeout recovery', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-warm-py-'));
  const workspace = join(home, 'workspace');
  await mkdir(workspace, { recursive: true });
  const store = await new Store(join(home, 'data', 'emma.sqlite')).open();
  const hardware = createHardwareCoordinator({ enableLoopMonitor: false });
  t.after(async () => {
    hardware.close();
    store.close();
    await rm(home, { recursive: true, force: true });
  });

  const first = await executeTool('run_python', {
    code: 'import os; print(os.environ.get("TEST_ISOLATION", "none"))'
  }, {
    workspace,
    store,
    taskId: 'py-warm-1',
    env: { ...process.env, TEST_ISOLATION: 'secret-one' },
    hardware
  });
  assert.equal(first.exitCode, 0);
  assert.equal(first.timedOut, false);
  assert.equal(first.stdout, 'secret-one\n');
  assert.equal(first.warmPoolHit, false);

  const second = await executeTool('run_python', {
    code: 'import os; print(os.environ.get("TEST_ISOLATION", "none"))'
  }, {
    workspace,
    store,
    taskId: 'py-warm-2',
    hardware
  });
  assert.equal(second.exitCode, 0);
  assert.equal(second.stdout, 'none\n', 'per-call env changes must not leak across pooled Python runs');
  assert.equal(second.warmPoolHit, true, 'subsequent Python call should hit warm worker pool');

  const timed = await executeTool('run_python', {
    code: 'import time; time.sleep(2)',
    timeoutMs: 80
  }, {
    workspace,
    store,
    taskId: 'py-timeout',
    hardware
  });
  assert.equal(timed.timedOut, true);
  assert.equal(timed.exitCode, null);

  const recovered = await executeTool('run_python', {
    code: 'print(21 * 2)'
  }, {
    workspace,
    store,
    taskId: 'py-recover',
    hardware
  });
  assert.equal(recovered.exitCode, 0);
  assert.equal(recovered.stdout, '42\n');
});

test('JsWorkerPool runs hashBatch and jsonParseMany off the main thread', async t => {
  const hardware = createHardwareCoordinator({ enableLoopMonitor: false });
  t.after(() => hardware.close());

  const hashes = await hardware.runCpuTask('hashBatch', { items: ['alpha', 'beta'], algorithm: 'sha256' });
  assert.equal(hashes.length, 2);
  assert.match(hashes[0], /^[a-f0-9]{64}$/);
  assert.notEqual(hashes[0], hashes[1]);

  const parsed = await hardware.runCpuTask('jsonParseMany', { texts: ['{"ok":true}', '[1,2,3]'] });
  assert.deepEqual(parsed, [{ ok: true }, [1, 2, 3]]);

  const poolStats = hardware.workerPoolStats();
  assert.ok(poolStats.js.totalExecuted >= 2);
});

test('Store prepared statement cache, transaction rollback, and getNextScheduledRunAt work accurately', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-store-cache-'));
  const store = await new Store(join(home, 'data', 'emma.sqlite')).open();
  t.after(async () => {
    store.close();
    await rm(home, { recursive: true, force: true });
  });

  store.setSetting('speed.test', { ok: true });
  assert.deepEqual(store.getSetting('speed.test'), { ok: true });
  assert.ok(store.systemStats().tuning.preparedStatements > 0);

  assert.throws(() => {
    store.transaction(() => {
      store.setSetting('speed.rollback', { bad: 1 });
      throw new Error('force rollback');
    });
  }, /force rollback/);
  assert.equal(store.getSetting('speed.rollback'), undefined);

  assert.equal(store.getNextScheduledRunAt(), null);
  const t2 = new Date(Date.now() + 60_000).toISOString();
  const t1 = new Date(Date.now() + 15_000).toISOString();
  store.createScheduledTask({
    ownerActorId: 'local-owner',
    conversationId: 'local-dashboard',
    goal: 'Later job',
    nextRunAt: t2,
    actionType: 'send_text',
    actionPayload: { text: 'later' }
  });
  store.createScheduledTask({
    ownerActorId: 'local-owner',
    conversationId: 'local-dashboard',
    goal: 'Earlier job',
    nextRunAt: t1,
    actionType: 'send_text',
    actionPayload: { text: 'earlier' }
  });
  assert.equal(store.getNextScheduledRunAt(), t1);
});

test('inspectQuickActions caches directory scans by file stat signature and invalidates immediately on save/delete', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-qa-cache-'));
  const workspace = join(home, 'workspace');
  await mkdir(workspace, { recursive: true });
  t.after(() => rm(home, { recursive: true, force: true }));

  const first = inspectQuickActions(workspace);
  const second = inspectQuickActions(workspace);
  assert.strictEqual(first, second, 'repeated calls with unchanged files should return cached inspection result');

  await saveQuickAction({
    slug: 'cache-probe-fast',
    title: 'Cache probe fast',
    description: 'Verifies instant quick-action cache invalidation on write.',
    steps: [{ alias: 'ls', tool: 'list_files', arguments: { path: '.' } }]
  }, { workspace });

  const afterSave = inspectQuickActions(workspace);
  assert.notStrictEqual(afterSave, second);
  assert.ok(afterSave.actions.some(a => a.slug === 'cache-probe-fast'));

  await deleteQuickAction('cache-probe-fast', { workspace });
  const afterDelete = inspectQuickActions(workspace);
  assert.ok(!afterDelete.actions.some(a => a.slug === 'cache-probe-fast'));
});

test('ScheduledTaskService fires near-term schedules promptly using precision nextRunAt timers despite long pollMs', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-precision-sched-'));
  const workspace = join(home, 'workspace');
  await mkdir(workspace, { recursive: true });
  const store = await new Store(join(home, 'data', 'emma.sqlite')).open();
  const delivered = [];
  const scheduler = new ScheduledTaskService({
    store,
    agent: null,
    workspace,
    pollMs: 60_000,
    sendReply: async (_chatId, text) => {
      delivered.push(text);
      return { ok: true, messageId: `p-${delivered.length}` };
    }
  });
  t.after(async () => {
    await scheduler.close();
    store.close();
    await rm(home, { recursive: true, force: true });
  });

  await scheduler.start();
  scheduler.create({
    ownerActorId: 'local-owner',
    conversationId: '15551234567@s.whatsapp.net',
    goal: 'Precision timer test',
    runAt: new Date(Date.now() + 80).toISOString(),
    actionType: 'send_text',
    actionPayload: { text: 'Right on time' }
  });

  const deadline = Date.now() + 2000;
  while (delivered.length === 0 && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 25));
  }
  assert.deepEqual(delivered, ['Right on time']);
});

test('runtimeTriageSystemPrompt stays compact and OpenAIProvider streams ReadableStream SSE deltas incrementally', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-triage-compact-'));
  t.after(() => rm(home, { recursive: true, force: true }));

  const compact = runtimeTriageSystemPrompt(home);
  assert.match(compact, /EMMA is accountable for everything/);
  assert.match(compact, /### skills\/index\.md/);
  assert.match(compact, /### quick-actions\/index\.md/);
  assert.ok(!compact.includes('### sockets/bailey/README.md'), 'triage prompt must omit multi-file socket reference docs');
  assert.ok(!compact.includes('### quick-actions/pull-media.md'), 'triage prompt must omit individual quick-action docs');

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"Hel"}}]}\n\n'));
      controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"lo "}}]}\n\n'));
      controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"world!"}}]}\n\n'));
      controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      controller.close();
    }
  });

  let sawStreamFlag = false;
  const tokens = [];
  const provider = new OpenAIProvider({
    settings: validateSettings({ provider: 'custom', model: 'stream-model', endpoint: 'https://stream.example/v1' }),
    env: { CUSTOM_API_KEY: 'test-key' },
    fetchImpl: async (_url, opts) => {
      const parsed = JSON.parse(opts.body);
      sawStreamFlag = Boolean(parsed.stream);
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' }
      });
    }
  });

  const proposal = await provider.completeStream(
    [{ role: 'user', content: 'Say hi' }],
    [],
    { onToken: token => tokens.push(token) }
  );
  assert.equal(sawStreamFlag, true);
  assert.deepEqual(tokens, ['Hel', 'lo ', 'world!']);
  assert.equal(proposal.type, 'final');
  assert.equal(proposal.text, 'Hello world!');
});

test('/api/events SSE endpoint enforces cookie auth, emits ready and live updates, and /api/status exposes workerPools', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-sse-server-'));
  const adapter = new LiveAdapterFixture();
  const dashboardToken = 'sse-test-token-123456';
  const app = await createApp({ home, adapter, port: 0, host: '127.0.0.1', dashboardToken });
  const listener = await new Promise(resolveListen => {
    const s = app.server.listen(0, '127.0.0.1', () => resolveListen(s.address()));
  });
  const baseUrl = `http://127.0.0.1:${listener.port}`;
  t.after(async () => {
    await app.close();
    await rm(home, { recursive: true, force: true });
  });

  const unauthRes = await fetch(`${baseUrl}/api/events`);
  assert.equal(unauthRes.status, 401);

  const homeRes = await fetch(`${baseUrl}/`);
  assert.equal(homeRes.headers.get('set-cookie'), null);

  const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { origin: baseUrl, 'content-type': 'application/json' },
    body: JSON.stringify({ token: dashboardToken })
  });
  const setCookie = loginRes.headers.get('set-cookie') || '';
  const cookiePair = setCookie.split(';')[0];
  assert.ok(cookiePair.startsWith('emma.local='));

  const statusRes = await fetch(`${baseUrl}/api/status`, { headers: { cookie: cookiePair } });
  const statusJson = await statusRes.json();
  assert.ok(statusJson.hardware?.workerPools?.python);
  assert.ok(statusJson.hardware?.workerPools?.js);

  const ac = new AbortController();
  const sseRes = await fetch(`${baseUrl}/api/events`, {
    headers: { cookie: cookiePair },
    signal: ac.signal
  });
  assert.equal(sseRes.status, 200);
  assert.match(sseRes.headers.get('content-type') || '', /text\/event-stream/);

  const reader = sseRes.body.getReader();
  const decoder = new TextDecoder();
  let collected = '';
  const readUntil = async (pattern, maxWaitMs = 1500) => {
    const deadline = Date.now() + maxWaitMs;
    while (!pattern.test(collected) && Date.now() < deadline) {
      const { value, done } = await Promise.race([
        reader.read(),
        new Promise(r => setTimeout(() => r({ value: null, done: false }), 100))
      ]);
      if (value) collected += decoder.decode(value, { stream: true });
      if (done) break;
    }
  };

  await readUntil(/event:\s*ready/);
  assert.match(collected, /event:\s*ready/);

  app.store.setSetting('whatsapp.allowedNumbers', ['15551234567']);
  await readUntil(/event:\s*(?:status|sessions)/);
  assert.match(collected, /event:\s*(?:status|sessions)/);

  ac.abort();
  try { await reader.cancel(); } catch {}
});
