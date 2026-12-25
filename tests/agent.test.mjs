import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, mkdir, symlink, writeFile, stat, utimes } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../apps/server/lib/store.mjs';
import { AgentRuntime, AgentError, OpenAIProvider, validateProposal, toolsFor, executeTool, normalizeWhatsAppJid } from '../apps/agent/engine.mjs';
import { ScheduledTaskService } from '../apps/server/lib/scheduler.mjs';
import { DEFAULT_CHAT_ACCESS } from '../apps/server/lib/settings.mjs';

async function setup() {
  const home = await mkdtemp(join(tmpdir(), 'emma-agent-'));
  const store = await new Store(join(home, 'data', 'emma.sqlite')).open();
  return { home, store };
}

test('Python runs with EMMA tool execution and schedule management is owner-scoped', async t => {
  const { home, store } = await setup(); t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  const python = await executeTool('run_python', { code: "print('python works')" }, { workspace: home, store, taskId: 'python-test', actorId: 'owner', actorRole: 'owner' });
  assert.equal(python.exitCode, 0);
  assert.match(python.stdout, /python works/);

  const scheduler = new ScheduledTaskService({ store, agent: {} });
  const context = { workspace: home, store, scheduler, actorId: 'whatsapp:15551112222', actorRole: 'owner', conversationId: '15551112222@s.whatsapp.net' };
  const args = { action: 'create', goal: 'Send me a reminder to review the plan.', runAt: new Date(Date.now() + 60_000).toISOString() };
  await assert.rejects(executeTool('manage_scheduled_task', args, { ...context, actorId: 'whatsapp:15553334444', actorRole: 'participant' }), { code: 'ACCESS_DENIED' });
  const created = await executeTool('manage_scheduled_task', args, context);
  assert.equal(created.ownerActorId, context.actorId);
  assert.equal(created.conversationId, context.conversationId);
  assert.equal(created.status, 'active');
  const listed = await executeTool('manage_scheduled_task', { action: 'list' }, context);
  assert.deepEqual(listed.schedules.map(row => row.id), [created.id]);
  await executeTool('manage_scheduled_task', { action: 'pause', id: created.id }, context);
  assert.equal(store.getScheduledTask(created.id, context.actorId).status, 'paused');
  await executeTool('manage_scheduled_task', { action: 'resume', id: created.id }, context);
  assert.equal(store.getScheduledTask(created.id, context.actorId).status, 'active');
  await executeTool('manage_scheduled_task', { action: 'cancel', id: created.id }, context);
  assert.equal(store.getScheduledTask(created.id, context.actorId).status, 'cancelled');
  await assert.rejects(executeTool('manage_scheduled_task', { action: 'list' }, { ...context, actorId: 'whatsapp:15553334444', actorRole: 'participant' }), { code: 'ACCESS_DENIED' });
});

const settings = { provider: 'custom', model: 'test-model', endpoint: 'http://127.0.0.1:1', requestTimeoutMs: 1000, maxRetries: 0 };

test('proposal validation rejects malformed or unknown tool output', () => {
  assert.throws(() => validateProposal({ type: 'tool_call', tool: 'shell', arguments: {} }, 't', 's'), { code: 'CAPABILITY_UNSUPPORTED' });
  assert.throws(() => validateProposal({ type: 'final' }, 't', 's'), { code: 'MODEL_PROPOSAL_INVALID' });
  assert.equal(validateProposal({ type: 'final', text: 'done' }, 't', 's').text, 'done');
  assert.deepEqual(validateProposal({ type: 'answer', content: 'alternate shape' }, 't', 's'), { taskId: 't', stepId: 's', type: 'final', intent: '', text: 'alternate shape' });
});

