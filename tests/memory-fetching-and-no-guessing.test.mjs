import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { Store } from '../apps/server/lib/store.mjs';
import { AgentRuntime, promptForTask, runtimeSystemPrompt } from '../apps/agent/engine.mjs';
import { parseIntent, validateIntent } from '../apps/agent/intent-parser.mjs';
import { ChatSelector } from '../apps/agent/chat-selector.mjs';
import {
  structureMemories,
  formatStructuredMemoryPrompt,
  formatMemoriesForScreening,
  isMemoryVerified
} from '../apps/agent/memory-context.mjs';

async function setupStore(t) {
  const home = await mkdtemp(join(tmpdir(), 'emma-mem-test-'));
  t.after(async () => {
    await rm(home, { recursive: true, force: true });
  });
  const store = await new Store(join(home, 'emma.sqlite')).open();
  t.after(() => store.close());
  return { home, store };
}

test('structureMemories & formatStructuredMemoryPrompt organize scopes, trust, lessons, episodes, and never clip standing rules', () => {
  const memories = [
    { key: 'rule.confirm', content: 'Always confirm before modifying group admins', kind: 'rule', scope: 'global', pinned: true, importance: 5, trustLevel: 'trusted_config', memoryClass: 'authenticated_owner_decision', updatedAt: '2027-01-01T00:00:00.000Z' },
    { key: 'pref.concise', content: 'Keep status answers crisp', kind: 'preference', scope: 'actor', pinned: true, importance: 5, trustLevel: 'trusted_config', memoryClass: 'verified_user_preference', updatedAt: '2027-01-01T01:00:00.000Z' },
    { key: 'project.launch', content: 'Release target is Friday afternoon', kind: 'project', scope: 'chat', pinned: false, importance: 3, trustLevel: 'trusted_config', memoryClass: 'observed_fact', updatedAt: '2027-01-01T02:00:00.000Z' },
    { key: 'note.rumor', content: 'Someone suggested 5pm kickoff', kind: 'fact', scope: 'chat', pinned: false, importance: 1, source: 'screening_untrusted', trustLevel: 'external_content', memoryClass: 'unverified_claim', updatedAt: '2027-01-01T03:00:00.000Z' },
    ...Array.from({ length: 10 }, (_, idx) => ({
      key: `fact.extra_${idx}`,
      content: `Verified extra detail number ${idx}`,
      kind: 'fact',
      scope: 'actor',
      importance: 3,
      trustLevel: 'trusted_config',
      memoryClass: 'observed_fact',
      updatedAt: '2027-01-01T00:10:00.000Z'
    }))
  ];

  const structured = structureMemories(memories, {
    episodes: [
      { taskId: 'ep12345678', goal: 'Check release readiness', outcome: 'All checks passed', status: 'completed', completedAt: '2027-01-01T04:00:00.000Z', learning: { successfulTools: ['run_command'] } }
    ],
    adaptiveLessons: [
      { confidenceTier: 'proven', toolName: 'whatsapp_operation', lesson: 'Preserve raw LID when mapping missing', resolution: 'Keep originalJID alongside resolved' }
    ],
    linkedPeople: ['Alice']
  });

  assert.equal(structured.standingRulesAndPreferences.length, 2);
  assert.equal(structured.chatContextAndProjects.length, 2);
  assert.equal(structured.relevantFactsAndPeople.length, 10);
  assert.equal(structured.episodes.length, 1);
  assert.equal(structured.linkedPeople[0], 'Alice');
  assert.equal(isMemoryVerified(memories[3]), false);

  const rendered = formatStructuredMemoryPrompt(structured);
  assert.match(rendered, /\[Standing Rules & Preferences\]/);
  assert.match(rendered, /\[rule\|global\|PINNED\|imp=5\|2027-01-01\] rule\.confirm/);
  assert.match(rendered, /\[Current Chat Context & Projects\]/);
  assert.match(rendered, /\[fact\|chat\|imp=1\|unverified\|2027-01-01\] note\.rumor.*unverified note — confirm/);
  assert.match(rendered, /\[Relevant Facts & People\]/);
  assert.match(rendered, /\[Learned Lessons\]/);
  assert.match(rendered, /\[Relevant Past Episodes\]/);
  assert.match(rendered, /\[Linked People in This Chat\]/);
  assert.match(rendered, /Alice/);

  const screeningCompact = formatMemoriesForScreening(structured);
  assert.ok(screeningCompact?.standing?.length === 2);
  assert.ok(screeningCompact?.chat?.length === 2);
  assert.equal(screeningCompact.chat.find(item => item.key === 'note.rumor')?.verified, false);
  assert.equal(screeningCompact?.episodes?.length, 1);
  assert.deepEqual(screeningCompact?.linkedPeople, ['Alice']);
  assert.equal(formatMemoriesForScreening(structureMemories([])), null);
});

