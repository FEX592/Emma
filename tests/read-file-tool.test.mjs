import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../apps/server/lib/store.mjs';
import { AgentRuntime, executeTool, validateProposal } from '../apps/agent/engine.mjs';
import { executeStandaloneBotTool } from '../apps/server/lib/standalone-tools.mjs';

const BASE_SETTINGS = {
  provider: 'openai',
  model: 'gpt-4o-mini',
  endpoint: 'https://api.openai.com/v1'
};

async function makeTempEnv(t) {
  const root = await mkdtemp(join(tmpdir(), 'emma-read-file-'));
  const home = join(root, 'home');
  const workspace = join(root, 'workspace');
  const repoRoot = join(root, 'repo');
  await mkdir(join(home, 'data'), { recursive: true });
  await mkdir(join(home, 'media', 'inbound'), { recursive: true });
  await mkdir(workspace, { recursive: true });
  await mkdir(repoRoot, { recursive: true });
  const store = await new Store(join(home, 'data', 'emma.sqlite')).open();
  t.after(async () => {
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  return { root, home, workspace, repoRoot, store };
}

test('read_file normalizes null bounds, string ints, offset/limit, path:line suffixes, and rejects invalid ranges', async t => {
  const { workspace, store } = await makeTempEnv(t);
  const lines = Array.from({ length: 240 }, (_, i) => `row-${i + 1}`);
  await writeFile(join(workspace, 'rows.txt'), lines.join('\n'));
  const ctx = { workspace, store, taskId: 'rf-norm', actorId: 'local-owner', actorRole: 'owner' };

  // null startLine/endLine must read entire file (>200 lines) rather than slicing 1..200
  const nullBounded = await executeTool('read_file', { path: 'rows.txt', startLine: null, endLine: null }, ctx);
  assert.deepEqual(Object.keys(nullBounded).sort(), ['content', 'path']);
  assert.equal(nullBounded.content.split('\n').length, 240);

  // String integers must coerce properly instead of silently resetting to line 1
  const strSlice = await executeTool('read_file', { path: 'rows.txt', startLine: '205', endLine: '207' }, ctx);
  assert.deepEqual(strSlice, {
    path: 'rows.txt',
    startLine: 205,
    endLine: 207,
    totalLines: 240,
    content: 'row-205\nrow-206\nrow-207'
  });

  // offset + limit + file_path normalization
  const offsetSlice = await executeTool('read_file', { file_path: 'rows.txt', offset: '10', limit: '3' }, ctx);
  assert.deepEqual(offsetSlice, {
    path: 'rows.txt',
    startLine: 10,
    endLine: 12,
    totalLines: 240,
    content: 'row-10\nrow-11\nrow-12'
  });

  // path:start-end suffix normalization
  const suffixSlice = await executeTool('read_file', { path: 'rows.txt:50-52' }, ctx);
  assert.deepEqual(suffixSlice, {
    path: 'rows.txt',
    startLine: 50,
    endLine: 52,
    totalLines: 240,
    content: 'row-50\nrow-51\nrow-52'
  });

  // Invalid bounds must reject explicitly
  await assert.rejects(
    () => executeTool('read_file', { path: 'rows.txt', startLine: 100, endLine: 50 }, ctx),
    err => err?.code === 'INPUT_INVALID' && /endLine must be greater than or equal to startLine/i.test(err.message)
  );
  await assert.rejects(
    () => executeTool('read_file', { path: 'rows.txt', startLine: 0 }, ctx),
    err => err?.code === 'INPUT_INVALID' && /positive integer/i.test(err.message)
  );
  assert.throws(
    () => validateProposal({ type: 'tool_call', tool: 'read_file', arguments: { path: 'rows.txt', startLine: 'abc' } }, 't', 's'),
    err => err?.code === 'MODEL_PROPOSAL_INVALID'
  );
});

test('read_file detects directories, binary files, EOF ranges, and streams >2MB sliced files', async t => {
  const { workspace, store } = await makeTempEnv(t);
  await mkdir(join(workspace, 'subdir'), { recursive: true });
  await writeFile(join(workspace, 'empty.txt'), '');
  await writeFile(join(workspace, 'short.txt'), 'a\nb\nc');
  await writeFile(join(workspace, 'img.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]));

  // Build a >2 MiB UTF-8 text file (~2.4 MB)
  const bigLine = 'log-entry-αβγ-0123456789-abcdefghijklmnopqrstuvwxyz\n';
  const bigChunk = bigLine.repeat(48_000); // ~2.5 MB, 48,001 lines
  await writeFile(join(workspace, 'huge.log'), bigChunk);

  const ctx = { workspace, store, taskId: 'rf-guards', actorId: 'local-owner', actorRole: 'owner' };

  await assert.rejects(
    () => executeTool('read_file', { path: 'subdir' }, ctx),
    err => err?.code === 'WORKSPACE_IS_DIRECTORY'
  );

  await assert.rejects(
    () => executeTool('read_file', { path: 'img.bin' }, ctx),
    err => err?.code === 'BINARY_FILE_UNSUPPORTED'
  );

  const eofEmpty = await executeTool('read_file', { path: 'empty.txt', startLine: 1, endLine: 20 }, ctx);
  assert.equal(eofEmpty.eof, true);
  assert.equal(eofEmpty.totalLines, 0);
  assert.equal(eofEmpty.content, '');

  const eofPastEnd = await executeTool('read_file', { path: 'short.txt', startLine: 25, endLine: 40 }, ctx);
  assert.equal(eofPastEnd.eof, true);
  assert.equal(eofPastEnd.endLine, 3);
  assert.equal(eofPastEnd.totalLines, 3);
  assert.equal(eofPastEnd.content, '');

  // Full unsliced >2 MiB file is rejected with guidance to pass startLine/endLine
  await assert.rejects(
    () => executeTool('read_file', { path: 'huge.log' }, ctx),
    err => err?.code === 'FILE_TOO_LARGE' && /startLine and endLine/i.test(err.message)
  );

  // Sliced read of >2 MiB file streams cleanly and returns accurate line range + totalLines
  const hugeSlice = await executeTool('read_file', { path: 'huge.log', startLine: 25_000, endLine: 25_002 }, ctx);
  assert.equal(hugeSlice.startLine, 25_000);
  assert.equal(hugeSlice.endLine, 25_002);
  assert.equal(hugeSlice.totalLines, 48_001);
  assert.equal(hugeSlice.content.split('\n').length, 3);
});

test('read_file supports tilde workspace paths, inbound media dir, and owner repoRoot fallback while blocking escapes', async t => {
  const { home, workspace, repoRoot, store } = await makeTempEnv(t);
  await writeFile(join(workspace, 'ws.txt'), 'from-workspace');
  await writeFile(join(home, 'media', 'inbound', 'att.txt'), 'from-inbound-media');
  await writeFile(join(home, 'private-outside.txt'), 'secret-home-file');
  await writeFile(join(repoRoot, 'repo-doc.md'), 'from-repo-root');

  const ownerCtx = {
    workspace,
    home,
    repoRoot,
    store,
    taskId: 'rf-roots',
    actorId: 'local-owner',
    actorRole: 'owner',
    env: { ...process.env, HOME: workspace }
  };

  // ~/ws.txt expands cleanly against HOME=workspace
  const tildeRead = await executeTool('read_file', { path: '~/ws.txt' }, ownerCtx);
  assert.deepEqual(tildeRead, { path: 'ws.txt', content: 'from-workspace' });

  // Inbound media attachment path inside home/media/inbound is readable
  const inboundRead = await executeTool('read_file', { path: join(home, 'media', 'inbound', 'att.txt') }, ownerCtx);
  assert.equal(inboundRead.content, 'from-inbound-media');

  // Non-media file outside workspace in home remains denied
  await assert.rejects(
    () => executeTool('read_file', { path: join(home, 'private-outside.txt') }, ownerCtx),
    { code: 'WORKSPACE_ACCESS_DENIED' }
  );

  // Relative traversal out of workspace remains denied
  await assert.rejects(
    () => executeTool('read_file', { path: '../home/media/inbound/att.txt' }, ownerCtx),
    { code: 'WORKSPACE_ACCESS_DENIED' }
  );

  // Owner can read repoRoot files by relative path when not in workspace
  const repoRead = await executeTool('read_file', { path: 'repo-doc.md' }, ownerCtx);
  assert.deepEqual(repoRead, { path: 'repo-doc.md', content: 'from-repo-root' });

  // Non-owner participant is denied read_file by role gate; owner without explicit repoRoot cannot read repoRoot
  await assert.rejects(
    () => executeTool('read_file', { path: 'repo-doc.md' }, { ...ownerCtx, actorId: 'whatsapp:15551112222', actorRole: 'participant' }),
    { code: 'ACCESS_DENIED' }
  );
  await assert.rejects(
    () => executeStandaloneBotTool('read_file', { path: 'repo-doc.md' }, { ...ownerCtx, actorId: 'whatsapp:15551112222', actorRole: 'participant' }),
    { code: 'ACCESS_DENIED' }
  );
  await assert.rejects(
    () => executeTool('read_file', { path: 'repo-doc.md' }, { ...ownerCtx, actorRole: undefined }),
    { code: 'WORKSPACE_NOT_FOUND' }
  );
  await assert.rejects(
    () => executeStandaloneBotTool('read_file', { path: 'repo-doc.md' }, { ...ownerCtx, repoRoot: undefined }),
    { code: 'WORKSPACE_NOT_FOUND' }
  );

  // Parity in executeStandaloneBotTool
  const stSlice = await executeStandaloneBotTool('read_file', { path: 'ws.txt', startLine: '1', endLine: '1' }, ownerCtx);
  assert.deepEqual(stSlice, { path: 'ws.txt', startLine: 1, endLine: 1, totalLines: 1, content: 'from-workspace' });
  const stRepo = await executeStandaloneBotTool('read_file', { path: 'repo-doc.md' }, ownerCtx);
  assert.deepEqual(stRepo, { path: 'repo-doc.md', content: 'from-repo-root' });
});

test('AgentRuntime keeps structured read_file metadata under prompt truncation and records line ranges in ledger', async t => {
  const { workspace, store } = await makeTempEnv(t);
  const longLines = Array.from({ length: 120 }, (_, i) => `L${i + 1}: ` + 'x'.repeat(80));
  await writeFile(join(workspace, 'big.txt'), longLines.join('\n'));

  let step = 0;
  let step2Prompt = '';
  let step3Prompt = '';
  const provider = {
    async complete(messages) {
      step += 1;
      if (step === 1) {
        return { type: 'tool_call', tool: 'read_file', arguments: { path: 'big.txt', startLine: 1, endLine: 50 } };
      }
      if (step === 2) {
        step2Prompt = String(messages?.[1]?.content || '');
        return { type: 'tool_call', tool: 'read_file', arguments: { path: 'big.txt', startLine: 51, endLine: 100 } };
      }
      step3Prompt = String(messages?.[1]?.content || '');
      return { type: 'final', text: 'Read lines 1-100 cleanly.' };
    }
  };

  const runtime = new AgentRuntime({ workspace, store, settings: BASE_SETTINGS, provider, rethinkActions: false });
  const task = store.createTask({ goal: 'Read big.txt in slices', actorId: 'local-owner', actorRole: 'owner', conversationId: 'local-dashboard' });
  const done = await runtime.run(task.id);
  assert.equal(done.status, 'completed');

  // Even when a slice > 3000 chars gets clipped, compactResult preserves structured metadata instead of { truncated: true, preview: "..." }
  assert.match(step2Prompt, /"path":"big\.txt","startLine":1,"endLine":50,"totalLines":120/);
  assert.ok(!step2Prompt.includes('{"truncated":true,"preview":'), 'read_file result must never be double-wrapped into raw preview JSON');

  // Compact ledger distinguishes each slice clearly
  assert.match(step3Prompt, /s1 read_file\(big\.txt:1-50\) -> ok \| L1-50\/120:/);
  assert.match(step3Prompt, /s2 read_file\(big\.txt:51-100\) -> ok \| L51-100\/120:/);
});
