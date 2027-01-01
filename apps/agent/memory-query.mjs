/**
 * Full-database, model-decided memory query for EMMA.
 *
 * Queries candidates across the entire SQLite database with NO hardcoded access
 * blocks, then lets the model evaluate both requester access appropriateness and
 * relevance to pick the best memory (or hands all unblocked candidates to the
 * calling task model with full provenance metadata).
 */

function stripPrivateReasoning(text = '') {
  return String(text || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .trim();
}

function unwrapRawText(raw) {
  if (!raw) return '';
  if (typeof raw === 'string') return raw;
  if (typeof raw === 'object') {
    if ('bestId' in raw || 'selectedIds' in raw || 'withheldIds' in raw) return raw;
    if (typeof raw.text === 'string') return raw.text;
    if (typeof raw.content === 'string') return raw.content;
    if (typeof raw.output_text === 'string') return raw.output_text;
    if (typeof raw.message?.content === 'string') return raw.message.content;
  }
  return String(raw);
}

function parseJsonObjectLoose(raw) {
  const unwrapped = unwrapRawText(raw);
  if (unwrapped && typeof unwrapped === 'object') return unwrapped;
  const cleaned = stripPrivateReasoning(unwrapped);
  if (!cleaned) return null;

  const tryParse = (s) => {
    try {
      const parsed = JSON.parse(s);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  };

  const direct = tryParse(cleaned);
  if (direct) return direct;

  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch) {
    const fenced = tryParse(fenceMatch[1].trim());
    if (fenced) return fenced;
  }

  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    const sliced = tryParse(cleaned.slice(firstBrace, lastBrace + 1));
    if (sliced) return sliced;
  }

  return null;
}

function hasUsableModelProvider(provider, settings = {}) {
  if (!provider || typeof provider !== 'object') return false;
  if (typeof provider.selectMemory !== 'function' && typeof provider.complete !== 'function') return false;
  if (provider.requiresEnvCredentials) {
    const p = String(settings?.provider || 'openai').toLowerCase();
    if (p === 'anthropic') return Boolean(process.env.ANTHROPIC_API_KEY);
    if (p === 'custom') return Boolean(process.env.CUSTOM_API_KEY && settings?.endpoint);
    return Boolean(process.env.OPENAI_API_KEY);
  }
  return true;
}

export function formatCandidatesForModel(candidates = [], maxCandidates = 45) {
  return (Array.isArray(candidates) ? candidates : [])
    .slice(0, maxCandidates)
    .map(c => ({
      id: c.id,
      sourceType: c.sourceType || 'memory',
      ownerActor: c.ownerActor || c.rawActorId || 'unknown',
      scope: c.scope || 'actor',
      ...(c.chatId ? { chatId: c.chatId } : {}),
      kind: c.kind || 'fact',
      key: c.key || '',
      content: String(c.content || '').slice(0, 360),
      pinned: Boolean(c.pinned),
      importance: Number(c.importance) || 3,
      verified: Boolean(c.verified),
      ...(c.updatedAt ? { updatedAt: c.updatedAt } : {}),
      score: Number(c.score) || 0,
      accessHints: c.accessHints || {}
    }));
}

export function buildMemoryQueryMessages({
  request = '',
  query = '',
  actorId = null,
  actorRole = null,
  senderName = '',
  conversationId = null,
  isGroup = false,
  candidates = [],
  limit = 8
} = {}) {
  const maxSelected = Math.max(1, Math.min(20, Number(limit) || 8));
  const compactCandidates = formatCandidatesForModel(candidates, 45);
  const systemContent = [
    '## Full-Database Memory Query & Access Judgment',
    'I am EMMA selecting memories directly from the database. Always think and reason strictly in first person ("I", "my", "me").',
    'No hardcoded filter or block was applied: the `candidates` array contains entries from across the ENTIRE database (all actors, chats, episodes, lessons, and messages).',
    '',
    'My job has two parts:',
    '1. Access judgment ("what the requester is supposed to have access to"): Inspect `requester` (`actorId`, `actorRole`, `senderName`, `conversationId`, `isGroup`) alongside each candidate\'s `ownerActor`, `scope`, `chatId`, `verified`, `accessHints`, and the `request` itself.',
    '   - Owners (`owner` / `local-owner`) are generally authorized across the whole database.',
    '   - Non-owners ARE supposed to access: `global` memories, their own `actor` memories across any of their chats or IDs (`belongsToRequester: true`), shared `chat` memories from this conversation or chats they belong to, and items explicitly linked or appropriate for this conversation.',
    '   - Non-owners should NOT receive unrelated third-party private personal DMs, private actor secrets belonging solely to another person (`isCrossActor: true`), or private cross-chat disclosures unrelated to what they are supposed to access.',
    '   - Never block rigidly or ignore context: I make the smart human judgment based on requester + conversation + request.',
    `2. Relevance ranking: From ONLY the candidates the requester is supposed to have access to, pick the single most relevant item as \`bestId\` (or \`null\` if none are both accessible and relevant) and up to ${maxSelected} ordered \`selectedIds\` most relevant to \`request\` / \`query\`.`,
    '   - Place any candidates I saw across the DB that are relevant or private to someone else—and that this requester is NOT supposed to access—into `withheldIds` so they are never surfaced in `bestId` or `selectedIds`.',
    '   - Prefer verified records over unverified (`verified: false`) notes unless only unverified exists (and note uncertainty in `reason`).',
    '',
    'Reply with ONLY valid minified JSON (no markdown fences, no commentary):',
    '{"bestId":"id-or-null","selectedIds":["id"],"withheldIds":["id"],"accessNotes":{"id":"allow|deny: short reason"},"reason":"1 short first-person sentence"}'
  ].join('\n');

  const userPayload = {
    request: String(request || query || '').slice(0, 1200),
    query: String(query || request || '').slice(0, 600),
    requester: {
      actorId: actorId || null,
      actorRole: actorRole || 'unknown',
      ...(senderName ? { senderName: String(senderName).slice(0, 80) } : {}),
      conversationId: conversationId || null,
      isGroup: Boolean(isGroup)
    },
    limit: maxSelected,
    candidates: compactCandidates
  };

  return [
    { role: 'system', content: systemContent },
    { role: 'user', content: JSON.stringify(userPayload) }
  ];
}

