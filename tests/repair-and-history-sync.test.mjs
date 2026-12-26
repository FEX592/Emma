import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, mkdir, writeFile, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../apps/server/lib/store.mjs';
import { createApp } from '../apps/server/server.mjs';
import { AgentRuntime, executeTool } from '../apps/agent/engine.mjs';
import {
  REPAIR_CATEGORIES,
  classifyRepairCategory,
  evaluateSensitiveOrDestructiveRepair,
  buildSystemRepairNotification
} from '../apps/agent/reflection.mjs';
import { proto } from 'gitplog';
import { BaileysAdapter } from '../apps/gateway/baileys.mjs';

const REPO_ROOT = new URL('../', import.meta.url).pathname;
const BASE_SETTINGS = { provider: 'openai', model: 'gpt-4o-mini', temperature: 0.2, requestTimeoutMs: 5000 };

test('System repair notifications cover all categories, include required fields, and never claim completed without verification', () => {
  assert.deepEqual(REPAIR_CATEGORIES, [
    'bug_fix',
    'self_repair',
    'config_repair',
    'performance_improvement',
    'dependency_repair',
    'recovery',
    'security_remediation'
  ]);

  assert.equal(classifyRepairCategory({ path: 'apps/server/lib/security.mjs' }), 'security_remediation');
  assert.equal(classifyRepairCategory({ path: 'package.json', goal: 'Fix broken dependency' }), 'dependency_repair');
  assert.equal(classifyRepairCategory({ path: 'config/settings.json', goal: 'Repair configuration' }), 'config_repair');
  assert.equal(classifyRepairCategory({ goal: 'Fix slow query bottleneck performance' }), 'performance_improvement');
  assert.equal(classifyRepairCategory({ tool: 'repair', args: { action: 'reconnect_whatsapp' } }), 'recovery');

  // Safeguard: requesting "completed" with verified !== true downgrades strictly to "attempted".
  const unverified = buildSystemRepairNotification({
    category: 'bug_fix',
    repairStatus: 'completed',
    problem: 'Handler crashed on empty payload.',
    cause: 'Missing null guard.',
    actionTaken: 'Updated apps/server/handler.mjs.',
    verified: false,
    backupPath: '/tmp/handler.bak'
  });
  assert.equal(unverified.repairStatus, 'attempted');
  assert.equal(unverified.verified, false);
  assert.equal(unverified.rollbackAvailable, true);
  assert.match(unverified.message, /Problem: Handler crashed/);
  assert.match(unverified.message, /Cause: Missing null guard/);
  assert.match(unverified.message, /Action taken: Updated/);
  assert.match(unverified.message, /Verification: Attempted only — not verified yet • backup saved for rollback/);
  assert.match(unverified.message, /Further intervention:/);

  const verifiedDone = buildSystemRepairNotification({
    category: 'self_repair',
    repairStatus: 'completed',
    problem: 'Inbound queue wedged.',
    cause: 'Stale lock after disconnect.',
    actionTaken: 'Recovered queue state cleanly.',
    verified: true,
    verificationSummary: '0 stuck processing items remain',
    rollbackAvailable: true
  });
  assert.equal(verifiedDone.repairStatus, 'completed');
  assert.equal(verifiedDone.verified, true);
  assert.match(verifiedDone.message, /Completed & Verified/);
  assert.match(verifiedDone.message, /0 stuck processing items remain/);
});

test('Sensitive or destructive repair safeguard requires explicit owner authorization', () => {
  // Non-owner blocked from system repairs and consequential writes
  const nonOwnerRepair = evaluateSensitiveOrDestructiveRepair({
    tool: 'repair',
    args: { action: 'close_stuck_tasks' },
    task: { actorRole: 'participant', goal: 'Repair stuck tasks' }
  });
  assert.equal(nonOwnerRepair.requiresAuthorization, true);

  const nonOwnerWrite = evaluateSensitiveOrDestructiveRepair({
    tool: 'write_file',
    args: { path: 'apps/server/server.mjs', content: 'x' },
    task: { actorRole: 'participant', goal: 'Patch server' }
  });
  assert.equal(nonOwnerWrite.requiresAuthorization, true);

  // Destructive shell commands blocked even for owner unless explicitly authorized
  const destructive = evaluateSensitiveOrDestructiveRepair({
    tool: 'run_command',
    args: { command: 'rm -rf data/emma.sqlite' },
    task: { actorRole: 'owner', goal: 'Fix database lockup' }
  });
  assert.equal(destructive.requiresAuthorization, true);

  // Unrequested modification of security file blocked until owner authorizes
  const sensitiveEdit = evaluateSensitiveOrDestructiveRepair({
    tool: 'write_file',
    args: { path: 'apps/server/lib/security.mjs', content: '// patch' },
    task: { actorRole: 'owner', goal: 'Improve formatting helper' }
  });
  assert.equal(sensitiveEdit.requiresAuthorization, true);

  // Authorized owner security remediation passes
  const authorizedSecurity = evaluateSensitiveOrDestructiveRepair({
    tool: 'write_file',
    args: { path: 'apps/server/lib/security.mjs', content: '// patch' },
    task: { actorRole: 'owner', goal: 'Fix security vulnerability in security.mjs' }
  });
  assert.equal(authorizedSecurity.requiresAuthorization, false);
});

