import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { getDefaultHardwareCoordinator, inferHardwareLane } from '../server/lib/hardware-parallel.mjs';

export const QUICK_ACTIONS_PROJECT_DIR = new URL('../../quick-actions/', import.meta.url).pathname;

export const ALLOWED_QUICK_ACTION_STEP_TOOLS = new Set([
  'whatsapp_operation',
  'manage_sticker_packs',
  'run_command',
  'run_python',
  'save_memory',
  'search_memory',
  'read_file',
  'write_file',
  'list_files',
  'manage_system_update'
]);

const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,48}$/;
const PARAM_NAME_RE = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
const HARDCODED_JID_RE = /\b\d{6,}(?:-\d+)?@(?:s\.whatsapp\.net|c\.us|g\.us|lid|broadcast|newsletter)\b/i;
const HARDCODED_INBOUND_MEDIA_PATH_RE = /(?:^|[\s"'=/])media\/inbound\/\d{10,}-[a-f0-9]{6,}-[^\s"']+/i;
const SECRET_RE = /\b(?:password|passwd|api[_ -]?key|access[_ -]?token|refresh[_ -]?token|secret|private[_ -]?key|bearer\s+[a-z0-9._-]{12,}|nvapi-[a-z0-9_-]{12,}|sk-[a-z0-9_-]{12,})\b/i;
const UNSAFE_SHELL_VALUE_RE = /[\r\n\0;|&$`<>]/;
const QUICK_ACTION_LOCKS = new Map();

async function withQuickActionLock(lockKey, operation) {
  const previous = QUICK_ACTION_LOCKS.get(lockKey) || Promise.resolve();
  let release;
  const current = new Promise(resolve => { release = resolve; });
  QUICK_ACTION_LOCKS.set(lockKey, current);
  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (QUICK_ACTION_LOCKS.get(lockKey) === current) QUICK_ACTION_LOCKS.delete(lockKey);
  }
}

export class QuickActionError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'QuickActionError';
    this.code = code;
    this.details = details;
  }
}

export function normalizeQuickActionSlug(raw) {
  const cleaned = String(raw || '')
    .trim()
    .replace(/^\/+/, '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 49);
  if (!SLUG_RE.test(cleaned)) {
    throw new QuickActionError(
      'QUICK_ACTION_SLUG_INVALID',
      'Quick action name/slug must be 2–49 lowercase letters, digits, or hyphens (e.g. "pull-media" or "/pull-media").'
    );
  }
  return cleaned;
}

function collectStrings(value, out = []) {
  if (typeof value === 'string') {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out);
  } else if (value && typeof value === 'object') {
    for (const item of Object.values(value)) collectStrings(item, out);
  }
  return out;
}

function assertReusableNonFixedStrings(definition) {
  const metadataTexts = [
    definition.slug,
    definition.command,
    definition.title,
    definition.description,
    ...definition.parameters.flatMap(p => [p.name, p.description, p.default === undefined ? '' : String(p.default)])
  ];
  for (const text of metadataTexts) {
    if (SECRET_RE.test(String(text || ''))) {
      throw new QuickActionError('QUICK_ACTION_SECRET_DENIED', 'Credentials, API keys, and tokens must never be stored in quick actions.');
    }
  }
  const stepStrings = collectStrings(definition.steps);
  for (const text of stepStrings) {
    if (SECRET_RE.test(text)) {
      throw new QuickActionError('QUICK_ACTION_SECRET_DENIED', 'Credentials, API keys, and tokens must never be stored in quick action steps.');
    }
    if (HARDCODED_JID_RE.test(text)) {
      throw new QuickActionError(
        'QUICK_ACTION_FIXED_TARGET_DENIED',
        'Quick actions must stay reusable and non-fixed: do not hardcode WhatsApp JIDs (use {{chatId}}, {{targetChat}}, or lookup step output {{steps.group.matches.0.id}} instead).'
      );
    }
    if (HARDCODED_INBOUND_MEDIA_PATH_RE.test(text)) {
      throw new QuickActionError(
        'QUICK_ACTION_FIXED_TARGET_DENIED',
        'Quick actions must stay reusable and non-fixed: do not hardcode inbound media file paths (use pull_media + {{steps.media.path}} or {{mediaPath}} instead).'
      );
    }
  }
}

export function validateQuickActionDefinition(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new QuickActionError('QUICK_ACTION_INVALID', 'Quick action definition must be an object.');
  }
  const slug = normalizeQuickActionSlug(raw.slug || raw.name || raw.command);
  const command = `/${slug}`;
  const title = String(raw.title || slug.replace(/-/g, ' ')).trim().slice(0, 120);
  const description = String(raw.description || '').trim().slice(0, 600);
  if (!description) {
    throw new QuickActionError('QUICK_ACTION_INVALID', 'Provide a clear description of what this reusable quick action does.');
  }

  const rawParams = Array.isArray(raw.parameters) ? raw.parameters : [];
  if (rawParams.length > 16) {
    throw new QuickActionError('QUICK_ACTION_INVALID', 'Quick actions support at most 16 parameters.');
  }
  const seenParams = new Set();
  const parameters = rawParams.map(param => {
    if (typeof param === 'string') {
      const name = param.trim();
      if (!PARAM_NAME_RE.test(name)) {
        throw new QuickActionError('QUICK_ACTION_INVALID', `Invalid parameter name "${param}". Use letters, digits, and underscores.`);
      }
      if (seenParams.has(name)) {
        throw new QuickActionError('QUICK_ACTION_INVALID', `Duplicate parameter name "${name}".`);
      }
      seenParams.add(name);
      return { name, required: false, default: '', description: '' };
    }
    if (!param || typeof param !== 'object') {
      throw new QuickActionError('QUICK_ACTION_INVALID', 'Each parameter definition must be an object.');
    }
    const name = String(param.name || '').trim();
    if (!PARAM_NAME_RE.test(name)) {
      throw new QuickActionError('QUICK_ACTION_INVALID', `Invalid parameter name "${name}". Use letters, digits, and underscores.`);
    }
    if (seenParams.has(name)) {
      throw new QuickActionError('QUICK_ACTION_INVALID', `Duplicate parameter name "${name}".`);
    }
    seenParams.add(name);
    return {
      name,
      required: Boolean(param.required),
      ...(param.default !== undefined && param.default !== null ? { default: String(param.default).slice(0, 300) } : {}),
      description: String(param.description || '').trim().slice(0, 240)
    };
  });

  const rawSteps = Array.isArray(raw.steps) ? raw.steps : [];
  if (rawSteps.length < 1 || rawSteps.length > 12) {
    throw new QuickActionError('QUICK_ACTION_INVALID', 'A quick action must define between 1 and 12 steps.');
  }
  const seenAliases = new Set();
  const steps = rawSteps.map((step, index) => {
    if (!step || typeof step !== 'object' || Array.isArray(step)) {
      throw new QuickActionError('QUICK_ACTION_INVALID', `Step ${index + 1} must be an object.`);
    }
    const tool = String(step.tool || '').trim();
    if (!ALLOWED_QUICK_ACTION_STEP_TOOLS.has(tool)) {
      throw new QuickActionError(
        'QUICK_ACTION_STEP_TOOL_UNSUPPORTED',
        `Step ${index + 1} uses unsupported tool "${tool || '(missing)'}". Allowed quick-action step tools: ${[...ALLOWED_QUICK_ACTION_STEP_TOOLS].join(', ')}.`
      );
    }
    const aliasRaw = String(step.alias || `step_${index + 1}`).trim();
    const alias = /^[A-Za-z0-9_-]{1,40}$/.test(aliasRaw) ? aliasRaw : `step_${index + 1}`;
    if (seenAliases.has(alias)) {
      throw new QuickActionError('QUICK_ACTION_INVALID', `Duplicate step alias "${alias}".`);
    }
    seenAliases.add(alias);
    const args = step.arguments && typeof step.arguments === 'object' && !Array.isArray(step.arguments)
      ? structuredClone(step.arguments)
      : {};
    if (tool === 'whatsapp_operation' && typeof args.operation !== 'string') {
      throw new QuickActionError('QUICK_ACTION_INVALID', `Step ${index + 1} (whatsapp_operation) requires an operation string.`);
    }
    if (tool === 'run_command' && typeof args.command !== 'string') {
      throw new QuickActionError('QUICK_ACTION_INVALID', `Step ${index + 1} (run_command) requires a command string.`);
    }
    if (tool === 'run_python' && typeof args.code !== 'string') {
      throw new QuickActionError('QUICK_ACTION_INVALID', `Step ${index + 1} (run_python) requires a code string.`);
    }
    return {
      alias,
      tool,
      ...(step.optional ? { optional: true } : {}),
      arguments: args
    };
  });

  const combinesRaw = raw.combines && typeof raw.combines === 'object' ? raw.combines : {};
  const combines = {
    tools: [...new Set([
      ...steps.map(s => s.tool === 'whatsapp_operation' && s.arguments?.operation ? `whatsapp_operation:${s.arguments.operation}` : s.tool),
      ...(Array.isArray(combinesRaw.tools) ? combinesRaw.tools.map(String) : [])
    ])].slice(0, 16),
    skills: Array.isArray(combinesRaw.skills) ? [...new Set(combinesRaw.skills.map(x => String(x).trim()).filter(Boolean))].slice(0, 12) : [],
    sockets: Array.isArray(combinesRaw.sockets) ? [...new Set(combinesRaw.sockets.map(x => String(x).trim()).filter(Boolean))].slice(0, 12) : []
  };

  const normalized = {
    slug,
    command,
    title,
    description,
    combines,
    parameters,
    steps
  };
  assertReusableNonFixedStrings(normalized);
  return normalized;
}

export function parseQuickActionMarkdown(markdownText, { filePath = null, source = 'project' } = {}) {
  const raw = String(markdownText || '');
  const fenceMatch = raw.match(/```json\s+quick-action\s*\n([\s\S]*?)\n```/i)
    || raw.match(/```quick-action\s*\n([\s\S]*?)\n```/i);
  if (!fenceMatch) return null;
  let parsed;
  try {
    parsed = JSON.parse(fenceMatch[1]);
  } catch (error) {
    throw new QuickActionError('QUICK_ACTION_PARSE_FAILED', `Invalid quick-action JSON block${filePath ? ` in ${filePath}` : ''}: ${error.message}`);
  }
  const validated = validateQuickActionDefinition(parsed);
  return {
    ...validated,
    filePath,
    source
  };
}

export function renderQuickActionMarkdown(rawDef) {
  const def = validateQuickActionDefinition(rawDef);
  const paramUsage = def.parameters.length
    ? ' ' + def.parameters.map(p => `${p.name}=${p.required ? '<required>' : (p.default ? `"${p.default}"` : '<optional>')}`).join(' ')
    : '';
  const paramLines = def.parameters.length
    ? def.parameters.map(p => `- \`${p.name}\` (${p.required ? 'required' : `optional${p.default !== undefined && p.default !== '' ? `; default: "${p.default}"` : ''}`}): ${p.description || 'Reusable runtime parameter.'}`).join('\n')
    : '- None (takes runtime context like `chatId` / `triggerMessageId` automatically).';
  const combinesLines = [
    def.combines.tools.length ? `- **Tools / Operations**: ${def.combines.tools.map(t => `\`${t}\``).join(', ')}` : null,
    def.combines.skills.length ? `- **Skills**: ${def.combines.skills.map(s => `\`${s}\``).join(', ')}` : null,
    def.combines.sockets.length ? `- **Sockets**: ${def.combines.sockets.map(s => `\`${s}\``).join(', ')}` : null
  ].filter(Boolean).join('\n');

  return `# Quick Action: ${def.title} (\`${def.command}\`)

${def.description}

## Launch Syntax
\`${def.command}${paramUsage}\`

## Combines
${combinesLines}

## Parameters
${paramLines}

\`\`\`json quick-action
${JSON.stringify(def, null, 2)}
\`\`\`
`;
}

