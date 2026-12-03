import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, mkdir, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../apps/server/lib/store.mjs';
import { AgentRuntime, AgentError, OpenAIProvider, validateProposal, toolsFor, executeTool } from '../apps/agent/engine.mjs';

async function setup() {
  const home = await mkdtemp(join(tmpdir(), 'emma-agent-'));
  const store = await new Store(join(home, 'data', 'emma.sqlite')).open();
  return { home, store };
}

const settings = { provider: 'custom', model: 'test-model', endpoint: 'http://127.0.0.1:1', requestTimeoutMs: 1000, maxRetries: 0 };

test('proposal validation rejects malformed or unknown tool output', () => {
  assert.throws(() => validateProposal({ type: 'tool_call', tool: 'shell', arguments: {} }, 't', 's'), { code: 'CAPABILITY_UNSUPPORTED' });
  assert.throws(() => validateProposal({ type: 'final' }, 't', 's'), { code: 'MODEL_PROPOSAL_INVALID' });
  assert.equal(validateProposal({ type: 'final', text: 'done' }, 't', 's').text, 'done');
  assert.deepEqual(validateProposal({ type: 'answer', content: 'alternate shape' }, 't', 's'), { taskId: 't', stepId: 's', type: 'final', intent: '', text: 'alternate shape' });
});

test('agent retries one malformed or empty model response with a schema correction', async t => {
  const { home, store } = await setup(); t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  let calls = 0; let correctionPrompt = '';
  const provider = { async complete(messages) {
    calls += 1;
    if (calls === 1) return { type: 'final', text: '' };
    correctionPrompt = messages[1].content;
    return { type: 'final', text: 'Recovered response.' };
  } };
  const agent = new AgentRuntime({ store, settings, workspace: join(home, 'workspace'), provider });
  const created = await agent.createTask({ goal: 'Answer this request.' });
  for (let i = 0; i < 30 && !['completed', 'failed'].includes(store.getTask(created.id).status); i += 1) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(store.getTask(created.id).status, 'completed');
  assert.equal(store.getTask(created.id).result, 'Recovered response.');
  assert.equal(calls, 2);
  assert.match(correctionPrompt, /MUST include a non-empty string in text/);
  assert.equal(store.listTaskTraces(created.id).some(trace => trace.event === 'proposal.repair'), true);
});

