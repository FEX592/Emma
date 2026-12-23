import { redact } from './security.mjs';

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  italic: '\x1b[3m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
  gray: '\x1b[90m',
  brightRed: '\x1b[91m',
  brightGreen: '\x1b[92m',
  brightYellow: '\x1b[93m',
  brightBlue: '\x1b[94m',
  brightMagenta: '\x1b[95m',
  brightCyan: '\x1b[96m',
  white: '\x1b[97m'
};

const TAG_STYLES = {
  WA_IN: { label: 'WA IN  ', color: 'brightCyan' },
  WA_OUT: { label: 'WA OUT ', color: 'brightGreen' },
  ROUTE: { label: 'ROUTE  ', color: 'brightMagenta' },
  TASK: { label: 'TASK   ', color: 'brightBlue' },
  TOOL: { label: 'TOOL   ', color: 'brightYellow' },
  MEM: { label: 'MEMORY ', color: 'cyan' },
  MEDIA: { label: 'MEDIA  ', color: 'yellow' },
  TTS: { label: 'TTS    ', color: 'brightMagenta' },
  GATEWAY: { label: 'GATEWAY', color: 'green' },
  MODEL: { label: 'MODEL  ', color: 'magenta' },
  SIGNAL: { label: 'SIGNAL ', color: 'gray' },
  WARN: { label: 'WARN   ', color: 'yellow' },
  ERROR: { label: 'ERROR  ', color: 'brightRed' },
  INFO: { label: 'INFO   ', color: 'white' }
};

function resolveLogLevel(explicitLevel) {
  const envLevel = String(explicitLevel || process.env.EMMA_LOG_LEVEL || '').trim().toLowerCase();
  if (envLevel && Object.hasOwn(LEVELS, envLevel)) return envLevel;
  if (process.env.NODE_TEST_CONTEXT && !explicitLevel && !process.env.EMMA_LOG_LEVEL) return 'silent';
  return 'info';
}

function shouldUseColor(explicitColor, stream) {
  if (explicitColor !== undefined) return Boolean(explicitColor);
  if (process.env.NO_COLOR === '1' || process.env.EMMA_LOG_COLOR === '0') return false;
  if (process.env.FORCE_COLOR === '1' || process.env.EMMA_LOG_COLOR === '1') return true;
  if (stream && typeof stream.isTTY === 'boolean') return stream.isTTY || Boolean(process.env.APPLET_ID || process.env.K_SERVICE || process.env.TERM);
  return Boolean(process.env.TERM || process.env.APPLET_ID || process.env.K_SERVICE);
}

function formatClock(date = new Date()) {
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const ss = String(date.getSeconds()).padStart(2, '0');
  const ms = String(date.getMilliseconds()).padStart(3, '0');
  return `${hh}:${mm}:${ss}.${ms}`;
}

function cleanScalar(value, maxLen = 180) {
  if (value === null || value === undefined) return '';
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return `<binary ${value.byteLength}B>`;
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  if (Array.isArray(value)) {
    const preview = value.slice(0, 6).map(item => cleanScalar(item, 48)).filter(Boolean).join(', ');
    return value.length > 6 ? `[${preview}, +${value.length - 6} more]` : `[${preview}]`;
  }
  if (typeof value === 'object') {
    const pairs = Object.entries(value)
      .filter(([, v]) => v !== undefined && v !== null && v !== '')
      .slice(0, 6)
      .map(([k, v]) => `${k}=${cleanScalar(v, 48)}`);
    return `{ ${pairs.join(', ')} }`;
  }
  const singleLine = redact(String(value)).replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (singleLine.length <= maxLen) return singleLine;
  return `${singleLine.slice(0, Math.max(20, maxLen - 1))}…`;
}

export function formatPrettyLog({ level = 'info', tag = 'INFO', title = '', fields = null, body = '', color = true, timestamp = new Date() } = {}) {
  const paint = (code, text) => (color && code ? `${ANSI[code] || ''}${text}${ANSI.reset}` : text);
  const style = TAG_STYLES[tag] || TAG_STYLES[level.toUpperCase()] || TAG_STYLES.INFO;
  const clock = paint('gray', formatClock(timestamp));
  const badgeColor = level === 'error' ? 'brightRed' : level === 'warn' ? 'yellow' : style.color;
  const badge = paint('bold', paint(badgeColor, `[${style.label}]`));
  const headerText = paint('bold', paint('white', cleanScalar(title, 220)));

  const lines = [`${clock} ${badge} ${headerText}`];
  const entries = fields && typeof fields === 'object'
    ? Object.entries(fields).filter(([, value]) => value !== undefined && value !== null && value !== '')
    : [];

  if (entries.length > 0 || (body && String(body).trim())) {
    const keyWidth = Math.min(18, Math.max(6, ...entries.map(([k]) => k.length)));
    entries.forEach(([key, value], index) => {
      const isLast = index === entries.length - 1 && !body;
      const branch = paint('gray', isLast ? '└─' : '├─');
      const kLabel = paint('dim', key.padEnd(keyWidth, ' '));
      const vText = paint(key === 'error' || key === 'code' && level === 'error' ? 'brightRed' : 'cyan', cleanScalar(value, 220));
      lines.push(`${paint('gray', '           ')} ${branch} ${kLabel} : ${vText}`);
    });
    if (body && String(body).trim()) {
      const textLines = redact(String(body)).split(/\r?\n/).slice(0, 4);
      textLines.forEach((line, idx) => {
        const isLast = idx === textLines.length - 1;
        const branch = paint('gray', isLast ? '└─' : '│ ');
        lines.push(`${paint('gray', '           ')} ${branch} ${paint('white', cleanScalar(line, 240))}`);
      });
    }
  }
  return `${lines.join('\n')}\n`;
}