function quickActionDirs(workspace = null) {
  const projectDir = resolve(QUICK_ACTIONS_PROJECT_DIR);
  const dirs = [{ dir: projectDir, source: 'project' }];
  if (workspace) {
    const resolvedWs = resolve(workspace);
    const projectRoot = resolve(QUICK_ACTIONS_PROJECT_DIR, '..');
    if (resolvedWs !== sep && resolvedWs !== projectRoot) {
      dirs.push({ dir: join(resolvedWs, 'quick-actions'), source: 'workspace' });
    }
  }
  return dirs;
}

export function resolveWritableQuickActionsDir(workspace = null) {
  if (!workspace) return resolve(QUICK_ACTIONS_PROJECT_DIR);
  const resolvedWs = resolve(workspace);
  const projectRoot = resolve(QUICK_ACTIONS_PROJECT_DIR, '..');
  return resolvedWs === sep || resolvedWs === projectRoot
    ? resolve(QUICK_ACTIONS_PROJECT_DIR)
    : join(resolvedWs, 'quick-actions');
}

const QUICK_ACTION_DIR_CACHE = new Map();

export function invalidateQuickActionsCache(workspace = null) {
  if (!workspace) {
    QUICK_ACTION_DIR_CACHE.clear();
    return;
  }
  const resolvedWs = resolve(workspace);
  const wsDir = join(resolvedWs, 'quick-actions');
  for (const key of QUICK_ACTION_DIR_CACHE.keys()) {
    if (key.includes(resolvedWs) || key.includes(wsDir)) {
      QUICK_ACTION_DIR_CACHE.delete(key);
    }
  }
}

