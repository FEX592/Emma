import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { assertSafeExternalUrl, isPrivateOrLoopbackHost } from '../apps/resources/constants.mjs';
import { stripHtmlToText, parseLlmsTxt, extractMarkdownSections, extractCodeExamples, detectDeprecatedSignals, searchDocSections, detectInstalledProjectDeps } from '../apps/resources/docs-intel.mjs';
import { ResourceRegistry } from '../apps/resources/registry.mjs';
import { createNpmSourceAdapter, createPypiSourceAdapter, createCratesSourceAdapter, createPubDevSourceAdapter, createGoSourceAdapter, createMavenSourceAdapter, createGitHubSourceAdapter, fetchAndAnalyzeDoc } from '../apps/resources/sources.mjs';
import { evaluateResourceCandidate, createResourceManager } from '../apps/resources/manager.mjs';
import { executeTool, toolsFor } from '../apps/agent/engine.mjs';
import { runDiagnostics } from '../apps/server/lib/diagnostics.mjs';
import { createApp } from '../apps/server/server.mjs';

async function makeTempHome(prefix = 'emma-res-test-') {
  return mkdtemp(join(tmpdir(), prefix));
}

function makeMockFetch(handlers) {
  return async (url) => {
    const str = String(url);
    for (const [pattern, res] of handlers) {
      if (pattern.test(str)) {
        if (typeof res === 'function') return res(str);
        return new Response(typeof res.body === 'string' ? res.body : JSON.stringify(res.body), {
          status: res.status || 200,
          headers: res.headers || { 'content-type': 'application/json' }
        });
      }
    }
    return new Response('Not Found', { status: 404 });
  };
}

test('SSRF guards block loopback, RFC1918, metadata IPs, file://, credentials, and redirects to private hosts', async () => {
  assert.equal(isPrivateOrLoopbackHost('127.0.0.1'), true);
  assert.equal(isPrivateOrLoopbackHost('10.0.0.5'), true);
  assert.equal(isPrivateOrLoopbackHost('192.168.1.10'), true);
  assert.equal(isPrivateOrLoopbackHost('169.254.169.254'), true);
  assert.equal(isPrivateOrLoopbackHost('localhost'), true);
  assert.equal(isPrivateOrLoopbackHost('registry.npmjs.org'), false);

  for (const bad of ['http://127.0.0.1:3000/api', 'http://169.254.169.254/latest/meta-data', 'file:///etc/passwd', 'https://user:pass@example.com/doc']) {
    assert.throws(() => assertSafeExternalUrl(bad), { code: /^RESOURCE_URL_(?:BLOCKED|INVALID)$/ });
  }
  assert.equal(assertSafeExternalUrl('https://docs.example.com/llms.txt').hostname, 'docs.example.com');

  const redirectFetch = async () => new Response('', { status: 302, headers: { location: 'http://127.0.0.1/secret' } });
  await assert.rejects(fetchAndAnalyzeDoc('https://docs.example.com/start', { fetchImpl: redirectFetch }), /RESOURCE_URL_BLOCKED|Blocked|private|loopback/i);
});

test('docs-intel parses llms.txt, strips HTML, extracts sections/code, detects deprecation, and inspects project deps', async () => {
  const html = '<html><head><style>.x{}</style><script>alert(1)</script></head><body><h1>Docs Title</h1><p>Hello world</p></body></html>';
  const stripped = stripHtmlToText(html);
  assert.match(stripped, /Docs Title/);
  assert.match(stripped, /Hello world/);
  assert.doesNotMatch(stripped, /alert\(1\)/);

  const llms = '# Framework\n## Core\n- [Routing](https://docs.example.com/routing): App routing guide\n- [State](https://docs.example.com/state): State docs\n';
  const parsedLlms = parseLlmsTxt(llms);
  assert.equal(parsedLlms.links.length, 2);

  const md = '# Intro\nWelcome.\n## Auth Setup\nUse OAuth.\n```js\nconst ok = true;\n```\nNote: deprecated in v2.\n';
  const sections = extractMarkdownSections(md);
  assert.ok(sections.length >= 2);
  const examples = extractCodeExamples(md);
  assert.equal(examples.length, 1);
  assert.equal(examples[0].language, 'js');
  assert.ok(detectDeprecatedSignals(md).length > 0);
  const hits = searchDocSections(md, 'OAuth');
  assert.equal(hits.length, 1);

  const proj = await makeTempHome('emma-deps-');
  try {
    await writeFile(join(proj, 'package.json'), JSON.stringify({ dependencies: { 'lucide-react': '^0.400.0' } }));
    const deps = await detectInstalledProjectDeps(proj);
    assert.equal(deps.npmDependencies['lucide-react'], '^0.400.0');
  } finally {
    await rm(proj, { recursive: true, force: true });
  }
});

