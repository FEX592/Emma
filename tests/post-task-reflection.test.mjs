import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../apps/server/lib/store.mjs';
import { createApp } from '../apps/server/server.mjs';
import { ChatSelector } from '../apps/agent/chat-selector.mjs';
import { DEFAULT_CHAT_ACCESS } from '../apps/server/lib/settings.mjs';
import { AgentRuntime } from '../apps/agent/engine.mjs';
import {
  assessExecutionOptimality,
  findExistingKnowledgeMatch,
  evaluateLearningQuality,
  classifyKnowledgeDestination,
  buildPostTaskReflection,
  buildCapabilityNotification,
  buildNotificationFromReflection,
  buildNotificationFromToolResult
} from '../apps/agent/reflection.mjs';

test('assessExecutionOptimality separates optimal runs from redundant/error-heavy runs', () => {
  const optimal = assessExecutionOptimality({
    task: { goal: 'Check group metadata and chat history' },
    traces: [
      { event: 'tool.result', details: { tool: 'whatsapp_operation', args: { operation: 'group_metadata' } } },
      { event: 'tool.result', details: { tool: 'whatsapp_operation', args: { operation: 'read_chat_history' } } }
    ]
  });
  assert.equal(optimal.optimal, true);
  assert.equal(optimal.efficiencyScore, 1);
  assert.equal(optimal.redundantCalls.length, 0);
  assert.equal(optimal.whatWasNecessary.length, 2);

  const suboptimal = assessExecutionOptimality({
    task: { goal: 'Trace and fix webhook parser' },
    traces: [
      { event: 'tool.error', details: { tool: 'read_file', code: 'ENOENT' } },
      { event: 'tool.result', details: { tool: 'list_files', args: {} } },
      { event: 'tool.result', details: { tool: 'read_file', args: { path: 'apps/server/server.mjs' } } },
      { event: 'tool.result', details: { tool: 'read_file', args: { path: 'apps/server/server.mjs' } } },
      { event: 'guardrail.rethink', details: { reason: 'missing_verification' } },
      { event: 'agent.plan_set', details: { steps: [] } },
      { event: 'agent.plan_set', details: { steps: [] } }
    ]
  });
  assert.equal(suboptimal.optimal, false);
  assert.ok(suboptimal.efficiencyScore < 0.8);
  assert.equal(suboptimal.recoveredPairs.length, 1);
  assert.equal(suboptimal.redundantCalls.length, 1);
  assert.ok(suboptimal.whatWorked.some(line => /Recovered cleanly/i.test(line)));
  assert.ok(suboptimal.whatCouldBeImproved.some(line => /repeated call/i.test(line)));
  assert.ok(suboptimal.whatCouldBeImproved.some(line => /ENOENT/i.test(line)));
  assert.ok(suboptimal.whatCouldBeImproved.some(line => /revised 2 times/i.test(line)));
});

