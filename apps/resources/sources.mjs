import { readFile, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { assertSafeExternalUrl, makeResourceError, normalizeSlug } from './constants.mjs';
import { detectDeprecatedSignals, extractCodeExamples, parseLlmsTxt, searchDocSections, stripHtmlToText } from './docs-intel.mjs';

const DEFAULT_TIMEOUT_MS = 6000;
const MAX_FETCH_BYTES = 512 * 1024;

async function safeFetch(rawUrl, { fetchImpl = fetch, timeoutMs = DEFAULT_TIMEOUT_MS, headers = {}, accept = 'application/json, text/plain, text/markdown, text/html;q=0.8', maxRedirects = 5 } = {}) {
  let currentUrl = assertSafeExternalUrl(rawUrl).toString();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(500, Math.min(20_000, timeoutMs)));
  timer.unref?.();
  try {
    let res = null;
    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      res = await fetchImpl(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          'user-agent': 'EMMA-Resource-Intelligence/1.0',
          accept,
          ...headers
        }
      });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers?.get?.('location');
        if (!loc) {
          throw makeResourceError('RESOURCE_URL_INVALID', 'Redirect response missing Location header.');
        }
        if (hop >= maxRedirects) {
          throw makeResourceError('RESOURCE_URL_BLOCKED', 'Exceeded maximum redirect count.');
        }
        currentUrl = assertSafeExternalUrl(new URL(loc, currentUrl).toString()).toString();
        continue;
      }
      break;
    }
    if (res.url && res.url !== currentUrl) {
      currentUrl = assertSafeExternalUrl(res.url).toString();
    }
    if (!res.ok) {
      return { ok: false, status: res.status, url: currentUrl, text: '', contentType: '' };
    }
    const contentType = String(res.headers?.get?.('content-type') || '');
    const buf = Buffer.from(await res.arrayBuffer());
    const text = buf.subarray(0, MAX_FETCH_BYTES).toString('utf8');
    return { ok: true, status: res.status, url: currentUrl, text, contentType, truncated: buf.length > MAX_FETCH_BYTES };
  } finally {
    clearTimeout(timer);
  }
}

