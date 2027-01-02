import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../apps/server/lib/store.mjs';
import {
  AgentRuntime,
  runtimeSystemPrompt,
  semanticSignatureForCall,
  promptForTask,
  looksLikeUnfinishedActionNarration
} from '../apps/agent/engine.mjs';
import { ModelProvider } from '../apps/agent/llm-provider.mjs';
import { parseIntent } from '../apps/agent/intent-parser.mjs';
import { executeShell, executeBaileys } from '../apps/agent/execution-engine.mjs';

function makeTempEnv() {
  const dir = mkdtempSync(join(tmpdir(), 'emma-loop-audit-'));
  const workspace = join(dir, 'ws');
  const dbPath = join(dir, 'emma.sqlite');
  const store = new Store(dbPath);
  return { dir, workspace, store, cleanup: () => { try { store.close?.(); } catch {} rmSync(dir, { recursive: true, force: true }); } };
}

test('ModelProvider enforces timeout even with caller abortSignal and rejects missing custom endpoint', async () => {
  const origFetch = globalThis.fetch;
  const origKey = process.env.OPENAI_API_KEY;
  const origCustomKey = process.env.CUSTOM_API_KEY;
  process.env.OPENAI_API_KEY = 'test-key-1234567890';
  process.env.CUSTOM_API_KEY = 'test-custom-1234567890';

  try {
    // Missing custom endpoint fails fast
    const customProvider = new ModelProvider({ settings: { provider: 'custom', model: 'm', endpoint: '' } });
    await assert.rejects(
      () => customProvider.complete([{ role: 'user', content: 'hi' }]),
      (err) => err?.code === 'PROVIDER_ENDPOINT_MISSING'
    );

    // Timeout aborts fetch even when a non-aborted caller abortSignal is provided
    globalThis.fetch = (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => {
        const e = new Error('aborted');
        e.name = 'AbortError';
        reject(e);
      });
    });
    const callerCtrl = new AbortController();
    const timeoutProvider = new ModelProvider({ settings: { provider: 'openai', model: 'gpt-4o-mini', requestTimeoutMs: 40 } });
    await assert.rejects(
      () => timeoutProvider.complete([{ role: 'user', content: 'hi' }], [], { abortSignal: callerCtrl.signal }),
      (err) => err?.code === 'PROVIDER_TIMEOUT'
    );
    assert.equal(callerCtrl.signal.aborted, false);

    // Usage is forwarded to rateRegulator.reconcileUsage
    let reconciled = null;
    globalThis.fetch = async () => ({
      ok: true,
      json: async () => ({
        choices: [{ message: { content: 'ok' } }],
        usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 }
      })
    });
    const rateRegulator = {
      acquire: async () => ({
        reconcileUsage: (u) => { reconciled = u; },
        release: () => {}
      })
    };
    const res = await timeoutProvider.complete([{ role: 'user', content: 'hi' }], [], { rateRegulator });
    assert.equal(res.text, 'ok');
    assert.deepEqual(reconciled, { inputTokens: 11, outputTokens: 7, totalTokens: 18 });
  } finally {
    globalThis.fetch = origFetch;
    if (origKey === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = origKey;
    if (origCustomKey === undefined) delete process.env.CUSTOM_API_KEY; else process.env.CUSTOM_API_KEY = origCustomKey;
  }
});

test('intent-parser preserves Baileys args.reason and final message/answer fallbacks', () => {
  const b = parseIntent(JSON.stringify({
    intent: 'baileys',
    operation: 'group_participants',
    reason: 'intent meta reason',
    args: { jid: '123@g.us', action: 'remove', reason: 'spam' }
  }));
  assert.equal(b.type, 'execution');
  assert.equal(b.intent.cleanArgs.reason, 'spam');

  const f1 = parseIntent({ type: 'final', message: 'hello from message' });
  assert.equal(f1.type, 'final');
  assert.equal(f1.text, 'hello from message');

  const f2 = parseIntent({ type: 'final', answer: 'hello from answer' });
  assert.equal(f2.type, 'final');
  assert.equal(f2.text, 'hello from answer');
});