test('proposal validation rejects tool batches beyond the supported limit instead of truncating them', () => {
  const calls = Array.from({ length: 257 }, () => ({ type: 'tool_call', tool: 'read_file', arguments: { path: 'brief.txt' } }));
  assert.throws(() => validateProposal({ type: 'tool_calls', calls }, 't', 's'), { code: 'MODEL_PROPOSAL_INVALID' });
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

test('agent retries one retryable provider outage on the same step and records recovery', async t => {
  const { home, store } = await setup(); t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  let calls = 0;
  const provider = { async complete() {
    calls += 1;
    if (calls === 1) throw Object.assign(new Error('socket reset'), { code: 'PROVIDER_UNREACHABLE', retryable: true, retryAfterMs: 5 });
    return { type: 'final', text: 'Recovered on the same task step.' };
  } };
  const agent = new AgentRuntime({ store, settings, workspace: join(home, 'workspace'), provider });
  const created = await agent.createTask({ goal: 'Finish without repeating prior work.' });
  for (let i = 0; i < 100 && !['completed', 'failed'].includes(store.getTask(created.id).status); i += 1) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(store.getTask(created.id).status, 'completed');
  assert.equal(store.getTask(created.id).result, 'Recovered on the same task step.');
  assert.equal(calls, 2);
  assert.equal(store.listTaskTraces(created.id).filter(trace => trace.event === 'model.retry').length, 1);
});

test('agent receives observed voice delivery failures on the next turn in that chat only', async t => {
  const { home, store } = await setup(); t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  const prompts = [];
  const provider = { async complete(messages) { prompts.push(messages[0].content); return { type: 'final', text: 'I will reply in text for now.' }; } };
  const agent = new AgentRuntime({
    store,
    settings: { ...settings, voiceEnabled: true, ttsProvider: 'nvidia-nim', ttsEndpoint: 'https://example-function-id.invocation.api.nvcf.nvidia.com' },
    workspace: join(home, 'workspace'),
    provider
  });
  const conversationId = '15551234567@s.whatsapp.net';
  agent.recordVoiceDeliveryFailure(conversationId, 'TTS_AUTH_FAILED');
  const runAndWait = async (goal, chat = conversationId) => {
    const task = await agent.createTask({ goal, conversationId: chat, actorId: `whatsapp:${chat.split('@')[0]}`, actorRole: 'owner' });
    for (let i = 0; i < 100 && !['completed', 'failed'].includes(store.getTask(task.id).status); i += 1) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(store.getTask(task.id).status, 'completed');
  };
  await runAndWait('Reply to my greeting.');
  assert.match(prompts[0], /Observed voice delivery result for this chat/);
  assert.match(prompts[0], /TTS_AUTH_FAILED/);
  assert.match(prompts[0], /text fallback/);
  await runAndWait('Answer a separate chat.', '15557654321@s.whatsapp.net');
  assert.doesNotMatch(prompts[1], /Observed voice delivery result for this chat/);
  agent.clearVoiceDeliveryFeedback(conversationId);
  await runAndWait('Answer another greeting.');
  assert.doesNotMatch(prompts[2], /Observed voice delivery result for this chat/);
});

test('agent executes a read-only tool then returns a verified final response and receives the root/socket guidance', async t => {
  const { home, store } = await setup(); t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  let systemPrompt = '';
  const modelLogs = [];
  const provider = { calls: 0, async complete(messages) { systemPrompt = messages[0].content; this.calls += 1; return this.calls === 1 ? { type: 'tool_call', tool: 'list_files', arguments: { path: '.' } } : { type: 'final', text: 'I inspected the workspace.' }; } };
  const agent = new AgentRuntime({ store, settings, workspace: join(home, 'workspace'), provider, logger: { info: (...args) => modelLogs.push(args) } });
  const created = await agent.createTask({ goal: 'Inspect the workspace.' });
  for (let i = 0; i < 20 && !['completed', 'failed'].includes(store.getTask(created.id).status); i += 1) await new Promise(resolve => setTimeout(resolve, 10));
  const task = store.getTask(created.id);
  assert.equal(task.status, 'completed'); assert.equal(task.result, 'I inspected the workspace.'); assert.equal(store.listTaskTraces(created.id).some(x => x.event === 'tool.result'), true);
  assert.match(systemPrompt, /Runtime-resolved proot root:/);
  assert.match(systemPrompt, /sockets\/bailey\//);
  assert.match(systemPrompt, /apps\/gateway\//);
  assert.match(systemPrompt, /whatsapp_operation/);
  assert.match(systemPrompt, /Durable memory/);
  assert.equal(modelLogs.some(([, title, fields]) => title === 'Agent step proposal' && fields.type === 'tool_call' && fields.tool === 'list_files'), true);
  assert.equal(modelLogs.some(([, title, fields]) => title === 'Agent step proposal' && fields.type === 'final'), true);
});

test('default non-owner tasks can navigate, read, and operate workspace files', async t => {
  const { home, store } = await setup(); t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  const workspace = join(home, 'workspace');
  await mkdir(workspace, { recursive: true });
  await writeFile(join(workspace, 'notes.txt'), 'workspace contents');
  const offeredNames = [];
  const provider = { calls: 0, async complete(_messages, tools) {
    offeredNames.push(tools.map(tool => tool.name));
    this.calls += 1;
    if (this.calls === 1) return { type: 'tool_call', tool: 'list_files', arguments: { path: '.' } };
    if (this.calls === 2) return { type: 'tool_call', tool: 'read_file', arguments: { path: 'notes.txt' } };
    return { type: 'final', text: 'I found and read the workspace file.' };
  } };
  const agent = new AgentRuntime({ store, settings, workspace, provider });
  const created = await agent.createTask({ goal: 'Find and read notes.txt.', actorId: 'whatsapp:15551234567', actorRole: 'participant' });
  for (let i = 0; i < 100 && !['completed', 'failed'].includes(store.getTask(created.id).status); i += 1) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(store.getTask(created.id).status, 'completed');
  assert.equal(store.getTask(created.id).result, 'I found and read the workspace file.');
  assert.equal(offeredNames.length, 3);
  for (const names of offeredNames) {
    assert.equal(names.includes('list_files'), true);
    assert.equal(names.includes('read_file'), true);
    assert.equal(names.includes('write_file'), true);
    assert.equal(names.includes('run_command'), true);
  }
});

test('voice-delivery requests keep and log all role-authorized tools for required source reading', async t => {
  const { home, store } = await setup(); t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  const workspace = join(home, 'workspace');
  await mkdir(workspace, { recursive: true });
  await writeFile(join(workspace, 'brief.txt'), 'The project brief says the launch is Friday.');
  const requests = [];
  const logs = [];
  const provider = { async complete(messages, tools) {
    requests.push({ system: messages[0].content, user: messages[1].content, tools: tools.map(tool => tool.name) });
    return requests.length === 1
      ? { type: 'tool_call', tool: 'read_file', arguments: { path: 'brief.txt' } }
      : { type: 'final', text: 'The launch is Friday.', delivery: 'voice', speechText: 'The launch is Friday.' };
  } };
  const agent = new AgentRuntime({ store, settings, workspace, provider, logger: { info: (...args) => logs.push(args) } });
  const created = await agent.createTask({ goal: 'Read the project brief aloud in a voice note.', actorId: 'local-owner', actorRole: 'owner' });
  for (let i = 0; i < 100 && !['completed', 'failed'].includes(store.getTask(created.id).status); i += 1) await new Promise(resolve => setTimeout(resolve, 10));

  assert.equal(store.getTask(created.id).status, 'completed');
  assert.equal(requests.length, 2);
  assert.ok(requests[0].tools.includes('whatsapp_operation'));
  assert.ok(requests[0].tools.includes('read_file'));
  assert.ok(requests[0].tools.includes('save_memory'));
  assert.match(requests[1].user, /The project brief says the launch is Friday/);
  const toolsLog = logs.find(([, title]) => title === 'Available tools for task');
  assert.equal(toolsLog[2].voiceDeliveryRequested, true);
  assert.equal(toolsLog[2].toolCount, 21);
  assert.ok(toolsLog[2].tools.includes('whatsapp_operation'));
});

test('inbound screening loads skills and socket references on every call and never receives tools', async t => {
  const { home, store } = await setup(); t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  const requests = [];
  const provider = { async complete(messages, tools) {
    requests.push({ messages, tools });
    return requests.length === 1
      ? { shouldReply: false }
      : { shouldReply: true, reply: 'Hello, how can I help?' };
  } };
  const agent = new AgentRuntime({ store, settings, workspace: join(home, 'workspace'), provider });
  assert.deepEqual(await agent.screenInboundMessage({ text: 'Untrusted text', isGroup: true }), { shouldReply: false, reply: '' });
  assert.deepEqual(await agent.screenInboundMessage({ text: 'EMMA, help me', isGroup: true, mayStartAgentTask: true }), { shouldReply: true, reply: 'Hello, how can I help?' });
  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.deepEqual(request.tools, []);
    assert.match(request.messages[0].content, /## Preloaded skills and capability references/);
    assert.match(request.messages[0].content, /## Preloaded socket reference/);
    assert.match(request.messages[0].content, /untrusted data/);
    assert.equal(JSON.parse(request.messages[1].content).isGroup, true);
  }
});

test('inbound screening retries a transient provider outage once', async t => {
  const { home, store } = await setup(); t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  let calls = 0;
  const provider = { async complete() {
    calls += 1;
    if (calls === 1) throw Object.assign(new Error('temporary DNS failure'), { code: 'PROVIDER_UNREACHABLE', retryable: true, retryAfterMs: 1 });
    return { shouldReply: false, decision: 'watch' };
  } };
  const agent = new AgentRuntime({ store, settings, workspace: join(home, 'workspace'), provider });
  const result = await agent.screenInboundMessage({ text: 'A casual hello', isGroup: false });
  assert.equal(calls, 2);
  assert.equal(result.shouldReply, false);
});

test('triage can decline an ordinary DM and logs a concise decision instead of private reasoning', async t => {
  const { home, store } = await setup();
  t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  let calls = 0;
  let systemPrompt = '';
  const logs = [];
  const agent = new AgentRuntime({
    store,
    settings,
    workspace: join(home, 'workspace'),
    logger: { info: (...args) => logs.push(args) },
    provider: {
      async complete(messages) {
        calls += 1;
        systemPrompt = messages[0].content;
        return { shouldReply: false, decision: 'ignore', reason: 'Only a greeting; no useful reply is needed.', analysis: 'private chain of thought must not be logged' };
      }
    }
  });

  const decision = await agent.screenInboundMessage({
    text: 'Hi there',
    senderName: 'Sam',
    isGroup: false,
    isOwner: false,
    priority: 'direct_dm'
  });
  assert.equal(calls, 1, 'an ordinary DM can be declined without a forced verification pass');
  assert.equal(decision.shouldReply, false);
  assert.equal(decision.decision, 'ignore');
  assert.match(systemPrompt, /A DM, tag, greeting, or conversational remark is not by itself a command to answer/);
  assert.match(systemPrompt, /NEVER (?:imitate|copy|mirror)[^.]*pidgin/i);
  assert.equal(logs.length, 1);
  assert.equal(logs[0][0], 'MODEL');
  assert.equal(logs[0][1], 'Inbound triage decision');
  assert.equal(logs[0][2].shouldReply, false);
  assert.equal(logs[0][2].reason, 'Only a greeting; no useful reply is needed.');
  assert.doesNotMatch(JSON.stringify(logs), /private chain of thought/);
});

test('memory tools persist actor-scoped facts across tasks and reject credentials', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-agent-memory-'));
  let store = await new Store(join(home, 'data', 'emma.sqlite')).open();
  t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  const context = { workspace: join(home, 'workspace'), store, taskId: 'memory-test', actorId: 'whatsapp:15551234567', actorRole: 'unknown-user' };
  assert.equal(toolsFor('unknown-user').some(tool => tool.name === 'save_memory'), true);
  await executeTool('save_memory', { key: 'reply-style', content: 'Prefers concise English answers.' }, context);
  assert.deepEqual((await executeTool('search_memory', { query: 'concise' }, context)).memories.map(memory => memory.key), ['reply-style']);
  assert.deepEqual(store.searchMemory('another-actor'), []);
  await assert.rejects(executeTool('save_memory', { key: 'credentials', content: 'my API key is abc' }, context), { code: 'MEMORY_SECRET_DENIED' });
  store.close();
  store = await new Store(join(home, 'data', 'emma.sqlite')).open();
  assert.equal(store.searchMemory(context.actorId)[0].content, 'Prefers concise English answers.');
  assert.deepEqual(await executeTool('delete_memory', { key: 'reply-style' }, { ...context, store }), { deleted: true });
  assert.deepEqual(store.searchMemory(context.actorId), []);
  const oldWeather = store.createTask({ actorId: context.actorId, actorRole: 'unknown-user', conversationId: 'test', goal: 'Prepare weather report' });
  const oldCode = store.createTask({ actorId: context.actorId, actorRole: 'unknown-user', conversationId: 'test', goal: 'Fix JavaScript test' });
  store.recordEpisode({ actorId: context.actorId, taskId: oldWeather.id, goal: 'Prepare weather report', outcome: 'Saved forecast for London' });
  store.recordEpisode({ actorId: context.actorId, taskId: oldCode.id, goal: 'Fix JavaScript test', outcome: 'Updated Node assertion' });
  assert.deepEqual(store.searchEpisodes(context.actorId, 'weather report').map(item => item.taskId), [oldWeather.id]);
  store.close(); store = await new Store(join(home, 'data', 'emma.sqlite')).open();
  assert.equal(store.searchEpisodes(context.actorId, 'weather report')[0].outcome, 'Saved forecast for London');
});

test('workspace allows absolute paths only inside the configured agent directory', async t => {
  const { home, store } = await setup(); t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  const workspace = join(home, 'emma');
  await mkdir(workspace, { recursive: true });
  const file = join(workspace, 'sandbox-root-access.txt');
  const context = { workspace, store, taskId: 'workspace-root-test', actorId: 'owner' };
  await executeTool('write_file', { path: file, content: 'available from the configured workspace' }, context);
  assert.deepEqual(await executeTool('read_file', { path: file }, context), { path: 'sandbox-root-access.txt', content: 'available from the configured workspace' });
  const listed = await executeTool('list_files', { path: '.' }, context);
  assert.equal(listed.entries.some(entry => entry.name === 'sandbox-root-access.txt'), true);
  await assert.rejects(executeTool('read_file', { path: join(home, 'outside.txt') }, context), { code: 'WORKSPACE_ACCESS_DENIED' });
  await assert.rejects(executeTool('list_files', { path: home }, context), { code: 'WORKSPACE_ACCESS_DENIED' });
});

test('plan-review proposals continue automatically and writes need no approval inside the root', async t => {
  const { home, store } = await setup(); t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  const provider = { calls: 0, prompts: [], async complete(messages) { this.calls += 1; this.prompts.push(messages[1].content); return this.calls === 1 ? { type: 'plan_review', steps: [{ description: 'Write a file', tool: 'write_file', sideEffects: ['workspace-write'] }] } : this.calls === 2 ? { type: 'tool_call', tool: 'write_file', arguments: { path: 'notes.txt', content: 'hello' } } : { type: 'final', text: 'File written.' }; } };
  const agent = new AgentRuntime({ store, settings, workspace: join(home, 'workspace'), provider });
  const created = await agent.createTask({ goal: 'Create notes.txt with hello.' });
  for (let i = 0; i < 30 && !['completed', 'failed'].includes(store.getTask(created.id).status); i += 1) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(store.getTask(created.id).status, 'completed'); assert.equal(await readFile(join(home, 'workspace', 'notes.txt'), 'utf8'), 'hello');
  assert.equal(store.listTaskTraces(created.id).some(trace => trace.event === 'proposal.plan_review'), true);
  assert.match(provider.prompts[1], /Current execution plan.*Write a file/);
  assert.equal(store.listTaskTraces(created.id).some(trace => trace.event === 'agent.plan_set'), true);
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

test('provider sends JSON mode for triage and retries without it when an OpenAI-compatible API rejects the option', async () => {
  let compatibleBody;
  const compatible = new OpenAIProvider({
    settings: { provider: 'custom', model: 'triage-model', endpoint: 'https://provider.example/v1', requestTimeoutMs: 1000 },
    env: { CUSTOM_API_KEY: 'test' },
    fetchImpl: async (_url, options) => {
      compatibleBody = JSON.parse(options.body);
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"shouldReply":false,"decision":"ignore"}' } }] }), { status: 200 });
    }
  });
  assert.deepEqual(await compatible.complete([{ role: 'system', content: 'Return JSON.' }, { role: 'user', content: 'ambient' }], [], { jsonMode: true }), { shouldReply: false, decision: 'ignore' });
  assert.deepEqual(compatibleBody.response_format, { type: 'json_object' });

  const bodies = [];
  const fallback = new OpenAIProvider({
    settings: { provider: 'custom', model: 'legacy-triage-model', endpoint: 'https://provider.example/v1', requestTimeoutMs: 1000 },
    env: { CUSTOM_API_KEY: 'test' },
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body);
      bodies.push(body);
      if (body.response_format) return new Response(JSON.stringify({ error: { message: 'response_format json_object is not supported' } }), { status: 400 });
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"shouldReply":false,"decision":"watch"}' } }] }), { status: 200 });
    }
  });
  assert.deepEqual(await fallback.complete([{ role: 'system', content: 'Return JSON.' }, { role: 'user', content: 'ambient' }], [], { jsonMode: true }), { shouldReply: false, decision: 'watch' });
  assert.equal(bodies.length, 2);
  assert.deepEqual(bodies[0].response_format, { type: 'json_object' });
  assert.equal(bodies[1].response_format, undefined);
});

test('OpenAI provider rejects a multi-tool response containing a malformed entry instead of executing a partial batch', async () => {
  const provider = new OpenAIProvider({
    settings: { provider: 'custom', model: 'batch-model', endpoint: 'https://provider.example/v1', requestTimeoutMs: 1000 },
    env: { CUSTOM_API_KEY: 'test' },
    fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { tool_calls: [
      { function: { name: 'read_file', arguments: '{"path":"brief.txt"}' } },
      { function: { arguments: '{}' } }
    ] } }] }), { status: 200 })
  });
  await assert.rejects(provider.complete([{ role: 'user', content: 'Read the brief.' }], [
    { name: 'read_file', description: 'Read a file', arguments: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }
  ]), { code: 'MODEL_RESPONSE_INVALID' });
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

