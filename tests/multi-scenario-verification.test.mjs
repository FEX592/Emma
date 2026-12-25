import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../apps/server/lib/store.mjs';
import { AgentRuntime } from '../apps/agent/engine.mjs';
import { BaileysAdapter } from '../apps/gateway/baileys.mjs';

async function makeWorkspaceStore(t, prefix = 'emma-multi-scen-') {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  const store = await new Store(join(dir, 'emma.sqlite')).open();
  t.after(async () => {
    try { store.close(); } catch {}
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, store };
}

const silentLogger = {
  route() {},
  task() {},
  warn() {},
  error() {},
  info() {},
  model() {},
  tool() {},
  memory() {},
  waIn() {},
  waOut() {},
  gateway() {},
  provider() {},
  system() {},
  security() {}
};

test('Scenario 1: Complex multi-step adaptive workflow (plan_review + parallel batch + plan revision + todo_update + file verification) completes inside tight TODO leash', async t => {
  const { dir, store } = await makeWorkspaceStore(t);
  await mkdir(join(dir, 'src'), { recursive: true });
  await writeFile(join(dir, 'src', 'config.json'), JSON.stringify({ port: 3000, mode: 'dev' }, null, 2));
  await writeFile(join(dir, 'src', 'notes.txt'), 'target_mode=prod\n');

  let turn = 0;
  const seenPrompts = [];
  const runtime = new AgentRuntime({
    store,
    settings: { provider: 'openai', model: 'gpt-4o-mini' },
    workspace: dir,
    reviewResponses: false,
    rethinkActions: false,
    logger: silentLogger,
    provider: {
      async complete(messages) {
        const userPrompt = String(messages?.[1]?.content || '');
        seenPrompts.push(userPrompt);
        turn += 1;
        if (turn === 1) {
          return {
            type: 'plan_review',
            intent: 'Plan inspection, config update, optional lint check, and verification',
            steps: [
              { id: 's1', title: 'Inspect workspace files', status: 'in_progress' },
              { id: 's2', title: 'Update config mode to prod', status: 'pending' },
              { id: 's3', title: 'Optional legacy backup check', status: 'pending' },
              { id: 's4', title: 'Verify updated config.json', status: 'pending' }
            ]
          };
        }
        if (turn === 2) {
          // Parallel tool batch to read both files concurrently
          return {
            type: 'tool_calls',
            calls: [
              { tool: 'read_file', arguments: { path: 'src/config.json' } },
              { tool: 'read_file', arguments: { path: 'src/notes.txt' } }
            ]
          };
        }
        if (turn === 3) {
          return {
            type: 'tool_call',
            tool: 'manage_tasks',
            arguments: { action: 'todo_update', todoId: 's1', status: 'completed', evidence: 'Read config.json (dev) and notes.txt (target_mode=prod)' }
          };
        }
        if (turn === 4) {
          // Plan revision adds an extra step while preserving completed s1
          return {
            type: 'plan_review',
            intent: 'Revise plan to add summary note file before verification',
            steps: [
              { id: 's1', title: 'Inspect workspace files', status: 'pending' },
              { id: 's2', title: 'Update config mode to prod', status: 'in_progress' },
              { id: 's3', title: 'Optional legacy backup check', status: 'pending' },
              { id: 's4', title: 'Verify updated config.json', status: 'pending' }
            ]
          };
        }
        if (turn === 5) {
          return {
            type: 'tool_call',
            tool: 'write_file',
            arguments: { path: 'src/config.json', content: JSON.stringify({ port: 3000, mode: 'prod' }, null, 2) + '\n' }
          };
        }
        if (turn === 6) {
          return {
            type: 'tool_calls',
            calls: [
              { tool: 'read_file', arguments: { path: 'src/config.json' } },
              { tool: 'manage_tasks', arguments: { action: 'todo_update', todoId: 's2', status: 'completed', evidence: 'Updated src/config.json mode to prod' } }
            ]
          };
        }
        if (turn === 7) {
          return {
            type: 'tool_calls',
            calls: [
              { tool: 'manage_tasks', arguments: { action: 'todo_update', todoId: 's3', status: 'skipped', reason: 'No legacy backup directory exists in this repo' } },
              { tool: 'manage_tasks', arguments: { action: 'todo_update', todoId: 's4', status: 'completed', evidence: 'Verified mode=prod via read_file(src/config.json)' } }
            ]
          };
        }
        return { type: 'final', text: 'Updated src/config.json to prod and verified all required steps.' };
      }
    }
  });

  const task = await runtime.createTask({
    goal: 'Inspect src/notes.txt, update src/config.json accordingly, and verify it.',
    actorId: 'local-owner',
    actorRole: 'owner',
    conversationId: 'local-dashboard'
  });
  const finished = await runtime.running.get(task.id);
  assert.equal(finished.status, 'completed');
  assert.equal(finished.todoSummary.total, 4);
  assert.equal(finished.todoSummary.completed, 3);
  assert.equal(finished.todoSummary.skipped, 1);
  assert.equal(finished.todoSummary.open, 0);
  assert.equal(finished.todoList.find(i => i.id === 's1')?.status, 'completed', 'plan revision must preserve already completed s1');
  const savedCfg = JSON.parse(await readFile(join(dir, 'src', 'config.json'), 'utf8'));
  assert.equal(savedCfg.mode, 'prod');
  assert.ok(seenPrompts.some(p => p.includes('ACTIVE TODO LEASH')), 'open TODO leash should steer execution');
});

test('Scenario 2: Cooperative pause preserves TODOs and checkpoint, resume preserves completed work across todo_set(replaceCompleted=false) and allows explicit replaceCompleted=true', async t => {
  const { dir, store } = await makeWorkspaceStore(t);
  await writeFile(join(dir, 'step1.txt'), 'ok-1');
  await writeFile(join(dir, 'step2.txt'), 'ok-2');

  let phase = 'before_pause';
  let sawResumeCheckpoint = false;
  const runtime = new AgentRuntime({
    store,
    settings: { provider: 'openai', model: 'gpt-4o-mini' },
    workspace: dir,
    reviewResponses: false,
    rethinkActions: false,
    logger: silentLogger,
    provider: {
      async complete(messages) {
        const prompt = String(messages?.[1]?.content || '');
        if (prompt.includes('Task resumed from persisted checkpoint')) {
          sawResumeCheckpoint = true;
        }
        if (phase === 'before_pause') {
          if (!prompt.includes('step1.txt')) {
            return {
              type: 'tool_call',
              tool: 'manage_tasks',
              arguments: {
                action: 'todo_set',
                items: [
                  { id: 't1', title: 'Read step1.txt', status: 'in_progress' },
                  { id: 't2', title: 'Read step2.txt', status: 'pending' }
                ]
              }
            };
          }
          if (!prompt.includes('ok-1')) {
            return { type: 'tool_call', tool: 'read_file', arguments: { path: 'step1.txt' } };
          }
          if (!prompt.includes('Read step1.txt -> ok-1')) {
            return {
              type: 'tool_call',
              tool: 'manage_tasks',
              arguments: { action: 'todo_update', todoId: 't1', status: 'completed', evidence: 'Read step1.txt -> ok-1' }
            };
          }
          // Request cooperative pause now that t1 is completed in SQLite; after_model pauses cleanly before running step2
          store.controlTask(taskId, { action: 'pause', actorId: 'local-owner', isOwner: true, note: 'Paused mid-run by user' });
          return { type: 'tool_call', tool: 'read_file', arguments: { path: 'step2.txt' } };
        }

        if (phase === 'resumed_preserve') {
          // Attempt todo_set without replaceCompleted; completed t1 must survive
          phase = 'resumed_step2';
          return {
            type: 'tool_call',
            tool: 'manage_tasks',
            arguments: {
              action: 'todo_set',
              items: [
                { id: 't2', title: 'Read step2.txt', status: 'in_progress' },
                { id: 't3', title: 'Write final summary file', status: 'pending' }
              ]
            }
          };
        }
        if (phase === 'resumed_step2') {
          phase = 'resumed_complete_t2';
          return { type: 'tool_call', tool: 'read_file', arguments: { path: 'step2.txt' } };
        }
        if (phase === 'resumed_complete_t2') {
          phase = 'resumed_step3';
          return {
            type: 'tool_call',
            tool: 'manage_tasks',
            arguments: { action: 'todo_update', todoId: 't2', status: 'completed', evidence: 'Read step2.txt -> ok-2' }
          };
        }
        if (phase === 'resumed_step3') {
          phase = 'resumed_complete_t3';
          return {
            type: 'tool_call',
            tool: 'write_file',
            arguments: { path: 'summary.txt', content: 'done\n' }
          };
        }
        if (phase === 'resumed_complete_t3') {
          phase = 'resumed_final';
          return {
            type: 'tool_call',
            tool: 'manage_tasks',
            arguments: { action: 'todo_update', todoId: 't3', status: 'completed', evidence: 'Wrote summary.txt' }
          };
        }
        return { type: 'final', text: 'Resumed cleanly and finished t1, t2, and t3.' };
      }
    }
  });

  const task = await runtime.createTask({
    goal: 'Run multi-part job with pause and resume',
    actorId: 'local-owner',
    actorRole: 'owner',
    conversationId: 'local-dashboard'
  });
  const taskId = task.id;
  const paused = await runtime.running.get(taskId);
  assert.equal(paused.status, 'paused');
  assert.equal(paused.todoSummary.completed, 1);
  assert.ok(paused.checkpoint?.pausedAtPhase);

  // Resume directly via runtime.run(paused.id) without clearing status to queued first
  phase = 'resumed_preserve';
  const finished = await runtime.run(taskId);
  assert.equal(sawResumeCheckpoint, true, 'direct resume of paused task must inject checkpoint context');
  assert.equal(finished.status, 'completed');
  assert.equal(finished.todoSummary.total, 3, 'completed t1 must be preserved alongside t2 and t3');
  assert.equal(finished.todoSummary.completed, 3);

  // Also confirm explicit replaceCompleted=true clears prior completed items when passed via manage_tasks
  const replaceResult = store.updateTaskTodoList(taskId, {
    action: 'todo_set',
    replaceCompleted: true,
    items: [{ id: 'fresh', title: 'Fresh reset item', status: 'pending' }]
  }, { actorId: 'local-owner', actorRole: 'owner' });
  assert.equal(replaceResult.todoList.length, 1);
  assert.equal(replaceResult.todoList[0].id, 'fresh');
});

test('Scenario 3: Parallel batch partial soft-failure/non-zero exit resists sibling-success masking and trips AGENT_LOOP_STUCK', async t => {
  const { dir, store } = await makeWorkspaceStore(t);
  await writeFile(join(dir, 'healthy.txt'), 'ok');

  let stepCalls = 0;
  const runtime = new AgentRuntime({
    store,
    settings: { provider: 'openai', model: 'gpt-4o-mini' },
    workspace: dir,
    reviewResponses: false,
    rethinkActions: false,
    logger: silentLogger,
    provider: {
      async complete() {
        stepCalls += 1;
        return {
          type: 'tool_calls',
          calls: [
            { tool: 'read_file', arguments: { path: `healthy.txt` } },
            { tool: 'run_command', arguments: { command: `node -e "process.exit(1)" # try ${stepCalls}` } }
          ]
        };
      }
    }
  });

  const task = await runtime.createTask({
    goal: 'Check healthy file alongside failing script',
    actorId: 'local-owner',
    actorRole: 'owner',
    conversationId: 'local-dashboard'
  });
  const paused3 = await runtime.running.get(task.id);
  assert.equal(paused3.status, 'paused');
  assert.equal(paused3.checkpoint?.loopWarning?.code, 'AGENT_LOOP_STUCK');
  assert.ok(stepCalls <= 11, `expected bounded pause via identical failing command detection, took ${stepCalls} steps`);
});

test('Scenario 4: Proposal-repair cap (MAX_PROPOSAL_REPAIRS_TOTAL) breaks repeated invalid->repaired loops cleanly', async t => {
  const { dir, store } = await makeWorkspaceStore(t);
  await writeFile(join(dir, 'a.txt'), 'alpha');
  let modelCalls = 0;
  let repairedStep = 0;
  const runtime = new AgentRuntime({
    store,
    settings: { provider: 'openai', model: 'gpt-4o-mini' },
    workspace: dir,
    reviewResponses: false,
    rethinkActions: false,
    logger: silentLogger,
    provider: {
      async complete(messages) {
        modelCalls += 1;
        const userMsg = String(messages?.[1]?.content || '');
        if (userMsg.includes('Your previous response was unusable')) {
          repairedStep += 1;
          return { type: 'tool_call', tool: 'list_files', arguments: { path: '.', maxDepth: repairedStep } };
        }
        return { type: 'tool_call', tool: 'invented_nonexistent_tool', arguments: { n: modelCalls } };
      }
    }
  });

  const task = await runtime.createTask({
    goal: 'Trigger malformed tool proposals repeatedly with temporary repair recovery',
    actorId: 'local-owner',
    actorRole: 'owner',
    conversationId: 'local-dashboard'
  });
  const paused4 = await runtime.running.get(task.id);
  assert.equal(paused4.status, 'paused');
  assert.equal(paused4.checkpoint?.loopWarning?.code, 'AGENT_LOOP_STUCK');
  assert.ok(repairedStep <= 16, `expected MAX_PROPOSAL_REPAIRS_TOTAL cap to pause loop cleanly, saw ${repairedStep} repairs`);
});

test('Scenario 5: TODO status flip-flop (blocked <-> in_progress) and todo_clear loophole are both blocked by loop leash', async t => {
  const { dir, store } = await makeWorkspaceStore(t);

  // 5A: blocked <-> in_progress flip-flop
  let flipTurn = 0;
  const runtimeFlip = new AgentRuntime({
    store,
    settings: { provider: 'openai', model: 'gpt-4o-mini' },
    workspace: dir,
    reviewResponses: false,
    rethinkActions: false,
    logger: silentLogger,
    provider: {
      async complete() {
        flipTurn += 1;
        if (flipTurn === 1) {
          return {
            type: 'tool_call',
            tool: 'manage_tasks',
            arguments: { action: 'todo_set', items: [{ id: 'f1', title: 'Deploy build', status: 'in_progress' }] }
          };
        }
        const status = flipTurn % 2 === 0 ? 'blocked' : 'in_progress';
        return {
          type: 'tool_call',
          tool: 'manage_tasks',
          arguments: { action: 'todo_update', todoId: 'f1', status, notes: `flip ${flipTurn}` }
        };
      }
    }
  });
  const tFlip = await runtimeFlip.createTask({ goal: 'Flip TODO statuses', actorId: 'local-owner', actorRole: 'owner', conversationId: 'local-dashboard' });
  const pausedFlip = await runtimeFlip.running.get(tFlip.id);
  assert.equal(pausedFlip.status, 'paused');
  assert.equal(pausedFlip.checkpoint?.loopWarning?.code, 'AGENT_LOOP_STUCK');
  assert.ok(flipTurn <= 16, `expected fast flip-flop pause, took ${flipTurn} turns`);

  // 5B: todo_clear / todo_add churn loop cannot dodge stagnation limit
  let clearTurn = 0;
  const runtimeClear = new AgentRuntime({
    store,
    settings: { provider: 'openai', model: 'gpt-4o-mini' },
    workspace: dir,
    reviewResponses: false,
    rethinkActions: false,
    logger: silentLogger,
    provider: {
      async complete() {
        clearTurn += 1;
        if (clearTurn % 2 === 1) {
          return { type: 'tool_call', tool: 'manage_tasks', arguments: { action: 'todo_clear' } };
        }
        return { type: 'tool_call', tool: 'manage_tasks', arguments: { action: 'todo_add', title: `Churn step ${clearTurn}` } };
      }
    }
  });
  const tClear = await runtimeClear.createTask({ goal: 'Clear and re-add TODOs forever', actorId: 'local-owner', actorRole: 'owner', conversationId: 'local-dashboard' });
  const pausedClear = await runtimeClear.running.get(tClear.id);
  assert.equal(pausedClear.status, 'paused');
  assert.equal(pausedClear.checkpoint?.loopWarning?.code, 'AGENT_LOOP_STUCK');
  assert.ok(clearTurn <= 12, `expected todo_clear churn pause <= 12 turns, took ${clearTurn}`);
});

test('Scenario 6: Substantive stagnation breaks discover-only loops while genuine multi-file 16-step work completes cleanly', async t => {
  const { dir, store } = await makeWorkspaceStore(t);

  // 6A: discover + varied plan_review loop hits substantive stagnation
  let discStep = 0;
  const runtimeDisc = new AgentRuntime({
    store,
    settings: { provider: 'openai', model: 'gpt-4o-mini' },
    workspace: dir,
    gateway: {
      state: () => ({ state: 'paired', adapter: 'baileys' }),
      capabilities: () => ['discover', 'send_text'],
      executeOperation: async () => ({ ok: true, operation: 'discover', events: [] })
    },
    reviewResponses: false,
    rethinkActions: false,
    logger: silentLogger,
    provider: {
      async complete() {
        discStep += 1;
        if (discStep % 3 === 0) {
          return { type: 'plan_review', steps: [{ id: 'd1', title: `Inspect surface pass ${discStep}`, status: 'in_progress' }] };
        }
        return { type: 'tool_call', tool: 'whatsapp_operation', arguments: { operation: 'discover', target: `pass-${discStep}` } };
      }
    }
  });
  const tDisc = await runtimeDisc.createTask({ goal: 'Loop discover without progress', actorId: 'local-owner', actorRole: 'owner', conversationId: 'local-dashboard' });
  const pausedDisc = await runtimeDisc.running.get(tDisc.id);
  assert.equal(pausedDisc.status, 'paused');
  assert.equal(pausedDisc.checkpoint?.loopWarning?.code, 'AGENT_LOOP_STUCK');
  assert.ok(discStep <= 40, `expected stagnation loop pause within 40 steps, took ${discStep}`);

  // 6B: 16 distinct sequential real file writes + verification without open TODOs completes cleanly
  let realStep = 0;
  const runtimeReal = new AgentRuntime({
    store,
    settings: { provider: 'openai', model: 'gpt-4o-mini' },
    workspace: dir,
    reviewResponses: false,
    rethinkActions: false,
    logger: silentLogger,
    provider: {
      async complete() {
        realStep += 1;
        if (realStep <= 15) {
          return { type: 'tool_call', tool: 'write_file', arguments: { path: `gen-${realStep}.txt`, content: `file ${realStep}\n` } };
        }
        if (realStep === 16) {
          return { type: 'tool_call', tool: 'read_file', arguments: { path: 'gen-15.txt' } };
        }
        return { type: 'final', text: 'Created and verified all 15 files cleanly.' };
      }
    }
  });
  const tReal = await runtimeReal.createTask({ goal: 'Generate 15 unique files and verify', actorId: 'local-owner', actorRole: 'owner', conversationId: 'local-dashboard' });
  const doneReal = await runtimeReal.running.get(tReal.id);
  assert.equal(doneReal.status, 'completed');
  assert.equal(await readFile(join(dir, 'gen-15.txt'), 'utf8'), 'file 15\n');
});

test('Scenario 7: Model rethink recovery vs rethink-block cap across WhatsApp channel/poll workflow', async t => {
  const { dir, store } = await makeWorkspaceStore(t);
  const channelJid = '120363999000111222@newsletter';
  const groupJid = '120363000111222333@g.us';

  const sentOps = [];
  const fakeSock = {
    user: { id: '15550000000:1@s.whatsapp.net', lid: '15550000000@lid' },
    groupMetadata: async () => ({ id: groupJid, subject: 'Launch Group', participants: [] }),
    sendMessage: async (jid, content) => {
      sentOps.push({ jid, content });
      return { key: { id: `OUT-${sentOps.length}`, remoteJid: jid, fromMe: true } };
    },
    newsletterReactMessage: async (jid, serverId, reaction) => {
      sentOps.push({ op: 'newsletterReactMessage', jid, serverId, reaction });
      return { ok: true };
    }
  };
  const adapter = new BaileysAdapter({ home: dir, appLogger: silentLogger });
  adapter.status = 'paired';
  adapter.sock = fakeSock;
  adapter.authState = { creds: { registered: true, me: fakeSock.user } };

  // 7A: First action triggers model rethink block, model adapts cleanly and executes channel send + poll
  let stepA = 0;
  let rethinkCallsA = 0;
  const rtAdapt = new AgentRuntime({
    store,
    settings: { provider: 'openai', model: 'gpt-4o-mini' },
    workspace: dir,
    gateway: adapter,
    reviewResponses: false,
    rethinkActions: true,
    logger: silentLogger,
    provider: {
      async complete(messages) {
        const sys = String(messages?.[0]?.content || '');
        if (sys.includes('pre-action checker')) {
          rethinkCallsA += 1;
          if (rethinkCallsA === 1) {
            return { action: 'rethink', reason: 'send_poll_needs_group', feedback: 'Channels should receive an announcement instead of a standard poll without channel type; use send_text to the channel first.' };
          }
          return { action: 'proceed', reason: 'aligned' };
        }
        stepA += 1;
        if (stepA === 1) {
          return { type: 'tool_call', tool: 'whatsapp_operation', arguments: { operation: 'send_poll', jid: groupJid, question: 'Deploy now?', options: ['Yes', 'Wait'] } };
        }
        if (stepA === 2) {
          return { type: 'tool_call', tool: 'whatsapp_operation', arguments: { operation: 'send_text', jid: channelJid, text: 'Release poll is open in Launch Group!' } };
        }
        return { type: 'final', text: 'Posted announcement to the channel.' };
      }
    }
  });
  const tAdapt = await rtAdapt.createTask({ goal: 'Announce deployment in channel', actorId: 'local-owner', actorRole: 'owner', conversationId: 'local-dashboard' });
  const doneAdapt = await rtAdapt.running.get(tAdapt.id);
  assert.equal(doneAdapt.status, 'completed');
  assert.ok(sentOps.some(o => o.jid === channelJid && o.content?.text?.includes('Release poll is open')));

  // 7B: Continuous model rethink blocks exhaust MAX_MODEL_RETHINK_BLOCKS_TOTAL safely
  let blockStep = 0;
  const rtBlocked = new AgentRuntime({
    store,
    settings: { provider: 'openai', model: 'gpt-4o-mini' },
    workspace: dir,
    gateway: adapter,
    reviewResponses: false,
    rethinkActions: true,
    logger: silentLogger,
    provider: {
      async complete(messages) {
        const sys = String(messages?.[0]?.content || '');
        if (sys.includes('pre-action checker')) {
          return { action: 'rethink', reason: 'unsafe_repeated_send', feedback: 'Do not send this message repeatedly.' };
        }
        blockStep += 1;
        return { type: 'tool_call', tool: 'whatsapp_operation', arguments: { operation: 'send_text', jid: groupJid, text: `Attempt ${blockStep}` } };
      }
    }
  });
  const tBlocked = await rtBlocked.createTask({ goal: 'Keep sending blocked WhatsApp text', actorId: 'local-owner', actorRole: 'owner', conversationId: 'local-dashboard' });
  const pausedBlocked = await rtBlocked.running.get(tBlocked.id);
  assert.equal(pausedBlocked.status, 'paused');
  assert.ok(['ACTION_RETHINK_BLOCKED', 'AGENT_LOOP_STUCK'].includes(pausedBlocked.checkpoint?.loopWarning?.code));
  assert.ok(blockStep <= 14, `expected model rethink cap <= 14 steps, took ${blockStep}`);
});

test('Scenario 8: Parallel tool batch preserves AGENT_LOOP_STUCK thrown by inner step runner', async t => {
  const { dir, store } = await makeWorkspaceStore(t);
  await writeFile(join(dir, 'ok.txt'), 'fine');

  const rt = new AgentRuntime({
    store,
    settings: { provider: 'openai', model: 'gpt-4o-mini' },
    workspace: dir,
    gateway: {
      state: () => ({ state: 'paired', adapter: 'baileys' }),
      capabilities: () => ['send_text'],
      async executeOperation() {
        throw Object.assign(new Error('Forced inner AGENT_LOOP_STUCK'), { code: 'AGENT_LOOP_STUCK', retryable: false });
      }
    },
    reviewResponses: false,
    rethinkActions: false,
    logger: silentLogger,
    provider: {
      async complete() {
        return {
          type: 'tool_calls',
          calls: [
            { tool: 'read_file', arguments: { path: 'ok.txt' } },
            { tool: 'whatsapp_operation', arguments: { operation: 'send_text', jid: '15551234567@s.whatsapp.net', text: 'hi' } }
          ]
        };
      }
    }
  });

  const task = await rt.createTask({ goal: 'Run batch hitting AGENT_LOOP_STUCK', actorId: 'local-owner', actorRole: 'owner', conversationId: 'local-dashboard' });
  const pausedInner = await rt.running.get(task.id);
  assert.equal(pausedInner.status, 'paused');
  assert.equal(pausedInner.checkpoint?.loopWarning?.code, 'AGENT_LOOP_STUCK');
});
