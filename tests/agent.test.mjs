import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../apps/server/lib/store.mjs';
import { AgentRuntime, AgentError, validateProposal } from '../apps/agent/engine.mjs';

async function setup() {
  const home = await mkdtemp(join(tmpdir(), 'emma-agent-'));
  const store = await new Store(join(home, 'data', 'emma.sqlite')).open();
  return { home, store };
}

const settings = { provider: 'custom', model: 'test-model', endpoint: 'http://127.0.0.1:1', requestTimeoutMs: 1000, maxRetries: 0, voiceEnabled: false };

test('proposal validation rejects malformed or unknown tool output', () => {
  assert.throws(() => validateProposal({ type: 'tool_call', tool: 'shell', arguments: {} }, 't', 's'), { code: 'CAPABILITY_UNSUPPORTED' });
  assert.throws(() => validateProposal({ type: 'final' }, 't', 's'), { code: 'MODEL_PROPOSAL_INVALID' });
  assert.equal(validateProposal({ type: 'final', text: 'done' }, 't', 's').text, 'done');
});

test('agent executes a read-only tool then returns a verified final response', async t => {
  const { home, store } = await setup(); t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  const provider = { calls: 0, async complete() { this.calls += 1; return this.calls === 1 ? { type: 'tool_call', tool: 'list_files', arguments: { path: '.' } } : { type: 'final', text: 'I inspected the workspace.' }; } };
  const agent = new AgentRuntime({ store, settings, workspace: join(home, 'workspace'), provider });
  const created = await agent.createTask({ goal: 'Inspect the workspace.' });
  for (let i = 0; i < 20 && !['completed', 'failed', 'waiting_for_approval'].includes(store.getTask(created.id).status); i += 1) await new Promise(resolve => setTimeout(resolve, 10));
  const task = store.getTask(created.id);
  assert.equal(task.status, 'completed'); assert.equal(task.result, 'I inspected the workspace.'); assert.equal(store.listTaskTraces(created.id).some(x => x.event === 'tool.result'), true);
});

test('workspace writes stop at plan review and require matching approval', async t => {
  const { home, store } = await setup(); t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  const provider = { calls: 0, async complete() { this.calls += 1; return this.calls === 1 ? { type: 'plan_review', steps: [{ description: 'Write a file', tool: 'write_file', sideEffects: ['workspace-write'] }] } : this.calls === 2 ? { type: 'tool_call', tool: 'write_file', arguments: { path: 'notes.txt', content: 'hello' } } : { type: 'final', text: 'File written.' }; } };
  const agent = new AgentRuntime({ store, settings, workspace: join(home, 'workspace'), provider });
  const created = await agent.createTask({ goal: 'Create notes.txt with hello.' });
  for (let i = 0; i < 20 && store.getTask(created.id).status !== 'waiting_for_approval'; i += 1) await new Promise(resolve => setTimeout(resolve, 10));
  const waiting = store.getTask(created.id); assert.equal(waiting.status, 'waiting_for_approval'); assert.ok(waiting.checkpoint.planHash);
  await assert.rejects(agent.approve(created.id, 'wrong'), { code: 'APPROVAL_MISMATCH' });
  await agent.approve(created.id, waiting.checkpoint.planHash);
  for (let i = 0; i < 20 && store.getTask(created.id).status === 'running'; i += 1) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(store.getTask(created.id).status, 'completed'); assert.equal(await readFile(join(home, 'workspace', 'notes.txt'), 'utf8'), 'hello');
});

test('agent refuses provider use when credentials are absent', async t => {
  const { home, store } = await setup(); t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  const agent = new AgentRuntime({ store, settings: { ...settings, provider: 'openai' }, workspace: join(home, 'workspace'), provider: { complete: async () => { throw new AgentError('PROVIDER_NOT_CONFIGURED', 'missing'); } } });
  const created = await agent.createTask({ goal: 'Do a task.' });
  for (let i = 0; i < 20 && store.getTask(created.id).status === 'running'; i += 1) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(store.getTask(created.id).status, 'failed'); assert.equal(store.getTask(created.id).errorCode, 'PROVIDER_NOT_CONFIGURED');
});