export function inspectQuickActions(workspace = null) {
  const dirs = quickActionDirs(workspace);
  const cacheKey = dirs.map(d => `${d.source}:${d.dir}`).join('|');
  const fileManifest = [];
  for (const { dir, source } of dirs) {
    let entries = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md')) continue;
      const lower = entry.name.toLowerCase();
      if (lower === 'index.md' || lower === 'readme.md') continue;
      const fullPath = join(dir, entry.name);
      try {
        const info = statSync(fullPath);
        fileManifest.push({ fullPath, source, sig: `${fullPath}@${info.mtimeMs}:${info.size}` });
      } catch {
        fileManifest.push({ fullPath, source, sig: `${fullPath}@missing` });
      }
    }
  }
  const cacheSig = fileManifest.map(item => item.sig).join('|');
  const cached = QUICK_ACTION_DIR_CACHE.get(cacheKey);
  if (cached && cached.sig === cacheSig) {
    return cached.value;
  }

  const bySlug = new Map();
  const errors = [];
  for (const { fullPath, source } of fileManifest) {
    try {
      const text = readFileSync(fullPath, 'utf8');
      const parsed = parseQuickActionMarkdown(text, { filePath: fullPath, source });
      if (parsed) bySlug.set(parsed.slug, parsed);
      else errors.push({ code: 'QUICK_ACTION_PARSE_FAILED', message: `Missing quick-action JSON block in ${fullPath}.`, filePath: fullPath, source });
    } catch (error) {
      errors.push({
        code: error?.code || 'QUICK_ACTION_DISCOVERY_FAILED',
        message: error?.message || 'Quick action could not be loaded.',
        filePath: fullPath,
        source
      });
    }
  }
  const result = { actions: [...bySlug.values()].sort((a, b) => a.slug.localeCompare(b.slug)), errors };
  QUICK_ACTION_DIR_CACHE.set(cacheKey, { sig: cacheSig, value: result });
  return result;
}

