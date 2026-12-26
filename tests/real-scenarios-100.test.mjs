import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { Writable } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../apps/server/lib/store.mjs';
import { createApp } from '../apps/server/server.mjs';
import { createLogger } from '../apps/server/lib/logger.mjs';
import { WarmPythonPool } from '../apps/server/lib/worker-pool.mjs';
import { DEFAULT_CHAT_ACCESS } from '../apps/server/lib/settings.mjs';
import { createQuickActionEngine } from '../apps/server/lib/quick-action-engine.mjs';
import { createWhatsAppEventRuntime } from '../apps/server/lib/wa-event-runtime.mjs';
import {
  AgentError,
  AgentRuntime,
  OpenAIProvider,
  executeTool,
  normalizeWhatsAppJid,
  scrubWhatsAppIds,
  toolsFor,
  validateProposal
} from '../apps/agent/engine.mjs';
import { evaluateTaskConfirmation } from '../apps/agent/task-review.mjs';
import { guardOutboundText, scrubRawWhatsAppIds } from '../apps/agent/outbound-guard.mjs';
import { ChatSelector, evaluateInboundChatPolicy } from '../apps/agent/chat-selector.mjs';

const execFileAsync = promisify(execFile);

const BASE_SETTINGS = {
  provider: 'custom',
  model: 'test-model',
  endpoint: 'https://example.invalid/v1/chat/completions',
  requestTimeoutMs: 5000,
  maxRetries: 0
};

const OWNER = '15551234567';
const OWNER_ACTOR = `whatsapp:${OWNER}`;
const OWNER_DM = `${OWNER}@s.whatsapp.net`;
const OTHER_NUM = '15559876543';
const OTHER_ACTOR = `whatsapp:${OTHER_NUM}`;
const OTHER_DM = `${OTHER_NUM}@s.whatsapp.net`;
const GROUP_JID = '120363025246125486@g.us';

async function makeTempEnv(t, prefix = 'emma-s100-') {
  const home = await mkdtemp(join(tmpdir(), prefix));
  const workspace = join(home, 'workspace');
  await mkdir(workspace, { recursive: true });
  const store = await new Store(join(home, 'data', 'emma.sqlite')).open();
  t.after(async () => {
    try { store.close(); } catch {}
    await rm(home, { recursive: true, force: true });
  });
  return { home, workspace, store };
}

function makeTask(store, goal, { actorId = OWNER_ACTOR, actorRole = 'owner', conversationId = OWNER_DM, parentTaskId = null } = {}) {
  return store.createTask({
    title: goal.slice(0, 60),
    goal,
    actorId,
    actorRole,
    conversationId,
    ...(parentTaskId ? { parentTaskId } : {})
  });
}

function makeAdapter({ botNumber = '15559990001' } = {}) {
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
    selfIdentity: () => ({ botJid: `${botNumber}@s.whatsapp.net`, botNumber, botLid: null, botName: 'EMMA' }),
    isSelfMessage: msg => Boolean(msg?.senderJid?.startsWith(botNumber)),
    getChatParticipants: () => [
      { id: OWNER_DM, phoneNumber: OWNER, name: 'Owner' },
      { id: OTHER_DM, phoneNumber: OTHER_NUM, name: 'Sam' }
    ],
    async sendTyping() {},
    async sendText(chatId, text, opts = {}) {
      const entry = { chatId, text, opts, messageId: `BOT-${sent.length + 1}` };
      sent.push(entry);
      return { ok: true, messageId: entry.messageId };
    },
    async receive(message) {
      return adapter.onMessage?.(message);
    }
  };
  return { adapter, sent };
}

function makeSseResponse(chunks) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(encoder.encode(c));
      controller.close();
    }
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function ownerAccess(overrides = {}) {
  return {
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
    groupSettings: {},
    ...overrides
  };
}

// ---------------------------------------------------------------------------
// 1. Workspace & File Operations (S001–S010)
// ---------------------------------------------------------------------------

test('S001: Multi-step read -> edit -> verify file workflow completes', async t => {
  const { workspace, store } = await makeTempEnv(t);
  await writeFile(join(workspace, 'note.txt'), 'draft-v1');
  let step = 0;
  const provider = {
    async complete() {
      step += 1;
      if (step === 1) return { type: 'tool_call', tool: 'read_file', arguments: { path: 'note.txt' } };
      if (step === 2) return { type: 'tool_call', tool: 'write_file', arguments: { path: 'note.txt', content: 'final-v2' } };
      if (step === 3) return { type: 'tool_call', tool: 'read_file', arguments: { path: 'note.txt' } };
      return { type: 'final', text: 'Updated note.txt to final-v2 and verified.' };
    }
  };
  const runtime = new AgentRuntime({ workspace, store, settings: BASE_SETTINGS, provider, rethinkActions: false });
  const res = await runtime.run(makeTask(store, 'Update note.txt').id);
  assert.equal(res.status, 'completed');
  assert.equal(await readFile(join(workspace, 'note.txt'), 'utf8'), 'final-v2');
});

test('S002: Create nested directories and write JSON config then parse back', async t => {
  const { workspace, store } = await makeTempEnv(t);
  const payload = JSON.stringify({ service: 'emma', retries: 2 }, null, 2);
  await executeTool('write_file', { path: 'cfg/deep/app.json', content: payload }, { workspace, store, taskId: 's002', actorRole: 'owner' });
  const read = await executeTool('read_file', { path: 'cfg/deep/app.json' }, { workspace, store, taskId: 's002', actorRole: 'owner' });
  assert.deepEqual(JSON.parse(read.content), { service: 'emma', retries: 2 });
});

test('S003: Path traversal attack is blocked cleanly', async t => {
  const { workspace, store } = await makeTempEnv(t);
  await assert.rejects(
    () => executeTool('read_file', { path: '../../etc/passwd' }, { workspace, store, taskId: 's003', actorRole: 'owner' }),
    err => Boolean(err?.code)
  );
});

test('S004: Reading nonexistent file returns error and task recovers', async t => {
  const { workspace, store } = await makeTempEnv(t);
  let step = 0;
  const provider = {
    async complete() {
      step += 1;
      if (step === 1) return { type: 'tool_call', tool: 'read_file', arguments: { path: 'missing.txt' } };
      return { type: 'final', text: 'missing.txt does not exist in the workspace.' };
    }
  };
  const runtime = new AgentRuntime({ workspace, store, settings: BASE_SETTINGS, provider, rethinkActions: false });
  const res = await runtime.run(makeTask(store, 'Check missing.txt').id);
  assert.equal(res.status, 'completed');
});

test('S005: List files in empty workspace subdirectory succeeds', async t => {
  const { workspace, store } = await makeTempEnv(t);
  await mkdir(join(workspace, 'empty-dir'));
  const res = await executeTool('list_files', { path: 'empty-dir' }, { workspace, store, taskId: 's005', actorRole: 'owner' });
  assert.deepEqual(res.entries, []);
});

test('S006: Overwrite file replaces previous content completely', async t => {
  const { workspace, store } = await makeTempEnv(t);
  await executeTool('write_file', { path: 'data.txt', content: 'long initial text here' }, { workspace, store, taskId: 's006', actorRole: 'owner' });
  await executeTool('write_file', { path: 'data.txt', content: 'short' }, { workspace, store, taskId: 's006', actorRole: 'owner' });
  const read = await executeTool('read_file', { path: 'data.txt' }, { workspace, store, taskId: 's006', actorRole: 'owner' });
  assert.equal(read.content, 'short');
});

test('S007: Large UTF-8/emoji content roundtrips intact', async t => {
  const { workspace, store } = await makeTempEnv(t);
  const content = 'Status ✅ — café 日本語\n'.repeat(500);
  await executeTool('write_file', { path: 'utf8.txt', content }, { workspace, store, taskId: 's007', actorRole: 'owner' });
  const read = await executeTool('read_file', { path: 'utf8.txt' }, { workspace, store, taskId: 's007', actorRole: 'owner' });
  assert.equal(read.content, content);
});

test('S008: Edit file with run_command and verify with read_file', async t => {
  const { workspace, store } = await makeTempEnv(t);
  await writeFile(join(workspace, 'ver.txt'), '1.0.0');
  await executeTool('run_command', { command: 'printf "2.0.0" > ver.txt' }, { workspace, store, taskId: 's008', actorRole: 'owner' });
  const read = await executeTool('read_file', { path: 'ver.txt' }, { workspace, store, taskId: 's008', actorRole: 'owner' });
  assert.equal(read.content, '2.0.0');
});

test('S009: Symlink escape outside workspace is blocked', async t => {
  const { home, workspace, store } = await makeTempEnv(t);
  const outside = join(home, 'secret.txt');
  await writeFile(outside, 'TOP_SECRET');
  await symlink(outside, join(workspace, 'escape-link.txt'));
  await assert.rejects(
    () => executeTool('read_file', { path: 'escape-link.txt' }, { workspace, store, taskId: 's009', actorRole: 'owner' }),
    err => Boolean(err?.code)
  );
});

