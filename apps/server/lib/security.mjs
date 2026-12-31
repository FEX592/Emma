import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';

const SECRET_PATTERNS = [
  /\b(?:sk-[A-Za-z0-9_-]{12,}|sk-ant-[A-Za-z0-9_-]{12,})\b/g,
  /\b(?:Bearer\s+)[A-Za-z0-9._~+/-]{8,}/gi,
  /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret|authorization)\s*[:=]\s*[^\s,;]+/gi,
  /\b\d{6,8}-\d{6,8}\b/g
];

const SENSITIVE_ENV_NAMES = new Set([
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'CUSTOM_API_KEY',
  'NVIDIA_API_KEY',
  'TTS_API_KEY',
  'GEMINI_API_KEY',
  'EMMA_DASHBOARD_TOKEN',
  'EMMA_SESSION_SECRET'
]);

const SENSITIVE_ENV_PATTERN = /(?:_API_KEY|_SECRET|_TOKEN|_PASSWORD|_PRIVATE_KEY|_AUTH_TOKEN|_ACCESS_KEY)$/i;

export function sanitizeChildEnv(env = process.env) {
  const safe = {};
  if (!env || typeof env !== 'object') return safe;
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (SENSITIVE_ENV_NAMES.has(key.toUpperCase())) continue;
    if (SENSITIVE_ENV_PATTERN.test(key)) continue;
    safe[key] = value;
  }
  return safe;
}

export function resolveShell(env = process.env) {
  const envShell = typeof env?.SHELL === 'string' ? env.SHELL.trim() : '';
  if (envShell && existsSync(envShell)) return envShell;
  // Prefer /bin/sh (works inside proot/containers), then PREFIX path (native Termux)
  if (existsSync('/bin/sh')) return '/bin/sh';
  const prefix = typeof env?.PREFIX === 'string' ? env.PREFIX.trim() : '';
  if (prefix) {
    const termuxSh = `${prefix}/bin/sh`;
    if (existsSync(termuxSh)) return termuxSh;
  }
  if (existsSync('/usr/bin/sh')) return '/usr/bin/sh';
  return 'sh';
}

export function isAllowedHost(hostHeader, { bindHost = '127.0.0.1', allowRemote = false, trustedHosts = [] } = {}) {
  const raw = String(hostHeader || '').trim().toLowerCase();
  if (!raw) return false;
  if (allowRemote) return true;
  // Strip IPv6 brackets and optional :port cleanly.
  let hostname = raw;
  if (hostname.startsWith('[')) {
    const end = hostname.indexOf(']');
    if (end < 0) return false;
    hostname = hostname.slice(1, end);
  } else {
    const colon = hostname.indexOf(':');
    if (colon >= 0) hostname = hostname.slice(0, colon);
  }
  if (hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1') return true;
  if (bindHost && hostname === String(bindHost).toLowerCase()) return true;
  if (Array.isArray(trustedHosts) && trustedHosts.some(h => hostname === String(h).toLowerCase())) return true;
  return false;
}

export function redact(value) {
  let text = String(value ?? '');
  for (const pattern of SECRET_PATTERNS) text = text.replace(pattern, '[REDACTED]');
  return text.slice(0, 2000);
}

export function safeError(error, fallback = 'The operation could not be completed.') {
  const code = String(error?.code || 'INTERNAL_ERROR').toUpperCase().replace(/[^A-Z0-9_]/g, '_').slice(0, 48);
  const transient = new Set(['NETWORK_TIMEOUT', 'NETWORK_UNAVAILABLE', 'RATE_LIMITED', 'TEMPORARY_UNAVAILABLE']);
  const retryable = transient.has(code);
  return {
    code,
    summary: retryable ? 'A temporary connection problem occurred. Retry is available.' : fallback,
    retryable,
    diagnostic: redact(error?.message || fallback)
  };
}

export function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function newSessionSecret() {
  return randomBytes(32).toString('base64url');
}

export function cookieValue(header, name) {
  const entry = String(header || '').split(';').map(x => x.trim()).find(x => x.startsWith(`${name}=`));
  return entry ? decodeURIComponent(entry.slice(name.length + 1)) : '';
}
