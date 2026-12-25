import { chmod, cp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  KNOWLEDGE_STATUSES,
  PROVENANCE_TYPES,
  VALID_RESOURCE_CATEGORIES,
  VALID_RESOURCE_DOMAINS,
  makeResourceError,
  normalizeSlug,
  redactRecord,
  safeJoinInside,
  tokenize
} from './constants.mjs';

async function writeJsonAtomic(filePath, data) {
  const tmp = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  await rename(tmp, filePath);
  await chmod(filePath, 0o600).catch(() => {});
}

export function normalizeResourceRecord(raw = {}, existing = null) {
  const name = String(raw.name || existing?.name || '').trim().slice(0, 160);
  if (!name) throw makeResourceError('RESOURCE_INVALID', 'Resource record requires a name.');
  const category = VALID_RESOURCE_CATEGORIES.has(raw.category)
    ? raw.category
    : (existing?.category || 'reference');
  const domain = VALID_RESOURCE_DOMAINS.has(raw.domain)
    ? raw.domain
    : (existing?.domain || 'general');
  const id = String(raw.id || existing?.id || `${category}:${normalizeSlug(raw.ecosystem ? `${raw.ecosystem}-${raw.packageName || name}` : name)}`).slice(0, 140);
  const provenance = PROVENANCE_TYPES.includes(raw.provenance)
    ? raw.provenance
    : (existing?.provenance || 'local-workspace');
  const knowledgeStatus = KNOWLEDGE_STATUSES.includes(raw.knowledgeStatus)
    ? raw.knowledgeStatus
    : (existing?.knowledgeStatus || 'unverified');
  const now = new Date().toISOString();

  const tags = [...new Set([...(existing?.tags || []), ...(Array.isArray(raw.tags) ? raw.tags : [])]
    .map(t => String(t || '').trim().toLowerCase())
    .filter(Boolean)
    .slice(0, 30))];

  const updateHistory = Array.isArray(raw.updateHistory)
    ? raw.updateHistory.slice(-25)
    : (Array.isArray(existing?.updateHistory) ? existing.updateHistory.slice(-25) : []);

  return {
    id,
    name,
    category,
    domain,
    owner: raw.owner ?? existing?.owner ?? null,
    ecosystem: raw.ecosystem || existing?.ecosystem || null,
    packageName: raw.packageName || existing?.packageName || null,
    description: String(raw.description ?? existing?.description ?? '').trim().slice(0, 600),
    officialUrl: raw.officialUrl || existing?.officialUrl || null,
    repositoryUrl: raw.repositoryUrl || existing?.repositoryUrl || null,
    docsUrl: raw.docsUrl || existing?.docsUrl || null,
    llmsTxtUrl: raw.llmsTxtUrl || existing?.llmsTxtUrl || null,
    sourceRepo: raw.sourceRepo ?? existing?.sourceRepo ?? null,
    sourceRef: raw.sourceRef ?? existing?.sourceRef ?? null,
    sourceCommit: raw.sourceCommit ?? existing?.sourceCommit ?? null,
    skillPath: raw.skillPath ?? existing?.skillPath ?? null,
    contentHash: raw.contentHash ?? existing?.contentHash ?? null,
    latestVersion: raw.latestVersion ?? existing?.latestVersion ?? null,
    installedVersion: raw.installedVersion ?? existing?.installedVersion ?? null,
    installed: raw.installed !== undefined ? Boolean(raw.installed) : Boolean(existing?.installed),
    active: raw.active !== undefined ? Boolean(raw.active) : (existing?.active !== undefined ? Boolean(existing.active) : Boolean(raw.installed ?? existing?.installed)),
    installLocation: raw.installLocation ?? existing?.installLocation ?? null,
    installedFiles: Array.isArray(raw.installedFiles) ? raw.installedFiles.slice(0, 40) : (existing?.installedFiles || []),
    license: raw.license ?? existing?.license ?? null,
    attribution: raw.attribution ?? existing?.attribution ?? null,
    runtimeRequirements: raw.runtimeRequirements ?? existing?.runtimeRequirements ?? null,
    supportedPlatforms: Array.isArray(raw.supportedPlatforms) ? raw.supportedPlatforms : (existing?.supportedPlatforms || []),
    dependencies: Array.isArray(raw.dependencies) ? raw.dependencies.slice(0, 80) : (existing?.dependencies || []),
    maintenanceStatus: raw.maintenanceStatus || existing?.maintenanceStatus || 'unknown',
    securityStatus: redactRecord(raw.securityStatus || existing?.securityStatus || { checked: false, status: 'unknown', risk: 'unknown', findings: [] }),
    installInstructions: raw.installInstructions ?? existing?.installInstructions ?? null,
    compatibility: raw.compatibility ?? existing?.compatibility ?? null,
    integrity: raw.integrity ?? existing?.integrity ?? null,
    provenance,
    knowledgeStatus,
    deprecated: raw.deprecated !== undefined ? Boolean(raw.deprecated) : Boolean(existing?.deprecated),
    deprecatedReason: raw.deprecatedReason ?? existing?.deprecatedReason ?? null,
    tags,
    updateHistory,
    useCount: Number(existing?.useCount || 0) + (raw.incrementUse ? 1 : 0),
    lastUsedAt: raw.incrementUse ? now : (existing?.lastUsedAt || null),
    createdAt: existing?.createdAt || now,
    updatedAt: now
  };
}

