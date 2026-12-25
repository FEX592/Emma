import { readFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  RESOURCE_VERSION,
  VALID_ECOSYSTEMS,
  assertSafeExternalUrl,
  makeResourceError,
  normalizeSlug,
  resolveResourcesHome,
  sanitizePackageName,
  sanitizeVersionSpec
} from './constants.mjs';
import { ResourceRegistry } from './registry.mjs';
import { GITHUB_SKILL_REPOSITORIES, SKILL_DIRECTORIES, searchSeedDirectory } from './seed-sources.mjs';
import { createDefaultSources, fetchAndAnalyzeDoc, parseSkillFrontmatter, scanLocalSkills } from './sources.mjs';
import { detectInstalledProjectDeps } from './docs-intel.mjs';
import {
  adaptExternalSkill,
  evaluateSkillSecurity,
  fetchSkillBundle,
  inspectRepository,
  runVercelSkillsCli,
  searchSkillFiles,
  searchSkillRepositories,
  selectiveGitCloneSkill
} from './skill-repos.mjs';

const OFFENSIVE_ABUSE_RE = /\b(?:ransomware|keylogger|rat-builder|credential-harvester|ddos-tool|botnet|reverse-shell-kit)\b/i;

export function evaluateResourceCandidate(candidate = {}, projectDeps = null) {
  const reasons = [];
  const warnings = [];
  let recommendation = 'evaluate';

  if (!candidate || typeof candidate !== 'object') {
    return { recommendation: 'avoid', reasons: ['Invalid candidate metadata.'], warnings: [] };
  }

  const hay = `${candidate.name || ''} ${candidate.description || ''} ${(candidate.tags || []).join(' ')}`;
  if (OFFENSIVE_ABUSE_RE.test(hay)) {
    return {
      recommendation: 'avoid',
      reasons: ['Blocked by defensive security policy (matches disallowed offensive abuse pattern).'],
      warnings: ['Resource intelligence only supports authorized defensive security, auditing, and remediation.']
    };
  }

  if (candidate.deprecated || candidate.maintenanceStatus === 'abandoned') {
    warnings.push(candidate.deprecatedReason || 'Resource is marked deprecated or archived/abandoned.');
    recommendation = 'avoid';
  } else if (candidate.maintenanceStatus === 'stale') {
    warnings.push('No recent releases/commits observed; verify maintenance before adopting.');
  }

  if (candidate.category === 'reference' || candidate.category === 'template' || candidate.category === 'documentation') {
    recommendation = 'reference_only';
    reasons.push('Reference/template/documentation resource — inspect and adapt selectively rather than installing as a blind dependency.');
  }

  const pkgName = candidate.packageName || candidate.name;
  if (projectDeps && candidate.ecosystem === 'npm' && projectDeps.npmDependencies?.[pkgName]) {
    recommendation = 'reuse_existing';
    reasons.push(`Already installed in project package.json (${projectDeps.npmDependencies[pkgName]}).`);
  }
  if (projectDeps && candidate.ecosystem === 'pip' && projectDeps.pythonDependencies.some(d => d.toLowerCase().startsWith(String(pkgName).toLowerCase()))) {
    recommendation = 'reuse_existing';
    reasons.push('Already listed in project requirements.txt.');
  }
  if (projectDeps && candidate.ecosystem === 'cargo' && projectDeps.cargoDependencies.includes(pkgName)) {
    recommendation = 'reuse_existing';
    reasons.push('Already listed in project Cargo.toml.');
  }

  if (projectDeps?.packageManager && candidate.ecosystem && projectDeps.packageManager !== candidate.ecosystem) {
    const jsCompatible = ['npm', 'pnpm', 'yarn', 'bun'].includes(projectDeps.packageManager) && ['npm', 'pnpm', 'yarn'].includes(candidate.ecosystem);
    if (!jsCompatible) {
      warnings.push(`Ecosystem mismatch: project uses "${projectDeps.packageManager}", candidate is "${candidate.ecosystem}".`);
    }
  }

  if (!candidate.license) {
    warnings.push('License metadata is missing; verify licensing before production use.');
  }

  if (recommendation === 'evaluate') {
    recommendation = candidate.provenance === 'directory-seed' ? 'inspect_live_first' : 'install_if_needed';
    reasons.push(
      candidate.provenance === 'directory-seed'
        ? 'Seed directory pointer only — run live registry inspection before installing.'
        : 'Appears compatible; prefer installing inside an isolated sandbox first when unfamiliar.'
    );
  }

  return {
    recommendation,
    reasons,
    warnings,
    duplicate: recommendation === 'reuse_existing',
    securityNotes: candidate.domain === 'security' ? ['Use exclusively for authorized defensive auditing, vulnerability scanning, and remediation.'] : []
  };
}