test('learning quality control skips trivial/unverified/discover-only tasks and routes reusable discoveries accurately', () => {
  // 1) Trivial greeting skipped
  const trivial = buildPostTaskReflection({
    task: { id: 't1', goal: 'Hey!', status: 'completed', actorId: 'owner' },
    traces: []
  });
  assert.equal(trivial.quality.shouldPreserve, false);
  assert.equal(trivial.destination, 'none');
  assert.equal(trivial.status, 'skipped');

  // 2) Unverified task rejected by evidence validation
  const unverified = buildPostTaskReflection({
    task: { id: 't2', goal: 'Fix webhook routing bug in server.mjs', status: 'completed', actorId: 'owner' },
    traces: [
      { event: 'tool.result', details: { tool: 'write_file', args: { path: 'apps/server/server.mjs' } } }
    ],
    confirmation: { confirmed: false, hardBlockers: [{ code: 'UNVERIFIED_CODE_CLAIM' }] }
  });
  assert.equal(unverified.quality.evidenceValid, false);
  assert.equal(unverified.quality.shouldPreserve, false);
  assert.equal(unverified.destination, 'none');

  // 3) Discover-only trace rejected as non-verifiable evidence
  const discoverOnly = buildPostTaskReflection({
    task: { id: 't3', goal: 'Trace why webhook stopped firing', status: 'completed', actorId: 'owner' },
    traces: [
      { event: 'tool.result', details: { tool: 'whatsapp_operation', args: { operation: 'discover' } } }
    ]
  });
  assert.equal(discoverOnly.quality.evidenceValid, false);
  assert.equal(discoverOnly.destination, 'none');

  // 4) Existing Quick Action match -> existing_improvement (pending_approval, never auto-overwritten)
  const existingQa = buildPostTaskReflection({
    task: { id: 't4', goal: 'Run group tag announce routine', status: 'completed', actorId: 'owner' },
    traces: [
      { event: 'tool.result', details: { tool: 'whatsapp_operation', args: { operation: 'group_metadata' } } },
      { event: 'tool.result', details: { tool: 'whatsapp_operation', args: { operation: 'send_text' } } }
    ],
    existingQuickActions: [{ slug: 'group-tag-announce', title: 'Group tag announce routine', description: 'Announce and tag group' }]
  });
  assert.equal(existingQa.destination, 'existing_improvement');
  assert.equal(existingQa.targetKind, 'quick_action');
  assert.equal(existingQa.requiresApproval, true);
  assert.equal(existingQa.status, 'pending_approval');

  // 5) Repeated clean workflow -> quick_action candidate (pending_approval)
  const repeatedOp = buildPostTaskReflection({
    task: { id: 't5', goal: 'Send daily morning digest report', status: 'completed', actorId: 'owner' },
    context: {
      episodes: [
        { taskId: 'e1', goal: 'Send daily morning digest report', outcome: 'Sent digest' },
        { taskId: 'e2', goal: 'Send daily morning digest report', outcome: 'Sent digest' }
      ]
    },
    traces: [
      { event: 'tool.result', details: { tool: 'read_file', args: { path: 'notes.md' } } },
      { event: 'tool.result', details: { tool: 'whatsapp_operation', args: { operation: 'send_text' } } }
    ]
  });
  assert.equal(repeatedOp.destination, 'quick_action');
  assert.equal(repeatedOp.requiresApproval, true);
  assert.equal(repeatedOp.status, 'pending_approval');

  // 6) General multi-step verified procedure -> skill candidate (pending_approval)
  const skillCandidate = buildPostTaskReflection({
    task: { id: 't6', goal: 'Audit inbound media caching pipeline', status: 'completed', actorId: 'owner' },
    traces: [
      { event: 'tool.result', details: { tool: 'list_files', args: {} } },
      { event: 'tool.result', details: { tool: 'read_file', args: { path: 'apps/gateway/baileys.mjs' } } },
      { event: 'tool.result', details: { tool: 'run_command', args: { command: 'node --test tests/baileys.test.mjs' } } }
    ]
  });
  assert.equal(skillCandidate.destination, 'skill');
  assert.equal(skillCandidate.requiresApproval, true);
  assert.equal(skillCandidate.status, 'pending_approval');
  assert.equal(skillCandidate.quality.confidenceTier, 'proven');

  // 7) Technical discovery -> reference
  const refCandidate = buildPostTaskReflection({
    task: { id: 't7', goal: 'Check OGG Opus codec header granule format', status: 'completed', actorId: 'owner' },
    traces: [
      { event: 'tool.result', details: { tool: 'run_command', args: { command: 'node -e "console.log(1)"' } } },
      { event: 'tool.result', details: { tool: 'read_file', args: { path: 'apps/gateway/anti-ban.mjs' } } }
    ]
  });
  assert.equal(refCandidate.destination, 'reference');
  assert.equal(refCandidate.requiresApproval, false);

  // 8) Project-specific context -> project_memory
  const projectCandidate = buildPostTaskReflection({
    task: { id: 't8', goal: 'Check workspace package.json port config', status: 'completed', actorId: 'owner' },
    traces: [
      { event: 'tool.result', details: { tool: 'read_file', args: { path: 'package.json' } } },
      { event: 'tool.result', details: { tool: 'diagnose', args: { scope: 'system' } } }
    ]
  });
  assert.equal(projectCandidate.destination, 'project_memory');
  assert.equal(projectCandidate.requiresApproval, false);

  // 9) Error recovery workflow -> learning_memory
  const recovery = buildPostTaskReflection({
    task: { id: 't9', goal: 'Summarize recent group chat updates', status: 'completed', actorId: 'owner' },
    traces: [
      { event: 'tool.error', details: { tool: 'whatsapp_operation', code: 'NOT_FOUND' } },
      { event: 'tool.result', details: { tool: 'whatsapp_operation', args: { operation: 'read_chat_history' } } }
    ]
  });
  assert.equal(recovery.destination, 'learning_memory');
  assert.equal(recovery.requiresApproval, false);

  // Sanity check helper direct calls
  const match = findExistingKnowledgeMatch({
    goal: 'Check baileys socket reconnect flow',
    existingSkills: [{ name: 'baileys-socket-reconnect', description: 'socket reconnect flow' }]
  });
  assert.equal(match.skill?.id, 'baileys-socket-reconnect');
  assert.equal(classifyKnowledgeDestination({ quality: { shouldPreserve: false, reasons: ['low'] } }).destination, 'none');
  const lowConf = evaluateLearningQuality({
    task: { goal: 'Run check once', status: 'completed' },
    traces: [{ event: 'tool.result', details: { tool: 'read_file', args: { path: 'a.txt' } } }, { event: 'tool.error', details: { tool: 'run_command', code: 'ERR' } }]
  });
  assert.equal(lowConf.confidenceTier, 'hypothesis');
});

