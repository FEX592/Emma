import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../apps/server/lib/store.mjs';
import { AgentRuntime, executeTool, normalizeError, scrubWhatsAppIds } from '../apps/agent/engine.mjs';
import { BaileysAdapter } from '../apps/gateway/baileys.mjs';

const settings = { provider: 'custom', model: 'test-model', endpoint: 'http://127.0.0.1:1', requestTimeoutMs: 1000, maxRetries: 0 };
async function setup() {
  const home = await mkdtemp(join(tmpdir(), 'emma-reliability-'));
  const store = await new Store(join(home, 'data', 'emma.sqlite')).open();
  return { home, store };
}
async function finished(store, id) {
  for (let i = 0; i < 200 && !['completed', 'failed'].includes(store.getTask(id).status); i += 1) await new Promise(resolve => setTimeout(resolve, 10));
  return store.getTask(id);
}

test('an existing database with the old memory table is migrated without losing data', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-migrate-')); t.after(() => rm(home, { recursive: true, force: true }));
  const { mkdir } = await import('node:fs/promises');
  await mkdir(join(home, 'data'), { recursive: true });
  const old = new DatabaseSync(join(home, 'data', 'emma.sqlite'));
  old.exec("CREATE TABLE agent_memory (actor_id TEXT NOT NULL, memory_key TEXT NOT NULL, content TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(actor_id, memory_key)); INSERT INTO agent_memory VALUES ('u','city','Lives in Lagos','2026-01-01T00:00:00.000Z');");
  old.close();
  const store = await new Store(join(home, 'data', 'emma.sqlite')).open(); t.after(() => store.close());
  const [row] = store.searchMemory('u', 'Lagos');
  assert.equal(row.content, 'Lives in Lagos'); assert.equal(row.kind, 'fact'); assert.equal(row.importance, 3);
  store.close(); const again = await new Store(join(home, 'data', 'emma.sqlite')).open(); again.close();
});

test('preferences and rules are always in the task memory even when the words do not overlap', async t => {
  const { home, store } = await setup(); t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  store.saveMemory('u', 'style.no_ids', 'Never show WhatsApp IDs in replies', { kind: 'preference', importance: 5, pinned: true });
  store.saveMemory('u', 'fact.pet', 'Has a dog called Biscuit', { kind: 'fact' });
  const memory = store.memoryContext('u', 'Can you locate the community chat');
  assert.equal(memory.some(row => row.key === 'style.no_ids'), true);
  assert.equal(memory.some(row => row.key === 'fact.pet'), false, 'unrelated facts stay out');
  assert.equal(store.searchMemory('u', 'dogs')[0].key, 'fact.pet', 'light stemming matches dogs to dog');
});

test('saving the same fact under a new key updates the existing memory instead of duplicating it', async t => {
  const { home, store } = await setup(); t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  store.saveMemory('u', 'a', 'Prefers short replies');
  const result = store.saveMemory('u', 'b', 'prefers  SHORT replies!');
  assert.equal(result.merged, true); assert.equal(store.memoryStats('u').total, 1);
  store.db.prepare("INSERT INTO agent_memory(actor_id,memory_key,content,updated_at) VALUES('u','dup','Likes tea','2026-01-01T00:00:00.000Z')").run();
  store.db.prepare("INSERT INTO agent_memory(actor_id,memory_key,content,updated_at) VALUES('u','dup2','likes tea','2026-01-02T00:00:00.000Z')").run();
  assert.equal(store.dedupeMemories('u').removed, 1);
});