test('execution-engine authorizes bg process actions, writes spill file atomically without nested markers, and sets error codes', async () => {
  const env = makeTempEnv();
  const { mkdirSync } = await import('node:fs');
  mkdirSync(env.workspace, { recursive: true });
  try {
    await env.store.open();
    // ps without actorRole fails closed
    await assert.rejects(
      () => executeShell({ processAction: 'ps' }, { workspace: env.workspace, store: env.store, taskId: 't1' }),
      (err) => err?.code === 'AUTHORITY_VERIFICATION_REQUIRED'
    );
    const psRes = await executeShell({ processAction: 'ps' }, { workspace: env.workspace, store: env.store, taskId: 't1', actorRole: 'owner' });
    assert.equal(psRes.ok, true);

    // Large output emits single truncation marker and creates spill file
    const bigRes = await executeShell(
      { command: 'node -e "for (let i=0;i<5000;i++) process.stdout.write(\'LINE-\'+i+\'-\'+\'x\'.repeat(40)+\'\\n\')"' },
      { workspace: env.workspace, store: env.store, taskId: 't-big', actorRole: 'owner' }
    );
    assert.equal(bigRes.ok, true);
    assert.equal(bigRes.stdoutTruncated, true);
    const markers = bigRes.stdout.match(/…\[output truncated\]…/g) || [];
    assert.equal(markers.length, 1);
    assert.ok(bigRes.stdoutPath && existsSync(bigRes.stdoutPath));
    assert.ok(readFileSync(bigRes.stdoutPath, 'utf8').includes('LINE-4999-'));

    // Non-paired gateway sets WHATSAPP_NOT_PAIRED code
    await assert.rejects(
      () => executeBaileys(
        { operation: 'socket_info' },
        { gateway: { state: () => ({ state: 'connecting' }), executeOperation: async () => ({}) }, store: env.store, taskId: 't2', actorRole: 'owner' }
      ),
      (err) => err?.code === 'WHATSAPP_NOT_PAIRED'
    );
  } finally {
    env.cleanup();
  }
});