export function createLogger({ level, stream = process.stdout, colors, maxHistory = 400 } = {}) {
  const resolvedLevel = resolveLogLevel(level);
  const minRank = LEVELS[resolvedLevel] ?? LEVELS.info;
  const useColor = shouldUseColor(colors, stream);
  const historyLimit = Number.isInteger(maxHistory) && maxHistory > 0 ? Math.min(2000, maxHistory) : 400;
  const history = [];
  const levelCounts = { debug: 0, info: 0, warn: 0, error: 0 };
  const tagCounts = Object.create(null);

  const sanitizeFields = fields => {
    if (!fields || typeof fields !== 'object') return null;
    const out = {};
    for (const [key, value] of Object.entries(fields)) {
      if (value === undefined || value === null || value === '') continue;
      out[redact(String(key))] = cleanScalar(value, 220);
    }
    return Object.keys(out).length ? out : null;
  };

  const emit = (lvl, tag, title, fields = null, body = '') => {
    const rank = LEVELS[lvl] ?? LEVELS.info;
    const timestamp = new Date();
    if (resolvedLevel !== 'silent') {
      const safeFields = sanitizeFields(fields);
      history.push({
        at: timestamp.toISOString(),
        level: lvl,
        tag: String(tag || 'INFO'),
        title: cleanScalar(title, 220),
        ...(safeFields ? { fields: safeFields } : {}),
        ...(body && String(body).trim() ? { body: cleanScalar(body, 260) } : {})
      });
      if (history.length > historyLimit) history.shift();
      if (Object.hasOwn(levelCounts, lvl)) levelCounts[lvl] += 1;
      const safeTag = String(tag || 'INFO');
      tagCounts[safeTag] = (tagCounts[safeTag] || 0) + 1;
    }
    if (rank < minRank) return false;
    const formatted = formatPrettyLog({ level: lvl, tag, title, fields, body, color: useColor, timestamp });
    try {
      stream?.write?.(formatted);
    } catch {}
    return true;
  };

  const logger = {
    level: resolvedLevel,
    isEnabled: lvl => (LEVELS[lvl] ?? LEVELS.info) >= minRank,
    recent: ({ level: filterLevel = null, tag: filterTag = null, query = null, limit = 30 } = {}) => {
      const minFilterRank = filterLevel && Object.hasOwn(LEVELS, String(filterLevel).toLowerCase())
        ? LEVELS[String(filterLevel).toLowerCase()]
        : 0;
      const normalizedTag = filterTag ? String(filterTag).trim().toUpperCase() : null;
      const q = query ? String(query).trim().toLowerCase() : null;
      const cap = Math.max(1, Math.min(200, Number.isInteger(limit) ? limit : 30));
      const matched = [];
      for (let i = history.length - 1; i >= 0 && matched.length < cap; i -= 1) {
        const entry = history[i];
        if ((LEVELS[entry.level] ?? 0) < minFilterRank) continue;
        if (normalizedTag && entry.tag !== normalizedTag) continue;
        if (q) {
          const hay = `${entry.tag} ${entry.title} ${entry.body || ''} ${entry.fields ? JSON.stringify(entry.fields) : ''}`.toLowerCase();
          if (!hay.includes(q)) continue;
        }
        matched.push(entry);
      }
      return matched;
    },
    stats: () => ({
      level: resolvedLevel,
      buffered: history.length,
      capacity: historyLimit,
      levelCounts: { ...levelCounts },
      tagCounts: { ...tagCounts },
      oldestAt: history[0]?.at || null,
      newestAt: history.at(-1)?.at || null
    }),
    debug: (tag, title, fields, body) => emit('debug', tag, title, fields, body),
    info: (tag, title, fields, body) => emit('info', tag, title, fields, body),
    warn: (tag, title, fields, body) => emit('warn', tag, title, fields, body),
    error: (tag, title, fields, body) => emit('error', tag, title, fields, body),
    waIn: (title, fields, body) => emit('info', 'WA_IN', title, fields, body),
    waOut: (title, fields, body) => emit('info', 'WA_OUT', title, fields, body),
    route: (title, fields, body) => emit('info', 'ROUTE', title, fields, body),
    task: (title, fields, body) => emit('info', 'TASK', title, fields, body),
    tool: (title, fields, body) => emit('info', 'TOOL', title, fields, body),
    memory: (title, fields, body) => emit('info', 'MEM', title, fields, body),
    media: (title, fields, body) => emit('info', 'MEDIA', title, fields, body),
    tts: (title, fields, body) => emit('info', 'TTS', title, fields, body),
    gateway: (title, fields, body) => emit('info', 'GATEWAY', title, fields, body),
    model: (title, fields, body) => emit('debug', 'MODEL', title, fields, body),
    // Pino-compatible child adapter for Baileys/gitplog so library logs are pretty, redacted, and noise-filtered.
    asBaileysLogger() {
      const makeLevelFn = (lvl) => (...args) => {
        if ((LEVELS[lvl] ?? LEVELS.info) < minRank && lvl !== 'error' && lvl !== 'warn') return;
        let obj = null;
        let msg = '';
        for (const arg of args) {
          if (typeof arg === 'string') msg = msg ? `${msg} ${arg}` : arg;
          else if (arg && typeof arg === 'object') obj = obj ? { ...obj, ...arg } : arg;
        }
        const combined = `${msg} ${obj?.msg || ''}`.trim();
        if (!combined && !obj) return;
        if (lvl === 'trace' || lvl === 'debug') {
          if (/SessionEntry|ephemeralKeyPair|rootKey|baseKey|pendingPreKey|chainKey/i.test(combined)) return;
          return emit('debug', 'GATEWAY', combined || 'Baileys trace', sanitizeBaileysFields(obj));
        }
        if (/Closing session|Opening session|Removing old closed session/i.test(combined)) {
          return emit('debug', 'SIGNAL', 'Signal ratchet session rotated');
        }
        return emit(lvl === 'fatal' ? 'error' : lvl, 'GATEWAY', combined || 'Gateway event', sanitizeBaileysFields(obj));
      };
      const pinoLike = {
        level: resolvedLevel === 'debug' ? 'debug' : resolvedLevel === 'silent' ? 'silent' : 'warn',
        trace: makeLevelFn('debug'),
        debug: makeLevelFn('debug'),
        info: makeLevelFn('info'),
        warn: makeLevelFn('warn'),
        error: makeLevelFn('error'),
        fatal: makeLevelFn('error'),
        child: () => pinoLike
      };
      return pinoLike;
    }
  };
  return logger;
}