test('inbound claims recover after a crash without mixing actor episodes or storing binary payloads', async t => {
  const { home, store } = await setup(); t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  const chat = '120363025246125486@g.us';
  const aliceTask = store.createTask({ actorId: 'whatsapp:15551111111', actorRole: 'participant', conversationId: chat, goal: 'Alice private task' });
  const bobTask = store.createTask({ actorId: 'whatsapp:15552222222', actorRole: 'participant', conversationId: chat, goal: 'Bob private task' });
  store.recordEpisode({ actorId: 'whatsapp:15551111111', taskId: aliceTask.id, conversationId: chat, goal: aliceTask.goal, outcome: 'Alice private result' });
  store.recordEpisode({ actorId: 'whatsapp:15552222222', taskId: bobTask.id, conversationId: chat, goal: bobTask.goal, outcome: 'Bob private result' });
  assert.equal(store.searchEpisodes('whatsapp:15552222222', 'private').some(row => row.outcome === 'Alice private result'), false);
  assert.equal(store.searchEpisodes({ actorId: 'whatsapp:15552222222', query: 'private', conversationId: chat, scope: 'actor' }).some(row => row.outcome === 'Alice private result'), false);
  assert.equal(store.searchEpisodes({ actorId: 'whatsapp:15552222222', query: 'private', conversationId: chat, scope: 'chat' }).length, 2);

  const first = store.claimInboundMessage({ conversationId: chat, messageId: 'crashed-message' });
  assert.equal(first.claimed, true);
  store.db.prepare("UPDATE inbound_messages SET updated_at=? WHERE conversation_id=? AND message_id=?").run('2020-01-01T00:00:00.000Z', chat, 'crashed-message');
  const recovered = store.claimInboundMessage({ conversationId: chat, messageId: 'crashed-message', staleAfterMs: 1000 });
  assert.equal(recovered.claimed, true);
  assert.equal(recovered.attempts, 2);

  store.addConversationMessage({ conversationId: chat, senderId: 'whatsapp:15551111111', content: '[image]', messageType: 'image', attachments: [{ kind: 'image', path: '/private/media/image.png', base64: 'secret-binary', bytes: 10 }] });
  const message = store.listConversationMessages(chat)[0];
  assert.equal(message.messageType, 'image');
  assert.equal(JSON.stringify(message.metadata).includes('secret-binary'), false);
  assert.equal(JSON.stringify(message.metadata).includes('/private/media'), false);
});

test('startup sweep makes untouched inbound tasks retryable and quarantines tasks after tool effects', async t => {
  const { home, store } = await setup(); t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  const safe = store.createTask({ actorId: 'u', actorRole: 'owner', conversationId: 'chat', goal: 'safe retry' });
  const risky = store.createTask({ actorId: 'u', actorRole: 'owner', conversationId: 'chat', goal: 'possible side effect' });
  store.updateTask(safe.id, { status: 'running' });
  store.updateTask(risky.id, { status: 'running' });
  for (const [messageId, taskId] of [['safe-message', safe.id], ['risky-message', risky.id]]) {
    store.claimInboundMessage({ conversationId: 'chat', messageId });
    store.updateInboundMessage({ conversationId: 'chat', messageId, status: 'task_created', taskId });
  }
  store.addTaskTrace({ taskId: risky.id, event: 'tool.result', details: { ok: true } });
  assert.equal(store.sweepStuckTasks(), 2);
  assert.equal(store.getTask(safe.id).errorCode, 'TASK_INTERRUPTED');
  assert.equal(store.getInboundMessage('chat', 'safe-message').status, 'retryable');
  assert.equal(store.getInboundMessage('chat', 'risky-message').status, 'needs_attention');
  const redelivery = store.claimInboundMessage({ conversationId: 'chat', messageId: 'safe-message' });
  assert.equal(redelivery.claimed, true);
  const quarantined = store.claimInboundMessage({ conversationId: 'chat', messageId: 'risky-message' });
  assert.equal(quarantined.claimed, false);
  assert.match(quarantined.status, /needs_attention/);
});

test('a failing tool is fed back to the model and the task still completes', async t => {
  const { home, store } = await setup(); t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  const seen = []; let calls = 0;
  const gateway = { async executeOperation() { const error = new Error('rate-overlimit'); error.output = { statusCode: 429 }; throw error; } };
  const provider = { async complete(messages) {
    calls += 1; seen.push(messages[1].content);
    return calls === 1 ? { type: 'tool_call', tool: 'whatsapp_operation', arguments: { operation: 'list_groups' } } : { type: 'final', text: 'WhatsApp is rate limiting me; try again shortly.' };
  } };
  const agent = new AgentRuntime({ store, settings, workspace: join(home, 'w'), provider, gateway });
  const task = await finished(store, (await agent.createTask({ goal: 'find the group' })).id);
  assert.equal(task.status, 'completed');
  assert.match(seen[1], /WHATSAPP_RATE_LIMITED/);
});