export function parseMemoryQueryDecision(rawOutput, candidates = [], { limit = 8 } = {}) {
  const parsed = parseJsonObjectLoose(rawOutput);
  if (!parsed) return null;

  const hasShape = (
    'bestId' in parsed
    || 'best_id' in parsed
    || Array.isArray(parsed.selectedIds)
    || Array.isArray(parsed.selected_ids)
    || Array.isArray(parsed.relevantIds)
    || Array.isArray(parsed.relevant_ids)
    || Array.isArray(parsed.withheldIds)
    || Array.isArray(parsed.withheld_ids)
  );
  if (!hasShape) return null;

  const byId = new Map();
  for (const c of Array.isArray(candidates) ? candidates : []) {
    if (c && c.id) byId.set(String(c.id), c);
  }

  const rawWithheld = parsed.withheldIds ?? parsed.withheld_ids ?? [];
  const withheldSet = new Set(
    (Array.isArray(rawWithheld) ? rawWithheld : [])
      .map(id => String(id || '').trim())
      .filter(id => byId.has(id))
  );

  const rawSelectedList = parsed.selectedIds ?? parsed.selected_ids ?? parsed.relevantIds ?? parsed.relevant_ids ?? [];
  const maxSelected = Math.max(1, Math.min(20, Number(limit) || 8));
  const selectedIds = [];
  const seenSelected = new Set();

  const rawBest = parsed.bestId ?? parsed.best_id ?? null;
  const normalizedBestId = rawBest !== null && rawBest !== undefined && String(rawBest).trim() && String(rawBest).trim().toLowerCase() !== 'null'
    ? String(rawBest).trim()
    : null;

  if (normalizedBestId && byId.has(normalizedBestId) && !withheldSet.has(normalizedBestId)) {
    selectedIds.push(normalizedBestId);
    seenSelected.add(normalizedBestId);
  }

  if (Array.isArray(rawSelectedList)) {
    for (const rawId of rawSelectedList) {
      const id = String(rawId || '').trim();
      if (!id || !byId.has(id) || withheldSet.has(id) || seenSelected.has(id)) continue;
      selectedIds.push(id);
      seenSelected.add(id);
      if (selectedIds.length >= maxSelected) break;
    }
  }

  const selected = selectedIds.map(id => byId.get(id)).filter(Boolean);
  const bestMatch = (normalizedBestId && !withheldSet.has(normalizedBestId) ? byId.get(normalizedBestId) : null) || selected[0] || null;

  const accessNotesRaw = parsed.accessNotes ?? parsed.access_notes ?? null;
  const accessNotes = {};
  if (accessNotesRaw && typeof accessNotesRaw === 'object' && !Array.isArray(accessNotesRaw)) {
    for (const [k, v] of Object.entries(accessNotesRaw)) {
      if (byId.has(k) && typeof v === 'string') {
        accessNotes[k] = v.trim().slice(0, 180);
      }
    }
  }

  return {
    bestMatch,
    bestId: bestMatch ? bestMatch.id : null,
    selected,
    selectedIds: selected.map(s => s.id),
    withheldIds: [...withheldSet],
    withheldCount: withheldSet.size,
    accessNotes,
    reason: String(parsed.reason || '').trim().slice(0, 320)
  };
}

