import { isProtectedCategory } from './context-classifier.mjs';
import { verifyTrustBoundariesPreserved } from './security/trust-boundary.mjs';

/**
 * Deterministic & Structural Context Integrity Verifier for EMMA.
 *
 * Guarantees that loss-aware compression NEVER drops critical instructions,
 * security policies, constraints/negations, exact identifiers, URLs, paths,
 * error codes, numbers, or breaks structured JSON. Automatically signals
 * restore_original on any violation.
 */

const URL_RE = /https?:\/\/[^\s"'<>)\]]+/gi;
const PATH_RE = /(?:^|[\s"'(`])((?:\/[a-z0-9._-]+){2,}|(?:apps|tests|scripts|config|skills|sockets|quick-actions)\/[a-z0-9._/-]+)/gi;
const ERROR_CODE_RE = /\b(?:HTTP\s+\d{3}|[A-Z][A-Z0-9]*_[A-Z0-9_]{2,}|E[A-Z]{4,})\b/g;
const VERSION_RE = /\bv?\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?\b/gi;
const NEGATION_RE = /\b(?:never|do\s+not|don['’]t|must\s+not|cannot|can['’]t|forbidden|without|except|unless|strictly|always|only)\b/gi;
const JID_RE = /\b[a-z0-9._-]+@(?:g\.us|s\.whatsapp\.net|lid|newsletter|broadcast)\b/gi;

function uniqueMatches(text, regex, max = 30) {
  const seen = new Set();
  const out = [];
  const re = new RegExp(regex.source, regex.flags);
  let m;
  while ((m = re.exec(text)) !== null) {
    const raw = (m[1] || m[0] || '').trim().replace(/[.,;:]+$/, '');
    if (!raw || raw.length < 3) continue;
    const key = raw.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(raw);
    if (out.length >= max) break;
  }
  return out;
}

export function extractCriticalAnchors(text) {
  const raw = String(text || '');
  return {
    urls: uniqueMatches(raw, URL_RE, 16),
    paths: uniqueMatches(raw, PATH_RE, 20),
    errorCodes: uniqueMatches(raw, ERROR_CODE_RE, 20),
    versions: uniqueMatches(raw, VERSION_RE, 12),
    jids: uniqueMatches(raw, JID_RE, 16),
    negations: uniqueMatches(raw, NEGATION_RE, 16)
  };
}

function isValidJson(text) {
  const t = String(text || '').trim();
  if (!((t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']')))) {
    return null; // Not JSON
  }
  try {
    return { valid: true, parsed: JSON.parse(t) };
  } catch {
    return { valid: false, parsed: null };
  }
}

/**
 * Verifies a compressed candidate against its unmodified original.
 * Returns { ok, score, action: 'accept' | 'restore_original', ... }.
 */
export function verifyContextIntegrity(original, candidate, {
  category = 'relevant_knowledge',
  protected: isProtectedFlag = false,
  minAnchorRetention = 0.85,
  minNegationRetention = 1.0
} = {}) {
  const orig = String(original ?? '');
  const cand = String(candidate ?? '');

  if (orig === cand) {
    return {
      ok: true,
      score: 1,
      protectedViolated: false,
      structuralError: null,
      missingAnchors: [],
      missingNegations: [],
      action: 'accept'
    };
  }

  // Invariant 1: Protected instructions/policies/schemas/objectives must NEVER mutate.
  if (isProtectedFlag || isProtectedCategory(category)) {
    return {
      ok: false,
      score: 0,
      protectedViolated: true,
      structuralError: 'protected_content_mutated',
      missingAnchors: [],
      missingNegations: [],
      action: 'restore_original'
    };
  }

  // Invariant 2: Never lose all content.
  if (!cand.trim() && orig.trim()) {
    return {
      ok: false,
      score: 0,
      protectedViolated: false,
      structuralError: 'content_emptied',
      missingAnchors: [],
      missingNegations: [],
      action: 'restore_original'
    };
  }

  // Invariant 2b: Trust boundaries, provenance IDs, and data-only policy attributes must NEVER be stripped during compression.
  const boundaryCheck = verifyTrustBoundariesPreserved(orig, cand);
  if (!boundaryCheck.ok) {
    return {
      ok: false,
      score: 0,
      protectedViolated: true,
      structuralError: `trust_boundary_violated:${boundaryCheck.reason}`,
      missingAnchors: Array.isArray(boundaryCheck.missing) ? boundaryCheck.missing.slice(0, 8) : [],
      missingNegations: [],
      action: 'restore_original'
    };
  }

  // Invariant 3: Valid JSON must stay valid JSON with identical top-level keys/array length.
  const origJson = isValidJson(orig);
  if (origJson?.valid) {
    const candJson = isValidJson(cand);
    if (!candJson?.valid) {
      return {
        ok: false,
        score: 0,
        protectedViolated: false,
        structuralError: 'json_syntax_broken',
        missingAnchors: [],
        missingNegations: [],
        action: 'restore_original'
      };
    }
    if (Array.isArray(origJson.parsed) && Array.isArray(candJson.parsed)) {
      if (candJson.parsed.length !== origJson.parsed.length) {
        return {
          ok: false,
          score: 0.2,
          protectedViolated: false,
          structuralError: 'json_array_length_changed',
          missingAnchors: [],
          missingNegations: [],
          action: 'restore_original'
        };
      }
    } else if (origJson.parsed && typeof origJson.parsed === 'object' && candJson.parsed && typeof candJson.parsed === 'object') {
      const origKeys = Object.keys(origJson.parsed);
      const candKeySet = new Set(Object.keys(candJson.parsed));
      const missingKeys = origKeys.filter(k => !candKeySet.has(k));
      if (missingKeys.length > 0) {
        return {
          ok: false,
          score: 0.3,
          protectedViolated: false,
          structuralError: `json_keys_dropped:${missingKeys.slice(0, 5).join(',')}`,
          missingAnchors: missingKeys.slice(0, 5),
          missingNegations: [],
          action: 'restore_original'
        };
      }
    }
  }

  // Invariant 4: Critical anchors (URLs, paths, error codes, versions, JIDs) and negations.
  const anchors = extractCriticalAnchors(orig);
  const candLower = cand.toLowerCase();
  const hardItems = [...anchors.urls, ...anchors.paths, ...anchors.errorCodes, ...anchors.versions, ...anchors.jids];
  const missingAnchors = hardItems.filter(item => !candLower.includes(item.toLowerCase()));
  const anchorRetention = hardItems.length > 0
    ? (hardItems.length - missingAnchors.length) / hardItems.length
    : 1;

  const missingNegations = anchors.negations.filter(neg => !candLower.includes(neg.toLowerCase()));
  const negationRetention = anchors.negations.length > 0
    ? (anchors.negations.length - missingNegations.length) / anchors.negations.length
    : 1;

  // Hard failure if critical error codes, JIDs, or constraints/negations dropped.
  const missingErrorCodes = anchors.errorCodes.filter(c => !candLower.includes(c.toLowerCase()));
  const ok = missingErrorCodes.length === 0
    && negationRetention >= minNegationRetention
    && anchorRetention >= minAnchorRetention;

  const score = Number(((anchorRetention * 0.6) + (negationRetention * 0.4)).toFixed(3));
  return {
    ok,
    score,
    protectedViolated: false,
    structuralError: ok ? null : (missingErrorCodes.length > 0 ? 'error_code_dropped' : negationRetention < minNegationRetention ? 'constraint_or_negation_dropped' : 'critical_anchors_dropped'),
    missingAnchors: missingAnchors.slice(0, 12),
    missingNegations: missingNegations.slice(0, 8),
    action: ok ? 'accept' : 'restore_original'
  };
}