test('Store creates pre-repair SQLite safety snapshots, persists repair notifications, and deduplicates history sync messages', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'emma-store-repair-hist-'));
  const store = await new Store(join(dir, 'emma.sqlite')).open();
  t.after(async () => {
    try { store.close(); } catch {}
    await rm(dir, { recursive: true, force: true });
  });

  const snapPath = store.createDatabaseSafetySnapshot('pre-test-repair');
  assert.ok(snapPath);
  const snapInfo = await stat(snapPath);
  assert.equal(snapInfo.isFile(), true);
  assert.ok(snapInfo.size > 0);

  const n1 = store.recordSystemRepairNotification({
    dedupeKey: 'repair:test:1',
    taskId: null,
    actorId: 'whatsapp:15551112222',
    conversationId: '15551112222@s.whatsapp.net',
    category: 'recovery',
    repairStatus: 'completed',
    problem: 'Queue stalled',
    cause: 'Timeout',
    actionTaken: 'Recovered queue',
    verified: true,
    verificationSummary: 'Verified clean',
    furtherIntervention: 'None required.',
    backupPath: snapPath,
    rollbackAvailable: true,
    message: 'System Recovery (Completed & Verified)'
  });
  assert.equal(n1.isNew, true);
  assert.equal(n1.verified, true);
  assert.equal(n1.backupPath, snapPath);

  // Duplicate dedupeKey must not create a second notification
  const dup = store.recordSystemRepairNotification({
    dedupeKey: 'repair:test:1',
    category: 'recovery',
    repairStatus: 'completed',
    problem: 'Queue stalled',
    cause: 'Timeout',
    actionTaken: 'Recovered queue',
    verified: true,
    furtherIntervention: 'None required.',
    message: 'System Recovery (Completed & Verified)'
  });
  assert.equal(dup.isNew, false);
  assert.equal(dup.id, n1.id);

  store.markSystemRepairNotificationDelivered(n1.id, { user: true, owner: true });
  const listed = store.listSystemRepairNotifications({ category: 'recovery', status: 'completed', limit: 10 });
  assert.equal(listed.length, 1);
  assert.equal(listed[0].deliveredToUser, true);
  assert.equal(listed[0].deliveredToOwner, true);

  // History upsert deduplicates and preserves chronological order without inflating unreadCount
  store.setChatPriority('120363000111222333@g.us', { priority: 'normal' });
  const firstBatch = store.upsertHistoryMessages([
    {
      chatId: '120363000111222333@g.us',
      messageId: 'HMSG-2',
      senderId: '15552223333@s.whatsapp.net',
      senderName: 'Sam',
      fromSelf: false,
      text: 'Second historical message',
      timestampIso: '2026-01-01T10:05:00.000Z',
      timestampSec: 1767261900,
      syncType: 'RECENT'
    },
    {
      chatId: '120363000111222333@g.us',
      messageId: 'HMSG-1',
      senderId: 'emma',
      senderName: 'EMMA',
      fromSelf: true,
      text: 'First historical message',
      timestampIso: '2026-01-01T10:00:00.000Z',
      timestampSec: 1767261600,
      syncType: 'RECENT'
    }
  ]);
  assert.equal(firstBatch.inserted, 2);
  assert.equal(firstBatch.chatsTouched, 1);

  const duplicateBatch = store.upsertHistoryMessages([
    {
      chatId: '120363000111222333@g.us',
      messageId: 'HMSG-2',
      senderId: '15552223333@s.whatsapp.net',
      senderName: 'Sam',
      fromSelf: false,
      text: 'Second historical message',
      timestampIso: '2026-01-01T10:05:00.000Z',
      syncType: 'RECENT'
    }
  ]);
  assert.equal(duplicateBatch.inserted, 0);
  assert.equal(duplicateBatch.skippedDuplicate, 1);

  const prio = store.getChatPriority('120363000111222333@g.us');
  assert.equal(prio.unreadCount, 0);
  assert.equal(prio.lastMessageAt, '2026-01-01T10:05:00.000Z');

  const anchors = store.listHistorySyncAnchors({ limit: 5 });
  assert.equal(anchors.length, 1);
  assert.equal(anchors[0].chatId, '120363000111222333@g.us');
  assert.equal(anchors[0].messageId, 'HMSG-1');
  assert.equal(anchors[0].fromMe, true);

  // @lid chats must also provide valid oldest-message anchors, while synthetic local-/reply- IDs are excluded
  store.upsertHistoryMessages([
    {
      chatId: '445566778899@lid',
      messageId: 'local-synthetic-ignore',
      senderId: 'emma',
      fromSelf: true,
      text: 'Synthetic local echo',
      timestampIso: '2026-01-01T09:00:00.000Z'
    },
    {
      chatId: '445566778899@lid',
      messageId: 'REAL-LID-MSG-1',
      senderId: '445566778899@lid',
      fromSelf: false,
      text: 'Real @lid peer message',
      timestampIso: '2026-01-01T09:05:00.000Z'
    }
  ]);
  const lidAnchor = store.listHistorySyncAnchors({ limit: 10 }).find(a => a.chatId === '445566778899@lid');
  assert.ok(lidAnchor, '@lid chat should yield a history sync anchor');
  assert.equal(lidAnchor.messageId, 'REAL-LID-MSG-1');
  assert.equal(lidAnchor.fromMe, false);
});