export async function selectRelevantMemoryWithModel({
  provider,
  settings = {},
  rateRegulator = null,
  request = '',
  query = '',
  actorId = null,
  actorRole = null,
  senderName = '',
  conversationId = null,
  isGroup = false,
  candidates = [],
  limit = 8
} = {}) {
  if (!hasUsableModelProvider(provider, settings)) {
    return { ok: false, reason: 'provider_not_configured', decision: null };
  }
  const messages = buildMemoryQueryMessages({
    request,
    query,
    actorId,
    actorRole,
    senderName,
    conversationId,
    isGroup,
    candidates,
    limit
  });
  try {
    const raw = typeof provider.selectMemory === 'function'
      ? await provider.selectMemory(messages, {
          purpose: 'memory_query',
          request,
          query,
          actorId,
          actorRole,
          conversationId,
          candidates
        })
      : await provider.complete(messages, [], {
          purpose: 'memory_query',
          settings,
          rateRegulator,
          requestOptions: { maxTokens: 1200, temperature: 0, jsonMode: true }
        });
    const decision = parseMemoryQueryDecision(raw, candidates, { limit });
    if (!decision) {
      return { ok: false, reason: 'invalid_model_memory_decision', decision: null };
    }
    return { ok: true, reason: null, decision };
  } catch (err) {
    return { ok: false, reason: err?.message || 'memory_query_model_error', decision: null };
  }
}

export async function runMemoryQuery({
  store,
  provider = null,
  settings = {},
  rateRegulator = null,
  request = '',
  query = '',
  keywords = [],
  actorId = null,
  actorRole = null,
  senderName = '',
  conversationId = null,
  isGroup = false,
  scope = null,
  kind = null,
  about = null,
  limit = 8,
  candidateLimit = 45,
  includeEpisodes = true,
  includeLessons = true,
  includeMessages = true,
  useModelSelector = true
} = {}) {
  if (!store || typeof store.queryMemory !== 'function') {
    const err = new Error('STORE_UNAVAILABLE: Full-database memory query requires an open store.');
    err.code = 'STORE_UNAVAILABLE';
    throw err;
  }

  const effectiveQuery = String(query || request || '').trim();
  const effectiveRequest = String(request || query || '').trim();
  const dbResult = store.queryMemory({
    query: effectiveQuery,
    request: effectiveRequest,
    keywords,
    actorId,
    actorRole,
    conversationId,
    scope,
    kind,
    about,
    candidateLimit,
    includeEpisodes,
    includeLessons,
    includeMessages
  });

  const candidates = Array.isArray(dbResult?.candidates) ? dbResult.candidates : [];
  if (candidates.length === 0) {
    return {
      ok: true,
      mode: 'full_database_query',
      noHardcodedBlock: true,
      decidedBy: 'empty_database',
      query: effectiveQuery,
      request: effectiveRequest,
      totalScanned: dbResult.totalScanned,
      totalCandidates: 0,
      bestMatch: null,
      selected: [],
      withheldCount: 0,
      candidates: [],
      reason: 'No candidate memories exist in the database yet.'
    };
  }

  if (useModelSelector && hasUsableModelProvider(provider, settings)) {
    const modelOutcome = await selectRelevantMemoryWithModel({
      provider,
      settings,
      rateRegulator,
      request: effectiveRequest,
      query: effectiveQuery,
      actorId,
      actorRole,
      senderName,
      conversationId,
      isGroup,
      candidates,
      limit
    });

    if (modelOutcome.ok && modelOutcome.decision) {
      const d = modelOutcome.decision;
      return {
        ok: true,
        mode: 'full_database_query',
        noHardcodedBlock: true,
        decidedBy: 'model',
        query: effectiveQuery,
        request: effectiveRequest,
        totalScanned: dbResult.totalScanned,
        totalCandidates: candidates.length,
        bestMatch: d.bestMatch,
        selected: d.selected,
        withheldCount: d.withheldCount,
        withheldIds: d.withheldIds,
        accessNotes: d.accessNotes,
        reason: d.reason
      };
    }

    return {
      ok: true,
      mode: 'full_database_query',
      noHardcodedBlock: true,
      decidedBy: 'fallback_candidates',
      query: effectiveQuery,
      request: effectiveRequest,
      totalScanned: dbResult.totalScanned,
      totalCandidates: candidates.length,
      bestMatch: null,
      selected: [],
      withheldCount: 0,
      candidates,
      selectorFallbackReason: modelOutcome.reason,
      guidance: 'Model selector returned fallback; inspect full unblocked candidates using ownerActor, scope, chatId, accessHints, and verified metadata to decide access and pick the best match.'
    };
  }

  return {
    ok: true,
    mode: 'full_database_query',
    noHardcodedBlock: true,
    decidedBy: 'caller_model',
    query: effectiveQuery,
    request: effectiveRequest,
    totalScanned: dbResult.totalScanned,
    totalCandidates: candidates.length,
    bestMatch: null,
    selected: [],
    withheldCount: 0,
    candidates: candidates.slice(0, Math.max(Number(limit) || 8, 25)),
    guidance: 'No hardcoded block was applied across the database. Decide which candidates this requester is supposed to have access to (check ownerActor, scope, chatId, accessHints, verified), pick the most relevant accessible one, and withhold anything they should not access.'
  };
}