test('agent executes a read-only tool then returns a verified final response and receives the root/socket guidance', async t => {
  const { home, store } = await setup(); t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  let systemPrompt = '';
  const provider = { calls: 0, async complete(messages) { systemPrompt = messages[0].content; this.calls += 1; return this.calls === 1 ? { type: 'tool_call', tool: 'list_files', arguments: { path: '.' } } : { type: 'final', text: 'I inspected the workspace.' }; } };
  const agent = new AgentRuntime({ store, settings, workspace: join(home, 'workspace'), provider });
  const created = await agent.createTask({ goal: 'Inspect the workspace.' });
  for (let i = 0; i < 20 && !['completed', 'failed'].includes(store.getTask(created.id).status); i += 1) await new Promise(resolve => setTimeout(resolve, 10));
  const task = store.getTask(created.id);
  assert.equal(task.status, 'completed'); assert.equal(task.result, 'I inspected the workspace.'); assert.equal(store.listTaskTraces(created.id).some(x => x.event === 'tool.result'), true);
  assert.match(systemPrompt, /Runtime-resolved ~\/emma project root:/);
  assert.match(systemPrompt, /sockets\/bailey\//);
  assert.match(systemPrompt, /apps\/gateway\//);
});

test('plan-review proposals continue automatically and writes need no approval inside the root', async t => {
  const { home, store } = await setup(); t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  const provider = { calls: 0, async complete() { this.calls += 1; return this.calls === 1 ? { type: 'plan_review', steps: [{ description: 'Write a file', tool: 'write_file', sideEffects: ['workspace-write'] }] } : this.calls === 2 ? { type: 'tool_call', tool: 'write_file', arguments: { path: 'notes.txt', content: 'hello' } } : { type: 'final', text: 'File written.' }; } };
  const agent = new AgentRuntime({ store, settings, workspace: join(home, 'workspace'), provider });
  const created = await agent.createTask({ goal: 'Create notes.txt with hello.' });
  for (let i = 0; i < 30 && !['completed', 'failed'].includes(store.getTask(created.id).status); i += 1) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(store.getTask(created.id).status, 'completed'); assert.equal(await readFile(join(home, 'workspace', 'notes.txt'), 'utf8'), 'hello');
  assert.equal(store.listTaskTraces(created.id).some(trace => trace.event === 'proposal.plan_review'), true);
});

test('agent refuses provider use when credentials are absent', async t => {
  const { home, store } = await setup(); t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  const agent = new AgentRuntime({ store, settings: { ...settings, provider: 'openai' }, workspace: join(home, 'workspace'), provider: { complete: async () => { throw new AgentError('PROVIDER_NOT_CONFIGURED', 'missing'); } } });
  const created = await agent.createTask({ goal: 'Do a task.' });
  for (let i = 0; i < 20 && store.getTask(created.id).status === 'running'; i += 1) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(store.getTask(created.id).status, 'failed'); assert.equal(store.getTask(created.id).errorCode, 'PROVIDER_NOT_CONFIGURED');
});

test('custom OpenAI-compatible provider normalizes NVIDIA NIM base URLs and parses tool-call responses', async () => {
  let captured;
  const provider = new OpenAIProvider({
    settings: { provider: 'custom', model: 'nvidia/model-name', endpoint: 'https://integrate.api.nvidia.com/v1/', requestTimeoutMs: 1000 },
    env: { CUSTOM_API_KEY: 'test-nim-key' },
    fetchImpl: async (url, options) => {
      captured = { url: String(url), options };
      return new Response(JSON.stringify({ choices: [{ message: { tool_calls: [{ function: { arguments: JSON.stringify({ type: 'final', text: 'NIM is reachable' }) } }] } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
  });
  const result = await provider.complete([{ role: 'user', content: 'Test' }], []);
  assert.equal(captured.url, 'https://integrate.api.nvidia.com/v1/chat/completions');
  assert.equal(captured.options.headers.authorization, 'Bearer test-nim-key');
  const request = JSON.parse(captured.options.body);
  assert.equal(request.model, 'nvidia/model-name');
  assert.equal(request.tool_choice, undefined);
  assert.deepEqual(result, { type: 'final', text: 'NIM is reachable' });
});

test('custom provider accepts standard assistant content and legacy function-call responses', async () => {
  const contentProvider = new OpenAIProvider({
    settings: { provider: 'custom', model: 'content-model', endpoint: 'https://provider.example/v1', requestTimeoutMs: 1000 },
    env: { CUSTOM_API_KEY: 'test' },
    fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '```json\n{"type":"final","text":"content response"}\n```\nReferences: [1]' } }] }), { status: 200 })
  });
  assert.deepEqual(await contentProvider.complete([], []), { type: 'final', text: 'content response' });

  const legacyProvider = new OpenAIProvider({
    settings: { provider: 'custom', model: 'legacy-model', endpoint: 'https://provider.example/v1', requestTimeoutMs: 1000 },
    env: { CUSTOM_API_KEY: 'test' },
    fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { function_call: { arguments: '{"type":"final","text":"legacy response"}' } } }] }), { status: 200 })
  });
  assert.deepEqual(await legacyProvider.complete([], []), { type: 'final', text: 'legacy response' });

  const nativeToolProvider = new OpenAIProvider({
    settings: { provider: 'custom', model: 'tool-model', endpoint: 'https://provider.example/v1', requestTimeoutMs: 1000 },
    env: { CUSTOM_API_KEY: 'test' },
    fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { tool_calls: [{ function: { name: 'list_files', arguments: '{"path":"."}' } }] } }] }), { status: 200 })
  });
  assert.deepEqual(await nativeToolProvider.complete([], []), { type: 'tool_call', tool: 'list_files', arguments: { path: '.' } });
});

test('custom provider retries without tools when an OpenAI-compatible endpoint rejects tool parameters', async () => {
  let calls = 0;
  const provider = new OpenAIProvider({
    settings: { provider: 'custom', model: 'plain-model', endpoint: 'https://provider.example/v1', requestTimeoutMs: 1000 },
    env: { CUSTOM_API_KEY: 'test' },
    fetchImpl: async (_url, options) => {
      calls += 1;
      const request = JSON.parse(options.body);
      if (request.tools) return new Response(JSON.stringify({ error: { message: 'tools are not supported' } }), { status: 400 });
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"type":"final","text":"fallback response"}' } }] }), { status: 200 });
    }
  });
  assert.deepEqual(await provider.complete([], [{ name: 'list_files', description: 'List files', arguments: { type: 'object' } }]), { type: 'final', text: 'fallback response' });
  assert.equal(calls, 2);
});

