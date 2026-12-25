import test from 'node:test';
import assert from 'node:assert';
import { Store } from '../apps/server/lib/store.mjs';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

test('memory enhancement and cross-chat/group recall with synchronous execution', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'emma-memory-test-'));
  const dbPath = path.join(tmpDir, 'test.db');
  const store = new Store(dbPath);
  await store.open();

  // 1. Save memories across different scopes (actor, chat, global)
  store.saveMemory('owner-1', 'pref.theme', 'Prefers dark mode and concise tone', {
    kind: 'preference',
    importance: 4,
    pinned: true,
    scope: 'actor'
  });

  store.saveMemory('owner-1', 'group.project', 'Discussing Project Alpha roadmap in group chat', {
    kind: 'project',
    importance: 3,
    scope: 'chat',
    conversationId: 'group-123@g.us'
  });

  store.saveMemory('owner-1', 'rule.safety', 'Never share passwords or secrets', {
    kind: 'rule',
    importance: 5,
    pinned: true,
    scope: 'global'
  });

  // 2. Test synchronous search across specific conversation vs all chats/groups
  const chatMemories = store.searchMemorySync('owner-1', 'alpha', {
    conversationId: 'group-123@g.us',
    scope: 'chat'
  });
  assert.strictEqual(chatMemories.length, 1);
  assert.strictEqual(chatMemories[0].key, 'group.project');

  // 3. Test searching across all chats and groups with scope: 'all'
  const allMemories = store.searchMemorySync('owner-1', '', {
    scope: 'all'
  });
  assert.ok(allMemories.length >= 3);

  // 4. Test memory context generation synchronously
  const context = store.memoryContextSync({
    actorId: 'owner-1',
    conversationId: 'group-123@g.us',
    goal: 'dark mode project'
  });
  assert.ok(Array.isArray(context));
  assert.ok(context.some(m => m.key === 'pref.theme' || m.key === 'group.project'));

  // 5. Test deletion
  const deleted = store.deleteMemorySync('owner-1', 'group.project', {
    scope: 'chat',
    conversationId: 'group-123@g.us'
  });
  assert.strictEqual(deleted, true);

  const remainingChat = store.searchMemorySync('owner-1', 'project', {
    conversationId: 'group-123@g.us',
    scope: 'chat'
  });
  assert.strictEqual(remainingChat.length, 0);

  // Cleanup
  store.db?.close?.();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});