export function parseSkillFrontmatter(markdown = '') {
  const raw = String(markdown || '');
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!match) return { meta: {}, body: raw };
  const meta = {};
  for (const line of match[1].split(/\r?\n/)) {
    const kv = line.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
    if (kv) {
      meta[kv[1].trim()] = kv[2].trim().replace(/^["']|["']$/g, '');
    }
  }
  return { meta, body: raw.slice(match[0].length) };
}

export function createNpmSourceAdapter({ fetchImpl = fetch } = {}) {
  return {
    id: 'npm',
    categories: ['package', 'framework', 'sdk', 'tool'],
    async search(query, { limit = 8 } = {}) {
      const url = `https://registry.npmjs.org/-/v1/search?text=${encodeURIComponent(query)}&size=${Math.min(20, Math.max(1, limit))}`;
      const res = await safeFetch(url, { fetchImpl });
      if (!res.ok) return [];
      const data = JSON.parse(res.text);
      return (data.objects || []).map(obj => {
        const p = obj.package || {};
        return {
          id: `package:npm-${normalizeSlug(p.name)}`,
          name: p.name,
          packageName: p.name,
          category: 'package',
          ecosystem: 'npm',
          description: p.description || '',
          latestVersion: p.version || null,
          officialUrl: p.links?.homepage || p.links?.npm || null,
          repositoryUrl: p.links?.repository || null,
          docsUrl: p.links?.homepage || null,
          tags: Array.isArray(p.keywords) ? p.keywords.slice(0, 10) : [],
          maintenanceStatus: obj.score?.detail?.maintenance >= 0.6 ? 'active' : 'moderate',
          installInstructions: `npm install ${p.name}@${p.version || 'latest'}`,
          provenance: 'official-registry',
          knowledgeStatus: 'verified'
        };
      });
    },
    async inspect(packageName) {
      const encoded = encodeURIComponent(packageName).replace(/^%40/, '@');
      const url = `https://registry.npmjs.org/${encoded}/latest`;
      const res = await safeFetch(url, { fetchImpl, accept: 'application/json' });
      if (!res.ok) return null;
      const data = JSON.parse(res.text);
      const isPackument = Boolean(data['dist-tags'] && data.versions);
      const latest = isPackument ? data['dist-tags']?.latest : (data.version || null);
      const meta = isPackument ? (latest ? data.versions?.[latest] : null) : data;
      const repoRaw = meta?.repository || data.repository;
      const repoUrl = typeof repoRaw === 'string'
        ? repoRaw.replace(/^git\+/, '').replace(/\.git$/, '')
        : (repoRaw?.url || '').replace(/^git\+/, '').replace(/\.git$/, '') || null;
      const modifiedAt = data.time?.modified || null;
      const daysSince = modifiedAt ? (Date.now() - Date.parse(modifiedAt)) / 86_400_000 : null;
      return {
        id: `package:npm-${normalizeSlug(data.name || packageName)}`,
        name: data.name || packageName,
        packageName: data.name || packageName,
        category: 'package',
        ecosystem: 'npm',
        description: meta?.description || data.description || '',
        latestVersion: latest || null,
        license: meta?.license || data.license || null,
        officialUrl: meta?.homepage || data.homepage || `https://www.npmjs.com/package/${data.name || packageName}`,
        repositoryUrl: repoUrl,
        docsUrl: meta?.homepage || data.homepage || null,
        runtimeRequirements: meta?.engines ? JSON.stringify(meta.engines) : null,
        dependencies: Object.keys(meta?.dependencies || {}).slice(0, 60),
        integrity: meta?.dist?.integrity || meta?.dist?.shasum || null,
        deprecated: Boolean(meta?.deprecated),
        deprecatedReason: meta?.deprecated ? String(meta.deprecated).slice(0, 240) : null,
        maintenanceStatus: meta?.deprecated ? 'deprecated' : (daysSince !== null && daysSince < 365 ? 'active' : (daysSince !== null && daysSince > 900 ? 'stale' : 'moderate')),
        installInstructions: `npm install ${data.name || packageName}@${latest || 'latest'}`,
        provenance: 'official-registry',
        knowledgeStatus: 'verified'
      };
    }
  };
}

export function createPypiSourceAdapter({ fetchImpl = fetch } = {}) {
  return {
    id: 'pypi',
    categories: ['package', 'framework', 'sdk', 'tool'],
    async search(query) {
      // PyPI has no JSON keyword search endpoint; probe exact package name directly without fabricating matches.
      const pkg = await this.inspect(String(query || '').trim().toLowerCase().replace(/\s+/g, '-'));
      return pkg ? [pkg] : [];
    },
    async inspect(packageName) {
      const clean = String(packageName || '').trim().toLowerCase();
      if (!/^[a-z0-9._-]+$/.test(clean)) return null;
      const res = await safeFetch(`https://pypi.org/pypi/${encodeURIComponent(clean)}/json`, { fetchImpl });
      if (!res.ok) return null;
      const data = JSON.parse(res.text);
      const info = data.info || {};
      const urls = info.project_urls || {};
      const latest = info.version || null;
      const files = latest && Array.isArray(data.releases?.[latest]) ? data.releases[latest] : [];
      const wheel = files.find(f => f.packagetype === 'bdist_wheel') || files[0] || null;
      return {
        id: `package:pip-${normalizeSlug(info.name || clean)}`,
        name: info.name || clean,
        packageName: info.name || clean,
        category: 'package',
        ecosystem: 'pip',
        description: info.summary || '',
        latestVersion: latest,
        license: info.license || null,
        officialUrl: info.home_page || urls.Homepage || `https://pypi.org/project/${info.name || clean}/`,
        repositoryUrl: urls.Source || urls.Repository || urls.GitHub || null,
        docsUrl: urls.Documentation || info.docs_url || null,
        runtimeRequirements: info.requires_python || null,
        dependencies: Array.isArray(info.requires_dist) ? info.requires_dist.slice(0, 50) : [],
        integrity: wheel?.digests?.sha256 ? `sha256:${wheel.digests.sha256}` : null,
        maintenanceStatus: info.yanked ? 'deprecated' : 'active',
        deprecated: Boolean(info.yanked),
        installInstructions: `pip3 install ${info.name || clean}==${latest || ''}`.replace(/==$/, ''),
        provenance: 'official-registry',
        knowledgeStatus: 'verified'
      };
    }
  };
}

export function createCratesSourceAdapter({ fetchImpl = fetch } = {}) {
  return {
    id: 'crates',
    categories: ['package', 'framework', 'tool'],
    async search(query, { limit = 6 } = {}) {
      const res = await safeFetch(`https://crates.io/api/v1/crates?q=${encodeURIComponent(query)}&per_page=${Math.min(15, Math.max(1, limit))}`, { fetchImpl });
      if (!res.ok) return [];
      const data = JSON.parse(res.text);
      return (data.crates || []).map(c => ({
        id: `package:cargo-${normalizeSlug(c.id)}`,
        name: c.name || c.id,
        packageName: c.id,
        category: 'package',
        ecosystem: 'cargo',
        description: c.description || '',
        latestVersion: c.max_stable_version || c.newest_version || null,
        officialUrl: c.homepage || `https://crates.io/crates/${c.id}`,
        repositoryUrl: c.repository || null,
        docsUrl: c.documentation || `https://docs.rs/${c.id}`,
        installInstructions: `cargo add ${c.id}@${c.max_stable_version || c.newest_version || ''}`.replace(/@$/, ''),
        maintenanceStatus: 'active',
        provenance: 'official-registry',
        knowledgeStatus: 'verified'
      }));
    },
    async inspect(name) {
      const res = await safeFetch(`https://crates.io/api/v1/crates/${encodeURIComponent(name)}`, { fetchImpl });
      if (!res.ok) return null;
      const data = JSON.parse(res.text);
      const c = data.crate;
      if (!c) return null;
      return {
        id: `package:cargo-${normalizeSlug(c.id)}`,
        name: c.name || c.id,
        packageName: c.id,
        category: 'package',
        ecosystem: 'cargo',
        description: c.description || '',
        latestVersion: c.max_stable_version || c.newest_version || null,
        officialUrl: c.homepage || `https://crates.io/crates/${c.id}`,
        repositoryUrl: c.repository || null,
        docsUrl: c.documentation || `https://docs.rs/${c.id}`,
        installInstructions: `cargo add ${c.id}@${c.max_stable_version || c.newest_version || ''}`.replace(/@$/, ''),
        provenance: 'official-registry',
        knowledgeStatus: 'verified'
      };
    }
  };
}

export function createPubDevSourceAdapter({ fetchImpl = fetch } = {}) {
  return {
    id: 'pubdev',
    categories: ['package', 'sdk'],
    async search(query) {
      const pkg = await this.inspect(String(query || '').trim().toLowerCase().replace(/\s+/g, '_'));
      return pkg ? [pkg] : [];
    },
    async inspect(name) {
      const clean = String(name || '').trim().toLowerCase();
      if (!/^[a-z0-9_]+$/.test(clean)) return null;
      const res = await safeFetch(`https://pub.dev/api/packages/${encodeURIComponent(clean)}`, { fetchImpl });
      if (!res.ok) return null;
      const data = JSON.parse(res.text);
      const latest = data.latest || {};
      const pubspec = latest.pubspec || {};
      return {
        id: `package:pub-${normalizeSlug(data.name || clean)}`,
        name: data.name || clean,
        packageName: data.name || clean,
        category: 'package',
        ecosystem: 'pub',
        description: pubspec.description || '',
        latestVersion: latest.version || null,
        officialUrl: pubspec.homepage || `https://pub.dev/packages/${data.name || clean}`,
        repositoryUrl: pubspec.repository || null,
        docsUrl: `https://pub.dev/documentation/${data.name || clean}/latest/`,
        runtimeRequirements: pubspec.environment ? JSON.stringify(pubspec.environment) : null,
        dependencies: Object.keys(pubspec.dependencies || {}).slice(0, 40),
        installInstructions: `dart pub add ${data.name || clean}:${latest.version || ''}`.replace(/:$/, ''),
        provenance: 'official-registry',
        knowledgeStatus: 'verified'
      };
    }
  };
}

export function createGoSourceAdapter({ fetchImpl = fetch } = {}) {
  return {
    id: 'go',
    categories: ['package', 'sdk'],
    async search(query) {
      if (!String(query || '').includes('/')) return [];
      const info = await this.inspect(query);
      return info ? [info] : [];
    },
    async inspect(modulePath) {
      const clean = String(modulePath || '').trim();
      if (!/^[a-zA-Z0-9._/-]+$/.test(clean)) return null;
      const res = await safeFetch(`https://proxy.golang.org/${clean}/@latest`, { fetchImpl });
      if (!res.ok) return null;
      const data = JSON.parse(res.text);
      return {
        id: `package:go-${normalizeSlug(clean)}`,
        name: clean,
        packageName: clean,
        category: 'package',
        ecosystem: 'go',
        latestVersion: data.Version || null,
        docsUrl: `https://pkg.go.dev/${clean}`,
        officialUrl: `https://pkg.go.dev/${clean}`,
        installInstructions: `go get ${clean}@${data.Version || 'latest'}`,
        provenance: 'official-registry',
        knowledgeStatus: 'verified'
      };
    }
  };
}

export function createMavenSourceAdapter({ fetchImpl = fetch } = {}) {
  return {
    id: 'maven',
    categories: ['package', 'sdk'],
    async search(query, { limit = 6 } = {}) {
      const res = await safeFetch(`https://search.maven.org/solrsearch/select?q=${encodeURIComponent(query)}&rows=${Math.min(15, Math.max(1, limit))}&wt=json`, { fetchImpl });
      if (!res.ok) return [];
      const data = JSON.parse(res.text);
      return (data.response?.docs || []).map(doc => ({
        id: `package:maven-${normalizeSlug(`${doc.g}-${doc.a}`)}`,
        name: `${doc.g}:${doc.a}`,
        packageName: `${doc.g}:${doc.a}`,
        category: 'package',
        ecosystem: 'maven',
        latestVersion: doc.latestVersion || null,
        officialUrl: `https://central.sonatype.com/artifact/${doc.g}/${doc.a}`,
        installInstructions: `implementation("${doc.g}:${doc.a}:${doc.latestVersion || ''}")`,
        provenance: 'official-registry',
        knowledgeStatus: 'verified'
      }));
    }
  };
}

export function createGitHubSourceAdapter({ fetchImpl = fetch } = {}) {
  return {
    id: 'github',
    categories: ['repository', 'template', 'reference', 'skill'],
    async search(query, { limit = 6, category = 'repository' } = {}) {
      const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(query)}&per_page=${Math.min(15, Math.max(1, limit))}&sort=stars`;
      const res = await safeFetch(url, { fetchImpl, accept: 'application/vnd.github+json' });
      if (!res.ok) return [];
      const data = JSON.parse(res.text);
      return (data.items || []).map(repo => {
        const pushedMs = repo.pushed_at ? Date.parse(repo.pushed_at) : null;
        const daysSince = pushedMs ? (Date.now() - pushedMs) / 86_400_000 : null;
        const maintenanceStatus = repo.archived
          ? 'abandoned'
          : (daysSince !== null && daysSince < 180 ? 'active' : (daysSince !== null && daysSince > 730 ? 'stale' : 'moderate'));
        return {
          id: `${category === 'template' ? 'template' : 'repository'}:gh-${normalizeSlug(repo.full_name)}`,
          name: repo.full_name,
          category: repo.is_template ? 'template' : category,
          description: repo.description || '',
          repositoryUrl: repo.html_url,
          officialUrl: repo.homepage || repo.html_url,
          license: repo.license?.spdx_id || null,
          tags: Array.isArray(repo.topics) ? repo.topics.slice(0, 10) : [],
          deprecated: Boolean(repo.archived),
          deprecatedReason: repo.archived ? 'Repository is archived on GitHub.' : null,
          maintenanceStatus,
          provenance: 'github',
          knowledgeStatus: 'verified'
        };
      });
    }
  };
}

export async function fetchAndAnalyzeDoc(url, { query = '', fetchImpl = fetch } = {}) {
  const prefersText = /(?:llms(?:-full)?\.txt|\.mdx?|\.txt)$/i.test(String(url || '').split('?')[0]);
  const accept = prefersText ? 'text/markdown, text/plain;q=0.9, */*;q=0.5' : 'text/html, application/xhtml+xml, text/plain;q=0.9, */*;q=0.8';
  const res = await safeFetch(url, { fetchImpl, accept });
  if (!res.ok) {
    throw makeResourceError('DOC_FETCH_FAILED', `Could not fetch documentation (HTTP ${res.status || 'error'}).`, { status: res.status, url });
  }
  const isHtml = res.contentType.includes('text/html') || /<!doctype html|<html\b/i.test(res.text.slice(0, 300));
  const cleanText = isHtml ? stripHtmlToText(res.text) : res.text;
  const isLlmsTxt = /llms(?:-full)?\.txt$/i.test(url);
  return {
    url: res.url,
    contentType: res.contentType || 'text/plain',
    truncated: Boolean(res.truncated),
    bytes: Buffer.byteLength(cleanText, 'utf8'),
    ...(isLlmsTxt ? { llmsIndex: parseLlmsTxt(cleanText) } : {}),
    sections: searchDocSections(cleanText, query, { limit: 6 }),
    examples: extractCodeExamples(cleanText, { maxExamples: 8 }),
    deprecationSignals: detectDeprecatedSignals(cleanText),
    rawExcerpt: cleanText.slice(0, 12_000)
  };
}

export async function scanLocalSkills(rootDirs = []) {
  const results = [];
  const skipFiles = new Set(['readme.md', 'index.md']);
  for (const dir of rootDirs) {
    if (!dir || !existsSync(dir)) continue;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith('.md') && !entry.name.startsWith('.') && !skipFiles.has(entry.name.toLowerCase())) {
        const text = await readFile(join(dir, entry.name), 'utf8').catch(() => '');
        const { meta } = parseSkillFrontmatter(text);
        results.push({
          id: `skill:local-${normalizeSlug(entry.name.replace(/\.md$/i, ''))}`,
          name: meta.name || entry.name.replace(/\.md$/i, ''),
          category: 'skill',
          description: meta.description || text.split('\n').find(l => l.trim() && !l.startsWith('#'))?.slice(0, 200) || '',
          installLocation: join(dir, entry.name),
          installed: true,
          active: true,
          provenance: 'local-workspace',
          knowledgeStatus: 'verified'
        });
      } else if (entry.isDirectory()) {
        const skillFile = join(dir, entry.name, 'SKILL.md');
        if (existsSync(skillFile)) {
          const text = await readFile(skillFile, 'utf8').catch(() => '');
          const { meta } = parseSkillFrontmatter(text);
          const sideMeta = await readFile(join(dir, entry.name, 'meta.json'), 'utf8').then(t => JSON.parse(t), () => ({}));
          results.push({
            id: `skill:${normalizeSlug(entry.name)}`,
            name: meta.name || sideMeta.name || entry.name,
            category: 'skill',
            domain: sideMeta.domain || meta.domain || 'general',
            description: meta.description || sideMeta.description || '',
            sourceRepo: sideMeta.sourceRepo || null,
            sourceRef: sideMeta.sourceRef || null,
            sourceCommit: sideMeta.sourceCommit || null,
            skillPath: sideMeta.skillPath || 'SKILL.md',
            contentHash: sideMeta.contentHash || null,
            license: sideMeta.license || meta.license || null,
            officialUrl: sideMeta.sourceUrl || null,
            installLocation: skillFile,
            installed: true,
            active: sideMeta.active !== undefined ? Boolean(sideMeta.active) : true,
            installedFiles: Array.isArray(sideMeta.files) ? sideMeta.files : ['SKILL.md'],
            securityStatus: sideMeta.security || undefined,
            provenance: sideMeta.sourceRepo ? 'skills-ecosystem' : 'local-workspace',
            knowledgeStatus: 'verified'
          });
        }
      }
    }
  }
  return results;
}

export function createDefaultSources({ fetchImpl = fetch } = {}) {
  return [
    createNpmSourceAdapter({ fetchImpl }),
    createPypiSourceAdapter({ fetchImpl }),
    createCratesSourceAdapter({ fetchImpl }),
    createPubDevSourceAdapter({ fetchImpl }),
    createGoSourceAdapter({ fetchImpl }),
    createMavenSourceAdapter({ fetchImpl }),
    createGitHubSourceAdapter({ fetchImpl })
  ];
}