test('AgentRuntime saves consequential file backups, separates attempted from verified repairs, blocks unauthorized destructive repairs, and notifies both user and owner via server API', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'emma-repair-e2e-'));
  t.after(async () => rm(dir, { recursive: true, force: true }));

  await mkdir(join(dir, 'apps', 'demo'), { recursive: true });
  await writeFile(join(dir, 'apps', 'demo', 'worker.mjs'), 'export const broken = true;\n');

  const sent = [];
  const adapter = {
    kind: 'baileys',
    liveIntegration: true,
    onMessage: null,
    onEvent: null,
    onState: null,
    onHistorySync: null,
    getHistorySyncAnchors: null,
    initialize: async () => {},
    shutdown: async () => {},
    state: () => ({ state: 'paired', adapter: 'baileys', registered: true }),
    sendTyping: async () => {},
    sendText: async (jid, text, options = {}) => {
      sent.push({ jid, text, kind: options.kind || null });
      return { ok: true, messageId: `M-${sent.length}` };
    }
  };

  let fixStep = 0;
  const agentProvider = {
    async complete() {
      fixStep += 1;
      if (fixStep === 1) {
        // First try an unrequested destructive shell command (blocked pending authorization)
        return { type: 'tool_call', tool: 'run_command', arguments: { command: 'rm -rf apps/demo/worker.mjs' } };
      }
      if (fixStep === 2) {
        // Patch the broken module properly (triggers backup + 'attempted' notification)
        return { type: 'tool_call', tool: 'write_file', arguments: { path: 'apps/demo/worker.mjs', content: 'export const broken = false;\n' } };
      }
      if (fixStep === 3) {
        // Verify saved file cleanly (upgrades repair to 'completed' & 'verified')
        return { type: 'tool_call', tool: 'read_file', arguments: { path: 'apps/demo/worker.mjs' } };
      }
      return { type: 'final', text: 'Fixed apps/demo/worker.mjs and verified the updated file.' };
    }
  };

  const dashboardToken = 'test-repair-dashboard-token-123456';
  const app = await createApp({
    home: dir,
    agentRoot: dir,
    adapter,
    agentProvider,
    dashboardToken,
    reviewResponses: false,
    typingOptions: { minMs: 0, maxMs: 0, msPerChar: 0, jitterRatio: 0, sleep: async () => {} },
    host: '127.0.0.1',
    port: 0
  });
  await new Promise(resolveListen => app.server.listen(0, '127.0.0.1', resolveListen));
  t.after(() => app.close());

  app.store.setSetting('whatsapp.allowedNumbers', ['15550009999']);
  app.store.setSetting('whatsapp.chatAccess', {
    dmPolicy: 'allowlist',
    groupPolicy: 'allowlist',
    groupReadMode: 'adaptive',
    directNumbers: ['15557778888'],
    groupJids: []
  });

  // Also test stuck task repair directly with SQLite snapshot verification
  const stuckTask = app.store.createTask({ goal: 'wedged', actorId: 'local-owner', actorRole: 'owner', conversationId: 'local-dashboard' });
  app.store.updateTask(stuckTask.id, { status: 'running' });
  const repairResult = await executeTool('repair', { action: 'close_stuck_tasks' }, {
    workspace: dir,
    store: app.store,
    taskId: 'direct-repair-check',
    actorId: 'local-owner',
    actorRole: 'owner'
  });
  assert.equal(repairResult.closed, 1);
  assert.equal(repairResult.verified, true);
  assert.ok(repairResult.backupPath);

  // Run repair task initiated by owner in a separate WhatsApp group so both group/user AND owner DM receive notifications
  const fixTask = await app.agent.createTask({
    goal: 'Fix bug in apps/demo/worker.mjs and verify it',
    actorId: 'whatsapp:15557778888',
    actorRole: 'owner',
    conversationId: '120363999888777666@g.us'
  });
  await app.agent.running.get(fixTask.id);
  const doneTask = app.store.getTask(fixTask.id);
  assert.equal(doneTask.status, 'completed');

  // Verify backup file preserved original content
  const currentContent = await readFile(join(dir, 'apps', 'demo', 'worker.mjs'), 'utf8');
  assert.equal(currentContent, 'export const broken = false;\n');

  // Check recorded repair notifications lifecycle: awaiting_authorization -> attempted -> completed
  const allNotifs = app.store.listSystemRepairNotifications({ limit: 20 });
  const statuses = allNotifs.map(n => n.repairStatus);
  assert.ok(statuses.includes('awaiting_authorization'), 'Destructive repair block must notify awaiting_authorization');
  assert.ok(statuses.includes('attempted'), 'Pre-verification write_file repair must emit attempted');
  assert.ok(statuses.includes('completed'), 'Post-verification check must emit completed');

  const completedNotif = allNotifs.find(n => n.repairStatus === 'completed');
  assert.equal(completedNotif.verified, true);
  assert.equal(completedNotif.rollbackAvailable, true);
  assert.ok(completedNotif.backupPath);
  const savedBackup = await readFile(completedNotif.backupPath, 'utf8');
  assert.equal(savedBackup, 'export const broken = true;\n');

  // Verify both the requesting chat AND the owner DM received the repair notifications
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const done = app.store.listSystemRepairNotifications({ limit: 20 });
    if (done.length >= 3 && done.every(n => n.deliveredToUser && n.deliveredToOwner)) break;
    await new Promise(resolveWait => setTimeout(resolveWait, 40));
  }
  const isRepairNotifText = text => /Problem:/.test(text) && /Action taken:/.test(text) && /Verification:/.test(text);
  const repairMsgsToChat = sent.filter(m => m.jid === '120363999888777666@g.us' && isRepairNotifText(m.text));
  const repairMsgsToOwner = sent.filter(m => m.jid === '15550009999@s.whatsapp.net' && isRepairNotifText(m.text));
  assert.ok(repairMsgsToChat.length >= 3, 'User chat must receive all repair lifecycle notifications');
  assert.equal(repairMsgsToOwner.length, repairMsgsToChat.length, 'Owner DM must also receive each distinct repair notification');
  assert.ok(repairMsgsToOwner.some(m => /Awaiting Owner Authorization/i.test(m.text)));
  assert.ok(repairMsgsToOwner.some(m => /Attempted \(Unverified\)/i.test(m.text)));
  assert.ok(repairMsgsToOwner.some(m => /Completed & Verified/i.test(m.text)));

  // Check HTTP API endpoint /api/repair-notifications
  const addr = app.server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const res = await fetch(`${baseUrl}/api/repair-notifications?status=completed`, {
    headers: { authorization: `Bearer ${dashboardToken}` }
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.ok(Array.isArray(body.notifications));
  assert.equal(body.notifications[0].repairStatus, 'completed');
});

