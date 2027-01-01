import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../apps/server/lib/store.mjs';
import { AgentRuntime } from '../apps/agent/engine.mjs';
import { parseIntent } from '../apps/agent/intent-parser.mjs';

async function makeEnv() {
  const home = mkdtempSync(join(tmpdir(), 'emma-err-recovery-'));
  const workspace = join(home, 'workspace');
  mkdirSync(workspace, { recursive: true });
  const store = new Store(join(home, 'emma.sqlite'));
  await store.open();
  return {
    home,
    workspace,
    store,
    cleanup() {
      try { store.close(); } catch {}
      try { rmSync(home, { recursive: true, force: true }); } catch {}
    }
  };
}

test('invalid quick-action command feeds error to model instead of aborting task', async () => {
  const env = await makeEnv();
  try {
    const prompts = [];
    let calls = 0;
    const runtime = new AgentRuntime({
      store: env.store,
      workspace: env.workspace,
      provider: {
        complete: async (messages) => {
          calls += 1;
          prompts.push(messages.map(m => `${m.role}:${m.content}`).join('\n'));
          return JSON.stringify({
            type: 'final',
            text: 'Quick action command was invalid, so I handled it directly for you.'
          });
        }
      }
    });

    const task = await runtime.createTask({
      goal: 'Run bad quick action',
      actorId: 'owner',
      actorRole: 'owner',
      conversationId: 'local-dashboard',
      screeningContext: {
        directQuickAction: { command: 'not-a-slash-command', params: {} }
      }
    });
    await runtime.running.get(task.id);

    const done = env.store.getTask(task.id);
    assert.equal(calls, 1);
    assert.equal(done.status, 'completed');
    assert.match(done.result, /handled it directly/i);
    assert.match(prompts[0], /QUICK_ACTION_COMMAND_INVALID/);
    assert.equal(env.store.listSavedErrors({ taskId: task.id }).length >= 1, true);
  } finally {
    env.cleanup();
  }
});

test('pre-loop group policy change does not kill task before consulting model', async () => {
  const env = await makeEnv();
  try {
    const group = '120363025246125486@g.us';
    env.store.setSetting('whatsapp.chatAccess', {
      dmPolicy: 'all',
      groupPolicy: 'allowlist',
      groupJids: [],
      blockedGroupJids: [],
      nonOwnerTools: 'chat'
    });

    const prompts = [];
    const runtime = new AgentRuntime({
      store: env.store,
      workspace: env.workspace,
      provider: {
        complete: async (messages) => {
          prompts.push(messages.map(m => m.content).join('\n'));
          return JSON.stringify({ type: 'no_reply' });
        }
      }
    });

    const task = await runtime.createTask({
      goal: 'Reply in group',
      actorId: 'whatsapp:15557654321',
      actorRole: 'participant',
      conversationId: group
    });
    await runtime.running.get(task.id);

    const done = env.store.getTask(task.id);
    assert.equal(done.status, 'completed');
    assert.equal(done.resultType, 'no_reply');
    assert.match(prompts[0], /GROUP_POLICY_CHANGED/);
  } finally {
    env.cleanup();
  }
});

test('mid-task tool TypeError, malformed toolCalls JSON, and Baileys failures go to model to recover', async () => {
  const env = await makeEnv();
  try {
    let calls = 0;
    const prompts = [];
    const runtime = new AgentRuntime({
      store: env.store,
      workspace: env.workspace,
      gateway: {
        state: () => ({ state: 'paired' }),
        capabilities: () => ['sendMessage'],
        executeOperation: async (args) => {
          if (args.operation === 'bad_op') {
            throw new TypeError('Cannot read properties of undefined (reading "jid")');
          }
          return { ok: true, id: 'ok-1' };
        }
      },
      provider: {
        complete: async (messages) => {
          calls += 1;
          prompts.push(messages.map(m => m.content).join('\n'));
          if (calls === 1) {
            return {
              text: '',
              toolCalls: [{ function: { name: 'run_command', arguments: '{not valid json' } }]
            };
          }
          if (calls === 2) {
            return JSON.stringify({ intent: 'baileys', operation: 'bad_op', jid: '111@s.whatsapp.net' });
          }
          return 'Recovered from both malformed arguments and the TypeError.';
        }
      }
    });

    const task = await runtime.createTask({
      goal: 'Recover from mixed errors',
      actorId: 'owner',
      actorRole: 'owner',
      conversationId: 'local-dashboard'
    });
    await runtime.running.get(task.id);

    const done = env.store.getTask(task.id);
    assert.equal(calls, 3);
    assert.equal(done.status, 'completed');
    assert.match(done.result, /Recovered from both/);
    assert.match(prompts[1], /TOOL_ARGS_PARSE_ERROR/);
    assert.match(prompts[2], /INTERNAL_TYPEERROR/);
  } finally {
    env.cleanup();
  }
});

