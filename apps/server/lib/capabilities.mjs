import { execFile as cbExecFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const execFile = promisify(cbExecFile);
export const CAPABILITIES_BRANCH = 'emma-capabilities';
const NAME_RE = /^cap_[a-z][a-z0-9_]{1,48}$/;
const MAX_FILES = 200;

function capabilityError(message, details = {}) {
  const error = new Error(message);
  error.code = 'CAPABILITY_INVALID';
  error.details = details;
  return error;
}

async function git(repoRoot, args, options = {}) {
  return execFile('git', args, { cwd: repoRoot, timeout: 45_000, maxBuffer: 2 * 1024 * 1024, ...options });
}

async function branchExists(repoRoot, ref) {
  try {
    await git(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${ref}`]);
    return true;
  } catch {
    return false;
  }
}

async function ensureBranchRef(repoRoot) {
  if (await branchExists(repoRoot, CAPABILITIES_BRANCH)) return { ref: CAPABILITIES_BRANCH, source: 'local' };
  try {
    await git(repoRoot, ['fetch', '--no-tags', 'origin', `+refs/heads/${CAPABILITIES_BRANCH}:refs/remotes/origin/${CAPABILITIES_BRANCH}`]);
    await git(repoRoot, ['show-ref', '--verify', '--quiet', `refs/remotes/origin/${CAPABILITIES_BRANCH}`]);
    return { ref: `origin/${CAPABILITIES_BRANCH}`, source: 'origin' };
  } catch {
    return null;
  }
}

async function archiveCapabilities(repoRoot, ref, target) {
  const archive = join(target, 'capabilities.tar');
  await mkdir(target, { recursive: true, mode: 0o700 });
  await git(repoRoot, ['archive', '--format=tar', `--output=${archive}`, ref, 'capabilities']);
  await execFile('tar', ['-xf', archive, '--strip-components=1', '-C', target], { timeout: 30_000, maxBuffer: 512 * 1024 });
  await rm(archive, { force: true });
}

export function validateCapabilityManifest(raw, source = 'unknown') {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw capabilityError(`Capability manifest ${source} must be an object.`);
  const name = String(raw.name || '').trim();
  if (!NAME_RE.test(name)) throw capabilityError(`Capability ${source} has an invalid name; use cap_lower_snake_case.`);
  if (typeof raw.description !== 'string' || !raw.description.trim() || raw.description.length > 4000) throw capabilityError(`Capability ${name} needs a concise description.`);
  if (!raw.arguments || raw.arguments.type !== 'object' || Array.isArray(raw.arguments)) throw capabilityError(`Capability ${name} needs an object JSON schema in arguments.`);
  if (typeof raw.command !== 'string' || !raw.command.trim() || raw.command.length > 8000 || /[\u0000\r\n]/.test(raw.command)) throw capabilityError(`Capability ${name} needs a single-line command.`);
  return { name, description: raw.description.trim(), arguments: raw.arguments, command: raw.command.trim(), source };
}

export async function loadCapabilityTools(root) {
  const toolsDir = join(resolve(root), 'tools');
  const entries = await readdir(toolsDir, { withFileTypes: true }).catch(() => []);
  if (entries.length > MAX_FILES) throw capabilityError(`Too many capability files in ${toolsDir}.`);
  const tools = [];
  const names = new Set();
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const path = join(toolsDir, entry.name);
    let raw;
    try { raw = JSON.parse(await readFile(path, 'utf8')); } catch (error) { throw capabilityError(`Could not parse ${path}: ${error.message}`); }
    const tool = validateCapabilityManifest(raw, path);
    if (names.has(tool.name)) throw capabilityError(`Duplicate capability tool ${tool.name}.`);
    names.add(tool.name);
    tools.push({ ...tool, path });
  }
  return tools;
}

export async function activateCapabilities({ repoRoot, home, logger = null } = {}) {
  const activeRoot = resolve(home, 'capabilities-active');
  const staging = resolve(home, `.capabilities-stage-${process.pid}-${Date.now()}`);
  const branch = await ensureBranchRef(resolve(repoRoot));
  if (!branch) {
    return { ok: true, activeRoot, branch: CAPABILITIES_BRANCH, source: null, tools: [], skipped: true, reason: 'branch-not-found' };
  }
  try {
    await rm(staging, { recursive: true, force: true });
    await archiveCapabilities(resolve(repoRoot), branch.ref, staging);
    const tools = await loadCapabilityTools(staging);
    const oldRoot = `${activeRoot}.previous`;
    await rm(oldRoot, { recursive: true, force: true });
    await rename(activeRoot, oldRoot).catch(() => {});
    await rename(staging, activeRoot);
    await rm(oldRoot, { recursive: true, force: true });
    logger?.info?.('CAPABILITIES', 'Activated capability branch overlay', { branch: branch.ref, tools: tools.map(tool => tool.name) });
    return { ok: true, activeRoot, branch: branch.ref, source: branch.source, tools: await loadCapabilityTools(activeRoot), skipped: false };
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
    logger?.warn?.('CAPABILITIES', 'Capability overlay rejected; retaining previous active overlay', { code: error.code || 'CAPABILITY_INVALID', message: error.message });
    return { ok: false, activeRoot, branch: branch.ref, source: branch.source, tools: await loadCapabilityTools(activeRoot).catch(() => []), skipped: false, error: error.message };
  }
}

export async function capabilityStatus({ repoRoot, home } = {}) {
  const activeRoot = resolve(home, 'capabilities-active');
  const info = await stat(activeRoot).catch(() => null);
  return { branch: CAPABILITIES_BRANCH, activeRoot, active: Boolean(info?.isDirectory()), tools: await loadCapabilityTools(activeRoot).catch(() => []) };
}

export async function stageCapabilityTool({ repoRoot, home, manifest } = {}) {
  const tool = validateCapabilityManifest(manifest, 'staged capability');
  const worktree = resolve(home, `.capabilities-worktree-${process.pid}-${randomUUID().slice(0, 8)}`);
  const target = join(worktree, 'capabilities', 'tools', `${tool.name}.json`);
  let added = false;
  try {
    await git(resolve(repoRoot), ['worktree', 'add', '--force', worktree, CAPABILITIES_BRANCH]);
    added = true;
    await mkdir(join(worktree, 'capabilities', 'tools'), { recursive: true, mode: 0o700 });
    await writeFile(target, `${JSON.stringify({ name: tool.name, description: tool.description, arguments: tool.arguments, command: tool.command }, null, 2)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' }).catch(async error => {
      if (error.code !== 'EEXIST') throw error;
      throw capabilityError(`Capability ${tool.name} already exists on the capabilities branch.`);
    });
    await git(resolve(repoRoot), ['add', '--', `capabilities/tools/${tool.name}.json`]);
    await git(resolve(repoRoot), ['-c', 'user.name=Emma', '-c', 'user.email=emma@localhost', 'commit', '-m', `Add capability ${tool.name}`]);
    return { ok: true, branch: CAPABILITIES_BRANCH, tool: tool.name, message: `Staged ${tool.name} on ${CAPABILITIES_BRANCH}; it will activate on the next fresh boot.` };
  } finally {
    if (added) await git(resolve(repoRoot), ['worktree', 'remove', '--force', worktree]).catch(() => {});
    else await rm(worktree, { recursive: true, force: true }).catch(() => {});
  }
}
