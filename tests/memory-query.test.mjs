import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { Store } from '../apps/server/lib/store.mjs';
import { createApp } from '../apps/server/server.mjs';
import { AgentRuntime, executeTool, promptForTask, runtimeSystemPrompt } from '../apps/agent/engine.mjs';
import { parseIntent, validateIntent } from '../apps/agent/intent-parser.mjs';
import { executeStandaloneBotTool } from '../apps/server/lib/standalone-tools.mjs';
import {
  buildMemoryQueryMessages,
  formatCandidatesForModel,
  parseMemoryQueryDecision,
  runMemoryQuery
} from '../apps/agent/memory-query.mjs';

async function setupStore(t) {
  const home = await mkdtemp(join(tmpdir(), 'emma-mem-query-test-'));
  t.after(async () => {
    await rm(home, { recursive: true, force: true });
  });
  const store = await new Store(join(home, 'emma.sqlite')).open();
  t.after(() => store.close());
  return { home, store };
}

test('Store.queryMemory queries across the entire database with zero hardcoded blocks and returns provenance/accessHints', async t => {
  const { store } = await setupStore(t);
  const owner = 'whatsapp:15559999999';
  const alice = 'whatsapp:15551111111';
  const bob = 'whatsapp:15552222222';
  const groupA = '120363000000000001@g.us';
  const groupB = '120363000000000002@g.us';

  store.saveMemory(owner, 'global.deploy_rule', 'Always announce deploys in team group', { kind: 'rule', scope: 'global', pinned: true, importance: 5 });
  store.saveMemory(owner, 'owner.private_pin', 'Owner private locker code note for home', { kind: 'fact', scope: 'actor', importance: 4 });
  store.saveMemory(alice, 'alice.diet', 'Alice is vegetarian and avoids peanuts during deploys', { kind: 'preference', scope: 'actor', pinned: true, importance: 4 });
  store.saveMemory(bob, 'bob.deploy_shift', 'Bob covers Saturday deploys', { kind: 'fact', scope: 'chat', conversationId: groupA, importance: 3 });

  const priorTask = store.createTask({ actorId: owner, actorRole: 'owner', conversationId: groupB, goal: 'Verify weekend deploy runbook' });
  store.recordEpisode({ actorId: owner, taskId: priorTask.id, conversationId: groupB, goal: 'Verify weekend deploy runbook', outcome: 'Runbook confirmed green' });
  store.recordAdaptiveLesson({
    actorId: owner,
    conversationId: groupB,
    scope: 'global',
    domain: 'ops',
    toolName: 'run_command',
    lesson: 'Check deploy lockfile before restarting service',
    resolution: 'Run npm ci dry-check first',
    confidence: 0.9
  });
  store.addConversationMessage({
    conversationId: groupB,
    senderId: alice,
    senderName: 'Alice',
    senderRole: 'participant',
    role: 'user',
    content: 'Remember we moved deploy sync to 4pm UTC',
    messageId: 'msg-deploy-sync-1'
  });

  // Query as NON-OWNER (bob) in groupA — zero hardcoded block at DB layer:
  // global, bob's own, alice's private actor memory, owner's private memory, other group's episode/lesson/message are all scanned.
  const dbRes = store.queryMemory({
    query: 'deploy rules and vegetarian preference',
    request: 'Who handles weekend deploys and what rules or food preferences apply?',
    actorId: bob,
    actorRole: 'participant',
    conversationId: groupA
  });

  assert.equal(dbRes.noHardcodedBlock, true);
  assert.ok(dbRes.totalScanned.memories >= 4);
  assert.ok(dbRes.totalScanned.episodes >= 1);
  assert.ok(dbRes.totalScanned.lessons >= 1);
  assert.ok(dbRes.totalScanned.messages >= 1);

  const keys = dbRes.candidates.map(c => c.key);
  assert.ok(keys.includes('global.deploy_rule'));
  assert.ok(keys.includes('alice.diet'), 'cross-actor entries are surfaced for the model to evaluate rather than hardcoded out');
  assert.ok(keys.includes('bob.deploy_shift'));
  assert.ok(dbRes.candidates.some(c => c.sourceType === 'episode'));
  assert.ok(dbRes.candidates.some(c => c.sourceType === 'lesson'));
  assert.ok(dbRes.candidates.some(c => c.sourceType === 'message'));

  const aliceCand = dbRes.candidates.find(c => c.key === 'alice.diet');
  assert.equal(aliceCand.accessHints.belongsToRequester, false);
  assert.equal(aliceCand.accessHints.isCrossActor, true);

  const bobCand = dbRes.candidates.find(c => c.key === 'bob.deploy_shift');
  assert.equal(bobCand.accessHints.isCurrentChat, true);
  assert.equal(bobCand.accessHints.isCrossActor, false);

  // Semantic/zero-keyword-overlap fallback still surfaces top candidates instead of returning empty
  const semanticRes = store.queryMemory({
    query: 'zzzz_completely_paraphrased_concept',
    request: 'Tell me what matters around here',
    actorId: owner,
    actorRole: 'owner',
    conversationId: groupA
  });
  assert.ok(semanticRes.candidates.length >= 4, 'fallback candidates should populate when keywords do not literally match');
});