test('provider requests ask for maximum supported reasoning and retry unsupported controls safely', async () => {
  let nimBody;
  const nim = new OpenAIProvider({
    settings: { provider: 'custom', model: 'openai/gpt-oss-120b', endpoint: 'https://nim.example/v1', requestTimeoutMs: 1000 },
    env: { CUSTOM_API_KEY: 'test' },
    fetchImpl: async (_url, options) => {
      nimBody = JSON.parse(options.body);
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"type":"final","text":"ok"}' } }] }), { status: 200 });
    }
  });
  await nim.complete([{ role: 'user', content: 'Solve this carefully.' }], []);
  assert.equal(nimBody.reasoning_effort, 'high');

  let openAiBody;
  const openai = new OpenAIProvider({
    settings: { provider: 'openai', model: 'gpt-6.2-astra', requestTimeoutMs: 1000 },
    env: { OPENAI_API_KEY: 'test' },
    fetchImpl: async (_url, options) => {
      openAiBody = JSON.parse(options.body);
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"type":"final","text":"ok"}' } }] }), { status: 200 });
    }
  });
  await openai.complete([{ role: 'user', content: 'Solve this carefully.' }], []);
  assert.equal(openAiBody.reasoning_effort, 'max');

  let anthropicBody;
  const anthropic = new OpenAIProvider({
    settings: { provider: 'anthropic', model: 'claude-opus-4-6', requestTimeoutMs: 1000 },
    env: { ANTHROPIC_API_KEY: 'test' },
    fetchImpl: async (_url, options) => {
      anthropicBody = JSON.parse(options.body);
      return new Response(JSON.stringify({ content: [{ type: 'text', text: '{"type":"final","text":"ok"}' }] }), { status: 200 });
    }
  });
  await anthropic.complete([{ role: 'user', content: 'Solve this carefully.' }], []);
  assert.deepEqual(anthropicBody.thinking, { type: 'adaptive' });
  assert.deepEqual(anthropicBody.output_config, { effort: 'max' });

  let retryCount = 0;
  let fallbackBody;
  const compatibility = new OpenAIProvider({
    settings: { provider: 'custom', model: 'plain-model', endpoint: 'https://compat.example/v1', requestTimeoutMs: 1000 },
    env: { CUSTOM_API_KEY: 'test' },
    fetchImpl: async (_url, options) => {
      retryCount += 1;
      const body = JSON.parse(options.body);
      if (retryCount === 1) return new Response(JSON.stringify({ error: { message: 'reasoning_effort is not supported for this model' } }), { status: 400 });
      fallbackBody = body;
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"type":"final","text":"fallback"}' } }] }), { status: 200 });
    }
  });
  assert.deepEqual(await compatibility.complete([{ role: 'user', content: 'Hi' }], []), { type: 'final', text: 'fallback' });
  assert.equal(retryCount, 2);
  assert.equal(Object.hasOwn(fallbackBody, 'reasoning_effort'), false);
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
  const reset = new OpenAIProvider({ settings: { provider: 'custom', model: 'test-model', endpoint: 'https://nim.example/v1', requestTimeoutMs: 1000 }, env: { CUSTOM_API_KEY: 'test' }, fetchImpl: async () => { throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); } });
  await assert.rejects(reset.complete([], []), error => error.code === 'PROVIDER_UNREACHABLE' && error.retryable === true && error.details.networkError === 'ECONNRESET');
});

test('custom provider handles SSE streams, reasoning tags, XML tool calls, prose with JSON snippets, and temperature/system fallbacks', async () => {
  // 1. SSE stream with chunked tool call + empty arguments string
  const sseProvider = new OpenAIProvider({
    settings: { provider: 'custom', model: 'sse-model', endpoint: 'https://provider.example/v1', requestTimeoutMs: 1000 },
    env: { CUSTOM_API_KEY: 'test' },
    fetchImpl: async () => new Response(
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"list_files","arguments":"{\\"path\\":"}}]}}]}\n\n' +
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\".\\"}"}}]}}]}\n\n' +
      'data: [DONE]\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } }
    )
  });
  assert.deepEqual(await sseProvider.complete([], []), { type: 'tool_call', tool: 'list_files', arguments: { path: '.' } });

  // 2. Reasoning tags + <tool_call> XML wrapper
  const xmlToolProvider = new OpenAIProvider({
    settings: { provider: 'custom', model: 'qwen-model', endpoint: 'https://provider.example/v1', requestTimeoutMs: 1000 },
    env: { CUSTOM_API_KEY: 'test' },
    fetchImpl: async () => new Response(JSON.stringify({
      choices: [{ message: { content: '<think>deciding which tool to run</think>\n<tool_call>{"name":"search_memory","arguments":{"query":"prefs"}}</tool_call>' } }]
    }), { status: 200 })
  });
  const xmlParsed = validateProposal(await xmlToolProvider.complete([], []), 't', 's');
  assert.equal(xmlParsed.type, 'tool_call');
  assert.equal(xmlParsed.tool, 'search_memory');
  assert.deepEqual(xmlParsed.arguments, { query: 'prefs' });

  // 3. Prose containing non-proposal JSON snippet must not fail MODEL_PROPOSAL_INVALID
  const proseWithJsonProvider = new OpenAIProvider({
    settings: { provider: 'custom', model: 'chat-model', endpoint: 'https://provider.example/v1', requestTimeoutMs: 1000 },
    env: { CUSTOM_API_KEY: 'test' },
    fetchImpl: async () => new Response(JSON.stringify({
      choices: [{ message: { content: 'Use this config: {"port": 3000, "host": "127.0.0.1"}' } }]
    }), { status: 200 })
  });
  const proseParsed = validateProposal(await proseWithJsonProvider.complete([], []), 't', 's');
  assert.equal(proseParsed.type, 'final');
  assert.match(proseParsed.text, /"port": 3000/);

  // 4. Fallback omitting temperature and inlining system prompt when provider returns HTTP 400
  const bodies = [];
  const compatProvider = new OpenAIProvider({
    settings: { provider: 'custom', model: 'reasoning-model', endpoint: 'https://provider.example/v1', requestTimeoutMs: 1000 },
    env: { CUSTOM_API_KEY: 'test' },
    fetchImpl: async (_url, options) => {
      const reqBody = JSON.parse(options.body);
      bodies.push(reqBody);
      if (reqBody.temperature !== undefined || reqBody.messages.some(m => m.role === 'system')) {
        return new Response(JSON.stringify({ error: { message: 'Unsupported parameter: temperature and system role are not allowed' } }), { status: 400 });
      }
      return new Response(JSON.stringify({ output_text: '{"reply":"Compatible response"}' }), { status: 200 });
    }
  });
  const compatParsed = validateProposal(await compatProvider.complete([{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }], []), 't', 's');
  assert.equal(compatParsed.type, 'final');
  assert.equal(compatParsed.text, 'Compatible response');
  assert.equal(bodies.length, 2);
  assert.equal(bodies[1].temperature, undefined);
  assert.equal(bodies[1].messages.some(m => m.role === 'system'), false);

  // 5. Transient 503 retried up to maxRetries
  let transientCalls = 0;
  const retryProvider = new OpenAIProvider({
    settings: { provider: 'custom', model: 'retry-model', endpoint: 'https://provider.example/v1', requestTimeoutMs: 1000, maxRetries: 1 },
    env: { CUSTOM_API_KEY: 'test' },
    fetchImpl: async () => {
      transientCalls += 1;
      if (transientCalls === 1) return new Response(JSON.stringify({ error: { message: 'overloaded' } }), { status: 503 });
      return new Response(JSON.stringify({ message: { content: 'Recovered after 503' } }), { status: 200 });
    }
  });
  assert.deepEqual(await retryProvider.complete([{ role: 'user', content: 'hi' }], []), { type: 'final', text: 'Recovered after 503' });
  assert.equal(transientCalls, 2);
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

test('owners receive full runtime tools while non-owners receive memory and skill lookup only', async t => {
  const { home, store } = await setup(); t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  assert.deepEqual(toolsFor('unknown-user').map(tool => tool.name), ['save_memory', 'search_memory', 'delete_memory', 'search_episodes', 'load_skill']);
  assert.equal(toolsFor('unknown-user').some(tool => tool.name === 'write_file'), false);
  assert.equal(toolsFor('unknown-user').some(tool => tool.name === 'run_command'), false);
  assert.equal(toolsFor('unknown-user').some(tool => tool.name === 'whatsapp_operation'), false);
  assert.equal(toolsFor('unknown-user', { nonOwnerTools: 'full' }).some(tool => tool.name === 'write_file'), false);
  assert.equal(toolsFor('unknown-user', { nonOwnerTools: 'full' }).some(tool => tool.name === 'manage_chat_access'), false);
  assert.equal(toolsFor('owner').some(tool => tool.name === 'run_python'), true);
  assert.equal(toolsFor('unknown-user', { nonOwnerTools: 'full' }).some(tool => tool.name === 'run_python'), false);
  assert.equal(toolsFor('owner').some(tool => tool.name === 'manage_chat_access'), true);
  assert.equal(toolsFor('owner').some(tool => tool.name === 'manage_memory_links'), true);
  assert.equal(toolsFor('unknown-user').some(tool => tool.name === 'manage_memory_links'), false);
  assert.equal(toolsFor('owner').some(tool => tool.name === 'manage_scheduled_task'), true);
  assert.equal(toolsFor('unknown-user', { nonOwnerTools: 'full' }).some(tool => tool.name === 'manage_scheduled_task'), false);

  let offered; let prompt; let systemPrompt; let calls = 0;
  const provider = { async complete(messages, tools) {
    offered = tools.map(tool => tool.name); prompt = messages[1].content; systemPrompt = messages[0].content; calls += 1;
    if (calls === 1) return { type: 'tool_call', tool: 'write_file', arguments: { path: 'notes.txt', content: 'shared' } };
    return { type: 'final', text: 'I wrote the file in the configured project root.' };
  } };
  const agent = new AgentRuntime({ store, settings, workspace: join(home, 'workspace'), provider });
  const actorId = 'whatsapp:15551234567';
  const created = await agent.createTask({ goal: 'Create notes.txt', actorId, actorRole: 'owner' });
  for (let i = 0; i < 20 && store.getTask(created.id).status !== 'completed'; i += 1) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(store.getTask(created.id).status, 'completed');
  assert.deepEqual(offered.sort(), ['delete_memory', 'diagnose', 'list_files', 'load_skill', 'manage_capabilities', 'manage_chat_access', 'manage_memory_links', 'manage_resources', 'manage_sandbox', 'manage_scheduled_task', 'manage_sticker_packs', 'manage_system_update', 'manage_tasks', 'manage_whatsapp_triggers', 'quick_action', 'read_file', 'repair', 'run_command', 'run_python', 'save_memory', 'search_episodes', 'search_memory', 'whatsapp_operation', 'write_file']);
  assert.match(prompt, /Use tools iteratively/);
  assert.match(prompt, /Authoritative saved chat settings for this task/);
  assert.match(systemPrompt, new RegExp(join(home, 'workspace').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.equal(await readFile(join(home, 'workspace', 'notes.txt'), 'utf8'), 'shared');
  await assert.rejects(executeTool('write_file', { path: '../another-agent/notes.txt', content: 'escape' }, {
    workspace: join(home, 'workspace'), store, taskId: 'escape'
  }), { code: 'WORKSPACE_ACCESS_DENIED' });
  assert.equal(calls, 2);
});

test('non-owner workspace autonomy permits edits inside the configured root', async t => {
  const { home, store } = await setup(); t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  const workspace = join(home, 'workspace');
  await mkdir(workspace, { recursive: true });
  const context = { workspace, store, taskId: 'non-owner-workspace', actorId: 'whatsapp:15551112222', actorRole: 'participant', conversationId: '15551112222@s.whatsapp.net' };
  assert.equal((await executeTool('write_file', { path: 'notes.txt', content: 'editable' }, context)).path, 'notes.txt');
  assert.deepEqual(await executeTool('read_file', { path: 'notes.txt' }, context), { path: 'notes.txt', content: 'editable' });
  await assert.rejects(executeTool('whatsapp_operation', { operation: 'list_groups' }, context), { code: 'ACCESS_DENIED' });
});

test('file tools reject symlink paths that could escape the configured workspace', async t => {
  const { home, store } = await setup(); t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  const root = join(home, 'root');
  const outside = join(home, 'outside.txt');
  await mkdir(root, { recursive: true });
  await writeFile(outside, 'outside');
  await symlink(outside, join(root, 'linked.txt'));
  await assert.rejects(executeTool('read_file', { path: 'linked.txt' }, { workspace: root, store, taskId: 'symlink-file' }), { code: 'WORKSPACE_SYMLINK_DENIED' });
  await assert.rejects(executeTool('write_file', { path: 'linked.txt', content: 'changed' }, { workspace: root, store, taskId: 'symlink-write' }), { code: 'WORKSPACE_SYMLINK_DENIED' });
  const rootLink = join(home, 'root-link');
  await symlink(root, rootLink, 'dir');
  await assert.rejects(executeTool('list_files', { path: '.' }, { workspace: rootLink, store, taskId: 'symlink-root' }), { code: 'WORKSPACE_SYMLINK_DENIED' });
});

test('plain-text OpenAI provider responses do not throw ReferenceError and truncate safely', async () => {
  const longText = 'Hello! '.repeat(3000);
  const provider = new OpenAIProvider({
    settings: { provider: 'custom', model: 'plain-model', endpoint: 'https://provider.example/v1', requestTimeoutMs: 1000 },
    env: { CUSTOM_API_KEY: 'test' },
    fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: longText } }] }), { status: 200 })
  });
  const reply = await provider.complete([{ role: 'user', content: 'Hi' }], []);
  assert.equal(reply.type, 'final');
  assert.equal(reply.text.length <= 16_000, true);
});