test('BaileysAdapter runs automatic lightweight history sync on reconnect without downloading media blobs or invoking LLM triage', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'emma-baileys-histsync-'));
  t.after(async () => rm(dir, { recursive: true, force: true }));

  let capturedSocketConfig = null;
  let onDemandCalls = [];
  let anchorFetchCalls = [];
  let mediaDownloadCalls = 0;
  let onMessageCalls = [];
  const emittedSockets = [];

  class FakeSocket {
    constructor() {
      this.ev = new EventEmitter();
      this.user = { id: '15550001111:1@s.whatsapp.net', lid: '111222333@lid' };
      this.ws = new EventEmitter();
      this.on = () => {};
    }
    async requestRecentConversationsOnDemand(opts) {
      onDemandCalls.push(opts);
      // Emit lightweight recent history set containing text + captionless media (media must NOT be downloaded)
      this.ev.emit('messaging-history.set', {
        syncType: 3, // RECENT
        isLatest: true,
        chats: [{ id: '120363000999888777@g.us', subject: 'Dev Sync Group' }],
        contacts: [{ id: '15552223333@s.whatsapp.net', name: 'Alice' }],
        messages: [
          {
            key: { remoteJid: '120363000999888777@g.us', id: 'HIST-TXT-1', fromMe: false, participant: '15552223333@s.whatsapp.net' },
            pushName: 'Alice',
            messageTimestamp: 1767262000,
            message: { conversation: 'Missed this while offline' }
          },
          {
            key: { remoteJid: '120363000999888777@g.us', id: 'HIST-IMG-1', fromMe: false, participant: '15552223333@s.whatsapp.net' },
            pushName: 'Alice',
            messageTimestamp: 1767262060,
            message: { imageMessage: { mimetype: 'image/jpeg', mediaKey: Buffer.from('abc') } }
          }
        ]
      });
      // Also emit messages.upsert with type='append' (WhatsApp history catch-up stream)
      this.ev.emit('messages.upsert', {
        type: 'append',
        messages: [
          {
            key: { remoteJid: '15553334444@s.whatsapp.net', id: 'HIST-PTT-1', fromMe: false },
            pushName: 'Bob',
            messageTimestamp: 1767262120,
            message: { audioMessage: { ptt: true, mimetype: 'audio/ogg' } }
          }
        ]
      });
    }
    async fetchMessageHistory(count, oldestKey, oldestTs) {
      anchorFetchCalls.push({ count, oldestKey, oldestTs });
    }
    end() {}
  }

  const persistedBatches = [];
  const adapter = new BaileysAdapter({
    home: dir,
    historySync: { cooldownMs: 0, conversationCount: 20, messagesPerConversation: 15 },
    authStateLoader: async () => ({
      state: { creds: { registered: true, me: { id: '15550001111@s.whatsapp.net' } }, keys: {} },
      saveCreds: () => {}
    }),
    socketFactory: cfg => {
      capturedSocketConfig = cfg;
      const sock = new FakeSocket();
      emittedSockets.push(sock);
      return sock;
    },
    mediaDownloader: async () => {
      mediaDownloadCalls += 1;
      return Buffer.from('should-never-run');
    },
    onMessage: async msg => {
      onMessageCalls.push(msg);
    },
    getHistorySyncAnchors: async () => [
      { chatId: '15553334444@s.whatsapp.net', messageId: 'OLD-1', fromMe: false, timestampMs: 1767260000000 }
    ],
    onHistorySync: async batch => {
      persistedBatches.push(batch);
      return { inserted: batch.messages.length, skippedDuplicate: 0, chatsTouched: 1 };
    }
  });
  t.after(() => adapter.shutdown());

  await adapter.connect();
  const sock = emittedSockets[0];

  // Validate socket-level lightweight history config
  assert.equal(capturedSocketConfig.syncFullHistory, false);
  assert.equal(capturedSocketConfig.shouldSyncHistoryMessage({ syncType: 2 }), false, 'Must skip FULL syncType');
  assert.equal(capturedSocketConfig.shouldSyncHistoryMessage({ syncType: 1 }), false, 'Must skip INITIAL_STATUS_V3 syncType');
  assert.equal(capturedSocketConfig.shouldSyncHistoryMessage({ syncType: 3 }), true, 'Must keep RECENT syncType');
  assert.equal(capturedSocketConfig.shouldSyncHistoryMessage({ syncType: 6 }), true, 'Must keep ON_DEMAND syncType');

  // 1) Initial session reconnect opens -> automatically runs lightweight history sync
  sock.ev.emit('connection.update', { connection: 'open' });
  await new Promise(resolveWait => setTimeout(resolveWait, 40));

  assert.equal(onDemandCalls.length, 1);
  assert.deepEqual(onDemandCalls[0], { conversationCount: 20, messagesPerConversation: 15 });
  assert.equal(mediaDownloadCalls, 0, 'Historical media blobs must never be downloaded automatically');
  assert.equal(onMessageCalls.length, 0, 'Synced history must never trigger inbound LLM screening');
  assert.equal(persistedBatches.length, 2);

  const syncedRecords = persistedBatches.flatMap(b => b.messages);
  assert.equal(syncedRecords.find(r => r.messageId === 'HIST-TXT-1').text, 'Missed this while offline');
  assert.equal(syncedRecords.find(r => r.messageId === 'HIST-IMG-1').text, '[image attachment]');
  assert.equal(syncedRecords.find(r => r.messageId === 'HIST-PTT-1').text, '[Voice note]');

  // 2) Simulated drop + reconnect again triggers another lightweight sync run cleanly
  sock.ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 408 } } } });
  await new Promise(resolveWait => setTimeout(resolveWait, 20));
  sock.ev.emit('connection.update', { connection: 'open' });
  await new Promise(resolveWait => setTimeout(resolveWait, 40));

  assert.equal(onDemandCalls.length, 2);
  const snap = adapter.diagnosticSnapshot();
  assert.equal(snap.historySync.lightweight, true);
  assert.equal(snap.historySync.totalSyncRuns, 2);
  assert.equal(snap.historySync.lastTrigger, 'reconnect');
  assert.equal(snap.historySync.skippedMediaDownloads, 4);

  // 3) Force anchor fallback when repair reconnect runs
  const forced = await adapter.runLightweightHistorySync({ trigger: 'repair_reconnect', force: true });
  assert.equal(forced.ok, true);
  assert.equal(anchorFetchCalls.length, 1);
  assert.equal(anchorFetchCalls[0].oldestKey.id, 'OLD-1');

  // 4) Never trigger automatic history sync during brand-new unpaired pairing
  adapter.pendingPairing = { method: 'qr', requesting: false };
  adapter.authState = { creds: { registered: false }, keys: {} };
  adapter.hasConnectedOnce = false;
  onDemandCalls.length = 0;
  sock.ev.emit('connection.update', { connection: 'open' });
  await new Promise(resolveWait => setTimeout(resolveWait, 30));
  assert.equal(onDemandCalls.length, 0, 'Fresh pairing must not run reconnect history sync');
});