test('ResourceRegistry keeps metadata separate from skills/docs/cache and cleans expired cache', async () => {
  const home = await makeTempHome();
  try {
    const reg = new ResourceRegistry(join(home, 'resources'));
    await reg.open();
    await reg.upsert({ id: 'pkg:lucide', name: 'lucide-react', category: 'package', ecosystem: 'npm', description: 'Icon library', tags: ['icons', 'react'] });
    const hits = reg.search('icons', { category: 'package' });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].id, 'pkg:lucide');

    const artifact = await reg.saveSkillArtifact('my-skill', '# My Skill\nHelpful procedure');
    assert.ok(artifact.skillPath.includes('/skills/'));
    const integrity = await reg.integrityCheck();
    assert.equal(integrity.ok, true);
    const cleaned = await reg.cleanupExpiredCache();
    assert.equal(typeof cleaned.removed, 'number');
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('live ecosystem adapters parse responses cleanly with mock fetch', async () => {
  const fetchImpl = makeMockFetch([
    [/registry\.npmjs\.org\/-\/v1\/search/, { body: { objects: [{ package: { name: 'zod', version: '3.24.0', description: 'Schema validation', links: { homepage: 'https://zod.dev' } } }] } }],
    [/registry\.npmjs\.org\/zod\/latest$/, { body: { name: 'zod', version: '3.24.0', description: 'Schema validation', license: 'MIT', homepage: 'https://zod.dev' } }],
    [/pypi\.org\/pypi\/fastapi\/json/, { body: { info: { name: 'fastapi', version: '0.115.0', summary: 'Fast API framework', license: 'MIT', home_page: 'https://fastapi.tiangolo.com' } } }],
    [/crates\.io\/api\/v1\/crates\?/, { body: { crates: [{ id: 'serde', name: 'serde', max_stable_version: '1.0.210', description: 'Serialization' }] } }],
    [/pub\.dev\/api\/packages\/riverpod/, { body: { name: 'riverpod', latest: { version: '2.6.1', pubspec: { description: 'State management' } } } }],
    [/proxy\.golang\.org/, { body: { Version: 'v1.11.0', Time: '2025-01-01T00:00:00Z' } }],
    [/search\.maven\.org/, { body: { response: { docs: [{ g: 'org.junit.jupiter', a: 'junit-jupiter', latestVersion: '5.11.0' }] } } }],
    [/api\.github\.com\/search\/repositories/, { body: { items: [{ full_name: 'vercel/next.js', description: 'React Framework', html_url: 'https://github.com/vercel/next.js', stargazers_count: 100000, archived: false, license: { spdx_id: 'MIT' } }] } }]
  ]);

  const npm = await createNpmSourceAdapter({ fetchImpl }).inspect('zod');
  assert.equal(npm.latestVersion, '3.24.0');
  const pypi = await createPypiSourceAdapter({ fetchImpl }).inspect('fastapi');
  assert.equal(pypi.latestVersion, '0.115.0');
  const crates = await createCratesSourceAdapter({ fetchImpl }).search('serde');
  assert.equal(crates[0].name, 'serde');
  const pubdev = await createPubDevSourceAdapter({ fetchImpl }).search('riverpod');
  assert.equal(pubdev[0].name, 'riverpod');
  const goRes = await createGoSourceAdapter({ fetchImpl }).inspect('github.com/gin-gonic/gin');
  assert.equal(goRes.latestVersion, 'v1.11.0');
  const maven = await createMavenSourceAdapter({ fetchImpl }).search('junit');
  assert.equal(maven[0].name, 'org.junit.jupiter:junit-jupiter');
  const gh = await createGitHubSourceAdapter({ fetchImpl }).search('next.js');
  assert.equal(gh[0].name, 'vercel/next.js');
});

test('evaluateResourceCandidate reuses existing deps, avoids deprecated, and blocks offensive abuse patterns', () => {
  const blocked = evaluateResourceCandidate({ name: 'auto-keylogger', description: 'stealth keylogger tool' });
  assert.equal(blocked.recommendation, 'avoid');
  assert.match(blocked.reasons[0], /defensive/i);

  const deprecated = evaluateResourceCandidate({ name: 'old-lib', deprecated: true, deprecatedReason: 'Unmaintained' });
  assert.equal(deprecated.recommendation, 'avoid');

  const reuse = evaluateResourceCandidate(
    { name: 'lucide-react', ecosystem: 'npm', license: 'ISC' },
    { packageManager: 'npm', npmDependencies: { 'lucide-react': '^0.400.0' }, pythonDependencies: [], cargoDependencies: [] }
  );
  assert.equal(reuse.recommendation, 'reuse_existing');
  assert.equal(reuse.duplicate, true);
});

test('ResourceManager skill adoption, sandbox acquire with rollback, notification gating, and post-task review', async () => {
  const home = await makeTempHome();
  const notifications = [];
  let shouldFailInstall = false;
  const mockSandbox = {
    discover: async () => ({ host: { runtimes: { node: 'v22' }, packageManagers: ['npm'] }, environment: { flags: {} } }),
    createEnvironment: async ({ id }) => ({ id, backend: 'namespaces', workspace: join(home, 'ws', id) }),
    getEnvironment: () => null,
    installRuntime: async (_envId, { packages = [] } = {}) => {
      if (shouldFailInstall) return { exitCode: 1, stderr: 'network fail', stdout: '' };
      return { exitCode: 0, stdout: `installed ${packages.join(' ')}`, stderr: '' };
    },
    exec: async () => ({ exitCode: 0, stdout: 'clean', stderr: '' }),
    removeEnvironment: async () => ({ removed: true })
  };
  const mgr = createResourceManager({
    home: join(home, 'resources'),
    repoRoot: home,
    sandbox: mockSandbox,
    onNotify: (n) => notifications.push(n)
  });

  try {
    await mgr.init();
    const adopted = await mgr.adoptSkill({
      slug: 'ui-audit',
      name: 'UI Audit',
      markdown: '---\nname: UI Audit\ndescription: Check contrast and layout\n---\n# Steps\n1. Check hierarchy.',
      domain: 'frontend'
    });
    assert.equal(adopted.created, true);
    assert.equal((await mgr.listSkills()).length, 1);
    assert.equal(notifications.length, 1);

    // Sandbox acquire success
    const okAcq = await mgr.acquire({ ecosystem: 'npm', name: 'zod', version: '3.24.0' });
    assert.equal(okAcq.ok, true);
    assert.equal(okAcq.rolledBack, false);

    // Sandbox acquire failure triggers rollback (temp env created automatically)
    shouldFailInstall = true;
    const failAcq = await mgr.acquire({ ecosystem: 'npm', name: 'broken-pkg', version: '0.0.1' });
    assert.equal(failAcq.ok, false);
    assert.equal(failAcq.rolledBack, true);

    // Remove skill
    const removed = await mgr.removeSkill('ui-audit');
    assert.equal(removed.ok, true);
    assert.equal((await mgr.listSkills()).length, 0);

    // Defensive security check
    const sec = await mgr.securityCheck({ targetDir: home });
    assert.equal(typeof sec.ok, 'boolean');

    // Post-task review
    const review = await mgr.reviewTaskResources({
      task: { id: 't1', goal: 'Audit React UI' },
      traces: [{ event: 'tool.result', details: { tool: 'manage_resources', args: { action: 'inspect', url: 'https://react.dev/llms.txt' }, result: { ok: true } } }],
      persist: true
    });
    assert.ok(review.reusableCount >= 1);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('resources CLI smoke test, owner-only manage_resources, diagnostics, and /api/resources/*', async () => {
  const home = await makeTempHome();
  const resHome = join(home, 'res-cli');
  const cliOut = execFileSync(process.execPath, ['apps/resources/cli.mjs', 'status', '--home', resHome], { encoding: 'utf8' });
  const parsed = JSON.parse(cliOut);
  assert.equal(parsed.initialized, true);

  assert.equal(toolsFor('owner').some(t => t.name === 'manage_resources'), true);
  assert.equal(toolsFor('unknown-user').some(t => t.name === 'manage_resources'), false);
  assert.equal(toolsFor('unknown-user', { nonOwnerTools: 'full' }).some(t => t.name === 'manage_resources'), false);

  const app = await createApp({
    home: join(home, 'app'),
    agentRoot: join(home, 'workspace'),
    port: 0,
    authRequired: true,
    dashboardToken: 'dash-res-token',
    adapter: { kind: 'baileys', liveIntegration: true, state: () => ({ state: 'unpaired', registered: false }), initialize: async () => {}, shutdown: async () => {} }
  });
  try {
    const ownerRes = await executeTool('manage_resources', { action: 'status' }, { actorRole: 'owner', resources: app.resources });
    assert.equal(ownerRes.initialized, true);
    await assert.rejects(
      executeTool('manage_resources', { action: 'status' }, { actorRole: 'participant', resources: app.resources }),
      { code: 'ACCESS_DENIED' }
    );

    const diag = await runDiagnostics({ scope: 'resources' }, { resources: app.resources });
    assert.equal(diag.available, true);

    await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
    const addr = app.server.address();
    const base = `http://127.0.0.1:${addr.port}`;

    assert.equal((await fetch(`${base}/api/resources`)).status, 401);

    const login = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ token: 'dash-res-token' })
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const headers = { cookie, origin: base, 'content-type': 'application/json' };

    const discoverRes = await fetch(`${base}/api/resources/discover?q=tailwind`, { headers });
    assert.equal(discoverRes.status, 200);
    const discoverData = await discoverRes.json();
    assert.ok(Array.isArray(discoverData.results));

    const adoptRes = await fetch(`${base}/api/resources/skills/adopt`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ slug: 'api-skill', name: 'API Skill', markdown: '# API Skill\nStep 1: validate inputs.\nStep 2: verify auth.', domain: 'backend' })
    });
    assert.equal(adoptRes.status, 201);

    const skillsRes = await fetch(`${base}/api/resources/skills`, { headers });
    assert.equal(skillsRes.status, 200);
    const skillsData = await skillsRes.json();
    assert.ok(skillsData.skills.some(s => s.id.includes('api-skill')));

    const delRes = await fetch(`${base}/api/resources/skills/api-skill`, { method: 'DELETE', headers });
    assert.equal(delRes.status, 200);
  } finally {
    await app.close();
    await rm(home, { recursive: true, force: true });
  }
});
