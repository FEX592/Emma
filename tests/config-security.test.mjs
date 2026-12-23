import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { redact, safeError } from '../apps/server/lib/security.mjs';
import { validateSettings, recoverStoredSettings, DEFAULT_SETTINGS } from '../apps/server/lib/settings.mjs';
import { setSecret, unsetSecret, secretStatuses, loadPrivateEnv } from '../apps/server/lib/env.mjs';

test('settings accept valid provider metadata and reject invalid/credentialed URLs', () => {
  assert.deepEqual(validateSettings({ ...DEFAULT_SETTINGS, model:'model-v1' }).model,'model-v1');
  assert.throws(() => validateSettings({ ...DEFAULT_SETTINGS, maxRetries:9 }), /Retry count/);
  assert.throws(() => validateSettings({ ...DEFAULT_SETTINGS, endpoint:'https://user:pass@example.org/v1' }), /no credentials/);
  assert.throws(() => validateSettings({ ...DEFAULT_SETTINGS, provider:'unknown' }), /implemented provider/);
  assert.throws(() => validateSettings({ ...DEFAULT_SETTINGS, provider:'google' }), /implemented provider/);
});

test('removed persisted providers recover to safe defaults without weakening write validation', () => {
  assert.deepEqual(recoverStoredSettings({ provider:'google', model:'gemini-pro' }), { settings:DEFAULT_SETTINGS, recovered:true });
  assert.deepEqual(recoverStoredSettings({ provider:'nvidia', model:'old-model' }), { settings:DEFAULT_SETTINGS, recovered:true });
  assert.deepEqual(recoverStoredSettings({ ...DEFAULT_SETTINGS }), { settings:DEFAULT_SETTINGS, recovered:false });
  assert.throws(() => validateSettings({ ...DEFAULT_SETTINGS, provider:'google' }), /implemented provider/);
});

test('redaction strips keys, bearer tokens, pairing codes and returns safe retry metadata', () => {
  const providerToken = 'sk' + '-ant-' + 'abcdefghijkl';
  const sample = `api_key=abcdefghi Bearer abcdefghijkl ${providerToken} 123456-789012`;
  assert.doesNotMatch(redact(sample), /abcdefghi|abcdefghijkl|123456-789012/);
  assert.equal(safeError(Object.assign(new Error('offline'),{code:'NETWORK_TIMEOUT'})).retryable,true);
  assert.equal(safeError(Object.assign(new Error('bad input'),{code:'INVALID_SCHEMA'})).retryable,false);
});

