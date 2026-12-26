const DEFAULT_MAX_WIDTH = 34;
const MIN_MAX_WIDTH = 20;
const MAX_MAX_WIDTH = 60;

export const MODULE_STATUS_META = Object.freeze({
  SUCCESS: Object.freeze({ level: 'SUCCESS', emoji: '✅' }),
  ERROR: Object.freeze({ level: 'ERROR', emoji: '❌' }),
  WARNING: Object.freeze({ level: 'WARNING', emoji: '⚠️' }),
  INFO: Object.freeze({ level: 'INFO', emoji: 'ℹ️' })
});

const STATUS_ALIASES = Object.freeze({
  success: 'SUCCESS',
  ok: 'SUCCESS',
  okay: 'SUCCESS',
  done: 'SUCCESS',
  pass: 'SUCCESS',
  passed: 'SUCCESS',
  complete: 'SUCCESS',
  completed: 'SUCCESS',
  fixed: 'SUCCESS',
  enabled: 'SUCCESS',
  started: 'SUCCESS',
  allowed: 'SUCCESS',
  error: 'ERROR',
  err: 'ERROR',
  fail: 'ERROR',
  failed: 'ERROR',
  failure: 'ERROR',
  fatal: 'ERROR',
  crash: 'ERROR',
  crashed: 'ERROR',
  denied: 'ERROR',
  unauthorized: 'ERROR',
  forbidden: 'ERROR',
  warning: 'WARNING',
  warn: 'WARNING',
  alert: 'WARNING',
  caution: 'WARNING',
  blocked: 'WARNING',
  retry: 'WARNING',
  timeout: 'WARNING',
  skipped: 'WARNING',
  throttle: 'WARNING',
  throttled: 'WARNING',
  rate_limit: 'WARNING',
  info: 'INFO',
  note: 'INFO',
  log: 'INFO',
  status: 'INFO',
  debug: 'INFO',
  notice: 'INFO'
});

const STYLE_BOX_HEADER_RE = /^╭─\s*(?:✅\s*\*SUCCESS\*|❌\s*\*ERROR\*|⚠️\s*\*WARNING\*|ℹ️\s*\*INFO\*)(?:\s*·\s*.+)?$/;
const STYLE_BOX_FOOTER_RE = /^╰─(?:\s.*)?$/;

const LEGACY_HORIZONTAL_BORDER_RE = /^[\s]*[┌┬┐├┼┤└┴┘╔╦╗╠╬╣╚╩╝╭╮╰╯+][─━═\-+┌┬┐├┼┤└┴┘╔╦╗╠╬╣╚╩╝╭╮╰╯]{2,}[\s]*$/;
const LEGACY_SIDED_LINE_RE = /^\s*([│┃║|])(.*?)\1\s*$/;

const LEADING_STATUS_PREFIX_RE = /^(?:(✅|❌|⚠️|⚠|ℹ️|ℹ)\s*)?(?:\*?\s*(SUCCESS|ERROR|WARNING|WARN|INFO|OK|FAILED|FAIL|ALERT|CAUTION|DONE)\s*\*?(?:\s*[:\-–—·|]\s*|\s+))?/i;

function clampWidth(rawWidth) {
  const n = Number(rawWidth);
  if (!Number.isFinite(n)) return DEFAULT_MAX_WIDTH;
  return Math.max(MIN_MAX_WIDTH, Math.min(MAX_MAX_WIDTH, Math.floor(n)));
}

function truncateSingleLine(text, maxLen) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (maxLen <= 1) return clean.slice(0, Math.max(0, maxLen));
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function splitLongToken(token, width) {
  if (token.length <= width) return [token];
  const parts = [];
  let remaining = token;
  while (remaining.length > width) {
    // Prefer splitting after a natural URL/path/hyphen boundary in the second half.
    const window = remaining.slice(0, width);
    let cut = -1;
    for (let i = width - 1; i >= Math.floor(width * 0.45); i -= 1) {
      const ch = window[i];
      if (ch === '/' || ch === '-' || ch === '_' || ch === '?' || ch === '&' || ch === '.' || ch === ':') {
        cut = i + 1;
        break;
      }
    }
    if (cut <= 0) cut = width;
    parts.push(remaining.slice(0, cut));
    remaining = remaining.slice(cut);
  }
  if (remaining) parts.push(remaining);
  return parts;
}