test('Store versions reflections & lessons, redacts secrets, and retires stale knowledge cleanly', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'emma-reflect-store-'));
  const store = await new Store(join(dir, 'emma.sqlite')).open();
  t.after(async () => {
    try { store.close(); } catch {}
    await rm(dir, { recursive: true, force: true });
  });

  // 1) Reflection persistence, secret redaction, and version bumping
  const baseReflection = {
    reflectionKey: 'learning_memory:check-auth:read_file+diagnose',
    taskId: null,
    actorId: 'whatsapp:owner@s.whatsapp.net',
    conversationId: 'chat-1',
    goal: 'Check auth flow with token sk-secret-123456789012345',
    destination: 'learning_memory',
    requiresApproval: false,
    status: 'saved',
    summary: 'v1 summary',
    lesson: 'Check token handling cleanly',
    resolution: 'Use read_file then diagnose.',
    quality: { reusabilityScore: 0.7, confidence: 0.72, confidenceTier: 'likely' },
    optimality: { optimal: true, efficiencyScore: 1, whatWorked: ['clean run'] }
  };
  const v1 = store.recordTaskReflection(baseReflection);
  assert.equal(v1.version, 1);
  assert.ok(!v1.goal.includes('sk-secret-123456789012345'), 'Secrets must be redacted');

  const v2 = store.recordTaskReflection({ ...baseReflection, summary: 'v2 improved summary', quality: { reusabilityScore: 0.85, confidence: 0.88, confidenceTier: 'proven' } });
  assert.equal(v2.version, 2);
  assert.equal(v2.previousSummary, 'v1 summary');
  assert.equal(v2.confidenceTier, 'proven');

  // 2) Adaptive lesson versioning + confidence tiers + periodic review retirement
  const l1 = store.recordAdaptiveLesson({
    actorId: 'owner',
    domain: 'workflow',
    triggerPattern: 'deploy check',
    errorCode: 'DEPLOY_ERR',
    toolName: 'run_command',
    lesson: 'Deploy check hit DEPLOY_ERR',
    resolution: 'Run check.',
    confidence: 0.65
  });
  assert.equal(l1.version, 1);
  assert.equal(l1.confidenceTier, 'likely');

  const l2 = store.recordAdaptiveLesson({
    actorId: 'owner',
    domain: 'workflow',
    triggerPattern: 'deploy check',
    errorCode: 'DEPLOY_ERR',
    toolName: 'run_command',
    lesson: 'Deploy check hit DEPLOY_ERR',
    resolution: 'Run lint and tests before deploy check.',
    confidence: 0.8
  });
  assert.equal(l2.id, l1.id);
  assert.equal(l2.version, 2);
  assert.equal(l2.previousResolution, 'Run check.');

  // Repeated failures demote to stale, and periodic review retires low-confidence failing lessons
  let failed = l2;
  for (let i = 0; i < 4; i += 1) {
    failed = store.reinforceAdaptiveLesson(failed.id, { worked: false });
  }
  assert.equal(failed.reviewStatus, 'stale');

  // Seed a stale hypothesis reflection dated 90 days ago
  const oldRef = store.recordTaskReflection({
    reflectionKey: 'skill:old-hyp:run_command',
    actorId: 'owner',
    goal: 'Old hypothesis procedure',
    destination: 'skill',
    requiresApproval: true,
    status: 'pending_approval',
    summary: 'Old proposal',
    quality: { reusabilityScore: 0.5, confidence: 0.45, confidenceTier: 'hypothesis' },
    optimality: { optimal: false, efficiencyScore: 0.6 }
  });
  const oldDate = new Date(Date.now() - 90 * 86_400_000).toISOString();
  store.db.prepare('UPDATE task_reflections SET updated_at=? WHERE id=?').run(oldDate, oldRef.id);

  const reviewReport = store.reviewAndRetireStaleKnowledge({ staleDays: 60 });
  assert.ok(reviewReport.retiredLessons >= 1);
  assert.ok(reviewReport.retiredReflections >= 1);

  const activeSearch = store.searchAdaptiveLessons({ actorId: 'owner', query: 'deploy check' });
  assert.equal(activeSearch.some(l => l.id === l1.id), false, 'Retired lesson must not surface in search');
  const retiredRef = store.listTaskReflections({ actorId: 'owner', status: 'retired' });
  assert.equal(retiredRef.some(r => r.id === oldRef.id), true);

  // Explicit review transition works
  const approved = store.reviewTaskReflection(v2.id, { status: 'approved' });
  assert.equal(approved.status, 'approved');
  assert.ok(approved.reviewedAt);
});