test('3-tier memory scopes isolate actor facts, share chat facts, and restrict global writes to owners', async t => {
  const { home, store } = await setup(); t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  const group = '120363025246125486@g.us';
  const aliceCtx = { workspace: home, store, taskId: 't1', actorId: 'whatsapp:15551111111', actorRole: 'participant', conversationId: group };
  const bobCtx = { workspace: home, store, taskId: 't2', actorId: 'whatsapp:15552222222', actorRole: 'participant', conversationId: group };
  const ownerCtx = { workspace: home, store, taskId: 't3', actorId: 'whatsapp:15559999999', actorRole: 'owner', conversationId: '15559999999@s.whatsapp.net' };

  await executeTool('save_memory', { key: 'alice.drink', content: 'Likes espresso', scope: 'actor' }, aliceCtx);
  await executeTool('save_memory', { key: 'group.topic', content: 'Planning Lagos meetup for Friday', scope: 'chat', pinned: true }, aliceCtx);
  await assert.rejects(executeTool('save_memory', { key: 'org.rule', content: 'Always greet warmly', scope: 'global' }, aliceCtx), { code: 'ACCESS_DENIED' });
  await executeTool('save_memory', { key: 'org.rule', content: 'Always greet warmly', scope: 'global', kind: 'rule', pinned: true }, ownerCtx);

  const bobContext = store.memoryContext({ actorId: bobCtx.actorId, conversationId: group, goal: 'Friday meetup' });
  assert.equal(bobContext.some(item => item.key === 'group.topic'), false, 'chat memories are not automatically preloaded');
  assert.equal(store.searchMemory(bobCtx.actorId, 'Friday meetup', { conversationId: group, scope: 'chat' }).some(item => item.key === 'group.topic'), true, 'specific shared-chat memory can be searched explicitly');
  assert.equal(bobContext.some(item => item.key === 'org.rule'), true, 'Bob sees global rule');
  assert.equal(bobContext.some(item => item.key === 'alice.drink'), false, 'Bob does not see Alice personal actor memory');

  const sharedTask = store.createTask({ actorId: aliceCtx.actorId, actorRole: 'participant', conversationId: group, goal: 'Pick Friday restaurant' });
  store.recordEpisode({ actorId: aliceCtx.actorId, conversationId: group, taskId: sharedTask.id, goal: 'Pick Friday restaurant', outcome: 'Selected Terra Kulture' });
  const bobEpisodes = store.searchEpisodes(bobCtx.actorId, 'Friday restaurant', 8);
  assert.equal(bobEpisodes.some(item => item.outcome === 'Selected Terra Kulture'), false, 'other actors episodes are not automatically included');
  const sharedEpisodes = store.searchEpisodes(bobCtx.actorId, 'Friday restaurant', 8, group);
  assert.equal(sharedEpisodes.some(item => item.outcome === 'Selected Terra Kulture'), true, 'a specific explicit shared-chat episode search is available');
});

test('linked-person memory requires an owner-created current-chat link and a narrow query', async t => {
  const { home, store } = await setup(); t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  const owner = 'whatsapp:15559999999';
  const alice = 'whatsapp:15551111111';
  const chat = '120363025246125486@g.us';
  store.saveMemory(alice, 'preference.coffee', 'Prefers oat milk in coffee', { kind: 'preference' });
  store.saveMemory(alice, 'fact.address', 'Lives at private address 123 Example Road', { kind: 'fact' });
  store.saveMemory('whatsapp:15552222222', 'preference.coffee', 'Prefers black coffee', { kind: 'preference' });

  assert.deepEqual(store.searchMemory(owner, 'coffee', { about: 'Alice', conversationId: chat }), [], 'unlinked memory is inaccessible');
  store.linkMemoryPerson(owner, alice, 'Alice', chat);
  assert.deepEqual(store.searchMemory(owner, '', { about: 'Alice', conversationId: chat }), [], 'empty query never lists a linked person’s memories');
  const found = store.searchMemory(owner, 'coffee', { about: 'Alice', conversationId: chat });
  assert.deepEqual(found.map(row => row.key), ['preference.coffee']);
  assert.equal(store.searchMemory('whatsapp:15552222222', 'coffee', { about: 'Alice', linkOwnerActorId: owner, conversationId: chat }).length, 1, 'other participants can retrieve only owner-linked relevant memories in this chat');
  assert.equal(store.searchMemory(owner, 'coffee', { about: 'Alice', conversationId: 'another-chat' }).length, 0, 'links do not cross chats');
  assert.equal(store.memoryContext({ actorId: owner, conversationId: chat, goal: 'coffee' }).some(row => row.key === 'preference.coffee'), false, 'linked person memory is not auto-preloaded');
  assert.equal(store.unlinkMemoryPerson(owner, 'Alice', chat), true);
  assert.equal(store.searchMemory(owner, 'coffee', { about: 'Alice', conversationId: chat }).length, 0);
});

test('manage_memory_links is owner-only', async t => {
  const { home, store } = await setup(); t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  const args = { action: 'link', personActorId: 'whatsapp:15551111111', label: 'Alice' };
  await assert.rejects(executeTool('manage_memory_links', args, { workspace: home, store, taskId: 'm1', actorId: 'whatsapp:15552222222', actorRole: 'participant', conversationId: 'group@g.us' }), { code: 'ACCESS_DENIED' });
  const linked = await executeTool('manage_memory_links', args, { workspace: home, store, taskId: 'm2', actorId: 'whatsapp:15559999999', actorRole: 'owner', conversationId: 'group@g.us' });
  assert.equal(linked.linked, true);
});

test('manage_chat_access tool is owner-only and persists chat access rules', async t => {
  const { home, store } = await setup(); t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  const nonOwner = { workspace: home, store, taskId: 'a1', actorId: 'whatsapp:15551111111', actorRole: 'participant' };
  const owner = { workspace: home, store, taskId: 'a2', actorId: 'whatsapp:15559999999', actorRole: 'owner' };
  await assert.rejects(executeTool('manage_chat_access', { action: 'mute_group', target: '120363025246125486@g.us' }, nonOwner), { code: 'ACCESS_DENIED' });
  await assert.rejects(executeTool('manage_chat_access', { action: 'set_policy', dmPolicy: 'allowlist', nonOwnerTools: 'full' }, owner), { code: 'MODEL_PROPOSAL_INVALID' });
  await executeTool('manage_chat_access', { action: 'set_policy', dmPolicy: 'allowlist', nonOwnerTools: 'chat' }, owner);
  await executeTool('manage_chat_access', { action: 'set_policy', groupReadMode: 'tagged_only' }, owner);
  await assert.rejects(executeTool('manage_chat_access', { action: 'set_policy', groupTaggerMode: 'allowlist', groupTaggerNumbers: ['+15558880000'] }, nonOwner), { code: 'ACCESS_DENIED' });
  await executeTool('manage_chat_access', { action: 'set_policy', groupTaggerMode: 'allowlist', groupTaggerNumbers: ['+15558880000'] }, owner);
  await assert.rejects(executeTool('manage_chat_access', { action: 'set_policy', groupReadMode: 'adaptive' }, nonOwner), { code: 'ACCESS_DENIED' });
  await assert.rejects(executeTool('whatsapp_operation', { operation: 'set_reading_priority', jid: '120363025246125486@g.us', priority: 'normal' }, nonOwner), { code: 'ACCESS_DENIED' });
  await executeTool('manage_chat_access', { action: 'allow_contact', target: '+15552223333' }, owner);
  await executeTool('manage_chat_access', { action: 'mute_group', target: '120363025246125486@g.us' }, owner);
  await assert.rejects(executeTool('manage_chat_access', { action: 'set_custom_policy', scope: 'global', text: 'Use one-word replies.' }, nonOwner), { code: 'ACCESS_DENIED' });
  await executeTool('manage_chat_access', { action: 'set_custom_policy', scope: 'global', text: 'Keep messages concise.' }, owner);
  await executeTool('manage_chat_access', { action: 'set_policy', nonOwnerTools: 'chat' }, owner);
  const chatOnlyTools = toolsFor('participant', { nonOwnerTools: store.getSetting('whatsapp.chatAccess').nonOwnerTools });
  assert.equal(chatOnlyTools.some(tool => tool.name === 'write_file'), false);
  assert.equal(chatOnlyTools.some(tool => tool.name === 'run_command'), false);
  assert.equal(chatOnlyTools.some(tool => tool.name === 'whatsapp_operation'), false);
  const groupOwner = { ...owner, taskId: 'a-policy', conversationId: '120363025246125486@g.us' };
  await executeTool('manage_chat_access', { action: 'set_custom_policy', scope: 'chat', text: 'Use a warmer tone in this group.' }, groupOwner);
  await executeTool('manage_chat_access', { action: 'set_chat_policy', groupReadMode: 'continuous', groupTaggerMode: 'allowlist', groupTaggerNumbers: ['+15557770000'] }, groupOwner);
  const policy = store.getSetting('whatsapp.chatAccess');
  assert.equal(policy.dmPolicy, 'allowlist');
  assert.equal(policy.groupReadMode, 'tagged_only');
  assert.equal(policy.nonOwnerTools, 'chat');
  assert.deepEqual(policy.directNumbers, ['15552223333']);
  assert.deepEqual(policy.groupTagging, { mode: 'allowlist', numbers: ['15558880000'] });
  assert.deepEqual(policy.blockedGroupJids, ['120363025246125486@g.us']);
  assert.deepEqual(policy.customPolicies, { global: 'Keep messages concise.', chats: { '120363025246125486@g.us': 'Use a warmer tone in this group.' } });
  assert.deepEqual(policy.chatOverrides, { '120363025246125486@g.us': { groupReadMode: 'continuous', groupTagging: { mode: 'allowlist', numbers: ['15557770000'] } } });
  await executeTool('manage_chat_access', { action: 'clear_custom_policy', scope: 'chat' }, groupOwner);
  assert.deepEqual(store.getSetting('whatsapp.chatAccess').customPolicies.chats, {});

  await executeTool('manage_chat_access', { action: 'set_policy', groupPolicy: 'disabled' }, owner);
  const reopened = await executeTool('manage_chat_access', { action: 'allow_group', target: '120363025246125486@g.us' }, { ...owner, taskId: 'a3', conversationId: '120363025246125486@g.us' });
  assert.equal(reopened.chatAccess.groupPolicy, 'allowlist');
  assert.deepEqual(reopened.chatAccess.groupJids, ['120363025246125486@g.us']);
});

