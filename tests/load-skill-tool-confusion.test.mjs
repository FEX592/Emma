import test from 'node:test';
import assert from 'node:assert/strict';
import { executeTool, toolsFor } from '../apps/agent/engine.mjs';

test('load_skill loads root index_tools.md with or without .md extension', async () => {
  const withExt = await executeTool('load_skill', { name: 'index_tools.md' }, { actorRole: 'owner' });
  assert.equal(withExt.name, 'index_tools.md');
  assert.ok(withExt.content.includes('manage_whatsapp_triggers'));

  const noExt = await executeTool('load_skill', { name: 'index_tools' }, { actorRole: 'owner' });
  assert.equal(noExt.name, 'index_tools.md');
  assert.ok(noExt.content.length > 0);
});

test('load_skill redirects owners cleanly when a callable tool name is passed instead of a doc path', async () => {
  await assert.rejects(
    () => executeTool('load_skill', { name: 'manage_whatsapp_triggers' }, { actorRole: 'owner' }),
    err => {
      assert.equal(err.code, 'SKILL_PATH_INVALID');
      assert.match(err.message, /callable tool/i);
      assert.match(err.message, /Call "manage_whatsapp_triggers" directly/i);
      assert.match(err.message, /required args: action/i);
      assert.match(err.message, /index_tools\.md/i);
      return true;
    }
  );
});

test('load_skill does not leak privileged tool schemas to non-owners and keeps path restrictions strict', async () => {
  const chatStore = {
    getSetting: key => (key === 'whatsapp.chatAccess' ? { nonOwnerTools: 'chat' } : null)
  };
  await assert.rejects(
    () => executeTool('load_skill', { name: 'manage_whatsapp_triggers' }, { actorRole: 'participant', store: chatStore }),
    err => {
      assert.equal(err.code, 'SKILL_PATH_INVALID');
      assert.doesNotMatch(err.message, /required args/i);
      assert.doesNotMatch(err.message, /Call "manage_whatsapp_triggers" directly/i);
      return true;
    }
  );

  await assert.rejects(
    () => executeTool('load_skill', { name: '../package.json' }, { actorRole: 'owner' }),
    err => err.code === 'SKILL_PATH_INVALID'
  );

  await assert.rejects(
    () => executeTool('load_skill', { name: 'README.md' }, { actorRole: 'owner' }),
    err => err.code === 'SKILL_PATH_INVALID'
  );
});

test('LOAD_SKILL_TOOL schema explicitly clarifies not to pass callable tool names', () => {
  const ownerTools = toolsFor('owner');
  const loadSkill = ownerTools.find(t => t.name === 'load_skill');
  assert.ok(loadSkill);
  assert.match(loadSkill.description, /index_tools\.md/i);
  assert.match(loadSkill.description, /NEVER pass callable tool names/i);
});
