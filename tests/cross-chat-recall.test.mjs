import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import os from 'node:os';

import { Store } from '../apps/server/lib/store.mjs';
import { DEFAULT_CHAT_ACCESS, DEFAULT_SETTINGS } from '../apps/server/lib/settings.mjs';
import { createQuickActionEngine } from '../apps/server/lib/quick-action-engine.mjs';
import {
  AgentRuntime,
  executeTool,
  looksLikeCrossChatRecall,
  buildRecallQueryFromContext
} from '../apps/agent/engine.mjs';

async function makeFixture(t) {
  const root = mkdtempSync(join(os.tmpdir(), 'emma-cross-recall-'));
  const home = join(root, 'home');
  const workspace = join(root, 'workspace');
  mkdirSync(workspace, { recursive: true });
  const store = new Store(join(home, 'emma.sqlite'));
  await store.open();
  const settings = structuredClone(DEFAULT_SETTINGS);
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, home, workspace, store, settings };
}

test('looksLikeCrossChatRecall and buildRecallQueryFromContext handle recall prompts and "Not in this chat" follow-ups', () => {
  assert.equal(looksLikeCrossChatRecall('No problem still remember the antilink setup I talked about?'), true);
  assert.equal(looksLikeCrossChatRecall('Not in this chat'), true);
  assert.equal(looksLikeCrossChatRecall('Check the other group'), true);
  assert.equal(looksLikeCrossChatRecall('gm bro how are you'), false);

  const transcript = [
    { role: 'user', isSelf: false, content: 'No problem still remember the antilink setup I talked about?' },
    { role: 'assistant', isSelf: true, content: 'I do not remember that one.' }
  ];
  const q = buildRecallQueryFromContext('Not in this chat', transcript);
  assert.match(q, /antilink setup/i);
});

test('owner cross-chat recall pulls memories, messages, episodes, and triggers across ALL chats using fast keywords', async (t) => {
  const { home, workspace, store, settings } = await makeFixture(t);
  const ownerActor = 'whatsapp:2347077276997';
  const ownerDm = '2347077276997@s.whatsapp.net';
  const groupJid = '120363999000111222@g.us';

  // Seed antilink data inside a DIFFERENT group chat
  store.saveMemory(ownerActor, 'group.antilink', 'Antilink deletes WhatsApp invite links and warns the sender once.', {
    scope: 'chat',
    conversationId: groupJid,
    kind: 'rule',
    importance: 5,
    pinned: true
  });
  store.addConversationMessage({
    conversationId: groupJid,
    senderId: ownerActor,
    senderName: 'Fex',
    senderRole: 'owner',
    role: 'user',
    content: 'Set up antilink here: auto delete group links and warn offenders.',
    messageId: 'MSG-GROUP-ANTILINK-1'
  });
  const t1 = store.createTask({
    actorId: ownerActor,
    actorRole: 'owner',
    conversationId: groupJid,
    goal: 'Configure antilink trigger for test group'
  });
  store.recordEpisode({
    actorId: ownerActor,
    taskId: t1.id,
    conversationId: groupJid,
    goal: 'Configure antilink trigger for test group',
    outcome: 'Enabled antilink preset with delete_message and warning reply.',
    status: 'completed'
  });
  store.createWhatsAppTrigger({
    ownerActorId: ownerActor,
    conversationId: groupJid,
    scope: 'chat',
    name: 'group-antilink',
    description: 'Auto-delete links in test group',
    eventType: 'messages.upsert',
    conditions: [{ field: 'text', op: 'contains', value: 'https://' }],
    actions: [{ type: 'operation', operation: 'delete_message' }],
    enabled: true,
    bypassAgent: true
  });

  // Call search_memory from DM with scope=all and keywords
  const res = await executeTool('search_memory', {
    scope: 'all',
    query: 'antilink setup',
    keywords: ['antilink', 'trigger']
  }, {
    store,
    settings,
    workspace,
    home,
    actorId: ownerActor,
    actorRole: 'owner',
    conversationId: ownerDm,
    taskId: 'recall-owner-1'
  });

  assert.equal(res.accessScope, 'all_chats');
  assert.ok(res.memories.some(m => m.key === 'group.antilink' && m.chatId === groupJid));
  assert.ok(res.messages.some(m => m.chatId === groupJid && m.content.includes('auto delete group links')));
  assert.ok(res.episodes.some(e => e.conversationId === groupJid && e.goal.includes('antilink')));
  assert.ok(res.triggers.some(tr => tr.name === 'group-antilink' && tr.chatId === groupJid));

  // read_chat_history jid="all" with keyword query also finds it
  const hist = await executeTool('whatsapp_operation', {
    operation: 'read_chat_history',
    jid: 'all',
    query: 'antilink'
  }, {
    store,
    settings,
    workspace,
    home,
    actorId: ownerActor,
    actorRole: 'owner',
    conversationId: ownerDm,
    taskId: 'hist-all-1'
  });
  assert.equal(hist.jid, 'all');
  assert.ok(hist.messages.some(m => m.chatId === groupJid && m.content.includes('antilink')));
});

