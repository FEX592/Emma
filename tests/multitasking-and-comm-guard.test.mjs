import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AgentRuntime,
  validateProposal
} from '../apps/agent/engine.mjs';
import {
  assessActiveTaskOverlap,
  detectParallelConflicts
} from '../apps/agent/execution-orchestrator.mjs';
import { detectLeakedInternalOutput, guardOutboundText } from '../apps/agent/outbound-guard.mjs';
import { composeTaskUpdate } from '../apps/agent/task-communication/intelligence.mjs';
import { TaskCommDeliveryQueue } from '../apps/agent/task-communication/delivery.mjs';
import { createHardwareCoordinator } from '../apps/server/lib/hardware-parallel.mjs';
import { Store } from '../apps/server/lib/store.mjs';
import { validateSettings } from '../apps/server/lib/settings.mjs';

const BASE_SETTINGS = validateSettings({
  provider: 'custom',
  model: 'test-model',
  endpoint: 'http://localhost:11434/v1'
});

const LEAKED_SILENT_DECISION = JSON.stringify({
  shouldSend: false,
  delivery: 'silent',
  text: '',
  reason: "The previous update already told the owner about the loop, the switch to a different reading approach, that the antilink module is still running fine, and that there's no ETA; this round-3 strategy change to a sed command repeats that same information without adding new user-facing news."
});

