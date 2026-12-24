import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { sanitizeChildEnv, resolveShell, isAllowedHost } from '../apps/server/lib/security.mjs';
import { validateChatAccess } from '../apps/server/lib/settings.mjs';
import { computeParallelProfile } from '../apps/server/lib/hardware-parallel.mjs';
import { guardOutboundText, scrubRawWhatsAppIds, stripRedundantQuotedMention, stripRoboticFiller, EMMA_CORE_TOOLS } from '../apps/agent/outbound-guard.mjs';
import { toolsFor, executeTool, runtimeTriageSystemPrompt, OpenAIProvider } from '../apps/agent/engine.mjs';

test('stripRoboticFiller trims AI boilerplate without fixed length caps and keeps code blocks intact', () => {
  assert.equal(
    stripRoboticFiller("Certainly! Yeah, it's fixed. Let me know if you need anything else!"),
    "Yeah, it's fixed."
  );
  assert.equal(
    guardOutboundText("Great question! The service restarted on port 3000. Hope that helps!").text,
    'The service restarted on port 3000.'
  );
  assert.equal(stripRoboticFiller('Of course!'), 'Of course!');
  const withCode = 'Certainly! Here is the fix:\n```js\nconst x = 1;\n```\nHope that helps!';
  assert.equal(stripRoboticFiller(withCode), withCode);
  const detailed = 'The login failed because the token expired after 15 minutes. Refreshing it calls /api/auth/refresh, stores the new token in memory, and retries the original request once.';
  assert.equal(stripRoboticFiller(detailed), detailed);

  const triagePrompt = runtimeTriageSystemPrompt(process.cwd());
  assert.match(triagePrompt, /feminine autonomous agent/i);
  assert.match(triagePrompt, /English-dub anime heroine/i);
  assert.match(triagePrompt, /completely human/i);
  assert.match(triagePrompt, /NO fixed length cap/i);
});

test('stripRedundantQuotedMention removes solo redundant @Sender tags and keeps multi-person tags', () => {
  const solo = stripRedundantQuotedMention({
    text: "@FEX I'm done with the build.",
    mentions: ['FEX'],
    quotedSenderName: 'FEX',
    quotedSenderId: 'whatsapp:2348011112222'
  });
  assert.equal(solo.text, "FEX I'm done with the build.");
  assert.deepEqual(solo.mentions, []);
  assert.equal(solo.stripped, true);

  const lowercase = stripRedundantQuotedMention({
    text: '@fex am done with it',
    mentions: [],
    quotedSenderName: 'FEX'
  });
  assert.equal(lowercase.text, 'fex am done with it');
  assert.deepEqual(lowercase.mentions, []);
  assert.equal(lowercase.stripped, true);

  const multi = stripRedundantQuotedMention({
    text: "@Jed, tell @FEX it's live.",
    mentions: ['Jed', 'FEX'],
    quotedSenderName: 'FEX'
  });
  assert.equal(multi.text, "@Jed, tell @FEX it's live.");
  assert.deepEqual(multi.mentions, ['Jed', 'FEX']);
  assert.equal(multi.stripped, false);

  const multiInlineOnly = stripRedundantQuotedMention({
    text: "Check with @Jed and tell @FEX it's ready.",
    mentions: [],
    quotedSenderName: 'FEX'
  });
  assert.equal(multiInlineOnly.text, "Check with @Jed and tell @FEX it's ready.");
  assert.equal(multiInlineOnly.stripped, false);

  const safeBoundaries = stripRedundantQuotedMention({
    text: 'Email me@fex.com or ping @fexdev',
    mentions: [],
    quotedSenderName: 'FEX'
  });
  assert.equal(safeBoundaries.text, 'Email me@fex.com or ping @fexdev');
  assert.equal(safeBoundaries.stripped, false);

  const triage = runtimeTriageSystemPrompt(resolve('.'));
  assert.match(triage, /no fixed length cap/i);
  assert.match(triage, /plain name instead of a redundant @Sender tag/i);
});

test('sanitizeChildEnv strips API keys, tokens, and secrets for all roles', () => {
  const safe = sanitizeChildEnv({
    PATH: '/usr/bin:/bin',
    HOME: '/home/test',
    EMMA_CPU_CORES: '4',
    OPENAI_API_KEY: 'sk-test-1',
    ANTHROPIC_API_KEY: 'sk-ant-test-2',
    CUSTOM_API_KEY: 'custom-3',
    NVIDIA_API_KEY: 'nvapi-4',
    TTS_API_KEY: 'tts-5',
    GEMINI_API_KEY: 'gem-6',
    EMMA_DASHBOARD_TOKEN: 'dash-7',
    MY_SERVICE_SECRET: 'sec-8',
    MY_AUTH_TOKEN: 'tok-9',
    DB_PASSWORD: 'pw-10'
  });
  assert.equal(safe.PATH, '/usr/bin:/bin');
  assert.equal(safe.HOME, '/home/test');
  assert.equal(safe.EMMA_CPU_CORES, '4');
  for (const key of [
    'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'CUSTOM_API_KEY', 'NVIDIA_API_KEY',
    'TTS_API_KEY', 'GEMINI_API_KEY', 'EMMA_DASHBOARD_TOKEN', 'MY_SERVICE_SECRET',
    'MY_AUTH_TOKEN', 'DB_PASSWORD'
  ]) {
    assert.equal(key in safe, false, `${key} must be stripped`);
  }
});

