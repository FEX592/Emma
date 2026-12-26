import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../apps/server/lib/store.mjs';
import { AgentRuntime, AgentError } from '../apps/agent/engine.mjs';

const BASE_SETTINGS = {
  provider: 'custom',
  model: 'test-model',
  endpoint: 'https://example.invalid/v1/chat/completions',
  requestTimeoutMs: 5000,
  maxRetries: 0
};

async function makeTempEnv(t, prefix = 'emma-successful-uninformative-') {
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

test('AgentRuntime trips AGENT_LOOP_STUCK on repeated identical successful read_file calls', async t => {
  const { workspace, store } = await makeTempEnv(t);
  await writeFile(join(workspace, 'same.txt'), 'unchanged content', 'utf8');

  let step = 0;
  const provider = {
    async complete() {
      step += 1;
      return {
        type: 'tool_call',
        tool: 'read_file',
        arguments: { path: 'same.txt' }
      };
    }
  };

  const runtime = new AgentRuntime({ workspace, store, settings: BASE_SETTINGS, provider, rethinkActions: false });
  const task = makeTask(store, 'Read same.txt repeatedly');
  const result = await runtime.run(task.id);

  assert.equal(result.status, 'paused');
  assert.equal(result.checkpoint?.loopWarning?.code, 'AGENT_LOOP_STUCK');
  assert.ok(step <= 18, `Expected loop breaker pause within 18 steps, got ${step}`);
});

test('AgentRuntime trips AGENT_LOOP_STUCK on repeated identical successful list_file calls', async t => {
  const { workspace, store } = await makeTempEnv(t);
  await mkdir(join(workspace, 'subdir'), { recursive: true });

  let step = 0;
  const provider = {
    async complete() {
      step += 1;
      return {
        type: 'tool_call',
        tool: 'list_files',
        arguments: { path: '.' }
      };
    }
  };

  const runtime = new AgentRuntime({ workspace, store, settings: BASE_SETTINGS, provider, rethinkActions: false });
  const task = makeTask(store, 'List same dir repeatedly');
  const result = await runtime.run(task.id);

  assert.equal(result.status, 'paused');
  assert.equal(result.checkpoint?.loopWarning?.code, 'AGENT_LOOP_STUCK');
  assert.ok(step <= 18, `Expected loop breaker pause within 18 steps, got ${step}`);
});

test('AgentRuntime does NOT trip loop detection when a successful call returns genuinely new output', async t => {
  const { workspace, store } = await makeTempEnv(t);
  await writeFile(join(workspace, 'a.txt'), 'first', 'utf8');
  await writeFile(join(workspace, 'b.txt'), 'second', 'utf8');

  let step = 0;
  const provider = {
    async complete() {
      step += 1;
      if (step === 1) {
        return { type: 'tool_call', tool: 'read_file', arguments: { path: 'a.txt' } };
      }
      if (step === 2) {
        return { type: 'tool_call', tool: 'read_file', arguments: { path: 'b.txt' } };
      }
      return { type: 'final', text: 'Done reading both files.' };
    }
  };

  const runtime = new AgentRuntime({ workspace, store, settings: BASE_SETTINGS, provider, rethinkActions: false });
  const task = makeTask(store, 'Read two different files');
  const result = await runtime.run(task.id);

  assert.equal(result.status, 'completed');
  assert.ok(step <= 8, `Expected completion within 8 steps, got ${step}`);
});

test('AgentRuntime trips AGENT_LOOP_STUCK on repeated identical successful run_command calls', async t => {
  const { workspace, store } = await makeTempEnv(t);

  let step = 0;
  const provider = {
    async complete() {
      step += 1;
      return {
        type: 'tool_call',
        tool: 'run_command',
        arguments: { command: 'echo same-output' }
      };
    }
  };

  const runtime = new AgentRuntime({ workspace, store, settings: BASE_SETTINGS, provider, rethinkActions: false });
  const task = makeTask(store, 'Run same command repeatedly');
  const result = await runtime.run(task.id);

  assert.equal(result.status, 'paused');
  assert.equal(result.checkpoint?.loopWarning?.code, 'AGENT_LOOP_STUCK');
  assert.ok(step <= 18, `Expected loop breaker pause within 18 steps, got ${step}`);
});

test('Successful same-target write_file that does NOT change content is not substantive progress', async t => {
  const { workspace, store } = await makeTempEnv(t);

  let step = 0;
  const provider = {
    async complete() {
      step += 1;
      if (step <= 5) {
        return { type: 'tool_call', tool: 'write_file', arguments: { path: 'same.txt', content: 'identical content' } };
      }
      return { type: 'final', text: 'Stopped writing identical content.' };
    }
  };

  const runtime = new AgentRuntime({ workspace, store, settings: BASE_SETTINGS, provider, rethinkActions: false });
  const task = makeTask(store, 'Write same file repeatedly');
  const result = await runtime.run(task.id);

  assert.equal(result.status, 'paused');
  assert.equal(result.checkpoint?.loopWarning?.code, 'AGENT_LOOP_STUCK');
  assert.ok(step <= 18, `Expected loop breaker pause within 18 steps, got ${step}`);
});