export function normalizeModuleStatus(level, fallback = 'INFO') {
  const key = String(level || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (key && STATUS_ALIASES[key]) return STATUS_ALIASES[key];
  const upper = String(level || '').trim().toUpperCase();
  if (MODULE_STATUS_META[upper]) return upper;
  const fb = String(fallback || 'INFO').trim().toUpperCase();
  return MODULE_STATUS_META[fb] ? fb : 'INFO';
}

export function wrapTextForMobile(text, maxWidth = DEFAULT_MAX_WIDTH - 2) {
  const width = Math.max(12, Math.floor(Number(maxWidth) || (DEFAULT_MAX_WIDTH - 2)));
  const normalized = String(text ?? '').replace(/\r\n?/g, '\n');
  if (!normalized.trim()) return [];

  const rawLines = normalized.split('\n');
  const wrapped = [];

  for (const rawLine of rawLines) {
    if (!rawLine.trim()) {
      if (wrapped.length > 0 && wrapped[wrapped.length - 1] !== '') {
        wrapped.push('');
      }
      continue;
    }

    const words = rawLine.trim().split(/\s+/).filter(Boolean);
    let current = '';

    for (const word of words) {
      if (!current) {
        if (word.length <= width) {
          current = word;
        } else {
          const chunks = splitLongToken(word, width);
          wrapped.push(...chunks.slice(0, -1));
          current = chunks[chunks.length - 1];
        }
        continue;
      }

      if (current.length + 1 + word.length <= width) {
        current = `${current} ${word}`;
      } else {
        wrapped.push(current);
        if (word.length <= width) {
          current = word;
        } else {
          const chunks = splitLongToken(word, width);
          wrapped.push(...chunks.slice(0, -1));
          current = chunks[chunks.length - 1];
        }
      }
    }

    if (current) wrapped.push(current);
  }

  while (wrapped.length > 0 && wrapped[0] === '') wrapped.shift();
  while (wrapped.length > 0 && wrapped[wrapped.length - 1] === '') wrapped.pop();
  return wrapped;
}

export function isFormattedModuleOutput(text) {
  const normalized = String(text || '').replace(/\r\n?/g, '\n').trim();
  if (!normalized) return false;
  const lines = normalized.split('\n');
  if (lines.length < 2) return false;
  if (!STYLE_BOX_HEADER_RE.test(lines[0].trim())) return false;
  if (!STYLE_BOX_FOOTER_RE.test(lines[lines.length - 1].trim())) return false;
  // Require middle lines (if any) to use the vertical-accent style box prefix.
  for (let i = 1; i < lines.length - 1; i += 1) {
    if (!lines[i].startsWith('┃')) return false;
  }
  return true;
}

export function stripLegacyTerminalBox(text) {
  const normalized = String(text || '').replace(/\r\n?/g, '\n').trim();
  if (!normalized) return '';
  if (isFormattedModuleOutput(normalized)) return normalized;

  const lines = normalized.split('\n');
  if (lines.length < 2) return normalized;

  const borderLines = lines.filter(line => LEGACY_HORIZONTAL_BORDER_RE.test(line)).length;
  const sidedLines = lines.filter(line => LEGACY_SIDED_LINE_RE.test(line)).length;
  const startsWithBorder = LEGACY_HORIZONTAL_BORDER_RE.test(lines[0]);
  const endsWithBorder = LEGACY_HORIZONTAL_BORDER_RE.test(lines[lines.length - 1]);
  const looksLikeLegacyBox = (startsWithBorder && endsWithBorder)
    || (borderLines >= 2 && sidedLines >= 1)
    || (lines.length >= 2 && sidedLines === lines.length);

  if (!looksLikeLegacyBox) return normalized;

  const cleaned = [];
  for (const line of lines) {
    if (LEGACY_HORIZONTAL_BORDER_RE.test(line)) {
      if (cleaned.length > 0 && cleaned[cleaned.length - 1] !== '') {
        cleaned.push('');
      }
      continue;
    }
    const sided = line.match(LEGACY_SIDED_LINE_RE);
    if (sided) {
      cleaned.push(sided[2].trim());
      continue;
    }
    const trimmed = line.replace(/^\s*[│┃║]\s?/, '').trimEnd();
    cleaned.push(trimmed);
  }

  while (cleaned.length > 0 && cleaned[0] === '') cleaned.shift();
  while (cleaned.length > 0 && cleaned[cleaned.length - 1] === '') cleaned.pop();
  return cleaned.join('\n').trim();
}

export function inferModuleStatus(text, fallback = 'INFO') {
  const sample = String(text || '').trim();
  if (!sample) return normalizeModuleStatus(fallback, 'INFO');

  const prefixMatch = sample.match(LEADING_STATUS_PREFIX_RE);
  if (prefixMatch) {
    const [, emoji, label] = prefixMatch;
    if (emoji === '✅') return 'SUCCESS';
    if (emoji === '❌') return 'ERROR';
    if (emoji === '⚠️' || emoji === '⚠') return 'WARNING';
    if (emoji === 'ℹ️' || emoji === 'ℹ') return 'INFO';
    if (label && STATUS_ALIASES[label.toLowerCase()]) {
      return STATUS_ALIASES[label.toLowerCase()];
    }
  }

  const lower = sample.toLowerCase();
  if (/\b(?:error|failed|failure|fatal|exception|crash(?:ed)?|invalid|unauthorized|forbidden|denied|not allowed|permission denied|cannot|unable to)\b/.test(lower)) {
    return 'ERROR';
  }
  if (/\b(?:warning|warn|caution|blocked|rate[- ]?limit(?:ed)?|throttl(?:e|ed|ing)|cooldown|timeout|timed out|skipped|removed|deleted|kicked|banned|muted|spam|violation)\b/.test(lower)) {
    return 'WARNING';
  }
  if (/\b(?:success(?:fully)?|completed|done|enabled|disabled|started|stopped|reloaded|updated|created|saved|fixed|verified|passed)\b/.test(lower)) {
    return 'SUCCESS';
  }
  return normalizeModuleStatus(fallback, 'INFO');
}

function formatExtraLines(extra) {
  if (extra === undefined || extra === null) return [];
  if (typeof extra === 'string') {
    const cleaned = stripLegacyTerminalBox(extra);
    return cleaned ? cleaned.split('\n') : [];
  }
  if (typeof extra === 'number' || typeof extra === 'boolean') {
    return [String(extra)];
  }
  if (Array.isArray(extra)) {
    return extra
      .filter(item => item !== undefined && item !== null)
      .map(item => (typeof item === 'object' ? JSON.stringify(item) : String(item)));
  }
  if (typeof extra === 'object') {
    const entries = Object.entries(extra).filter(([, value]) => value !== undefined && value !== null && value !== '');
    if (entries.length === 0) return [];
    return entries.map(([key, value]) => {
      if (typeof value === 'object') {
        return `${key}: ${JSON.stringify(value)}`;
      }
      return `${key}: ${String(value)}`;
    });
  }
  return [String(extra)];
}

export function formatModuleOutput(moduleName, level, message, extra = null, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const maxWidth = clampWidth(opts.maxWidth);
  const contentWidth = Math.max(12, maxWidth - 2); // accounts for "┃ "
  const normLevel = normalizeModuleStatus(level, 'INFO');
  const { emoji } = MODULE_STATUS_META[normLevel];
  const name = String(moduleName || 'module').replace(/\s+/g, ' ').trim() || 'module';

  const headerBase = `╭─ ${emoji} *${normLevel}*`;
  const titleText = typeof opts.title === 'string' && opts.title.trim() ? opts.title.trim() : '';
  let header = headerBase;
  if (titleText) {
    const availableForTitle = maxWidth - (headerBase.length + 3);
    if (availableForTitle >= 4) {
      header = `${headerBase} · ${truncateSingleLine(titleText, availableForTitle)}`;
    }
  }

  const rawMessage = stripLegacyTerminalBox(String(message ?? ''));
  const bodyLines = wrapTextForMobile(rawMessage, contentWidth);

  const extraRawLines = formatExtraLines(extra);
  const extraWrapped = [];
  for (const line of extraRawLines) {
    extraWrapped.push(...wrapTextForMobile(line, contentWidth));
  }

  const out = [header];
  for (const line of bodyLines) {
    out.push(line ? `┃ ${line}` : '┃');
  }

  if (extraWrapped.length > 0) {
    if (bodyLines.length > 0) out.push('┃');
    for (const line of extraWrapped) {
      out.push(line ? `┃ ${line}` : '┃');
    }
  }

  // Ensure even empty messages render a clean vertical-accent box.
  if (bodyLines.length === 0 && extraWrapped.length === 0) {
    out.push('┃');
  }

  const footerRaw = opts.footer === false
    ? ''
    : (typeof opts.footer === 'string' && opts.footer.trim() ? opts.footer.trim() : name);

  if (footerRaw) {
    const maxFooterLen = Math.max(6, maxWidth - 5); // accounts for "╰─ _" and "_"
    out.push(`╰─ _${truncateSingleLine(footerRaw, maxFooterLen)}_`);
  } else {
    out.push('╰─');
  }

  return out.join('\n');
}

export function ensureModuleOutput(moduleName, text, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const raw = String(text ?? '').replace(/\r\n?/g, '\n').trim();
  if (!raw) return '';
  if (isFormattedModuleOutput(raw)) return raw;

  const unwrapped = stripLegacyTerminalBox(raw);
  const resolvedLevel = opts.level
    ? normalizeModuleStatus(opts.level, 'INFO')
    : inferModuleStatus(unwrapped, 'INFO');

  return formatModuleOutput(moduleName, resolvedLevel, unwrapped, opts.extra ?? null, opts);
}

export function success(moduleName, message, extra = null, options = {}) {
  return formatModuleOutput(moduleName, 'SUCCESS', message, extra, options);
}

export function error(moduleName, message, extra = null, options = {}) {
  return formatModuleOutput(moduleName, 'ERROR', message, extra, options);
}

export function warning(moduleName, message, extra = null, options = {}) {
  return formatModuleOutput(moduleName, 'WARNING', message, extra, options);
}

export function info(moduleName, message, extra = null, options = {}) {
  return formatModuleOutput(moduleName, 'INFO', message, extra, options);
}