test('WHATSAPP_TOOL schema literal has no duplicate options key', () => {
  const source = fs.readFileSync(path.resolve('apps/agent/engine.mjs'), 'utf8');
  const startIdx = source.indexOf('const WHATSAPP_TOOL = {');
  assert.ok(startIdx >= 0, 'WHATSAPP_TOOL definition must exist');
  const endIdx = source.indexOf('const QUICK_ACTION_TOOL = {', startIdx);
  assert.ok(endIdx > startIdx, 'QUICK_ACTION_TOOL marker must follow WHATSAPP_TOOL');
  const block = source.slice(startIdx, endIdx);
  const propsStart = block.indexOf('properties: {');
  assert.ok(propsStart >= 0, 'WHATSAPP_TOOL.arguments.properties must exist');
  const propsSlice = block.slice(propsStart);
  const optionMatches = propsSlice.match(/\boptions\s*:/g) || [];
  assert.equal(optionMatches.length, 1, `Expected exactly 1 "options" key in WHATSAPP_TOOL, found ${optionMatches.length}`);
  assert.match(propsSlice, /options:\s*\{\s*description:\s*'Raw options object/i);
});

test('validateProposal enforces strict schema checks across newly closed tool branches while preserving aliases', () => {
  const rejectCases = [
    { tool: 'write_file', arguments: { path: 'a.txt', content: 'hi', bogusFlag: true } },
    { tool: 'list_files', arguments: { path: '.', unexpectedOpt: 123 } },
    { tool: 'load_skill', arguments: { name: 'ops', extraKey: 'nope' } },
    { tool: 'run_command', arguments: { command: 'echo hi', unknownFlag: true } },
    { tool: 'run_python', arguments: { code: 'print(1)', badParam: 1 } },
    { tool: 'manage_whatsapp_modules', arguments: { action: 'list', sneakyKey: 'x' } },
    { tool: 'manage_scheduled_task', arguments: { action: 'list', badArg: 'y' } },
    { tool: 'manage_sandbox', arguments: { action: 'status', strayKey: true } },
    { tool: 'manage_resources', arguments: { action: 'status', bogus: 1 } },
    { tool: 'manage_capabilities', arguments: { action: 'status', bogus: 2 } },
    { tool: 'manage_chat_access', arguments: { action: 'get', bogus: 3 } },
    { tool: 'manage_sticker_packs', arguments: { action: 'list', bogus: 4 } },
    { tool: 'quick_action', arguments: { action: 'list', bogus: 5 } }
  ];

  for (const tc of rejectCases) {
    assert.throws(
      () => validateProposal({ type: 'tool_call', tool: tc.tool, arguments: tc.arguments }, 'task-1', 'step-1'),
      err => err?.code === 'UNEXPECTED_ARGUMENTS',
      `Expected ${tc.tool} to reject unexpected parameter`
    );
  }

  const aliasCases = [
    { tool: 'write_file', arguments: { file_path: 'a.txt', text: 'hello' } },
    { tool: 'run_command', arguments: { command: 'echo hi', timeout: 5000 } },
    { tool: 'run_python', arguments: { code: 'print(1)', timeout: 5000 } },
    { tool: 'list_files', arguments: { dir: 'apps', limit: 20 } },
    { tool: 'load_skill', arguments: { skill: 'memory' } },
    { tool: 'manage_whatsapp_modules', arguments: { action: 'get', moduleName: 'antilink' } },
    { tool: 'quick_action', arguments: { action: 'run', slug: 'ping' } }
  ];

  for (const tc of aliasCases) {
    const out = validateProposal({ type: 'tool_call', tool: tc.tool, arguments: tc.arguments }, 'task-1', 'step-1');
    assert.equal(out.type, 'tool_call');
    assert.equal(out.tool, tc.tool);
  }
});

test('outbound guard, composeTaskUpdate, delivery queue, and composeSystemNotification block leaked silent decision JSON', async () => {
  const leak = detectLeakedInternalOutput(LEAKED_SILENT_DECISION);
  assert.equal(leak.leaked, true);

  const guarded = guardOutboundText(LEAKED_SILENT_DECISION);
  assert.equal(guarded.ok, false);

  // Wrapper object returned by provider.complete() (the exact root cause).
  const unwrapped = await composeTaskUpdate({
    state: { taskId: 't1', goal: 'Fix antilink module' },
    eventType: 'progress',
    eventSummary: 'Switched reading approach',
    allowSuppress: true,
    completeFn: async () => ({ type: 'final', text: LEAKED_SILENT_DECISION })
  });
  assert.equal(unwrapped.shouldSend, false);
  assert.equal(unwrapped.delivery, 'silent');
  assert.equal(unwrapped.text, '');

  // Fenced JSON block wrapper.
  const fenced = await composeTaskUpdate({
    state: { taskId: 't2', goal: 'Fix antilink module' },
    eventType: 'progress',
    allowSuppress: true,
    completeFn: async () => ({ content: `\`\`\`json\n${LEAKED_SILENT_DECISION}\n\`\`\`` })
  });
  assert.equal(fenced.shouldSend, false);
  assert.equal(fenced.delivery, 'silent');
  assert.equal(fenced.text, '');

  // Nested stringified decision envelope inside parsed.text.
  const nested = await composeTaskUpdate({
    state: { taskId: 't3', goal: 'Fix antilink module' },
    eventType: 'progress',
    allowSuppress: true,
    completeFn: async () => ({ shouldSend: true, delivery: 'text', text: LEAKED_SILENT_DECISION })
  });
  assert.equal(nested.shouldSend, false);
  assert.equal(nested.delivery, 'silent');
  assert.equal(nested.text, '');

  // Defense-in-depth at delivery queue enqueue.
  const delivered = [];
  const queue = new TaskCommDeliveryQueue({
    deliverFn: async msg => { delivered.push(msg); return { ok: true }; }
  });
  const enqueued = queue.enqueue({
    taskId: 't4',
    conversationId: 'owner@s.whatsapp.net',
    eventType: 'progress',
    text: LEAKED_SILENT_DECISION
  });
  assert.deepEqual(enqueued, []);
  await queue.flushPending();
  assert.equal(delivered.length, 0);

  // AgentRuntime.composeSystemNotification nested envelope check.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'emma-comm-guard-'));
  const store = await new Store(path.join(tmpDir, 'data', 'agent.db')).open();
  try {
    const runtime = new AgentRuntime({
      store,
      settings: BASE_SETTINGS,
      workspace: tmpDir,
      provider: {
        async complete() {
          return JSON.stringify({ shouldSend: true, delivery: 'text', text: LEAKED_SILENT_DECISION });
        }
      }
    });
    const note = await runtime.composeSystemNotification({
      kind: 'system_notice',
      facts: { summary: 'Module check complete' },
      recipient: { conversationId: 'owner@s.whatsapp.net' },
      allowSuppress: true
    });
    assert.equal(note.shouldSend, false);
    assert.equal(note.delivery, 'silent');
    assert.equal(note.text, '');
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('hardware multitaskingSummary reports live lane occupancy and pool stats', async () => {
  const hw = createHardwareCoordinator({ autoStart: false });
  const idle = hw.multitaskingSummary();
  assert.equal(typeof idle.totalActive, 'number');
  assert.equal(typeof idle.queuedWaiters, 'number');
  assert.equal(typeof idle.pressure, 'string');
  assert.ok(idle.laneLimits && typeof idle.laneLimits === 'object');
  assert.ok(idle.busyLanes && typeof idle.busyLanes === 'object');
  assert.ok(idle.pools && typeof idle.pools === 'object');

  let release;
  let markEntered;
  const gate = new Promise(resolve => { release = resolve; });
  const entered = new Promise(resolve => { markEntered = resolve; });
  let during = null;
  const taskPromise = hw.runParallel([1], async () => {
    during = hw.multitaskingSummary();
    markEntered();
    await gate;
    return 'done';
  }, { lane: 'io' });

  await entered;
  const snapshotMid = hw.multitaskingSummary();
  assert.ok((snapshotMid.busyLanes.io || 0) >= 1 && (during?.busyLanes?.io || 0) >= 1);
  assert.ok(snapshotMid.totalActive >= 1 && during.totalActive >= 1);
  release();
  const out = await taskPromise;
  assert.deepEqual(out, ['done']);
  assert.equal(hw.multitaskingSummary().busyLanes.io || 0, 0);
  await hw.shutdown?.();
});

test('detectParallelConflicts partitions parallel vs serialized waves and flags sibling overlaps', () => {
  const report = detectParallelConflicts([
    { tool: 'read_file', arguments: { path: 'a.txt' } },
    { tool: 'write_file', arguments: { path: 'shared.txt', content: 'v1' } },
    { tool: 'write_file', arguments: { path: 'other.txt', content: 'ok' } },
    { tool: 'write_file', arguments: { path: 'shared.txt', content: 'v2' } },
    { tool: 'whatsapp_operation', arguments: { operation: 'send_text', jid: '123@s.whatsapp.net', text: '1' } },
    { tool: 'whatsapp_operation', arguments: { operation: 'send_text', jid: '123@s.whatsapp.net', text: '2' } }
  ], [
    { ref: 'sib-1', inFlight: ['write_file(other.txt)'] }
  ]);

  assert.equal(report.hasConflicts, true);
  assert.equal(report.safeToRunAllInParallel, false);
  assert.deepEqual(report.readOnlyIndices, [0]);
  assert.deepEqual(report.parallelWaveIndices, [0, 1, 2, 4]);
  assert.deepEqual(report.serializedWaveIndices, [3, 5]);
  assert.equal(report.conflicts.length, 2);
  assert.equal(report.siblingConflicts.length, 1);
  assert.equal(report.siblingConflicts[0].siblingRef, 'sib-1');
});

test('AgentRuntime.getParallelTasksSnapshot exposes multitasking state across chats, queue, and bg jobs', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'emma-mt-snap-'));
  const store = await new Store(path.join(tmpDir, 'data', 'agent.db')).open();
  try {
    const runtime = new AgentRuntime({ store, settings: BASE_SETTINGS, workspace: tmpDir });
    runtime._beginTaskActivity({ id: 'task-a', ref: 'a', conversationId: 'chat-1', goal: 'Build feature' });
    runtime._beginTaskActivity({ id: 'task-b', ref: 'b', conversationId: 'chat-2', goal: 'Inspect logs' });

    const snap = runtime.getParallelTasksSnapshot({
      excludeTaskId: 'task-a',
      conversationId: 'chat-1',
      storeSummary: { counts: { queued: 3 } }
    });
    assert.ok(snap);
    assert.equal(snap.runningCount, 1);
    assert.equal(snap.otherChats, 1);
    assert.equal(snap.queuedCount, 3);
    assert.ok(Array.isArray(snap.siblings) && snap.siblings.length === 1);

    runtime._finishTaskActivity('task-a', 'completed');
    runtime._finishTaskActivity('task-b', 'completed');
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AgentRuntime executes conflicting writes to same file across serialized waves while keeping reads parallel', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'emma-wave-exec-'));
  const store = await new Store(path.join(tmpDir, 'data', 'agent.db')).open();
  try {
    fs.writeFileSync(path.join(tmpDir, 'seed.txt'), 'seed');
    let turn = 0;
    const runtime = new AgentRuntime({
      store,
      settings: BASE_SETTINGS,
      workspace: tmpDir,
      rethinkActions: false,
      provider: {
        async complete() {
          turn += 1;
          if (turn === 1) {
            return {
              type: 'tool_calls',
              calls: [
                { type: 'tool_call', tool: 'read_file', arguments: { path: 'seed.txt' } },
                { type: 'tool_call', tool: 'write_file', arguments: { path: 'target.txt', content: 'first-write' } },
                { type: 'tool_call', tool: 'write_file', arguments: { path: 'target.txt', content: 'second-write' } }
              ]
            };
          }
          return { type: 'final', text: 'Done.' };
        }
      }
    });

    const task = await runtime.createTask({
      goal: 'Read seed and update target.txt twice in order',
      conversationId: 'local-dashboard',
      actorRole: 'owner',
      actorId: 'local-owner'
    });
    await runtime.running.get(task.id);
    const saved = store.getTask(task.id);
    assert.equal(saved.status, 'completed');
    assert.equal(fs.readFileSync(path.join(tmpDir, 'target.txt'), 'utf8'), 'second-write');
    const traces = store.listTaskTraces(task.id);
    assert.ok(traces.some(t => t.event === 'parallel.wave_serialized'), 'Expected parallel.wave_serialized trace event');
    await runtime.hardware?.shutdown?.();
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('assessActiveTaskOverlap distinguishes exact duplicates/nudges from similar or new requests', () => {
  const parallelTasks = {
    runningCount: 1,
    siblings: [{
      ref: 'sib-a',
      sameChat: true,
      goal: 'Fix antilink module warning format',
      status: 'running',
      inFlight: ['read_file(whatsapp-modules/antilink/index.mjs)']
    }]
  };

  // Exact repeat
  const exact = assessActiveTaskOverlap('Fix antilink module warning format', parallelTasks);
  assert.equal(exact.isLikelyExactDuplicate, true);
  assert.equal(exact.recommendedApproach, 'duplicate_skip');

  // Bare status nudge
  const nudge = assessActiveTaskOverlap('any update yet?', parallelTasks);
  assert.equal(nudge.isLikelyExactDuplicate, true);
  assert.equal(nudge.isPureNudge, true);
  assert.equal(nudge.recommendedApproach, 'duplicate_skip');

  // Similar task with new requirements -> MUST coordinate in parallel, NOT drop!
  const similar = assessActiveTaskOverlap('Also check the antilink module regex for youtube links and test it', parallelTasks);
  assert.equal(similar.isLikelyExactDuplicate, false);
  assert.equal(similar.hasSimilarTask, true);
  assert.equal(similar.recommendedApproach, 'coordinate_parallel');
  assert.ok(similar.newTokens.includes('youtube'));

  // No same-chat task at all
  const otherChatOnly = assessActiveTaskOverlap('Fix antilink module warning format', {
    runningCount: 1,
    siblings: [{ ref: 'sib-b', sameChat: false, chat: 'other@g.us', goal: 'Fix antilink module warning format', status: 'running' }]
  });
  assert.equal(otherChatOnly.hasActiveSameChatTask, false);
  assert.equal(otherChatOnly.isLikelyExactDuplicate, false);
  assert.equal(otherChatOnly.recommendedApproach, 'process_normally');
});

test('screenInboundMessage re-evaluates over-broad handled_by_active_task for similar or unmatched messages while skipping exact duplicates', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'emma-overlap-screen-'));
  const store = await new Store(path.join(tmpDir, 'data', 'agent.db')).open();
  const chatId = '120363431035040465@g.us';
  try {
    let calls = [];
    const runtime = new AgentRuntime({
      store,
      settings: BASE_SETTINGS,
      workspace: tmpDir,
      provider: {
        async complete(messages) {
          calls.push(messages);
          const lastUser = String(messages[messages.length - 1]?.content || '');
          if (lastUser.includes('Active-task coordination check')) {
            return { shouldReply: true, decision: 'engage', isTask: true, ack: 'Got it, checking the YouTube regex alongside the warning fix.' };
          }
          if (lastUser.includes('Active-task check: No active same-chat task')) {
            return { shouldReply: false, decision: 'watch', reason: 'handled_by_active_task' };
          }
          return { shouldReply: false, decision: 'watch', reason: 'handled_by_active_task' };
        }
      }
    });

    // 1) No active task at all: hallucinated handled_by_active_task triggers recheck and rewrites bogus reason.
    const noMatch = await runtime.screenInboundMessage({
      text: 'Check antilink youtube links please',
      chatId,
      actorId: 'whatsapp:15551234567',
      senderName: 'fex',
      isOwner: true,
      isGroup: true,
      isTagged: true
    });
    assert.equal(calls.length, 2);
    assert.equal(noMatch.reason, 'no_matching_active_task');

    // 2) Active similar task exists, user adds new scope ("youtube links"): recheck engages smartly!
    calls = [];
    runtime._beginTaskActivity({ id: 'active-1', ref: 'act1', conversationId: chatId, goal: 'Fix antilink module warning format' });
    const similarRes = await runtime.screenInboundMessage({
      text: 'Also check the antilink module regex for youtube links',
      chatId,
      actorId: 'whatsapp:15551234567',
      senderName: 'fex',
      isOwner: true,
      isGroup: true,
      isTagged: true
    });
    assert.equal(calls.length, 2);
    assert.equal(similarRes.shouldReply, true);
    assert.equal(similarRes.isTask, true);

    // 3) True exact duplicate request: skips recheck cleanly with handled_by_active_task.
    calls = [];
    const dupRes = await runtime.screenInboundMessage({
      text: 'Fix antilink module warning format',
      chatId,
      actorId: 'whatsapp:15551234567',
      senderName: 'fex',
      isOwner: true,
      isGroup: true,
      isTagged: true
    });
    assert.equal(calls.length, 1);
    assert.equal(dupRes.shouldReply, false);
    assert.equal(dupRes.reason, 'handled_by_active_task');

    runtime._finishTaskActivity('active-1', 'completed');
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