test('non-owner cross-chat recall works across ALL chats related to that user and NEVER leaks unrelated users', async (t) => {
  const { home, workspace, store, settings } = await makeFixture(t);
  store.setSetting('whatsapp.chatAccess', { ...(DEFAULT_SETTINGS.whatsapp?.chatAccess || {}), nonOwnerTools: 'chat' });
  const aliceActor = 'whatsapp:15551110001';
  const aliceDm = '15551110001@s.whatsapp.net';
  const sharedGroupA = '120363000111000@g.us';

  const bobActor = 'whatsapp:15552220002';
  const bobDm = '15552220002@s.whatsapp.net';
  const privateGroupB = '120363000222000@g.us';

  // Alice participated in sharedGroupA
  store.addConversationMessage({
    conversationId: sharedGroupA,
    senderId: aliceActor,
    senderName: 'Alice',
    senderRole: 'participant',
    role: 'user',
    content: 'My deploy schedule note: deploy on Tuesdays.',
    messageId: 'ALICE-GRP-1'
  });
  store.saveMemory(aliceActor, 'group.deploy', 'Alice deploy schedule is Tuesday evenings.', {
    scope: 'chat',
    conversationId: sharedGroupA
  });
  store.saveMemory(aliceActor, 'alice.note', 'Alice likes concise deploy summaries.', {
    scope: 'actor'
  });
  store.saveMemory('global', 'rule.deploy_window', 'Global deploy freeze starts Friday 5pm.', {
    scope: 'global'
  });
  const aliceTask = store.createTask({
    actorId: aliceActor,
    actorRole: 'participant',
    conversationId: sharedGroupA,
    goal: 'Check deploy schedule for Alice'
  });
  store.recordEpisode({
    actorId: aliceActor,
    taskId: aliceTask.id,
    conversationId: sharedGroupA,
    goal: 'Check deploy schedule for Alice',
    outcome: 'Confirmed Tuesday deploy window.',
    status: 'completed'
  });

  // Bob's completely unrelated private DM & group (also mentions "deploy"!)
  store.addConversationMessage({
    conversationId: bobDm,
    senderId: bobActor,
    senderName: 'Bob',
    senderRole: 'participant',
    role: 'user',
    content: 'Secret Bob deploy password rotation on Sunday.',
    messageId: 'BOB-DM-1'
  });
  store.addConversationMessage({
    conversationId: privateGroupB,
    senderId: bobActor,
    senderName: 'Bob',
    senderRole: 'participant',
    role: 'user',
    content: 'Private Group B deploy plan is classified.',
    messageId: 'BOB-GRP-1'
  });
  store.saveMemory(bobActor, 'bob.secret_deploy', 'Bob secret deploy key location.', { scope: 'actor' });
  store.saveMemory(bobActor, 'groupb.deploy', 'Private Group B deploy plan.', { scope: 'chat', conversationId: privateGroupB });
  const bobTask = store.createTask({
    actorId: bobActor,
    actorRole: 'participant',
    conversationId: privateGroupB,
    goal: 'Bob private deploy checklist'
  });
  store.recordEpisode({
    actorId: bobActor,
    taskId: bobTask.id,
    conversationId: privateGroupB,
    goal: 'Bob private deploy checklist',
    outcome: 'Bob private deploy outcome.',
    status: 'completed'
  });
  store.createWhatsAppTrigger({
    ownerActorId: bobActor,
    conversationId: privateGroupB,
    scope: 'chat',
    name: 'bob-deploy-trigger',
    description: 'Bob private deploy automation',
    eventType: 'messages.upsert',
    conditions: [],
    actions: [],
    enabled: true
  });

  // Alice calls search_memory(scope="all", query="deploy") from her DM
  const aliceRes = await executeTool('search_memory', {
    scope: 'all',
    query: 'deploy',
    keywords: ['deploy', 'schedule']
  }, {
    store,
    settings,
    workspace,
    home,
    actorId: aliceActor,
    actorRole: 'participant',
    conversationId: aliceDm,
    taskId: 'alice-recall-1'
  });

  assert.equal(aliceRes.accessScope, 'user_related_chats');
  assert.ok(aliceRes.memories.some(m => m.key === 'group.deploy' && m.chatId === sharedGroupA));
  assert.ok(aliceRes.memories.some(m => m.key === 'alice.note'));
  assert.ok(aliceRes.memories.some(m => m.key === 'rule.deploy_window'));
  assert.ok(aliceRes.messages.some(m => m.chatId === sharedGroupA && m.content.includes('Tuesdays')));
  assert.ok(aliceRes.episodes.some(e => e.conversationId === sharedGroupA && e.goal.includes('Alice')));

  // STRICT ISOLATION: ZERO leakage of Bob's DM, privateGroupB, actor memory, episode, or trigger
  const serialized = JSON.stringify(aliceRes);
  assert.ok(!serialized.includes('Bob secret deploy'));
  assert.ok(!serialized.includes('Private Group B'));
  assert.ok(!serialized.includes('Secret Bob deploy'));
  assert.ok(!serialized.includes('bob-deploy-trigger'));
  assert.ok(!serialized.includes('Bob private deploy'));

  // search_episodes(scope="all") for Alice returns Alice's episodes, not Bob's
  const epRes = await executeTool('search_episodes', {
    scope: 'all',
    query: 'deploy'
  }, {
    store,
    settings,
    workspace,
    home,
    actorId: aliceActor,
    actorRole: 'participant',
    conversationId: aliceDm,
    taskId: 'alice-ep-1'
  });
  assert.ok(epRes.episodes.some(e => e.goal.includes('Alice')));
  assert.ok(!epRes.episodes.some(e => e.goal.includes('Bob')));
});

