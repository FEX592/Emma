import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../apps/server/lib/store.mjs';
import { executeTool, validateProposal } from '../apps/agent/engine.mjs';
import { executeStandaloneBotTool, deterministicStandaloneToolCheck } from '../apps/server/lib/standalone-tools.mjs';
import { createWhatsAppEventRuntime } from '../apps/server/lib/wa-event-runtime.mjs';

async function makeTempEnv(t) {
  const root = await mkdtemp(join(tmpdir(), 'emma-tools-audit-'));
  const home = join(root, 'home');
  const workspace = join(root, 'workspace');
  await mkdir(join(home, 'data'), { recursive: true });
  await mkdir(join(home, 'media', 'inbound'), { recursive: true });
  await mkdir(workspace, { recursive: true });
  const store = await new Store(join(home, 'data', 'emma.sqlite')).open();
  t.after(async () => {
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  return { root, home, workspace, store };
}

test('run_command and run_python normalize aliases, nulls, timeouts, and large stdin python code safely', async t => {
  const { workspace, store } = await makeTempEnv(t);
  const hardwareNoPool = { buildEnv: env => env, acquire: async () => () => {} };
  const ctx = { workspace, store, taskId: 'tools-py-cmd', actorId: 'local-owner', actorRole: 'owner', hardware: hardwareNoPool };

  // Aliases & null timeoutMs for run_command
  const cmdRes = await executeTool('run_command', { cmd: 'printf "hello-cmd"', timeoutMs: null }, ctx);
  assert.equal(cmdRes.exitCode, 0);
  assert.equal(cmdRes.stdout, 'hello-cmd');

  // validateProposal must reject invalid timeoutMs on both run_command and run_python
  assert.throws(
    () => validateProposal({ type: 'tool_call', tool: 'run_command', arguments: { command: 'echo ok', timeoutMs: 700_000 } }, 't1', 1),
    err => err?.code === 'COMMAND_TIMEOUT_INVALID'
  );
  assert.throws(
    () => validateProposal({ type: 'tool_call', tool: 'run_python', arguments: { code: 'print(1)', timeoutMs: '0' } }, 't1', 1),
    err => err?.code === 'COMMAND_TIMEOUT_INVALID'
  );

  // Large multi-quote / non-ASCII python script executed via stdin fallback (no argv E2BIG / escaping corruption)
  const payload = `${'x'.repeat(8000)}'\"\\\n🚀`;
  const script = [
    'import json, sys',
    `s = ${JSON.stringify(payload)}`,
    'print(json.dumps({"len": len(s), "ok": s.endswith("🚀")}))'
  ].join('\n');

  const pyAgent = await executeTool('run_python', { script, timeout: '5000' }, ctx);
  assert.equal(pyAgent.exitCode, 0, pyAgent.stderr);
  assert.deepEqual(JSON.parse(pyAgent.stdout.trim()), { len: [...payload].length, ok: true });

  const pyStandalone = await executeStandaloneBotTool('run_python', { source: script, timeoutMs: null }, ctx);
  assert.equal(pyStandalone.exitCode, 0, pyStandalone.stderr);
  assert.deepEqual(JSON.parse(pyStandalone.stdout.trim()), { len: [...payload].length, ok: true });

  await assert.rejects(
    executeStandaloneBotTool('run_python', { code: '   ' }, ctx),
    err => err?.code === 'COMMAND_INVALID'
  );
});

test('list_files and write_file guard file-vs-dir collisions and clean up temp files on error', async t => {
  const { workspace, store } = await makeTempEnv(t);
  await mkdir(join(workspace, 'subdir'), { recursive: true });
  await writeFile(join(workspace, 'subdir', 'a.txt'), 'a');
  await writeFile(join(workspace, 'subdir', 'b.txt'), 'b');
  await writeFile(join(workspace, 'plain.txt'), 'hello');
  const ctx = { workspace, store, taskId: 'tools-fs', actorId: 'local-owner', actorRole: 'owner' };

  // "false" string must not coerce to recursive=true
  const nonRec = await executeTool('list_files', { path: '.', recursive: 'false', maxEntries: null }, ctx);
  assert.equal(Boolean(nonRec.recursive), false);

  // Regular file passed to list_files must throw WORKSPACE_NOT_DIRECTORY in both runtimes
  await assert.rejects(
    executeTool('list_files', { path: 'plain.txt' }, ctx),
    err => err?.code === 'WORKSPACE_NOT_DIRECTORY'
  );
  await assert.rejects(
    executeStandaloneBotTool('list_files', { file_path: 'plain.txt' }, ctx),
    err => err?.code === 'WORKSPACE_NOT_DIRECTORY'
  );

  // String maxEntries coerces cleanly
  const limited = await executeStandaloneBotTool('list_files', { dir: 'subdir', recursive: 'true', limit: '1' }, ctx);
  assert.equal(limited.entries.length, 1);
  assert.equal(limited.truncated, true);

  // write_file targeting an existing directory throws WORKSPACE_IS_DIRECTORY and leaves zero .tmp orphans
  await assert.rejects(
    executeTool('write_file', { path: 'subdir', content: 'nope' }, ctx),
    err => err?.code === 'WORKSPACE_IS_DIRECTORY'
  );
  await assert.rejects(
    executeStandaloneBotTool('write_file', { path: '"subdir"', text: 'nope' }, ctx),
    err => err?.code === 'WORKSPACE_IS_DIRECTORY'
  );
  const rootEntries = await readdir(workspace);
  assert.equal(rootEntries.some(name => name.includes('.emma-') || name.endsWith('.tmp')), false);
});

test('load_skill supports aliases and blocks symlink escapes', async t => {
  const { root, workspace, store } = await makeTempEnv(t);
  await mkdir(join(workspace, 'skills'), { recursive: true });
  await writeFile(join(workspace, 'skills', 'demo.md'), '# Demo Skill\nBody\n');
  const outsideFile = join(root, 'outside.md');
  await writeFile(outsideFile, 'SECRET_OUTSIDE');
  await symlink(outsideFile, join(workspace, 'skills', 'escape.md'));

  const ctx = { workspace, store, taskId: 'tools-skill', actorId: 'local-owner', actorRole: 'owner' };

  const loaded = await executeTool('load_skill', { skill: '"skills/demo"' }, ctx);
  assert.equal(loaded.name, 'skills/demo.md');
  assert.match(loaded.content, /Demo Skill/);

  await assert.rejects(
    executeTool('load_skill', { name: 'skills/escape.md' }, ctx),
    err => err?.code === 'WORKSPACE_SYMLINK_DENIED'
  );
});

test('manage_chat_access validates channel actions, channelPolicy, and groupTaggerMode cleanly', async t => {
  const { workspace, store } = await makeTempEnv(t);
  const ctx = { workspace, store, taskId: 'tools-access', actorId: 'local-owner', actorRole: 'owner' };

  // validateProposal accepts channel actions + channelPolicy + groupTaggerMode
  const prop = validateProposal({
    type: 'tool_call',
    tool: 'manage_chat_access',
    arguments: { action: 'ALLOW_CHANNEL', channelJid: '123456@newsletter', dmPolicy: null }
  }, 't1', 1);
  assert.equal(prop.arguments.action, 'allow_channel');
  assert.equal('dmPolicy' in prop.arguments, false);

  await assert.rejects(
    async () => validateProposal({
      type: 'tool_call',
      tool: 'manage_chat_access',
      arguments: { action: 'set_policy', channelPolicy: 'bogus' }
    }, 't1', 1),
    err => err?.code === 'MODEL_PROPOSAL_INVALID'
  );
  await assert.rejects(
    async () => validateProposal({
      type: 'tool_call',
      tool: 'manage_chat_access',
      arguments: { action: 'set_policy', groupTaggerMode: 'bogus' }
    }, 't1', 1),
    err => err?.code === 'MODEL_PROPOSAL_INVALID'
  );

  // Direct executeTool still enforces owner role & executes valid channel actions
  await assert.rejects(
    executeTool('manage_chat_access', { action: 'allow_channel', channelJid: '123456@newsletter' }, { ...ctx, actorRole: 'participant' }),
    err => err?.code === 'ACCESS_DENIED'
  );
  const allowed = await executeTool('manage_chat_access', { action: 'allow_channel', channelJid: '123456@newsletter' }, ctx);
  assert.equal(allowed.verified, true);
  assert.equal(allowed.chatAccess.channelJids.includes('123456@newsletter'), true);
});

test('manage_sticker_packs confines paths to workspace/media roots and blocks traversal/symlinks', async t => {
  const { root, home, workspace, store } = await makeTempEnv(t);
  const mediaFile = join(home, 'media', 'inbound', 'wave.webp');
  const outsideFile = join(root, 'outside.webp');
  await writeFile(mediaFile, Buffer.from('webp-bytes'));
  await writeFile(outsideFile, Buffer.from('outside-webp'));
  await symlink(outsideFile, join(workspace, 'linked.webp'));

  const ctx = { home, workspace, store, taskId: 'tools-sticker', actorId: 'whatsapp:15550001111', actorRole: 'owner' };

  const saved = await executeTool('manage_sticker_packs', { action: 'save', packName: 'fun', file_path: mediaFile, kind: 'sticker' }, ctx);
  assert.equal(saved.slug, 'fun');

  await assert.rejects(
    executeTool('manage_sticker_packs', { action: 'save', pack: 'fun', path: outsideFile }, ctx),
    err => err?.code === 'WORKSPACE_ACCESS_DENIED'
  );
  await assert.rejects(
    executeTool('manage_sticker_packs', { action: 'add', pack: 'fun', path: 'linked.webp' }, ctx),
    err => err?.code === 'WORKSPACE_SYMLINK_DENIED'
  );
  await assert.rejects(
    executeStandaloneBotTool('manage_sticker_packs', { action: 'save', pack: 'fun', path: outsideFile }, ctx),
    err => err?.code === 'WORKSPACE_ACCESS_DENIED'
  );
});

test('manage_tasks, manage_scheduled_task, and manage_whatsapp_modules handle null fields and coerce types properly', async t => {
  const { workspace, store } = await makeTempEnv(t);
  const ctx = { workspace, store, taskId: 'tools-mgmt', actorId: 'local-owner', actorRole: 'owner', conversationId: '120363000111222333@g.us' };

  const created = await executeTool('manage_tasks', { action: 'create', goal: 'Check task null handling', priority: null, scope: null }, ctx);
  const updatedPct = await executeTool('manage_tasks', { action: 'update', taskId: created.task.ref, progressPct: 65 }, ctx);
  assert.equal(updatedPct.task.progressPct, 65);

  // progressPct: null must NOT zero out existing progress
  const nulledUpdate = await executeTool('manage_tasks', { action: 'update', taskId: created.task.ref, progressPct: null, priority: null, note: 'still running' }, ctx);
  assert.equal(nulledUpdate.task.progressPct, 65);

  // manage_scheduled_task case-insensitive + null optional fields + pause without id rejected
  const schedProp = validateProposal({
    type: 'tool_call',
    tool: 'manage_scheduled_task',
    arguments: { action: 'CREATE', goal: 'Daily check', runAt: null, cronExpression: null, actionPayload: null }
  }, 't1', 1);
  assert.equal(schedProp.arguments.action, 'create');
  assert.equal('runAt' in schedProp.arguments, false);
  assert.throws(
    () => validateProposal({ type: 'tool_call', tool: 'manage_scheduled_task', arguments: { action: 'pause' } }, 't1', 1),
    err => err?.code === 'MODEL_PROPOSAL_INVALID'
  );

  // manage_whatsapp_modules: string boolean enabled="false", bypassReadMode, and update coercion in standalone
  const waEventRuntime = createWhatsAppEventRuntime({ store, modulesDir: join(workspace, 'wa-mods') });
  await waEventRuntime.startEnabled();
  const modCtx = { ...ctx, waEventRuntime };
  const mod = await executeStandaloneBotTool('manage_whatsapp_modules', {
    action: 'create',
    id: 'greet-mod',
    name: 'greet',
    enabled: 'false',
    bypassReadMode: 'true',
    code: `export function setup(c) { c.on('messages.upsert', async () => ({ handled: true })); }`
  }, modCtx);
  assert.equal(mod.enabled, false);
  assert.equal(mod.bypassReadMode, true);

  const updatedMod = await executeStandaloneBotTool('manage_whatsapp_modules', {
    action: 'update',
    id: mod.id,
    bypassReadMode: 'false',
    timeoutMs: '5000'
  }, modCtx);
  assert.equal(updatedMod.bypassReadMode, false);
  assert.equal(updatedMod.timeoutMs, 5000);

  await assert.rejects(
    executeStandaloneBotTool('manage_whatsapp_modules', { action: 'bogus_op', id: mod.id }, modCtx),
    err => err?.code === 'MODEL_PROPOSAL_INVALID'
  );
  await waEventRuntime.close();
});

test('manage_system_update, quick_action, memory, diagnose, capabilities, and whatsapp_operation handle nulls and aliases cleanly', async t => {
  const { workspace, store } = await makeTempEnv(t);
  let seenUpdateArgs = null;
  const updater = {
    getStatus: async () => ({ status: 'clean' }),
    checkForUpdates: async opts => { seenUpdateArgs = opts; return { upToDate: true, ...opts }; }
  };
  const ctx = { workspace, store, taskId: 'tools-misc', actorId: 'local-owner', actorRole: 'owner', conversationId: '15550001111@s.whatsapp.net', updater };

  // manage_system_update with null remote/branch must pass undefined (never string "null")
  const checkRes = await executeTool('manage_system_update', { action: 'check', remote: null, branch: null }, ctx);
  assert.equal(checkRes.upToDate, true);
  assert.equal(seenUpdateArgs.remote, undefined);
  assert.equal(seenUpdateArgs.branch, undefined);

  const statusDefault = await executeTool('manage_system_update', { action: null }, ctx);
  assert.equal(statusDefault.status, 'clean');

  // quick_action with action: null & params: null
  const qaList = await executeTool('quick_action', { action: null, params: null }, ctx);
  assert.equal(Array.isArray(qaList.actions), true);

  // save_memory / search_memory / delete_memory / search_episodes null handling & coercions
  const mem = await executeTool('save_memory', { key: 'pref.lang', value: 'English', scope: null, kind: null, importance: '5', pinned: 'true' }, ctx);
  assert.equal(mem.saved, true);
  assert.equal(mem.importance, 5);
  assert.equal(mem.pinned, true);

  await assert.rejects(
    async () => validateProposal({ type: 'tool_call', tool: 'search_episodes', arguments: { scope: 'global', query: 'x' } }, 't1', 1),
    err => err?.code === 'MODEL_PROPOSAL_INVALID'
  );
  const del = await executeStandaloneBotTool('delete_memory', { key: 'pref.lang', scope: null }, ctx);
  assert.equal(del.deleted, true);

  // manage_capabilities validates stringified JSON manifest & rejects bad actions
  assert.throws(
    () => validateProposal({ type: 'tool_call', tool: 'manage_capabilities', arguments: { action: 'bogus' } }, 't1', 1),
    err => err?.code === 'CAPABILITY_INVALID'
  );
  const capProp = validateProposal({
    type: 'tool_call',
    tool: 'manage_capabilities',
    arguments: { action: 'stage_tool', manifest: '{"name":"ping","command":"echo hi"}' }
  }, 't1', 1);
  assert.equal(capProp.arguments.manifest.name, 'ping');

  // whatsapp_operation strips null optional enums so discover/read ops succeed
  const waDisc = validateProposal({
    type: 'tool_call',
    tool: 'whatsapp_operation',
    arguments: { operation: 'discover', priority: null, mediaType: null, participantAction: undefined, limit: '10' }
  }, 't1', 1);
  assert.equal(waDisc.arguments.limit, 10);
  assert.equal('priority' in waDisc.arguments, false);

  // deterministicStandaloneToolCheck normalizes save_memory aliases before secret check
  const blockedMem = deterministicStandaloneToolCheck('save_memory', { key: 'token', value: 'password=123456' }, ctx);
  assert.equal(blockedMem.code, 'MEMORY_SECRET_DENIED');
});
