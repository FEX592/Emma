import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, symlink, writeFile, readFile } from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';

import { parseIntent, validateIntent } from '../apps/agent/intent-parser.mjs';
import { executeShell, executePython, executeBaileys, executeFileOp } from '../apps/agent/execution-engine.mjs';
import { AgentRuntime, gatewayConnectionPrompt, liveWhatsappCaps, runtimeSystemPrompt, toolsFor } from '../apps/agent/engine.mjs';
import { Store } from '../apps/server/lib/store.mjs';

async function withTempWorkspace(fn) {
  const dir = await mkdtemp(join(os.tmpdir(), 'emma-v2-raw-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('parseIntent unwraps ModelProvider { text } envelope and extracts raw shell/baileys intents', () => {
  const shellRes = parseIntent({ text: '{"intent":"shell","command":"echo hi","reasoning":"test"}' });
  assert.equal(shellRes.type, 'execution');
  assert.equal(shellRes.intent.tool, 'run_command');
  assert.equal(shellRes.intent.cleanArgs.command, 'echo hi');

  const argvRes = parseIntent({ text: '{"intent":"shell","args":{"argv":["echo","argv-ok"],"cwd":".","processAction":"run"}}' });
  assert.equal(argvRes.type, 'execution');
  assert.deepEqual(argvRes.intent.cleanArgs.argv, ['echo', 'argv-ok']);
  assert.equal(argvRes.intent.cleanArgs.cwd, '.');
  assert.equal(argvRes.intent.cleanArgs.processAction, 'run');

  const baileysRes = parseIntent({ text: '{"intent":"baileys","operation":"raw_query","socketArgs":[{"tag":"iq"}],"action":"inspect"}' });
  assert.equal(baileysRes.type, 'execution');
  assert.equal(baileysRes.intent.tool, 'whatsapp_operation');
  assert.equal(baileysRes.intent.cleanArgs.operation, 'raw_query');
  assert.deepEqual(baileysRes.intent.cleanArgs.socketArgs, [{ tag: 'iq' }]);
  assert.equal(baileysRes.intent.cleanArgs.action, 'inspect');

  const fileWrite = parseIntent({ text: '{"type":"tool_call","tool":"write_file","arguments":{"path":"a.txt","content":"hello"}}' });
  assert.equal(fileWrite.type, 'execution');
  assert.equal(fileWrite.intent.tool, 'write_file');
  assert.equal(fileWrite.intent.cleanArgs.op, 'write_file');
  assert.equal(fileWrite.intent.cleanArgs.content, 'hello');
});

test('parseIntent handles fenced JSON, prose with braces, non-execution types, and unsupported tools safely', () => {
  const mixed = parseIntent('Note {not json}.\n```json\n{"intent":"shell","command":"pwd"}\n```');
  assert.equal(mixed.type, 'execution');
  assert.equal(mixed.intent.cleanArgs.command, 'pwd');

  const noReply = parseIntent({ text: '{"type":"no_reply"}' });
  assert.equal(noReply.type, 'no_reply');
  assert.equal(noReply.intent, null);

  const paused = parseIntent({ text: '{"type":"pause","text":"Waiting on confirmation","reason":"user"}' });
  assert.equal(paused.type, 'pause');
  assert.equal(paused.text, 'Waiting on confirmation');

  const voiceFinal = parseIntent({ text: '{"type":"final","text":"Hey!","delivery":"voice","speechText":"Hey!"}' });
  assert.equal(voiceFinal.type, 'final');
  assert.equal(voiceFinal.text, 'Hey!');
  assert.equal(voiceFinal.replyOptions.delivery, 'voice');

  const unknownTool = parseIntent({ text: '{"type":"tool_call","tool":"diagnose","arguments":{"scope":"system"}}' });
  assert.notEqual(unknownTool.type, 'execution');
});

test('validateIntent and execution-engine fail closed without actorRole and block protected paths/symlinks', async () => {
  const missingRole = await validateIntent(
    { category: 'shell', tool: 'run_command', cleanArgs: { command: 'echo hi' } },
    { actorRole: null }
  );
  assert.equal(missingRole.allowed, false);
  assert.equal(missingRole.code, 'AUTHORITY_VERIFICATION_REQUIRED');

  await withTempWorkspace(async workspace => {
    await assert.rejects(
      () => executeShell({ command: 'echo blocked' }, { workspace, actorRole: null }),
      err => err.code === 'AUTHORITY_VERIFICATION_REQUIRED'
    );

    await assert.rejects(
      () => executeShell({ command: 'cat creds.json' }, { workspace, actorRole: 'owner' }),
      err => err.code === 'AUTH_PATH_PROTECTED'
    );

    const okShell = await executeShell({ argv: ['node', '-e', 'console.log("ARGV_OK")'] }, { workspace, actorRole: 'owner' });
    assert.equal(okShell.ok, true);
    assert.match(okShell.stdout, /ARGV_OK/);

    const okPy = await executePython({ code: 'print(21 * 2)' }, { workspace, actorRole: 'owner' });
    assert.equal(okPy.ok, true);
    assert.match(okPy.stdout, /42/);

    // File containment & symlink denial
    const targetFile = join(workspace, 'real.txt');
    const linkFile = join(workspace, 'link.txt');
    await writeFile(targetFile, 'secret', 'utf8');
    await symlink(targetFile, linkFile);

    await assert.rejects(
      () => executeFileOp({ op: 'read_file', path: 'link.txt' }, { workspace, actorRole: 'owner' }),
      err => err.code === 'WORKSPACE_SYMLINK_DENIED'
    );

    await assert.rejects(
      () => executeFileOp({ op: 'read_file', path: '../outside.txt' }, { workspace, actorRole: 'owner' }),
      err => err.code === 'WORKSPACE_ACCESS_DENIED'
    );

    const written = await executeFileOp({ op: 'write_file', path: 'notes.txt', content: 'v2-ok' }, { workspace, actorRole: 'owner' });
    assert.equal(written.written, true);
    assert.equal(await readFile(join(workspace, 'notes.txt'), 'utf8'), 'v2-ok');
  });

  // Baileys fails closed without role and blocks pairing lifecycle methods
  const mockGateway = {
    state: () => ({ state: 'paired' }),
    executeOperation: async args => ({ ok: true, echoed: args })
  };
  await assert.rejects(
    () => executeBaileys({ operation: 'send_text', jid: '1234567890@s.whatsapp.net', text: 'hi' }, { gateway: mockGateway, actorRole: null }),
    err => err.code === 'AUTHORITY_VERIFICATION_REQUIRED'
  );
  await assert.rejects(
    () => executeBaileys({ operation: 'logout' }, { gateway: mockGateway, actorRole: 'owner' }),
    /CAPABILITY_UNSUPPORTED/
  );
  const bRes = await executeBaileys(
    { operation: 'raw_query', socketArgs: ['iq-test'] },
    { gateway: mockGateway, actorRole: 'owner', actorId: 'local-owner' }
  );
  assert.equal(bRes.ok, true);
  assert.deepEqual(bRes.echoed.socketArgs, ['iq-test']);
});

test('AgentRuntime executes raw shell and raw Baileys end-to-end with zero tool declarations', async () => {
  await withTempWorkspace(async workspace => {
    const dbPath = join(workspace, 'test.sqlite');
    const store = await new Store(dbPath).open();
    const seenCalls = [];
    const seenToolsArgs = [];
    const seenPrompts = [];

    const mockGateway = {
      state: () => ({ state: 'paired' }),
      capabilities: () => ['raw_query', 'send_text', 'socket_info'],
      executeOperation: async args => {
        seenCalls.push(args);
        return { ok: true, messageId: 'msg-raw-1', op: args.operation, socketArgs: args.socketArgs };
      }
    };

    const responses = [
      { text: '{"intent":"shell","command":"echo HELLO_RAW_SHELL","reasoning":"verify shell"}' },
      { text: '{"intent":"baileys","operation":"raw_query","socketArgs":["ping"],"reasoning":"verify baileys"}' },
      { text: 'All done: HELLO_RAW_SHELL and ping succeeded.' }
    ];
    let turn = 0;
    const mockProvider = {
      complete: async (messages, tools) => {
        seenToolsArgs.push(tools);
        seenPrompts.push(messages.map(m => m.content).join('\n'));
        return responses[turn++] || { text: 'done' };
      }
    };

    const agent = new AgentRuntime({
      store,
      settings: {},
      workspace,
      provider: mockProvider,
      gateway: mockGateway,
      repoRoot: process.cwd(),
      home: workspace
    });

    assert.match(gatewayConnectionPrompt(mockGateway), /paired and live/);
    assert.equal(liveWhatsappCaps(mockGateway).paired, true);
    assert.match(runtimeSystemPrompt(workspace, [], null, null, null, process.cwd()), /"intent":"shell"/);
    assert.match(runtimeSystemPrompt(workspace, [], null, null, null, process.cwd()), /"intent":"baileys"/);
    assert.deepEqual(toolsFor('member'), []);

    // Verify server.mjs compatibility hooks exist
    for (const hook of [
      'getTaskReplyOptions', 'getTaskMentions', 'getTaskFollowUps',
      'recordGatewayConnectionState', 'deterministicToolCheck',
      'clearVoiceDeliveryFeedback', 'recordVoiceDeliveryFailure',
      'composeSystemNotification', 'explainFailure', 'shutdown'
    ]) {
      assert.equal(typeof agent[hook], 'function', `missing hook ${hook}`);
    }

    const created = await agent.createTask({
      goal: 'Run echo HELLO_RAW_SHELL and query Baileys ping',
      actorId: 'local-owner',
      actorRole: 'owner',
      conversationId: '1234567890@s.whatsapp.net'
    });
    const runPromise = agent.running.get(created.id);
    if (runPromise) await runPromise;

    const finalTask = store.getTask(created.id);
    assert.equal(finalTask.status, 'completed');
    assert.match(finalTask.result, /HELLO_RAW_SHELL/);
    assert.equal(agent.running.has(created.id), false);

    // Zero model tool declarations passed on every turn
    assert.equal(seenToolsArgs.length, 3);
    assert.ok(seenToolsArgs.every(t => Array.isArray(t) && t.length === 0));

    // Real shell output & Baileys result fed back into subsequent turns
    assert.match(seenPrompts[1], /HELLO_RAW_SHELL/);
    assert.equal(seenCalls.length, 1);
    assert.equal(seenCalls[0].operation, 'raw_query');
    assert.deepEqual(seenCalls[0].socketArgs, ['ping']);
    assert.match(seenPrompts[2], /msg-raw-1/);

    store.close();
  });
});

test('AgentRuntime handles no_reply and pause envelopes cleanly', async () => {
  await withTempWorkspace(async workspace => {
    const store = await new Store(join(workspace, 'test2.sqlite')).open();
    const nextReplies = [{ text: '{"type":"no_reply"}' }, { text: '{"type":"pause","text":"Need approval","reason":"confirm"}' }];
    let idx = 0;
    const agent = new AgentRuntime({
      store,
      settings: {},
      workspace,
      provider: { complete: async () => nextReplies[idx++] },
      gateway: { state: () => ({ state: 'unpaired' }) },
      repoRoot: process.cwd(),
      home: workspace
    });

    const t1 = await agent.createTask({ goal: 'quiet check', actorId: 'local-owner', actorRole: 'owner', conversationId: 'local-dashboard' });
    await agent.running.get(t1.id);
    const done1 = store.getTask(t1.id);
    assert.equal(done1.status, 'completed');
    assert.equal(done1.resultType, 'no_reply');

    const t2 = await agent.createTask({ goal: 'ask first', actorId: 'local-owner', actorRole: 'owner', conversationId: 'local-dashboard' });
    await agent.running.get(t2.id);
    const done2 = store.getTask(t2.id);
    assert.equal(done2.status, 'paused');
    assert.equal(done2.result, 'Need approval');

    store.close();
  });
});
