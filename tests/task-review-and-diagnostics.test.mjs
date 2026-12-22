import test from 'node:test';
import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLogger } from '../apps/server/lib/logger.mjs';
import { Store } from '../apps/server/lib/store.mjs';
import { BaileysAdapter } from '../apps/gateway/baileys.mjs';
import { AgentRuntime, executeTool } from '../apps/agent/engine.mjs';
import {
  stripGoalWrapper,
  analyzeTaskRequirements,
  evaluateTaskConfirmation
} from '../apps/agent/task-review.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

const BASE_SETTINGS = {
  provider: 'custom',
  model: 'test-model',
  endpoint: 'http://127.0.0.1:1',
  requestTimeoutMs: 1000,
  maxRetries: 0
};

async function makeTempEnv(t, prefix = 'emma-review-diag-') {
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

test('task-review helpers strip wrappers and inspect active plans and subtasks', () => {
  assert.equal(
    stripGoalWrapper('[WhatsApp Group "Ops" | from Sam]: Debug webhook failure'),
    'Debug webhook failure'
  );
  assert.equal(
    stripGoalWrapper('[Current chat]: Check triggers'),
    'Check triggers'
  );

  const analyzed = analyzeTaskRequirements('[WhatsApp DM from FEX]: Fix and test the parser', {
    activePlan: {
      steps: [
        { title: 'Inspect parser.mjs', status: 'completed' },
        { title: 'Run unit tests', status: 'in_progress' }
      ]
    },
    subtasks: [
      { id: '11111111-aaaa-bbbb-cccc-222222222222', title: 'Child check', status: 'running' },
      { id: '33333333-aaaa-bbbb-cccc-444444444444', title: 'Done check', status: 'completed' }
    ]
  });

  assert.equal(analyzed.isExplicitActionTask, true);
  assert.equal(analyzed.isCodeOrDebugTask, true);
  assert.deepEqual(analyzed.openPlanSteps, ['Run unit tests']);
  assert.equal(analyzed.openSubtasks.length, 1);
  assert.equal(analyzed.openSubtasks[0].ref, '11111111');
});

test('evaluateTaskConfirmation blocks unrecovered tool errors when draft claims success, and clears once recovered or honestly explained', () => {
  const unrecoveredSuccess = evaluateTaskConfirmation({
    task: { goal: 'Check group settings' },
    context: {
      toolResults: [
        {
          step: 1,
          tool: 'whatsapp_operation',
          args: { operation: 'group_info' },
          result: { ok: false, error: 'WHATSAPP_CONNECTION_CLOSED', message: 'Socket disconnected' }
        }
      ]
    },
    proposal: { type: 'final', text: "All set! I've checked the group settings and everything is working." }
  });
  assert.equal(unrecoveredSuccess.confirmed, false);
  assert.equal(unrecoveredSuccess.status, 'needs_rethink');
  assert.equal(unrecoveredSuccess.hardBlockers.some(b => b.code === 'UNRESOLVED_TOOL_ERROR'), true);

  const honestFailureDraft = evaluateTaskConfirmation({
    task: { goal: 'Check group settings' },
    context: {
      toolResults: [
        {
          step: 1,
          tool: 'whatsapp_operation',
          args: { operation: 'group_info' },
          result: { ok: false, error: 'WHATSAPP_CONNECTION_CLOSED', message: 'Socket disconnected' }
        }
      ]
    },
    proposal: { type: 'final', text: "I couldn't check the group settings because the WhatsApp socket disconnected." }
  });
  assert.equal(honestFailureDraft.hardBlockers.length, 0);
  assert.equal(honestFailureDraft.softWarnings.some(w => w.code === 'TOOL_ERROR_PRESENT'), true);

  const recoveredLater = evaluateTaskConfirmation({
    task: { goal: 'Check group settings' },
    context: {
      toolResults: [
        {
          step: 1,
          tool: 'whatsapp_operation',
          args: { operation: 'group_info' },
          result: { ok: false, error: 'WHATSAPP_CONNECTION_CLOSED', message: 'Socket disconnected' }
        },
        {
          step: 2,
          tool: 'whatsapp_operation',
          args: { operation: 'group_info' },
          result: { ok: true, subject: 'Ops' }
        }
      ]
    },
    proposal: { type: 'final', text: 'I checked Ops and confirmed the group settings.' }
  });
  assert.equal(recoveredLater.confirmed, true);
  assert.equal(recoveredLater.hardBlockers.length, 0);
  assert.equal(recoveredLater.status, 'confirmed');
});

test('evaluateTaskConfirmation catches incomplete subtasks, open plan steps, unverified code claims, and lets casual banter pass', () => {
  const openSubtaskCheck = evaluateTaskConfirmation({
    task: { goal: 'Coordinate rollout' },
    subtasks: [{ id: 'abcd1234-0000-0000-0000-000000000000', title: 'Verify logs', status: 'queued' }],
    proposal: { type: 'final', text: 'Everything is completed and ready.' }
  });
  assert.equal(openSubtaskCheck.hardBlockers.some(b => b.code === 'INCOMPLETE_SUBTASKS'), true);

  const openPlanCheck = evaluateTaskConfirmation({
    task: { goal: 'Update config' },
    context: {
      activePlan: [
        { title: 'Edit file', status: 'completed' },
        { title: 'Verify file', status: 'pending' }
      ],
      toolResults: [{ step: 1, tool: 'read_file', args: { path: 'apps/server/server.mjs' }, result: { ok: true } }]
    },
    proposal: { type: 'final', text: 'Updated the config.' }
  });
  assert.equal(openPlanCheck.hardBlockers.some(b => b.code === 'OPEN_PLAN_STEPS'), true);

  const unverifiedCodeClaim = evaluateTaskConfirmation({
    task: { goal: 'Fix bug in apps/server/lib/store.mjs' },
    context: {
      toolResults: [
        { step: 1, tool: 'write_file', args: { path: 'apps/server/lib/store.mjs' }, result: { ok: true } }
      ]
    },
    proposal: { type: 'final', text: 'Fixed store.mjs and verified tests pass cleanly.' }
  });
  assert.equal(unverifiedCodeClaim.hardBlockers.some(b => b.code === 'UNVERIFIED_CODE_CLAIM'), true);

  const verifiedCodeClaim = evaluateTaskConfirmation({
    task: { goal: 'Fix bug in apps/server/lib/store.mjs' },
    context: {
      toolResults: [
        { step: 1, tool: 'write_file', args: { path: 'apps/server/lib/store.mjs' }, result: { ok: true } },
        { step: 2, tool: 'run_command', args: { command: 'node --test tests/server.test.mjs' }, result: { ok: true, exitCode: 0 } }
      ]
    },
    proposal: { type: 'final', text: 'Fixed store.mjs and verified tests pass cleanly.' }
  });
  assert.equal(verifiedCodeClaim.confirmed, true);
  assert.equal(verifiedCodeClaim.hardBlockers.length, 0);

  const casual = evaluateTaskConfirmation({
    task: { goal: 'Hey Emma, how is your day going?' },
    context: { toolResults: [] },
    proposal: { type: 'final', text: 'Pretty great so far! What are we working on today?' }
  });
  assert.equal(casual.confirmed, true);
  assert.equal(casual.status, 'casual_pass');

  const noToolActionClaim = evaluateTaskConfirmation({
    task: { goal: 'Inspect diagnostics and verify database' },
    context: { toolResults: [] },
    proposal: { type: 'final', text: 'I checked the database and everything is healthy.' }
  });
  assert.equal(noToolActionClaim.confirmed, false);
  assert.equal(noToolActionClaim.status, 'needs_review');
  assert.equal(noToolActionClaim.softWarnings.some(w => w.code === 'NO_TOOLS_EXECUTED_FOR_ACTION_CLAIM'), true);
});

test('evaluateTaskConfirmation requires verification for WhatsApp and other state-changing operations', () => {
  // 1) Unverified mute/unmute claiming completion is hard-blocked
  const unverifiedMute = evaluateTaskConfirmation({
    task: { goal: 'Mute this group chat' },
    context: {
      toolResults: [
        { step: 1, tool: 'whatsapp_operation', args: { operation: 'set_reading_priority', jid: '120363025246125486@g.us', priority: 'muted' }, result: { saved: true } }
      ]
    },
    proposal: { type: 'final', text: "Done, I've muted this group." }
  });
  assert.equal(unverifiedMute.confirmed, false);
  assert.equal(unverifiedMute.hardBlockers.some(b => b.code === 'UNVERIFIED_MUTATION_CLAIM'), true);

  // 2) Inline read-back verification clears the blocker immediately
  const inlineVerifiedMute = evaluateTaskConfirmation({
    task: { goal: 'Mute this group chat' },
    context: {
      toolResults: [
        {
          step: 1,
          tool: 'whatsapp_operation',
          args: { operation: 'set_reading_priority', jid: '120363025246125486@g.us', priority: 'muted' },
          result: { saved: true, verified: true, verification: { verified: true, checkedVia: 'store.getChatPriority' } }
        }
      ]
    },
    proposal: { type: 'final', text: "Done, it's now muted." }
  });
  assert.equal(inlineVerifiedMute.confirmed, true);
  assert.equal(inlineVerifiedMute.hardBlockers.length, 0);

  // 3) Follow-up read-back verification clears an unverified WhatsApp group change
  const followUpVerifiedGroup = evaluateTaskConfirmation({
    task: { goal: 'Change group subject to Ops' },
    context: {
      toolResults: [
        { step: 1, tool: 'whatsapp_operation', args: { operation: 'group_update', jid: '120363025246125486@g.us', groupAction: 'subject', subject: 'Ops' }, result: { ok: true } },
        { step: 2, tool: 'whatsapp_operation', args: { operation: 'group_metadata', jid: '120363025246125486@g.us' }, result: { ok: true, subject: 'Ops' } }
      ]
    },
    proposal: { type: 'final', text: 'Updated the group name to Ops.' }
  });
  assert.equal(followUpVerifiedGroup.confirmed, true);
  assert.equal(followUpVerifiedGroup.hardBlockers.length, 0);

  // 4) Failed read-back verification is hard-blocked if draft claims success
  const failedVerification = evaluateTaskConfirmation({
    task: { goal: 'Change group subject to Ops' },
    context: {
      toolResults: [
        {
          step: 1,
          tool: 'whatsapp_operation',
          args: { operation: 'group_update', jid: '120363025246125486@g.us', groupAction: 'subject', subject: 'Ops' },
          result: { verified: false, verification: { verified: false, reason: 'subject mismatch' } }
        }
      ]
    },
    proposal: { type: 'final', text: "Done, it's now named Ops." }
  });
  assert.equal(failedVerification.confirmed, false);
  assert.equal(failedVerification.hardBlockers.some(b => b.code === 'UNRESOLVED_TOOL_ERROR'), true);

  // 5) Unverified manage_chat_access or trigger mutation claiming done is hard-blocked
  const unverifiedAccess = evaluateTaskConfirmation({
    task: { goal: 'Unmute this group' },
    context: {
      toolResults: [
        { step: 1, tool: 'manage_chat_access', args: { action: 'unmute_group', groupJid: '120363025246125486@g.us' }, result: { saved: true } }
      ]
    },
    proposal: { type: 'final', text: "You're all set, group is unmuted." }
  });
  assert.equal(unverifiedAccess.confirmed, false);
  assert.equal(unverifiedAccess.hardBlockers.some(b => b.code === 'UNVERIFIED_MUTATION_CLAIM'), true);
});

test('AgentRuntime rejects premature success over unresolved tool errors and enforces model confirmation before replying', async t => {
  const { workspace, store } = await makeTempEnv(t);
  let mainSteps = 0;
  let reviewCalls = 0;
  let sawTaskRejectFeedback = false;

  const agent = new AgentRuntime({
    store,
    settings: BASE_SETTINGS,
    workspace,
    repoRoot: REPO_ROOT,
    reviewResponses: true,
    provider: {
      async complete(messages, _tools, meta) {
        const sys = String(messages[0]?.content || '');
        if (meta?.purpose === 'response_review' || sys.includes('Pre-send response review guardrail')) {
          reviewCalls += 1;
          if (reviewCalls === 1) {
            // Returning confirmed: false without explicitly setting action="rethink" must still trigger rethink.
            return {
              action: 'send',
              reason: 'Need a quick database integrity check before confirming.',
              feedback: 'Run diagnose with scope="database" so database integrity is actually verified.',
              confirmation: {
                confirmed: false,
                verified: ['Read diagnostic log'],
                missing: ['Database integrity check']
              }
            };
          }
          return {
            action: 'send',
            text: 'All checks verified: SQLite integrity passed cleanly.',
            confirmation: {
              confirmed: true,
              verified: ['Log inspection', 'SQLite integrity check'],
              missing: []
            }
          };
        }

        mainSteps += 1;
        if (mainSteps === 1) {
          // Step 1 fails with an invalid repair action
          return {
            type: 'tool_call',
            tool: 'diagnose',
            arguments: { scope: 'task', ref: 'deadbeef' }
          };
        }
        if (mainSteps === 2) {
          // Step 2 prematurely claims success despite unresolved tool error -> caught by evaluateTaskConfirmation
          return { type: 'final', text: "All set! I've verified everything is healthy." };
        }
        if (mainSteps === 3) {
          sawTaskRejectFeedback = messages.some(m => typeof m.content === 'string' && m.content.includes('Task confirmation check failed'));
          return { type: 'tool_call', tool: 'diagnose', arguments: { scope: 'logs', limit: 5 } };
        }
        if (mainSteps === 4) {
          // Triggers model reviewResponse -> reviewCalls===1 returns confirmation.confirmed=false -> forces rethink
          return { type: 'final', text: 'Checked the logs and confirmed the status.' };
        }
        if (mainSteps === 5) {
          return { type: 'tool_call', tool: 'diagnose', arguments: { scope: 'database' } };
        }
        return { type: 'final', text: 'All checks verified: SQLite integrity passed.' };
      }
    }
  });

  const task = await agent.createTask({
    goal: 'Diagnose and verify system and database health',
    actorId: 'local-owner',
    actorRole: 'owner',
    conversationId: 'owner:test'
  });
  await agent.running.get(task.id);

  const finished = store.getTask(task.id);
  assert.equal(finished.status, 'completed');
  assert.equal(finished.result, 'All checks verified: SQLite integrity passed cleanly.');
  assert.equal(sawTaskRejectFeedback, true);
  assert.equal(reviewCalls, 2);

  const traces = store.listTaskTraces(task.id);
  const rejected = traces.filter(tr => tr.event === 'task.review_rejected');
  const confirmed = traces.filter(tr => tr.event === 'task.review_confirmed');
  assert.equal(rejected.length, 2, 'one deterministic rejection + one semantic review rejection');
  assert.match(String(rejected[0].details.reasons), /UNRESOLVED_TOOL_ERROR/);
  assert.match(String(rejected[1].details.reasons), /MODEL_REVIEW_RETHINK/);
  assert.equal(confirmed.length, 1);
  assert.equal(String(confirmed[0].details.confirmed), 'true');
  assert.match(String(confirmed[0].details.verified), /Log inspection/);
  assert.match(String(confirmed[0].details.verified), /SQLite integrity check/);
});

test('AgentRuntime deterministically rejects unverified code claims until a follow-up check runs', async t => {
  const { workspace, store } = await makeTempEnv(t);
  let step = 0;
  let sawUnverifiedFeedback = false;

  const agent = new AgentRuntime({
    store,
    settings: BASE_SETTINGS,
    workspace,
    repoRoot: REPO_ROOT,
    reviewResponses: false,
    provider: {
      async complete(messages) {
        step += 1;
        if (step === 1) {
          return {
            type: 'tool_call',
            tool: 'write_file',
            arguments: { path: 'scripts/sample.mjs', content: 'export const ok = true;\n' }
          };
        }
        if (step === 2) {
          return { type: 'final', text: 'Updated scripts/sample.mjs and verified syntax check passed.' };
        }
        if (step === 3) {
          sawUnverifiedFeedback = messages.some(m => typeof m.content === 'string' && m.content.includes('without running a follow-up check afterward'));
          return {
            type: 'tool_call',
            tool: 'read_file',
            arguments: { path: 'scripts/sample.mjs' }
          };
        }
        return { type: 'final', text: 'Updated scripts/sample.mjs and verified the saved file.' };
      }
    }
  });

  const task = await agent.createTask({
    goal: 'Fix scripts/sample.mjs and confirm it works',
    actorId: 'local-owner',
    actorRole: 'owner',
    conversationId: 'owner:test'
  });
  await agent.running.get(task.id);

  const finished = store.getTask(task.id);
  assert.equal(finished.status, 'completed');
  assert.equal(sawUnverifiedFeedback, true);
  const traces = store.listTaskTraces(task.id);
  assert.equal(traces.some(tr => tr.event === 'task.review_rejected' && String(tr.details?.reasons || '').includes('UNVERIFIED_CODE_CLAIM')), true);
  const confirmed = traces.find(tr => tr.event === 'task.review_confirmed');
  assert.equal(String(confirmed?.details?.confirmed), 'true');
});

test('createLogger buffers redacted entries for live inspection and filters by level, tag, and query', () => {
  let output = '';
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      output += chunk.toString('utf8');
      callback();
    }
  });
  const logger = createLogger({ level: 'debug', stream, colors: false, maxHistory: 5 });

  logger.info('GATEWAY', 'Connected socket', { session: 'main' });
  logger.warn('TOOL', 'Retry needed with sk-1234567890abcdef1234567890', { code: 'ETIMEDOUT' });
  logger.error('MODEL', 'Upstream failed Bearer super-secret-token-value', { provider: 'custom' });
  logger.info('WA_IN', 'Message received');
  logger.debug('TASK', 'Step 1 started');
  logger.info('WA_OUT', 'Sent reply');

  assert.equal(output.includes('sk-1234567890abcdef1234567890'), false);
  const stats = logger.stats();
  assert.equal(stats.buffered, 5, 'bounded ring buffer enforces maxHistory');
  assert.equal(stats.levelCounts.error, 1);

  const warnPlus = logger.recent({ level: 'warn' });
  assert.equal(warnPlus.length, 2);
  assert.equal(warnPlus[0].level, 'error');
  assert.equal(warnPlus[0].body ?? '', '');
  assert.equal(warnPlus[0].title.includes('super-secret-token-value'), false);
  assert.equal(warnPlus[1].title.includes('sk-1234567890abcdef1234567890'), false);

  const modelOnly = logger.recent({ tag: 'model' });
  assert.equal(modelOnly.length, 1);
  assert.equal(modelOnly[0].tag, 'MODEL');

  const queryMatch = logger.recent({ query: 'etimedout' });
  assert.equal(queryMatch.length, 1);
  assert.equal(queryMatch[0].tag, 'TOOL');
});