test('Store structuredMemoryContext & searchMemory rank accurately, isolate actors/links, and fall back to recent actor episodes', async t => {
  const { store } = await setupStore(t);
  const owner = 'whatsapp:15559999999';
  const alice = 'whatsapp:15551111111';
  const bob = 'whatsapp:15552222222';
  const group = '120363025246125486@g.us';

  store.saveMemory(owner, 'global.no_guess', 'Always verify outputs before replying', { kind: 'rule', scope: 'global', pinned: true, importance: 5 });
  store.saveMemory(owner, 'chat.deploy_day', 'Deployments happen on Fridays', { kind: 'project', scope: 'chat', conversationId: group, importance: 4 });
  store.saveMemory(owner, 'deploy_day', 'Verified Friday 14:00 UTC deployment window', { kind: 'fact', scope: 'actor', importance: 4, source: 'agent' });
  store.saveMemory(owner, 'rumor.deploy', 'Maybe deployment moved to Tuesday', { kind: 'fact', scope: 'actor', importance: 2, source: 'screening_untrusted' });
  store.saveMemory(alice, 'alice.secret', 'Alice private coffee order', { kind: 'preference', scope: 'actor', pinned: true });
  store.linkMemoryPerson(owner, alice, 'Alice', group);

  const taskRec = store.createTask({ actorId: owner, actorRole: 'owner', conversationId: group, goal: 'Audit production logs' });
  store.recordEpisode({ actorId: owner, taskId: taskRec.id, conversationId: group, goal: 'Audit production logs', outcome: 'Found zero critical errors' });

  // Keyword relevance & trust ordering: multi-term verified exact match wins; unverified claim ranks below verified items
  const deployHits = store.searchMemory(owner, 'deployment window', { conversationId: group });
  assert.equal(deployHits[0]?.key, 'deploy_day');
  const rumorIndex = deployHits.findIndex(m => m.key === 'rumor.deploy');
  const chatIndex = deployHits.findIndex(m => m.key === 'chat.deploy_day');
  assert.equal(rumorIndex > chatIndex && chatIndex >= 0, true, 'verified memory outranks unverified screening note');
  assert.equal(store.listMemory(owner, { conversationId: group }).length >= 3, true);

  // Structured context includes standing rules, chat context, linkedPeople label ONLY (never Alice's actual memory!), and fallback recent episodes
  const structured = store.structuredMemoryContext({
    actorId: owner,
    conversationId: group,
    goal: 'completely unrelated greeting'
  });
  assert.equal(structured.standingRulesAndPreferences.some(m => m.key === 'global.no_guess'), true);
  assert.equal(structured.memories.some(m => m.key === 'alice.secret'), false, 'linked person memory must NOT be preloaded');
  assert.deepEqual(structured.linkedPeople, ['Alice']);
  assert.equal(structured.episodes.length, 1, 'recent actor episode fallback keeps continuity');
  assert.equal(structured.episodes[0].outcome, 'Found zero critical errors');

  // Bob in the same group never sees owner's personal memories or episodes
  const bobStructured = store.structuredMemoryContext({ actorId: bob, conversationId: group, goal: 'Audit production logs' });
  assert.equal(bobStructured.standingRulesAndPreferences.some(m => m.key === 'global.no_guess'), true);
  assert.equal(bobStructured.memories.some(m => m.key === 'deploy_day'), false);
  assert.equal(bobStructured.episodes.length, 0);
});

