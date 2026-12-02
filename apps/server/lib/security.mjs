import { randomBytes, timingSafeEqual } from 'node:crypto';

const SECRET_PATTERNS = [
  /\b(?:sk-[A-Za-z0-9_-]{12,}|sk-ant-[A-Za-z0-9_-]{12,})\b/g,
  /\b(?:Bearer\s+)[A-Za-z0-9._~+/-]{8,}/gi,
  /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret|authorization)\s*[:=]\s*[^\s,;]+/gi,
  /\b\d{6,8}-\d{6,8}\b/g
];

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