test('malformed JSON intent envelope returns parse error to model instead of sending broken JSON to user', async () => {
  const parsed = parseIntent('{"intent":"shell","command":"echo unclosed');
  assert.equal(parsed.type, 'parse_error');
  assert.equal(parsed.errorCode, 'INTENT_JSON_PARSE_ERROR');

  const env = await makeEnv();
  try {
    let calls = 0;
    const prompts = [];
    const runtime = new AgentRuntime({
      store: env.store,
      workspace: env.workspace,
      provider: {
        complete: async (messages) => {
          calls += 1;
          prompts.push(messages.map(m => m.content).join('\n'));
          if (calls === 1) return '{"intent":"shell","command":"echo broken';
          if (calls === 2) return JSON.stringify({ intent: 'shell', command: 'echo fixed-ok' });
          return JSON.stringify({ type: 'final', text: 'Shell ran fixed-ok after repairing JSON.' });
        }
      }
    });

    const task = await runtime.createTask({
      goal: 'Run echo test',
      actorId: 'owner',
      actorRole: 'owner',
      conversationId: 'local-dashboard'
    });
    await runtime.running.get(task.id);

    const done = env.store.getTask(task.id);
    assert.equal(calls, 3);
    assert.equal(done.status, 'completed');
    assert.match(done.result, /fixed-ok/);
    assert.match(prompts[1], /INTENT_JSON_PARSE_ERROR/);
  } finally {
    env.cleanup();
  }
});

test('mid-task provider context error and transient completeTask failure go back to model to finish cleanly', async () => {
  const env = await makeEnv();
  try {
    let providerCalls = 0;
    let completeFailOnce = true;
    const origCompleteTask = env.store.completeTask.bind(env.store);
    env.store.completeTask = (...args) => {
      if (completeFailOnce) {
        completeFailOnce = false;
        throw new Error('SQLITE_BUSY: temporary lock');
      }
      return origCompleteTask(...args);
    };

    const prompts = [];
    const runtime = new AgentRuntime({
      store: env.store,
      workspace: env.workspace,
      provider: {
        complete: async (messages) => {
          providerCalls += 1;
          prompts.push(messages.map(m => m.content).join('\n'));
          if (providerCalls === 1) {
            return JSON.stringify({ intent: 'shell', command: 'echo step1' });
          }
          if (providerCalls === 2) {
            const ctxErr = new Error('maximum context length exceeded');
            ctxErr.code = 'PROVIDER_BAD_REQUEST';
            throw ctxErr;
          }
          if (providerCalls === 3) {
            return JSON.stringify({ type: 'final', text: 'Recovered from context error, attempting save.' });
          }
          return JSON.stringify({ type: 'final', text: 'Final save succeeded after temporary DB lock error.' });
        }
      }
    });

    const task = await runtime.createTask({
      goal: 'Survive mid-task provider and store errors',
      actorId: 'owner',
      actorRole: 'owner',
      conversationId: 'local-dashboard'
    });
    await runtime.running.get(task.id);

    const done = env.store.getTask(task.id);
    assert.equal(providerCalls, 4);
    assert.equal(done.status, 'completed');
    assert.match(done.result, /Final save succeeded/);
    assert.match(prompts[2], /PROVIDER_BAD_REQUEST|context length/);
    assert.match(prompts[3], /SQLITE_BUSY/);
  } finally {
    env.cleanup();
  }
});

