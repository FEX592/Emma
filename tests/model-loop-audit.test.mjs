import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../apps/server/lib/store.mjs';
import { AgentRuntime, OpenAIProvider } from '../apps/agent/engine.mjs';

const BASE_SETTINGS = {
  provider: 'custom',
  model: 'test-model',
  endpoint: 'https://example.invalid/v1',
  requestTimeoutMs: 5000,
  maxRetries: 0
};

async function makeTempEnv(t) {
  const home = await mkdtemp(join(tmpdir(), 'emma-model-audit-'));
  const workspace = join(home, 'workspace');
  await mkdir(workspace, { recursive: true });
  const store = await new Store(join(home, 'data', 'emma.sqlite')).open();
  t.after(async () => {
    try { store.close(); } catch {}
    await rm(home, { recursive: true, force: true });
  });
  return { home, workspace, store };
}

test('OpenAIProvider skips conflicting proposal suffix when strictJsonSchema=true', async t => {
  const originalFetch = globalThis.fetch;
  const capturedBodies = [];
  globalThis.fetch = async (_url, opts) => {
    capturedBodies.push(JSON.parse(opts.body));
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ choices: [{ message: { content: '{"shouldReply":false,"decision":"watch","reason":"ok"}' } }] })
    };
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const provider = new OpenAIProvider({
    settings: {
      provider: 'openai',
      endpoint: 'https://api.example.invalid/v1',
      model: 'gpt-test',
      maxRetries: 0
    },
    env: {
      OPENAI_API_KEY: 'test-key'
    }
  });

  await provider.complete(
    [{ role: 'system', content: 'Return {"shouldReply":false}.' }, { role: 'user', content: 'hi' }],
    [],
    { jsonMode: true, effort: 'low', strictJsonSchema: true }
  );
  await provider.complete(
    [{ role: 'system', content: 'Agent prompt' }, { role: 'user', content: 'hi' }],
    [],
    { jsonMode: true }
  );

  assert.equal(capturedBodies.length, 2);
  assert.ok(!capturedBodies[0].messages[0].content.includes('Return exactly one JSON proposal object'));
  assert.equal(capturedBodies[0].reasoning_effort, 'low');
  assert.equal(capturedBodies[0].response_format?.type, 'json_object');
  assert.ok(capturedBodies[1].messages[0].content.includes('Return exactly one JSON proposal object'));
});