test('AgentRuntime runs post-task reflection on completion without overwriting skills/quick-actions or polluting on banter', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'emma-reflect-runtime-'));
  await mkdir(join(dir, 'skills'), { recursive: true });
  await mkdir(join(dir, 'quick-actions'), { recursive: true });
  await writeFile(join(dir, 'quick-actions', 'index.md'), '# Quick Actions\n');
  await writeFile(join(dir, 'notes.md'), 'service port is 3000\n');
  const store = await new Store(join(dir, 'data', 'emma.sqlite')).open();
  t.after(async () => {
    try { store.close(); } catch {}
    await rm(dir, { recursive: true, force: true });
  });

  // 1) Multi-step complex task -> triggers task.reflected + persists reflection (skill proposal pending approval)
  let step = 0;
  const provider = {
    async complete() {
      step += 1;
      if (step === 1) return { type: 'tool', tool: 'list_files', arguments: {} };
      if (step === 2) return { type: 'tool', tool: 'read_file', arguments: { path: 'notes.md' } };
      if (step === 3) return { type: 'tool', tool: 'diagnose', arguments: { scope: 'system' } };
      if (step === 4) return { type: 'final', text: 'Checked workspace files, read notes.md (port 3000), and verified system diagnostics are healthy.' };
      return { type: 'final', text: 'Hey!' };
    }
  };
  const runtime = new AgentRuntime({ store, provider, workspace: dir, reviewResponses: false });
  const complexTask = store.createTask({
    goal: 'Inspect workspace layout and verify notes service port config',
    actorId: 'whatsapp:owner@s.whatsapp.net',
    actorRole: 'owner',
    conversationId: 'chat-1'
  });
  const finished = await runtime.run(complexTask.id);
  assert.equal(finished.status, 'completed');

  const traces = store.listTaskTraces(complexTask.id);
  assert.ok(traces.some(tr => tr.event === 'task.reflected'));
  const reflections = store.listTaskReflections({ actorId: 'whatsapp:owner@s.whatsapp.net' });
  assert.equal(reflections.length, 1);
  assert.equal(reflections[0].destination, 'skill');
  assert.equal(reflections[0].requiresApproval, true);
  assert.equal(reflections[0].status, 'pending_approval');

  // 2) Trivial greeting -> skipped, does NOT add lessons
  const lessonsBefore = store.searchAdaptiveLessons({ actorId: 'whatsapp:owner@s.whatsapp.net', limit: 20 }).length;
  const banterTask = store.createTask({
    goal: 'Hey!',
    actorId: 'whatsapp:owner@s.whatsapp.net',
    actorRole: 'owner',
    conversationId: 'chat-1'
  });
  await runtime.run(banterTask.id);
  const lessonsAfter = store.searchAdaptiveLessons({ actorId: 'whatsapp:owner@s.whatsapp.net', limit: 20 }).length;
  assert.equal(lessonsAfter, lessonsBefore);
});