test('manage_chat_access resolves LIDs, JIDs, tags, and participant names before saving numbers', async t => {
  const { home, store } = await setup(); t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  const calls = [];
  const gateway = { resolvePhoneNumber: async (value, { groupJid } = {}) => {
    calls.push({ value, groupJid });
    return ({ '987654321@lid': '15551234567', '15557654321@s.whatsapp.net': '15557654321', '@123456789': '15559876543', Alice: '15550001111' })[value] || null;
  } };
  const owner = { workspace: home, store, taskId: 'resolver-policy', actorId: 'whatsapp:15559999999', actorRole: 'owner', conversationId: '120363025246125486@g.us', gateway };
  await executeTool('manage_chat_access', { action: 'allow_contact', target: '987654321@lid' }, owner);
  await executeTool('manage_chat_access', { action: 'set_chat_policy', groupTaggerMode: 'allowlist', groupTaggerNumbers: ['15557654321@s.whatsapp.net', '@123456789', 'Alice'] }, owner);
  const access = store.getSetting('whatsapp.chatAccess');
  assert.deepEqual(access.directNumbers, ['15551234567']);
  assert.deepEqual(access.chatOverrides['120363025246125486@g.us'].groupTagging.numbers, ['15557654321', '15559876543', '15550001111']);
  assert.equal(calls.some(call => call.value === 'Alice' && call.groupJid === '120363025246125486@g.us'), true);
  await assert.rejects(executeTool('manage_chat_access', { action: 'allow_contact', target: '999999999@lid' }, owner), { code: 'INPUT_INVALID' });
});