test('BaileysAdapter intercepts syncType 9 (RECENT_CONVERSATIONS_ON_DEMAND) notifications and runs anchor fetch when PDO is async', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'emma-baileys-sync9-'));
  t.after(async () => rm(dir, { recursive: true, force: true }));

  const sockets = [];
  const lidMappingsStored = [];
  const anchorCalls = [];
  const onDemandCalls = [];
  const processorCalls = [];
  const persistedBatches = [];
  const onMessageCalls = [];

  class FakeSocket {
    constructor() {
      this.ev = new EventEmitter();
      this.user = { id: '15550001111:1@s.whatsapp.net', lid: '111222333@lid' };
      this.ws = new EventEmitter();
      this.on = () => {};
      this.signalRepository = {
        lidMapping: {
          storeLIDPNMappings: async list => {
            lidMappingsStored.push(...list);
          }
        }
      };
    }
    async requestRecentConversationsOnDemand(opts) {
      // Simulate real WhatsApp network: IQ returns immediately without synchronously emitting messaging-history.set
      onDemandCalls.push(opts);
    }
    async fetchMessageHistory(count, oldestKey, oldestTs) {
      anchorCalls.push({ count, oldestKey, oldestTs });
    }
    end() {}
  }

  const adapter = new BaileysAdapter({
    home: dir,
    historySync: { cooldownMs: 0, conversationCount: 10, messagesPerConversation: 10 },
    authStateLoader: async () => ({
      state: { creds: { registered: true, me: { id: '15550001111@s.whatsapp.net' } }, keys: {} },
      saveCreds: () => {}
    }),
    socketFactory: () => {
      const sock = new FakeSocket();
      sockets.push(sock);
      return sock;
    },
    historySyncProcessor: async notification => {
      processorCalls.push(notification.syncType);
      return {
        syncType: notification.syncType,
        chats: [{ id: '120363000555666777@g.us', subject: 'Sync9 Group' }],
        contacts: [{ id: '15554445555@s.whatsapp.net', name: 'Cara' }],
        lidPnMappings: [{ lid: '999888777@lid', pn: '15554445555@s.whatsapp.net' }],
        messages: [
          {
            key: {
              remoteJid: '120363000555666777@g.us',
              id: 'SYNC9-MSG-1',
              fromMe: false,
              participant: '999888777@lid'
            },
            pushName: 'Cara',
            messageTimestamp: 1767262500,
            message: { conversation: 'Recovered from syncType 9 notification' }
          }
        ]
      };
    },
    getHistorySyncAnchors: async () => [
      { chatId: '15554445555@s.whatsapp.net', messageId: 'REAL-ANCHOR-1', fromMe: false, timestampMs: 1767260000000 }
    ],
    onMessage: async msg => {
      onMessageCalls.push(msg);
    },
    onHistorySync: async batch => {
      persistedBatches.push(batch);
      return { inserted: batch.messages.length, skippedDuplicate: 0, chatsTouched: 1 };
    }
  });
  t.after(() => adapter.shutdown());

  await adapter.connect();
  const sock = sockets[0];
  sock.ev.emit('connection.update', { connection: 'open' });
  await new Promise(r => setTimeout(r, 40));

  // Async PDO did not synchronously yield batches, so anchor fetch MUST also run!
  assert.equal(onDemandCalls.length, 1);
  assert.equal(anchorCalls.length, 1);
  assert.equal(anchorCalls[0].oldestKey.id, 'REAL-ANCHOR-1');

  // Now simulate WhatsApp asynchronously sending the RECENT_CONVERSATIONS_ON_DEMAND (syncType 9) notification
  sock.ev.emit('messages.upsert', {
    type: 'notify',
    messages: [
      {
        key: { remoteJid: '15550001111@s.whatsapp.net', id: 'PROTO-HIST-9', fromMe: false },
        message: {
          protocolMessage: {
            type: proto.Message.ProtocolMessage.Type.HISTORY_SYNC_NOTIFICATION,
            historySyncNotification: {
              syncType: proto.HistorySync.HistorySyncType.RECENT_CONVERSATIONS_ON_DEMAND
            }
          }
        }
      }
    ]
  });
  await new Promise(r => setTimeout(r, 40));

  assert.deepEqual(processorCalls, [proto.HistorySync.HistorySyncType.RECENT_CONVERSATIONS_ON_DEMAND]);
  assert.equal(lidMappingsStored.length, 1);
  assert.equal(persistedBatches.length, 1);
  assert.equal(persistedBatches[0].trigger, 'socket_history_notification');
  assert.equal(persistedBatches[0].messages[0].text, 'Recovered from syncType 9 notification');
  assert.equal(persistedBatches[0].messages[0].senderJid, '15554445555@s.whatsapp.net');
  assert.equal(onMessageCalls.length, 0, 'Protocol history sync notifications must never invoke inbound LLM triage');
});