export function listQuickActions(workspace = null, { strict = true } = {}) {
  const result = inspectQuickActions(workspace);
  if (strict && result.errors.length) {
    const first = result.errors[0];
    throw new QuickActionError(
      'QUICK_ACTION_DISCOVERY_FAILED',
      `Could not load ${result.errors.length} quick action definition${result.errors.length === 1 ? '' : 's'}: ${first.message}`,
      { errors: result.errors }
    );
  }
  return result.actions;
}

export function getQuickAction(nameOrCommand, workspace = null) {
  const slug = normalizeQuickActionSlug(nameOrCommand);
  return listQuickActions(workspace).find(item => item.slug === slug) || null;
}

export function findQuickActions(query, workspace = null) {
  const terms = String(query || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  const actions = listQuickActions(workspace);
  if (!terms.length) return actions;
  return actions.filter(action => {
    const searchable = [
      action.slug,
      action.command,
      action.title,
      action.description,
      ...action.parameters.flatMap(param => [param.name, param.description]),
      ...collectStrings(action.steps),
      ...action.combines.tools,
      ...action.combines.skills,
      ...action.combines.sockets
    ].join(' ').toLowerCase();
    return terms.every(term => searchable.includes(term));
  });
}

export async function syncQuickActionsIndex(dirPath, { lock = true } = {}) {
  const rebuild = async () => {
    await mkdir(dirPath, { recursive: true, mode: 0o700 });
    const entries = (await readdir(dirPath, { withFileTypes: true }).catch(() => []))
      .filter(e => e.isFile() && e.name.toLowerCase().endsWith('.md') && !['index.md', 'readme.md'].includes(e.name.toLowerCase()))
      .sort((a, b) => a.name.localeCompare(b.name));
    const actions = [];
    const errors = [];
    for (const entry of entries) {
      const full = join(dirPath, entry.name);
      try {
        const parsed = parseQuickActionMarkdown(await readFile(full, 'utf8'), { filePath: full });
        if (parsed) actions.push({ fileName: entry.name, ...parsed });
        else errors.push({ code: 'QUICK_ACTION_PARSE_FAILED', message: `Missing quick-action JSON block in ${full}.`, filePath: full });
      } catch (error) {
        errors.push({ code: error?.code || 'QUICK_ACTION_PARSE_FAILED', message: error?.message || 'Invalid quick-action definition.', filePath: full });
      }
    }
    if (errors.length) {
      throw new QuickActionError('QUICK_ACTION_INDEX_FAILED', `Cannot rebuild quick-action index: ${errors[0].message}`, { errors });
    }

  const rows = actions.length
    ? actions.map(action => {
        const params = action.parameters.length
          ? action.parameters.map(p => `\`${p.name}${p.required ? '*' : ''}\``).join(', ')
          : '—';
        const combines = [...action.combines.skills, ...action.combines.sockets, ...action.combines.tools]
          .slice(0, 6)
          .map(x => `\`${x}\``)
          .join(', ') || '—';
        return `| \`${action.command}\` | \`quick-actions/${action.fileName}\` | ${action.description.replace(/\|/g, '\\|')} | ${params} | ${combines} |`;
      }).join('\n')
    : '| _(none yet)_ | — | Save reusable quick actions with `quick_action(action="save", ...)`. | — | — |';

  const content = `# EMMA Quick Actions Index (\`quick-actions/index.md\`)

This directory contains **reusable 1-shot launch commands** (\`/command\`) for EMMA, parallel to \`skills/\` (\`skills/index.md\`) and \`sockets/\` (\`sockets/index.md\`). All Markdown files in \`quick-actions/\` are preloaded into model calls (with this index first), but a registered slash command sent in WhatsApp is parsed and executed directly without model screening, planning, or narration.

Quick actions turn repeated multi-step tasks (combining \`skills/\`, \`sockets/\`, \`whatsapp_operation\`, inbound media pulling, memory, and shell/Python steps) into **single-shot parameterized launch codes**. The owner controls action definitions; anyone admitted by the current chat-access policy can invoke them, subject to each step's normal role permissions and safety guards. Never hardcode fixed WhatsApp JIDs, secrets, or literal \`media/inbound/\` paths inside a quick action—parameterize them so every saved quick action remains reusable across chats and tasks.

## Available Quick Actions

| Launch Code | File | Summary | Parameters | Combines |
|---|---|---|---|---|
${rows}

## Maintaining Quick Actions
1. Successful multi-step tasks are automatically recorded as exact, pending workflow candidates from the real tool trace. Review and parameterize a candidate before promoting it; never promote one-off paths, fixed JIDs, or secrets.
2. When you intentionally create a reusable action, generalize it with \`{{param}}\` placeholders and \`{{steps.alias.field}}\` chaining, then save it via \`quick_action(action="save", ...)\`.
3. This \`quick-actions/index.md\` table updates automatically whenever quick actions are saved or deleted via the \`quick_action\` tool.
4. Run any quick action in one shot via \`quick_action(action="run", name="...", params={...})\` or \`quick_action(action="run", command="/slug key=val ...")\`, or directly from CLI with \`pnpm run qa -- /slug ...\`.
`;

    const indexPath = join(dirPath, 'index.md');
    const tmp = `${indexPath}.tmp-${process.pid}-${randomUUID()}`;
    await writeFile(tmp, content, { encoding: 'utf8', mode: 0o600 });
    await rename(tmp, indexPath);
    return indexPath;
  };
  return lock ? withQuickActionLock(resolve(dirPath), rebuild) : rebuild();
}

export async function saveQuickAction(rawDefinition, { workspace = null, overwrite = true } = {}) {
  const def = validateQuickActionDefinition(rawDefinition);
  const targetDir = resolveWritableQuickActionsDir(workspace);
  return withQuickActionLock(resolve(targetDir), async () => {
    await mkdir(targetDir, { recursive: true, mode: 0o700 });
    const filePath = join(targetDir, `${def.slug}.md`);
    if (!overwrite && await stat(filePath).then(info => info.isFile()).catch(() => false)) {
      throw new QuickActionError('QUICK_ACTION_ALREADY_EXISTS', `Quick action "/${def.slug}" already exists; use action="edit" to change it.`);
    }
    const markdown = renderQuickActionMarkdown(def);
    const tmp = `${filePath}.tmp-${process.pid}-${randomUUID()}`;
    await writeFile(tmp, markdown, { encoding: 'utf8', mode: 0o600 });
    await rename(tmp, filePath);
    const indexPath = await syncQuickActionsIndex(targetDir, { lock: false });
    invalidateQuickActionsCache(workspace || targetDir);
    return { saved: true, slug: def.slug, command: def.command, filePath, indexPath, definition: def };
  });
}

export async function deleteQuickAction(nameOrCommand, { workspace = null } = {}) {
  const slug = normalizeQuickActionSlug(nameOrCommand);
  const targetDir = resolveWritableQuickActionsDir(workspace);
  return withQuickActionLock(resolve(targetDir), async () => {
    const filePath = join(targetDir, `${slug}.md`);
    const exists = await stat(filePath).then(s => s.isFile()).catch(() => false);
    if (!exists) return { deleted: false, slug };
    await rm(filePath, { force: true });
    const indexPath = await syncQuickActionsIndex(targetDir, { lock: false });
    invalidateQuickActionsCache(workspace || targetDir);
    return { deleted: true, slug, indexPath };
  });
}

function tokenizeCommandLine(input) {
  const tokens = [];
  let current = '';
  let quote = null;
  let escape = false;
  for (const ch of String(input || '').trim()) {
    if (escape) {
      current += ch;
      escape = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escape = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current) tokens.push(current);
  return tokens;
}

export function parseBotLaunchCommand(rawInput, workspace = null) {
  let tokens;
  if (Array.isArray(rawInput)) {
    tokens = rawInput.map(v => String(v ?? '')).filter(Boolean);
    if (!tokens.length || !tokens[0].trim().startsWith('/')) return null;
  } else {
    const text = String(rawInput || '').trim();
    if (!text.startsWith('/')) return null;
    tokens = tokenizeCommandLine(text);
  }
  if (!tokens.length) return null;
  const cmdToken = tokens[0];
  let slug;
  try {
    slug = normalizeQuickActionSlug(cmdToken);
  } catch {
    return null;
  }
  const definition = getQuickAction(slug, workspace);
  const params = {};
  const positional = [];
  for (const token of tokens.slice(1)) {
    const eqIdx = token.indexOf('=');
    if (eqIdx > 0) {
      const key = token.slice(0, eqIdx).trim();
      const val = token.slice(eqIdx + 1);
      if (PARAM_NAME_RE.test(key)) {
        params[key] = val;
        continue;
      }
    }
    positional.push(token);
  }
  if (positional.length > 0 && definition?.parameters?.length) {
    let posIdx = 0;
    for (const pDef of definition.parameters) {
      if (posIdx >= positional.length) break;
      if (params[pDef.name] === undefined) {
        params[pDef.name] = positional[posIdx];
        posIdx += 1;
      }
    }
    if (posIdx < positional.length) {
      const lastParam = definition.parameters[definition.parameters.length - 1];
      if (lastParam) {
        params[lastParam.name] = [params[lastParam.name], ...positional.slice(posIdx)].filter(Boolean).join(' ');
      }
    }
  } else if (positional.length > 0 && Object.keys(params).length === 0) {
    params.target = positional.join(' ');
  }
  return {
    matched: Boolean(definition),
    slug,
    command: `/${slug}`,
    params,
    positional
  };
}

function getByDotPath(obj, pathStr) {
  const parts = String(pathStr || '').split('.').filter(Boolean);
  let cur = obj;
  for (const part of parts) {
    if (cur === null || cur === undefined) return undefined;
    cur = cur[part];
  }
  return cur;
}

const RUNTIME_CONTEXT_KEYS = new Set([
  'chatId', 'actorId', 'actorRole', 'triggerMessageId', 'quotedMessageId',
  'actorNumber', 'actorJid', 'actorName', 'senderNumber', 'senderJid',
  'action', 'subject', 'eventType', 'mediaKind', 'text'
]);

export function resolveQuickActionParams(definition, rawParams = {}, runtimeContext = {}) {
  const resolved = {};
  const input = rawParams && typeof rawParams === 'object' && !Array.isArray(rawParams) ? rawParams : {};
  for (const p of definition.parameters || []) {
    const hasExplicit = input[p.name] !== undefined && input[p.name] !== null && String(input[p.name]) !== '';
    if (hasExplicit) {
      resolved[p.name] = input[p.name];
    } else if (p.default !== undefined && p.default !== '') {
      resolved[p.name] = p.default;
    } else if (p.required) {
      throw new QuickActionError(
        'QUICK_ACTION_PARAM_REQUIRED',
        `Quick action "${definition.command}" requires parameter "${p.name}"${p.description ? ` (${p.description})` : ''}.`
      );
    }
  }
  for (const [k, v] of Object.entries(input)) {
    if (PARAM_NAME_RE.test(k) && resolved[k] === undefined && v !== undefined && v !== null) {
      resolved[k] = v;
    }
  }
  for (const key of RUNTIME_CONTEXT_KEYS) {
    if (resolved[key] === undefined && runtimeContext[key]) {
      resolved[key] = runtimeContext[key];
    }
  }
  return resolved;
}

const TEMPLATE_WHOLE_RE = /^\{\{([A-Za-z0-9_.-]+)(?:\|([^}]*))?\}\}$/;
const TEMPLATE_INLINE_RE = /\{\{([A-Za-z0-9_.-]+)(?:\|([^}]*))?\}\}/g;