test('runtimeSystemPrompt documents real raw_query/raw_send schemas and semanticSignatureForCall distinguishes args', () => {
  const sys = runtimeSystemPrompt('/tmp/ws');
  assert.match(sys, /"operation":"raw_query","node":\{"tag":"iq"/);
  assert.match(sys, /"operation":"raw_send","jid":"\.\.\.","content":/);

  assert.notEqual(
    semanticSignatureForCall('whatsapp_operation', { operation: 'send_text', jid: '1@s.whatsapp.net', text: 'hi' }),
    semanticSignatureForCall('whatsapp_operation', { operation: 'send_text', jid: '2@s.whatsapp.net', text: 'bye' })
  );
  assert.notEqual(
    semanticSignatureForCall('run_command', { argv: ['ls', '-la'] }),
    semanticSignatureForCall('run_command', { argv: ['pwd'] })
  );
  assert.notEqual(
    semanticSignatureForCall('whatsapp_operation', { operation: 'raw_query', node: { tag: 'a' } }),
    semanticSignatureForCall('whatsapp_operation', { operation: 'raw_query', node: { tag: 'b' } })
  );
  assert.notEqual(
    semanticSignatureForCall('run_command', { command: 'ls', cwd: 'a' }),
    semanticSignatureForCall('run_command', { command: 'ls', cwd: 'b' })
  );
});

test('engine deduplicates failed WA send records, tracks raw_send, omits unresolved quote aliases, and handles empty replies & oscillation', async () => {
  const env = makeTempEnv();
  const { mkdirSync } = await import('node:fs');
  mkdirSync(env.workspace, { recursive: true });
  try {
    await env.store.open();
    const seenArgs = [];
    const gateway = {
      state: () => ({ state: 'paired' }),
      capabilities: () => ['sendMessage'],
      executeOperation: async (args) => {
        seenArgs.push({ ...args });
        if (args.operation === 'raw_send') {
          throw Object.assign(new Error('socket rejected send'), { code: 'WA_REJECTED' });
        }
        return { ok: true, messageId: 'MSG-OK-1' };
      }
    };

    // 1. Failed raw_send + unresolved quotedMessageId:"current" -> no literal "current", exactly 1 saved_error and 1 processLog row
    const seq1 = [
      JSON.stringify({ intent: 'baileys', operation: 'raw_send', content: { text: 'hello' }, quotedMessageId: 'current', reasoning: 'try send' }),
      'Send failed, done.'
    ];
    let i1 = 0;
    const runtime1 = new AgentRuntime({
      store: env.store,
      workspace: env.workspace,
      gateway,
      provider: { complete: async () => ({ text: seq1[i1++] ?? 'done' }) }
    });
    const t1 = await runtime1.createTask({
      goal: 'send test',
      actorId: 'owner',
      actorRole: 'owner',
      conversationId: '111@s.whatsapp.net'
    });
    await runtime1.running.get(t1.id);

    assert.equal(seenArgs[0].jid, '111@s.whatsapp.net');
    assert.equal(seenArgs[0].quotedMessageId, undefined);
    const savedErrs = env.store.listSavedErrors({ taskId: t1.id });
    assert.equal(savedErrs.length, 1);
    assert.equal(savedErrs[0].code, 'WA_REJECTED');
    const storedT1 = env.store.getTask(t1.id);
    assert.equal(storedT1.taskMemory.processLog.length, 1);
    assert.equal(runtime1.getRecentWaDeliveries('111@s.whatsapp.net').length, 1);
    assert.equal(runtime1.getRecentWaDeliveries('111@s.whatsapp.net')[0].ok, false);

    // 2. Empty model replies retry then fail with MODEL_EMPTY_RESPONSE (1 saved error per empty reply + 1 failTask)
    let emptyCalls = 0;
    const runtime2 = new AgentRuntime({
      store: env.store,
      workspace: env.workspace,
      gateway,
      provider: { complete: async () => { emptyCalls += 1; return { text: '   ' }; } }
    });
    const t2 = await runtime2.createTask({
      goal: 'empty test',
      actorId: 'owner',
      actorRole: 'owner',
      conversationId: 'local-dashboard'
    });
    await runtime2.running.get(t2.id);
    assert.equal(emptyCalls, 3);
    assert.equal(env.store.getTask(t2.id).status, 'failed');

    // 3. Period-2 oscillation trips AGENT_LOOP_STUCK and marks task failed once
    const oscCmds = [
      JSON.stringify({ intent: 'shell', command: 'echo A' }),
      JSON.stringify({ intent: 'shell', command: 'echo B' })
    ];
    let oi = 0;
    const runtime3 = new AgentRuntime({
      store: env.store,
      workspace: env.workspace,
      gateway,
      provider: { complete: async () => ({ text: oscCmds[oi++ % 2] }) }
    });
    const t3 = await runtime3.createTask({
      goal: 'osc test',
      actorId: 'owner',
      actorRole: 'owner',
      conversationId: 'local-dashboard'
    });
    await runtime3.running.get(t3.id);
    const storedT3 = env.store.getTask(t3.id);
    assert.equal(storedT3.status, 'failed');
    assert.equal(storedT3.errorCode, 'AGENT_LOOP_STUCK');
    const oscErrors = env.store.listSavedErrors({ taskId: t3.id }).filter(e => e.source === 'task');
    assert.equal(oscErrors.length, 1);
    assert.match(String(oscErrors[0].message || ''), /oscillation loop/i);

    // 4. promptForTask keeps trust-bounded tool results up to 8500 chars intact
    const longRes = 'A'.repeat(5000);
    const p = promptForTask({ goal: 'g', actorRole: 'owner' }, { toolResults: [{ step: 1, tool: 'run_command', args: '', result: longRes }] }, [], env.workspace);
    assert.ok(p.includes(longRes));
  } finally {
    env.cleanup();
  }
});

test('AgentRuntime nudges premature action-narration replies instead of stopping, and parseIntent catches unfenced broken envelopes', async () => {
  // True positives (should keep the task running)
  assert.equal(looksLikeUnfinishedActionNarration("I'll start by inspecting the workspace structure and the event runtime skill so I can build the antilink module properly against real code, not guesses."), true);
  assert.equal(looksLikeUnfinishedActionNarration("Let me check why that failed."), true);
  assert.equal(looksLikeUnfinishedActionNarration("Okay, I'm going to read the logs now."), true);
  assert.equal(looksLikeUnfinishedActionNarration("I'm inspecting the repo first."), true);

  // False-positive guards (legitimate final replies)
  assert.equal(looksLikeUnfinishedActionNarration("Done — I inspected the workspace and built the antilink module."), false);
  assert.equal(looksLikeUnfinishedActionNarration("I can't inspect the repo right now — permission denied."), false);
  assert.equal(looksLikeUnfinishedActionNarration("Do you want me to start by inspecting the workspace?"), false);
  assert.equal(looksLikeUnfinishedActionNarration("I'll remember that preference for next time."), false);
  assert.equal(looksLikeUnfinishedActionNarration("Here's the design:\n- Rule 1\n- Rule 2\nI'll inspect edge cases later if needed."), false);

  // Unfenced truncated JSON intent after prose must return parse_error, not final
  const broken = parseIntent('I will check the directory {"intent":"shell","command":"ls -la');
  assert.equal(broken.type, 'parse_error');

  // End-to-end runtime recovery when model narrates step 1 instead of emitting JSON intent
  const env = makeTempEnv();
  try {
    await env.store.open();
    const gateway = { state: () => ({ state: 'unpaired' }), capabilities: () => [] };
    let callIdx = 0;
    const seenMessages = [];
    const runtime = new AgentRuntime({
      store: env.store,
      workspace: env.workspace,
      gateway,
      provider: {
        complete: async (messages) => {
          seenMessages.push(messages);
          callIdx += 1;
          if (callIdx === 1) {
            return {
              text: "I'll start by inspecting the workspace structure and the event runtime skill so I can build the antilink module properly against real code, not guesses."
            };
          }
          if (callIdx === 2) {
            return {
              text: JSON.stringify({ intent: 'shell', command: 'echo antilink-checked', reasoning: 'inspect workspace' })
            };
          }
          return { text: 'Checked the workspace and verified the antilink module structure.' };
        }
      }
    });
    const task = await runtime.createTask({
      goal: 'I need you to design an antilink module',
      actorId: 'owner',
      actorRole: 'owner',
      conversationId: 'local-dashboard'
    });
    await runtime.running.get(task.id);
    const stored = env.store.getTask(task.id);
    assert.equal(callIdx, 3);
    assert.equal(stored.status, 'completed');
    assert.equal(stored.result, 'Checked the workspace and verified the antilink module structure.');
    assert.match(seenMessages[1].at(-1).content, /WITHOUT emitting an execution intent envelope/i);

    // Hard cap: repeated narration eventually exits after 2 retries instead of looping forever
    let capCalls = 0;
    const runtimeCap = new AgentRuntime({
      store: env.store,
      workspace: env.workspace,
      gateway,
      provider: {
        complete: async () => {
          capCalls += 1;
          return { text: "I'll start by checking the workspace right now." };
        }
      }
    });
    const capTask = await runtimeCap.createTask({
      goal: 'cap check',
      actorId: 'owner',
      actorRole: 'owner',
      conversationId: 'local-dashboard'
    });
    await runtimeCap.running.get(capTask.id);
    assert.equal(capCalls, 3);
    assert.equal(env.store.getTask(capTask.id).status, 'completed');
  } finally {
    env.cleanup();
  }
});