test('failure explanation sends provider API diagnostics to the model but not directly to the chat', async t => {
  const { home, store } = await setup(); t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  let received = '';
  const provider = { async complete(messages) {
    received = messages[1].content;
    return { type: 'final', text: 'The model service had a temporary problem, so I could not finish. Please try again shortly.' };
  } };
  const agent = new AgentRuntime({ store, settings, workspace: join(home, 'w'), provider });
  const reply = await agent.explainFailure('Problem: PROVIDER_TRANSIENT Details: HTTP 503 · URL https://model.example · Reference: fbad88ba.', 'PROVIDER_TRANSIENT', 'Safe fallback.');
  assert.match(received, /PROVIDER_TRANSIENT/);
  assert.match(received, /HTTP 503/);
  assert.match(reply, /temporary problem/);
  assert.doesNotMatch(reply, /PROVIDER_TRANSIENT|HTTP 503|fbad88ba|https:\/\//);
});

test('failure explanation uses a non-technical fallback when the model API is unavailable', async t => {
  const { home, store } = await setup(); t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  const provider = { async complete() { throw new Error('HTTP 503 PROVIDER_TRANSIENT api_key=secret-value'); } };
  const agent = new AgentRuntime({ store, settings, workspace: join(home, 'w'), provider });
  const reply = await agent.explainFailure('Technical diagnostic with HTTP 503 and secret.', 'PROVIDER_TRANSIENT', 'Please retry in a moment.');
  assert.equal(reply, 'Please retry in a moment.');
  assert.doesNotMatch(reply, /HTTP|PROVIDER_|secret|Technical diagnostic/);
});

test('repeated tool failures fail the task with the real code, and the failure is remembered as an episode', async t => {
  const { home, store } = await setup(); t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  const gateway = { async executeOperation() { throw new TypeError('Cannot read properties of undefined'); } };
  let n = 0; const provider = { async complete() { n += 1; return { type: 'tool_call', tool: 'whatsapp_operation', arguments: { operation: 'list_groups', limit: n } }; } };
  const agent = new AgentRuntime({ store, settings, workspace: join(home, 'w'), provider, gateway });
  const task = await finished(store, (await agent.createTask({ goal: 'locate Emma GC', actorId: 'u', conversationId: 'chat1' })).id);
  assert.equal(task.status, 'failed'); assert.equal(task.errorCode, 'INTERNAL_TYPEERROR'); assert.notEqual(task.errorCode, 'TASK_FAILED');
  assert.match(store.getTaskFailure(task.id).message, /Cannot read properties/);
  assert.equal(store.searchEpisodes('u', 'locate')[0].status, 'failed');
});

test('a follow-up in the same chat can see the failed task and diagnose it by Reference', async t => {
  const { home, store } = await setup(); t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  const gateway = { async executeOperation() { throw new Error('boom from socket'); }, state: () => ({ state: 'paired', registered: true }) };
  let phase = 'fail'; let followupPrompt = ''; let diagnosis;
  const provider = { async complete(messages) {
    if (phase === 'fail') return { type: 'tool_call', tool: 'whatsapp_operation', arguments: { operation: 'list_groups', limit: Math.random() * 40 + 1 | 0 } };
    followupPrompt ||= messages[1].content;
    if (!diagnosis) { diagnosis = true; return { type: 'tool_call', tool: 'diagnose', arguments: { scope: 'recent_failures' } }; }
    return { type: 'final', text: 'It failed because the socket call threw an error.' };
  } };
  const agent = new AgentRuntime({ store, settings, workspace: join(home, 'w'), provider, gateway });
  const failed = await finished(store, (await agent.createTask({ goal: 'locate Emma GC', actorId: 'u', conversationId: 'chat1' })).id);
  assert.equal(failed.status, 'failed'); phase = 'followup';
  const followup = await finished(store, (await agent.createTask({ goal: 'Why did the task fail', actorId: 'u', conversationId: 'chat1' })).id);
  assert.equal(followup.status, 'completed');
  assert.match(followupPrompt, /locate Emma GC/); assert.match(followupPrompt, /boom from socket/);
  assert.match(followupPrompt, new RegExp(failed.id.slice(0, 8)));
});

test('the identical tool call repeated is stopped instead of looping forever', async t => {
  const { home, store } = await setup(); t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  const provider = { async complete() { return { type: 'tool_call', tool: 'search_memory', arguments: { query: 'x' } }; } };
  const agent = new AgentRuntime({ store, settings, workspace: join(home, 'w'), provider });
  const task = await finished(store, (await agent.createTask({ goal: 'loop' })).id);
  assert.equal(task.errorCode, 'AGENT_LOOP_STUCK');
});

test('an unexpected exception cannot leave a task running forever', async t => {
  const { home, store } = await setup(); t.after(async () => { try { store.close(); } catch {} await rm(home, { recursive: true, force: true }); });
  const provider = { async complete() { return { type: 'final', text: 'ok' }; } };
  const agent = new AgentRuntime({ store, settings, workspace: join(home, 'w'), provider });
  const original = store.completeTask.bind(store); store.completeTask = () => { throw new Error('disk I/O error'); };
  const task = await finished(store, (await agent.createTask({ goal: 'finish' })).id);
  store.completeTask = original;
  assert.equal(task.status, 'failed'); assert.match(store.getTaskFailure(task.id).message, /disk I\/O error/);
});

test('raw WhatsApp IDs are replaced by names unless an ID was asked for', () => {
  const groups = new Map([['120363433178942289@g.us', 'Emma GC']]);
  assert.equal(scrubWhatsAppIds('Found 120363433178942289@g.us and 120363411385283733@g.us', { goal: 'locate Emma GC', groups }), 'Found “Emma GC” and a group');
  assert.equal(scrubWhatsAppIds('Call 2348012345678@s.whatsapp.net', { goal: 'x', groups }), 'Call +2348012345678');
  assert.equal(scrubWhatsAppIds('120363433178942289@g.us', { goal: 'what is the group ID?', groups }), '120363433178942289@g.us');
});

test('normalizeError never reports an unknown failure as a bare TASK_FAILED', () => {
  assert.equal(normalizeError(Object.assign(new Error('rate-overlimit'), { output: { statusCode: 429 } })).code, 'WHATSAPP_RATE_LIMITED');
  assert.equal(normalizeError(new Error('Connection Closed')).code, 'WHATSAPP_CONNECTION_CLOSED');
  assert.equal(normalizeError(new RangeError('bad')).code, 'INTERNAL_RANGEERROR');
  assert.equal(normalizeError('plain string').code, 'TOOL_ERROR');
});

test('diagnose and repair report real state and fix stuck tasks', async t => {
  const { home, store } = await setup(); t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  const stuck = store.createTask({ goal: 'stuck one', actorId: 'u', actorRole: 'agent', conversationId: 'c' }); store.updateTask(stuck.id, { status: 'running' });
  const context = { workspace: home, store, taskId: 't', actorId: 'u', gateway: { state: () => ({ state: 'reconnecting', registered: true }), reconnect: async function () { this.state = () => ({ state: 'paired', registered: true }); } }, settings, env: { CUSTOM_API_KEY: 'secret-value' } };
  const system = await executeTool('diagnose', { scope: 'system' }, context);
  assert.equal(system.database.ok, true); assert.equal(system.provider.keyConfigured, true); assert.equal(JSON.stringify(system).includes('secret-value'), false);
  assert.equal((await executeTool('repair', { action: 'reconnect_whatsapp' }, context)).changed, true);
  assert.equal((await executeTool('repair', { action: 'close_stuck_tasks' }, context)).closed, 1);
  assert.equal(store.getTask(stuck.id).errorCode, 'TASK_INTERRUPTED');
  const detail = await executeTool('diagnose', { scope: 'task', ref: stuck.id.slice(0, 8) }, context);
  assert.equal(detail.failure.code, 'TASK_INTERRUPTED');
  await assert.rejects(executeTool('diagnose', { scope: 'task', ref: 'ffffffff' }, context), { code: 'DIAGNOSE_REF_NOT_FOUND' });
});

test('find_group matches by name and list_groups is cached and rate-limit tolerant', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-groups-')); t.after(() => rm(home, { recursive: true, force: true }));
  let fetches = 0;
  const groups = { 'a@g.us': { id: 'a@g.us', subject: 'Emma GC', participants: [{ id: '1@s.whatsapp.net' }, { id: '2@s.whatsapp.net' }] }, 'b@g.us': { id: 'b@g.us', subject: 'Family', participants: [] } };
  const adapter = new BaileysAdapter({ home, authStateLoader: async () => ({ state: { creds: { registered: true }, keys: {} }, saveCreds: () => {} }), socketFactory: () => ({ ev: { on() {} }, groupFetchAllParticipating: async () => { fetches += 1; if (fetches === 1) throw new Error('rate-overlimit'); return groups; } }) });
  await adapter.initialize(); adapter.status = 'paired';
  const found = await adapter.executeOperation({ operation: 'find_group', query: 'emma gc' });
  assert.deepEqual(found.matches.map(match => [match.subject, match.size]), [['Emma GC', 2]]);
  await adapter.executeOperation({ operation: 'list_groups', query: 'fam' });
  assert.equal(fetches, 2, 'one retry after the rate limit, then served from cache');
  assert.equal((await adapter.executeOperation({ operation: 'find_group', query: 'nothing here' })).matches.length, 0);
  await assert.rejects(adapter.executeOperation({ operation: 'find_group' }), { code: 'WHATSAPP_QUERY_REQUIRED' });
});