test('Server runs synced/append messages through normal inbound pipeline silently with only synced inbound logged', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'emma-sync-full-inbound-'));
  t.after(async () => rm(dir, { recursive: true, force: true }));

  const socks = [];
  const sentMessages = [];
  const capturedLogs = [];
  const captureLogger = {
    level: 'info',
    isEnabled: () => true,
    waIn: (title, fields, body) => capturedLogs.push({ tag: 'WA_IN', title, fields, body }),
    waOut: (title, fields, body) => capturedLogs.push({ tag: 'WA_OUT', title, fields, body }),
    gateway: (title, fields) => capturedLogs.push({ tag: 'GATEWAY', title, fields }),
    route: (title, fields) => capturedLogs.push({ tag: 'ROUTE', title, fields }),
    info: (tag, title, fields, body) => capturedLogs.push({ tag, title, fields, body }),
    warn: (tag, title, fields, body) => capturedLogs.push({ tag, title, fields, body }),
    error: (tag, title, fields, body) => capturedLogs.push({ tag, title, fields, body }),
    debug: () => {}
  };

  let mediaDownloadCalls = 0;
  let modelCalls = 0;

  class FakeSocket {
    constructor() {
      this.ev = new EventEmitter();
      this.user = { id: '15550001111:1@s.whatsapp.net', lid: '111222333@lid' };
      this.ws = new EventEmitter();
      this.on = () => {};
    }
    async sendMessage(jid, content, opts = {}) {
      sentMessages.push({ jid, content, opts });
      return { key: { remoteJid: jid, id: `SENT-${sentMessages.length}`, fromMe: true } };
    }
    async groupMetadata(jid) {
      return { id: jid, subject: 'Ops Group', participants: [] };
    }
    async requestRecentConversationsOnDemand() {}
    async fetchMessageHistory() {}
    end() {}
  }

  const adapter = new BaileysAdapter({
    home: dir,
    appLogger: captureLogger,
    historySync: { cooldownMs: 0 },
    authStateLoader: async () => ({
      state: { creds: { registered: true, me: { id: '15550001111@s.whatsapp.net', lid: '111222333@lid' } }, keys: {} },
      saveCreds: () => {}
    }),
    socketFactory: () => {
      const sock = new FakeSocket();
      socks.push(sock);
      return sock;
    },
    mediaDownloader: async () => {
      mediaDownloadCalls += 1;
      return Buffer.from('never');
    }
  });

  const app = await createApp({
    home: dir,
    agentRoot: dir,
    adapter,
    logger: captureLogger,
    agentProvider: {
      async complete() {
        modelCalls += 1;
        return { decision: 'ignore', shouldReply: false };
      }
    },
    settings: BASE_SETTINGS,
    reviewResponses: false,
    typingOptions: { minMs: 0, maxMs: 0, msPerChar: 0, jitterRatio: 0, sleep: async () => {} },
    host: '127.0.0.1',
    port: 0
  });
  await new Promise(resolveListen => app.server.listen(0, '127.0.0.1', resolveListen));
  t.after(() => app.close());

  const ownerNum = '15559990000';
  const groupJid = '120363777888999@g.us';
  app.store.setSetting('whatsapp.allowedNumbers', [ownerNum]);
  app.store.setSetting('whatsapp.chatAccess', {
    dmPolicy: 'all',
    groupPolicy: 'all',
    groupReadMode: 'adaptive'
  });

  // Pre-store EMMA's earlier message so quoted reply detection finds repliedToSelf
  app.store.addConversationMessage({
    conversationId: groupJid,
    senderId: 'emma',
    senderName: 'EMMA',
    senderRole: 'assistant',
    role: 'assistant',
    content: 'Antilink is watching this chat.',
    messageId: 'EMMA-PRIOR-1',
    createdAt: new Date(Date.now() - 120_000).toISOString()
  });

  // Install a real programmable module for invite links
  await app.waEventRuntime.create({
    id: 'sync-antilink',
    name: 'Sync Antilink',
    bypassReadMode: true,
    code: `
export function setup(ctx) {
  ctx.on('messages.upsert', async (evt, c) => {
    if (evt.text && /chat\\.whatsapp\\.com/i.test(evt.text) && !c.policy.isOwner(evt.actorJid)) {
      await c.reply(evt, c.format.warning('Invite links are blocked here.'));
      return { bypassAgent: true };
    }
  }, { bypassReadMode: true });
}
`
  });

  if (!socks.length) await adapter.connect();
  const sock = socks[socks.length - 1];
  sock.ev.emit('connection.update', { connection: 'open' });
  await new Promise(r => setTimeout(r, 30));

  const nowSec = Math.floor(Date.now() / 1000) - 10;
  const staleSec = Math.floor(Date.now() / 1000) - (3 * 24 * 60 * 60); // 3 days old backfill
  // Simulate missed offline messages + stale backfill delivered via messages.upsert(type='append')
  sock.ev.emit('messages.upsert', {
    type: 'append',
    messages: [
      {
        key: {
          remoteJid: groupJid,
          id: 'APP-STALE-0',
          fromMe: false,
          participant: '15553334444@s.whatsapp.net'
        },
        pushName: 'Bob',
        messageTimestamp: staleSec,
        message: { conversation: 'Old message from 3 days ago' }
      },
      {
        key: {
          remoteJid: groupJid,
          id: 'APP-MENTION-QUOTE-1',
          fromMe: false,
          participant: `${ownerNum}@s.whatsapp.net`
        },
        pushName: 'OwnerFex',
        messageTimestamp: nowSec,
        message: {
          extendedTextMessage: {
            text: '@111222333 status check please',
            contextInfo: {
              stanzaId: 'EMMA-PRIOR-1',
              participant: '15550001111@s.whatsapp.net',
              mentionedJid: ['111222333@lid'],
              quotedMessage: { conversation: 'Antilink is watching this chat.' }
            }
          }
        }
      },
      {
        key: {
          remoteJid: groupJid,
          id: 'APP-PTT-2',
          fromMe: false,
          participant: '15553334444@s.whatsapp.net'
        },
        pushName: 'Bob',
        messageTimestamp: nowSec + 1,
        message: {
          audioMessage: { ptt: true, mimetype: 'audio/ogg' }
        }
      },
      {
        key: {
          remoteJid: groupJid,
          id: 'APP-LINK-3',
          fromMe: false,
          participant: '15553334444@s.whatsapp.net'
        },
        pushName: 'Bob',
        messageTimestamp: nowSec + 2,
        message: {
          conversation: 'Join my spam group https://chat.whatsapp.com/ABC123'
        }
      }
    ]
  });

  const deadline = Date.now() + 2500;
  while ((sentMessages.length === 0 || modelCalls === 0) && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 25));
  }
  await new Promise(r => setTimeout(r, 80));

  assert.equal(mediaDownloadCalls, 0, 'Synced append messages must never download media blobs');
  assert.ok(modelCalls >= 1, 'Fresh synced inbound messages must flow through normal EMMA inbound screening');

  // Verify NO background resync chatter was logged
  assert.equal(
    capturedLogs.some(l => /history sync|resync/i.test(String(l.title || ''))),
    false,
    `Unexpected resync log found: ${JSON.stringify(capturedLogs.filter(l => /history sync|resync/i.test(String(l.title || ''))))}`
  );

  // Verify ONLY the fresh synced inbound messages were logged via WA_IN (not stale backfill)
  const loggedIds = capturedLogs.filter(l => l.tag === 'WA_IN').map(l => l.fields?.messageId);
  assert.ok(loggedIds.includes('APP-MENTION-QUOTE-1'));
  assert.ok(loggedIds.includes('APP-PTT-2'));
  assert.ok(loggedIds.includes('APP-LINK-3'));
  assert.equal(loggedIds.includes('APP-STALE-0'), false, 'Stale historical backfill must stay silent in background');

  const storedMsgs = app.store.listConversationMessages(groupJid, { limit: 10 });
  const mentionMsg = storedMsgs.find(m => m.messageId === 'APP-MENTION-QUOTE-1');
  assert.ok(mentionMsg, 'Synced message should be persisted in conversation_messages');
  assert.equal(mentionMsg.senderRole, 'owner');
  assert.match(mentionMsg.content, /^\[Replying to EMMA \(your own earlier message\): Antilink is watching this chat\.\]/);
  assert.ok(mentionMsg.content.includes('@EMMA status check please'));
  assert.equal(mentionMsg.metadata?.repliedToSelf, true);
  assert.equal(mentionMsg.metadata?.mentionedSelf, true);
  assert.equal(mentionMsg.metadata?.rawType, 'append');
  assert.equal(mentionMsg.metadata?.lightweight, true);

  const staleMsg = storedMsgs.find(m => m.messageId === 'APP-STALE-0');
  assert.ok(staleMsg, 'Stale backfill must still be persisted silently as context');

  const pttMsg = storedMsgs.find(m => m.messageId === 'APP-PTT-2');
  assert.equal(pttMsg.content, '[Voice note]');
  assert.equal(pttMsg.metadata?.isVoiceNote, true);

  // Fresh append message matched module inside full inbound pipeline and sent styled box reply
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].jid, groupJid);
  assert.match(sentMessages[0].content.text, /Invite links are blocked here\./);
  assert.match(sentMessages[0].content.text, /^╭─ ⚠️ \*WARNING\*/m);

  // Replay of exact same messageId via notify must be deduplicated cleanly via inbound_messages
  const callsBeforeReplay = modelCalls;
  sock.ev.emit('messages.upsert', {
    type: 'notify',
    messages: [
      {
        key: {
          remoteJid: groupJid,
          id: 'APP-MENTION-QUOTE-1',
          fromMe: false,
          participant: `${ownerNum}@s.whatsapp.net`
        },
        pushName: 'OwnerFex',
        messageTimestamp: nowSec,
        message: { conversation: '@111222333 status check please' }
      }
    ]
  });
  await new Promise(r => setTimeout(r, 80));
  assert.equal(modelCalls, callsBeforeReplay, 'Duplicate replay via notify after sync must stay deduplicated');
});