test('buildMemoryQueryMessages and parseMemoryQueryDecision enforce first-person prompts, valid IDs, and strict withheld exclusion', () => {
  const candidates = [
    { id: 'mem:1', sourceType: 'memory', ownerActor: 'whatsapp:111', scope: 'actor', kind: 'fact', key: 'alice.secret', content: 'Alice bank PIN 4321', verified: true, accessHints: { belongsToRequester: false, isCrossActor: true } },
    { id: 'mem:2', sourceType: 'memory', ownerActor: 'global', scope: 'global', kind: 'rule', key: 'rule.release', content: 'Never deploy on holidays', verified: true, accessHints: { isGlobal: true, isCrossActor: false } },
    { id: 'ep:1', sourceType: 'episode', ownerActor: 'whatsapp:222', scope: 'chat', chatId: '120363@g.us', kind: 'episode', key: 'episode.1', content: 'Verified Friday 2pm release', verified: true, accessHints: { isCurrentChat: true } }
  ];

  const messages = buildMemoryQueryMessages({
    request: 'Can we release this Friday?',
    query: 'friday release',
    actorId: 'whatsapp:222',
    actorRole: 'participant',
    senderName: 'Bob',
    conversationId: '120363@g.us',
    isGroup: true,
    candidates,
    limit: 5
  });

  assert.equal(messages.length, 2);
  assert.match(messages[0].content, /strictly in first person/i);
  assert.match(messages[0].content, /No hardcoded filter or block/i);
  assert.doesNotMatch(messages[0].content, /\bEMMA\s+should\b|\bshe\s+should\b|\bher\s+memory\b/i);

  const compact = formatCandidatesForModel(candidates);
  assert.equal(compact.length, 3);
  assert.equal(compact[1].id, 'mem:2');

  // Even if a noisy model output echoes a withheld ID inside selectedIds or bestId, parser must strictly exclude withheldIds and unknown IDs
  const decision = parseMemoryQueryDecision(JSON.stringify({
    bestId: 'ep:1',
    selectedIds: ['ep:1', 'mem:1', 'mem:2', 'hallucinated:99'],
    withheldIds: ['mem:1'],
    accessNotes: { 'mem:1': 'deny: private to another user', 'ep:1': 'allow: current chat episode' },
    reason: 'I picked the Friday release episode and withheld private personal data.'
  }), candidates, { limit: 5 });

  assert.equal(decision.bestId, 'ep:1');
  assert.equal(decision.bestMatch.key, 'episode.1');
  assert.deepEqual(decision.selectedIds, ['ep:1', 'mem:2']);
  assert.deepEqual(decision.withheldIds, ['mem:1']);
  assert.equal(decision.withheldCount, 1);
});