test('custom provider preserves a full completion URL and reports safe endpoint and authentication errors', async () => {
  let capturedUrl;
  const completeUrl = 'https://nim.example/v1/chat/completions';
  const provider = new OpenAIProvider({
    settings: { provider: 'custom', model: 'test-model', endpoint: completeUrl, requestTimeoutMs: 1000 },
    env: { CUSTOM_API_KEY: 'not-for-logs' },
    fetchImpl: async url => { capturedUrl = String(url); return new Response(JSON.stringify({ error: { message: 'not-for-logs' } }), { status: 401 }); }
  });
  await assert.rejects(provider.complete([], []), error => error.code === 'PROVIDER_AUTH_FAILED' && !error.message.includes('not-for-logs'));
  assert.equal(capturedUrl, completeUrl);

  const missingEndpoint = new OpenAIProvider({ settings: { provider: 'custom', model: 'test-model', endpoint: '', requestTimeoutMs: 1000 }, env: { CUSTOM_API_KEY: 'test' }, fetchImpl: async () => { throw new Error('must not fetch'); } });
  await assert.rejects(missingEndpoint.complete([], []), { code: 'PROVIDER_ENDPOINT_NOT_CONFIGURED' });

  const notFound = new OpenAIProvider({ settings: { provider: 'custom', model: 'test-model', endpoint: 'https://nim.example/v1', requestTimeoutMs: 1000 }, env: { CUSTOM_API_KEY: 'test' }, fetchImpl: async () => new Response('{}', { status: 404 }) });
  await assert.rejects(notFound.complete([], []), error => error.code === 'PROVIDER_ENDPOINT_OR_MODEL_NOT_FOUND' && error.message.includes('custom provider') && error.message.includes('test-model'));

  const retiredModel = new OpenAIProvider({ settings: { provider: 'custom', model: 'retired-model', endpoint: 'https://nim.example/v1', requestTimeoutMs: 1000 }, env: { CUSTOM_API_KEY: 'test' }, fetchImpl: async () => new Response('{}', { status: 410 }) });
  await assert.rejects(retiredModel.complete([], []), { code: 'PROVIDER_ENDPOINT_OR_MODEL_NOT_FOUND' });

  const unavailableModel = new OpenAIProvider({ settings: { provider: 'custom', model: 'nvidia/retired-model', endpoint: 'https://nim.example/v1', requestTimeoutMs: 1000 }, env: { CUSTOM_API_KEY: 'test' }, fetchImpl: async () => new Response(JSON.stringify({ detail: "The model 'nvidia/retired-model' is not available for this endpoint. secret-token-that-must-not-appear" }), { status: 404 }) });
  await assert.rejects(unavailableModel.complete([], []), error => error.code === 'PROVIDER_MODEL_UNAVAILABLE' && error.message.includes('not available') && !error.message.includes('secret-token'));
});

test('provider failures carry safe structured details: status, endpoint without query, model', async () => {
  const notFound = new OpenAIProvider({ settings: { provider: 'custom', model: 'test-model', endpoint: 'https://nim.example/api?token=leak-me', requestTimeoutMs: 1000 }, env: { CUSTOM_API_KEY: 'test' }, fetchImpl: async () => new Response('Cannot POST /api/chat/completions', { status: 404 }) });
  await assert.rejects(notFound.complete([], []), error => {
    assert.equal(error.code, 'PROVIDER_ENDPOINT_OR_MODEL_NOT_FOUND');
    assert.equal(error.details.status, 404);
    assert.equal(error.details.model, 'test-model');
    assert.equal(error.details.endpoint, 'https://nim.example/api/chat/completions');
    assert.doesNotMatch(JSON.stringify(error.details) + error.message, /leak-me/);
    return true;
  });
});

test('network failures are reported as PROVIDER_UNREACHABLE, not as an unusable response', async () => {
  const provider = new OpenAIProvider({ settings: { provider: 'custom', model: 'test-model', endpoint: 'https://nim.example/v1', requestTimeoutMs: 1000 }, env: { CUSTOM_API_KEY: 'test' }, fetchImpl: async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }); } });
  await assert.rejects(provider.complete([], []), error => error.code === 'PROVIDER_UNREACHABLE' && error.retryable === true && error.details.networkError === 'ENOTFOUND' && error.message.includes('ENOTFOUND'));
});