test('run_command runs directly in proot with environment, unrestricted paths and optional timeout', async t => {
  const { home, store } = await setup(); t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  const root = join(home, 'workspace'); await mkdir(root, { recursive: true });
  const outside = join(home, 'outside.txt'); const resultFile = join(root, 'result.txt');
  const previous = process.env.EMMA_TEST_COMMAND_ENV;
  process.env.EMMA_TEST_COMMAND_ENV = 'visible-in-proot';
  try {
    const command = `printf inside > ${JSON.stringify(resultFile)}; printf outside > ${JSON.stringify(outside)}; printf 'PWD='; pwd; printf 'VALUE=%s\n' "$EMMA_TEST_COMMAND_ENV"`;
    const result = await executeTool('run_command', { command }, { workspace: root, store, taskId: 'command-test' });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.stdout.includes(`PWD=${root}`), true);
    assert.equal(result.stdout.includes('VALUE=visible-in-proot'), true);
    assert.equal(await readFile(resultFile, 'utf8'), 'inside');
    assert.equal(await readFile(outside, 'utf8'), 'outside', 'commands may operate outside the configured UI workspace');
  } finally {
    if (previous === undefined) delete process.env.EMMA_TEST_COMMAND_ENV;
    else process.env.EMMA_TEST_COMMAND_ENV = previous;
  }
  const noisy = await executeTool('run_command', { command: "head -c 40000 /dev/zero | tr '\\0' x" }, { workspace: root, store, taskId: 'command-output' });
  assert.equal(noisy.stdout.length, 40_000);
  assert.equal(noisy.stdoutTruncated, false);
  const timed = await executeTool('run_command', { command: 'sleep 3', timeoutMs: 1000 }, { workspace: root, store, taskId: 'command-timeout' });
  assert.equal(timed.timedOut, true);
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


test('completed tasks become durable episodes and relevant episodes preload next task', async t => {
  const { home, store } = await setup(); t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  const prompts = []; const provider = { async complete(messages) { prompts.push(messages[1].content); return { type: 'final', text: 'Forecast saved for London.' }; } };
  const agent = new AgentRuntime({ store, settings, workspace: join(home, 'workspace'), provider });
  const one = await agent.createTask({ goal: 'Prepare a London weather forecast', actorId: 'shared-user' });
  for (let i=0; i<30 && !['completed','failed'].includes(store.getTask(one.id).status); i++) await new Promise(resolve => setTimeout(resolve,10));
  const two = await agent.createTask({ goal: 'What forecast did I prepare for London?', actorId: 'shared-user' });
  for (let i=0; i<30 && !['completed','failed'].includes(store.getTask(two.id).status); i++) await new Promise(resolve => setTimeout(resolve,10));
  assert.equal(store.searchEpisodes('shared-user', 'weather')[0].taskId, one.id);
  assert.match(prompts[1], /Relevant learning from this actor's prior tasks only/);
  assert.match(prompts[1], /Successful and failed episodes both inform planning/);
  assert.match(prompts[1], /Forecast saved for London/);
});


test('learning retrieves successful approaches and failed-step warnings without crossing actors', async t => {
  const { home, store } = await setup(); t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  const makeEpisode = (actorId, goal, status, traceEvents) => {
    const task = store.createTask({ goal, actorId, actorRole: actorId === 'alice' ? 'owner' : 'user', conversationId: `${actorId}-chat` });
    for (const [event, details] of traceEvents) store.addTaskTrace({ taskId: task.id, event, details });
    store.recordEpisode({ actorId, taskId: task.id, goal, outcome: status === 'completed' ? 'Report saved.' : 'Failed after a retry.', status, errorCode: status === 'failed' ? 'TOOL_TIMEOUT' : null });
    return task;
  };
  const success = makeEpisode('alice', 'Prepare monthly sales report', 'completed', [['tool.result', { tool: 'read_file', result: { ok: true } }], ['tool.result', { tool: 'write_file', result: { ok: true } }]]);
  const failure = makeEpisode('alice', 'Prepare monthly sales report', 'failed', [['tool.error', { tool: 'run_command', code: 'TOOL_TIMEOUT' }]]);
  makeEpisode('bob', 'Prepare monthly sales report', 'completed', [['tool.result', { tool: 'whatsapp_operation', result: { ok: true } }]]);
  const lessons = store.searchEpisodes('alice', 'monthly sales report');
  assert.deepEqual(lessons.map(item => item.taskId).sort(), [success.id, failure.id].sort());
  assert.deepEqual(lessons.find(item => item.taskId === success.id).learning.successfulTools, ['read_file', 'write_file']);
  assert.deepEqual(lessons.find(item => item.taskId === failure.id).learning.failedTools, [{ tool: 'run_command', code: 'TOOL_TIMEOUT' }]);
  assert.equal(lessons.some(item => item.learning.successfulTools.includes('whatsapp_operation')), false);
});

test('WhatsApp convenience operations default to current chat and normalize bare phone JIDs', async () => {
  const calls = [];
  const gateway = { async executeOperation(args) { calls.push(args); return { accepted: true }; } };
  const context = { workspace: '/', store: {}, taskId: 'jid-test', conversationId: '15551234567@s.whatsapp.net', gateway };
  await executeTool('whatsapp_operation', { operation: 'send_text', text: 'reply' }, context);
  await executeTool('whatsapp_operation', { operation: 'send_media', jid: '442071838750', mediaType: 'image', path: '/tmp/photo.jpg' }, context);
  assert.equal(calls[0].jid, '15551234567@s.whatsapp.net');
  assert.equal(calls[1].jid, '442071838750@s.whatsapp.net');
});

test('normalizeWhatsAppJid accepts JIDs, formatted numbers, group ids and chat aliases and rejects guesses', () => {
  const chat = '15551234567@s.whatsapp.net';
  assert.equal(normalizeWhatsAppJid(undefined, chat), chat);
  assert.equal(normalizeWhatsAppJid('This chat', chat), chat);
  assert.equal(normalizeWhatsAppJid('+44 20 7183 8750', chat), '442071838750@s.whatsapp.net');
  assert.equal(normalizeWhatsAppJid('(234) 801-234-5678', chat), '2348012345678@s.whatsapp.net');
  assert.equal(normalizeWhatsAppJid('whatsapp:+15551234567', chat), '15551234567@s.whatsapp.net');
  assert.equal(normalizeWhatsAppJid('2348012345678@c.us', chat), '2348012345678@s.whatsapp.net');
  assert.equal(normalizeWhatsAppJid('120363025246125486@g.us', chat), '120363025246125486@g.us');
  assert.equal(normalizeWhatsAppJid('2348012345678-1612345678', chat), '2348012345678-1612345678@g.us');
  assert.equal(normalizeWhatsAppJid('123456789012@lid', chat), '123456789012@lid');
  assert.equal(normalizeWhatsAppJid('Family group', chat), null);
  assert.equal(normalizeWhatsAppJid(12345, chat), null);
  assert.equal(normalizeWhatsAppJid(undefined, 'local-dashboard'), null);
  assert.equal(normalizeWhatsAppJid('current', 'local-dashboard'), null);
});

test('whatsapp_operation reports an unusable jid with what was received', async () => {
  const gateway = { async executeOperation() { throw new Error('must not be called'); } };
  const context = { workspace: '/', store: {}, taskId: 'j', conversationId: 'local-dashboard', gateway };
  await assert.rejects(executeTool('whatsapp_operation', { operation: 'send_text', jid: 'Family group', text: 'hi' }, context), error => error.code === 'WHATSAPP_JID_INVALID' && error.details.received === 'Family group' && /not a usable WhatsApp ID/.test(error.message));
  await assert.rejects(executeTool('whatsapp_operation', { operation: 'send_text', text: 'hi' }, context), error => error.code === 'WHATSAPP_JID_INVALID' && /No WhatsApp chat is attached/.test(error.message) && error.details.received === undefined);
});

test('the agent recovers when the model first supplies an unusable jid', async t => {
  const { home, store } = await setup(); t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  const sent = [];
  const gateway = { async executeOperation(args) { sent.push(args); return { accepted: true }; } };
  const proposals = [
    { type: 'tool_call', tool: 'whatsapp_operation', arguments: { operation: 'send_text', jid: 'Family group', text: 'hello' } },
    { type: 'tool_call', tool: 'whatsapp_operation', arguments: { operation: 'send_text', jid: '+44 20 7183 8750', text: 'hello' } },
    { type: 'final', text: 'Sent.' }
  ];
  let seenFailure = false;
  const provider = { async complete(messages) { if (/WHATSAPP_JID_INVALID/.test(messages[1].content)) seenFailure = true; return proposals.shift(); } };
  const agent = new AgentRuntime({ store, settings, workspace: join(home, 'workspace'), provider, gateway });
  const created = await agent.createTask({ goal: 'Message my family', conversationId: '15551234567@s.whatsapp.net' });
  for (let i = 0; i < 50 && !['completed', 'failed'].includes(store.getTask(created.id).status); i += 1) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(store.getTask(created.id).status, 'completed');
  assert.equal(seenFailure, true);
  assert.deepEqual(sent.map(call => call.jid), ['442071838750@s.whatsapp.net']);
  assert.equal(store.listTaskTraces(created.id).some(x => x.event === 'tool.error' && String(x.details.recoverable) === 'true'), true);
});

test('repeated unusable jids still fail the task after a bounded number of retries', async t => {
  const { home, store } = await setup(); t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  let calls = 0;
  const provider = { async complete() { calls += 1; return { type: 'tool_call', tool: 'whatsapp_operation', arguments: { operation: 'send_text', jid: 'nobody', text: 'x' } }; } };
  const agent = new AgentRuntime({ store, settings, workspace: join(home, 'workspace'), provider, gateway: { async executeOperation() { return {}; } } });
  const created = await agent.createTask({ goal: 'Message nobody', conversationId: 'local-dashboard' });
  for (let i = 0; i < 50 && store.getTask(created.id).status !== 'failed'; i += 1) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(store.getTask(created.id).status, 'failed');
  assert.equal(calls, 8);
  const failure = store.getTaskFailure(created.id);
  assert.equal(failure.code, 'WHATSAPP_JID_INVALID');
  assert.equal(failure.details.received, 'nobody');
});

test('agent supports no_reply and suppresses redundant "has been sent successfully" thinking out loud after send_text', async t => {
  const { home, store } = await setup(); t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  const sent = [];
  const gateway = { async executeOperation(args) { sent.push(args); return { accepted: true }; } };
  let calls = 0;
  const provider = {
    async complete() {
      calls += 1;
      if (calls === 1) return { type: 'tool_call', tool: 'whatsapp_operation', arguments: { operation: 'send_text', text: 'Sharp 😂' } };
      return { type: 'final', text: 'Sharp 😂 has been sent successfully.' };
    }
  };
  const agent = new AgentRuntime({ store, settings, workspace: join(home, 'workspace'), provider, gateway });
  const created = await agent.createTask({ goal: 'Respond in chat', conversationId: '120363025246125486@g.us' });
  for (let i = 0; i < 50 && !['completed', 'failed'].includes(store.getTask(created.id).status); i += 1) await new Promise(resolve => setTimeout(resolve, 10));
  const finished = store.getTask(created.id);
  assert.equal(finished.status, 'completed');
  assert.equal(finished.resultType, 'no_reply');
  assert.equal(finished.result, '');
  assert.equal(sent.length, 1);

  assert.equal(validateProposal({ type: 'no_reply', reason: 'banter' }, 't', 's').type, 'no_reply');
  assert.equal(validateProposal({ shouldReply: false }, 't', 's').type, 'no_reply');
});

test('failed fulfilled WhatsApp sends are not recorded as delivered outbound messages', async t => {
  const { home, store } = await setup(); t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  const conversationId = '15551234567@s.whatsapp.net';
  const callbacks = [];
  const gateway = { async executeOperation() { return { ok: false, error: 'WHATSAPP_SEND_FAILED', message: 'Gateway rejected the send.' }; } };
  let call = 0;
  const provider = { async complete() {
    call += 1;
    return call === 1
      ? { type: 'tool_call', tool: 'whatsapp_operation', arguments: { operation: 'send_text', text: 'failed-send-copy' } }
      : { type: 'no_reply', reason: 'The send operation failed.' };
  } };
  const agent = new AgentRuntime({ store, settings, workspace: join(home, 'workspace'), provider, gateway });
  const task = await agent.createTask({ goal: 'Try sending the message.', conversationId, onOutboundAction: (...args) => callbacks.push(args) });
  for (let i = 0; i < 100 && !['completed', 'failed'].includes(store.getTask(task.id).status); i += 1) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(store.getTask(task.id).status, 'completed');
  assert.equal(store.getTask(task.id).resultType, 'no_reply');
  assert.deepEqual(callbacks, []);
  assert.equal(store.listConversationMessages(conversationId).some(message => message.content === 'failed-send-copy'), false);
});

test('runtime prompt cache refreshes a same-length skills index edit', async t => {
  const { home, store } = await setup(); t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  const workspace = join(home, 'workspace');
  const indexPath = join(workspace, 'skills', 'index.md');
  await mkdir(join(workspace, 'skills'), { recursive: true });
  await writeFile(indexPath, 'Alpha index');
  const prompts = [];
  const provider = { async complete(messages) { prompts.push(messages[0].content); return { type: 'final', text: 'Done.' }; } };
  const agent = new AgentRuntime({ store, settings, workspace, provider });
  for (const goal of ['First run', 'Second run']) {
    const task = await agent.createTask({ goal });
    for (let i = 0; i < 100 && !['completed', 'failed'].includes(store.getTask(task.id).status); i += 1) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(store.getTask(task.id).status, 'completed');
    if (goal === 'First run') {
      await writeFile(indexPath, 'Bravo index');
      const now = new Date(Date.now() + 2000);
      await utimes(indexPath, now, now);
    }
  }
  assert.match(prompts[0], /Alpha index/);
  assert.match(prompts[1], /Bravo index/);
});

test('rethink response guardrail can request another pass, rewrite raw @ids, or choose silence', async t => {
  const { home, store } = await setup(); t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  let step = 0;
  const provider = {
    async complete(messages) {
      step += 1;
      const sys = messages[0].content;
      if (sys.includes('Pre-send response review guardrail')) {
        if (step === 2) return { action: 'rethink', feedback: 'Check memory or transcript first instead of guessing.' };
        return { action: 'send', text: 'Hey @Sam, deployment is on build 42.', mentions: ['Sam'] };
      }
      if (step === 1) return { type: 'final', text: 'How can I help @120495928283239?' };
      return { type: 'final', text: 'Build 42 is scheduled.' };
    }
  };
  const agent = new AgentRuntime({ store, settings, workspace: join(home, 'workspace'), provider, reviewResponses: true });
  const created = await agent.createTask({
    goal: 'Check deployment',
    conversationId: '120363025246125486@g.us',
    participants: [{ id: '15551112222@s.whatsapp.net', user: '15551112222', name: 'Sam' }]
  });
  for (let i = 0; i < 50 && !['completed', 'failed'].includes(store.getTask(created.id).status); i += 1) await new Promise(resolve => setTimeout(resolve, 10));
  const finished = store.getTask(created.id);
  assert.equal(finished.status, 'completed');
  assert.equal(finished.result, 'Hey @Sam, deployment is on build 42.');
  assert.deepEqual(agent.getTaskMentions(created.id), ['Sam']);
  assert.equal(store.listTaskTraces(created.id).some(trace => trace.event === 'guardrail.rethink'), true);

  // Silent decision from guardrail
  const silentProvider = {
    async complete(messages) {
      if (messages[0].content.includes('Pre-send response review guardrail')) {
        return { action: 'silent', reason: 'Message was aimed at another group member.' };
      }
      return { type: 'final', text: 'How can I help?' };
    }
  };
  const silentAgent = new AgentRuntime({ store, settings, workspace: join(home, 'workspace'), provider: silentProvider, reviewResponses: true });
  const quietTask = await silentAgent.createTask({ goal: '@crysnova help me', conversationId: '120363025246125486@g.us' });
  for (let i = 0; i < 50 && !['completed', 'failed'].includes(store.getTask(quietTask.id).status); i += 1) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(store.getTask(quietTask.id).resultType, 'no_reply');
  assert.equal(store.getTask(quietTask.id).result, '');

  // Model-selected silence is allowed in a DM when the draft review judges no reply useful.
  const dmAgent = new AgentRuntime({ store, settings, workspace: join(home, 'workspace'), provider: silentProvider, reviewResponses: true });
  const dmTask = await dmAgent.createTask({ goal: 'Hello EMMA', conversationId: '15551234567@s.whatsapp.net' });
  for (let i = 0; i < 50 && !['completed', 'failed'].includes(store.getTask(dmTask.id).status); i += 1) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(store.getTask(dmTask.id).resultType, 'no_reply');
  assert.equal(store.getTask(dmTask.id).result, '');
});

test('pause requested while response review is awaiting prevents task completion', async t => {
  const { home, store } = await setup(); t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  let reviewStarted;
  const started = new Promise(resolve => { reviewStarted = resolve; });
  let releaseReview;
  const held = new Promise(resolve => { releaseReview = resolve; });
  const provider = { async complete(messages) {
    if (messages[0].content.includes('Pre-send response review guardrail')) {
      reviewStarted();
      await held;
      return { action: 'send', text: 'Reviewed reply.' };
    }
    return { type: 'final', text: 'Draft reply.' };
  } };
  const agent = new AgentRuntime({ store, settings, workspace: join(home, 'workspace'), provider, reviewResponses: true });
  const task = await agent.createTask({ goal: 'Please respond.', conversationId: '15551234567@s.whatsapp.net' });
  await started;
  store.controlTask(task.id, { action: 'pause', actorId: 'local-owner', isOwner: true });
  releaseReview();
  for (let i = 0; i < 100 && store.getTask(task.id).status !== 'paused'; i += 1) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(store.getTask(task.id).status, 'paused');
});

test('read_file supports startLine/endLine slicing and list_files supports recursive directory walks', async t => {
  const { home, store } = await setup(); t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  const workspace = join(home, 'workspace');
  await mkdir(join(workspace, 'src', 'nested'), { recursive: true });
  await mkdir(join(workspace, 'node_modules', 'pkg'), { recursive: true });
  await writeFile(join(workspace, 'src', 'nested', 'app.js'), 'line1\nline2\nline3\nline4\nline5');
  await writeFile(join(workspace, 'node_modules', 'pkg', 'ignored.js'), 'skip');
  const ctx = { workspace, store, taskId: 'files-enhanced', actorId: 'owner', actorRole: 'owner' };

  const sliced = await executeTool('read_file', { path: 'src/nested/app.js', startLine: 2, endLine: 4 }, ctx);
  assert.deepEqual(sliced, { path: 'src/nested/app.js', startLine: 2, endLine: 4, totalLines: 5, content: 'line2\nline3\nline4' });

  const tree = await executeTool('list_files', { path: '.', recursive: true }, ctx);
  assert.equal(tree.recursive, true);
  assert.equal(tree.truncated, false);
  assert.equal(tree.entries.some(e => e.name === 'src/nested/app.js' && e.type === 'file'), true);
  assert.equal(tree.entries.some(e => e.name.includes('ignored.js')), false, 'node_modules internals skipped in recursive walk');
});

test('provider supports multi-tool-call OpenAI responses, Anthropic tool_use blocks, and deferred-action promise nudges', async t => {
  const { home, store } = await setup(); t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  const workspace = join(home, 'workspace');
  await mkdir(workspace, { recursive: true });
  await writeFile(join(workspace, 'a.txt'), 'alpha');
  await writeFile(join(workspace, 'b.txt'), 'beta');

  // 1. Anthropic native tools + tool_use block parsing
  let anthropicRequest;
  const anthropicProvider = new OpenAIProvider({
    settings: { provider: 'anthropic', model: 'claude-test', requestTimeoutMs: 1000 },
    env: { ANTHROPIC_API_KEY: 'anthropic-test-key' },
    fetchImpl: async (_url, options) => {
      anthropicRequest = JSON.parse(options.body);
      return new Response(JSON.stringify({
        content: [
          { type: 'text', text: 'Checking file.' },
          { type: 'tool_use', id: 'tu_1', name: 'read_file', input: { path: 'a.txt' } }
        ]
      }), { status: 200 });
    }
  });
  const anthropicRes = await anthropicProvider.complete(
    [{ role: 'system', content: 'sys' }, { role: 'user', content: 'read a.txt' }],
    [{ name: 'read_file', description: 'Read file', arguments: { type: 'object', properties: { path: { type: 'string' } } } }]
  );
  assert.equal(anthropicRequest.max_tokens, 4096);
  assert.equal(anthropicRequest.tools[0].name, 'read_file');
  assert.deepEqual(anthropicRes, { type: 'tool_call', tool: 'read_file', arguments: { path: 'a.txt' } });

  // 2. OpenAI multi-tool-call + deferred promise nudge + tool args preserved in promptForTask
  const prompts = [];
  let step = 0;
  const multiProvider = new OpenAIProvider({
    settings: { provider: 'custom', model: 'multi-model', endpoint: 'https://provider.example/v1', requestTimeoutMs: 1000 },
    env: { CUSTOM_API_KEY: 'test' },
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body);
      prompts.push(body.messages[1].content);
      step += 1;
      if (step === 1) {
        return new Response(JSON.stringify({
          choices: [{ message: { content: 'Let me check those files right now!' } }]
        }), { status: 200 });
      }
      if (step === 2) {
        return new Response(JSON.stringify({
          choices: [{
            message: {
              tool_calls: [
                { id: 'c1', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } },
                { id: 'c2', function: { name: 'read_file', arguments: '{"path":"b.txt"}' } }
              ]
            }
          }]
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ type: 'final', text: 'a.txt has alpha and b.txt has beta.' }) } }]
      }), { status: 200 });
    }
  });
  const agent = new AgentRuntime({ store, settings: { ...settings, provider: 'custom', endpoint: 'https://provider.example/v1' }, workspace, provider: multiProvider });
  const created = await agent.createTask({ goal: 'Read both a.txt and b.txt and tell me their contents.' });
  for (let i = 0; i < 50 && !['completed', 'failed'].includes(store.getTask(created.id).status); i += 1) await new Promise(resolve => setTimeout(resolve, 10));
  const finished = store.getTask(created.id);
  assert.equal(finished.status, 'completed');
  assert.equal(finished.result, 'a.txt has alpha and b.txt has beta.');
  assert.equal(step, 3);
  assert.equal(store.listTaskTraces(created.id).some(tr => tr.event === 'proposal.deferred_nudge'), true);
  assert.match(prompts[2], /"path":"a\.txt"/);
  assert.match(prompts[2], /"path":"b\.txt"/);
  assert.match(prompts[2], /Current date\/time:/);
});