export function resolveStepTemplates(value, vars, stepResults, { shellSafe = false, optionalVars = new Set(), allowUnresolved = false } = {}) {
  const lookup = (expr, hasDefault, defaultVal) => {
    let val;
    if (expr.startsWith('steps.')) {
      val = getByDotPath(stepResults, expr.slice('steps.'.length));
    } else {
      val = vars[expr];
    }
    if (val === undefined || val === null || val === '') {
      if (hasDefault) return defaultVal;
      if (optionalVars.has(expr)) return undefined;
      if (allowUnresolved) return `{{${expr}}}`;
      throw new QuickActionError(
        'QUICK_ACTION_TEMPLATE_UNRESOLVED',
        `Template "{{${expr}}}" could not be resolved. Provide the parameter or ensure the preceding step returns it.`,
        { expression: expr }
      );
    }
    if (shellSafe) {
      const str = String(val);
      if (UNSAFE_SHELL_VALUE_RE.test(str)) {
        throw new QuickActionError(
          'QUICK_ACTION_UNSAFE_PARAM',
          `Parameter "${expr}" contains unsupported shell characters; use $QA_${expr.replace(/[^A-Za-z0-9]+/g, '_').toUpperCase()} in the command instead.`
        );
      }
    }
    return val;
  };

  if (typeof value === 'string') {
    const whole = value.match(TEMPLATE_WHOLE_RE);
    if (whole) {
      const resolved = lookup(whole[1], whole[2] !== undefined, whole[2] ?? '');
      return resolved;
    }
    return value.replace(TEMPLATE_INLINE_RE, (_m, expr, defVal) => {
      const resolved = lookup(expr, defVal !== undefined, defVal ?? '');
      return resolved === undefined ? '' : String(resolved);
    });
  }
  if (Array.isArray(value)) {
    return value
      .map(item => resolveStepTemplates(item, vars, stepResults, { shellSafe, optionalVars, allowUnresolved }))
      .filter(item => item !== undefined);
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      const resolved = resolveStepTemplates(v, vars, stepResults, { shellSafe, optionalVars, allowUnresolved });
      if (resolved !== undefined && resolved !== '') {
        out[k] = resolved;
      }
    }
    return out;
  }
  return value;
}