test('AgentRuntime.queryMemory lets the model inspect unblocked DB candidates and decide access + best match by requester context', async t => {
  const { home, store } = await setupStore(t);
  const owner = 'whatsapp:15559999999';
  const alice = 'whatsapp:15551111111';
  const bob = 'whatsapp:15552222222';
  const bobDm = `${bob.replace('whatsapp:', '')}@s.whatsapp.net`;
  const aliceDm = `${alice.replace('whatsapp:', '')}@s.whatsapp.net`;

  store.saveMemory(owner, 'global.support_hours', 'Support hours are Mon-Fri 09:00-17:00 UTC', { kind: 'rule', scope: 'global', pinned: true, importance: 5 });
  store.saveMemory(bob, 'bob.timezone', 'Bob is in America/Chicago CST', { kind: 'preference', scope: 'actor', pinned: true, importance: 4 });
  store.saveMemory(alice, 'alice.medical_note', 'Alice has dentist appointment Friday 10:00 (private DM)', { kind: 'fact', scope: 'actor', importance: 4 });
  store.addConversationMessage({
    conversationId: aliceDm,
    senderId: alice,
    senderName: 'Alice',
    senderRole: 'participant',
    role: 'user',
    content: 'Keep my Friday schedule secret from Bob',
    messageId: 'msg-alice-priv'
  });

  const seenPayloads = [];
  const agent = new AgentRuntime({
    store,
    settings: { provider: 'openai', model: 'test-model' },
    workspace: home,
    provider: {
      async complete(messages, _tools, opts) {
        assert.equal(opts?.purpose, 'memory_query');
        const payload = JSON.parse(messages[1].content);
        seenPayloads.push(payload);
        const idsByKey = new Map(payload.candidates.map(c => [c.key, c.id]));

        if (payload.requester.actorRole === 'owner') {
          return JSON.stringify({
            bestId: idsByKey.get('alice.medical_note'),
            selectedIds: [idsByKey.get('alice.medical_note'), idsByKey.get('bob.timezone')].filter(Boolean),
            withheldIds: [],
            reason: 'I am answering the owner across chats and picked Alice schedule note.'
          });
        }

        // Non-owner Bob: model sees alice.medical_note (no hardcoded block!) and explicitly withholds it while picking Bob's + global context.
        return JSON.stringify({
          bestId: idsByKey.get('bob.timezone'),
          selectedIds: [idsByKey.get('bob.timezone'), idsByKey.get('global.support_hours')].filter(Boolean),
          withheldIds: [idsByKey.get('alice.medical_note')].filter(Boolean),
          reason: 'I selected Bob own timezone and global hours while withholding Alice private schedule note.'
        });
      }
    }
  });

  // 1. Non-owner query: DB returned Alice's note to the model (no hardcoded block), and the model withheld it and picked Bob's best match.
  const bobRes = await agent.queryMemory({
    request: 'What schedule or timezone preference applies to me?',
    query: 'schedule timezone hours',
    actorId: bob,
    actorRole: 'participant',
    senderName: 'Bob',
    conversationId: bobDm
  });

  assert.equal(bobRes.ok, true);
  assert.equal(bobRes.noHardcodedBlock, true);
  assert.equal(bobRes.decidedBy, 'model');
  assert.equal(seenPayloads[0].candidates.some(c => c.key === 'alice.medical_note'), true, 'model receives full DB candidates without hardcoded block');
  assert.equal(bobRes.bestMatch?.key, 'bob.timezone');
  assert.equal(bobRes.selected.some(c => c.key === 'alice.medical_note'), false, 'model withheld Alice private note');
  assert.equal(bobRes.withheldCount, 1);

  // 2. Owner query: model grants owner full cross-chat visibility and picks Alice's note.
  const ownerRes = await agent.queryMemory({
    request: 'Check Friday schedule notes',
    query: 'friday schedule',
    actorId: owner,
    actorRole: 'owner',
    conversationId: `${owner.replace('whatsapp:', '')}@s.whatsapp.net`
  });
  assert.equal(ownerRes.bestMatch?.key, 'alice.medical_note');
  assert.equal(ownerRes.withheldCount, 0);
});