test('BaileysAdapter diagnosticSnapshot and clearTransientCaches inspect and reset only transient state', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-gw-diag-'));
  t.after(() => rm(home, { recursive: true, force: true }));

  const creds = { registered: true, me: { id: '15550001111@s.whatsapp.net' }, noiseKey: { private: 'keep-private' } };
  const adapter = new BaileysAdapter({
    home,
    authStateLoader: async () => ({ state: { creds, keys: {} }, saveCreds: () => {} }),
    socketFactory: () => ({ ev: { on() {} }, sendMessage: async () => ({ key: { id: 'M1' } }), user: { id: '15550001111@s.whatsapp.net' } })
  });
  await adapter.initialize();
  adapter.status = 'paired';
  adapter.groupMetadataCache.set('123@g.us', { cachedAt: Date.now(), metadata: { id: '123@g.us', subject: 'Ops' } });
  adapter.recentEventKeys.set('evt-1', Date.now() + 60_000);
  adapter.presences.set('15552223333@s.whatsapp.net', { lastKnownPresence: 'available' });

  const snap = adapter.diagnosticSnapshot();
  assert.equal(snap.state, 'paired');
  assert.equal(snap.socketReady, true);
  assert.equal(snap.hasSendMessage, true);
  assert.equal(snap.caches.groupMetadataCache, 1);
  assert.equal(snap.caches.recentEventKeys, 1);
  assert.equal(snap.caches.presences, 1);
  assert.equal(JSON.stringify(snap).includes('keep-private'), false);

  const cleared = adapter.clearTransientCaches();
  assert.deepEqual(cleared, { groupMetadataCache: 1, recentEventKeys: 1, presences: 1 });
  assert.equal(adapter.groupMetadataCache.size, 0);
  assert.equal(adapter.recentEventKeys.size, 0);
  assert.equal(adapter.presences.size, 0);
  assert.equal(adapter.authState.creds.noiseKey.private, 'keep-private');
});