test('screenInboundMessage and AgentRuntime preload cross-chat recall hits including "Not in this chat" follow-up', async (t) => {
  const { workspace, store, settings } = await makeFixture(t);
  const ownerActor = 'whatsapp:2347077276997';
  const ownerDm = '2347077276997@s.whatsapp.net';
  const groupJid = '120363888777666@g.us';

  store.saveMemory(ownerActor, 'group.antilink', 'Antilink setup: delete links and warn user once.', {
    scope: 'chat',
    conversationId: groupJid,
    kind: 'rule',
    importance: 5
  });

  const capturedTriage = [];
  const capturedTaskPrompts = [];
  const provider = {
    async complete(messages) {
      const sys = String(messages[0]?.content || '');
      if (sys.includes('Inbound WhatsApp message screening')) {
        capturedTriage.push(JSON.parse(messages[1].content));
        return { type: 'final', text: JSON.stringify({ shouldReply: true, decision: 'engage', isTask: true }) };
      }
      capturedTaskPrompts.push(String(messages[1]?.content || ''));
      return { type: 'final', text: 'Found it — your antilink setup deletes links and warns once.' };
    }
  };

  const runtime = new AgentRuntime({ store, settings, workspace, provider });

  // 1) Triage on "Not in this chat" with prior antilink message in transcript
  await runtime.screenInboundMessage({
    text: 'Not in this chat',
    isGroup: false,
    chatId: ownerDm,
    actorId: ownerActor,
    senderName: 'Fex',
    isOwner: true,
    transcript: [
      { role: 'user', isSelf: false, content: 'No problem still remember the antilink setup I talked about?' },
      { role: 'assistant', isSelf: true, content: 'I do not remember.' }
    ]
  });
  assert.equal(capturedTriage.length, 1);
  assert.ok(capturedTriage[0].crossChatRecall?.memories?.some(m => m.key === 'group.antilink'));
  assert.ok(capturedTriage[0].recallHint);

  // 2) AgentRuntime task preloads crossChatRecall automatically
  const task = await runtime.createTask({
    goal: 'No problem still remember the antilink setup I talked about?',
    actorId: ownerActor,
    actorRole: 'owner',
    conversationId: ownerDm
  });
  for (let i = 0; i < 40 && !['completed', 'failed'].includes(store.getTask(task.id).status); i += 1) {
    await new Promise(r => setTimeout(r, 15));
  }
  assert.equal(store.getTask(task.id).status, 'completed');
  assert.ok(capturedTaskPrompts.some(p => p.includes('Cross-chat recall hits') && p.includes('group.antilink')));
});