test('resolveShell returns a valid shell dynamically', () => {
  const sh = resolveShell(process.env);
  assert.ok(typeof sh === 'string' && sh.length > 0);
  const fallback = resolveShell({ SHELL: '/nonexistent/missing-shell-xyz' });
  assert.ok(['/bin/sh', '/usr/bin/sh', 'sh'].includes(fallback));
});

test('isAllowedHost blocks DNS rebinding hosts when remote access is off', () => {
  assert.equal(isAllowedHost('127.0.0.1:3000', { bindHost: '127.0.0.1', allowRemote: false }), true);
  assert.equal(isAllowedHost('localhost:3000', { bindHost: '127.0.0.1', allowRemote: false }), true);
  assert.equal(isAllowedHost('[::1]:3000', { bindHost: '::1', allowRemote: false }), true);
  assert.equal(isAllowedHost('evil.example:3000', { bindHost: '127.0.0.1', allowRemote: false }), false);
  assert.equal(isAllowedHost('127.0.0.1.evil.com', { bindHost: '127.0.0.1', allowRemote: false }), false);
  assert.equal(isAllowedHost('', { bindHost: '127.0.0.1', allowRemote: false }), false);
  assert.equal(isAllowedHost('emma.internal:3000', { bindHost: '127.0.0.1', allowRemote: false, trustedHosts: ['emma.internal'] }), true);
  assert.equal(isAllowedHost('any.example:3000', { bindHost: '0.0.0.0', allowRemote: true }), true);
});

test('non-owners get zero tools by default and never get file, shell, or Python tools even with legacy nonOwnerTools=full', () => {
  assert.equal(validateChatAccess({ nonOwnerTools: 'full' }).nonOwnerTools, 'owners_only');
  for (const role of ['unknown-user', 'participant', 'guest']) {
    assert.deepEqual(toolsFor(role), []);
    assert.deepEqual(toolsFor(role, { nonOwnerTools: 'full' }), []);
    const names = toolsFor(role, { nonOwnerTools: 'chat' }).map(t => t.name);
    assert.deepEqual(names, ['save_memory', 'search_memory', 'delete_memory', 'search_episodes', 'load_skill']);
    assert.equal(names.includes('run_command'), false);
    assert.equal(names.includes('run_python'), false);
    assert.equal(names.includes('read_file'), false);
    assert.equal(names.includes('write_file'), false);
  }
  const ownerNames = toolsFor('owner').map(t => t.name);
  assert.equal(ownerNames.includes('run_command'), true);
  assert.equal(ownerNames.includes('load_skill'), true);
  assert.equal(EMMA_CORE_TOOLS.has('load_skill'), true);
});

test('load_skill serves safe docs on demand and blocks path traversal', async () => {
  await assert.rejects(
    executeTool('load_skill', { name: 'skills/index.md' }, {
      workspace: resolve('.'),
      actorRole: 'participant',
      taskId: 'audit-skill-denied'
    }),
    /not allowed/i
  );

  const chatToolsStore = {
    getSetting: (key) => (key === 'whatsapp.chatAccess' ? { nonOwnerTools: 'chat' } : null)
  };
  const res = await executeTool('load_skill', { name: 'skills/index.md' }, {
    workspace: resolve('.'),
    actorRole: 'participant',
    store: chatToolsStore,
    taskId: 'audit-skill-1'
  });
  assert.equal(typeof res.content, 'string');
  assert.ok(res.content.length > 50);

  await assert.rejects(
    executeTool('load_skill', { name: 'skills/../../package.json' }, {
      workspace: resolve('.'),
      actorRole: 'participant',
      store: chatToolsStore,
      taskId: 'audit-skill-2'
    })
  );
  await assert.rejects(
    executeTool('load_skill', { name: '../../etc/passwd' }, {
      workspace: resolve('.'),
      actorRole: 'participant',
      store: chatToolsStore,
      taskId: 'audit-skill-3'
    })
  );
});