test('Store.taskDiagnosis, systemStats, and recoverInboundQueue diagnose and repair wedged state safely', async t => {
  const { store } = await makeTempEnv(t);
  const parent = store.createTask({ goal: 'Parent task', actorId: 'owner', actorRole: 'owner', conversationId: 'chat-1' });
  const child = store.createTask({
    goal: 'Child task',
    actorId: 'owner',
    actorRole: 'owner',
    conversationId: 'chat-1',
    parentTaskId: parent.id
  });
  store.completeTask(child.id, 'Child finished');
  store.checkpointTask(parent.id, { step: 2, lastTool: 'diagnose' }, { progressPct: 45 });
  store.addTaskTrace({ taskId: parent.id, stepId: 's1', event: 'task.review_rejected', details: { reasons: ['OPEN_PLAN_STEPS'] } });
  store.addTaskTrace({ taskId: parent.id, stepId: 's2', event: 'task.review_confirmed', details: { confirmed: true } });

  // Dead task with wedged inbound lock + unhandled whatsapp event
  const deadTask = store.createTask({ goal: 'Interrupted inbound', actorId: 'u1', actorRole: 'user', conversationId: 'chat-1' });
  store.failTask(deadTask.id, Object.assign(new Error('Boom'), { code: 'TASK_FAILED' }));
  store.recordWhatsAppEvent({ eventId: 'wa-msg-wedged', direction: 'inbound', event: 'message', conversationId: 'chat-1', handled: true });
  store.claimInboundMessage({ conversationId: 'chat-1', messageId: 'wa-msg-wedged' });
  store.updateInboundMessage({ conversationId: 'chat-1', messageId: 'wa-msg-wedged', status: 'processing', taskId: deadTask.id });

  // Active running task with processing inbound lock must NOT be touched
  const liveTask = store.createTask({ goal: 'Live inbound', actorId: 'u2', actorRole: 'user', conversationId: 'chat-2' });
  store.updateTask(liveTask.id, { status: 'running' });
  store.recordWhatsAppEvent({ eventId: 'wa-msg-live', direction: 'inbound', event: 'message', conversationId: 'chat-2', handled: true });
  store.claimInboundMessage({ conversationId: 'chat-2', messageId: 'wa-msg-live' });
  store.updateInboundMessage({ conversationId: 'chat-2', messageId: 'wa-msg-live', status: 'processing', taskId: liveTask.id });

  const detail = store.taskDiagnosis(parent.id.slice(0, 8));
  assert.equal(detail.subtasks.length, 1);
  assert.equal(detail.subtasks[0].ref, child.id.slice(0, 8));
  assert.equal(detail.checkpoint.step, 2);
  assert.equal(detail.reviewTraces.length, 2);

  const beforeStats = store.systemStats();
  assert.equal(beforeStats.wedgedInbound, 1);

  const recovered = store.recoverInboundQueue();
  assert.equal(recovered.recovered, 1);
  assert.equal(recovered.eventsRequeued, 1);

  const afterStats = store.systemStats();
  assert.equal(afterStats.wedgedInbound, 0);
  const wedgedRow = store.db.prepare('SELECT status FROM inbound_messages WHERE message_id=?').get('wa-msg-wedged');
  const liveRow = store.db.prepare('SELECT status FROM inbound_messages WHERE message_id=?').get('wa-msg-live');
  const wedgedEvent = store.db.prepare('SELECT handled FROM whatsapp_events WHERE id=?').get('wa-msg-wedged');
  assert.equal(wedgedRow.status, 'retryable');
  assert.equal(liveRow.status, 'processing');
  assert.equal(wedgedEvent.handled, 0);
});