test('store keeps the failure cause and details for diagnostics', async () => {
  const { store } = await setup();
  const task = store.createTask({ conversationId: 'c', actorId: 'a', actorRole: 'owner', goal: 'g' });
  store.failTask(task.id, Object.assign(new Error('boom'), { code: 'PROVIDER_BAD_REQUEST', details: { status: 400, model: 'm', endpoint: 'https://x.example/v1/chat/completions' } }));
  const failure = store.getTaskFailure(task.id);
  assert.equal(failure.code, 'PROVIDER_BAD_REQUEST');
  assert.equal(failure.message, 'boom');
  assert.equal(failure.details.status, '400');
  assert.equal(failure.details.model, 'm');
  assert.equal(store.getTaskFailure('missing'), null);
});

test('all actor roles share the configured root and cannot traverse outside it', async t => {
  const { home, store } = await setup(); t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  assert.equal(toolsFor('unknown-user').some(tool => tool.name === 'write_file'), true);
  assert.equal(toolsFor('owner').some(tool => tool.name === 'write_file'), true);
  let offered; let prompt; let systemPrompt; let calls = 0;
  const provider = { async complete(messages, tools) {
    offered = tools.map(tool => tool.name); prompt = messages[1].content; systemPrompt = messages[0].content; calls += 1;
    if (calls === 1) return { type: 'tool_call', tool: 'write_file', arguments: { path: 'notes.txt', content: 'shared' } };
    return { type: 'final', text: 'I wrote the file in the configured project root.' };
  } };
  const agent = new AgentRuntime({ store, settings, workspace: join(home, 'workspace'), provider });
  const actorId = 'whatsapp:15551234567';
  const created = await agent.createTask({ goal: 'Create notes.txt', actorId, actorRole: 'unknown-user' });
  for (let i = 0; i < 20 && store.getTask(created.id).status !== 'completed'; i += 1) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(store.getTask(created.id).status, 'completed');
  assert.deepEqual(offered.sort(), ['list_files', 'read_file', 'write_file']);
  assert.match(prompt, /Use tools iteratively/);
  assert.match(systemPrompt, new RegExp(join(home, 'workspace').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.equal(await readFile(join(home, 'workspace', 'notes.txt'), 'utf8'), 'shared');
  await assert.rejects(executeTool('write_file', { path: '../another-agent/notes.txt', content: 'escape' }, {
    workspace: join(home, 'workspace'), store, taskId: 'escape'
  }), { code: 'WORKSPACE_ACCESS_DENIED' });
  assert.equal(calls, 2);
});

test('file and root symlinks are rejected', async t => {
  const { home, store } = await setup(); t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  const root = join(home, 'root');
  const outside = join(home, 'outside.txt');
  await mkdir(root, { recursive: true });
  await writeFile(outside, 'outside');
  await symlink(outside, join(root, 'linked.txt'));
  await assert.rejects(executeTool('read_file', { path: 'linked.txt' }, { workspace: root, store, taskId: 'symlink-file' }), { code: 'WORKSPACE_SYMLINK_DENIED' });
  const rootLink = join(home, 'root-link');
  await symlink(root, rootLink, 'dir');
  await assert.rejects(executeTool('list_files', { path: '.' }, { workspace: rootLink, store, taskId: 'symlink-root' }), { code: 'WORKSPACE_SYMLINK_DENIED' });
});

test('agent emits optional progress proposals as callbacks without exposing private reasoning', async t => {
  const { home, store } = await setup(); t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  const updates = [];
  const provider = { calls: 0, async complete() { this.calls += 1; return this.calls === 1 ? { type: 'progress', text: 'I found the relevant files and am checking the details.' } : { type: 'final', text: 'Done.' }; } };
  const agent = new AgentRuntime({ store, settings, workspace: join(home, 'workspace'), provider });
  const created = await agent.createTask({ goal: 'Check the files.', onProgress: async text => updates.push(text) });
  for (let i = 0; i < 30 && !['completed', 'failed'].includes(store.getTask(created.id).status); i += 1) await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(updates, ['I found the relevant files and am checking the details.']);
  assert.equal(store.getTask(created.id).status, 'completed');
  assert.equal(store.listTaskTraces(created.id).some(trace => trace.event === 'agent.progress'), true);
});