export function createResourceManager({
  home = null,
  env = process.env,
  repoRoot = process.cwd(),
  sandbox = null,
  fetchImpl = fetch,
  logger = null,
  onNotify = null,
  sources: initialSources = null
} = {}) {
  const resourcesHome = resolveResourcesHome(home, env);
  const registry = new ResourceRegistry(resourcesHome);
  const sources = new Map();
  let initialized = false;

  for (const src of (initialSources || createDefaultSources({ fetchImpl }))) {
    if (src?.id) sources.set(src.id, src);
  }

  async function ensureInit() {
    if (!initialized) await init();
  }

  async function notifyChange({ kind = 'resource_updated', title, reason, source, storagePath, tested = false, limitations = '', persistent = true, taskId = null, conversationId = null }) {
    if (!persistent || typeof onNotify !== 'function') return;
    try {
      await onNotify({
        kind,
        action: kind,
        title,
        reason,
        source,
        storagePath,
        tested: Boolean(tested),
        limitations,
        taskId,
        conversationId
      });
    } catch {}
  }

  async function init() {
    await registry.open();
    // Index local skills without mixing them into sockets/tools/packages.
    const localSkills = await scanLocalSkills([
      join(repoRoot, 'skills'),
      registry.skillsDir
    ]);
    for (const sk of localSkills) {
      await registry.upsert(sk);
    }
    initialized = true;
    logger?.info?.('RESOURCES', 'Universal Resource Intelligence initialized', {
      home: resourcesHome,
      stats: registry.stats(),
      sources: [...sources.keys()]
    });
    return status();
  }

  function registerSource(adapter) {
    if (!adapter || typeof adapter !== 'object' || !adapter.id || typeof adapter.search !== 'function') {
      throw makeResourceError('RESOURCE_SOURCE_INVALID', 'Source adapter must have an id and search() method.');
    }
    sources.set(String(adapter.id).toLowerCase(), adapter);
    return { registered: String(adapter.id).toLowerCase() };
  }

  async function discover({
    query = '',
    category = null,
    domain = null,
    ecosystem = null,
    sourceIds = null,
    live = true,
    limit = 12
  } = {}) {
    await ensureInit();
    const max = Math.min(40, Math.max(1, Number(limit) || 12));
    const localMatches = registry.search(query, { category, domain, ecosystem, limit: max });
    const seedMatches = searchSeedDirectory(query, { category, domain, ecosystem, limit: max });

    const liveMatches = [];
    const sourceErrors = [];
    if (live && String(query || '').trim()) {
      const cacheKey = `discover:${query}:${category || ''}:${domain || ''}:${ecosystem || ''}:${(sourceIds || []).join(',')}`;
      const cached = await registry.readCache(cacheKey);
      if (cached) {
        liveMatches.push(...cached.results);
      } else {
        const selectedSources = [...sources.values()].filter(s => {
          if (Array.isArray(sourceIds) && sourceIds.length) return sourceIds.includes(s.id);
          if (category && Array.isArray(s.categories) && !s.categories.includes(category)) return false;
          if (ecosystem === 'npm' && s.id !== 'npm' && s.id !== 'github') return false;
          if ((ecosystem === 'pip' || ecosystem === 'uv') && s.id !== 'pypi' && s.id !== 'github') return false;
          if (ecosystem === 'cargo' && s.id !== 'crates' && s.id !== 'github') return false;
          if (ecosystem === 'pub' && s.id !== 'pubdev' && s.id !== 'github') return false;
          if (ecosystem === 'go' && s.id !== 'go' && s.id !== 'github') return false;
          if ((ecosystem === 'maven' || ecosystem === 'gradle') && s.id !== 'maven' && s.id !== 'github') return false;
          return true;
        });

        await Promise.allSettled(selectedSources.map(async src => {
          try {
            const items = await src.search(query, { limit: Math.min(6, max), category: category || undefined });
            for (const item of (items || [])) {
              liveMatches.push(item);
            }
          } catch (err) {
            sourceErrors.push({ source: src.id, error: err?.message || 'Discovery failed' });
          }
        }));

        if (liveMatches.length > 0) {
          await registry.writeCache(cacheKey, { results: liveMatches.slice(0, max) }, { ttlMs: 15 * 60_000 });
        }
      }
    }

    // Deduplicate while keeping highest-provenance metadata (registry/live over directory-seed).
    const merged = new Map();
    for (const item of [...seedMatches, ...liveMatches, ...localMatches]) {
      const key = item.id || `${item.category}:${normalizeSlug(item.name)}`;
      const prev = merged.get(key);
      if (!prev || (prev.provenance === 'directory-seed' && item.provenance !== 'directory-seed')) {
        merged.set(key, item);
      }
    }

    return {
      query,
      results: [...merged.values()].slice(0, max),
      counts: {
        local: localMatches.length,
        seed: seedMatches.length,
        live: liveMatches.length
      },
      ...(sourceErrors.length ? { sourceErrors } : {})
    };
  }

  async function inspect({ id = null, ecosystem = null, name = null, url = null, query = '', projectRoot = repoRoot, save = true } = {}) {
    await ensureInit();
    if (url) {
      assertSafeExternalUrl(url);
      const doc = await fetchAndAnalyzeDoc(url, { query, fetchImpl });
      if (save) {
        const saved = await registry.saveDocArtifact(`doc-${normalizeSlug(url)}`, doc.rawExcerpt, { url: doc.url, query });
        await registry.upsert({
          id: `documentation:${normalizeSlug(new URL(url).hostname + new URL(url).pathname)}`,
          name: new URL(url).hostname + new URL(url).pathname.slice(0, 60),
          category: 'documentation',
          docsUrl: doc.url,
          officialUrl: doc.url,
          installLocation: saved.path,
          deprecated: doc.deprecationSignals.length > 0,
          deprecatedReason: doc.deprecationSignals[0] || null,
          provenance: 'official-docs',
          knowledgeStatus: 'verified'
        });
      }
      return { kind: 'documentation', ...doc };
    }

    if (id && !name) {
      const existing = registry.get(id);
      if (existing) {
        const projectDeps = await detectInstalledProjectDeps(projectRoot).catch(() => null);
        return {
          resource: existing,
          evaluation: evaluateResourceCandidate(existing, projectDeps)
        };
      }
    }

    if (name && ecosystem) {
      const srcMap = { npm: 'npm', pnpm: 'npm', yarn: 'npm', pip: 'pypi', uv: 'pypi', cargo: 'crates', pub: 'pubdev', go: 'go' };
      const src = sources.get(srcMap[ecosystem] || ecosystem);
      if (src && typeof src.inspect === 'function') {
        const inspected = await src.inspect(name);
        if (!inspected) {
          throw makeResourceError('RESOURCE_NOT_FOUND', `Package "${name}" was not found on ${src.id}.`);
        }
        const projectDeps = await detectInstalledProjectDeps(projectRoot).catch(() => null);
        if (save) await registry.upsert(inspected);
        return {
          resource: inspected,
          evaluation: evaluateResourceCandidate(inspected, projectDeps)
        };
      }
    }

    throw makeResourceError('RESOURCE_INSPECT_INVALID', 'Provide either id, url, or (ecosystem + name) to inspect.');
  }

  async function adoptSkill({ slug, name, markdown, sourceUrl = null, domain = 'general', tags = [], taskId = null, conversationId = null } = {}) {
    await ensureInit();
    const text = String(markdown || '').trim();
    if (!text || text.length < 20) {
      throw makeResourceError('RESOURCE_SKILL_INVALID', 'Skill markdown content is empty or too short.');
    }
    const { meta } = parseSkillFrontmatter(text);
    const cleanSlug = normalizeSlug(slug || meta.name || name);
    const displayName = String(name || meta.name || cleanSlug).trim().slice(0, 120);
    const artifact = await registry.saveSkillArtifact(cleanSlug, text, {
      name: displayName,
      sourceUrl,
      domain,
      frontmatter: meta
    });
    const { record, created } = await registry.upsert({
      id: `skill:${cleanSlug}`,
      name: displayName,
      category: 'skill',
      domain,
      description: meta.description || text.split('\n').find(l => l.trim() && !l.startsWith('#') && !l.startsWith('---'))?.slice(0, 260) || '',
      officialUrl: sourceUrl || null,
      installLocation: artifact.skillPath,
      installed: true,
      tags: ['skill', ...tags],
      provenance: sourceUrl ? 'skills-ecosystem' : 'local-workspace',
      knowledgeStatus: 'verified'
    });
    await notifyChange({
      kind: created ? 'skill_added' : 'skill_updated',
      title: `Skill "${displayName}" ${created ? 'adopted' : 'updated'}`,
      reason: record.description || 'Reusable technical procedure stored in skills registry.',
      source: sourceUrl || 'local',
      storagePath: artifact.skillPath,
      tested: false,
      limitations: 'Kept isolated from tools/sockets/executable packages; load on demand with load_skill.',
      persistent: true,
      taskId,
      conversationId
    });
    return { skill: record, path: artifact.skillPath, created };
  }

  async function removeSkill(slug) {
    await ensureInit();
    const clean = normalizeSlug(slug);
    const removedFile = await registry.removeSkillArtifact(clean);
    const removedReg = await registry.remove(`skill:${clean}`);
    return { ok: removedFile || removedReg.removed, slug: clean };
  }

  async function acquire({
    ecosystem = 'npm',
    name,
    version = null,
    envId = null,
    projectRoot = repoRoot,
    persistRecord = false,
    allowTemporary = true,
    verifyCommand = null,
    taskId = null,
    conversationId = null
  } = {}) {
    await ensureInit();
    const cleanEco = String(ecosystem || 'npm').toLowerCase();
    if (!VALID_ECOSYSTEMS.has(cleanEco)) {
      throw makeResourceError('RESOURCE_ECOSYSTEM_INVALID', `Unsupported ecosystem "${cleanEco}".`);
    }
    const cleanPkg = sanitizePackageName(name);
    const cleanVer = sanitizeVersionSpec(version);

    // Check existing project conventions first to avoid duplicate dependencies.
    const projectDeps = await detectInstalledProjectDeps(projectRoot).catch(() => null);
    let liveMeta = null;
    try {
      const inspected = await inspect({ ecosystem: cleanEco, name: cleanPkg, projectRoot, save: false });
      liveMeta = inspected.resource;
      if (inspected.evaluation.recommendation === 'avoid') {
        throw makeResourceError('RESOURCE_BLOCKED', inspected.evaluation.warnings.join(' ') || inspected.evaluation.reasons.join(' '));
      }
    } catch (err) {
      if (err?.code === 'RESOURCE_BLOCKED') throw err;
    }

    const pinnedVersion = cleanVer || liveMeta?.latestVersion || null;
    const pinnedSpec = pinnedVersion
      ? (['pip', 'uv'].includes(cleanEco) ? `${cleanPkg}==${pinnedVersion}` : `${cleanPkg}@${pinnedVersion}`)
      : cleanPkg;

    if (!sandbox) {
      throw makeResourceError('SANDBOX_UNAVAILABLE', 'Sandbox subsystem is required for isolated package acquisition.');
    }

    let targetEnvId = envId;
    let tempEnvCreated = false;
    if (!targetEnvId) {
      const created = await sandbox.createEnvironment({
        id: `res-${normalizeSlug(cleanPkg).slice(0, 24)}-${Date.now().toString(36).slice(-5)}`,
        name: `Resource test: ${cleanPkg}`,
        networkMode: 'host'
      });
      targetEnvId = created.id;
      tempEnvCreated = true;
    }

    const installResult = await sandbox.installRuntime(targetEnvId, {
      manager: cleanEco === 'pip' ? 'pip3' : (cleanEco === 'uv' ? 'pip3' : cleanEco),
      packages: [pinnedSpec],
      networkMode: 'host'
    });

    let verification = { ok: installResult.exitCode === 0, command: null, exitCode: installResult.exitCode };
    if (installResult.exitCode === 0 && verifyCommand) {
      const vRes = await sandbox.exec(targetEnvId, { command: String(verifyCommand), timeoutMs: 30_000 });
      verification = { ok: vRes.exitCode === 0, command: verifyCommand, exitCode: vRes.exitCode, stdout: vRes.stdout.slice(0, 500), stderr: vRes.stderr.slice(0, 500) };
    }

    // Roll back temp sandbox automatically on failed install/verification.
    if (!verification.ok && tempEnvCreated) {
      await sandbox.removeEnvironment(targetEnvId, { preserveWorkspace: false }).catch(() => {});
    }

    const recordPayload = {
      id: `package:${cleanEco}-${normalizeSlug(cleanPkg)}`,
      name: cleanPkg,
      packageName: cleanPkg,
      category: 'package',
      ecosystem: cleanEco,
      description: liveMeta?.description || '',
      latestVersion: liveMeta?.latestVersion || pinnedVersion,
      installedVersion: verification.ok ? pinnedVersion : null,
      installed: verification.ok && persistRecord,
      installLocation: verification.ok ? `sandbox:${targetEnvId}` : null,
      license: liveMeta?.license || null,
      integrity: liveMeta?.integrity || null,
      officialUrl: liveMeta?.officialUrl || null,
      repositoryUrl: liveMeta?.repositoryUrl || null,
      docsUrl: liveMeta?.docsUrl || null,
      provenance: liveMeta?.provenance || 'official-registry',
      knowledgeStatus: verification.ok ? 'verified' : 'experimental',
      compatibility: projectDeps?.packageManager ? `project=${projectDeps.packageManager}; target=sandbox` : 'target=sandbox'
    };

    const { record } = await registry.upsert(recordPayload);

    // Notify ONLY for persistent reusable acquisitions (avoid noisy routine temporary installs).
    if (persistRecord && verification.ok) {
      await notifyChange({
        kind: 'resource_installed',
        title: `Resource "${cleanPkg}" (${pinnedVersion || 'latest'}) verified`,
        reason: `Installed and verified via ${cleanEco} inside isolated sandbox environment "${targetEnvId}".`,
        source: liveMeta?.officialUrl || cleanEco,
        storagePath: `sandbox:${targetEnvId}`,
        tested: Boolean(verifyCommand || verification.ok),
        limitations: tempEnvCreated && !allowTemporary ? 'Temporary environment cleaned up.' : 'Installed inside sandbox; host project dependencies unchanged.',
        persistent: true,
        taskId,
        conversationId
      });
    }

    return {
      ok: verification.ok,
      rolledBack: !verification.ok && tempEnvCreated,
      sandboxEnvId: (!verification.ok && tempEnvCreated) ? null : targetEnvId,
      pinnedSpec,
      resource: record,
      installResult: {
        exitCode: installResult.exitCode,
        stdout: installResult.stdout.slice(0, 1200),
        stderr: installResult.stderr.slice(0, 1200)
      },
      verification
    };
  }

  async function securityCheck({ envId = null, targetDir = repoRoot } = {}) {
    await ensureInit();
    const projectDeps = await detectInstalledProjectDeps(targetDir).catch(() => null);
    const flagged = [];
    for (const rec of registry.search('', { limit: 100 })) {
      if (rec.deprecated || rec.maintenanceStatus === 'abandoned') {
        flagged.push({ id: rec.id, name: rec.name, issue: rec.deprecatedReason || 'Deprecated or archived' });
      }
    }
    const availableScanners = [];
    if (sandbox) {
      const sbDisc = await sandbox.discover();
      const bins = sbDisc?.host?.binaries || {};
      for (const tool of ['gitleaks', 'trivy', 'osv-scanner', 'semgrep', 'checkov', 'npm', 'pnpm']) {
        if (bins[tool]) availableScanners.push(tool);
      }
    }
    let auditOutput = null;
    if (envId && sandbox) {
      const res = await sandbox.exec(envId, { command: 'npm audit --json 2>/dev/null || true', timeoutMs: 20_000 }).catch(() => null);
      if (res?.stdout) {
        try { auditOutput = JSON.parse(res.stdout); } catch { auditOutput = res.stdout.slice(0, 1000); }
      }
    }
    return {
      ok: flagged.length === 0,
      policy: 'defensive-only',
      projectPackageManager: projectDeps?.packageManager || null,
      lockfiles: projectDeps?.lockfiles || [],
      availableScanners,
      unavailableScanners: ['gitleaks', 'trivy', 'osv-scanner', 'semgrep', 'checkov'].filter(s => !availableScanners.includes(s)),
      flaggedRegistryResources: flagged,
      ...(auditOutput ? { sandboxAudit: auditOutput } : {})
    };
  }

  async function reviewTaskResources({ task = {}, traces = [], persist = false } = {}) {
    await ensureInit();
    const list = Array.isArray(traces) ? traces : [];
    const seen = new Set();
    const suggestions = [];
    for (const tr of list) {
      if (tr?.event !== 'tool.result' || !tr?.details) continue;
      const tool = String(tr.details.tool || '');
      const args = tr.details.args || {};
      if (tool === 'manage_resources' && ['inspect', 'acquire', 'adopt_skill'].includes(String(args.action || ''))) {
        const label = args.name || args.url || args.slug;
        if (label && !seen.has(label)) {
          seen.add(label);
          suggestions.push({
            kind: args.action === 'adopt_skill' ? 'skill' : (args.url ? 'documentation' : 'package'),
            label,
            knowledgeStatus: 'verified',
            reusable: true,
            reason: `Used successfully during task "${String(task.goal || '').slice(0, 80)}".`
          });
        }
      }
    }
    if (persist && suggestions.length > 0) {
      for (const s of suggestions) {
        await registry.upsert({
          id: `${s.kind}:task-${normalizeSlug(s.label)}`,
          name: s.label,
          category: s.kind,
          description: s.reason,
          provenance: 'verified-task',
          knowledgeStatus: 'verified',
          incrementUse: true
        });
      }
    }
    return {
      reviewedTaskId: task.id || null,
      reusableCount: suggestions.length,
      suggestions
    };
  }

  async function discoverSkillRepos({ query = '', domain = null, limit = 12, live = true } = {}) {
    await ensureInit();
    const max = Math.min(30, Math.max(1, Number(limit) || 12));
    const seedRepos = searchSeedDirectory(query, { category: 'skill_repository', domain, limit: max });
    const seedDirs = searchSeedDirectory(query, { category: 'skill_directory', domain, limit: 8 });
    const localRepos = [
      ...registry.search(query, { category: 'skill_repository', domain, limit: max }),
      ...registry.search(query, { category: 'skill_directory', domain, limit: 8 })
    ];
    let liveResult = { ok: false, repositories: [], rateLimited: false };
    if (live) {
      liveResult = await searchSkillRepositories({
        query,
        domain,
        limit: max,
        token: env?.GITHUB_TOKEN || null,
        fetchImpl
      }).catch(() => ({ ok: false, repositories: [], rateLimited: false }));
    }
    const merged = new Map();
    for (const item of [...seedRepos, ...seedDirs, ...liveResult.repositories, ...localRepos]) {
      const key = item.name?.toLowerCase() || item.id;
      const prev = merged.get(key);
      if (!prev || (prev.provenance === 'directory-seed' && item.provenance !== 'directory-seed')) {
        merged.set(key, item);
      }
    }
    const results = [...merged.values()].slice(0, max);
    return {
      query,
      domain,
      liveOk: liveResult.ok,
      rateLimited: Boolean(liveResult.rateLimited),
      repositories: results.filter(r => r.category !== 'skill_directory'),
      directories: results.filter(r => r.category === 'skill_directory'),
      counts: {
        seedRepos: seedRepos.length,
        seedDirectories: seedDirs.length,
        live: liveResult.repositories.length
      }
    };
  }

  async function inspectRepo({ repo, ref = null, followDirectories = true, save = true } = {}) {
    await ensureInit();
    const inspected = await inspectRepository(repo, {
      ref,
      followDirectories,
      token: env?.GITHUB_TOKEN || null,
      fetchImpl
    });
    if (save) {
      await registry.upsert({
        id: `${inspected.category === 'skill_directory' ? 'skilldir' : 'skillrepo'}:${normalizeSlug(inspected.fullName)}`,
        name: inspected.fullName,
        owner: inspected.owner,
        category: inspected.category,
        description: inspected.description,
        repositoryUrl: inspected.repositoryUrl,
        officialUrl: inspected.officialUrl,
        sourceRepo: inspected.fullName,
        sourceRef: inspected.ref,
        sourceCommit: inspected.commitSha,
        license: inspected.license,
        maintenanceStatus: inspected.maintenanceStatus,
        deprecated: inspected.archived,
        deprecatedReason: inspected.archived ? 'Repository is archived on GitHub.' : null,
        tags: inspected.topics,
        provenance: 'github',
        knowledgeStatus: 'verified'
      });
    }
    return inspected;
  }

  async function installSkill({
    repo,
    skillPath = null,
    slug = null,
    ref = null,
    domain = 'general',
    method = 'auto',
    activate = true,
    allowMediumRisk = true,
    includeSupportFiles = true,
    taskId = null,
    conversationId = null
  } = {}) {
    await ensureInit();
    if (!repo) throw makeResourceError('GITHUB_REPO_INVALID', 'Provide repo (owner/repo or GitHub URL) to install a skill.');
    const chosenMethod = String(method || 'auto').toLowerCase();
    let bundle = null;
    let usedMethod = chosenMethod;

    if (chosenMethod === 'vercel-cli') {
      const cliArgs = [String(repo), ...(skillPath ? ['--skill', String(skillPath)] : ['--list'])];
      const cliRes = await runVercelSkillsCli('add', cliArgs, { cwd: resourcesHome, env });
      if (!cliRes.ok) {
        throw makeResourceError('VERCEL_CLI_FAILED', `Vercel skills CLI failed: ${cliRes.stderr.slice(0, 300)}`);
      }
      return { ok: true, method: 'vercel-cli', stdout: cliRes.stdout.slice(0, 4000), stderr: cliRes.stderr.slice(0, 1000) };
    }

    if (chosenMethod === 'git') {
      bundle = await selectiveGitCloneSkill(repo, { skillPath: skillPath || '', ref, env });
      usedMethod = 'git';
    } else {
      try {
        bundle = await fetchSkillBundle(repo, {
          skillPath,
          ref,
          includeSupportFiles,
          token: env?.GITHUB_TOKEN || null,
          fetchImpl
        });
        usedMethod = 'github-api';
      } catch (err) {
        if (chosenMethod === 'auto' && err?.code === 'GITHUB_RATE_LIMITED' && skillPath) {
          bundle = await selectiveGitCloneSkill(repo, { skillPath, ref, env });
          usedMethod = 'git';
        } else {
          throw err;
        }
      }
    }

    const security = evaluateSkillSecurity({
      markdown: bundle.markdown,
      files: bundle.supportingFiles,
      repoMeta: bundle.repoMeta,
      slug: slug || bundle.skillPath,
      sourceRepo: bundle.repoMeta?.fullName
    });

    if (security.risk === 'blocked' || security.risk === 'high') {
      throw makeResourceError('SKILL_SECURITY_BLOCKED', `Skill failed security evaluation (${security.risk}): ${security.findings.map(f => f.message).join(' ')}`, { security });
    }
    if (security.risk === 'medium' && !allowMediumRisk) {
      throw makeResourceError('SKILL_REVIEW_REQUIRED', 'Skill requires manual review before installation (medium risk findings or scripts present).', { security });
    }

    const adapted = adaptExternalSkill({
      slug: slug || undefined,
      markdown: bundle.markdown,
      repoMeta: bundle.repoMeta,
      skillPath: bundle.skillPath,
      supportingFiles: bundle.supportingFiles,
      security,
      domain
    });

    const existing = registry.get(`skill:${adapted.slug}`);
    const backupPath = existing ? await registry.backupSkillArtifact(adapted.slug) : null;
    const saved = await registry.saveAdaptedSkillBundle(adapted.slug, {
      adaptedMarkdown: adapted.adaptedMarkdown,
      originalMarkdown: adapted.originalMarkdown,
      supportingFiles: bundle.supportingFiles,
      metadata: { ...adapted.metadata, active: Boolean(activate), installMethod: usedMethod }
    });

    const testResult = await testResource({ slug: adapted.slug }).catch(err => ({ ok: false, error: err?.message || String(err) }));
    if (!testResult.ok && backupPath) {
      await registry.restoreSkillArtifact(adapted.slug);
      throw makeResourceError('SKILL_LOAD_TEST_FAILED', `Newly installed skill failed load verification and was rolled back: ${testResult.error || ''}`);
    }

    const historyEntry = {
      at: new Date().toISOString(),
      action: existing ? 'updated' : 'installed',
      method: usedMethod,
      sourceRepo: adapted.sourceRepo,
      sourceRef: adapted.sourceRef,
      sourceCommit: adapted.sourceCommit,
      contentHash: adapted.contentHash,
      previousHash: existing?.contentHash || null
    };

    const { record, created } = await registry.upsert({
      id: `skill:${adapted.slug}`,
      name: adapted.name,
      category: 'skill',
      domain,
      owner: bundle.repoMeta?.owner || null,
      description: adapted.description,
      officialUrl: adapted.sourceUrl,
      repositoryUrl: bundle.repoMeta?.repositoryUrl || null,
      sourceRepo: adapted.sourceRepo,
      sourceRef: adapted.sourceRef,
      sourceCommit: adapted.sourceCommit,
      skillPath: bundle.skillPath,
      contentHash: adapted.contentHash,
      installedVersion: adapted.sourceCommit ? adapted.sourceCommit.slice(0, 12) : adapted.contentHash.slice(7, 19),
      latestVersion: adapted.sourceCommit ? adapted.sourceCommit.slice(0, 12) : adapted.contentHash.slice(7, 19),
      installed: true,
      active: Boolean(activate),
      installLocation: saved.skillPath,
      installedFiles: saved.files,
      license: adapted.license,
      attribution: `${adapted.sourceRepo || 'local'} (${adapted.license})`,
      compatibility: adapted.compatibilityNotes.length ? adapted.compatibilityNotes.join(' ') : `Compatible (${adapted.format})`,
      securityStatus: security,
      maintenanceStatus: bundle.repoMeta?.maintenanceStatus || 'unknown',
      provenance: 'skills-ecosystem',
      knowledgeStatus: testResult.ok ? 'verified' : 'experimental',
      tags: ['skill', ...(bundle.repoMeta?.topics || []).slice(0, 8)],
      updateHistory: [...(existing?.updateHistory || []), historyEntry]
    });

    await notifyChange({
      kind: created ? 'skill_installed' : 'skill_updated',
      title: `Skill "${adapted.name}" ${created ? 'installed' : 'updated'} from ${adapted.sourceRepo || 'GitHub'}`,
      reason: adapted.description || `Acquired via ${usedMethod} (license: ${adapted.license}, risk: ${security.risk}).`,
      source: adapted.sourceUrl || adapted.sourceRepo || 'github',
      storagePath: saved.skillPath,
      tested: Boolean(testResult.ok),
      limitations: adapted.compatibilityNotes.join(' ') || 'Treated as untrusted third-party reference input; cannot override EMMA policies.',
      persistent: true,
      taskId,
      conversationId
    });

    return {
      ok: true,
      created,
      method: usedMethod,
      skill: record,
      path: saved.skillPath,
      files: saved.files,
      security,
      compatibilityNotes: adapted.compatibilityNotes,
      backupCreated: Boolean(backupPath),
      testResult
    };
  }

  async function setSkillActive(slug, active) {
    await ensureInit();
    const clean = normalizeSlug(slug);
    const id = `skill:${clean}`;
    const existing = registry.get(id) || registry.get(`skill:local-${clean}`);
    if (!existing) throw makeResourceError('SKILL_NOT_FOUND', `Skill "${slug}" is not registered.`);
    const flag = Boolean(active);
    const { record } = await registry.upsert({ ...existing, active: flag });
    const artifact = await registry.readSkillArtifact(clean);
    if (artifact) {
      await registry.saveAdaptedSkillBundle(clean, {
        adaptedMarkdown: artifact.markdown,
        metadata: { ...artifact.meta, active: flag }
      }).catch(() => {});
    }
    return { ok: true, skill: record };
  }

  async function checkSkillUpdates(slug = null) {
    await ensureInit();
    const targets = slug
      ? [registry.get(`skill:${normalizeSlug(slug)}`)].filter(Boolean)
      : registry.search('', { category: 'skill', installedOnly: true, limit: 60 }).filter(s => s.sourceRepo && s.skillPath);
    const checks = [];
    for (const sk of targets) {
      if (!sk.sourceRepo || !sk.skillPath) {
        checks.push({ id: sk.id, name: sk.name, updateAvailable: false, reason: 'Local skill (no remote repository tracked).' });
        continue;
      }
      try {
        const bundle = await fetchSkillBundle(sk.sourceRepo, {
          skillPath: sk.skillPath,
          ref: sk.sourceRef || null,
          includeSupportFiles: false,
          token: env?.GITHUB_TOKEN || null,
          fetchImpl
        });
        const updateAvailable = bundle.contentHash !== sk.contentHash;
        checks.push({
          id: sk.id,
          name: sk.name,
          sourceRepo: sk.sourceRepo,
          installedHash: sk.contentHash,
          remoteHash: bundle.contentHash,
          remoteCommit: bundle.repoMeta?.commitSha || null,
          updateAvailable
        });
      } catch (err) {
        checks.push({ id: sk.id, name: sk.name, updateAvailable: false, error: err?.message || 'Update check failed' });
      }
    }
    return { checked: checks.length, updatesAvailable: checks.filter(c => c.updateAvailable).length, results: checks };
  }

  async function updateSkill(slug, { allowMediumRisk = true } = {}) {
    await ensureInit();
    const clean = normalizeSlug(slug);
    const existing = registry.get(`skill:${clean}`);
    if (!existing || !existing.sourceRepo) {
      throw makeResourceError('SKILL_UPDATE_UNAVAILABLE', `Skill "${slug}" has no tracked GitHub source repository.`);
    }
    return installSkill({
      repo: existing.sourceRepo,
      skillPath: existing.skillPath,
      slug: clean,
      ref: existing.sourceRef,
      domain: existing.domain || 'general',
      activate: existing.active,
      allowMediumRisk
    });
  }

  async function rollbackSkill(slug) {
    await ensureInit();
    const clean = normalizeSlug(slug);
    const restored = await registry.restoreSkillArtifact(clean);
    if (!restored) throw makeResourceError('SKILL_BACKUP_NOT_FOUND', `No previous backup snapshot exists for skill "${clean}".`);
    const artifact = await registry.readSkillArtifact(clean);
    const existing = registry.get(`skill:${clean}`);
    const { record } = await registry.upsert({
      ...(existing || { id: `skill:${clean}`, name: clean, category: 'skill' }),
      contentHash: artifact?.meta?.contentHash || existing?.contentHash || null,
      sourceCommit: artifact?.meta?.sourceCommit || existing?.sourceCommit || null,
      installedVersion: artifact?.meta?.sourceCommit ? String(artifact.meta.sourceCommit).slice(0, 12) : 'rolled-back',
      updateHistory: [...(existing?.updateHistory || []), { at: new Date().toISOString(), action: 'rolled_back' }]
    });
    return { ok: true, skill: record };
  }

  async function testResource({ slug = null, id = null, envId = null, command = null } = {}) {
    await ensureInit();
    if (slug || (id && id.startsWith('skill:'))) {
      const clean = normalizeSlug(slug || id.slice('skill:'.length));
      const artifact = await registry.readSkillArtifact(clean);
      if (artifact) {
        const { meta, body } = parseSkillFrontmatter(artifact.markdown);
        const hasContent = body.trim().length >= 20;
        const hasBoundary = artifact.markdown.includes('UNTRUSTED THIRD-PARTY SKILL') || !artifact.meta?.sourceRepo;
        const valid = Boolean(meta.name || clean) && hasContent && hasBoundary;
        return { ok: valid, kind: 'skill', slug: clean, hasFrontmatter: Object.keys(meta).length > 0, hasUntrustedBoundary: hasBoundary, contentLength: body.trim().length, files: artifact.meta?.files || ['SKILL.md'] };
      }
      const localRec = registry.get(id || `skill:local-${clean}`);
      if (localRec?.installLocation && existsSync(localRec.installLocation)) {
        const text = await readFile(localRec.installLocation, 'utf8');
        return { ok: text.trim().length >= 20, kind: 'skill', slug: clean, path: localRec.installLocation, contentLength: text.length };
      }
      throw makeResourceError('SKILL_NOT_FOUND', `Skill "${clean}" could not be loaded for testing.`);
    }
    if (envId && command && sandbox) {
      const res = await sandbox.exec(envId, { command: String(command), timeoutMs: 30_000 });
      return { ok: res.exitCode === 0, kind: 'sandbox_exec', envId, exitCode: res.exitCode, stdout: res.stdout.slice(0, 1000), stderr: res.stderr.slice(0, 1000) };
    }
    if (id) {
      const rec = registry.get(id);
      if (!rec) throw makeResourceError('RESOURCE_NOT_FOUND', `Resource "${id}" not found.`);
      return { ok: Boolean(rec.installed || rec.knowledgeStatus === 'verified'), kind: rec.category, resource: rec };
    }
    throw makeResourceError('RESOURCE_TEST_INVALID', 'Provide slug, id, or (envId + command) to test a resource.');
  }

  function status() {
    return {
      version: RESOURCE_VERSION,
      home: resourcesHome,
      initialized,
      stats: registry.stats(),
      sources: [...sources.keys()],
      seedSkillRepos: GITHUB_SKILL_REPOSITORIES.length,
      seedSkillDirectories: SKILL_DIRECTORIES.length,
      sandboxIntegrated: Boolean(sandbox)
    };
  }

  async function diagnose() {
    await ensureInit();
    const integrity = await registry.integrityCheck();
    const cacheClean = await registry.cleanupExpiredCache();
    return {
      ok: integrity.ok,
      checkedAt: new Date().toISOString(),
      home: resourcesHome,
      stats: registry.stats(),
      sources: [...sources.keys()],
      seedSkillRepos: GITHUB_SKILL_REPOSITORIES.length,
      seedSkillDirectories: SKILL_DIRECTORIES.length,
      sandboxIntegrated: Boolean(sandbox),
      expiredCacheCleaned: cacheClean.removed,
      integrity
    };
  }

  return {
    home: resourcesHome,
    registry,
    init,
    status,
    registerSource,
    discover,
    discoverSkillRepos,
    inspectRepo,
    searchSkillFiles: (opts) => searchSkillFiles({ ...opts, token: env?.GITHUB_TOKEN || null, fetchImpl }),
    inspect,
    evaluate: async (candidate, projectRoot = repoRoot) => {
      const deps = await detectInstalledProjectDeps(projectRoot).catch(() => null);
      return evaluateResourceCandidate(candidate, deps);
    },
    adoptSkill,
    installSkill,
    removeSkill,
    setSkillActive,
    checkSkillUpdates,
    updateSkill,
    rollbackSkill,
    testResource,
    listSkillRepos: () => ({
      repositories: GITHUB_SKILL_REPOSITORIES,
      directories: SKILL_DIRECTORIES,
      discovered: [...registry.search('', { category: 'skill_repository', limit: 60 }), ...registry.search('', { category: 'skill_directory', limit: 20 })]
    }),
    listSkills: async ({ activeOnly = false } = {}) => {
      await ensureInit();
      return registry.search('', { category: 'skill', activeOnly, limit: 80 });
    },
    vercelSkillsCli: (sub, args, opts = {}) => runVercelSkillsCli(sub, args, { cwd: resourcesHome, env, ...opts }),
    acquire,
    securityCheck,
    reviewTaskResources,
    cleanupCache: () => registry.cleanupExpiredCache(),
    diagnose,
    detectProjectDeps: (root = repoRoot) => detectInstalledProjectDeps(root)
  };
}
