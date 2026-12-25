import os from 'node:os';
import net from 'node:net';
import { resolve, sep } from 'node:path';
import { redact } from '../server/lib/security.mjs';

export const RESOURCE_VERSION = '1.0.0';

export const RESOURCE_CATEGORIES = Object.freeze([
  'skill',
  'skill_repository',
  'skill_directory',
  'package_repository',
  'component_library',
  'starter_template',
  'security_tool',
  'documentation',
  'package',
  'framework',
  'sdk',
  'tool',
  'repository',
  'template',
  'reference',
  'quick_action',
  'procedure'
]);

export const RESOURCE_DOMAINS = Object.freeze([
  'frontend',
  'styling',
  'animation_3d',
  'backend',
  'database',
  'security',
  'android',
  'cross_platform',
  'desktop',
  'linux',
  'devops',
  'testing',
  'ai_agents',
  'automation',
  'performance',
  'accessibility',
  'general'
]);

export const KNOWLEDGE_STATUSES = Object.freeze([
  'verified',
  'experimental',
  'deprecated',
  'unverified'
]);

export const PROVENANCE_TYPES = Object.freeze([
  'official-registry',
  'official-docs',
  'github',
  'skills-ecosystem',
  'local-workspace',
  'directory-seed',
  'verified-task'
]);

export const PACKAGE_ECOSYSTEMS = Object.freeze([
  'npm',
  'pnpm',
  'yarn',
  'pip',
  'uv',
  'cargo',
  'go',
  'maven',
  'gradle',
  'pub',
  'apt-get',
  'dnf',
  'pacman',
  'apk',
  'pkg'
]);

export const VALID_RESOURCE_CATEGORIES = new Set(RESOURCE_CATEGORIES);
export const VALID_RESOURCE_DOMAINS = new Set(RESOURCE_DOMAINS);
export const VALID_ECOSYSTEMS = new Set(PACKAGE_ECOSYSTEMS);

export function makeResourceError(code, message, details = {}) {
  const err = new Error(message);
  err.name = 'ResourceError';
  err.code = String(code || 'RESOURCE_ERROR');
  err.details = details;
  return err;
}

export function resolveResourcesHome(explicitHome = null, env = process.env) {
  const homeDir = resolve(process.env.HOME || os.homedir() || '.');
  const expand = (val) => resolve(String(val).replace(/^\$HOME(?=\/|$)/, homeDir).replace(/^~(?=\/|$)/, homeDir));
  if (explicitHome) return expand(explicitHome);
  if (env?.EMMA_RESOURCES_HOME) return expand(env.EMMA_RESOURCES_HOME);
  const emmaHome = env?.EMMA_HOME ? expand(env.EMMA_HOME) : resolve(homeDir, '.emma');
  return resolve(emmaHome, 'resources');
}

export function isPrivateOrLoopbackHost(hostname = '') {
  const host = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return true;
  if (host === '::1' || host === '0.0.0.0' || host === '::') return true;
  const ipVer = net.isIP(host);
  if (ipVer === 4) {
    const parts = host.split('.').map(n => Number(n));
    const [a, b] = parts;
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (ipVer === 6) {
    if (host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80:') || host.startsWith('::ffff:127.') || host.startsWith('::ffff:10.') || host.startsWith('::ffff:169.254.') || host.startsWith('::ffff:192.168.')) return true;
    if (/^::ffff:172\.(1[6-9]|2\d|3[01])\./.test(host)) return true;
    return false;
  }
  return false;
}

export function assertSafeExternalUrl(rawUrl) {
  const text = String(rawUrl || '').trim();
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    throw makeResourceError('RESOURCE_URL_INVALID', `Invalid URL: "${redact(text).slice(0, 120)}".`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw makeResourceError('RESOURCE_URL_BLOCKED', 'Only http/https external URLs are permitted.');
  }
  if (parsed.username || parsed.password) {
    throw makeResourceError('RESOURCE_URL_BLOCKED', 'URLs containing embedded credentials are not allowed.');
  }
  if (isPrivateOrLoopbackHost(parsed.hostname)) {
    throw makeResourceError('RESOURCE_URL_BLOCKED', `Refusing to fetch private or loopback address "${parsed.hostname}".`);
  }
  return parsed;
}

export function normalizeSlug(raw) {
  const clean = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 96);
  return clean || 'resource';
}

export function tokenize(text = '') {
  return [...new Set(
    String(text || '')
      .toLowerCase()
      .replace(/[^a-z0-9@._/+:-]+/g, ' ')
      .split(/\s+/)
      .filter(t => t.length >= 2 && t.length <= 64)
  )];
}

export function safeJoinInside(baseDir, subPath) {
  const base = resolve(baseDir);
  const target = resolve(base, String(subPath || ''));
  if (target !== base && !target.startsWith(base + sep)) {
    throw makeResourceError('RESOURCE_PATH_ESCAPE', 'Path escapes the resources storage directory.');
  }
  return target;
}

export function redactRecord(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  try {
    return JSON.parse(redact(JSON.stringify(obj)));
  } catch {
    return {};
  }
}

export function sanitizePackageName(name) {
  const clean = String(name || '').trim();
  if (!clean || clean.startsWith('-') || !/^[a-zA-Z0-9@._/+:~=-]{1,140}$/.test(clean)) {
    throw makeResourceError('RESOURCE_PACKAGE_INVALID', `Invalid package name "${redact(clean).slice(0, 60)}".`);
  }
  return clean;
}

export function sanitizeVersionSpec(version) {
  if (version === undefined || version === null || version === '') return null;
  const clean = String(version).trim();
  if (!/^[a-zA-Z0-9._+~^<>=-]{1,64}$/.test(clean)) {
    throw makeResourceError('RESOURCE_VERSION_INVALID', `Invalid version specification "${redact(clean).slice(0, 40)}".`);
  }
  return clean;
}