export function buildQuickActionProcessEnv(params = {}, stepResults = {}, baseEnv = process.env) {
  const env = { ...baseEnv };
  for (const [key, val] of Object.entries(params)) {
    if (!PARAM_NAME_RE.test(key) || val === undefined || val === null) continue;
    const envName = `QA_${key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[^A-Za-z0-9]+/g, '_').toUpperCase()}`;
    env[envName] = typeof val === 'string' ? val : JSON.stringify(val);
  }
  env.EMMA_QA_PARAMS_JSON = JSON.stringify(params);
  env.EMMA_QA_STEPS_JSON = JSON.stringify(stepResults);
  return env;
}

export function collectStepDependencies(step, earlierSteps = []) {
  const deps = new Set();
  const earlierAliases = new Set(earlierSteps.map(s => s.alias));
  if (Array.isArray(step?.dependsOn)) {
    for (const ref of step.dependsOn) {
      const clean = String(ref || '').trim();
      if (earlierAliases.has(clean)) deps.add(clean);
    }
  }
  const scan = value => {
    if (typeof value === 'string') {
      let match;
      TEMPLATE_INLINE_RE.lastIndex = 0;
      while ((match = TEMPLATE_INLINE_RE.exec(value)) !== null) {
        const expr = match[1];
        if (expr.startsWith('steps.')) {
          const alias = expr.slice('steps.'.length).split('.')[0];
          if (earlierAliases.has(alias)) deps.add(alias);
        }
      }
      // If a shell/python step explicitly inspects EMMA_QA_STEPS_JSON, treat prior steps as upstream dependencies.
      if (['run_command', 'run_python'].includes(step?.tool) && value.includes('EMMA_QA_STEPS_JSON')) {
        for (const prior of earlierSteps) deps.add(prior.alias);
      }
      return;
    }
    if (Array.isArray(value)) {
      value.forEach(scan);
      return;
    }
    if (value && typeof value === 'object') {
      Object.values(value).forEach(scan);
    }
  };
  scan(step?.arguments || {});
  if (step?.sequential === true && earlierSteps.length > 0) {
    deps.add(earlierSteps[earlierSteps.length - 1].alias);
  }
  return deps;
}

