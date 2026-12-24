import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../apps/server/lib/store.mjs';
import { WarmPythonPool } from '../apps/server/lib/worker-pool.mjs';
import { AgentRuntime, OpenAIProvider, AgentError } from '../apps/agent/engine.mjs';
import { evaluateTaskConfirmation } from '../apps/agent/task-review.mjs';

const execFileAsync = promisify(execFile);

const BASE_SETTINGS = {
  provider: 'custom',
  model: 'test-model',
  endpoint: 'https://example.invalid/v1/chat/completions',
  requestTimeoutMs: 5000,
  maxRetries: 0
};

async function makeTempEnv(t, prefix = 'emma-loop-fixes-') {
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

function makeTask(store, goal, actorRole = 'owner') {
  return store.createTask({
    title: goal.slice(0, 60),
    goal,
    actorId: 'whatsapp:15550000001',
    actorRole,
    conversationId: '15550000001@s.whatsapp.net'
  });
}

test('evaluateTaskConfirmation treats timedOut command results as unresolved failures', () => {
  const check = evaluateTaskConfirmation({
    task: { goal: 'Run the build script' },
    context: {
      toolResults: [
        {
          step: 1,
          tool: 'run_command',
          args: { command: 'npm run build' },
          result: { exitCode: null, signal: 'SIGKILL', timedOut: true, stdout: '', stderr: '' }
        }
      ]
    },
    proposal: { type: 'final', text: 'Done! The build finished cleanly and everything succeeded.' }
  });
  assert.equal(check.confirmed, false);
  assert.equal(check.status, 'needs_rethink');
  assert.equal(check.hardBlockers.some(b => b.code === 'UNRESOLVED_TOOL_ERROR'), true);
});

test('OpenAIProvider does not double-retry transient HTTP 503 when wrapped by AgentRuntime', async t => {
  const { workspace, store } = await makeTempEnv(t);
  let fetchCalls = 0;
  const fetchImpl = async () => {
    fetchCalls += 1;
    return new Response(
      JSON.stringify({ error: { message: 'content safety screening is temporarily unavailable', code: 503 } }),
      { status: 503, headers: { 'content-type': 'application/json' } }
    );
  };
  const settings = {
    ...BASE_SETTINGS,
    model: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
    maxRetries: 2
  };
  const provider = new OpenAIProvider({ settings, env: { CUSTOM_API_KEY: 'test-key' }, fetchImpl });
  const runtime = new AgentRuntime({ workspace, store, settings, provider, rethinkActions: false });
  const task = makeTask(store, 'Say hello');
  await assert.rejects(
    () => runtime.run(task.id),
    err => err?.code === 'PROVIDER_TRANSIENT' && err?.details?.attemptsMade === 3
  );
  // maxRetries=2 => exactly 3 attempts total (NOT 6 from outer recovery retry stacking).
  assert.equal(fetchCalls, 3);
});

test('AgentRuntime still retries once for custom providers without internal retry metadata', async t => {
  const { workspace, store } = await makeTempEnv(t);
  let calls = 0;
  const provider = {
    async complete() {
      calls += 1;
      if (calls === 1) {
        throw new AgentError('PROVIDER_TRANSIENT', 'temporary 503', true);
      }
      return { type: 'final', text: 'Recovered on retry.' };
    }
  };
  const runtime = new AgentRuntime({ workspace, store, settings: BASE_SETTINGS, provider, rethinkActions: false });
  const task = makeTask(store, 'Quick check');
  const result = await runtime.run(task.id);
  assert.equal(calls, 2);
  assert.equal(result.status, 'completed');
});

test('OpenAIProvider recovers from chained HTTP 400 errors (reasoning_effort then image_url) without dropping tools', async () => {
  const seenBodies = [];
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    seenBodies.push(body);
    if (seenBodies.length === 1) {
      return new Response(JSON.stringify({ error: { message: 'Unknown parameter: reasoning_effort' } }), { status: 400, headers: { 'content-type': 'application/json' } });
    }
    if (seenBodies.length === 2) {
      return new Response(JSON.stringify({ error: { message: 'Invalid content part type: image_url is not supported' } }), { status: 400, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: 'Handled image fallback cleanly.' } }]
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const provider = new OpenAIProvider({
    settings: { ...BASE_SETTINGS, model: 'chained-compat-model' },
    env: { CUSTOM_API_KEY: 'test-key' },
    fetchImpl
  });
  const res = await provider.complete(
    [
      { role: 'system', content: 'You are helpful.' },
      {
        role: 'user',
        content: 'Describe this',
        attachments: [{ kind: 'image', mimeType: 'image/png', dataUrl: 'data:image/png;base64,iVBORw0KGgo=', name: 'shot.png' }]
      }
    ],
    [{ name: 'list_files', description: 'List files', parameters: { type: 'object', properties: {} } }]
  );
  assert.equal(seenBodies.length, 3);
  assert.equal('reasoning_effort' in seenBodies[1], false);
  assert.equal(Array.isArray(seenBodies[2].tools) && seenBodies[2].tools.length === 1, true);
  assert.equal(res.type, 'final');
  assert.equal(res.text, 'Handled image fallback cleanly.');
});

test('OpenAIProvider SSE accumulator preserves separate tool_calls when index is omitted and stringifies object arguments', async () => {
  const fetchImpl = async () => {
    const encoder = new TextEncoder();
    const chunks = [
      'data: {"choices":[{"delta":{"tool_calls":[{"id":"call_a","function":{"name":"list_files","arguments":{"path":"."}}},{"id":"call_b","function":{"name":"read_file","arguments":{"path":"a.txt"}}}]}}]}\n\n',
      'data: [DONE]\n\n'
    ];
    const stream = new ReadableStream({
      start(controller) {
        for (const c of chunks) controller.enqueue(encoder.encode(c));
        controller.close();
      }
    });
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const provider = new OpenAIProvider({
    settings: { ...BASE_SETTINGS, model: 'stream-model' },
    env: { CUSTOM_API_KEY: 'test-key' },
    fetchImpl
  });
  const res = await provider.completeStream(
    [{ role: 'user', content: 'Inspect files' }],
    [
      { name: 'list_files', description: 'List files', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
      { name: 'read_file', description: 'Read file', parameters: { type: 'object', properties: { path: { type: 'string' } } } }
    ]
  );
  assert.equal(res.type, 'tool_calls');
  assert.equal(res.calls.length, 2);
  assert.equal(res.calls[0].tool, 'list_files');
  assert.deepEqual(res.calls[0].arguments, { path: '.' });
  assert.equal(res.calls[1].tool, 'read_file');
  assert.deepEqual(res.calls[1].arguments, { path: 'a.txt' });
});

test('AgentRuntime trips AGENT_LOOP_STUCK on repeated command timeouts instead of resetting failure counter', async t => {
  const { workspace, store } = await makeTempEnv(t);
  let step = 0;
  const provider = {
    async complete() {
      step += 1;
      return {
        type: 'tool_call',
        tool: 'run_command',
        arguments: { command: `sleep 5 # ${step}`, timeoutMs: 60 }
      };
    }
  };
  const runtime = new AgentRuntime({ workspace, store, settings: BASE_SETTINGS, provider, rethinkActions: false });
  const task = makeTask(store, 'Run sleeping command');
  await assert.rejects(
    () => runtime.run(task.id),
    err => err?.code === 'AGENT_LOOP_STUCK' && /timed out/i.test(err.message)
  );
  assert.equal(step <= 8, true, `Expected loop breaker within 8 steps, got ${step}`);
});

test('AgentRuntime batch execution does not reset failure counter when a sibling succeeds alongside a timeout', async t => {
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
  const task = makeTask(store, 'Run batch with timeout');
  await assert.rejects(
    () => runtime.run(task.id),
    err => err?.code === 'AGENT_LOOP_STUCK' && /timed out/i.test(err.message)
  );
  assert.equal(step <= 8, true, `Expected batch loop breaker within 8 steps, got ${step}`);
});

test('AgentRuntime breaks repeated identical model rethink blocks instead of looping forever', async t => {
  const { workspace, store } = await makeTempEnv(t);
  let step = 0;
  const provider = {
    async complete() {
      step += 1;
      return {
        type: 'tool_call',
        tool: 'whatsapp_operation',
        arguments: { operation: 'send_text', jid: '99999999999@s.whatsapp.net', text: 'Ping' }
      };
    }
  };
  const runtime = new AgentRuntime({ workspace, store, settings: BASE_SETTINGS, provider, rethinkActions: true });
  runtime.rethinkAction = async () => ({
    action: 'rethink',
    code: 'ACTION_RETHINK_BLOCKED',
    reason: 'wrong_recipient',
    feedback: 'Stop: verify the recipient before sending.'
  });
  const task = makeTask(store, 'Send ping to other chat');
  await assert.rejects(
    () => runtime.run(task.id),
    err => err?.code === 'ACTION_RETHINK_BLOCKED'
  );
  assert.equal(step, 3);
});

test('WarmPythonPool recovers cleanly when a worker dies with queued waiters', async t => {
  const pool = new WarmPythonPool({ maxWorkers: 1, idleMs: 60_000 });
  t.after(() => pool.close());
  const first = pool.execute({ code: 'import os, signal; os.kill(os.getpid(), signal.SIGKILL)', timeoutMs: 2000 });
  const second = pool.execute({ code: 'print("ok-after-crash")', timeoutMs: 5000 });
  const [r1, r2] = await Promise.allSettled([first, second]);
  assert.equal(r1.status === 'fulfilled' || r1.status === 'rejected', true);
  assert.equal(r2.status, 'fulfilled');
  assert.equal(r2.value.stdout.trim(), 'ok-after-crash');
});

test('scripts/check-updates.mjs exits cleanly under non-TTY stdin without ReferenceError', async () => {
  const { stdout, stderr } = await execFileAsync(process.execPath, ['scripts/check-updates.mjs'], {
    cwd: process.cwd(),
    timeout: 15_000
  });
  assert.equal(/ReferenceError/.test(stderr + stdout), false);
  assert.equal(/Non-interactive shell detected|up to date|Skipping update check/i.test(stdout + stderr), true);
});