test('secret write and removal are allowlisted, masked by status, and private on disk', async t => {
  const home = await mkdtemp(join(tmpdir(),'emma-env-')); const file=join(home,'.env');
  const original = process.env.OPENAI_API_KEY;
  t.after(async () => { if (original === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = original; await rm(home,{recursive:true,force:true}); });
  const secret='test "quoted" slash\\value';
  await setSecret(file,'OPENAI_API_KEY',secret);
  const contents=await readFile(file,'utf8');
  assert.match(contents,/OPENAI_API_KEY/);
  assert.equal(secretStatuses().find(x=>x.name==='OPENAI_API_KEY').configured,true);
  delete process.env.OPENAI_API_KEY;
  await loadPrivateEnv(file);
  assert.equal(process.env.OPENAI_API_KEY,secret);
  const mode=(await stat(file)).mode & 0o777;
  assert.equal(mode,0o600);
  await assert.rejects(setSecret(file,'PATH','bad'),{code:'ENV_KEY_NOT_ALLOWED'});
  await assert.rejects(setSecret(file,'OPENAI_API_KEY','bad\nSECOND=leak'),{code:'ENV_VALUE_INVALID'});
  await unsetSecret(file,'OPENAI_API_KEY');
  assert.doesNotMatch(await readFile(file,'utf8'),/OPENAI_API_KEY/);
  assert.equal(secretStatuses().find(x=>x.name==='OPENAI_API_KEY').configured,false);
  assert.equal((await stat(file)).mode & 0o777,0o600);
  await assert.rejects(unsetSecret(file,'PATH'),{code:'ENV_KEY_NOT_ALLOWED'});
});

test('chat access validator normalizes numbers, accepts modern @g.us group IDs, and rejects invalid policies', async () => {
  const { validateChatAccess, DEFAULT_CHAT_ACCESS } = await import('../apps/server/lib/settings.mjs');
  assert.deepEqual(validateChatAccess({}), DEFAULT_CHAT_ACCESS);
  assert.equal(DEFAULT_CHAT_ACCESS.dmPolicy, 'owners_only');
  assert.equal(DEFAULT_CHAT_ACCESS.groupPolicy, 'disabled');
  assert.equal(DEFAULT_CHAT_ACCESS.groupTagging.mode, 'owners_only');
  assert.equal(DEFAULT_CHAT_ACCESS.nonOwnerTools, 'owners_only');
  const valid = validateChatAccess({
    dmPolicy: 'allowlist',
    groupPolicy: 'allowlist',
    nonOwnerTools: 'full',
    groupTagging: { mode: 'allowlist', numbers: ['+15551234567'] },
    directNumbers: ['+15551234567', '15551234567'],
    groupJids: ['120363025246125486@g.us', '123-456@g.us']
  });
  assert.equal(valid.nonOwnerTools, 'owners_only');
  assert.equal(validateChatAccess({ nonOwnerTools: 'chat' }).nonOwnerTools, 'chat');
  assert.deepEqual(valid.directNumbers, ['15551234567']);
  assert.deepEqual(valid.groupTagging, { mode: 'allowlist', numbers: ['15551234567'] });
  assert.deepEqual(valid.groupJids, ['120363025246125486@g.us', '123-456@g.us']);
  assert.throws(() => validateChatAccess({ dmPolicy: 'invalid' }), /dmPolicy/);
  assert.throws(() => validateChatAccess({ groupJids: ['not-a-group'] }), /Invalid group JID/);
});

test('chat policy supports scoped custom rules and per-group reading-mode overrides', async () => {
  const { validateChatAccess, policyForConversation } = await import('../apps/server/lib/settings.mjs');
  const group = '120363025246125486@g.us';
  const other = '120363025246125487@g.us';
  const policy = validateChatAccess({
    groupReadMode: 'tagged_only',
    groupTagging: { mode: 'owners_only', numbers: [] },
    chatOverrides: { [group]: { groupReadMode: 'continuous', groupTagging: { mode: 'allowlist', numbers: ['+15557654321'] } } },
    customPolicies: { global: 'Keep replies direct.', chats: { [group]: 'Use a warmer tone here.', [other]: 'Do not reveal these private notes.' } }
  });
  assert.equal(policyForConversation(policy, group).groupReadMode, 'continuous');
  assert.deepEqual(policyForConversation(policy, group).groupTagging, { mode: 'allowlist', numbers: ['15557654321'] });
  assert.deepEqual(policyForConversation(policy, other).groupTagging, { mode: 'owners_only', numbers: [] });
  assert.deepEqual(policyForConversation(policy, group).customPolicies, { global: 'Keep replies direct.', chat: 'Use a warmer tone here.' });
  assert.deepEqual(policyForConversation(policy, '15551234567@s.whatsapp.net').customPolicies, { global: 'Keep replies direct.', chat: '' });
  assert.throws(() => validateChatAccess({ chatOverrides: { [group]: { nonOwnerTools: 'full' } } }), /Unsupported per-chat setting/);
  assert.throws(() => validateChatAccess({ groupTagging: { mode: 'some_contacts', numbers: [] } }), /groupTagging.mode/);
  assert.throws(() => validateChatAccess({ customPolicies: { chats: { 'not-a-jid': 'rule' } } }), /phone or group JIDs/);
  assert.throws(() => validateChatAccess({ customPolicies: { global: 'x'.repeat(3001) } }), /3,000 characters/);
});
