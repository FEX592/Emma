import { extractQueryTerms, isProtectedCategory } from './context-classifier.mjs';

/**
 * Loss-Aware Context Compression Engine for EMMA.
 *
 * Research-grounded architecture:
 * - Evaluates microsoft/LLMLingua, LLMLingua-2, LongLLMLingua (MIT) and
 *   liyucheng09/Selective_Context. Because those upstream libraries require
 *   Python + PyTorch + HuggingFace encoder/causal models (gpt2,
 *   XLM-RoBERTa-large, mBERT, spaCy), EMMA does NOT bundle them in Node.js.
 * - Instead, EMMA ships a fast, zero-dependency pure-Node pipeline combining:
 *   1. Lossless structural compaction (whitespace, ANSI, duplicate lines, logs).
 *   2. LongLLMLingua-inspired question-aware coarse-to-fine chunk scoring.
 *   3. Selective-Context-inspired lexical self-information heuristic.
 * - Plus an optional HTTP adapter for an external LLMLingua-2 service when
 *   explicitly configured via EMMA_LLMLINGUA_URL or constructor options.
 *   Falls back gracefully to pure-Node compression / original text if absent.
 */

export const COMPRESSION_ENGINE_RESEARCH = Object.freeze([
  {
    name: 'Microsoft LLMLingua (v1)',
    repo: 'https://github.com/microsoft/LLMLingua',
    license: 'MIT',
    runtimeRequirements: 'Python >=3.8, PyTorch, HuggingFace transformers, small causal LLM (GPT-2 / Phi-2 / LLaMA-7B)',
    decision: 'principles_only',
    reason: 'Causal-LM perplexity scoring adds heavy Python/GPU overhead incompatible with lightweight Node.js / Termux / gVisor hosts; adopted iterative budget-aware pruning principle.'
  },
  {
    name: 'Microsoft LongLLMLingua',
    repo: 'https://github.com/microsoft/LLMLingua',
    license: 'MIT',
    runtimeRequirements: 'Python >=3.8, PyTorch, transformers, causal LLM',
    decision: 'principles_only',
    reason: 'Question-aware coarse-to-fine document ranking and lost-in-the-middle mitigation are directly valuable; implemented in pure Node.js via query-overlap + salience scoring.'
  },
  {
    name: 'Microsoft LLMLingua-2',
    repo: 'https://github.com/microsoft/LLMLingua',
    license: 'MIT',
    runtimeRequirements: 'Python >=3.8, PyTorch, transformers, XLM-RoBERTa-large / mBERT token classifier (3x-6x faster than v1)',
    decision: 'optional_external_adapter',
    reason: 'Strongest task-agnostic neural compressor; exposed as an optional HTTP adapter (EMMA_LLMLINGUA_URL) with graceful fallback so hosts with GPU/Python can opt in without bloating default installs.'
  },
  {
    name: 'Selective Context',
    repo: 'https://github.com/liyucheng09/Selective_Context',
    license: 'MIT/Research (EMNLP 2023)',
    runtimeRequirements: 'Python, PyTorch, transformers (GPT-2), spaCy (en_core_web_sm / zh_core_web_sm), nltk',
    decision: 'principles_only',
    reason: 'Self-information lexical pruning concept is sound, but GPT-2 + spaCy proxy overhead hurts latency and risks losing subtle syntax/code; implemented lightweight lexical surprisal heuristic with strict identifier protection.'
  }
]);

export const COMPRESSION_INTENSITY = Object.freeze({
  NONE: 'none',
  LIGHT: 'light',
  MODERATE: 'moderate',
  AGGRESSIVE: 'aggressive'
});