test('Learning & Capability Notifications fire only after save & validation, never for proposed items, and notify both user and owner without duplicating', async t => {
  // 1) Pure guard: unvalidated, unsaved, or proposed items MUST return null
  assert.equal(buildCapabilityNotification({ kind: 'skill', action: 'proposed', title: 'X', whyUseful: 'Y', futureCapability: 'Z', saved: true, validated: true }), null);
  assert.equal(buildCapabilityNotification({ kind: 'quick_action', action: 'created', title: '/x', whyUseful: 'Y', futureCapability: 'Z', saved: false, validated: true }), null);
  assert.equal(buildCapabilityNotification({ kind: 'quick_action', action: 'created', title: '/x', whyUseful: 'Y', futureCapability: 'Z', saved: true, validated: false }), null);

  // Validated notification includes what, status, why useful, and future capability
  const validNotif = buildCapabilityNotification({
    kind: 'quick_action',
    action: 'updated',
    title: '/digest',
    whyUseful: 'Consolidated retry handling for morning digest.',
    futureCapability: 'Runs /digest reliably in one shot.',
    version: 2,
    saved: true,
    validated: true
  });
  assert.ok(validNotif);
  assert.match(validNotif.message, /Quick Action Updated: \/digest/);
  assert.match(validNotif.message, /Updated \(v2\)/);
  assert.match(validNotif.message, /Why useful:/);
  assert.match(validNotif.message, /Future use:/);

  // 2) Reflection builder blocks pending_approval proposals and emits for saved references
  assert.equal(
    buildNotificationFromReflection(
      { status: 'pending_approval', requiresApproval: true, destination: 'skill', quality: { shouldPreserve: true } },
      { savedRecord: { id: 'r1' } }
    ),
    null
  );
  const refNotif = buildNotificationFromReflection(
    {
      reflectionKey: 'reference:ogg-opus',
      status: 'saved',
      requiresApproval: false,
      destination: 'reference',
      goal: 'OGG Opus header granule format',
      routingReason: 'Technical discovery worth consolidating.',
      quality: { shouldPreserve: true, confidenceTier: 'likely' }
    },
    { savedRecord: { id: 'l1', version: 1, confidenceTier: 'likely' } }
  );
  assert.equal(refNotif.kind, 'reference');
  assert.equal(refNotif.action, 'created');

  // 3) Tool result builder emits on validated quick_action/stage_tool/save_memory, rejects failed calls
  assert.equal(buildNotificationFromToolResult({ tool: 'quick_action', args: { action: 'create', slug: 'bad' }, result: { ok: false, error: 'INVALID' } }), null);
  const qaNotif = buildNotificationFromToolResult({
    tool: 'quick_action',
    args: { action: 'create', slug: 'health-ping', description: 'Checks server health in one shot.' },
    result: { ok: true, slug: 'health-ping' },
    task: { id: 't-qa', actorId: 'owner', conversationId: 'chat-1' }
  });
  assert.equal(qaNotif.kind, 'quick_action');
  assert.equal(qaNotif.title, '/health-ping');

  // 4) Full server integration: group task saving a validated reference notifies BOTH group chat & owner DM,
  //    while pending_approval skill proposal sends ZERO notifications.
  const dir = await mkdtemp(join(tmpdir(), 'emma-cap-notif-srv-'));
  const sentMessages = [];
  const adapter = {
    kind: 'baileys',
    liveIntegration: true,
    onMessage: null,
    onEvent: null,
    onState: null,
    async initialize() { return { state: 'paired' }; },
    async shutdown() {},
    state() { return { connected: true, state: 'paired', adapter: 'baileys', liveIntegration: true }; },
    selfIdentity() { return { botJid: '15559990000@s.whatsapp.net', botNumber: '15559990000', botLid: null, botName: 'EMMA' }; },
    isSelfMessage() { return false; },
    getChatParticipants() {
      return [
        { id: '15550001111@s.whatsapp.net', phoneNumber: '15550001111', name: 'Owner' },
        { id: '15552223333@s.whatsapp.net', phoneNumber: '15552223333', name: 'User' }
      ];
    },
    capabilities() { return ['discover', 'send_text']; },
    async sendTyping() {},
    async sendText(chatId, text) {
      sentMessages.push({ chatId, text });
      return { ok: true, messageId: `m-${sentMessages.length}` };
    }
  };
  let callIdx = 0;
  const provider = {
    async complete(messages) {
      const user = String(messages?.[1]?.content || '');
      let payload = null;
      try { payload = JSON.parse(user); } catch {}
      if (payload && Object.hasOwn(payload, 'incomingText')) {
        return { decision: 'engage', shouldReply: true, isTask: true, needsAction: true, reason: 'task' };
      }
      callIdx += 1;
      if (callIdx === 1) {
        return {
          type: 'tool',
          tool: 'save_memory',
          arguments: { key: 'project.api_port', content: 'Server runs on port 3000.', kind: 'project', importance: 4 }
        };
      }
      return { type: 'final', text: 'Saved the project port reference.' };
    }
  };

  const app = await createApp({
    home: dir,
    host: '127.0.0.1',
    port: 0,
    adapter,
    agentProvider: provider,
    chatSelector: new ChatSelector(),
    typingOptions: { minMs: 0, maxMs: 0, msPerChar: 0, jitterRatio: 0, sleep: async () => {} },
    logger: { route() {}, task() {}, warn() {}, error() {}, info() {}, waIn() {}, waOut() {}, gateway() {}, provider() {}, tool() {}, system() {}, security() {} }
  });
  t.after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });
  app.store.setSetting('whatsapp.allowedNumbers', ['15550001111']);
  app.store.setSetting('whatsapp.chatAccess', {
    ...DEFAULT_CHAT_ACCESS,
    groupPolicy: 'all',
    groupReadMode: 'continuous',
    groupTagging: { mode: 'anyone', numbers: [] },
    nonOwnerTools: 'chat'
  });

  await adapter.onMessage({
    chatId: '120363000000000099@g.us',
    senderJid: '15552223333@s.whatsapp.net',
    senderName: 'User',
    isGroup: true,
    messageId: 'CAP-NOTIF-1',
    text: 'Remember project api port is 3000'
  });
  // Wait cleanly for natural-typing notification delivery to user & owner (resolves immediately once delivered)
  const deadline = Date.now() + 8000;
  let projNotif = null;
  while (Date.now() < deadline) {
    const all = app.store.listCapabilityNotifications({ limit: 10 });
    projNotif = all.find(n => n.kind === 'project_memory' && n.title === 'project.api_port') || null;
    if (projNotif?.deliveredToUser && projNotif?.deliveredToOwner) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.ok(projNotif, 'Validated project_memory notification should be persisted');
  assert.equal(projNotif.validated, true);
  assert.equal(projNotif.deliveredToUser, true);
  assert.equal(projNotif.deliveredToOwner, true);
  assert.ok(sentMessages.some(m => m.chatId === '120363000000000099@g.us' && /Project Knowledge Saved: project\.api_port/.test(m.text)));
  assert.ok(sentMessages.some(m => m.chatId === '15550001111@s.whatsapp.net' && /Project Knowledge Saved: project\.api_port/.test(m.text)));
  assert.equal(sentMessages.filter(m => m.chatId === '15550001111@s.whatsapp.net' && /project\.api_port/.test(m.text)).length, 1, 'Owner should receive exactly one project_memory notification without duplicate spam');
});