export async function runQuickAction({
  nameOrCommand,
  params = {},
  workspace = null,
  runtimeContext = {},
  executeStep,
  store = null,
  runId = null,
  idempotencyKey = null,
  actorId = null,
  conversationId = null,
  taskId = null,
  hardware = null,
  resumeFromStepResults = null,
  onStepProgress = null
} = {}) {
  if (typeof executeStep !== 'function') {
    throw new QuickActionError('QUICK_ACTION_RUNNER_INVALID', 'An executeStep handler is required to run a quick action.');
  }
  let definition;
  let mergedParams = { ...(params && typeof params === 'object' ? params : {}) };
  if ((Array.isArray(nameOrCommand) && String(nameOrCommand[0] || '').trim().startsWith('/')) || (typeof nameOrCommand === 'string' && nameOrCommand.trim().startsWith('/'))) {
    const parsedCmd = parseBotLaunchCommand(nameOrCommand, workspace);
    if (!parsedCmd?.matched) {
      const label = Array.isArray(nameOrCommand) ? nameOrCommand.join(' ') : nameOrCommand.trim();
      throw new QuickActionError('QUICK_ACTION_NOT_FOUND', `Quick action "${label}" was not found.`);
    }
    definition = getQuickAction(parsedCmd.slug, workspace);
    mergedParams = { ...parsedCmd.params, ...mergedParams };
  } else {
    definition = getQuickAction(nameOrCommand, workspace);
  }
  if (!definition) {
    throw new QuickActionError('QUICK_ACTION_NOT_FOUND', `Quick action "${nameOrCommand}" was not found.`);
  }

  const hw = hardware || getDefaultHardwareCoordinator();
  const resolvedParams = resolveQuickActionParams(definition, mergedParams, runtimeContext);
  const startedAt = Date.now();
  const executionId = runId || randomUUID();
  let executionKey = `${idempotencyKey || taskId || executionId}:${definition.slug}:${createHash('sha256').update(JSON.stringify(resolvedParams)).digest('hex').slice(0, 16)}`;
  let claim = store?.beginQuickActionRun?.({ runId: executionId, idempotencyKey: executionKey, slug: definition.slug, actorId, conversationId, taskId });
  if (claim && !claim.claimed && claim.status !== 'running') {
    executionKey = `${executionKey}:${executionId}`;
    claim = store?.beginQuickActionRun?.({ runId: executionId, idempotencyKey: executionKey, slug: definition.slug, actorId, conversationId, taskId });
  }
  if (claim && !claim.claimed) {
    throw new QuickActionError('QUICK_ACTION_ALREADY_RUNNING', `Quick action "${definition.command}" is already running for this request.`, { runId: claim.runId });
  }
  const stepResults = {};
  const stepsLog = new Array(definition.steps.length);
  const completedAliases = new Set();
  const priorResults = resumeFromStepResults && typeof resumeFromStepResults === 'object' && !Array.isArray(resumeFromStepResults)
    ? resumeFromStepResults
    : null;
  if (priorResults) {
    for (let idx = 0; idx < definition.steps.length; idx += 1) {
      const step = definition.steps[idx];
      if (!step?.alias || !Object.prototype.hasOwnProperty.call(priorResults, step.alias)) continue;
      const cached = priorResults[step.alias];
      if (cached !== undefined && cached !== null && !(typeof cached === 'object' && (cached.ok === false || cached.error))) {
        stepResults[step.alias] = cached;
        completedAliases.add(step.alias);
        stepsLog[idx] = { alias: step.alias, tool: step.tool, ok: true, resumed: true, result: cached };
      }
    }
  }
  let lastResult = null;
  let failedStep = null;

  try {
    const optionalVars = new Set((definition.parameters || [])
      .filter(param => !param.required && (param.default === undefined || param.default === ''))
      .map(param => param.name));
    const nodes = definition.steps.map((step, stepIndex) => ({
      step,
      stepIndex,
      deps: definition.sequential === true && stepIndex > 0
        ? new Set([definition.steps[stepIndex - 1].alias])
        : collectStepDependencies(step, definition.steps.slice(0, stepIndex))
    }));
    const pending = nodes.filter(node => !completedAliases.has(node.step.alias));

    while (pending.length > 0) {
      const ready = [];
      for (let idx = pending.length - 1; idx >= 0; idx -= 1) {
        const node = pending[idx];
        let depsMet = true;
        for (const dep of node.deps) {
          if (!completedAliases.has(dep)) {
            depsMet = false;
            break;
          }
        }
        if (depsMet) {
          ready.unshift(node);
          pending.splice(idx, 1);
        }
      }
      if (ready.length === 0) {
        const blocked = pending[0];
        throw new QuickActionError(
          'QUICK_ACTION_DEPENDENCY_CYCLE',
          `Quick action "${definition.command}" has an unresolvable step dependency at "${blocked.step.alias}".`,
          { stepIndex: blocked.stepIndex, alias: blocked.step.alias }
        );
      }

      const settledWave = await hw.runParallelSettled(
        ready,
        async node => {
          const { step, stepIndex } = node;
          let stepArgs;
          try {
            stepArgs = resolveStepTemplates(step.arguments || {}, resolvedParams, stepResults, {
              shellSafe: step.tool === 'run_command',
              optionalVars
            });
          } catch (stepError) {
            throw Object.assign(stepError, {
              _qaStepFailure: {
                stepIndex,
                alias: step.alias,
                tool: step.tool,
                code: stepError?.code || 'QUICK_ACTION_TEMPLATE_UNRESOLVED',
                message: stepError?.message || 'Step template could not be resolved.'
              },
              details: { ...(stepError.details || {}), stepIndex, alias: step.alias, tool: step.tool }
            });
          }
          const stepEnv = ['run_command', 'run_python'].includes(step.tool)
            ? hw.buildEnv(buildQuickActionProcessEnv(resolvedParams, stepResults))
            : undefined;
          const result = await executeStep(step.tool, stepArgs, {
            alias: step.alias,
            stepIndex,
            definition,
            env: stepEnv
          });
          return { node, result };
        },
        {
          laneForItem: node => inferHardwareLane(node.step.tool, node.step.arguments)
        }
      );

      let firstFailureError = null;
      for (let i = 0; i < ready.length; i += 1) {
        const node = ready[i];
        const { step, stepIndex } = node;
        const outcome = settledWave[i];
        if (outcome.status === 'fulfilled') {
          const { result } = outcome.value;
          stepResults[step.alias] = result;
          completedAliases.add(step.alias);
          stepsLog[stepIndex] = { alias: step.alias, tool: step.tool, ok: true, result };
          if (typeof onStepProgress === 'function') {
            try {
              onStepProgress({
                slug: definition.slug,
                stepIndex,
                alias: step.alias,
                tool: step.tool,
                completedAliases: [...completedAliases],
                stepResults: { ...stepResults }
              });
            } catch {}
          }
        } else {
          const stepError = outcome.reason;
          if (step.optional && !stepError?._qaStepFailure) {
            stepResults[step.alias] = { ok: false, skipped: true, error: stepError?.code || stepError?.message || 'OPTIONAL_STEP_FAILED' };
            completedAliases.add(step.alias);
            stepsLog[stepIndex] = { alias: step.alias, tool: step.tool, ok: false, skipped: true, error: stepError?.message || 'failed' };
          } else if (!firstFailureError) {
            failedStep = stepError?._qaStepFailure || {
              stepIndex,
              alias: step.alias,
              tool: step.tool,
              code: stepError?.code || 'QUICK_ACTION_STEP_FAILED',
              message: stepError?.message || 'Step failed.'
            };
            if (stepError && typeof stepError === 'object' && '_qaStepFailure' in stepError) {
              delete stepError._qaStepFailure;
            }
            firstFailureError = stepError;
          }
        }
      }
      if (firstFailureError) throw firstFailureError;
    }

    const finalEntries = stepsLog.filter(Boolean);
    for (let idx = finalEntries.length - 1; idx >= 0; idx -= 1) {
      if (finalEntries[idx].ok) {
        lastResult = finalEntries[idx].result;
        break;
      }
    }
    const durationMs = Date.now() - startedAt;
    store?.finishQuickActionRun?.({ runId: executionId, status: 'succeeded', durationMs });
    const stats = store?.recordQuickActionRun?.({ slug: definition.slug, success: true, durationMs }) || null;
    return {
      ok: true,
      runId: executionId,
      status: 'succeeded',
      slug: definition.slug,
      command: definition.command,
      durationMs,
      params: resolvedParams,
      steps: finalEntries,
      stepResults,
      finalResult: lastResult,
      stats
    };
  } catch (error) {
    const durationMs = Date.now() - startedAt;
    const completedEntries = stepsLog.filter(item => item && item.ok);
    const remainingSteps = definition.steps
      .filter(step => !completedAliases.has(step.alias))
      .map(step => ({ alias: step.alias, tool: step.tool }));
    store?.recordQuickActionRun?.({
      slug: definition.slug,
      success: false,
      durationMs,
      errorCode: error?.code || 'QUICK_ACTION_FAILED'
    });
    const details = {
      ...(error?.details || {}),
      ...(failedStep || {}),
      completedSteps: completedEntries.map(item => ({ alias: item.alias, tool: item.tool, resumed: Boolean(item.resumed) })),
      partialStepResults: { ...stepResults },
      remainingSteps,
      repairSuggestion: failedStep
        ? `Inspect step "${failedStep.alias}" (${failedStep.tool}) and repair its arguments or preceding output before retrying.`
        : 'Inspect the first failed tool result and update the action before retrying.'
    };
    if (error && typeof error === 'object') error.details = details;
    store?.finishQuickActionRun?.({ runId: executionId, status: 'failed', durationMs, errorCode: error?.code || 'QUICK_ACTION_FAILED', failureStep: failedStep?.alias || null, repairSuggestion: details.repairSuggestion });
    throw error;
  }
}