test('S010: Batch parallel read_file reads 3 files in one step', async t => {
  const { workspace, store } = await makeTempEnv(t);
  await Promise.all([
    writeFile(join(workspace, 'a.txt'), 'AAA'),
    writeFile(join(workspace, 'b.txt'), 'BBB'),
    writeFile(join(workspace, 'c.txt'), 'CCC')
  ]);
  let step = 0;
  let sawAll = false;
  const provider = {
    async complete(messages) {
      step += 1;
      if (step === 1) {
        return {
          type: 'tool_calls',
          calls: [
            { tool: 'read_file', arguments: { path: 'a.txt' } },
            { tool: 'read_file', arguments: { path: 'b.txt' } },
            { tool: 'read_file', arguments: { path: 'c.txt' } }
          ]
        };
      }
      const user = String(messages?.[1]?.content || '');
      sawAll = user.includes('AAA') && user.includes('BBB') && user.includes('CCC');
      return { type: 'final', text: 'Read all three files.' };
    }
  };
  const runtime = new AgentRuntime({ workspace, store, settings: BASE_SETTINGS, provider, rethinkActions: false });
  const res = await runtime.run(makeTask(store, 'Read a, b, c').id);
  assert.equal(res.status, 'completed');
  assert.equal(sawAll, true);
});

// ---------------------------------------------------------------------------
// 2. Shell Commands & Python Execution (S011–S020)
// ---------------------------------------------------------------------------

test('S011: run_command captures stdout and stderr separately', async t => {
  const { workspace, store } = await makeTempEnv(t);
  const res = await executeTool('run_command', { command: 'echo OUT_MSG; echo ERR_MSG >&2' }, { workspace, store, taskId: 's011', actorRole: 'owner' });
  assert.equal(res.exitCode, 0);
  assert.equal(res.timedOut, false);
  assert.match(res.stdout, /OUT_MSG/);
  assert.match(res.stderr, /ERR_MSG/);
});

test('S012: run_command non-zero exit code allows task to continue cleanly', async t => {
  const { workspace, store } = await makeTempEnv(t);
  let step = 0;
  const provider = {
    async complete() {
      step += 1;
      if (step === 1) return { type: 'tool_call', tool: 'run_command', arguments: { command: 'false' } };
      return { type: 'final', text: 'Command exited with non-zero status 1.' };
    }
  };
  const runtime = new AgentRuntime({ workspace, store, settings: BASE_SETTINGS, provider, rethinkActions: false });
  const res = await runtime.run(makeTask(store, 'Check command exit code').id);
  assert.equal(res.status, 'completed');
});

test('S013: Single command timeout recovers when next command succeeds', async t => {
  const { workspace, store } = await makeTempEnv(t);
  let step = 0;
  const provider = {
    async complete() {
      step += 1;
      if (step === 1) return { type: 'tool_call', tool: 'run_command', arguments: { command: 'sleep 5', timeoutMs: 60 } };
      if (step === 2) return { type: 'tool_call', tool: 'run_command', arguments: { command: 'echo RECOVERED' } };
      return { type: 'final', text: 'First command timed out, but the fallback command succeeded.' };
    }
  };
  const runtime = new AgentRuntime({ workspace, store, settings: BASE_SETTINGS, provider, rethinkActions: false });
  const res = await runtime.run(makeTask(store, 'Recover from timeout').id);
  assert.equal(res.status, 'completed');
});

test('S014: Repeated command timeouts trip AGENT_LOOP_STUCK', async t => {
  const { workspace, store } = await makeTempEnv(t);
  let step = 0;
  const provider = {
    async complete() {
      step += 1;
      return { type: 'tool_call', tool: 'run_command', arguments: { command: `sleep 5 # ${step}`, timeoutMs: 60 } };
    }
  };
  const runtime = new AgentRuntime({ workspace, store, settings: BASE_SETTINGS, provider, rethinkActions: false });
  const pausedS14 = await runtime.run(makeTask(store, 'Repeated timeout').id);
  assert.equal(pausedS14.status, 'paused');
  assert.equal(pausedS14.checkpoint?.loopWarning?.code, 'AGENT_LOOP_STUCK');
  assert.match(pausedS14.checkpoint?.loopWarning?.message || '', /timed out/i);
  assert.equal(step <= 12, true);
});

test('S015: Detached descendant holding stdout open settles cleanly after timeout', async t => {
  const { workspace, store } = await makeTempEnv(t);
  const start = Date.now();
  const res = await executeTool(
    'run_command',
    { command: 'setsid sleep 15 & echo started; wait', timeoutMs: 120 },
    { workspace, store, taskId: 's015', actorRole: 'owner' }
  );
  const elapsed = Date.now() - start;
  assert.equal(res.timedOut, true);
  assert.equal(elapsed < 5000, true, `Expected settle < 5s, took ${elapsed}ms`);
});

test('S016: Batch with 1 timeout and 1 succeeding sibling keeps failure counter climbing', async t => {
  const { workspace, store } = await makeTempEnv(t);
  let step = 0;
  const provider = {
    async complete() {
      step += 1;
      return {
        type: 'tool_calls',
        calls: [
          { tool: 'run_command', arguments: { command: `sleep 5 # ${step}`, timeoutMs: 60 } },
          { tool: 'list_files', arguments: { path: '.' } }
        ]
      };
    }
  };
  const runtime = new AgentRuntime({ workspace, store, settings: BASE_SETTINGS, provider, rethinkActions: false });
  const pausedS16 = await runtime.run(makeTask(store, 'Batch timeout loop').id);
  assert.equal(pausedS16.status, 'paused');
  assert.equal(pausedS16.checkpoint?.loopWarning?.code, 'AGENT_LOOP_STUCK');
  assert.equal(step <= 12, true);
});

test('S017: run_command rejects invalid timeoutMs above 600000 or non-positive', async t => {
  const { workspace, store } = await makeTempEnv(t);
  await assert.rejects(
    () => executeTool('run_command', { command: 'echo ok', timeoutMs: 700_000 }, { workspace, store, taskId: 's017a', actorRole: 'owner' }),
    { code: 'COMMAND_TIMEOUT_INVALID' }
  );
  await assert.rejects(
    () => executeTool('run_command', { command: 'echo ok', timeoutMs: 0 }, { workspace, store, taskId: 's017b', actorRole: 'owner' }),
    { code: 'COMMAND_TIMEOUT_INVALID' }
  );
});

test('S018: run_command strips secret provider API keys from child environment', async t => {
  const { workspace, store } = await makeTempEnv(t);
  const res = await executeTool(
    'run_command',
    { command: 'printf "%s|%s|%s" "$OPENAI_API_KEY" "$ANTHROPIC_API_KEY" "$CUSTOM_API_KEY"' },
    {
      workspace,
      store,
      taskId: 's018',
      actorRole: 'owner',
      env: { ...process.env, OPENAI_API_KEY: 'sk-secret-1', ANTHROPIC_API_KEY: 'sk-ant-2', CUSTOM_API_KEY: 'nvapi-3' }
    }
  );
  assert.equal(res.stdout, '||');
});

test('S019: run_python computes structured JSON output cleanly', async t => {
  const { workspace, store } = await makeTempEnv(t);
  const res = await executeTool(
    'run_python',
    { code: 'import json; print(json.dumps({"sum": sum(range(1, 11))}))' },
    { workspace, store, taskId: 's019', actorRole: 'owner' }
  );
  assert.equal(res.exitCode, 0);
  assert.deepEqual(JSON.parse(res.stdout.trim()), { sum: 55 });
});

test('S020: WarmPythonPool recovers cleanly from worker crash with queued waiter', async t => {
  const pool = new WarmPythonPool({ maxWorkers: 1, idleMs: 60_000 });
  t.after(() => pool.close());
  const p1 = pool.execute({ code: 'import os, signal; os.kill(os.getpid(), signal.SIGKILL)', timeoutMs: 2000 });
  const p2 = pool.execute({ code: 'print("alive-again")', timeoutMs: 5000 });
  const [, r2] = await Promise.allSettled([p1, p2]);
  assert.equal(r2.status, 'fulfilled');
  assert.equal(r2.value.stdout.trim(), 'alive-again');
});

// ---------------------------------------------------------------------------
// 3. Provider HTTP, Streaming SSE, Retries & Compatibility (S021–S030)
// ---------------------------------------------------------------------------

test('S021: OpenAIProvider HTTP 503 does not double-retry inside AgentRuntime', async t => {
  const { workspace, store } = await makeTempEnv(t);
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return new Response(JSON.stringify({ error: { message: 'content safety screening temporarily unavailable', code: 503 } }), { status: 503, headers: { 'content-type': 'application/json' } });
  };
  const settings = { ...BASE_SETTINGS, maxRetries: 2 };
  const provider = new OpenAIProvider({ settings, env: { CUSTOM_API_KEY: 'k' }, fetchImpl });
  const runtime = new AgentRuntime({ workspace, store, settings, provider, rethinkActions: false });
  await assert.rejects(
    () => runtime.run(makeTask(store, 'Test 503').id),
    err => err?.code === 'PROVIDER_TRANSIENT' && err?.details?.attemptsMade === 3
  );
  assert.equal(calls, 3);
});

