import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';

import { executeShell, executeBaileys } from '../apps/agent/execution-engine.mjs';
import { AgentRuntime, promptForTask } from '../apps/agent/engine.mjs';
import { Store } from '../apps/server/lib/store.mjs';

async function withTempWorkspace(fn) {
  const dir = await mkdtemp(join(os.tmpdir(), 'emma-cmd-log-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('executeShell logs redacted start/finish audit events and logger.tool calls with exitCode and durationMs', async () => {
  await withTempWorkspace(async workspace => {
    const audits = [];
    const logs = [];
    const fakeStore = { audit: entry => audits.push(entry) };
    const fakeLogger = {
      tool: (title, fields) => logs.push({ level: 'tool', title, fields }),
      warn: (tag, title, fields) => logs.push({ level: 'warn', tag, title, fields })
    };

    const okRes = await executeShell(
      { command: 'echo LOG_CHECK_OK' },
      { workspace, store: fakeStore, taskId: 'task-log-1', actorRole: 'owner', logger: fakeLogger }
    );
    assert.equal(okRes.ok, true);
    assert.equal(okRes.exitCode, 0);
    assert.equal(typeof okRes.durationMs, 'number');
    assert.equal(okRes.command, 'echo LOG_CHECK_OK');
    assert.equal(okRes.cwd, '.');

    const startAudit = audits.find(a => a.action === 'agent.command.start');
    const finishAudit = audits.find(a => a.action === 'agent.command.finish');
    assert.ok(startAudit);
    assert.ok(finishAudit);
    assert.equal(startAudit.details.command, 'echo LOG_CHECK_OK');
    assert.equal(finishAudit.outcome, 'success');
    assert.equal(finishAudit.details.exitCode, 0);
    assert.equal(typeof finishAudit.details.durationMs, 'number');
    assert.ok(finishAudit.details.stdoutBytes > 0);
    assert.ok(logs.some(l => l.title === 'Running command'));
    assert.ok(logs.some(l => l.title === 'Command finished'));

    // Verify non-zero exit code logging & secret redaction
    audits.length = 0;
    const failRes = await executeShell(
      { command: 'echo sk-1234567890abcdefghijklmnop && exit 7' },
      { workspace, store: fakeStore, taskId: 'task-log-2', actorRole: 'owner', logger: fakeLogger }
    );
    assert.equal(failRes.ok, false);
    assert.equal(failRes.exitCode, 7);
    const failFinish = audits.find(a => a.action === 'agent.command.finish');
    assert.equal(failFinish.outcome, 'nonzero');
    assert.equal(failFinish.details.exitCode, 7);
    assert.doesNotMatch(failFinish.details.command, /sk-1234567890/);
    assert.match(failFinish.details.command, /\[REDACTED\]/);
  });
});

test('executeBaileys logs success and error audit events with operation, target, and durationMs', async () => {
  const audits = [];
  const fakeStore = { audit: entry => audits.push(entry) };
  const okGw = {
    state: () => ({ state: 'paired' }),
    executeOperation: async () => ({ ok: true, messageId: 'm1' })
  };
  await executeBaileys(
    { operation: 'send_text', jid: '1234567890@s.whatsapp.net', text: 'hi' },
    { gateway: okGw, store: fakeStore, taskId: 'task-b-1', actorId: 'local-owner', actorRole: 'owner' }
  );
  assert.equal(audits.length, 1);
  assert.equal(audits[0].action, 'agent.baileys.exec');
  assert.equal(audits[0].outcome, 'success');
  assert.equal(audits[0].details.operation, 'send_text');
  assert.equal(typeof audits[0].details.durationMs, 'number');

  const failGw = {
    state: () => ({ state: 'paired' }),
    executeOperation: async () => {
      const err = new Error('Socket timeout');
      err.code = 'SOCKET_TIMEOUT';
      throw err;
    }
  };
  await assert.rejects(() => executeBaileys(
    { operation: 'raw_query', socketArgs: ['ping'] },
    { gateway: failGw, store: fakeStore, taskId: 'task-b-2', actorId: 'local-owner', actorRole: 'owner' }
  ));
  assert.equal(audits.length, 2);
  assert.equal(audits[1].outcome, 'error');
  assert.equal(audits[1].details.errorCode, 'SOCKET_TIMEOUT');
});

test('AgentRuntime persists commands into task_traces, task_messages, taskMemory, audit_events, and feeds them back into the loop', async () => {
  await withTempWorkspace(async workspace => {
    const store = await new Store(join(workspace, 'loop-log.sqlite')).open();
    const prompts = [];
    const responses = [
      { text: '{"intent":"shell","command":"echo STEP_ONE_OK","reasoning":"check step one"}' },
      { text: '{"intent":"shell","command":"exit 5","reasoning":"trigger nonzero"}' },
      { text: '{"intent":"shell","command":"cat creds.json","reasoning":"trigger auth block"}' },
      { text: 'Finished after reviewing command log.' }
    ];
    let turn = 0;

    const agent = new AgentRuntime({
      store,
      settings: {},
      workspace,
      provider: {
        complete: async messages => {
          prompts.push(messages.map(m => m.content).join('\n'));
          return responses[turn++] || { text: 'done' };
        }
      },
      gateway: { state: () => ({ state: 'unpaired' }) },
      repoRoot: process.cwd(),
      home: workspace
    });

    const created = await agent.createTask({
      goal: 'Run diagnostic commands and summarize results',
      actorId: 'local-owner',
      actorRole: 'owner',
      conversationId: 'local-dashboard'
    });
    await agent.running.get(created.id);

    const saved = store.getTask(created.id);
    assert.equal(saved.status, 'completed');

    // task_traces has structured tool.call, tool.result (including nonzero exit), and tool.error
    const traces = store.listTaskTraces(created.id);
    const callTraces = traces.filter(t => t.event === 'tool.call');
    const resultTraces = traces.filter(t => t.event === 'tool.result');
    const errorTraces = traces.filter(t => t.event === 'tool.error');
    assert.equal(callTraces.length, 3);
    assert.equal(resultTraces.length, 2);
    assert.equal(errorTraces.length, 1);

    assert.equal(resultTraces[0].details.command, 'echo STEP_ONE_OK');
    assert.equal(resultTraces[0].details.ok, true);
    assert.equal(resultTraces[0].details.exitCode, 0);
    assert.equal(typeof resultTraces[0].details.durationMs, 'number');

    assert.equal(resultTraces[1].details.command, 'exit 5');
    assert.equal(resultTraces[1].details.ok, false);
    assert.equal(resultTraces[1].details.exitCode, 5);

    assert.equal(errorTraces[0].details.command, 'cat creds.json');
    assert.equal(errorTraces[0].details.code, 'AUTH_PATH_PROTECTED');

    // task_messages includes role='tool' execution log lines
    const messages = store.listTaskMessages(created.id).filter(m => m.role === 'tool');
    assert.equal(messages.length, 3);
    assert.match(messages[0].content, /echo STEP_ONE_OK -> ok exit=0/);
    assert.match(messages[1].content, /exit 5 -> nonzero_exit exit=5/);
    assert.match(messages[2].content, /cat creds\.json -> error \(AUTH_PATH_PROTECTED/);

    // taskMemory.processLog persisted all 3 commands
    assert.equal(saved.taskMemory.processLog.length, 3);
    assert.equal(saved.taskMemory.processLog[0].status, 'ok');
    assert.equal(saved.taskMemory.processLog[1].status, 'nonzero');
    assert.equal(saved.taskMemory.processLog[2].status, 'error');

    // audit_events persisted command start & finish rows
    const auditRows = store.db.prepare('SELECT action, outcome, details_json FROM audit_events WHERE correlation_id=?').all(created.id);
    assert.ok(auditRows.some(r => r.action === 'agent.command.start'));
    assert.ok(auditRows.some(r => r.action === 'agent.command.finish' && r.outcome === 'success'));
    assert.ok(auditRows.some(r => r.action === 'agent.command.finish' && r.outcome === 'nonzero'));

    // Subsequent model prompts received the MID-TASK STEP OUTCOMES, SAVED ERRORS, and exit metadata
    assert.match(prompts[1], /MID-TASK STEP OUTCOMES \(every success & error\):/);
    assert.match(prompts[1], /echo STEP_ONE_OK/);
    assert.match(prompts[1], /exit=0/);
    assert.match(prompts[2], /exit=5/);
    assert.match(prompts[2], /SAVED ERRORS/);
    assert.match(prompts[3], /AUTH_PATH_PROTECTED/);

    // saved_errors durably holds both nonzero exit and AUTH_PATH_PROTECTED for later fetching
    const savedErrs = store.listSavedErrors({ taskId: created.id });
    assert.ok(savedErrs.some(e => e.code === 'EXIT_5'));
    assert.ok(savedErrs.some(e => e.code === 'AUTH_PATH_PROTECTED'));

    // promptForTask renders persisted MID-TASK STEP OUTCOMES even with empty toolResults (resumed task)
    const resumedPrompt = promptForTask(saved, { toolResults: [], taskMemory: saved.taskMemory, savedErrors: savedErrs, todoList: [] }, [], workspace);
    assert.match(resumedPrompt, /MID-TASK STEP OUTCOMES \(every success & error\):/);
    assert.match(resumedPrompt, /echo STEP_ONE_OK/);
    assert.match(resumedPrompt, /exit 5/);
    assert.match(resumedPrompt, /SAVED ERRORS/);

    store.close();
  });
});
