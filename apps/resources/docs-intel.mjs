import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Extracts structured knowledge from Markdown, llms.txt, and sanitized HTML documentation
 * without downloading or mirroring entire documentation sites.
 */

export function stripHtmlToText(html = '') {
  return String(html || '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_, inner) => `\n\`\`\`\n${inner.replace(/<[^>]+>/g, '')}\n\`\`\`\n`)
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_, level, inner) => `\n${'#'.repeat(Number(level))} ${inner.replace(/<[^>]+>/g, '').trim()}\n`)
    .replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_, inner) => `\n- ${inner.replace(/<[^>]+>/g, '').trim()}`)
    .replace(/<\/?(?:p|div|section|article|br|tr)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function parseLlmsTxt(markdown = '') {
  const lines = String(markdown || '').split(/\r?\n/);
  let title = '';
  const links = [];
  let section = 'Overview';
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (!title && line.startsWith('# ')) {
      title = line.slice(2).trim();
      continue;
    }
    if (line.startsWith('## ')) {
      section = line.slice(3).trim();
      continue;
    }
    const match = line.match(/^[-*]\s*\[([^\]]+)\]\((https?:\/\/[^\s)]+|\/[^\s)]+)\)(?:\s*:\s*(.+))?$/);
    if (match) {
      links.push({
        section,
        title: match[1].trim(),
        url: match[2].trim(),
        description: (match[3] || '').trim()
      });
    }
  }
  return { title, linkCount: links.length, links: links.slice(0, 200) };
}

export function extractMarkdownSections(text = '') {
  const lines = String(text || '').split(/\r?\n/);
  const sections = [];
  let current = { heading: 'Introduction', level: 1, lines: [] };
  let inFence = false;
  for (const line of lines) {
    if (/^\s*```/.test(line)) inFence = !inFence;
    const h = !inFence ? line.match(/^(#{1,4})\s+(.+)$/) : null;
    if (h) {
      if (current.lines.join('\n').trim()) sections.push({ heading: current.heading, level: current.level, content: current.lines.join('\n').trim() });
      current = { heading: h[2].trim(), level: h[1].length, lines: [] };
    } else {
      current.lines.push(line);
    }
  }
  if (current.lines.join('\n').trim()) {
    sections.push({ heading: current.heading, level: current.level, content: current.lines.join('\n').trim() });
  }
  return sections;
}

export function extractCodeExamples(text = '', { maxExamples = 12 } = {}) {
  const re = /```([a-zA-Z0-9_+-]*)\n([\s\S]*?)```/g;
  const examples = [];
  let match;
  while ((match = re.exec(String(text || ''))) !== null && examples.length < maxExamples) {
    const code = match[2].trim();
    if (!code) continue;
    examples.push({
      language: (match[1] || 'text').toLowerCase(),
      code: code.slice(0, 2500)
    });
  }
  return examples;
}

export function detectDeprecatedSignals(text = '') {
  const signals = [];
  const patterns = [
    /\bdeprecated\b[^.\n]{0,160}/gi,
    /\bremoved\s+in\s+v?\d+[^.\n]{0,120}/gi,
    /\bmigrat(?:e|ed|ing)\s+(?:from|to)\b[^.\n]{0,140}/gi,
    /\blegacy\s+api\b[^.\n]{0,120}/gi,
    /\bno\s+longer\s+(?:supported|recommended)\b[^.\n]{0,120}/gi
  ];
  for (const pat of patterns) {
    let m;
    while ((m = pat.exec(String(text || ''))) !== null && signals.length < 15) {
      const clean = m[0].replace(/\s+/g, ' ').trim();
      if (!signals.includes(clean)) signals.push(clean);
    }
  }
  return signals;
}

export function searchDocSections(text = '', query = '', { limit = 5, maxSectionChars = 1800 } = {}) {
  const sections = extractMarkdownSections(text);
  const tokens = String(query || '').toLowerCase().split(/[^a-z0-9._-]+/).filter(t => t.length >= 2);
  if (!tokens.length) {
    return sections.slice(0, limit).map(s => ({ heading: s.heading, level: s.level, excerpt: s.content.slice(0, maxSectionChars) }));
  }
  const scored = [];
  for (const s of sections) {
    const hLow = s.heading.toLowerCase();
    const cLow = s.content.toLowerCase();
    let score = 0;
    for (const tok of tokens) {
      if (hLow.includes(tok)) score += 6;
      if (cLow.includes(tok)) score += 2;
    }
    if (score > 0) scored.push({ score, heading: s.heading, level: s.level, excerpt: s.content.slice(0, maxSectionChars) });
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, limit);
}

export async function detectInstalledProjectDeps(projectRoot) {
  const result = {
    projectRoot,
    packageManager: null,
    lockfiles: [],
    npmDependencies: {},
    pythonDependencies: [],
    cargoDependencies: [],
    hasGoMod: false,
    hasPubspec: false,
    hasGradle: false
  };

  const pkgText = await readFile(join(projectRoot, 'package.json'), 'utf8').catch(() => null);
  if (pkgText) {
    try {
      const pkg = JSON.parse(pkgText);
      result.npmDependencies = {
        ...(pkg.dependencies || {}),
        ...(pkg.devDependencies || {})
      };
    } catch {}
  }

  for (const [file, mgr] of [
    ['pnpm-lock.yaml', 'pnpm'],
    ['bun.lock', 'bun'],
    ['bun.lockb', 'bun'],
    ['yarn.lock', 'yarn'],
    ['package-lock.json', 'npm']
  ]) {
    const ok = await readFile(join(projectRoot, file), 'utf8').then(() => true, () => false);
    if (ok) {
      result.lockfiles.push(file);
      if (!result.packageManager) result.packageManager = mgr;
    }
  }
  if (!result.packageManager && pkgText) result.packageManager = 'npm';

  const reqText = await readFile(join(projectRoot, 'requirements.txt'), 'utf8').catch(() => null);
  if (reqText) {
    result.pythonDependencies = reqText.split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#')).slice(0, 100);
    if (!result.packageManager) result.packageManager = 'pip';
  }

  const cargoText = await readFile(join(projectRoot, 'Cargo.toml'), 'utf8').catch(() => null);
  if (cargoText) {
    const depsBlock = cargoText.match(/\[dependencies\]([\s\S]*?)(?:\n\[|$)/i);
    if (depsBlock) {
      result.cargoDependencies = depsBlock[1]
        .split(/\r?\n/)
        .map(l => l.trim().match(/^([a-zA-Z0-9_-]+)\s*=/)?.[1])
        .filter(Boolean);
    }
    if (!result.packageManager) result.packageManager = 'cargo';
  }

  result.hasGoMod = await readFile(join(projectRoot, 'go.mod'), 'utf8').then(() => true, () => false);
  result.hasPubspec = await readFile(join(projectRoot, 'pubspec.yaml'), 'utf8').then(() => true, () => false);
  result.hasGradle = await readFile(join(projectRoot, 'build.gradle'), 'utf8').then(() => true, () => false)
    || await readFile(join(projectRoot, 'build.gradle.kts'), 'utf8').then(() => true, () => false);
  if (!result.packageManager) {
    if (result.hasGoMod) result.packageManager = 'go';
    else if (result.hasPubspec) result.packageManager = 'pub';
    else if (result.hasGradle) result.packageManager = 'gradle';
  }
  return result;
}