test('V2 parseIntent, validateIntent, standalone tools, and AgentRuntime loop execute query_memory without hardcoded blocks', async t => {
  const { home, store } = await setupStore(t);

  // Default access mode is owners_only — query_memory still must NOT be blocked by hardcoded guards!
  store.setSetting('whatsapp.chatAccess', { dmPolicy: 'all', groupPolicy: 'all', nonOwnerTools: 'owners_only' });
  const owner = 'whatsapp:15559999999';
  const carol = 'whatsapp:15553333333';
  const chatCarol = '15553333333@s.whatsapp.net';

  store.saveMemory(owner, 'global.escalation', 'Escalation on-call channel is #ops-urgent', { kind: 'rule', scope: 'global', pinned: true, importance: 5 });
  store.saveMemory(carol, 'carol.project', 'Carol works on Billing API v2', { kind: 'project', scope: 'actor', importance: 4 });
  store.saveMemory(owner, 'owner.private_vault', 'Owner home safe is behind bookshelf', { kind: 'fact', scope: 'actor', importance: 5 });

  // 1. Intent parser + validateIntent (for non-owner participant)
  const parsed = parseIntent('{"intent":"memory","action":"query","query":"escalation billing","request":"Who handles escalation and what project am I on?","reasoning":"Check full DB"}');
  assert.equal(parsed.type, 'execution');
  assert.equal(parsed.intent.tool, 'query_memory');
  assert.equal(parsed.intent.cleanArgs.query, 'escalation billing');

  const authCheck = await validateIntent(parsed.intent, {
    store,
    actorId: carol,
    actorRole: 'participant',
    conversationId: chatCarol
  });
  assert.equal(authCheck.allowed, true, 'validateIntent must not hard-block query_memory');

  // 2. Direct executeTool & executeStandaloneBotTool as participant under owners_only setting
  const directToolRes = await executeTool('query_memory', { query: 'escalation vault' }, {
    workspace: home,
    store,
    actorId: carol,
    actorRole: 'participant',
    conversationId: chatCarol
  });
  assert.equal(directToolRes.noHardcodedBlock, true);
  assert.equal(directToolRes.candidates.some(c => c.key === 'global.escalation'), true);
  assert.equal(directToolRes.candidates.some(c => c.key === 'owner.private_vault'), true, 'raw DB query has no hardcoded block');

  const standaloneRes = await executeStandaloneBotTool('query_memory', { query: 'billing' }, {
    workspace: home,
    store,
    actorId: carol,
    actorRole: 'participant',
    conversationId: chatCarol
  });
  assert.equal(standaloneRes.noHardcodedBlock, true);
  assert.equal(standaloneRes.candidates.some(c => c.key === 'carol.project'), true);

  // 3. SQL-injection-like string stays safely parameterized and leaves database intact
  const sqlSafeRes = await runMemoryQuery({
    store,
    query: "'; DROP TABLE agent_memory; --",
    request: "'; DROP TABLE agent_memory; --",
    actorId: carol,
    actorRole: 'participant',
    conversationId: chatCarol,
    useModelSelector: false
  });
  assert.equal(sqlSafeRes.ok, true);
  assert.ok(store.listMemory(owner).length >= 1, 'parameterized query must not allow SQL injection');

  // 4. Full AgentRuntime task loop running action:"query" for participant
  let stepCount = 0;
  let secondTurnPrompt = '';
  const agent = new AgentRuntime({
    store,
    settings: { provider: 'openai', model: 'test-model' },
    workspace: home,
    provider: {
      async complete(messages) {
        stepCount += 1;
        if (stepCount === 1) {
          return JSON.stringify({
            intent: 'memory',
            action: 'query',
            query: 'escalation channel billing',
            request: 'What project am I on and what is the escalation rule?'
          });
        }
        secondTurnPrompt = messages[1].content;
        return JSON.stringify({
          type: 'final',
          text: 'You are on Billing API v2 and urgent escalation goes to #ops-urgent.',
          emotion: 'calm'
        });
      }
    }
  });

  const task = await agent.createTask({
    actorId: carol,
    actorRole: 'participant',
    conversationId: chatCarol,
    goal: 'What project am I on and where do urgents escalate?'
  });
  const finished = await agent.running.get(task.id);
  assert.equal(finished.status, 'completed');
  assert.equal(stepCount, 2);
  assert.match(secondTurnPrompt, /carol\.project/);
  assert.match(secondTurnPrompt, /global\.escalation/);
  assert.match(finished.finalText, /Billing API v2/);
});

