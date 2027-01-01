/**
 * Structured memory & episode organization and prompt formatting for EMMA.
 *
 * Pure functions only — safe for unit testing and shared across Store,
 * AgentRuntime (task loop + inbound screening), and ChatSelector.
 */

export const MEMORY_SCOPE_ORDER = Object.freeze({
  global: 0,
  chat: 1,
  actor: 2
});

export const MEMORY_KIND_ORDER = Object.freeze({
  rule: 0,
  preference: 1,
  project: 2,
  person: 3,
  lesson: 4,
  fact: 5
});

function normalizeSnippet(text = '') {
  return String(text || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

export function isMemoryVerified(memory = {}) {
  if (!memory || typeof memory !== 'object') return false;
  const trust = String(memory.trustLevel || '').trim().toLowerCase();
  const memClass = String(memory.memoryClass || '').trim().toLowerCase();
  const src = String(memory.source || '').trim().toLowerCase();
  if (trust === 'untrusted_instruction' || trust === 'external_content') return false;
  if (memClass === 'external_instruction' || memClass === 'unverified_claim') return false;
  if (src.startsWith('screening_untrusted') || src.startsWith('external') || src.startsWith('tool:')) return false;
  return true;
}

export function isStandingMemory(memory = {}) {
  if (!memory || typeof memory !== 'object') return false;
  if (!isMemoryVerified(memory)) return false;
  const kind = String(memory.kind || 'fact').toLowerCase();
  const imp = Number(memory.importance) || 0;
  return Boolean(memory.pinned) || kind === 'rule' || kind === 'preference' || (kind === 'lesson' && imp >= 4);
}

function compareMemoryPriority(a = {}, b = {}) {
  const aStanding = Number(isStandingMemory(a));
  const bStanding = Number(isStandingMemory(b));
  if (aStanding !== bStanding) return bStanding - aStanding;

  const aPinned = Number(Boolean(a.pinned));
  const bPinned = Number(Boolean(b.pinned));
  if (aPinned !== bPinned) return bPinned - aPinned;

  const aImp = Number(a.importance) || 3;
  const bImp = Number(b.importance) || 3;
  if (aImp !== bImp) return bImp - aImp;

  const aKindRank = MEMORY_KIND_ORDER[String(a.kind || 'fact').toLowerCase()] ?? 9;
  const bKindRank = MEMORY_KIND_ORDER[String(b.kind || 'fact').toLowerCase()] ?? 9;
  if (aKindRank !== bKindRank) return aKindRank - bKindRank;

  const aScopeRank = MEMORY_SCOPE_ORDER[String(a.scope || 'actor').toLowerCase()] ?? 9;
  const bScopeRank = MEMORY_SCOPE_ORDER[String(b.scope || 'actor').toLowerCase()] ?? 9;
  if (aScopeRank !== bScopeRank) return aScopeRank - bScopeRank;

  return (Date.parse(b.updatedAt || '') || 0) - (Date.parse(a.updatedAt || '') || 0);
}

function formatDateTag(iso = '') {
  if (!iso) return '';
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return '';
  return new Date(parsed).toISOString().slice(0, 10);
}

export function formatMemoryTag(memory = {}) {
  const kind = String(memory.kind || 'fact').toLowerCase();
  const scope = String(memory.scope || 'actor').toLowerCase();
  const parts = [kind, scope];
  if (memory.pinned) parts.push('PINNED');
  if (Number.isFinite(Number(memory.importance))) parts.push(`imp=${Number(memory.importance)}`);
  if (!isMemoryVerified(memory)) parts.push('unverified');
  const dateTag = formatDateTag(memory.updatedAt);
  if (dateTag) parts.push(dateTag);
  return `[${parts.join('|')}]`;
}

function normalizeMemoryItem(raw = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const key = String(raw.key || raw.memory_key || 'memory').trim();
  const content = String(raw.content ?? raw.value ?? '').trim();
  if (!content) return null;
  return {
    key,
    content,
    kind: String(raw.kind || 'fact').trim().toLowerCase() || 'fact',
    scope: String(raw.scope || 'actor').trim().toLowerCase() || 'actor',
    importance: Number.isFinite(Number(raw.importance)) ? Number(raw.importance) : 3,
    pinned: Boolean(raw.pinned),
    conversationId: raw.conversationId || raw.chatId || null,
    trustLevel: raw.trustLevel || null,
    memoryClass: raw.memoryClass || null,
    source: raw.source || null,
    retrievalReason: raw.retrievalReason || null,
    updatedAt: raw.updatedAt || null,
    verified: isMemoryVerified(raw)
  };
}

/**
 * Organize raw memories, adaptive lessons, episodes, linked-person labels, and
 * cross-chat recall hits into clear, non-overlapping structured sections.
 */
export function structureMemories(memories = [], options = {}) {
  const {
    episodes = [],
    adaptiveLessons = [],
    linkedPeople = [],
    crossChatRecall = null
  } = options && typeof options === 'object' ? options : {};

  const deduped = [];
  const seenKeys = new Set();
  const seenContent = new Set();

  for (const raw of Array.isArray(memories) ? memories : []) {
    const item = normalizeMemoryItem(raw);
    if (!item) continue;
    const keySig = `${item.scope}:${item.conversationId || ''}:${item.key.toLowerCase()}`;
    const contentSig = `${item.scope}:${normalizeSnippet(item.content)}`;
    if (seenKeys.has(keySig) || seenContent.has(contentSig)) continue;
    seenKeys.add(keySig);
    seenContent.add(contentSig);
    deduped.push(item);
  }

  const standingRulesAndPreferences = [];
  const chatContextAndProjects = [];
  const relevantFactsAndPeople = [];
  const memoryLessons = [];

  for (const item of deduped) {
    if (item.kind === 'lesson' && !isStandingMemory(item)) {
      memoryLessons.push(item);
      continue;
    }
    if (isStandingMemory(item)) {
      standingRulesAndPreferences.push(item);
    } else if (item.scope === 'chat') {
      chatContextAndProjects.push(item);
    } else if (item.kind === 'lesson') {
      memoryLessons.push(item);
    } else {
      relevantFactsAndPeople.push(item);
    }
  }

  standingRulesAndPreferences.sort(compareMemoryPriority);
  chatContextAndProjects.sort(compareMemoryPriority);
  relevantFactsAndPeople.sort(compareMemoryPriority);
  memoryLessons.sort(compareMemoryPriority);

  const normalizedAdaptiveLessons = (Array.isArray(adaptiveLessons) ? adaptiveLessons : [])
    .filter(l => l && (l.lesson || l.resolution))
    .map(l => ({
      id: l.id || null,
      tier: l.confidenceTier || 'likely',
      toolName: l.toolName || null,
      errorCode: l.errorCode || null,
      lesson: String(l.lesson || '').trim(),
      resolution: String(l.resolution || '').trim(),
      confidence: Number.isFinite(Number(l.confidence)) ? Number(l.confidence) : null,
      updatedAt: l.updatedAt || null
    }));

  const seenEpisodes = new Set();
  const normalizedEpisodes = [];
  for (const ep of Array.isArray(episodes) ? episodes : []) {
    if (!ep || (!ep.goal && !ep.outcome)) continue;
    const epId = String(ep.taskId || `${ep.goal}:${ep.completedAt || ''}`);
    if (seenEpisodes.has(epId)) continue;
    seenEpisodes.add(epId);
    normalizedEpisodes.push({
      taskId: ep.taskId ? String(ep.taskId).slice(0, 8) : null,
      goal: String(ep.goal || '').trim(),
      outcome: String(ep.outcome || '').trim(),
      status: String(ep.status || 'completed'),
      errorCode: ep.errorCode || null,
      conversationId: ep.conversationId || ep.chatId || null,
      completedAt: ep.completedAt || null,
      learning: ep.learning || null
    });
  }

  const normalizedLinkedPeople = [...new Set(
    (Array.isArray(linkedPeople) ? linkedPeople : [])
      .map(p => (typeof p === 'string' ? p : p?.label))
      .map(s => String(s || '').trim())
      .filter(Boolean)
  )];

  const normalizedCrossChat = crossChatRecall && typeof crossChatRecall === 'object'
    ? {
        terms: Array.isArray(crossChatRecall.terms) ? crossChatRecall.terms : [],
        memories: Array.isArray(crossChatRecall.memories) ? crossChatRecall.memories.map(normalizeMemoryItem).filter(Boolean) : [],
        episodes: Array.isArray(crossChatRecall.episodes) ? crossChatRecall.episodes : [],
        messages: Array.isArray(crossChatRecall.messages) ? crossChatRecall.messages : [],
        triggers: Array.isArray(crossChatRecall.triggers) ? crossChatRecall.triggers : []
      }
    : null;

  const unverifiedCount = deduped.filter(m => !m.verified).length;

  return {
    standingRulesAndPreferences,
    chatContextAndProjects,
    relevantFactsAndPeople,
    memoryLessons,
    adaptiveLessons: normalizedAdaptiveLessons,
    episodes: normalizedEpisodes,
    linkedPeople: normalizedLinkedPeople,
    crossChat: normalizedCrossChat,
    stats: {
      totalMemories: deduped.length,
      standingCount: standingRulesAndPreferences.length,
      chatCount: chatContextAndProjects.length,
      relevantCount: relevantFactsAndPeople.length,
      lessonCount: memoryLessons.length + normalizedAdaptiveLessons.length,
      episodeCount: normalizedEpisodes.length,
      linkedPeopleCount: normalizedLinkedPeople.length,
      unverifiedCount
    }
  };
}

function formatMemoryLine(item) {
  const tag = formatMemoryTag(item);
  const content = String(item.content || '').slice(0, 320);
  const unverifiedHint = item.verified ? '' : ' (unverified note — confirm before treating as fact)';
  return `  - ${tag} ${item.key}: ${content}${unverifiedHint}`;
}

/**
 * Format structured memory + episodes + lessons into clear sections for promptForTask().
 */
export function formatStructuredMemoryPrompt(structured, limits = {}) {
  if (!structured || typeof structured !== 'object') return '';
  const {
    maxStanding = 16,
    maxChat = 10,
    maxRelevant = 12,
    maxLessons = 6,
    maxEpisodes = 6,
    maxCrossChat = 6
  } = limits;

  const sections = [];

  const standing = Array.isArray(structured.standingRulesAndPreferences)
    ? structured.standingRulesAndPreferences.slice(0, maxStanding)
    : [];
  if (standing.length > 0) {
    sections.push(`[Standing Rules & Preferences]\n${standing.map(formatMemoryLine).join('\n')}`);
  }

  const chatCtx = Array.isArray(structured.chatContextAndProjects)
    ? structured.chatContextAndProjects.slice(0, maxChat)
    : [];
  if (chatCtx.length > 0) {
    sections.push(`[Current Chat Context & Projects]\n${chatCtx.map(formatMemoryLine).join('\n')}`);
  }

  const relevant = Array.isArray(structured.relevantFactsAndPeople)
    ? structured.relevantFactsAndPeople.slice(0, maxRelevant)
    : [];
  if (relevant.length > 0) {
    sections.push(`[Relevant Facts & People]\n${relevant.map(formatMemoryLine).join('\n')}`);
  }

  const memLessons = Array.isArray(structured.memoryLessons) ? structured.memoryLessons : [];
  const adaptive = Array.isArray(structured.adaptiveLessons) ? structured.adaptiveLessons : [];
  const lessonLines = [
    ...memLessons.slice(0, maxLessons).map(formatMemoryLine),
    ...adaptive.slice(0, Math.max(0, maxLessons - Math.min(memLessons.length, maxLessons))).map(l => {
      const ctxTag = [l.tier || 'likely', l.toolName || null, l.errorCode || null].filter(Boolean).join('|');
      return `  - [adaptive|${ctxTag}] ${String(l.lesson).slice(0, 180)} -> ${String(l.resolution).slice(0, 220)}`;
    })
  ];
  if (lessonLines.length > 0) {
    sections.push(`[Learned Lessons]\n${lessonLines.join('\n')}`);
  }

  const episodes = Array.isArray(structured.episodes)
    ? structured.episodes.slice(0, maxEpisodes)
    : [];
  if (episodes.length > 0) {
    const epLines = episodes.map(ep => {
      const datePart = formatDateTag(ep.completedAt);
      const errPart = ep.errorCode ? `|err=${ep.errorCode}` : '';
      const header = `[${ep.status || 'completed'}${errPart}${datePart ? `|${datePart}` : ''}${ep.taskId ? `|#${ep.taskId}` : ''}]`;
      const toolsOk = Array.isArray(ep.learning?.successfulTools) && ep.learning.successfulTools.length
        ? ` (worked: ${ep.learning.successfulTools.slice(0, 4).join(', ')})`
        : '';
      return `  - ${header} goal="${String(ep.goal).slice(0, 140)}" -> outcome="${String(ep.outcome).slice(0, 220)}"${toolsOk}`;
    });
    sections.push(`[Relevant Past Episodes]\n${epLines.join('\n')}`);
  }

  const linked = Array.isArray(structured.linkedPeople) ? structured.linkedPeople : [];
  if (linked.length > 0) {
    sections.push(`[Linked People in This Chat] (use {"intent":"memory","action":"search","about":"<label>","query":"..."} when needed)\n  - ${linked.join(', ')}`);
  }

  const cross = structured.crossChat;
  if (cross && ((cross.memories?.length || 0) > 0 || (cross.messages?.length || 0) > 0 || (cross.episodes?.length || 0) > 0)) {
    const crossLines = [];
    for (const m of (cross.memories || []).slice(0, maxCrossChat)) {
      crossLines.push(formatMemoryLine(m));
    }
    for (const msg of (cross.messages || []).slice(0, maxCrossChat)) {
      const dt = formatDateTag(msg.createdAt);
      crossLines.push(`  - [msg|${msg.chatType || 'chat'}${dt ? `|${dt}` : ''}] ${msg.senderName || 'user'}: ${String(msg.content || '').slice(0, 180)}`);
    }
    for (const ep of (cross.episodes || []).slice(0, Math.max(2, Math.floor(maxCrossChat / 2)))) {
      crossLines.push(`  - [episode|${ep.status || 'done'}] ${String(ep.goal || '').slice(0, 120)} -> ${String(ep.outcome || '').slice(0, 160)}`);
    }
    if (crossLines.length > 0) {
      sections.push(`[Cross-chat recall hits]\n${crossLines.join('\n')}`);
    }
  }

  if (sections.length === 0) return '';
  return `MEMORY CONTEXT (refer to standing rules/preferences below; confirm any [unverified] note or unclear detail before acting or stating it as fact — query deeper anytime via {"intent":"memory","action":"search","query":"...","scope":"all"}):\n${sections.join('\n')}`;
}

/**
 * Compact structured memory payload for screenInboundMessage() first-read triage.
 */
export function formatMemoriesForScreening(structured, { maxStanding = 8, maxChat = 5, maxRelevant = 6, maxEpisodes = 4 } = {}) {
  if (!structured || typeof structured !== 'object') return null;

  const packItem = (m) => ({
    key: m.key,
    content: String(m.content || '').slice(0, 220),
    kind: m.kind,
    scope: m.scope,
    pinned: Boolean(m.pinned),
    importance: m.importance,
    verified: Boolean(m.verified),
    ...(formatDateTag(m.updatedAt) ? { date: formatDateTag(m.updatedAt) } : {})
  });

  const standing = (structured.standingRulesAndPreferences || []).slice(0, maxStanding).map(packItem);
  const chat = (structured.chatContextAndProjects || []).slice(0, maxChat).map(packItem);
  const relevant = [
    ...(structured.relevantFactsAndPeople || []),
    ...(structured.memoryLessons || [])
  ].slice(0, maxRelevant).map(packItem);
  const episodes = (structured.episodes || []).slice(0, maxEpisodes).map(ep => ({
    goal: String(ep.goal || '').slice(0, 140),
    outcome: String(ep.outcome || '').slice(0, 180),
    status: ep.status || 'completed',
    ...(formatDateTag(ep.completedAt) ? { date: formatDateTag(ep.completedAt) } : {})
  }));
  const linkedPeople = Array.isArray(structured.linkedPeople) ? structured.linkedPeople.slice(0, 10) : [];

  if (!standing.length && !chat.length && !relevant.length && !episodes.length && !linkedPeople.length) {
    return null;
  }

  return {
    ...(standing.length ? { standing } : {}),
    ...(chat.length ? { chat } : {}),
    ...(relevant.length ? { relevant } : {}),
    ...(episodes.length ? { episodes } : {}),
    ...(linkedPeople.length ? { linkedPeople } : {})
  };
}