test('V2 intent parser and AgentRuntime support native memory search/save/episodes/delete with live prompt refresh', async t => {
  const { home, store } = await setupStore(t);

  const searchIntent = parseIntent('{"intent":"memory","action":"search","query":"friday deploy","scope":"all","keywords":["release"]}');
  assert.equal(searchIntent.type, 'execution');
  assert.equal(searchIntent.intent.tool, 'search_memory');
  assert.equal(searchIntent.intent.cleanArgs.scope, 'all');

  const saveIntent = parseIntent('{"intent":"memory","action":"save","key":"pref.voice","content":"Use concise replies","kind":"preference","scope":"global","pinned":true,"importance":5}');
  assert.equal(saveIntent.type, 'execution');
  assert.equal(saveIntent.intent.tool, 'save_memory');

  // Security fail-closed check: non-owner cannot save global memory
  const nonOwnerCheck = await validateIntent(saveIntent.intent, {
    store,
    actorId: 'whatsapp:15551111111',
    actorRole: 'participant',
    conversationId: '15551111111@s.whatsapp.net'
  });
  assert.equal(nonOwnerCheck.allowed, false);
  assert.equal(nonOwnerCheck.code, 'ACCESS_DENIED');

  // End-to-end V2 task loop: save memory -> immediately refreshed in step 2 -> search + episodes -> delete -> refreshed again
  const seenPrompts = [];
  let stepCount = 0;
  const prior = store.createTask({ actorId: 'local-owner', actorRole: 'owner', conversationId: '15559999999@s.whatsapp.net', goal: 'Audit port 3000 binding' });
  store.recordEpisode({ actorId: 'local-owner', taskId: prior.id, conversationId: '15559999999@s.whatsapp.net', goal: 'Audit port 3000 binding', outcome: 'Confirmed port 3000 healthy' });

  const agent = new AgentRuntime({
    store,
    settings: { provider: 'openai', model: 'test-model' },
    workspace: home,
    provider: {
      async complete(messages) {
        stepCount += 1;
        seenPrompts.push(messages[1].content);
        if (stepCount === 1) {
          return JSON.stringify({
            intent: 'memory',
            action: 'save',
            key: 'project.api_port',
            content: 'API runs on port 3000',
            kind: 'project',
            scope: 'chat',
            pinned: true,
            importance: 4
          });
        }
        if (stepCount === 2) {
          return JSON.stringify({
            intent: 'memory',
            action: 'episodes',
            query: 'port 3000'
          });
        }
        if (stepCount === 3) {
          return JSON.stringify({
            intent: 'memory',
            action: 'delete',
            key: 'project.api_port',
            scope: 'chat'
          });
        }
        return JSON.stringify({ type: 'final', text: 'Verified episode and tested save/delete refresh.', emotion: 'calm' });
      }
    }
  });

  const task = await agent.createTask({
    actorId: 'local-owner',
    actorRole: 'owner',
    conversationId: '15559999999@s.whatsapp.net',
    goal: 'Remember the API port is 3000 and verify it'
  });
  const result = await agent.running.get(task.id);
  assert.equal(result.status, 'completed');
  assert.match(seenPrompts[1], /MEMORY CONTEXT/);
  assert.match(seenPrompts[1], /project\.api_port: API runs on port 3000/);
  assert.doesNotMatch(seenPrompts[3], /project\.api_port: API runs on port 3000/);
});