test('auxiliary model calls use low effort, strictJsonSchema, and slimmed non-bloated payloads', async t => {
  const { workspace, store } = await makeTempEnv(t);
  const calls = [];

  const provider = {
    async complete(messages, _tools, options) {
      calls.push({ messages, options: options || {} });
      const sys = String(messages?.[0]?.content || '');
      if (sys.includes('## Inbound WhatsApp message screening')) {
        return { shouldReply: false, decision: 'watch', reason: 'quiet' };
      }
      if (sys.includes('pre-action checker')) {
        return { action: 'proceed' };
      }
      if (sys.includes('pre-send reviewer')) {
        return { action: 'send', text: 'Reviewed reply~', confirmation: { confirmed: true, verified: ['checked'], missing: [] } };
      }
      if (sys.includes('internal/system notification')) {
        return { shouldSend: true, delivery: 'text', quote: false, text: 'Heads up~', reason: 'clear' };
      }
      if (sys.includes('short, plain, helpful update after a task failed')) {
        return { type: 'final', text: 'It hit a missing file path; check the path and try again.' };
      }
      return { type: 'final', text: 'On it right now~' };
    }
  };

  const gateway = {
    state: () => ({ state: 'paired' }),
    capabilities: () => ['send_text', 'send_media', 'fetchStatus', 'groupMetadata'],
    executeOperation: async () => ({ ok: true })
  };

  const runtime = new AgentRuntime({
    workspace,
    store,
    settings: BASE_SETTINGS,
    provider,
    gateway,
    rethinkActions: true
  });

  await runtime.screenInboundMessage({
    text: 'hey emma',
    chatId: '15551234567@s.whatsapp.net',
    actorId: 'whatsapp:15551234567',
    senderName: 'Owner',
    isOwner: true
  });

  const task = store.createTask({
    goal: 'Run diagnostics and send group status',
    actorId: 'local-owner',
    actorRole: 'owner',
    conversationId: '15551234567@s.whatsapp.net'
  });

  await runtime.rethinkAction({
    task,
    context: {
      toolResults: [{ step: 1, tool: 'read_file', args: { path: 'a.txt' }, result: { ok: true, content: 'x'.repeat(2000) } }],
      toolCallHistory: [{ id: 1, step: 1, batchSize: 1, tool: 'read_file', argHint: 'a.txt', status: 'ok', outcomeHint: '1L: x' }]
    },
    call: { tool: 'run_command', arguments: { command: 'echo test' } },
    tools: [{ name: 'run_command' }, { name: 'read_file' }],
    liveCaps: new Set(['send_text', 'fetchStatus']),
    allowModelCheck: true
  });

  await runtime.rethinkAction({
    task,
    context: { toolResults: [] },
    call: { tool: 'whatsapp_operation', arguments: { operation: 'delete_message', jid: '15551234567@s.whatsapp.net', messageId: 'm1' } },
    tools: [{ name: 'whatsapp_operation' }],
    liveCaps: new Set(['send_text', 'sendMessage']),
    allowModelCheck: true
  });

  await runtime.reviewResponse({
    task,
    context: {
      reviewRoundsUsed: 1,
      activePlan: [{ id: 'p1', title: 'Check', status: 'completed' }],
      todoList: [{ id: 't1', title: 'Check', status: 'completed' }],
      memories: Array.from({ length: 15 }, (_, i) => ({ key: `k${i}`, content: `v${i}` })),
      transcript: Array.from({ length: 15 }, (_, i) => ({ role: 'user', content: `msg ${i}` })),
      toolResults: Array.from({ length: 10 }, (_, i) => ({ step: i + 1, tool: 'read_file', args: { path: `f${i}` }, result: { ok: true, content: 'y'.repeat(1200) } }))
    },
    proposal: { type: 'final', text: 'Done testing~' }
  });

  await runtime.composeSystemNotification({ kind: 'task_done', chatId: '15551234567@s.whatsapp.net', event: { ok: true } });
  await runtime.explainFailure('ENOENT opening foo.txt', 'ENOENT');
  await runtime.generateTaskAck({ goal: 'Check server logs', senderName: 'Owner', isGroup: false });

  assert.equal(calls.length, 7);

  // 0: screenInboundMessage
  assert.deepEqual(calls[0].options, { jsonMode: true, effort: 'low', strictJsonSchema: true });

  // 1: rethinkAction (run_command -> no allowedTools/liveWhatsappCapabilities bloat)
  assert.deepEqual(calls[1].options, { jsonMode: true, effort: 'low', strictJsonSchema: true });
  const rethinkCmdPayload = JSON.parse(calls[1].messages[1].content);
  assert.equal('allowedTools' in rethinkCmdPayload.availability, false);
  assert.equal('liveWhatsappCapabilities' in rethinkCmdPayload.availability, false);
  assert.equal('parallelTasks' in rethinkCmdPayload, false);

  // 2: rethinkAction (whatsapp_operation -> includes liveWhatsappCapabilities)
  const rethinkWaPayload = JSON.parse(calls[2].messages[1].content);
  assert.ok(Array.isArray(rethinkWaPayload.availability.liveWhatsappCapabilities));

  // 3: reviewResponse -> slimmed + reviewRounds
  assert.deepEqual(calls[3].options, { jsonMode: true, effort: 'low', strictJsonSchema: true });
  const reviewPayload = JSON.parse(calls[3].messages[1].content);
  assert.deepEqual(reviewPayload.reviewRounds, { used: 1, max: 2 });
  assert.equal('activePlan' in reviewPayload, false);
  assert.equal('todoSummary' in reviewPayload, false);
  assert.equal(reviewPayload.memories.length, 8);
  assert.equal(reviewPayload.recentTranscript.length, 10);
  assert.equal(reviewPayload.toolResults.length, 5);

  // 4: composeSystemNotification
  assert.deepEqual(calls[4].options, { jsonMode: true, effort: 'low', strictJsonSchema: true });
  // 5: explainFailure
  assert.deepEqual(calls[5].options, { jsonMode: true, effort: 'low' });
  // 6: generateTaskAck
  assert.deepEqual(calls[6].options, { jsonMode: true, effort: 'low' });
});

test('compact tool ledger retains semantic outcomeHints after PROMPT_RESULT_KEEP trims old toolResults', async t => {
  const { workspace, store } = await makeTempEnv(t);
  await writeFile(join(workspace, 'notes.txt'), 'line-1\nline-2\nline-3\n');

  let step = 0;
  let lastPrompt = '';
  const provider = {
    async complete(messages) {
      step += 1;
      if (step === 1) return { type: 'tool_call', tool: 'read_file', arguments: { path: 'notes.txt' } };
      if (step <= 9) return { type: 'tool_call', tool: 'run_command', arguments: { command: `echo run-${step}` } };
      lastPrompt = String(messages?.[1]?.content || '');
      return { type: 'final', text: 'All 9 steps inspected cleanly.' };
    }
  };

  const runtime = new AgentRuntime({ workspace, store, settings: BASE_SETTINGS, provider, rethinkActions: false });
  const task = store.createTask({
    goal: 'Inspect notes and run 8 commands',
    actorId: 'local-owner',
    actorRole: 'owner',
    conversationId: 'local-dashboard'
  });
  const done = await runtime.run(task.id);

  assert.equal(done.status, 'completed');
  // Detailed toolResults window should now keep only the latest 6 results (steps 4..9), pruning step 1's full payload
  assert.ok(!lastPrompt.includes('"notes.txt"'), 'full toolResults JSON should prune older entries beyond keep=6');
  // Compact ledger must still retain step 1's semantic outcomeHint!
  assert.match(lastPrompt, /s1 read_file\(notes\.txt\) -> ok \| 4L: line-1/);
  assert.match(lastPrompt, /s9 run_command\(echo run-9\) -> ok \| exit=0 \| run-9/);
});