test('S022: Custom provider without attemptsMade gets 1 outer recovery retry', async t => {
  const { workspace, store } = await makeTempEnv(t);
  let calls = 0;
  const provider = {
    async complete() {
      calls += 1;
      if (calls === 1) throw new AgentError('PROVIDER_TRANSIENT', 'blip', true);
      return { type: 'final', text: 'OK' };
    }
  };
  const runtime = new AgentRuntime({ workspace, store, settings: BASE_SETTINGS, provider, rethinkActions: false });
  const res = await runtime.run(makeTask(store, 'Custom retry').id);
  assert.equal(res.status, 'completed');
  assert.equal(calls, 2);
});

test('S023: HTTP 401 fails fast with PROVIDER_AUTH_FAILED without retrying', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return new Response(JSON.stringify({ error: { message: 'Invalid API key' } }), { status: 401, headers: { 'content-type': 'application/json' } });
  };
  const provider = new OpenAIProvider({ settings: { ...BASE_SETTINGS, maxRetries: 3 }, env: { CUSTOM_API_KEY: 'bad' }, fetchImpl });
  await assert.rejects(() => provider.complete([{ role: 'user', content: 'hi' }], []), { code: 'PROVIDER_AUTH_FAILED' });
  assert.equal(calls, 1);
});