test('diagnose and repair tools inspect logs, whatsapp, provider, automation, database, self_test and run repairs without exposing secrets', async t => {
  const { home, workspace, store } = await makeTempEnv(t);
  const logger = createLogger({
    level: 'info',
    colors: false,
    stream: new Writable({ write(_chunk, _enc, cb) { cb(); } })
  });
  logger.warn('GATEWAY', 'Reconnect backoff', { attempt: 2 });
  logger.error('MODEL', 'Timeout calling endpoint Bearer secret-bearer-999', { code: 'MODEL_TIMEOUT' });

  store.createWhatsAppTrigger({
    ownerActorId: 'owner',
    name: 'Global welcome',
    scope: 'global',
    eventType: 'group_participants',
    enabled: true,
    conditions: [{ field: 'action', op: 'eq', value: 'add' }],
    actions: [{ type: 'create_task', goal: 'Welcome newcomer' }]
  });
  store.recordWhatsAppEvent({
    eventId: 'evt-test-1',
    direction: 'inbound',
    event: 'group_participants',
    socketEvent: 'group-participants.update',
    conversationId: '120363025246125486@g.us',
    actionable: true,
    handled: false,
    summary: 'Sam joined'
  });

  // Create a valid quick-action in writable workspace dir so rebuild_indexes exercises syncQuickActionsIndex
  const qaDir = join(workspace, 'quick-actions');
  await mkdir(qaDir, { recursive: true });
  await writeFile(
    join(qaDir, 'ping.md'),
    `# Quick Action: Ping (/ping)\n\n\`\`\`json quick-action\n${JSON.stringify({
      slug: 'ping',
      command: '/ping',
      title: 'Quick Ping',
      description: 'Quick workspace listing check',
      steps: [{ tool: 'list_files', arguments: { path: '.' } }]
    }, null, 2)}\n\`\`\`\n`,
    'utf8'
  );

  // Dead task wedged inbound row for repair action
  const deadTask = store.createTask({ goal: 'Dead task', actorId: 'u', actorRole: 'user', conversationId: 'c1' });
  store.failTask(deadTask.id, new Error('Failed'));
  store.claimInboundMessage({ conversationId: 'c1', messageId: 'm-wedged' });
  store.updateInboundMessage({ conversationId: 'c1', messageId: 'm-wedged', status: 'processing', taskId: deadTask.id });

  let clearedCount = 0;
  const gateway = {
    state: () => ({ state: 'paired', adapter: 'baileys', registered: true }),
    diagnosticSnapshot: () => ({
      state: 'paired',
      adapter: 'baileys',
      registered: true,
      socketReady: true,
      caches: { groupMetadataCache: 3, recentEventKeys: 5, presences: 2 }
    }),
    clearTransientCaches: () => {
      clearedCount += 1;
      return { groupMetadataCache: 3, recentEventKeys: 5, presences: 2 };
    }
  };

  const env = {
    CUSTOM_API_KEY: 'super-secret-custom-llm-key',
    TTS_API_KEY: 'super-secret-tts-key'
  };
  const settings = {
    ...BASE_SETTINGS,
    voiceEnabled: true,
    ttsProvider: 'openai-compatible',
    ttsModel: 'tts-1',
    ttsEndpoint: 'http://127.0.0.1:9'
  };
  const ctx = { home, workspace, repoRoot: REPO_ROOT, store, gateway, settings, env, logger, capabilities: ['a', 'b'] };

  const logs = await executeTool('diagnose', { scope: 'logs', level: 'warn' }, ctx);
  assert.equal(logs.available, true);
  assert.equal(logs.entries.length, 2);
  assert.equal(JSON.stringify(logs).includes('secret-bearer-999'), false);

  const wa = await executeTool('diagnose', { scope: 'whatsapp' }, ctx);
  assert.equal(wa.gateway.socketReady, true);
  assert.equal(wa.triggers.global, 1);
  assert.equal(wa.inboundQueue.wedgedInbound, 1);
  assert.equal(wa.recentEvents.length, 1);

  const prov = await executeTool('diagnose', { scope: 'provider', probe: true }, ctx);
  assert.equal(prov.llm.keyVar, 'CUSTOM_API_KEY');
  assert.equal(prov.llm.keyConfigured, true);
  assert.equal(prov.tts.keyConfigured, true);
  assert.equal(prov.tts.keySource, 'TTS_API_KEY');
  assert.equal(prov.probe.reachable, false);
  const serializedProv = JSON.stringify(prov);
  assert.equal(serializedProv.includes('super-secret-custom-llm-key'), false);
  assert.equal(serializedProv.includes('super-secret-tts-key'), false);

  const auto = await executeTool('diagnose', { scope: 'automation' }, ctx);
  assert.equal(auto.triggers.total, 1);
  assert.equal(auto.quickActions.loadedCount >= 1, true);
  assert.equal(auto.capabilities.loadedCount, 2);

  const dbDiag = await executeTool('diagnose', { scope: 'database' }, ctx);
  assert.equal(dbDiag.integrity.ok, true);
  assert.equal(dbDiag.stats.wedgedInbound, 1);

  const selfTest = await executeTool('diagnose', { scope: 'self_test' }, ctx);
  assert.equal(selfTest.checks.find(c => c.name === 'critical_files')?.ok, true);
  assert.equal(selfTest.checks.find(c => c.name === 'module_syntax')?.ok, true);
  assert.equal(selfTest.checks.find(c => c.name === 'sqlite_integrity')?.ok, true);
  assert.equal(selfTest.suggestedRepairs.includes('recover_inbound_queue'), true);

  const repairedQueue = await executeTool('repair', { action: 'recover_inbound_queue' }, ctx);
  assert.equal(repairedQueue.recovered, 1);

  const rebuilt = await executeTool('repair', { action: 'rebuild_indexes' }, ctx);
  assert.equal(rebuilt.rebuilt, true);
  const idxText = await readFile(rebuilt.quickActionsIndexPath, 'utf8');
  assert.match(idxText, /\/ping/);

  const clearedCaches = await executeTool('repair', { action: 'clear_gateway_caches' }, ctx);
  assert.equal(clearedCount, 1);
  assert.deepEqual(clearedCaches.cleared, { groupMetadataCache: 3, recentEventKeys: 5, presences: 2 });
});