test('/recall quick action works standalone (owner + non-owner isolation) and via AgentRuntime tool', async (t) => {
  const { home, workspace, store, settings } = await makeFixture(t);
  store.setSetting('whatsapp.allowedNumbers', ['2347077276997']);
  store.setSetting('whatsapp.chatAccess', {
    ...DEFAULT_CHAT_ACCESS,
    dmPolicy: 'all',
    nonOwnerTools: 'chat'
  });

  const ownerActor = 'whatsapp:2347077276997';
  const ownerDm = '2347077276997@s.whatsapp.net';
  const opsGroup = '120363777000111@g.us';

  const aliceActor = 'whatsapp:15551110001';
  const aliceDm = '15551110001@s.whatsapp.net';
  const aliceGroup = '120363777000222@g.us';

  const bobActor = 'whatsapp:15552220002';
  const bobDm = '15552220002@s.whatsapp.net';

  // Seed owner data in opsGroup
  store.saveMemory(ownerActor, 'group.antilink', 'Antilink auto-deletes chat.whatsapp.com invite links.', {
    scope: 'chat',
    conversationId: opsGroup,
    kind: 'rule',
    importance: 5
  });
  store.addConversationMessage({
    conversationId: opsGroup,
    senderId: ownerActor,
    senderName: 'Fex',
    senderRole: 'owner',
    role: 'user',
    content: 'Enable antilink moderation in opsGroup.',
    messageId: 'OPS-ANTILINK-1'
  });

  // Seed Alice + Bob data around "budget"
  store.addConversationMessage({
    conversationId: aliceGroup,
    senderId: aliceActor,
    senderName: 'Alice',
    senderRole: 'participant',
    role: 'user',
    content: 'Alice budget cap is 500 USD.',
    messageId: 'ALICE-BUDGET-1'
  });
  store.saveMemory(aliceActor, 'alice.budget', 'Alice budget tracker in Sheets.', { scope: 'actor' });
  store.addConversationMessage({
    conversationId: bobDm,
    senderId: bobActor,
    senderName: 'Bob',
    senderRole: 'participant',
    role: 'user',
    content: 'Bob secret budget vault code 9999.',
    messageId: 'BOB-BUDGET-1'
  });
  store.saveMemory(bobActor, 'bob.budget_secret', 'Bob classified budget vault 9999.', { scope: 'actor' });

  const sentReplies = [];
  const qaEngine = createQuickActionEngine({
    store,
    settings,
    workspace,
    home,
    sendReply: async (jid, text) => {
      sentReplies.push({ jid, text });
      return { ok: true, messageId: `reply-${sentReplies.length}`, text };
    }
  });
  t.after(() => qaEngine.close());

  // 1) Owner runs `/recall antilink setup` standalone in DM -> sees opsGroup hits in formatted reply
  const ownerRun = await qaEngine.run({
    message: {
      chatId: ownerDm,
      messageId: 'IN-OWNER-QA-1',
      senderJid: ownerDm,
      senderName: 'Fex',
      text: '/recall antilink'
    },
    senderNumber: '2347077276997',
    senderName: 'Fex',
    auth: { allowed: true, role: 'owner', isOwner: true },
    allowAcceptedInbound: true
  });
  assert.equal(ownerRun.ok, true);
  assert.equal(ownerRun.slug, 'recall');
  assert.ok(sentReplies[0]?.text.includes('Memories ('));
  assert.ok(sentReplies[0]?.text.includes('group.antilink'));
  assert.ok(sentReplies[0]?.text.includes('Messages ('));
  assert.ok(sentReplies[0]?.text.includes(opsGroup));

  // 2) Non-owner Alice runs `/recall budget` -> gets Alice hits only, zero Bob leakage
  const aliceRun = await qaEngine.run({
    message: {
      chatId: aliceDm,
      messageId: 'IN-ALICE-QA-1',
      senderJid: aliceDm,
      senderName: 'Alice',
      text: '/recall budget'
    },
    senderNumber: '15551110001',
    senderName: 'Alice',
    auth: { allowed: true, role: 'participant', isOwner: false },
    allowAcceptedInbound: true
  });
  assert.equal(aliceRun.ok, true);
  assert.ok(sentReplies[1]?.text.includes('alice.budget'));
  assert.ok(sentReplies[1]?.text.includes('Alice budget cap'));
  assert.ok(!sentReplies[1]?.text.includes('9999'));
  assert.ok(!sentReplies[1]?.text.includes('Bob classified'));

  // 3) Empty search gives helpful no-match message
  await qaEngine.run({
    message: {
      chatId: ownerDm,
      messageId: 'IN-OWNER-QA-2',
      senderJid: ownerDm,
      senderName: 'Fex',
      text: '/recall zzznomatch999'
    },
    senderNumber: '2347077276997',
    senderName: 'Fex',
    auth: { allowed: true, role: 'owner', isOwner: true },
    allowAcceptedInbound: true
  });
  assert.match(sentReplies[2]?.text || '', /No cross-chat matches found/i);

  // 4) Agent tool `quick_action` running `/recall keywords=antilink limit=5` works seamlessly
  const toolRes = await executeTool('quick_action', {
    action: 'run',
    command: '/recall keywords=antilink limit=5'
  }, {
    store,
    settings,
    workspace,
    home,
    actorId: ownerActor,
    actorRole: 'owner',
    conversationId: ownerDm,
    taskId: 'qa-tool-recall-1'
  });
  assert.equal(toolRes.ok, true);
  assert.equal(toolRes.slug, 'recall');
  assert.ok(toolRes.finalResult.memories.some(m => m.key === 'group.antilink'));
  assert.ok(toolRes.finalResult.messages.some(m => m.chatId === opsGroup));
});