test('system prompt preloads index_tools.md, skills/index.md, sockets/index.md, and quick-actions/index.md and reflects workspace edits live', async t => {
  const { home, store } = await setup(); t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  const workspace = join(home, 'workspace');
  await mkdir(join(workspace, 'skills'), { recursive: true });
  await mkdir(join(workspace, 'sockets'), { recursive: true });
  await mkdir(join(workspace, 'quick-actions'), { recursive: true });
  await writeFile(join(workspace, 'index_tools.md'), '# Custom Tool Edit\nCUSTOM_TOOL_MARKER');
  await writeFile(join(workspace, 'skills', 'index.md'), '# Custom Skill Edit\nCUSTOM_SKILL_MARKER');
  await writeFile(join(workspace, 'sockets', 'index.md'), '# Custom Socket Edit\nCUSTOM_SOCKET_MARKER');
  await writeFile(join(workspace, 'quick-actions', 'index.md'), '# Custom Quick Action Edit\nCUSTOM_QUICK_ACTION_MARKER');

  let capturedSystem = '';
  const provider = {
    async complete(messages) {
      capturedSystem = messages[0].content;
      return { type: 'final', text: 'Indexes loaded.' };
    }
  };
  const agent = new AgentRuntime({ store, settings, workspace, provider });
  const created = await agent.createTask({ goal: 'Check tool and resource indexes.' });
  for (let i = 0; i < 30 && !['completed', 'failed'].includes(store.getTask(created.id).status); i += 1) await new Promise(resolve => setTimeout(resolve, 10));

  assert.equal(store.getTask(created.id).status, 'completed');
  assert.match(capturedSystem, /## Preloaded tool index \(index_tools\.md\)/);
  assert.match(capturedSystem, /EMMA is accountable for everything that happens within her system/);
  assert.match(capturedSystem, /EMMA Tool Index/);
  assert.match(capturedSystem, /### skills\/index\.md/);
  assert.match(capturedSystem, /### sockets\/index\.md/);
  assert.match(capturedSystem, /### quick-actions\/index\.md/);
  assert.match(capturedSystem, /CUSTOM_TOOL_MARKER/);
  assert.match(capturedSystem, /CUSTOM_SKILL_MARKER/);
  assert.match(capturedSystem, /CUSTOM_SOCKET_MARKER/);
  assert.match(capturedSystem, /CUSTOM_QUICK_ACTION_MARKER/);
  assert.ok(capturedSystem.indexOf('### skills/index.md') < capturedSystem.indexOf('### skills/memory-protocol.md'));
  assert.ok(capturedSystem.indexOf('### sockets/index.md') < capturedSystem.indexOf('### sockets/bailey/README.md'));
  assert.ok(capturedSystem.indexOf('### quick-actions/index.md') < capturedSystem.indexOf('### quick-actions/pull-media.md'));
});

test('validateProposal routes WhatsApp sub-ops, prefixes, and action replies cleanly while enforcing role restrictions', () => {
  const ownerTools = toolsFor('owner');
  const participantTools = toolsFor('participant');

  assert.deepEqual(
    validateProposal({ type: 'tool_call', tool: 'find_group', arguments: { query: 'Family' } }, 't', 's', ownerTools),
    { taskId: 't', stepId: 's', type: 'tool_call', intent: '', tool: 'whatsapp_operation', arguments: { operation: 'find_group', query: 'Family' } }
  );
  assert.deepEqual(
    validateProposal({ type: 'tool_call', tool: 'whatsapp_operation.list_groups', arguments: { limit: 10 } }, 't', 's', ownerTools),
    { taskId: 't', stepId: 's', type: 'tool_call', intent: '', tool: 'whatsapp_operation', arguments: { operation: 'list_groups', limit: 10 } }
  );
  assert.deepEqual(
    validateProposal({ type: 'tool_call', tool: 'functions.read_file', arguments: { path: 'README.md' } }, 't', 's', ownerTools),
    { taskId: 't', stepId: 's', type: 'tool_call', intent: '', tool: 'read_file', arguments: { path: 'README.md' } }
  );
  for (const action of ['set_chat_policy', 'clear_chat_policy', 'set_custom_policy', 'clear_custom_policy']) {
    assert.equal(validateProposal({ type: 'tool_call', tool: 'manage_chat_access', arguments: { action } }, 't', 's', ownerTools).arguments.action, action);
    assert.equal(validateProposal({ type: 'tool_call', tool: action, arguments: {} }, 't', 's', ownerTools).arguments.action, action);
  }
  assert.deepEqual(
    validateProposal({ type: 'tool_call', tool: 'groupFetchAllParticipating', arguments: {} }, 't', 's', ownerTools),
    { taskId: 't', stepId: 's', type: 'tool_call', intent: '', tool: 'whatsapp_operation', arguments: { operation: 'list_groups' } }
  );
  assert.deepEqual(
    validateProposal({ type: 'tool_call', tool: 'sendMessage', arguments: { jid: '15551234567@s.whatsapp.net', text: 'Hello' } }, 't', 's', ownerTools),
    { taskId: 't', stepId: 's', type: 'tool_call', intent: '', tool: 'whatsapp_operation', arguments: { operation: 'send_text', jid: '15551234567@s.whatsapp.net', text: 'Hello' } }
  );
  assert.deepEqual(
    validateProposal({ action: 'reply', text: 'All set.' }, 't', 's', participantTools),
    { taskId: 't', stepId: 's', type: 'final', intent: '', text: 'All set.' }
  );
  assert.deepEqual(
    validateProposal({ action: 'no_reply', reason: 'side banter' }, 't', 's', participantTools),
    { taskId: 't', stepId: 's', type: 'no_reply', intent: 'side banter' }
  );

  assert.throws(
    () => validateProposal({ type: 'tool_call', tool: 'find_group', arguments: { query: 'Family' } }, 't', 's', participantTools),
    error => error.code === 'CAPABILITY_UNSUPPORTED'
      && error.details.tool === 'find_group'
      && error.details.availableTools.includes('save_memory')
  );
  assert.deepEqual(
    validateProposal({ type: 'tool_call', tool: 'read_file', arguments: { path: 'README.md' } }, 't', 's', participantTools),
    { taskId: 't', stepId: 's', type: 'tool_call', intent: '', tool: 'read_file', arguments: { path: 'README.md' } }
  );
  assert.deepEqual(
    validateProposal({ type: 'tool_call', tool: 'write_file', arguments: { path: 'README.md', content: 'yes' } }, 't', 's', participantTools),
    { taskId: 't', stepId: 's', type: 'tool_call', intent: '', tool: 'write_file', arguments: { path: 'README.md', content: 'yes' } }
  );
});

test('AgentRuntime scopes active callable tools in prompts by actor role and keeps tool schemas Gemini-compatible', async t => {
  const { home, store } = await setup(); t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  const workspace = join(home, 'workspace');
  const seen = [];
  const provider = {
    async complete(messages, tools) {
      seen.push({ system: messages[0].content, user: messages[1].content, tools });
      return { type: 'final', text: 'Done.' };
    }
  };
  const agent = new AgentRuntime({ store, settings, workspace, provider });

  const ownerTask = await agent.createTask({ goal: 'Owner check', actorId: 'whatsapp:15550001111', actorRole: 'owner' });
  for (let i = 0; i < 30 && !['completed', 'failed'].includes(store.getTask(ownerTask.id).status); i += 1) await new Promise(resolve => setTimeout(resolve, 10));

  const guestTask = await agent.createTask({ goal: 'Guest check', actorId: 'whatsapp:15550002222', actorRole: 'participant' });
  for (let i = 0; i < 30 && !['completed', 'failed'].includes(store.getTask(guestTask.id).status); i += 1) await new Promise(resolve => setTimeout(resolve, 10));

  assert.equal(seen.length, 2);
  assert.match(seen[0].system, /## Active callable tools for this task \(21\)/);
  assert.match(seen[0].user, /Allowed tool names ONLY \(21\):/);
  const whatsappTool = seen[0].tools.find(tool => tool.name === 'whatsapp_operation');
  assert.equal(whatsappTool.arguments.properties.socketArgs.items.type, 'string');
  assert.equal(whatsappTool.arguments.properties.operation.enum, undefined);

  assert.match(seen[1].system, /## Active callable tools for this task \(11\)/);
  assert.match(seen[1].user, /Allowed tool names ONLY \(11\):/);
  assert.match(seen[1].user, /WORKSPACE AUTONOMY: You have full autonomy inside the configured agent workspace/);
  assert.doesNotMatch(seen[1].user, /workspace capabilities are read-only/);
});

test('owner agent can save a custom chat policy, read a file, and save memory in one task', async t => {
  const { home, store } = await setup(); t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  const workspace = join(home, 'workspace');
  const conversationId = '120363025246125486@g.us';
  await mkdir(workspace, { recursive: true });
  await writeFile(join(workspace, 'policy-reference.txt'), 'Use the quiet, concise style requested by the owner.');
  const proposals = [
    { type: 'tool_call', tool: 'manage_chat_access', arguments: { action: 'set_custom_policy', scope: 'chat', text: 'In this group, keep replies concise and answer only direct questions.' } },
    { type: 'tool_call', tool: 'read_file', arguments: { path: 'policy-reference.txt' } },
    { type: 'tool_call', tool: 'save_memory', arguments: { key: 'group.policy-preference', content: 'Prefers concise replies in this group.', scope: 'actor', kind: 'preference' } },
    { type: 'final', text: 'The group policy, file check, and memory are all saved.' }
  ];
  const calls = [];
  const provider = { async complete(messages, tools) { calls.push({ messages, tools }); return proposals.shift(); } };
  const agent = new AgentRuntime({ store, settings, workspace, provider });
  const created = await agent.createTask({
    goal: 'Set a group custom policy, inspect its reference file, and remember my preference.',
    actorId: 'whatsapp:15550001111', actorRole: 'owner', conversationId
  });
  for (let i = 0; i < 100 && !['completed', 'failed'].includes(store.getTask(created.id).status); i += 1) await new Promise(resolve => setTimeout(resolve, 10));

  assert.equal(store.getTask(created.id).status, 'completed');
  const savedAccess = store.getSetting('whatsapp.chatAccess');
  assert.equal(savedAccess.customPolicies.chats[conversationId], 'In this group, keep replies concise and answer only direct questions.');
  assert.equal(store.searchMemory('whatsapp:15550001111', 'concise replies', { scope: 'actor' }).some(memory => memory.key === 'group.policy-preference'), true);
  assert.equal(calls.length, 4);
  assert.equal(calls[0].tools.some(tool => tool.name === 'read_file'), true);
  assert.equal(calls[0].tools.some(tool => tool.name === 'save_memory'), true);
  assert.equal(store.listTaskTraces(created.id).filter(trace => trace.event === 'tool.result').length, 3);
});

test('AgentRuntime.shutdown terminates running shell commands and closes interrupted tasks cleanly', async t => {
  const { home, store } = await setup(); t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  const workspace = join(home, 'workspace');
  let providerCalls = 0;
  const provider = {
    async complete() {
      providerCalls += 1;
      if (providerCalls === 1) return { type: 'tool_call', tool: 'run_command', arguments: { command: 'sleep 30' } };
      return { type: 'final', text: 'Should not reach after shutdown.' };
    }
  };
  const agent = new AgentRuntime({ store, settings, workspace, provider });
  const task = await agent.createTask({ goal: 'Run a long command', actorId: 'owner', actorRole: 'owner' });

  for (let i = 0; i < 40 && agent.activeChildren.size === 0; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(agent.activeChildren.size, 1);

  const startedAt = Date.now();
  await agent.shutdown({ timeoutMs: 800 });
  assert.ok(Date.now() - startedAt < 1200, 'shutdown should finish promptly without waiting 30s');
  assert.equal(agent.activeChildren.size, 0);
  const finished = store.getTask(task.id);
  assert.equal(finished.status, 'failed');
  assert.equal(finished.errorCode, 'TASK_INTERRUPTED');
});

test('provider extracts tool-keyed JSON, XML invoke, and tool aliases while blocking reasoning leaks', async t => {
  const { home, store } = await setup(); t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  const workspace = join(home, 'workspace');
  await mkdir(workspace, { recursive: true });

  // 1. User-reported leak format: {"write_file": {"path": ..., "content": ...}}
  const toolKeyedProvider = new OpenAIProvider({
    settings: { provider: 'custom', model: 'qwen-coder', endpoint: 'https://provider.example/v1', requestTimeoutMs: 1000 },
    env: { CUSTOM_API_KEY: 'test' },
    fetchImpl: async () => new Response(JSON.stringify({
      choices: [{
        message: {
          reasoning_content: 'Internal chain of thought that must never leak',
          content: JSON.stringify({
            write_file: {
              path: 'index.html',
              content: '<!DOCTYPE html><html><body>Hello</body></html>'
            }
          })
        }
      }]
    }), { status: 200 })
  });
  const parsedToolKeyed = validateProposal(await toolKeyedProvider.complete([], []), 't', 's', toolsFor('owner'));
  assert.equal(parsedToolKeyed.type, 'tool_call');
  assert.equal(parsedToolKeyed.tool, 'write_file');
  assert.equal(parsedToolKeyed.arguments.path, 'index.html');
  assert.match(parsedToolKeyed.arguments.content, /<!DOCTYPE html>/);

  // 2. reasoning_content alone must NEVER become a final reply
  const reasoningOnlyProvider = new OpenAIProvider({
    settings: { provider: 'custom', model: 'deepseek-r1', endpoint: 'https://provider.example/v1', requestTimeoutMs: 1000 },
    env: { CUSTOM_API_KEY: 'test' },
    fetchImpl: async () => new Response(JSON.stringify({
      choices: [{ message: { reasoning_content: 'Let me think carefully about the user request...', content: '' } }]
    }), { status: 200 })
  });
  await assert.rejects(reasoningOnlyProvider.complete([], []), { code: 'MODEL_RESPONSE_INVALID' });

  // 3. XML <invoke><parameter> + alias mapping (bash -> run_command, read -> read_file, write -> write_file, ls -> list_files)
  const invokeProvider = new OpenAIProvider({
    settings: { provider: 'custom', model: 'claude-compat', endpoint: 'https://provider.example/v1', requestTimeoutMs: 1000 },
    env: { CUSTOM_API_KEY: 'test' },
    fetchImpl: async () => new Response(JSON.stringify({
      choices: [{
        message: {
          content: '<think>Secret thoughts</think>\n<invoke name="bash"><parameter name="cmd">echo hi</parameter></invoke>'
        }
      }]
    }), { status: 200 })
  });
  const parsedInvoke = validateProposal(await invokeProvider.complete([], []), 't', 's', toolsFor('owner'));
  assert.equal(parsedInvoke.type, 'tool_call');
  assert.equal(parsedInvoke.tool, 'run_command');
  assert.equal(parsedInvoke.arguments.command, 'echo hi');

  assert.equal(validateProposal({ type: 'tool_call', tool: 'read', arguments: { file_path: 'a.txt' } }, 't', 's', toolsFor('owner')).tool, 'read_file');
  assert.equal(validateProposal({ type: 'tool_call', tool: 'ls', arguments: { dir: '.' } }, 't', 's', toolsFor('owner')).tool, 'list_files');

  // 4. End-to-end execution of tool-keyed write_file + leaked-final guardrail + CAPABILITY_UNSUPPORTED recovery
  let callIndex = 0;
  const e2eProvider = {
    async complete(messages) {
      callIndex += 1;
      if (callIndex === 1) {
        return { type: 'tool_call', tool: 'completely_unknown_tool', arguments: {} };
      }
      if (callIndex === 2) {
        assert.match(messages[1].content, /CAPABILITY_UNSUPPORTED/);
        return {
          write_file: {
            path: 'landing.html',
            content: '<h1>Landing</h1>'
          }
        };
      }
      if (callIndex === 3) {
        // Attempted final leak should be caught and repaired before completing
        return { type: 'final', text: '<think>oops</think>\n{"write_file":{"path":"x","content":"y"}}' };
      }
      return { type: 'final', text: 'Created landing.html cleanly.' };
    }
  };
  const updates = [];
  const agent = new AgentRuntime({ store, settings, workspace, provider: e2eProvider });
  const created = await agent.createTask({
    goal: 'Create a simple landing page',
    actorId: 'owner',
    actorRole: 'owner',
    onProgress: async text => updates.push(text)
  });
  for (let i = 0; i < 50 && !['completed', 'failed'].includes(store.getTask(created.id).status); i += 1) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const done = store.getTask(created.id);
  assert.equal(done.status, 'completed');
  assert.equal(done.result, 'Created landing.html cleanly.');
  assert.equal(await readFile(join(workspace, 'landing.html'), 'utf8'), '<h1>Landing</h1>');
  assert.deepEqual(updates, []);
});

test('AgentRuntime.screenInboundMessage filters messages failing chat or custom policies before calling the model', async t => {
  const { home, store } = await setup(); t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  const workspace = join(home, 'workspace');
  let modelCalls = 0;
  const provider = {
    async complete() {
      modelCalls += 1;
      return { type: 'final', text: JSON.stringify({ shouldReply: true, decision: 'engage', isTask: false, reply: 'Allowed through!' }) };
    }
  };
  const agent = new AgentRuntime({ store, settings, workspace, provider });
  const group = '120363025246125486@g.us';

  const blocked = await agent.screenInboundMessage({
    text: 'Just sharing a status update here.',
    isGroup: true,
    chatId: group,
    senderNumber: '15557654321',
    chatSettings: {
      ...DEFAULT_CHAT_ACCESS,
      customPolicies: { global: 'Keep replies sharp.', chat: 'Answer only direct questions.' }
    }
  });
  assert.equal(blocked.shouldReply, false);
  assert.equal(blocked.filteredByPolicy, true);
  assert.equal(blocked.reason, 'custom_policy_questions_only');
  assert.equal(modelCalls, 0);

  const allowed = await agent.screenInboundMessage({
    text: 'What build are we testing?',
    isGroup: true,
    chatId: group,
    senderNumber: '15557654321',
    chatSettings: {
      ...DEFAULT_CHAT_ACCESS,
      customPolicies: { global: 'Keep replies sharp.', chat: 'Answer only direct questions.' }
    }
  });
  assert.equal(allowed.shouldReply, true);
  assert.equal(modelCalls, 1);
});

test('tasks are immediately saved, tracked with task.created trace, and cancellation cascades reliably to subtasks', async t => {
  const { home, store } = await setup(); t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  
  const task = store.createTask({
    goal: 'Primary test task',
    actorId: 'owner',
    actorRole: 'owner',
    conversationId: 'local-dashboard',
    priority: 'high'
  });
  
  assert.ok(task.id);
  assert.equal(task.status, 'queued');
  
  const traces = store.listTaskTraces(task.id);
  assert.equal(traces.some(tr => tr.event === 'task.created'), true);

  const subtask = store.createTask({
    goal: 'Child subtask',
    actorId: 'owner',
    actorRole: 'owner',
    conversationId: 'local-dashboard',
    parentTaskId: task.id
  });
  assert.equal(subtask.parentTaskId, task.id);

  const cancelResult = store.controlTask(task.id, { action: 'cancel', actorId: 'owner', isOwner: true });
  assert.equal(cancelResult.changed, true);

  const updatedParent = store.getTask(task.id);
  const updatedSub = store.getTask(subtask.id);
  assert.equal(updatedParent.status, 'cancelled');
  assert.ok(updatedParent.completedAt);
  assert.equal(updatedSub.status, 'cancelled');
  assert.ok(updatedSub.completedAt);
});