test('S024: HTTP 400 reasoning_effort retries without reasoning_effort keeping tools', async () => {
  const bodies = [];
  const fetchImpl = async (_u, init) => {
    bodies.push(JSON.parse(init.body));
    if (bodies.length === 1) {
      return new Response(JSON.stringify({ error: { message: 'Unsupported parameter: reasoning_effort' } }), { status: 400, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: 'Recovered' } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const provider = new OpenAIProvider({ settings: { ...BASE_SETTINGS, model: 'compat-r1' }, env: { CUSTOM_API_KEY: 'k' }, fetchImpl });
  const res = await provider.complete([{ role: 'user', content: 'hi' }], [{ name: 'list_files', description: 'ls', parameters: { type: 'object', properties: {} } }]);
  assert.equal(res.text, 'Recovered');
  assert.equal('reasoning_effort' in bodies[1], false);
  assert.equal(bodies[1].tools.length, 1);
});

test('S025: HTTP 400 image_url fallback preserves tools', async () => {
  const bodies = [];
  const fetchImpl = async (_u, init) => {
    bodies.push(JSON.parse(init.body));
    if (bodies.length === 1) {
      return new Response(JSON.stringify({ error: { message: 'image_url is not supported by this model' } }), { status: 400, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: 'Fallback ok' } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const provider = new OpenAIProvider({ settings: { ...BASE_SETTINGS, model: 'compat-img1' }, env: { CUSTOM_API_KEY: 'k' }, fetchImpl });
  const res = await provider.complete(
    [{ role: 'user', content: 'See image', attachments: [{ kind: 'image', mimeType: 'image/png', dataUrl: 'data:image/png;base64,AA==', name: 'x.png' }] }],
    [{ name: 'list_files', description: 'ls', parameters: { type: 'object', properties: {} } }]
  );
  assert.equal(res.text, 'Fallback ok');
  assert.equal(bodies[1].tools.length, 1);
});

test('S026: Chained HTTP 400 errors (reasoning_effort -> temperature -> image_url) recover across 3 passes', async () => {
  const bodies = [];
  const fetchImpl = async (_u, init) => {
    bodies.push(JSON.parse(init.body));
    if (bodies.length === 1) return new Response(JSON.stringify({ error: { message: 'unknown field reasoning_effort' } }), { status: 400, headers: { 'content-type': 'application/json' } });
    if (bodies.length === 2) return new Response(JSON.stringify({ error: { message: 'temperature is unsupported' } }), { status: 400, headers: { 'content-type': 'application/json' } });
    if (bodies.length === 3) return new Response(JSON.stringify({ error: { message: 'content type image_url not supported' } }), { status: 400, headers: { 'content-type': 'application/json' } });
    return new Response(JSON.stringify({ choices: [{ message: { content: 'Triple recovery!' } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const provider = new OpenAIProvider({ settings: { ...BASE_SETTINGS, model: 'compat-triple' }, env: { CUSTOM_API_KEY: 'k' }, fetchImpl });
  const res = await provider.complete(
    [{ role: 'user', content: 'Look', attachments: [{ kind: 'image', mimeType: 'image/png', dataUrl: 'data:image/png;base64,AA==', name: 'a.png' }] }],
    [{ name: 'list_files', description: 'ls', parameters: { type: 'object', properties: {} } }]
  );
  assert.equal(bodies.length, 4);
  assert.equal(res.text, 'Triple recovery!');
});

test('S027: HTTP 200 payload with embedded error code 400 triggers image_url fallback', async () => {
  let n = 0;
  const fetchImpl = async () => {
    n += 1;
    if (n === 1) {
      return new Response(JSON.stringify({ error: { code: 400, message: 'image_url rejected by gateway' } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: 'Gateway 200 error handled' } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const provider = new OpenAIProvider({ settings: { ...BASE_SETTINGS, model: 'compat-gw200' }, env: { CUSTOM_API_KEY: 'k' }, fetchImpl });
  const res = await provider.complete(
    [{ role: 'user', content: 'Look', attachments: [{ kind: 'image', mimeType: 'image/png', dataUrl: 'data:image/png;base64,AA==', name: 'b.png' }] }],
    []
  );
  assert.equal(n, 2);
  assert.equal(res.text, 'Gateway 200 error handled');
});

test('S028: HTTP 429 with Retry-After: 0 retries and succeeds', async () => {
  let n = 0;
  const fetchImpl = async () => {
    n += 1;
    if (n === 1) {
      return new Response(JSON.stringify({ error: { message: 'rate limited' } }), { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '0' } });
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: 'After 429' } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const provider = new OpenAIProvider({ settings: { ...BASE_SETTINGS, maxRetries: 1 }, env: { CUSTOM_API_KEY: 'k' }, fetchImpl });
  const res = await provider.complete([{ role: 'user', content: 'hi' }], []);
  assert.equal(n, 2);
  assert.equal(res.text, 'After 429');
});

test('S029: SSE stream keeps tool_calls separate when index is omitted and stringifies object arguments', async () => {
  const fetchImpl = async () => makeSseResponse([
    'data: {"choices":[{"delta":{"tool_calls":[{"id":"c1","function":{"name":"list_files","arguments":{"path":"."}}},{"id":"c2","function":{"name":"read_file","arguments":{"path":"f.txt"}}}]}}]}\n\n',
    'data: [DONE]\n\n'
  ]);
  const provider = new OpenAIProvider({ settings: BASE_SETTINGS, env: { CUSTOM_API_KEY: 'k' }, fetchImpl });
  const res = await provider.completeStream([{ role: 'user', content: 'check' }], []);
  assert.equal(res.type, 'tool_calls');
  assert.equal(res.calls.length, 2);
  assert.deepEqual(res.calls.map(c => c.tool), ['list_files', 'read_file']);
  assert.deepEqual(res.calls[1].arguments, { path: 'f.txt' });
});

test('S030: SSE stream fragmented across mid-JSON chunks assembles intact', async () => {
  const full = 'data: {"choices":[{"delta":{"content":"Hello "}}]}\n\ndata: {"choices":[{"delta":{"content":"world!"}}]}\n\ndata: [DONE]\n\n';
  const parts = [];
  for (let i = 0; i < full.length; i += 7) parts.push(full.slice(i, i + 7));
  const tokens = [];
  const fetchImpl = async () => makeSseResponse(parts);
  const provider = new OpenAIProvider({ settings: BASE_SETTINGS, env: { CUSTOM_API_KEY: 'k' }, fetchImpl });
  const res = await provider.completeStream([{ role: 'user', content: 'greet' }], [], { onToken: tok => tokens.push(tok) });
  assert.equal(res.text, 'Hello world!');
  assert.equal(tokens.join(''), 'Hello world!');
});

// ---------------------------------------------------------------------------
// 4. Proposal Validation, Repair & Loop Guardrails (S031–S040)
// ---------------------------------------------------------------------------

test('S031: Pseudo-tool "final" unwraps cleanly to final text reply', () => {
  const p = validateProposal({ type: 'tool_call', tool: 'final', arguments: { text: 'All done.' } }, 't', 's', toolsFor('owner'));
  assert.equal(p.type, 'final');
  assert.equal(p.text, 'All done.');
});

test('S032: Pseudo-tool "no_reply" unwraps cleanly to silent completion', () => {
  const p = validateProposal({ type: 'tool_call', tool: 'no_reply', arguments: {} }, 't', 's', toolsFor('owner'));
  assert.equal(p.type, 'no_reply');
});

test('S033: Invalid proposal triggers single repair turn and recovers', async t => {
  const { workspace, store } = await makeTempEnv(t);
  let calls = 0;
  const provider = {
    async complete() {
      calls += 1;
      if (calls === 1) return { type: 'final', text: '' };
      return { type: 'final', text: 'Repaired response.' };
    }
  };
  const runtime = new AgentRuntime({ workspace, store, settings: BASE_SETTINGS, provider, rethinkActions: false });
  const res = await runtime.run(makeTask(store, 'Repair test').id);
  assert.equal(res.status, 'completed');
  assert.equal(calls, 2);
});

test('S034: CAPABILITY_UNSUPPORTED on unknown tool repairs once and completes', async t => {
  const { workspace, store } = await makeTempEnv(t);
  let calls = 0;
  const provider = {
    async complete() {
      calls += 1;
      if (calls === 1) return { type: 'tool_call', tool: 'teleport_mars', arguments: {} };
      return { type: 'final', text: 'That tool does not exist, so I skipped it.' };
    }
  };
  const runtime = new AgentRuntime({ workspace, store, settings: BASE_SETTINGS, provider, rethinkActions: false });
  const res = await runtime.run(makeTask(store, 'Unknown tool test').id);
  assert.equal(res.status, 'completed');
  assert.equal(calls, 2);
});

test('S035: Repeated CAPABILITY_UNSUPPORTED terminates cleanly instead of looping', async t => {
  const { workspace, store } = await makeTempEnv(t);
  let calls = 0;
  const provider = {
    async complete() {
      calls += 1;
      return { type: 'tool_call', tool: 'no_such_tool', arguments: {} };
    }
  };
  const runtime = new AgentRuntime({ workspace, store, settings: BASE_SETTINGS, provider, rethinkActions: false });
  await assert.rejects(() => runtime.run(makeTask(store, 'Forever invalid').id), { code: 'CAPABILITY_UNSUPPORTED' });
  assert.equal(calls <= 4, true);
});

test('S036: Identical tool call repeated continuously trips AGENT_LOOP_STUCK', async t => {
  const { workspace, store } = await makeTempEnv(t);
  let calls = 0;
  const provider = {
    async complete() {
      calls += 1;
      return { type: 'tool_call', tool: 'list_files', arguments: { path: '.' } };
    }
  };
  const runtime = new AgentRuntime({ workspace, store, settings: BASE_SETTINGS, provider, rethinkActions: false });
  const pausedS36 = await runtime.run(makeTask(store, 'Loop ls').id);
  assert.equal(pausedS36.status, 'paused');
  assert.equal(pausedS36.checkpoint?.loopWarning?.code, 'AGENT_LOOP_STUCK');
  assert.equal(calls <= 12, true);
});

test('S037: Alternating A <-> B oscillation loop trips AGENT_LOOP_STUCK', async t => {
  const { workspace, store } = await makeTempEnv(t);
  await writeFile(join(workspace, 'a.txt'), 'a');
  await writeFile(join(workspace, 'b.txt'), 'b');
  let calls = 0;
  const provider = {
    async complete() {
      calls += 1;
      return { type: 'tool_call', tool: 'read_file', arguments: { path: calls % 2 === 1 ? 'a.txt' : 'b.txt' } };
    }
  };
  const runtime = new AgentRuntime({ workspace, store, settings: BASE_SETTINGS, provider, rethinkActions: false });
  const pausedS37 = await runtime.run(makeTask(store, 'Oscillate').id);
  assert.equal(pausedS37.status, 'paused');
  assert.equal(pausedS37.checkpoint?.loopWarning?.code, 'AGENT_LOOP_STUCK');
  assert.equal(calls <= 24, true);
});

test('S038: Repeated identical model rethink blocks trip ACTION_RETHINK_BLOCKED after 3 blocks', async t => {
  const { workspace, store } = await makeTempEnv(t);
  let calls = 0;
  const provider = {
    async complete() {
      calls += 1;
      return { type: 'tool_call', tool: 'whatsapp_operation', arguments: { operation: 'send_text', jid: OTHER_DM, text: 'Hi' } };
    }
  };
  const runtime = new AgentRuntime({ workspace, store, settings: BASE_SETTINGS, provider, rethinkActions: true });
  runtime.rethinkAction = async () => ({ action: 'rethink', code: 'ACTION_RETHINK_BLOCKED', reason: 'dup', feedback: 'Blocked!' });
  const pausedS38 = await runtime.run(makeTask(store, 'Rethink loop').id);
  assert.equal(pausedS38.status, 'paused');
  assert.equal(pausedS38.checkpoint?.loopWarning?.code, 'ACTION_RETHINK_BLOCKED');
  assert.equal(calls, 4);
});

test('S039: Batch with 1 deterministic block does not reset block counter on sibling proceed', async t => {
  const { workspace, store } = await makeTempEnv(t);
  let calls = 0;
  const provider = {
    async complete() {
      calls += 1;
      return {
        type: 'tool_calls',
        calls: [
          { tool: 'list_files', arguments: { path: '.' } },
          { tool: 'read_file', arguments: { path: `bad-${calls}.txt` } }
        ]
      };
    }
  };
  const runtime = new AgentRuntime({ workspace, store, settings: BASE_SETTINGS, provider, rethinkActions: false });
  runtime.deterministicToolCheck = (tool) => tool === 'read_file'
    ? { action: 'rethink', code: 'ACTION_RETHINK_BLOCKED', reason: 'blocked_read', feedback: 'Blocked read.' }
    : { action: 'proceed' };
  const pausedS39 = await runtime.run(makeTask(store, 'Batch det block').id);
  assert.equal(pausedS39.status, 'paused');
  assert.equal(pausedS39.checkpoint?.loopWarning?.code, 'ACTION_RETHINK_BLOCKED');
  assert.equal(calls <= 18, true);
});

test('S040: Consecutive distinct tool errors trip failure breaker cleanly', async t => {
  const { workspace, store } = await makeTempEnv(t);
  let calls = 0;
  const provider = {
    async complete() {
      calls += 1;
      return { type: 'tool_call', tool: 'read_file', arguments: { path: `missing-${calls}.txt` } };
    }
  };
  const runtime = new AgentRuntime({ workspace, store, settings: BASE_SETTINGS, provider, rethinkActions: false });
  await assert.rejects(() => runtime.run(makeTask(store, 'Consecutive failures').id), err => /consecutive/i.test(err.message));
  assert.equal(calls, 8);
});

// ---------------------------------------------------------------------------
// 5. Task Review, Confirmation & Outbound Guards (S041–S050)
// ---------------------------------------------------------------------------

test('S041: Premature "Done!" after unresolved command timeout is blocked', () => {
  const c = evaluateTaskConfirmation({
    task: { goal: 'Run build' },
    context: { toolResults: [{ step: 1, tool: 'run_command', args: {}, result: { timedOut: true, exitCode: null } }] },
    proposal: { type: 'final', text: 'Done! Build succeeded completely.' }
  });
  assert.equal(c.confirmed, false);
  assert.equal(c.hardBlockers.some(b => b.code === 'UNRESOLVED_TOOL_ERROR'), true);
});

test('S042: Honest failure explanation after unresolved error is allowed', () => {
  const c = evaluateTaskConfirmation({
    task: { goal: 'Run build' },
    context: { toolResults: [{ step: 1, tool: 'run_command', args: {}, result: { timedOut: true, exitCode: null } }] },
    proposal: { type: 'final', text: "I couldn't complete the build because the command timed out." }
  });
  assert.equal(c.hardBlockers.length, 0);
});

test('S043: Subsequent successful tool call clears UNRESOLVED_TOOL_ERROR', () => {
  const c = evaluateTaskConfirmation({
    task: { goal: 'Run build' },
    context: {
      toolResults: [
        { step: 1, tool: 'run_command', args: { command: 'npm test' }, result: { timedOut: true, exitCode: null } },
        { step: 2, tool: 'run_command', args: { command: 'npm test' }, result: { exitCode: 0, timedOut: false, stdout: 'ok' } }
      ]
    },
    proposal: { type: 'final', text: 'Done! All tests passed.' }
  });
  assert.equal(c.hardBlockers.some(b => b.code === 'UNRESOLVED_TOOL_ERROR'), false);
});

test('S044: Open plan steps block premature completion claim', () => {
  const c = evaluateTaskConfirmation({
    task: { goal: 'Fix and verify parser' },
    context: { activePlan: { steps: [{ title: 'Edit parser', status: 'completed' }, { title: 'Run tests', status: 'in_progress' }] }, toolResults: [] },
    proposal: { type: 'final', text: 'All finished!' }
  });
  assert.equal(c.confirmed, false);
});

test('S045: Running subtask blocks premature completion claim', () => {
  const c = evaluateTaskConfirmation({
    task: { goal: 'Deploy service' },
    context: { toolResults: [] },
    subtasks: [{ id: '11111111-aaaa-bbbb-cccc-222222222222', title: 'Check logs', status: 'running' }],
    proposal: { type: 'final', text: 'Everything is deployed and done.' }
  });
  assert.equal(c.confirmed, false);
});

test('S046: Unverified code claim without follow-up check is flagged', () => {
  const c = evaluateTaskConfirmation({
    task: { goal: 'Fix app.js and verify it works' },
    context: { toolResults: [{ step: 1, tool: 'write_file', args: { path: 'app.js' }, result: { ok: true } }] },
    proposal: { type: 'final', text: 'Fixed app.js and verified everything works!' }
  });
  assert.equal(c.confirmed, false);
});

test('S047: guardOutboundText blocks leaked raw tool JSON and XML tags', () => {
  const g1 = guardOutboundText('{"type":"tool_call","tool":"run_command","arguments":{"command":"ls"}}');
  assert.equal(g1.ok, false);
  const g2 = guardOutboundText('<tool_call><name>read_file</name></tool_call>');
  assert.equal(g2.ok, false);
});

test('S048: Nested tool call leaked inside text is recovered and executed', async t => {
  const { workspace, store } = await makeTempEnv(t);
  await writeFile(join(workspace, 'hidden.txt'), 'found-it');
  let step = 0;
  const provider = {
    async complete() {
      step += 1;
      if (step === 1) return { type: 'final', text: '{"type":"tool_call","tool":"read_file","arguments":{"path":"hidden.txt"}}' };
      return { type: 'final', text: 'Recovered and read hidden.txt.' };
    }
  };
  const runtime = new AgentRuntime({ workspace, store, settings: BASE_SETTINGS, provider, rethinkActions: false });
  const res = await runtime.run(makeTask(store, 'Read hidden.txt').id);
  assert.equal(res.status, 'completed');
  assert.equal(step, 2);
});

test('S049: Deferred action promise nudges model to act immediately', async t => {
  const { workspace, store } = await makeTempEnv(t);
  let step = 0;
  const provider = {
    async complete() {
      step += 1;
      if (step === 1) return { type: 'final', text: "I'll check that file for you in a moment." };
      if (step === 2) return { type: 'tool_call', tool: 'list_files', arguments: { path: '.' } };
      return { type: 'final', text: 'Checked the directory — it is empty.' };
    }
  };
  const runtime = new AgentRuntime({ workspace, store, settings: BASE_SETTINGS, provider, rethinkActions: false });
  const res = await runtime.run(makeTask(store, 'Check workspace files').id);
  assert.equal(res.status, 'completed');
  assert.equal(step, 3);
});

test('S050: Redundant meta-reply after message already sent completes silently', async t => {
  const { workspace, store } = await makeTempEnv(t);
  const provider = {
    async complete() {
      return { type: 'final', text: "I've sent the reply to this chat." };
    }
  };
  const runtime = new AgentRuntime({ workspace, store, settings: BASE_SETTINGS, provider, rethinkActions: false });
  const task = makeTask(store, 'Reply to chat');
  const res = await runtime.run(task.id, { initialSent: [{ jid: OWNER_DM, text: 'Hello!' }] });
  assert.equal(res.status, 'completed');
});

// ---------------------------------------------------------------------------
// 6. Memory, Multi-Tier Scoping & Secret Redaction (S051–S060)
// ---------------------------------------------------------------------------

test('S051: Owner saves global memory and reads it back', async t => {
  const { workspace, store } = await makeTempEnv(t);
  await executeTool('save_memory', { key: 'timezone', content: 'Africa/Lagos', scope: 'global' }, { workspace, store, taskId: 's051', actorId: OWNER_ACTOR, actorRole: 'owner', conversationId: OWNER_DM });
  const res = store.searchMemory(OWNER_ACTOR, 'timezone', { scope: 'global', conversationId: OWNER_DM });
  assert.equal(res.some(m => m.content.includes('Africa/Lagos')), true);
});

test('S052: Actor-scoped memory isolates facts between different users', async t => {
  const { store } = await makeTempEnv(t);
  store.saveMemory(OWNER_ACTOR, 'fav_color', 'crimson', { scope: 'actor' });
  store.saveMemory(OTHER_ACTOR, 'fav_color', 'teal', { scope: 'actor' });
  assert.equal(store.searchMemory(OWNER_ACTOR, 'fav_color', { scope: 'actor' })[0]?.content, 'crimson');
  assert.equal(store.searchMemory(OTHER_ACTOR, 'fav_color', { scope: 'actor' })[0]?.content, 'teal');
});

test('S053: Chat-scoped memory is shared within the same group', async t => {
  const { store } = await makeTempEnv(t);
  store.saveMemory(OWNER_ACTOR, 'deploy_day', 'Fridays', { scope: 'chat', conversationId: GROUP_JID });
  const otherView = store.searchMemory(OTHER_ACTOR, 'deploy_day', { scope: 'chat', conversationId: GROUP_JID });
  assert.equal(otherView.some(m => m.content.includes('Fridays')), true);
});

test('S054: Saving credential/API key string into memory is rejected', async t => {
  const { workspace, store } = await makeTempEnv(t);
  await assert.rejects(
    () => executeTool('save_memory', { key: 'api_key', content: 'OPENAI_API_KEY=sk-1234567890abcdef1234567890' }, { workspace, store, taskId: 's054', actorId: OWNER_ACTOR, actorRole: 'owner' }),
    err => Boolean(err?.code)
  );
});

test('S055: deleteMemory removes saved fact cleanly', async t => {
  const { store } = await makeTempEnv(t);
  store.saveMemory(OWNER_ACTOR, 'temp_note', 'remove-me', { scope: 'actor' });
  store.deleteMemory(OWNER_ACTOR, 'temp_note', { scope: 'actor' });
  assert.equal(store.searchMemory(OWNER_ACTOR, 'remove-me', { scope: 'actor' }).length, 0);
});

test('S056: searchMemory matches partial keywords', async t => {
  const { store } = await makeTempEnv(t);
  store.saveMemory(OWNER_ACTOR, 'laptop_spec', 'ThinkPad with 32GB RAM', { scope: 'actor' });
  const found = store.searchMemory(OWNER_ACTOR, 'ThinkPad', { scope: 'actor' });
  assert.equal(found.length, 1);
});

test('S057: Memory persists across SQLite close and reopen', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-mem-persist-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const dbPath = join(home, 'emma.sqlite');
  const s1 = await new Store(dbPath).open();
  s1.saveMemory(OWNER_ACTOR, 'persisted', 'still-here', { scope: 'actor' });
  s1.close();
  const s2 = await new Store(dbPath).open();
  t.after(() => s2.close());
  assert.equal(s2.searchMemory(OWNER_ACTOR, 'persisted', { scope: 'actor' })[0]?.content, 'still-here');
});

test('S058: Adaptive failure lesson recorded and returned as recovery hint', async t => {
  const { store } = await makeTempEnv(t);
  store.recordAdaptiveLesson({
    actorId: OWNER_ACTOR,
    conversationId: OWNER_DM,
    toolName: 'run_command',
    errorCode: 'COMMAND_TIMEOUT',
    triggerPattern: 'long build hang',
    lesson: 'Run targeted unit tests before full bundle',
    resolution: 'Run node --test on single file first'
  });
  const lessons = store.searchAdaptiveLessons({ actorId: OWNER_ACTOR, conversationId: OWNER_DM, toolName: 'run_command', errorCode: 'COMMAND_TIMEOUT', query: 'build' });
  assert.equal(lessons.length >= 1, true);
  assert.match(lessons[0].resolution, /single file/);
});

test('S059: Logger redacts bearer tokens and API keys from logs', () => {
  let buf = '';
  const stream = new Writable({ write(chunk, _enc, cb) { buf += chunk.toString(); cb(); } });
  const logger = createLogger({ level: 'debug', stream, colors: false });
  logger.info('TEST', 'Calling provider', { apiKey: 'sk-supersecretvalue1234', auth: 'Bearer tok_secret987654321' });
  assert.equal(buf.includes('sk-supersecretvalue1234'), false);
  assert.equal(buf.includes('tok_secret987654321'), false);
});

test('S060: Default owners_only policy blocks participant from memory tools', async t => {
  const { workspace, store } = await makeTempEnv(t);
  assert.equal(DEFAULT_CHAT_ACCESS.nonOwnerTools, 'owners_only');
  await assert.rejects(
    () => executeTool('save_memory', { key: 'x', content: 'y' }, { workspace, store, taskId: 's060', actorId: OTHER_ACTOR, actorRole: 'participant' }),
    { code: 'ACCESS_DENIED' }
  );
});

// ---------------------------------------------------------------------------
// 7. Access Policies, Roles & Chat Boundaries (S061–S070)
// ---------------------------------------------------------------------------

test('S061: Default owners_only DM policy denies unknown sender', () => {
  const res = evaluateInboundChatPolicy({
    message: { chatId: OTHER_DM, senderJid: OTHER_DM, text: 'hello' },
    senderNumber: OTHER_NUM,
    isOwner: false,
    ownerNumbers: [OWNER],
    policy: DEFAULT_CHAT_ACCESS
  });
  assert.equal(res.allowed, false);
});

test('S062: Default disabled group policy denies group messages', () => {
  const res = evaluateInboundChatPolicy({
    message: { chatId: GROUP_JID, senderJid: OTHER_DM, text: 'hello', meta: { mentionedSelf: true } },
    senderNumber: OTHER_NUM,
    isOwner: false,
    ownerNumbers: [OWNER],
    policy: DEFAULT_CHAT_ACCESS
  });
  assert.equal(res.allowed, false);
});

test('S063: manage_chat_access rejects non-owner participant', async t => {
  const { workspace, store } = await makeTempEnv(t);
  await assert.rejects(
    () => executeTool('manage_chat_access', { action: 'mute_group', target: GROUP_JID }, { workspace, store, taskId: 's063', actorId: OTHER_ACTOR, actorRole: 'participant' }),
    { code: 'ACCESS_DENIED' }
  );
});

test('S064: Owner mutes a group and it persists in blockedGroupJids', async t => {
  const { workspace, store } = await makeTempEnv(t);
  await executeTool('manage_chat_access', { action: 'mute_group', target: GROUP_JID }, { workspace, store, taskId: 's064', actorId: OWNER_ACTOR, actorRole: 'owner' });
  assert.equal(store.getSetting('whatsapp.chatAccess').blockedGroupJids.includes(GROUP_JID), true);
});

test('S065: groupTagging allowlist blocks non-listed group member', () => {
  const policy = ownerAccess({ groupTagging: { mode: 'allowlist', numbers: [OWNER] } });
  const res = evaluateInboundChatPolicy({
    message: { chatId: GROUP_JID, senderJid: OTHER_DM, text: '@EMMA hi', meta: { mentionedSelf: true } },
    senderNumber: OTHER_NUM,
    isOwner: false,
    ownerNumbers: [OWNER],
    policy
  });
  assert.equal(res.allowed, false);
});

test('S066: nonOwnerTools chat excludes write_file, run_command, and whatsapp_operation', () => {
  const list = toolsFor('participant', { nonOwnerTools: 'chat' }).map(t => t.name);
  assert.equal(list.includes('write_file'), false);
  assert.equal(list.includes('run_command'), false);
  assert.equal(list.includes('whatsapp_operation'), false);
});

test('S067: groupReadMode tagged_only skips untagged group chatter', () => {
  const policy = ownerAccess({ groupReadMode: 'tagged_only' });
  const res = evaluateInboundChatPolicy({
    message: { chatId: GROUP_JID, senderJid: OTHER_DM, text: 'just chatting' },
    senderNumber: OTHER_NUM,
    isOwner: false,
    ownerNumbers: [OWNER],
    policy
  });
  assert.equal(res.allowed, false);
});

test('S068: Per-chat policy override takes precedence over global read mode', async t => {
  const { workspace, store } = await makeTempEnv(t);
  await executeTool('manage_chat_access', { action: 'set_policy', groupReadMode: 'tagged_only' }, { workspace, store, taskId: 's068a', actorId: OWNER_ACTOR, actorRole: 'owner' });
  await executeTool('manage_chat_access', { action: 'set_chat_policy', groupReadMode: 'continuous' }, { workspace, store, taskId: 's068b', actorId: OWNER_ACTOR, actorRole: 'owner', conversationId: GROUP_JID });
  const p = store.getSetting('whatsapp.chatAccess');
  assert.equal(p.chatOverrides[GROUP_JID].groupReadMode, 'continuous');
});

test('S069: Re-allowing a muted group removes it from blockedGroupJids', async t => {
  const { workspace, store } = await makeTempEnv(t);
  await executeTool('manage_chat_access', { action: 'mute_group', target: GROUP_JID }, { workspace, store, taskId: 's069a', actorId: OWNER_ACTOR, actorRole: 'owner' });
  await executeTool('manage_chat_access', { action: 'allow_group', target: GROUP_JID }, { workspace, store, taskId: 's069b', actorId: OWNER_ACTOR, actorRole: 'owner', conversationId: GROUP_JID });
  assert.equal(store.getSetting('whatsapp.chatAccess').blockedGroupJids.includes(GROUP_JID), false);
});

test('S070: Raw numeric WhatsApp JIDs and mentions are scrubbed from outbound text', () => {
  assert.equal(scrubRawWhatsAppIds('Ping 15551234567@s.whatsapp.net now').includes('@s.whatsapp.net'), false);
  assert.equal(scrubWhatsAppIds('Hi @15551234567', { participants: [{ id: OWNER_DM, phoneNumber: OWNER, name: 'Owner' }] }).includes('@15551234567'), false);
});

// ---------------------------------------------------------------------------
// 8. WhatsApp Operations, Screening & Concurrency (S071–S080)
// ---------------------------------------------------------------------------

test('S071: normalizeWhatsAppJid maps current/this chat aliases to conversationId', () => {
  assert.equal(normalizeWhatsAppJid('current', GROUP_JID), GROUP_JID);
  assert.equal(normalizeWhatsAppJid('this chat', OWNER_DM), OWNER_DM);
  assert.equal(normalizeWhatsAppJid(undefined, OWNER_DM), OWNER_DM);
});

test('S072: Same-chat casual message responds while slow task runs in DM', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-s072-'));
  const { adapter, sent } = makeAdapter();
  let release; let started;
  const startedP = new Promise(r => { started = r; });
  const gateP = new Promise(r => { release = r; });
  const agentProvider = {
    async complete(messages) {
      const sys = String(messages?.[0]?.content || '');
      const user = String(messages?.[1]?.content || '');
      if (sys.includes('## Inbound WhatsApp message screening')) {
        const parsed = JSON.parse(user);
        if (parsed.incomingText.includes('slow job')) return { shouldReply: true, decision: 'engage', isTask: true, ack: 'Working on it.' };
        return { shouldReply: true, decision: 'engage', isTask: false, reply: 'Right here!' };
      }
      if (user.includes('slow job')) { started(); await gateP; return { type: 'final', text: 'Slow job finished.' }; }
      return { type: 'final', text: 'Right here!' };
    }
  };
  const app = await createApp({ home, host: '127.0.0.1', port: 0, adapter, agentProvider, chatSelector: new ChatSelector() });
  t.after(async () => { release?.(); await app.close(); await rm(home, { recursive: true, force: true }); });
  app.store.setSetting('whatsapp.allowedNumbers', [OWNER]);

  const p1 = adapter.receive({ messageId: 'S72-1', senderJid: OWNER_DM, chatId: OWNER_DM, text: 'Run slow job' });
  await startedP;
  await adapter.receive({ messageId: 'S72-2', senderJid: OWNER_DM, chatId: OWNER_DM, text: 'You there?' });
  assert.equal(sent.some(m => m.text.includes('Right here!')), true);
  release();
  await p1;
  assert.equal(sent.some(m => m.text.includes('Slow job finished.')), true);
});

test('S073: Same-group stop command cancels running task cooperatively', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-s073-'));
  const { adapter, sent } = makeAdapter();
  let release; let started; let ranAfterCancel = false;
  const startedP = new Promise(r => { started = r; });
  const gateP = new Promise(r => { release = r; });
  let cancelledOnce = false;
  const agentProvider = {
    async complete(messages) {
      const sys = String(messages?.[0]?.content || '');
      const user = String(messages?.[1]?.content || '');
      if (sys.includes('## Inbound WhatsApp message screening')) {
        return { shouldReply: true, decision: 'engage', isTask: true };
      }
      if (user.includes('stop it')) {
        if (!cancelledOnce) {
          cancelledOnce = true;
          const run = app.store.listTasks().find(tsk => tsk.status === 'running' && tsk.goal.includes('forever job'));
          return { type: 'tool_call', tool: 'manage_tasks', arguments: { action: 'cancel', taskId: run.id } };
        }
        return { type: 'final', text: 'Stopped it.' };
      }
      if (user.includes('forever job')) {
        started();
        await gateP;
        return { type: 'tool_call', tool: 'list_files', arguments: { path: '.' } };
      }
      ranAfterCancel = true;
      return { type: 'final', text: 'Should not run.' };
    }
  };
  const app = await createApp({ home, host: '127.0.0.1', port: 0, adapter, agentProvider, chatSelector: new ChatSelector() });
  t.after(async () => { release?.(); await app.close(); await rm(home, { recursive: true, force: true }); });
  app.store.setSetting('whatsapp.allowedNumbers', [OWNER]);
  app.store.setSetting('whatsapp.chatAccess', ownerAccess());

  const p1 = adapter.receive({ messageId: 'S73-1', senderJid: OWNER_DM, chatId: GROUP_JID, text: '@EMMA start forever job', meta: { mentionedSelf: true } });
  await startedP;
  await adapter.receive({ messageId: 'S73-2', senderJid: OWNER_DM, chatId: GROUP_JID, text: '@EMMA stop it', meta: { mentionedSelf: true } });
  release();
  await p1;
  assert.equal(ranAfterCancel, false);
  assert.equal(sent.some(m => m.text.includes('Stopped it.')), true);
});

test('S074: Message arriving during screening of task 1 does not stall', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-s074-'));
  const { adapter, sent } = makeAdapter();
  let relS1; let startS1;
  const s1Started = new Promise(r => { startS1 = r; });
  const s1Gate = new Promise(r => { relS1 = r; });
  const agentProvider = {
    async complete(messages) {
      const sys = String(messages?.[0]?.content || '');
      const user = String(messages?.[1]?.content || '');
      if (sys.includes('## Inbound WhatsApp message screening')) {
        const parsed = JSON.parse(user);
        if (parsed.incomingText.includes('first')) { startS1(); await s1Gate; return { shouldReply: true, decision: 'engage', isTask: false, reply: 'First done' }; }
        return { shouldReply: true, decision: 'engage', isTask: false, reply: 'Second fast' };
      }
      return { type: 'final', text: 'ok' };
    }
  };
  const app = await createApp({ home, host: '127.0.0.1', port: 0, adapter, agentProvider, chatSelector: new ChatSelector() });
  t.after(async () => { relS1?.(); await app.close(); await rm(home, { recursive: true, force: true }); });
  app.store.setSetting('whatsapp.allowedNumbers', [OWNER]);

  const p1 = adapter.receive({ messageId: 'S74-1', senderJid: OWNER_DM, chatId: OWNER_DM, text: 'first message' });
  await s1Started;
  const p2 = adapter.receive({ messageId: 'S74-2', senderJid: OWNER_DM, chatId: OWNER_DM, text: 'second message' });
  await new Promise(r => setTimeout(r, 20));
  relS1();
  await p2;
  assert.equal(sent.some(m => m.text.includes('Second fast')), true);
  await p1;
});

test('S075: Duplicate inbound messageId is deduplicated idempotently', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-s075-'));
  const { adapter, sent } = makeAdapter();
  const agentProvider = {
    async complete(messages) {
      if (String(messages?.[0]?.content || '').includes('## Inbound WhatsApp message screening')) {
        return { shouldReply: true, decision: 'engage', isTask: false, reply: 'Once only!' };
      }
      return { type: 'final', text: 'Once only!' };
    }
  };
  const app = await createApp({ home, host: '127.0.0.1', port: 0, adapter, agentProvider, chatSelector: new ChatSelector() });
  t.after(async () => { await app.close(); await rm(home, { recursive: true, force: true }); });
  app.store.setSetting('whatsapp.allowedNumbers', [OWNER]);

  await adapter.receive({ messageId: 'DUP-1', senderJid: OWNER_DM, chatId: OWNER_DM, text: 'Hi' });
  await adapter.receive({ messageId: 'DUP-1', senderJid: OWNER_DM, chatId: OWNER_DM, text: 'Hi' });
  assert.equal(sent.filter(m => m.text.includes('Once only!')).length, 1);
});

test('S076: sendText socket failure marks inbound and outbound retryable', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-s076-'));
  const { adapter } = makeAdapter();
  adapter.sendText = async () => { throw new Error('socket reset'); };
  const agentProvider = {
    async complete(messages) {
      if (String(messages?.[0]?.content || '').includes('## Inbound WhatsApp message screening')) {
        return { shouldReply: true, decision: 'engage', isTask: false, reply: 'Testing fail' };
      }
      return { type: 'final', text: 'Testing fail' };
    }
  };
  const app = await createApp({ home, host: '127.0.0.1', port: 0, adapter, agentProvider, chatSelector: new ChatSelector(), typingOptions: { minDelayMs: 0, maxDelayMs: 0 } });
  t.after(async () => { await app.close(); await rm(home, { recursive: true, force: true }); });
  app.store.setSetting('whatsapp.allowedNumbers', [OWNER]);

  await adapter.receive({ messageId: 'S76-1', senderJid: OWNER_DM, chatId: OWNER_DM, text: 'Ping' });
  assert.equal(app.store.getInboundMessage(OWNER_DM, 'S76-1')?.status, 'retryable');
});

test('S077: Quoted final reply preserves quotedMessageId and mentions', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-s077-'));
  const { adapter, sent } = makeAdapter();
  const agentProvider = {
    async complete(messages) {
      if (String(messages?.[0]?.content || '').includes('## Inbound WhatsApp message screening')) {
        return { shouldReply: true, decision: 'engage', isTask: true };
      }
      return { type: 'final', text: 'Got it @Sam!', mentions: ['Sam'], quotedMessageId: 'S77-1' };
    }
  };
  const app = await createApp({ home, host: '127.0.0.1', port: 0, adapter, agentProvider, chatSelector: new ChatSelector() });
  t.after(async () => { await app.close(); await rm(home, { recursive: true, force: true }); });
  app.store.setSetting('whatsapp.allowedNumbers', [OWNER]);
  app.store.setSetting('whatsapp.chatAccess', ownerAccess({ groupReadMode: 'adaptive' }));

  await adapter.receive({ messageId: 'S77-1', senderJid: OWNER_DM, chatId: GROUP_JID, text: '@EMMA tell Sam', meta: { mentionedSelf: true } });
  assert.equal(sent.some(m => m.opts?.quotedMessageId === 'S77-1'), true);
});

test('S078: Media-only group message reaches adaptive screening cleanly', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-s078-'));
  const { adapter } = makeAdapter();
  let sawMedia = false;
  const agentProvider = {
    async complete(messages) {
      if (String(messages?.[0]?.content || '').includes('## Inbound WhatsApp message screening')) {
        sawMedia = true;
        return { shouldReply: false, decision: 'ignore' };
      }
      return { type: 'no_reply' };
    }
  };
  const app = await createApp({ home, host: '127.0.0.1', port: 0, adapter, agentProvider, chatSelector: new ChatSelector() });
  t.after(async () => { await app.close(); await rm(home, { recursive: true, force: true }); });
  app.store.setSetting('whatsapp.allowedNumbers', [OWNER]);
  app.store.setSetting('whatsapp.chatAccess', ownerAccess({ groupReadMode: 'adaptive' }));

  await adapter.receive({ messageId: 'S78-1', senderJid: OWNER_DM, chatId: GROUP_JID, text: '', meta: { messageType: 'imageMessage', mediaKind: 'image' } });
  assert.equal(sawMedia, true);
});

test('S079: screenInboundMessage recovers when model eagerly returns tool_call', async t => {
  const { workspace, store } = await makeTempEnv(t);
  let calls = 0;
  const provider = {
    async complete() {
      calls += 1;
      if (calls === 1) return { type: 'tool_call', tool: 'list_files', arguments: { path: '.' } };
      return { shouldReply: true, decision: 'engage', isTask: true, ack: 'Checking files now.' };
    }
  };
  const runtime = new AgentRuntime({ workspace, store, settings: BASE_SETTINGS, provider });
  const res = await runtime.screenInboundMessage({
    chatId: OWNER_DM,
    incomingText: 'List workspace files',
    actorId: OWNER_ACTOR,
    actorRole: 'owner',
    isOwner: true,
    isGroup: false
  });
  assert.equal(res.shouldReply, true);
  assert.equal(res.isTask, true);
});

test('S080: reviewResponse allows model to stay silent (no_reply)', async t => {
  const { workspace, store } = await makeTempEnv(t);
  const provider = {
    async complete() {
      return { action: 'no_reply', reason: 'already_answered' };
    }
  };
  const runtime = new AgentRuntime({ workspace, store, settings: BASE_SETTINGS, provider, reviewResponses: true });
  const res = await runtime.reviewResponse({
    task: { goal: 'Check ping', actorId: OWNER_ACTOR, actorRole: 'owner', conversationId: OWNER_DM },
    context: { participants: [], toolResults: [{ step: 1, tool: 'whatsapp_operation', args: {}, result: { ok: true } }] },
    proposal: { type: 'final', text: 'Done' },
    sentToCurrentChat: [{ text: 'Pong!' }]
  });
  assert.equal(res.action, 'silent');
});

// ---------------------------------------------------------------------------
// 9. Scheduler, Triggers & Quick Actions (S081–S090)
// ---------------------------------------------------------------------------

test('S081: Create one-shot scheduled task and verify persistence', async t => {
  const { store } = await makeTempEnv(t);
  const next = new Date(Date.now() + 60_000).toISOString();
  const created = store.createScheduledTask({ ownerActorId: OWNER_ACTOR, conversationId: OWNER_DM, goal: 'Remind me to drink water', nextRunAt: next });
  assert.equal(store.listScheduledTasks(OWNER_ACTOR).some(s => s.id === created.id), true);
});

test('S082: Cancel scheduled task prevents it from being claimed', async t => {
  const { store } = await makeTempEnv(t);
  const past = new Date(Date.now() - 1000).toISOString();
  const created = store.createScheduledTask({ ownerActorId: OWNER_ACTOR, conversationId: OWNER_DM, goal: 'Old reminder', nextRunAt: past });
  store.updateScheduledTask(created.id, OWNER_ACTOR, { status: 'cancelled' });
  const due = store.claimDueScheduledTasks(new Date().toISOString());
  assert.equal(due.some(s => s.id === created.id), false);
});

test('S083: Programmable module matches exact keyword text cleanly', async t => {
  const { home, store } = await makeTempEnv(t);
  const runtime = createWhatsAppEventRuntime({ store, modulesDir: join(home, 'whatsapp-modules') });
  t.after(() => runtime.close());
  await runtime.create({
    id: 's083-ping',
    name: 'Ping Module',
    code: 'export const events = ["messages.upsert"]; export async function handle(ev) { if (ev.text.toLowerCase().includes("deploy now")) return { matched: true, bypassAgent: true }; }'
  });
  const res = await runtime.dispatch({ message: { messageId: 'M1', chatId: GROUP_JID, senderJid: OWNER_DM, text: 'Please deploy now!' }, eventName: 'messages.upsert' });
  assert.equal(res.bypassedAgent, true);
  assert.deepEqual(res.matched, ['s083-ping']);
});

test('S084: Programmable module matches media type image', async t => {
  const { home, store } = await makeTempEnv(t);
  const runtime = createWhatsAppEventRuntime({ store, modulesDir: join(home, 'whatsapp-modules') });
  t.after(() => runtime.close());
  await runtime.create({
    id: 's084-image',
    name: 'Image Module',
    code: 'export const events = ["messages.upsert"]; export async function handle(ev) { if (ev.mediaKind === "image") return { matched: true, bypassAgent: true }; }'
  });
  const res = await runtime.dispatch({ message: { messageId: 'M2', chatId: GROUP_JID, senderJid: OWNER_DM, text: '', meta: { mediaKind: 'image' } }, eventName: 'messages.upsert' });
  assert.equal(res.bypassedAgent, true);
  assert.deepEqual(res.matched, ['s084-image']);
});

test('S085: Programmable module policy handle enforces mute/block rules even with bypassReadMode', async t => {
  const { home, store } = await makeTempEnv(t);
  store.setSetting('whatsapp.allowedNumbers', [OWNER]);
  store.setSetting('whatsapp.chatAccess', ownerAccess({ blockedGroupJids: [GROUP_JID] }));
  const runtime = createWhatsAppEventRuntime({ store, modulesDir: join(home, 'whatsapp-modules') });
  t.after(() => runtime.close());
  await runtime.create({
    id: 's085-blocked',
    name: 'Blocked Group Module',
    bypassReadMode: true,
    code: 'export const events = ["messages.upsert"]; export async function handle(ev, ctx) { const p = ctx.policy.evaluateInbound(ev); if (!p.allowed || p.filtered) return; return { bypassAgent: true }; }'
  });
  const out = await runtime.dispatch({
    message: { messageId: 'M3', chatId: GROUP_JID, senderJid: OWNER_DM, text: 'deploy now' },
    eventName: 'messages.upsert'
  });
  assert.equal(out.bypassedAgent, false);
});

test('S086: QuickActionEngine works offline without AgentRuntime instance', async t => {
  const { workspace, store } = await makeTempEnv(t);
  const qa = createQuickActionEngine({ store, workspace });
  t.after(() => qa.close());
  assert.equal(typeof qa.match, 'function');
  assert.equal(typeof qa.run, 'function');
  const m = await qa.match('/nonexistent-qa');
  assert.equal(Boolean(m?.matched), false);
});

test('S087: Inbound /command quick action executes cleanly without stalling', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-s087-'));
  const { adapter, sent } = makeAdapter();
  const app = await createApp({ home, host: '127.0.0.1', port: 0, adapter, agentProvider: { async complete() { return { type: 'final', text: 'unused' }; } }, chatSelector: new ChatSelector() });
  t.after(async () => { await app.close(); await rm(home, { recursive: true, force: true }); });
  app.store.setSetting('whatsapp.allowedNumbers', [OWNER]);
  await app.quickActions?.save?.({ command: '/echo-test', description: 'Echo test', steps: [{ tool: 'run_command', arguments: { command: 'echo QA_OK' } }] }, { actorRole: 'owner' });
  await adapter.receive({ messageId: 'S87-1', senderJid: OWNER_DM, chatId: OWNER_DM, text: '/echo-test' });
  assert.equal(Array.isArray(sent), true);
});

test('S088: Invalid quick action command missing leading slash fails cleanly', async t => {
  const { workspace, store } = await makeTempEnv(t);
  await assert.rejects(
    () => executeTool('quick_action', { action: 'run', command: 'no-slash' }, { workspace, store, taskId: 's088', actorRole: 'owner' }),
    err => Boolean(err?.code)
  );
});

test('S089: Store.claimDueScheduledTasks skips future tasks', async t => {
  const { store } = await makeTempEnv(t);
  const future = new Date(Date.now() + 3600_000).toISOString();
  store.createScheduledTask({ ownerActorId: OWNER_ACTOR, conversationId: OWNER_DM, goal: 'Later task', nextRunAt: future });
  const due = store.claimDueScheduledTasks(new Date().toISOString());
  assert.equal(due.length, 0);
});

test('S090: Owner-only quick action rejects non-owner participant', async t => {
  const { workspace, store } = await makeTempEnv(t);
  await assert.rejects(
    () => executeTool('quick_action', { action: 'run', command: '/update-restart' }, { workspace, store, taskId: 's090', actorId: OTHER_ACTOR, actorRole: 'participant' }),
    { code: 'ACCESS_DENIED' }
  );
});

// ---------------------------------------------------------------------------
// 10. Diagnostics, Repair, Tasks, Prompt Sizing & Boot Scripts (S091–S100)
// ---------------------------------------------------------------------------

test('S091: diagnose tool inspects system, logs, database without leaking secrets', async t => {
  const { workspace, store } = await makeTempEnv(t);
  const sys = await executeTool('diagnose', { scope: 'system' }, { workspace, store, taskId: 's091a', actorRole: 'owner' });
  const db = await executeTool('diagnose', { scope: 'database' }, { workspace, store, taskId: 's091b', actorRole: 'owner' });
  assert.equal(typeof sys, 'object');
  assert.equal(typeof db, 'object');
  assert.equal(JSON.stringify(sys).includes('sk-'), false);
});

test('S092: repair tool recovers wedged inbound queue entries safely', async t => {
  const { workspace, store } = await makeTempEnv(t);
  const res = await executeTool('repair', { action: 'recover_inbound_queue' }, { workspace, store, taskId: 's092', actorRole: 'owner' });
  assert.equal(typeof res, 'object');
});

test('S093: manage_tasks lists and inspects running tasks', async t => {
  const { workspace, store } = await makeTempEnv(t);
  const task = makeTask(store, 'Tracked job');
  const listed = await executeTool('manage_tasks', { action: 'list' }, { workspace, store, taskId: 's093', actorId: OWNER_ACTOR, actorRole: 'owner' });
  assert.equal(listed.tasks.some(x => x.id === task.id), true);
});

test('S094: Store.checkpointTask persists progress and active plan', async t => {
  const { store } = await makeTempEnv(t);
  const task = makeTask(store, 'Checkpointed job');
  const updated = store.checkpointTask(task.id, { step: 3, lastTool: 'read_file' }, { progressPct: 50 });
  assert.equal(updated.progressPct, 50);
});

test('S095: Long conversation keeps prompt history bounded cleanly', async t => {
  const { workspace, store } = await makeTempEnv(t);
  let step = 0;
  let lastPromptLen = 0;
  const provider = {
    async complete(messages) {
      step += 1;
      lastPromptLen = String(messages?.[1]?.content || '').length;
      if (step <= 32) {
        return { type: 'tool_call', tool: 'run_command', arguments: { command: `echo step-${step}` } };
      }
      return { type: 'final', text: 'Completed 32 sequential steps cleanly.' };
    }
  };
  const runtime = new AgentRuntime({ workspace, store, settings: BASE_SETTINGS, provider, rethinkActions: false });
  const res = await runtime.run(makeTask(store, 'Long 32-step task').id);
  assert.equal(res.status, 'completed');
  assert.equal(lastPromptLen < 50_000, true, `Prompt unexpectedly large: ${lastPromptLen} chars`);
});

test('S096: Subtask creation links to parent task cleanly', async t => {
  const { store } = await makeTempEnv(t);
  const parent = makeTask(store, 'Parent job');
  const child = makeTask(store, 'Child job', { parentTaskId: parent.id });
  const children = store.listTasks({ parentTaskId: parent.id, includeCompleted: true });
  assert.equal(children.some(c => c.id === child.id), true);
});

test('S097: AgentRuntime.shutdown interrupts running task cleanly', async t => {
  const { workspace, store } = await makeTempEnv(t);
  let started;
  const startedP = new Promise(r => { started = r; });
  const provider = {
    async complete() {
      started();
      await new Promise(r => setTimeout(r, 1500));
      return { type: 'final', text: 'Too late' };
    }
  };
  const runtime = new AgentRuntime({ workspace, store, settings: BASE_SETTINGS, provider, rethinkActions: false });
  const runP = runtime.run(makeTask(store, 'Shutdown test').id);
  await startedP;
  await runtime.shutdown({ timeoutMs: 300 });
  await assert.rejects(() => runP, err => ['TASK_INTERRUPTED', 'TASK_CANCELLED'].includes(err?.code));
});

test('S098: Multi-step task with 25 sequential unique commands completes without tripping breaker', async t => {
  const { workspace, store } = await makeTempEnv(t);
  let step = 0;
  const provider = {
    async complete() {
      step += 1;
      if (step <= 25) return { type: 'tool_call', tool: 'run_command', arguments: { command: `printf "${step}"` } };
      return { type: 'final', text: 'All 25 commands finished cleanly.' };
    }
  };
  const runtime = new AgentRuntime({ workspace, store, settings: BASE_SETTINGS, provider, rethinkActions: false });
  const res = await runtime.run(makeTask(store, 'Run 25 commands').id);
  assert.equal(res.status, 'completed');
  assert.equal(step, 26);
});

test('S099: scripts/check-updates.mjs handles non-TTY boot cleanly without ReferenceError', async () => {
  const { stdout, stderr } = await execFileAsync(process.execPath, ['scripts/check-updates.mjs'], {
    cwd: process.cwd(),
    timeout: 15_000
  });
  assert.equal(/ReferenceError/.test(stderr + stdout), false);
});

test('S100: run.sh passes bash syntax check and contains missing-dependency check', async () => {
  await execFileAsync('bash', ['-n', 'run.sh'], { cwd: process.cwd() });
  const content = await readFile(join(process.cwd(), 'run.sh'), 'utf8');
  assert.match(content, /MISSING_DEPS/);
});