const ANSI_ESCAPE_RE = /\u001b\[[0-9;]*[A-Za-z]/g;
const CRITICAL_LINE_RE = /(?:error|exception|traceback|fatal|warn(?:ing)?|denied|forbidden|refused|timeout|timed\s+out|failed|failure|verified|unverified|never|must\s+not|do\s+not|required|https?:\/\/|\/[a-z0-9_.-]+\/[a-z0-9_./-]+|\b\d{3,}\b|\.(?:mjs|js|ts|tsx|py|json|md|yml|yaml|sql|sh)\b)/i;
const CRITICAL_CODE_RE = /\b[A-Z][A-Z0-9]*_[A-Z0-9_]{2,}\b|\bE[A-Z]{4,}\b/;

function isCriticalLine(line) {
  const s = String(line || '');
  return CRITICAL_LINE_RE.test(s) || CRITICAL_CODE_RE.test(s);
}

/**
 * Lossless structural compaction: strips ANSI codes, normalizes trailing spaces
 * and blank-line runs, and folds consecutive identical lines (e.g., noisy logs).
 */
export function compactStructuralLossless(text) {
  let out = String(text || '').replace(ANSI_ESCAPE_RE, '');
  if (!out) return { text: '', changed: false, foldedRepeats: 0 };

  const lines = out.replace(/\r\n/g, '\n').split('\n');
  const folded = [];
  let prev = null;
  let repeatCount = 0;
  let foldedRepeats = 0;

  const flushRepeat = () => {
    if (repeatCount > 1) {
      folded.push(`  [... repeated ${repeatCount} additional time(s)]`);
      foldedRepeats += repeatCount - 1;
    }
    repeatCount = 0;
  };

  let blankRun = 0;
  for (const rawLine of lines) {
    const trimmedRight = rawLine.replace(/[ \t]+$/g, '');
    if (trimmedRight === '') {
      flushRepeat();
      prev = null;
      blankRun += 1;
      if (blankRun <= 1) folded.push('');
      continue;
    }
    blankRun = 0;
    if (prev !== null && trimmedRight === prev && trimmedRight.length >= 12) {
      repeatCount += 1;
      continue;
    }
    flushRepeat();
    folded.push(trimmedRight);
    prev = trimmedRight;
  }
  flushRepeat();

  const compacted = folded.join('\n').trim();
  return {
    text: compacted,
    changed: compacted !== String(text || ''),
    foldedRepeats
  };
}

/**
 * Safely minifies JSON strings (removes pretty-print indentation whitespace)
 * without altering any keys, values, or types. Returns null if not valid JSON.
 */
export function compactJsonLossless(text) {
  const trimmed = String(text || '').trim();
  if (!((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']')))) {
    return null;
  }
  try {
    const parsed = JSON.parse(trimmed);
    const minified = JSON.stringify(parsed);
    if (minified.length < trimmed.length) {
      return minified;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Computes a lightweight lexical self-information / salience score for each line
 * or sentence without requiring an external neural model. High-surprisal tokens
 * (rare terms, identifiers, numbers, error codes, query matches) score higher.
 */
function scoreUnitsByInformationAndQuery(units, queryTerms = []) {
  const df = new Map();
  const tokenized = units.map(u => {
    const toks = (String(u).toLowerCase().match(/[a-z0-9_./:-]{2,}/g) || []);
    const unique = new Set(toks);
    for (const t of unique) df.set(t, (df.get(t) || 0) + 1);
    return { toks, unique };
  });

  const N = Math.max(1, units.length);
  const querySet = new Set(queryTerms.map(t => t.toLowerCase()));

  return units.map((unit, idx) => {
    const { toks, unique } = tokenized[idx];
    if (!unit.trim()) return { idx, unit, score: 0, critical: false };
    const critical = isCriticalLine(unit);
    let idfSum = 0;
    let queryHits = 0;
    for (const t of unique) {
      const idf = Math.log(1 + (N / (df.get(t) || 1)));
      idfSum += idf;
      if (querySet.has(t)) queryHits += 1;
    }
    const meanIdf = unique.size > 0 ? idfSum / unique.size : 0;
    const densityPenalty = toks.length > 0 && (unique.size / toks.length) < 0.35 ? -0.4 : 0;
    const positionBoost = (idx === 0 || idx === N - 1) ? 0.45 : 0;
    const queryBoost = queryHits > 0 ? Math.min(2.4, queryHits * 0.6) : 0;
    const criticalBoost = critical ? 1.6 : 0;
    const score = meanIdf + queryBoost + criticalBoost + positionBoost + densityPenalty;
    return { idx, unit, score, critical, queryHits };
  });
}

function splitUnits(text) {
  const raw = String(text || '');
  const lines = raw.split('\n');
  if (lines.length >= 4) return { mode: 'lines', units: lines };
  // Sentence split for prose paragraphs
  const sentences = raw.match(/[^.!?\n]+[.!?\n]*/g) || [raw];
  return { mode: 'sentences', units: sentences.map(s => s.trim()).filter(Boolean) };
}

/**
 * Deduplicates near-identical or repeated boilerplate lines across a long non-JSON
 * block while preserving the first occurrence and critical markers.
 */
function deduplicateRepeatedUnits(units) {
  const seen = new Set();
  const out = [];
  let removed = 0;
  for (const unit of units) {
    const key = unit.toLowerCase().replace(/\s+/g, ' ').trim();
    if (!key) {
      out.push(unit);
      continue;
    }
    if (key.length >= 24 && seen.has(key)) {
      removed += 1;
      continue;
    }
    if (key.length >= 24) seen.add(key);
    out.push(unit);
  }
  return { units: out, removed };
}

/**
 * Compresses a single non-protected context segment with adaptive intensity.
 * Always preserves original if:
 * - segment is protected
 * - segment is already compressed/summarized (never double-compress!)
 * - compression fails or yields negligible savings (<3%)
 */
export function compressContextSegment(text, {
  category = 'relevant_knowledge',
  isProtected = false,
  isCompressed = false,
  isSummary = false,
  intensity = COMPRESSION_INTENSITY.LIGHT,
  query = '',
  targetRatio = null,
  sourcePointer = null
} = {}) {
  const original = String(text || '');
  if (!original || isProtected || isProtectedCategory(category) || isCompressed || isSummary || intensity === COMPRESSION_INTENSITY.NONE) {
    return {
      text: original,
      compressed: false,
      method: 'none',
      originalChars: original.length,
      compressedChars: original.length,
      ratio: 1
    };
  }

  // Stage 1: Always run lossless compaction first (safe for JSON, logs, markdown).
  const jsonMin = compactJsonLossless(original);
  if (jsonMin !== null) {
    const savings = 1 - (jsonMin.length / original.length);
    if (savings >= 0.03) {
      return {
        text: jsonMin,
        compressed: true,
        method: 'json_lossless_minify',
        originalChars: original.length,
        compressedChars: jsonMin.length,
        ratio: Number((jsonMin.length / original.length).toFixed(3))
      };
    }
    // Valid JSON that's already compact — never destructively line-prune JSON!
    return {
      text: original,
      compressed: false,
      method: 'none_valid_json',
      originalChars: original.length,
      compressedChars: original.length,
      ratio: 1
    };
  }

  // Stage 1b: Safely minify pretty-printed JSON trailing after a short label header (e.g. `Persistent TODO list: [...]`).
  const embeddedJsonMatch = original.match(/^([^\n{[\]]{1,160}:\s*)([\s\S]*[\]}]\s*)$/);
  if (embeddedJsonMatch) {
    const minTail = compactJsonLossless(embeddedJsonMatch[2]);
    if (minTail !== null) {
      const candidate = `${embeddedJsonMatch[1]}${minTail}`;
      if (candidate.length < original.length * 0.97) {
        return {
          text: candidate,
          compressed: true,
          method: 'embedded_json_lossless_minify',
          originalChars: original.length,
          compressedChars: candidate.length,
          ratio: Number((candidate.length / original.length).toFixed(3))
        };
      }
      return {
        text: original,
        compressed: false,
        method: 'none_valid_json',
        originalChars: original.length,
        compressedChars: original.length,
        ratio: 1
      };
    }
  }

  // Never destructively prune structured JSON-prefixed lines (e.g. `Observed context: {...}`).
  const hasEmbeddedJsonPayload = /:\s*[\[{]/.test(original.slice(0, 200)) && /[\]}]\s*$/.test(original);
  const lossless = compactStructuralLossless(original);
  let working = lossless.text;

  if (intensity === COMPRESSION_INTENSITY.LIGHT || hasEmbeddedJsonPayload || original.length < 360) {
    if (working.length < original.length * 0.97) {
      return {
        text: working,
        compressed: true,
        method: 'structural_lossless',
        originalChars: original.length,
        compressedChars: working.length,
        ratio: Number((working.length / original.length).toFixed(3)),
        foldedRepeats: lossless.foldedRepeats
      };
    }
    return {
      text: original,
      compressed: false,
      method: 'none',
      originalChars: original.length,
      compressedChars: original.length,
      ratio: 1
    };
  }

  // Stage 2: Query-aware + lexical self-information extractive pruning
  // (inspired by LongLLMLingua + Selective Context).
  const { mode, units: rawUnits } = splitUnits(working);
  const deduped = deduplicateRepeatedUnits(rawUnits);
  const units = deduped.units;

  if (units.length <= 3) {
    const candidate = deduped.removed > 0 ? units.join(mode === 'lines' ? '\n' : ' ') : working;
    if (candidate.length < original.length * 0.97) {
      return {
        text: candidate,
        compressed: true,
        method: 'structural_lossless_dedupe',
        originalChars: original.length,
        compressedChars: candidate.length,
        ratio: Number((candidate.length / original.length).toFixed(3))
      };
    }
    return {
      text: original,
      compressed: false,
      method: 'none',
      originalChars: original.length,
      compressedChars: original.length,
      ratio: 1
    };
  }

  const defaultKeepRatio = intensity === COMPRESSION_INTENSITY.AGGRESSIVE ? 0.42 : 0.65;
  const keepRatio = Number.isFinite(targetRatio)
    ? Math.max(0.25, Math.min(0.95, targetRatio))
    : defaultKeepRatio;

  const queryTerms = extractQueryTerms(query);
  const scored = scoreUnitsByInformationAndQuery(units, queryTerms);
  const keepCount = Math.max(3, Math.ceil(units.length * keepRatio));

  // Always keep critical lines/sentences (errors, negations, paths, URLs, codes),
  // then fill remaining slots with top information+query scored units.
  const keepIndices = new Set();
  const sorted = [...scored].sort((a, b) => {
    if (a.critical !== b.critical) return a.critical ? -1 : 1;
    return b.score - a.score;
  });
  for (const item of sorted) {
    if (keepIndices.size >= keepCount && !item.critical) break;
    keepIndices.add(item.idx);
  }
  // Preserve original relative order so meaning & causality stay intact.
  const kept = [];
  let omittedRun = 0;
  for (let i = 0; i < units.length; i += 1) {
    if (keepIndices.has(i)) {
      if (omittedRun > 0) {
        kept.push(mode === 'lines' ? `[... ${omittedRun} lower-relevance line(s) condensed${sourcePointer ? `; ${sourcePointer}` : ''}]` : `[...]`);
        omittedRun = 0;
      }
      kept.push(units[i]);
    } else {
      omittedRun += 1;
    }
  }
  if (omittedRun > 0) {
    kept.push(mode === 'lines' ? `[... ${omittedRun} lower-relevance line(s) condensed${sourcePointer ? `; ${sourcePointer}` : ''}]` : `[...]`);
  }

  const candidate = kept.join(mode === 'lines' ? '\n' : ' ').trim();
  if (!candidate || candidate.length >= original.length * 0.97) {
    return {
      text: original,
      compressed: false,
      method: 'none',
      originalChars: original.length,
      compressedChars: original.length,
      ratio: 1
    };
  }

  return {
    text: candidate,
    compressed: true,
    method: 'query_aware_self_info_extractive',
    originalChars: original.length,
    compressedChars: candidate.length,
    ratio: Number((candidate.length / original.length).toFixed(3)),
    keptUnits: keepIndices.size,
    totalUnits: units.length,
    removedDuplicates: deduped.removed
  };
}

/**
 * Optional external LLMLingua-2 HTTP adapter.
 * Used ONLY when explicitly configured via endpoint URL. Returns null on any
 * error/timeout so the caller cleanly falls back to pure-Node compression.
 */
export async function compressWithExternalLLMLingua2(text, {
  endpoint = process.env.EMMA_LLMLINGUA_URL || '',
  targetRatio = 0.55,
  timeoutMs = 1500,
  fetchImpl = globalThis.fetch
} = {}) {
  const url = String(endpoint || '').trim();
  if (!url || typeof fetchImpl !== 'function' || !text) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(200, Math.min(10_000, timeoutMs)));
  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: String(text), rate: targetRatio, force_tokens: ['\n', '?', '!', 'never', 'must', 'not'] }),
      signal: controller.signal
    });
    if (!response.ok) return null;
    const data = await response.json();
    const out = typeof data?.compressed_prompt === 'string'
      ? data.compressed_prompt
      : (typeof data?.text === 'string' ? data.text : null);
    if (!out || out.length >= String(text).length) return null;
    return {
      text: out,
      compressed: true,
      method: 'external_llmlingua2',
      originalChars: String(text).length,
      compressedChars: out.length,
      ratio: Number((out.length / String(text).length).toFixed(3))
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