test('concurrent sibling tasks share live parallelTasks coordination across prompts, screening, and cleanup', async t => {
  const { workspace, store } = await makeTempEnv(t);
  const chatId = '120363025246125486@g.us';

  let releaseSlowTool;
  const slowToolStarted = new Promise(resolve => {
    releaseSlowTool = null;
    // replaced dynamically below
    resolve;
  });
  let markSlowStarted;
  const startedSignal = new Promise(resolve => { markSlowStarted = resolve; });
  let releaseToolPromise;
  const toolWaiter = new Promise(resolve => { releaseToolPromise = resolve; });

  const gateway = {
    state: () => ({ state: 'paired', adapter: 'baileys', registered: true }),
    capabilities: () => ['send_text', 'groupMetadata'],
    executeOperation: async args => {
      if (args.operation === 'groupMetadata') {
        markSlowStarted();
        await toolWaiter;
        return { ok: true, id: chatId, subject: 'Dev Group' };
      }
      return { ok: true, messageId: 'MSG-A1' };
    }
  };

  const seenPromptsB = [];
  const seenScreenPayloads = [];
  const providerA = {
    step: 0,
    async complete(messages) {
      const sys = String(messages?.[0]?.content || '');
      if (sys.includes('pre-action checker') || sys.includes('pre-send reviewer')) {
        return sys.includes('pre-send reviewer')
          ? { action: 'send', text: 'Task A done~', confirmation: { confirmed: true, verified: ['read'], missing: [] } }
          : { action: 'proceed' };
      }
      providerA.step += 1;
      if (providerA.step === 1) {
        return { type: 'tool_call', tool: 'whatsapp_operation', arguments: { operation: 'groupMetadata', jid: chatId } };
      }
      if (providerA.step === 2) {
        return { type: 'tool_call', tool: 'whatsapp_operation', arguments: { operation: 'send_text', jid: chatId, text: 'Checked the group history for you~' } };
      }
      return { type: 'no_reply', intent: 'already sent via whatsapp_operation' };
    }
  };

  const providerB = {
    async complete(messages) {
      const sys = String(messages?.[0]?.content || '');
      if (sys.includes('## Inbound WhatsApp message screening')) {
        seenScreenPayloads.push(JSON.parse(String(messages?.[1]?.content || '{}')));
        return { shouldReply: false, decision: 'watch', reason: 'handled_by_active_task' };
      }
      seenPromptsB.push(String(messages?.[1]?.content || ''));
      return { type: 'final', text: 'Coordinated cleanly with Task A~' };
    }
  };

  const runtime = new AgentRuntime({
    workspace,
    store,
    settings: BASE_SETTINGS,
    provider: {
      async complete(messages, tools, opts) {
        const sys = String(messages?.[0]?.content || '');
        const user = String(messages?.[1]?.content || '');
        if (sys.includes('## Inbound WhatsApp message screening')) return providerB.complete(messages, tools, opts);
        if (user.includes('Task goal: Second parallel task') || user.includes('Goal: Second parallel task') || (user.includes('Second parallel task in same group') && !user.includes('Task goal: Handle first slow task'))) {
          return providerB.complete(messages, tools, opts);
        }
        if (user.includes('Handle first slow task')) return providerA.complete(messages, tools, opts);
        return providerB.complete(messages, tools, opts);
      }
    },
    gateway,
    rethinkActions: false
  });

  const taskA = await runtime.createTask({
    goal: 'Handle first slow task in group',
    actorId: 'whatsapp:15551234567',
    actorRole: 'owner',
    conversationId: chatId
  });

  await startedSignal;

  // While Task A is mid-tool execution:
  // 1) Task B sees Task A in Parallel / active sibling tasks with live inFlight tool call
  const taskB = await runtime.createTask({
    goal: 'Second parallel task in same group',
    actorId: 'whatsapp:15551234567',
    actorRole: 'owner',
    conversationId: chatId
  });
  await runtime.running.get(taskB.id);

  assert.equal(seenPromptsB.length, 1);
  assert.match(seenPromptsB[0], /Parallel \/ active sibling tasks/);
  assert.match(seenPromptsB[0], /Handle first slow task in group/);
  assert.match(seenPromptsB[0], /whatsapp_operation\(groupMetadata/);

  // 2) Inbound screening for duplicate follow-up sees parallelTasks AND handled_by_active_task bypasses unnecessary recheck
  const screenRes = await runtime.screenInboundMessage({
    text: 'Check that group history?',
    chatId,
    actorId: 'whatsapp:15551234567',
    senderName: 'Owner',
    isOwner: true,
    isGroup: true,
    isTagged: true
  });
  assert.equal(seenScreenPayloads.length, 1, 'should not run extra recheck when reason is handled_by_active_task');
  assert.ok(seenScreenPayloads[0].parallelTasks?.siblings?.[0]?.inFlight?.length >= 1);
  assert.equal(screenRes.shouldReply, false);
  assert.equal(screenRes.reason, 'handled_by_active_task');

  // Let Task A finish sending its reply
  releaseToolPromise();
  await runtime.running.get(taskA.id);

  // After finishing, activeTaskStates should be cleaned up while recentCompletedTaskStates surfaces recentChatSends
  assert.equal(runtime.activeTaskStates.has(taskA.id), false);
  const postSnap = runtime.getParallelTasksSnapshot({ conversationId: chatId });
  assert.ok(postSnap?.siblings?.some(r => r.goal.includes('Handle first slow task') && r.status === 'completed'));
  assert.ok(postSnap?.recentChatSends?.some(s => /checked the group history/i.test(s)));
  void slowToolStarted;
});

test('early 2nd-strike loop warning nudges pivot before loop break, and loop recovery blocks meta/blocked repeats', async t => {
  const { workspace, store } = await makeTempEnv(t);
  await writeFile(join(workspace, 'data.txt'), 'ok-data');

  // 1) 2nd-strike warning fires before step 3 break, allowing immediate pivot on step 3
  let stepPivot = 0;
  let sawEarlyWarningOnStep3 = false;
  const pivotRuntime = new AgentRuntime({
    workspace,
    store,
    settings: BASE_SETTINGS,
    rethinkActions: false,
    provider: {
      async complete(messages) {
        stepPivot += 1;
        const prompt = String(messages?.[1]?.content || '');
        if (stepPivot <= 2) {
          return { type: 'tool_call', tool: 'read_file', arguments: { path: 'data.txt' } };
        }
        sawEarlyWarningOnStep3 = /Early loop warning: read_file\(data\.txt\) returned identical output twice/i.test(prompt);
        return { type: 'final', text: 'Pivoted on step 3 cleanly!' };
      }
    }
  });
  const pivotTask = store.createTask({ goal: 'Early pivot test', actorId: 'local-owner', actorRole: 'owner', conversationId: 'local-dashboard' });
  const pivotDone = await pivotRuntime.run(pivotTask.id);
  assert.equal(pivotDone.status, 'completed');
  assert.equal(sawEarlyWarningOnStep3, true);
  assert.equal(store.listTaskTraces(pivotTask.id).some(tr => tr.event === 'task.paused'), false);

  // 2) When loop break pauses, recovery rejects plan_review / previously blocked signature and keeps task paused
  let recoveryCalls = 0;
  let sawDirective = false;
  const blockedRuntime = new AgentRuntime({
    workspace,
    store,
    settings: BASE_SETTINGS,
    rethinkActions: false,
    provider: {
      async complete(messages) {
        const prompt = String(messages?.[1]?.content || '');
        if (/LOOP RECOVERY DIRECTIVE/i.test(prompt)) {
          recoveryCalls += 1;
          sawDirective = /FORBIDDEN now: returning plan_review/i.test(prompt);
          return { type: 'plan_review', intent: 'replan', steps: [{ id: 'p1', title: 'Looping plan', status: 'pending' }] };
        }
        return { type: 'tool_call', tool: 'run_command', arguments: { command: 'echo repeat-same' } };
      }
    }
  });
  const blockedTask = store.createTask({ goal: 'Reject plan_review in loop recovery', actorId: 'local-owner', actorRole: 'owner', conversationId: 'local-dashboard' });
  const blockedPaused = await blockedRuntime.run(blockedTask.id);
  assert.equal(blockedPaused.status, 'paused');
  assert.equal(recoveryCalls, 1);
  assert.equal(sawDirective, true);
  assert.equal(store.listTaskTraces(blockedTask.id).some(tr => tr.event === 'task.resumed'), false);
});