test('model stopping with pause notifies user and loop guard still terminates infinite identical error loops', async () => {
  const env = await makeEnv();
  try {
    // 1. Model itself decides to stop/pause on an error to notify the user
    const pauseRuntime = new AgentRuntime({
      store: env.store,
      workspace: env.workspace,
      gateway: {
        state: () => ({ state: 'paired' }),
        capabilities: () => [],
        executeOperation: async () => {
          throw Object.assign(new Error('Permission required by owner'), { code: 'ACCESS_DENIED' });
        }
      },
      provider: {
        complete: async () => JSON.stringify({
          type: 'pause',
          reason: 'needs_owner_permission',
          text: 'I stopped here because owner approval is required.'
        })
      }
    });
    const tPause = await pauseRuntime.createTask({
      goal: 'Paused notification check',
      actorId: 'owner',
      actorRole: 'owner',
      conversationId: 'local-dashboard'
    });
    await pauseRuntime.running.get(tPause.id);
    const paused = env.store.getTask(tPause.id);
    assert.equal(paused.status, 'paused');
    assert.equal(paused.checkpoint?.pausedAtPhase, 'model_decision');
    assert.match(paused.result, /owner approval is required/);

    // 2. Identical non-progress errors trigger loop guard (AGENT_LOOP_STUCK)
    let loopCalls = 0;
    const loopRuntime = new AgentRuntime({
      store: env.store,
      workspace: env.workspace,
      gateway: {
        state: () => ({ state: 'paired' }),
        capabilities: () => ['discover'],
        executeOperation: async () => {
          throw Object.assign(new Error('Persistent gateway down'), { code: 'GATEWAY_OFFLINE' });
        }
      },
      provider: {
        complete: async () => {
          loopCalls += 1;
          return JSON.stringify({ intent: 'baileys', operation: 'discover' });
        }
      }
    });
    const tLoop = await loopRuntime.createTask({
      goal: 'Loop guard check',
      actorId: 'owner',
      actorRole: 'owner',
      conversationId: 'local-dashboard'
    });
    await loopRuntime.running.get(tLoop.id);
    const stuck = env.store.getTask(tLoop.id);
    assert.equal(stuck.status, 'failed');
    assert.equal(stuck.errorCode, 'AGENT_LOOP_STUCK');
    assert.equal(loopCalls <= 5, true);
  } finally {
    env.cleanup();
  }
});

test('transient provider failure retries and mid-task group policy change inside executeToolCall routes to model', async () => {
  const env = await makeEnv();
  try {
    const group = '120363025246125486@g.us';
    env.store.setSetting('whatsapp.chatAccess', {
      dmPolicy: 'all',
      groupPolicy: 'allowlist',
      groupJids: [group],
      blockedGroupJids: [],
      nonOwnerTools: 'chat'
    });

    let calls = 0;
    const prompts = [];
    const runtime = new AgentRuntime({
      store: env.store,
      workspace: env.workspace,
      provider: {
        complete: async (messages) => {
          calls += 1;
          prompts.push(messages.map(m => m.content).join('\n'));
          if (calls === 1) {
            const err = new Error('HTTP 503 temporary outage');
            err.code = 'PROVIDER_TRANSIENT';
            err.retryable = true;
            throw err;
          }
          if (calls === 2) {
            // Simulate owner tightening policy mid-task right before model's shell/wa attempt
            env.store.setSetting('whatsapp.chatAccess', {
              dmPolicy: 'all',
              groupPolicy: 'disabled',
              groupJids: [],
              blockedGroupJids: [],
              nonOwnerTools: 'chat'
            });
            return JSON.stringify({ intent: 'shell', command: 'echo should-hit-policy-inside-tool' });
          }
          if (calls === 3) {
            // Model now receives GROUP_POLICY_CHANGED and chooses an error-aware reply or no_reply
            return JSON.stringify({ type: 'final', text: 'Group messaging was disabled mid-task so I stopped safely.' });
          }
          return 'done';
        }
      }
    });

    const task = await runtime.createTask({
      goal: 'Run command in group',
      actorId: 'whatsapp:15557654321',
      actorRole: 'participant',
      conversationId: group
    });
    await runtime.running.get(task.id);

    const done = env.store.getTask(task.id);
    assert.equal(calls, 3);
    assert.equal(done.status, 'completed');
    assert.match(done.result, /disabled mid-task/i);
    assert.match(prompts[2], /GROUP_POLICY_CHANGED/);
  } finally {
    env.cleanup();
  }
});

test('missing provider still fails immediately with PROVIDER_NOT_CONFIGURED', async () => {
  const env = await makeEnv();
  try {
    const runtime = new AgentRuntime({
      store: env.store,
      workspace: env.workspace,
      provider: null
    });
    const task = await runtime.createTask({
      goal: 'Cannot call missing provider',
      actorId: 'owner',
      actorRole: 'owner',
      conversationId: 'local-dashboard'
    });
    await runtime.running.get(task.id);
    const done = env.store.getTask(task.id);
    assert.equal(done.status, 'failed');
    assert.equal(done.errorCode, 'PROVIDER_NOT_CONFIGURED');
  } finally {
    env.cleanup();
  }
});