function sanitizeBaileysFields(obj, seen = new WeakSet()) {
  if (!obj || typeof obj !== 'object') return null;
  if (seen.has(obj)) return '[circular]';
  seen.add(obj);
  const out = {};
  const secretKey = /(?:token|secret|pass|password|auth|credential|cookie|pairing|qr|private|identity|session|noise|signed.*key|registration)/i;
  for (const [key, value] of Object.entries(obj)) {
    if (['msg', 'level', 'time', 'pid', 'hostname', 'creds', 'keys', 'noiseKey', 'signedIdentityKey', 'signedPreKey', 'advSecretKey', 'session', '_chains', 'registrationId', 'qr'].includes(key) || secretKey.test(key)) continue;
    if (Buffer.isBuffer(value) || value instanceof Uint8Array) continue;
    if (value && typeof value === 'object' && ('_chains' in value || 'currentRatchet' in value || 'ephemeralKeyPair' in value)) continue;
    out[key] = value && typeof value === 'object' ? sanitizeBaileysFields(value, seen) : value;
  }
  return Object.keys(out).length ? out : null;
}

let signalFilterInstalled = false;
export function installSignalLogFilter(appLogger = null) {
  if (signalFilterInstalled) return;
  signalFilterInstalled = true;
  const isSignalNoise = args => {
    const first = typeof args[0] === 'string' ? args[0] : '';
    if (/^(?:Closing|Opening|Removing old closed|Migrating|Storing)\s+(?:open\s+)?session:?/i.test(first)) return true;
    return args.some(arg => arg && typeof arg === 'object' && (arg.constructor?.name === 'SessionEntry' || '_chains' in arg || 'currentRatchet' in arg));
  };
  for (const method of ['info', 'log', 'debug', 'warn']) {
    const original = console[method].bind(console);
    console[method] = (...args) => {
      if (isSignalNoise(args)) {
        appLogger?.debug?.('SIGNAL', 'WhatsApp E2E session key rotation suppressed from raw stdout');
        return;
      }
      return original(...args);
    };
  }
}