test('OpenAIProvider drops only rejected params and never silently drops tools on unrelated 400s', async () => {
  const originalFetch = globalThis.fetch;
  const originalKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'sk-test-audit-key';
  const bodies = [];
  let attempt = 0;
  globalThis.fetch = async (_url, init) => {
    attempt += 1;
    const body = JSON.parse(init.body);
    bodies.push(body);
    if (attempt === 1) {
      return new Response(JSON.stringify({ error: { message: 'Unsupported parameter: reasoning_effort is not supported by this model.' } }), { status: 400, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: '{"type":"final","text":"ok"}' } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const provider = new OpenAIProvider({
      settings: { provider: 'openai', model: 'audit-no-reasoning-model', endpoint: 'https://api.openai.com/v1', requestTimeoutMs: 5000, maxRetries: 0 }
    });
    const tools = [{ name: 'search_memory', description: 'Search memory', parameters: { type: 'object', properties: {} } }];
    const out = await provider.complete([{ role: 'user', content: 'hi' }], tools);
    assert.equal(out.type, 'final');
    assert.equal(attempt, 2);
    assert.ok(Array.isArray(bodies[1].tools) && bodies[1].tools.length === 1, 'tools must be preserved on retry');
    assert.equal('reasoning_effort' in bodies[1], false, 'rejected reasoning_effort must be removed');

    // Second call uses cached capability and skips reasoning_effort immediately
    await provider.complete([{ role: 'user', content: 'second' }], tools);
    assert.equal('reasoning_effort' in bodies[2], false, 'cached model caps must omit reasoning_effort');
    assert.ok(Array.isArray(bodies[2].tools) && bodies[2].tools.length === 1);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = originalKey;
  }
});

test('OpenAIProvider does not strip tools on context length errors', async () => {
  const originalFetch = globalThis.fetch;
  const originalKey = process.env.CUSTOM_API_KEY;
  process.env.CUSTOM_API_KEY = 'custom-test-audit-key';
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response(JSON.stringify({ error: { message: 'This model context length exceeded maximum tokens.' } }), { status: 400, headers: { 'content-type': 'application/json' } });
  };
  try {
    const provider = new OpenAIProvider({
      settings: { provider: 'custom', model: 'audit-ctx-model', endpoint: 'https://example.invalid/v1', requestTimeoutMs: 5000, maxRetries: 0 }
    });
    const tools = [{ name: 'search_memory', description: 'Search memory', parameters: { type: 'object', properties: {} } }];
    await assert.rejects(provider.complete([{ role: 'user', content: 'big' }], tools));
    assert.equal(calls, 1, 'must fail directly instead of retrying without tools on context length exceeded');
  } finally {
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.CUSTOM_API_KEY;
    else process.env.CUSTOM_API_KEY = originalKey;
  }
});

test('runtimeTriageSystemPrompt stays compact and guardOutboundText scrubs raw WhatsApp JIDs', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-audit-prompt-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const prompt = runtimeTriageSystemPrompt(home);
  assert.ok(prompt.length < 12000, `Expected compact triage prompt (<12K chars), got ${prompt.length}`);
  assert.equal(
    scrubRawWhatsAppIds('Ping 15551234567:12@s.whatsapp.net or 99887766@lid in 120363025246125486@g.us'),
    'Ping +15551234567 or that contact in that group'
  );
  const guarded = guardOutboundText('Reached 15551234567@s.whatsapp.net successfully.');
  assert.equal(guarded.ok, true);
  assert.equal(guarded.text, 'Reached +15551234567 successfully.');
});

test('computeParallelProfile scales concurrent per-chat turns and throttles under critical pressure', () => {
  const healthy = computeParallelProfile({
    cpu: { cores: 16, arch: 'x64', load1: 0.1, loadPerCore: 0.01 },
    memory: { totalBytes: 16 * 1024 ** 3, freeBytes: 12 * 1024 ** 3, availableBytes: 12 * 1024 ** 3, usedRatio: 0.25 },
    disk: { unknown: false, freeBytes: 50 * 1024 ** 3, totalBytes: 100 * 1024 ** 3, usedRatio: 0.5 },
    gpu: { available: false },
    eventLoopLagMs: 1
  });
  assert.ok(healthy.inboundPerChat >= 2, 'healthy hardware processes multiple messages per chat concurrently');
  assert.ok(healthy.inboundTotal >= healthy.inboundPerChat, 'total inbound capacity covers per-chat concurrency');

  const critical = computeParallelProfile({
    cpu: { cores: 2, arch: 'x64', load1: 4.5, loadPerCore: 2.25 },
    memory: { totalBytes: 512 * 1024 ** 2, freeBytes: 24 * 1024 ** 2, availableBytes: 24 * 1024 ** 2, usedRatio: 0.95 },
    disk: { unknown: false, freeBytes: 100 * 1024 ** 2, totalBytes: 10 * 1024 ** 3, usedRatio: 0.99 },
    gpu: { available: false },
    eventLoopLagMs: 250
  });
  assert.equal(critical.inboundPerChat, 1);
});

test('WhatsApp screenshots are removed and doctor script runs cleanly offline', () => {
  assert.equal(existsSync(resolve('public/assets/aistudio/Screenshot_2026-12-03-11-38-08-403_com.whatsapp_d876b2b9.jpg')), false);
  assert.equal(existsSync(resolve('public/assets/aistudio/Screenshot_2026-12-04-07-13-06-740_com.whatsapp_1b4c7bd1.jpg')), false);
  const out = execFileSync('node', ['scripts/doctor.mjs'], {
    encoding: 'utf8',
    env: { ...process.env, EMMA_DOCTOR_OFFLINE: '1' }
  });
  assert.match(out, /\[OK  \] Node\.js:/);
  assert.match(out, /\[OK  \] SQLite/);
});
