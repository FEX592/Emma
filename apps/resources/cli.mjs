#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { createResourceManager } from './manager.mjs';
import { createSandboxManager } from '../sandbox/manager.mjs';

function parseArgs(argv) {
  const flags = {};
  const positionals = [];
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      if (eq > 0) flags[token.slice(2, eq)] = token.slice(eq + 1);
      else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
        flags[token.slice(2)] = argv[i + 1];
        i += 1;
      } else {
        flags[token.slice(2)] = true;
      }
    } else {
      positionals.push(token);
    }
  }
  return { flags, positionals };
}

function printJson(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

async function main() {
  const { flags, positionals } = parseArgs(process.argv.slice(2));
  const cmd = positionals[0] || 'status';
  const home = typeof flags.home === 'string' ? flags.home : null;
  const repoRoot = typeof flags.project === 'string' ? flags.project : process.cwd();

  let sandbox = null;
  if (cmd === 'acquire' || cmd === 'security') {
    sandbox = createSandboxManager({
      home: typeof flags['sandbox-home'] === 'string' ? flags['sandbox-home'] : null,
      repoRoot
    });
    await sandbox.init({ skipLiveProbes: Boolean(flags['skip-probes']) });
  }

  const mgr = createResourceManager({ home, repoRoot, sandbox });
  await mgr.init();

  try {
    if (cmd === 'status' || cmd === 'init') {
      printJson(mgr.status());
      return;
    }
    if (cmd === 'discover' || cmd === 'search') {
      const query = positionals.slice(1).join(' ');
      printJson(await mgr.discover({
        query,
        ...(flags.category ? { category: String(flags.category) } : {}),
        ...(flags.domain ? { domain: String(flags.domain) } : {}),
        ...(flags.ecosystem ? { ecosystem: String(flags.ecosystem) } : {}),
        ...(flags.live ? { live: flags.live !== 'false' && flags.live !== '0' } : { live: false }),
        ...(flags.limit ? { limit: Number(flags.limit) } : {})
      }));
      return;
    }
    if (cmd === 'inspect') {
      printJson(await mgr.inspect({
        ...(flags.id ? { id: String(flags.id) } : {}),
        ...(flags.ecosystem ? { ecosystem: String(flags.ecosystem) } : {}),
        ...(flags.name || positionals[1] ? { name: String(flags.name || positionals[1]) } : {}),
        ...(flags.url ? { url: String(flags.url) } : {}),
        ...(flags.query ? { query: String(flags.query) } : {}),
        projectRoot: repoRoot
      }));
      return;
    }
    if (cmd === 'eval') {
      const raw = positionals[1] ? JSON.parse(positionals[1]) : {};
      printJson(await mgr.evaluate(raw, repoRoot));
      return;
    }
    if (cmd === 'skills') {
      printJson({ skills: await mgr.listSkills({ activeOnly: Boolean(flags['active-only']) }) });
      return;
    }
    if (cmd === 'repos') {
      const query = positionals.slice(1).join(' ');
      if (query || flags.live) {
        printJson(await mgr.discoverSkillRepos({
          query,
          ...(flags.domain ? { domain: String(flags.domain) } : {}),
          live: flags.live !== 'false' && flags.live !== '0',
          ...(flags.limit ? { limit: Number(flags.limit) } : {})
        }));
      } else {
        printJson(mgr.listSkillRepos());
      }
      return;
    }
    if (cmd === 'inspect-repo') {
      const repo = positionals[1] || String(flags.repo || '');
      if (!repo) throw new Error('Usage: inspect-repo <owner/repo|github-url> [--ref <branch>]');
      printJson(await mgr.inspectRepo({
        repo,
        ...(flags.ref ? { ref: String(flags.ref) } : {})
      }));
      return;
    }
    if (cmd === 'install-skill') {
      const repo = positionals[1] || String(flags.repo || '');
      if (!repo) throw new Error('Usage: install-skill <owner/repo> [--skill <path/to/SKILL.md>] [--slug <slug>] [--method auto|github|git|vercel-cli] [--domain <domain>]');
      printJson(await mgr.installSkill({
        repo,
        ...(flags.skill ? { skillPath: String(flags.skill) } : {}),
        ...(flags.slug ? { slug: String(flags.slug) } : {}),
        ...(flags.ref ? { ref: String(flags.ref) } : {}),
        ...(flags.domain ? { domain: String(flags.domain) } : {}),
        ...(flags.method ? { method: String(flags.method) } : {}),
        activate: flags.inactive ? false : true
      }));
      return;
    }
    if (cmd === 'activate-skill') {
      const slug = positionals[1] || String(flags.slug || '');
      if (!slug) throw new Error('Usage: activate-skill <slug>');
      printJson(await mgr.setSkillActive(slug, true));
      return;
    }
    if (cmd === 'deactivate-skill') {
      const slug = positionals[1] || String(flags.slug || '');
      if (!slug) throw new Error('Usage: deactivate-skill <slug>');
      printJson(await mgr.setSkillActive(slug, false));
      return;
    }
    if (cmd === 'check-updates') {
      printJson(await mgr.checkSkillUpdates(positionals[1] || (flags.slug ? String(flags.slug) : null)));
      return;
    }
    if (cmd === 'update-skill') {
      const slug = positionals[1] || String(flags.slug || '');
      if (!slug) throw new Error('Usage: update-skill <slug>');
      printJson(await mgr.updateSkill(slug));
      return;
    }
    if (cmd === 'rollback-skill') {
      const slug = positionals[1] || String(flags.slug || '');
      if (!slug) throw new Error('Usage: rollback-skill <slug>');
      printJson(await mgr.rollbackSkill(slug));
      return;
    }
    if (cmd === 'test-resource') {
      printJson(await mgr.testResource({
        ...(flags.slug || positionals[1] ? { slug: String(flags.slug || positionals[1]) } : {}),
        ...(flags.id ? { id: String(flags.id) } : {}),
        ...(flags.env ? { envId: String(flags.env) } : {}),
        ...(flags.command ? { command: String(flags.command) } : {})
      }));
      return;
    }
    if (cmd === 'adopt-skill') {
      const slug = positionals[1] || String(flags.slug || '');
      const file = typeof flags.file === 'string' ? flags.file : null;
      const markdown = file ? await readFile(file, 'utf8') : String(flags.markdown || '');
      if (!slug || !markdown) throw new Error('Usage: adopt-skill <slug> --file <SKILL.md> [--name ...] [--domain ...]');
      printJson(await mgr.adoptSkill({
        slug,
        name: typeof flags.name === 'string' ? flags.name : slug,
        markdown,
        sourceUrl: typeof flags.url === 'string' ? flags.url : null,
        domain: typeof flags.domain === 'string' ? flags.domain : 'general',
        tags: typeof flags.tags === 'string' ? flags.tags.split(',').map(s => s.trim()).filter(Boolean) : []
      }));
      return;
    }
    if (cmd === 'remove-skill') {
      const slug = positionals[1] || String(flags.slug || '');
      if (!slug) throw new Error('Usage: remove-skill <slug>');
      printJson(await mgr.removeSkill(slug));
      return;
    }
    if (cmd === 'acquire') {
      const ecosystem = String(flags.ecosystem || positionals[1] || '');
      const name = String(flags.name || positionals[2] || '');
      if (!ecosystem || !name) throw new Error('Usage: acquire <ecosystem> <package> [--version <ver>] [--env <id>]');
      printJson(await mgr.acquire({
        ecosystem,
        name,
        ...(flags.version ? { version: String(flags.version) } : {}),
        ...(flags.env ? { envId: String(flags.env) } : {}),
        projectRoot: repoRoot
      }));
      return;
    }
    if (cmd === 'security') {
      printJson(await mgr.securityCheck({
        ...(flags.env ? { envId: String(flags.env) } : {}),
        targetDir: repoRoot
      }));
      return;
    }
    if (cmd === 'diagnose') {
      printJson(await mgr.diagnose());
      return;
    }
    if (cmd === 'cleanup') {
      printJson(await mgr.cleanupCache());
      return;
    }
    if (cmd === 'deps') {
      printJson(await mgr.detectProjectDeps(repoRoot));
      return;
    }
    throw new Error(`Unknown command "${cmd}". Use: status, discover, repos, inspect-repo, inspect, eval, skills, install-skill, adopt-skill, activate-skill, deactivate-skill, check-updates, update-skill, rollback-skill, test-resource, remove-skill, acquire, security, diagnose, cleanup, deps.`);
  } finally {
    if (sandbox) await sandbox.close();
  }
}

main().catch(err => {
  process.stderr.write(`${JSON.stringify({ error: err?.code || 'RESOURCES_CLI_ERROR', message: err?.message || String(err) })}\n`);
  process.exitCode = 1;
});