test('ChatSelector & screenInboundMessage supply structured memoryContext and episodes to screening prompt', async t => {
  const { home, store } = await setupStore(t);
  const ownerNum = '15559999999';
  const ownerActor = `whatsapp:${ownerNum}`;
  const chatId = `${ownerNum}@s.whatsapp.net`;

  store.saveMemory(ownerActor, 'pref.language', 'Always answer technical updates clearly', { kind: 'preference', pinned: true, importance: 5 });
  const priorTask = store.createTask({ actorId: ownerActor, actorRole: 'owner', conversationId: chatId, goal: 'Check server port' });
  store.recordEpisode({ actorId: ownerActor, taskId: priorTask.id, conversationId: chatId, goal: 'Check server port', outcome: 'Server listening on port 3000' });

  let capturedSystem = '';
  let capturedUserPayload = null;
  const agent = new AgentRuntime({
    store,
    settings: { provider: 'openai', model: 'test-model' },
    workspace: home,
    provider: {
      async screenInbound(messages) {
        capturedSystem = messages[0].content;
        capturedUserPayload = JSON.parse(messages[1].content);
        return JSON.stringify({
          thought: 'I checked my memory for the server port and standing preference.',
          shouldReply: true,
          decision: 'reply',
          isTask: false,
          needsAction: false,
          quietAction: false,
          reply: 'Port 3000, verified from our last check!',
          ack: '',
          delivery: 'text',
          speechText: '',
          emotion: 'warm',
          reactionEmoji: null,
          memoryNote: null,
          reason: 'answered_from_verified_memory'
        });
      }
    }
  });

  const selector = new ChatSelector({ store });
  const selected = await selector.select({
    message: {
      chatId,
      senderJid: chatId,
      messageId: 'm-screen-1',
      text: 'Which port did we confirm earlier?'
    },
    senderNumber: ownerNum,
    senderName: 'Owner',
    ownerNumbers: [ownerNum],
    policy: { dmPolicy: 'owners_only', groupPolicy: 'disabled' },
    transcript: [],
    agent,
    store,
    hasModel: true
  });

  assert.equal(selected.engage, true);
  assert.ok(capturedUserPayload?.memoryContext, 'screening payload includes memoryContext');
  assert.equal(capturedUserPayload.memoryContext.standing.some(m => m.key === 'pref.language'), true);
  assert.equal(capturedUserPayload.memoryContext.episodes.some(e => e.outcome.includes('port 3000')), true);
  assert.match(capturedSystem, /Guessing is explicitly NOT allowed/i);
  assert.match(capturedSystem, /confirm whatever you think or plan/i);
  assert.match(capturedSystem, /refer to `memoryContext`/i);
});

test('system, runtime, and task prompts explicitly forbid guessing, require confirmation, and enforce memory referral in first person', () => {
  const md = readFileSync(resolve(process.cwd(), 'config', 'emma-system-prompt.md'), 'utf8');
  const protocolMd = readFileSync(resolve(process.cwd(), 'skills', 'memory-protocol.md'), 'utf8');
  const sysPrompt = runtimeSystemPrompt(process.cwd(), [], null, null, null, process.cwd());
  const taskPrompt = promptForTask(
    { goal: 'Check status', actorRole: 'owner', conversationId: '15559999999@s.whatsapp.net' },
    { memories: [{ key: 'pref.verify', content: 'Always verify edits', kind: 'preference', scope: 'global', pinned: true, importance: 5 }] },
    [],
    process.cwd()
  );

  for (const [label, text] of [
    ['config/emma-system-prompt.md', md],
    ['runtimeSystemPrompt', sysPrompt]
  ]) {
    assert.match(text, /Guessing is explicitly NOT allowed/i, `${label} must forbid guessing explicitly`);
    assert.match(text, /Confirm whatever I think/i, `${label} must require confirming thoughts/assumptions`);
    assert.match(text, /Confirm whatever I do/i, `${label} must require confirming actions`);
    assert.match(text, /Refer to memory when needed/i, `${label} must require referring to memory`);
    assert.match(text, /"intent":"memory"/, `${label} must document V2 memory intent`);
  }

  assert.match(protocolMd, /Never save guesses/i);
  assert.match(protocolMd, /Refer to memory whenever needed/i);
  assert.match(taskPrompt, /MEMORY CONTEXT/);
  assert.match(taskPrompt, /Guessing is NOT allowed/i);
  assert.match(taskPrompt, /confirm whatever you think or do/i);
  assert.match(taskPrompt, /refer to MEMORY CONTEXT when needed/i);
});