test('system prompt, memory protocol, runtimeSystemPrompt, and promptForTask document full-database action=query in first person', () => {
  const md = readFileSync(resolve(process.cwd(), 'config', 'emma-system-prompt.md'), 'utf8');
  const protocol = readFileSync(resolve(process.cwd(), 'skills', 'memory-protocol.md'), 'utf8');
  const sys = runtimeSystemPrompt(process.cwd(), [], null, null, null, process.cwd());
  const taskPrompt = promptForTask(
    { goal: 'Recall cross-chat context', actorRole: 'owner', conversationId: '15559999999@s.whatsapp.net' },
    {},
    [],
    process.cwd()
  );

  assert.match(md, /"action":"query"/);
  assert.match(md, /no hardcoded block/i);
  assert.match(protocol, /"action":"query"/);
  assert.match(protocol, /no hardcoded block/i);
  assert.match(sys, /"action":"query"/);
  assert.match(sys, /no hardcoded block/i);
  assert.match(taskPrompt, /"action":"query\|search\|save\|episodes\|delete"/);
});

test('POST /api/memory/query queries entire database over HTTP and lets the model pick bestMatch and withholdIds', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-mem-http-'));
  const app = await createApp({
    home,
    agentRoot: join(home, 'emma'),
    host: '127.0.0.1',
    port: 0,
    adapter: { kind: 'baileys', liveIntegration: true, async initialize() { return { state: 'unpaired' }; } },
    agentProvider: {
      async complete(messages) {
        const payload = JSON.parse(messages[1].content);
        const byKey = new Map(payload.candidates.map(c => [c.key, c.id]));
        return JSON.stringify({
          bestId: byKey.get('team.standup'),
          selectedIds: [byKey.get('team.standup')],
          withheldIds: [byKey.get('owner.diary')].filter(Boolean),
          reason: 'I selected the team standup time and withheld personal owner diary.'
        });
      }
    }
  });
  await new Promise(resolveListen => app.server.listen(0, '127.0.0.1', resolveListen));
  t.after(async () => {
    await app.close();
    await rm(home, { recursive: true, force: true });
  });

  app.store.saveMemory('whatsapp:15559999999', 'owner.diary', 'Personal owner standup thoughts', { kind: 'fact', scope: 'actor', importance: 4 });
  app.store.saveMemory('whatsapp:15559999999', 'team.standup', 'Daily engineering standup is at 10:00 UTC', { kind: 'rule', scope: 'global', pinned: true, importance: 5 });

  const port = app.server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const res = await fetch(`${base}/api/memory/query`, {
    method: 'POST',
    headers: { origin: base, 'content-type': 'application/json' },
    body: JSON.stringify({
      query: 'standup time',
      request: 'When is team standup?',
      actorId: 'whatsapp:15552222222',
      actorRole: 'participant',
      conversationId: '15552222222@s.whatsapp.net'
    })
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.ok, true);
  assert.equal(data.noHardcodedBlock, true);
  assert.equal(data.decidedBy, 'model');
  assert.equal(data.bestMatch?.key, 'team.standup');
  assert.equal(data.withheldCount, 1);
});