/**
 * Persistent unified resource registry.
 * Keeps structured metadata strictly separated from downloaded docs/skills/backups/cache artifacts.
 */
export class ResourceRegistry {
  constructor(home) {
    this.home = resolve(home);
    this.registryFile = join(this.home, 'registry.json');
    this.cacheDir = join(this.home, 'cache');
    this.docsDir = join(this.home, 'docs');
    this.skillsDir = join(this.home, 'skills');
    this.backupsDir = join(this.home, 'backups');
    this.records = new Map();
    this.invertedIndex = new Map();
    this.initialized = false;
  }

  async ensureDirs() {
    for (const dir of [this.home, this.cacheDir, this.docsDir, this.skillsDir, this.backupsDir]) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await chmod(dir, 0o700).catch(() => {});
    }
  }

  async open() {
    await this.ensureDirs();
    const raw = await readFile(this.registryFile, 'utf8').then(t => JSON.parse(t), () => null);
    this.records.clear();
    if (Array.isArray(raw?.resources)) {
      for (const item of raw.resources) {
        if (!item?.id || !item?.name) continue;
        try {
          const rec = normalizeResourceRecord(item, null);
          this.records.set(rec.id, rec);
        } catch {}
      }
    }
    this.#rebuildIndex();
    this.initialized = true;
    return this;
  }

  #tokensFor(rec) {
    return tokenize([
      rec.id, rec.name, rec.category, rec.domain, rec.owner || '', rec.sourceRepo || '',
      rec.ecosystem || '', rec.packageName || '', rec.description || '', ...(rec.tags || [])
    ].join(' '));
  }

  #indexRecord(rec) {
    for (const tok of this.#tokensFor(rec)) {
      let bucket = this.invertedIndex.get(tok);
      if (!bucket) {
        bucket = new Set();
        this.invertedIndex.set(tok, bucket);
      }
      bucket.add(rec.id);
    }
  }

  #unindexRecord(rec) {
    if (!rec) return;
    for (const tok of this.#tokensFor(rec)) {
      const bucket = this.invertedIndex.get(tok);
      if (bucket) {
        bucket.delete(rec.id);
        if (bucket.size === 0) this.invertedIndex.delete(tok);
      }
    }
  }

  #rebuildIndex() {
    this.invertedIndex.clear();
    for (const rec of this.records.values()) {
      this.#indexRecord(rec);
    }
  }

  async #persist() {
    await this.ensureDirs();
    await writeJsonAtomic(this.registryFile, {
      version: 2,
      updatedAt: new Date().toISOString(),
      resources: [...this.records.values()]
    });
  }

  async upsert(rawRecord) {
    const existing = rawRecord?.id ? this.records.get(rawRecord.id) : null;
    if (existing) this.#unindexRecord(existing);
    const next = normalizeResourceRecord(rawRecord, existing);
    this.records.set(next.id, next);
    this.#indexRecord(next);
    await this.#persist();
    return { record: structuredClone(next), created: !existing };
  }

  get(id) {
    const found = this.records.get(String(id || ''));
    return found ? structuredClone(found) : null;
  }

  async remove(id) {
    const existing = this.records.get(String(id || ''));
    if (!existing) return { removed: false, id };
    this.#unindexRecord(existing);
    this.records.delete(existing.id);
    await this.#persist();
    return { removed: true, id: existing.id };
  }

  async recordUsage(id) {
    const existing = this.records.get(String(id || ''));
    if (!existing) return null;
    return (await this.upsert({ ...existing, incrementUse: true })).record;
  }

  search(query = '', { category = null, domain = null, ecosystem = null, installedOnly = false, activeOnly = false, limit = 20 } = {}) {
    const tokens = tokenize(query);
    let candidateIds;
    if (tokens.length === 0) {
      candidateIds = [...this.records.keys()];
    } else {
      const scoreMap = new Map();
      for (const tok of tokens) {
        for (const [indexedTok, ids] of this.invertedIndex.entries()) {
          const weight = indexedTok === tok ? 4 : (indexedTok.includes(tok) && tok.length >= 3 ? 2 : 0);
          if (!weight) continue;
          for (const id of ids) {
            scoreMap.set(id, (scoreMap.get(id) || 0) + weight);
          }
        }
      }
      candidateIds = [...scoreMap.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id);
    }

    const out = [];
    for (const id of candidateIds) {
      const rec = this.records.get(id);
      if (!rec) continue;
      if (category && rec.category !== category) continue;
      if (domain && rec.domain !== domain) continue;
      if (ecosystem && rec.ecosystem !== ecosystem) continue;
      if (installedOnly && !rec.installed) continue;
      if (activeOnly && !rec.active) continue;
      out.push(structuredClone(rec));
      if (out.length >= Math.min(120, Math.max(1, Number(limit) || 20))) break;
    }
    return out;
  }

  stats() {
    const byCategory = {};
    const byDomain = {};
    let installedCount = 0;
    let activeSkillsCount = 0;
    let verifiedCount = 0;
    for (const rec of this.records.values()) {
      byCategory[rec.category] = (byCategory[rec.category] || 0) + 1;
      byDomain[rec.domain] = (byDomain[rec.domain] || 0) + 1;
      if (rec.installed) installedCount += 1;
      if (rec.category === 'skill' && rec.active) activeSkillsCount += 1;
      if (rec.knowledgeStatus === 'verified') verifiedCount += 1;
    }
    return {
      total: this.records.size,
      installedCount,
      activeSkillsCount,
      verifiedCount,
      indexedTokens: this.invertedIndex.size,
      byCategory,
      byDomain
    };
  }

  async writeCache(key, data, { ttlMs = 3600_000 } = {}) {
    await this.ensureDirs();
    const safeKey = normalizeSlug(key);
    const file = safeJoinInside(this.cacheDir, `${safeKey}.json`);
    await writeJsonAtomic(file, {
      key,
      expiresAt: Date.now() + Math.max(1000, Number(ttlMs) || 3600_000),
      data
    });
    return file;
  }

  async readCache(key) {
    const safeKey = normalizeSlug(key);
    const file = safeJoinInside(this.cacheDir, `${safeKey}.json`);
    const parsed = await readFile(file, 'utf8').then(t => JSON.parse(t), () => null);
    if (!parsed || typeof parsed !== 'object') return null;
    if (Date.now() > Number(parsed.expiresAt || 0)) {
      await rm(file, { force: true }).catch(() => {});
      return null;
    }
    return parsed.data;
  }

  async saveDocArtifact(slug, content, meta = {}) {
    await this.ensureDirs();
    const safe = normalizeSlug(slug);
    const file = safeJoinInside(this.docsDir, `${safe}.md`);
    const metaFile = safeJoinInside(this.docsDir, `${safe}.meta.json`);
    await writeFile(file, String(content || '').slice(0, 250_000), { encoding: 'utf8', mode: 0o600 });
    await writeJsonAtomic(metaFile, { ...meta, slug: safe, savedAt: new Date().toISOString() });
    return { path: file, metaPath: metaFile };
  }

  async saveSkillArtifact(slug, markdown, metadata = {}) {
    await this.ensureDirs();
    const safe = normalizeSlug(slug);
    const dir = safeJoinInside(this.skillsDir, safe);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const skillPath = join(dir, 'SKILL.md');
    const metaPath = join(dir, 'meta.json');
    await writeFile(skillPath, String(markdown || '').slice(0, 200_000), { encoding: 'utf8', mode: 0o600 });
    await writeJsonAtomic(metaPath, { ...metadata, slug: safe, savedAt: new Date().toISOString() });
    return { dir, skillPath, metaPath, files: ['SKILL.md', 'meta.json'] };
  }

  async saveAdaptedSkillBundle(slug, { adaptedMarkdown, originalMarkdown = null, supportingFiles = [], metadata = {} } = {}) {
    await this.ensureDirs();
    const safe = normalizeSlug(slug);
    const dir = safeJoinInside(this.skillsDir, safe);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const skillPath = join(dir, 'SKILL.md');
    const metaPath = join(dir, 'meta.json');
    const savedFiles = ['SKILL.md', 'meta.json'];

    await writeFile(skillPath, String(adaptedMarkdown || '').slice(0, 200_000), { encoding: 'utf8', mode: 0o600 });
    if (originalMarkdown !== null && originalMarkdown !== undefined) {
      const origPath = join(dir, 'ORIGINAL_SKILL.md');
      await writeFile(origPath, String(originalMarkdown).slice(0, 200_000), { encoding: 'utf8', mode: 0o600 });
      savedFiles.push('ORIGINAL_SKILL.md');
    }
    // Store supporting files safely under files/ with non-executable 0o600 permissions.
    for (const sf of (Array.isArray(supportingFiles) ? supportingFiles.slice(0, 20) : [])) {
      if (!sf?.path || sf.content === undefined) continue;
      const dest = safeJoinInside(join(dir, 'files'), sf.path);
      await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
      await writeFile(dest, String(sf.content).slice(0, 128_000), { encoding: 'utf8', mode: 0o600 });
      savedFiles.push(`files/${sf.path}`);
    }
    await writeJsonAtomic(metaPath, { ...metadata, slug: safe, files: savedFiles, savedAt: new Date().toISOString() });
    return { dir, skillPath, metaPath, files: savedFiles };
  }

  async readSkillArtifact(slug) {
    const safe = normalizeSlug(slug);
    const dir = safeJoinInside(this.skillsDir, safe);
    const skillPath = join(dir, 'SKILL.md');
    if (!existsSync(skillPath)) return null;
    const markdown = await readFile(skillPath, 'utf8');
    const meta = await readFile(join(dir, 'meta.json'), 'utf8').then(t => JSON.parse(t), () => ({}));
    return { slug: safe, dir, skillPath, markdown, meta };
  }

  async backupSkillArtifact(slug) {
    await this.ensureDirs();
    const safe = normalizeSlug(slug);
    const srcDir = safeJoinInside(this.skillsDir, safe);
    if (!existsSync(srcDir)) return null;
    const backupDir = safeJoinInside(this.backupsDir, `${safe}.prev`);
    await rm(backupDir, { recursive: true, force: true }).catch(() => {});
    await cp(srcDir, backupDir, { recursive: true });
    return backupDir;
  }

  async restoreSkillArtifact(slug) {
    const safe = normalizeSlug(slug);
    const backupDir = safeJoinInside(this.backupsDir, `${safe}.prev`);
    if (!existsSync(backupDir)) return false;
    const destDir = safeJoinInside(this.skillsDir, safe);
    await rm(destDir, { recursive: true, force: true }).catch(() => {});
    await cp(backupDir, destDir, { recursive: true });
    return true;
  }

  async removeSkillArtifact(slug) {
    const safe = normalizeSlug(slug);
    const dir = safeJoinInside(this.skillsDir, safe);
    if (!existsSync(dir)) return false;
    await rm(dir, { recursive: true, force: true });
    return true;
  }

  async cleanupExpiredCache() {
    await this.ensureDirs();
    const entries = await readdir(this.cacheDir).catch(() => []);
    let removed = 0;
    for (const name of entries) {
      if (!name.endsWith('.json')) continue;
      const file = safeJoinInside(this.cacheDir, name);
      const parsed = await readFile(file, 'utf8').then(t => JSON.parse(t), () => null);
      if (!parsed || Date.now() > Number(parsed.expiresAt || 0)) {
        await rm(file, { force: true }).catch(() => {});
        removed += 1;
      }
    }
    return { removed };
  }

  async integrityCheck() {
    const issues = [];
    for (const dir of [this.home, this.cacheDir, this.docsDir, this.skillsDir, this.backupsDir]) {
      const info = await stat(dir).catch(() => null);
      if (!info?.isDirectory()) issues.push({ code: 'RESOURCE_DIR_MISSING', path: dir });
    }
    return { ok: issues.length === 0, issues };
  }
}
