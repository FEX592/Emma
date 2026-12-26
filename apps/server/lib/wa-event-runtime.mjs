import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, rm, readdir, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { resolve, join, sep, dirname, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { getDefaultHardwareCoordinator } from './hardware-parallel.mjs';
import { formatCleanWhatsAppText, guardOutboundText, isPairingConnectionSocketMethodBlocked } from '../../agent/outbound-guard.mjs';
import { checkStandaloneDestinationPolicy, evaluateStandaloneInboundPolicy } from './standalone-tools.mjs';
import { DEFAULT_CHAT_ACCESS, validateChatAccess } from './settings.mjs';
import { formatModuleOutput, ensureModuleOutput, isFormattedModuleOutput, success as fmtSuccess, error as fmtError, warning as fmtWarning, info as fmtInfo } from '../../agent/module-output.mjs';
import { checkOutboundDisclosure, deriveChildTaskAuthority } from '../../agent/security/execution-guard.mjs';
import { INPUT_CHANNELS } from '../../agent/security/trust-boundary.mjs';

export const MAX_EVENT_DEPTH = 8;
const DEFAULT_MODULE_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_CONSECUTIVE_ERRORS = 10;
const MAX_LOGS_PER_MODULE = 120;
const DEDUPE_TTL_MS = 30_000;
const DEDUPE_MAX_ENTRIES = 2_000;

const MODULE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

export function normalizeModuleId(raw) {
  const cleaned = String(raw || '')
    .trim()
    .replace(/\.(?:mjs|js)$/i, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  if (!cleaned || !MODULE_ID_RE.test(cleaned)) {
    throw Object.assign(
      new Error('Module id/name must be 1-64 alphanumeric characters (dots, hyphens, underscores allowed).'),
      { code: 'MODULE_ID_INVALID' }
    );
  }
  return cleaned;
}

function resolveSafeInside(rootDir, relPath) {
  const cleanRel = String(relPath || '').trim().replace(/^\/+/, '');
  if (!cleanRel || cleanRel.includes('\0') || cleanRel.includes('..')) {
    throw Object.assign(new Error(`Invalid relative module path "${relPath}".`), { code: 'MODULE_PATH_INVALID' });
  }
  const base = resolve(rootDir);
  const full = resolve(base, cleanRel);
  if (full !== base && !full.startsWith(base + sep)) {
    throw Object.assign(new Error(`Path "${relPath}" escapes the WhatsApp modules directory.`), { code: 'MODULE_PATH_INVALID' });
  }
  return full;
}

function patternMatchesEvent(pattern, eventName) {
  const p = String(pattern || '*').trim().toLowerCase();
  const e = String(eventName || '').trim().toLowerCase();
  if (p === '*' || p === 'all') return true;
  if (!e) return false;
  if (p.endsWith('*')) {
    return e.startsWith(p.slice(0, -1));
  }
  return e === p;
}

function buildMockTestSocket() {
  const calls = [];
  const sock = new Proxy({}, {
    get(_target, prop) {
      if (typeof prop === 'symbol') return undefined;
      const name = String(prop);
      if (name === 'then' || name === 'toJSON') return undefined;
      if (isPairingConnectionSocketMethodBlocked(name)) {
        throw Object.assign(
          new Error(`Socket property/method "${name}" is blocked for pairing, auth, and connection lifecycle safety.`),
          { code: 'PAIRING_LIFECYCLE_BLOCKED' }
        );
      }
      if (name === 'user') return { id: '15550000000@s.whatsapp.net', name: 'EMMA (Test)' };
      return async (...args) => {
        calls.push({ method: name, args, timestamp: new Date().toISOString() });
        if (name === 'sendMessage' || name === 'relayMessage') {
          return { key: { id: `TEST-${calls.length}`, remoteJid: args[0] || null, fromMe: true } };
        }
        return { ok: true, mocked: true, method: name };
      };
    }
  });
  return { sock, calls };
}

function createGuardedRuntimeError(code, message, details = {}) {
  return Object.assign(new Error(message), { code, ...details });
}

const NON_TEXT_SEND_KEYS = new Set([
  'image', 'video', 'audio', 'sticker', 'document', 'delete', 'react',
  'forward', 'poll', 'location', 'contacts', 'edit', 'pin', 'product',
  'listMessage', 'buttonsMessage', 'templateMessage', 'interactiveMessage',
  'groupInviteMessage', 'viewOnceMessage', 'viewOnceMessageV2', 'ptv', 'event'
]);

const MODULE_FORMAT_OPT_KEYS = ['rawText', 'status', 'level', 'maxWidth', 'footer', 'title'];

function isPlainTextSendPayload(content) {
  if (!content || typeof content !== 'object' || Array.isArray(content)) return false;
  if (typeof content.text !== 'string') return false;
  for (const key of Object.keys(content)) {
    if (NON_TEXT_SEND_KEYS.has(key) && content[key] !== undefined && content[key] !== null) {
      return false;
    }
  }
  return true;
}

function stripFormatterOptions(opts) {
  if (!opts || typeof opts !== 'object' || Array.isArray(opts)) return opts;
  let copied = null;
  for (const key of MODULE_FORMAT_OPT_KEYS) {
    if (key in opts) {
      if (!copied) copied = { ...opts };
      delete copied[key];
    }
  }
  return copied || opts;
}

function formatAndGuardModuleText(moduleLabel, rawText, opts = {}) {
  const guarded = guardOutboundText(String(rawText ?? ''), { preserveParagraphs: true });
  if (!guarded.ok) {
    throw createGuardedRuntimeError('OUTBOUND_LEAK_BLOCKED', `Blocked unsafe outbound text (${guarded.reason}).`);
  }
  const disclosure = checkOutboundDisclosure(guarded.text);
  if (!disclosure.ok) {
    throw createGuardedRuntimeError('OUTBOUND_LEAK_BLOCKED', `Blocked sensitive disclosure (${disclosure.reason}).`);
  }
  if (!String(guarded.text || '').trim()) {
    throw createGuardedRuntimeError('OUTBOUND_EMPTY', 'Cannot send empty text.');
  }
  if (opts?.rawText === true) {
    const rawClean = formatCleanWhatsAppText(guarded.text);
    if (!rawClean) throw createGuardedRuntimeError('OUTBOUND_EMPTY', 'Cannot send empty text.');
    return rawClean;
  }
  if (isFormattedModuleOutput(guarded.text)) {
    return guarded.text.trim();
  }
  const clean = formatCleanWhatsAppText(guarded.text);
  if (!clean) throw createGuardedRuntimeError('OUTBOUND_EMPTY', 'Cannot send empty text.');
  return ensureModuleOutput(moduleLabel, clean, {
    level: opts?.status || opts?.level,
    maxWidth: opts?.maxWidth,
    footer: opts?.footer,
    title: opts?.title
  });
}

function wrapModuleSocketForStyleBox(rawSock, moduleLabel) {
  if (!rawSock) return null;
  return new Proxy(rawSock, {
    get(target, prop) {
      if (prop === 'sendMessage') {
        const origSend = Reflect.get(target, prop);
        if (typeof origSend !== 'function') return origSend;
        return async (jid, content, opts) => {
          if (isPlainTextSendPayload(content)) {
            const formatted = formatAndGuardModuleText(moduleLabel, content.text, opts || {});
            const nextContent = { ...content, text: formatted };
            const cleanOpts = stripFormatterOptions(opts);
            return opts !== undefined
              ? origSend.call(target, jid, nextContent, cleanOpts)
              : origSend.call(target, jid, nextContent);
          }
          return opts !== undefined
            ? origSend.call(target, jid, content, opts)
            : origSend.call(target, jid, content);
        };
      }
      return Reflect.get(target, prop);
    },
    set(target, prop, value) {
      return Reflect.set(target, prop, value);
    }
  });
}

function normalizeIncomingEnvelope(input = {}) {
  if (input && typeof input === 'object' && input.raw === true && input.eventName) {
    const payload = input.payload;
    const chatId = input.chatId
      || payload?.chatId
      || payload?.id
      || payload?.key?.remoteJid
      || (Array.isArray(payload?.messages) ? payload.messages[0]?.key?.remoteJid : null)
      || (Array.isArray(payload) ? (payload[0]?.key?.remoteJid || payload[0]?.id || payload[0]?.chatId) : null)
      || null;
    const fromSelf = Boolean(
      input.fromSelf
      || payload?.fromMe
      || payload?.key?.fromMe
      || (Array.isArray(payload?.messages) && payload.messages.length > 0 && payload.messages.every(m => m?.key?.fromMe))
    );
    const id = input.eventId
      || input.id
      || payload?.key?.id
      || payload?.id
      || (Array.isArray(payload?.messages) ? payload.messages[0]?.key?.id : null)
      || null;
    return {
      id: id ? String(id) : null,
      eventName: String(input.eventName),
      socketEvent: String(input.socketEvent || input.eventName),
      raw: true,
      payload,
      ...(Array.isArray(input.extraArgs) && input.extraArgs.length ? { extraArgs: input.extraArgs } : {}),
      chatId: chatId ? String(chatId) : null,
      isGroup: Boolean(chatId && String(chatId).endsWith('@g.us')),
      isDm: Boolean(chatId && !String(chatId).endsWith('@g.us') && chatId !== 'status@broadcast' && !String(chatId).endsWith('@newsletter')),
      actorJid: input.actorJid || payload?.key?.participant || payload?.participant || payload?.senderJid || null,
      actorNumber: input.actorNumber || null,
      text: typeof input.text === 'string' ? input.text : '',
      fromSelf,
      message: input.message || null,
      event: input.event || null,
      timestamp: input.timestamp || new Date().toISOString(),
      __emmaDepth: Number(input.__emmaDepth || 0),
      __emmaOriginModule: input.__emmaOriginModule || null
    };
  }

  const message = input.message || null;
  const event = input.event || null;
  const eventName = String(
    input.eventName
    || event?.socketEvent
    || event?.event
    || message?.meta?.socketEvent
    || (message ? 'messages.upsert' : 'unknown')
  );
  const chatId = message?.chatId || event?.chatId || input.chatId || null;
  const actorJid = message?.senderJid || event?.actorJid || input.actorJid || null;
  const actorNumber = event?.actorNumber
    || (typeof actorJid === 'string' ? actorJid.split('@')[0].split(':')[0].replace(/^\+/, '') : null);
  const text = String(message?.text ?? event?.summary ?? event?.data?.text ?? input.text ?? '');
  const id = message?.messageId || event?.eventId || event?.id || input.id || null;
  const fromSelf = Boolean(
    input.fromSelf
    || message?.fromMe
    || message?.key?.fromMe
    || message?.meta?.fromSelf
    || event?.fromSelf
  );
  return {
    id: id ? String(id) : null,
    eventName,
    socketEvent: String(event?.socketEvent || message?.meta?.socketEvent || eventName),
    protocolType: String(event?.protocolType || message?.meta?.protocolType || message?.rawType || ''),
    raw: Boolean(input.raw),
    payload: input.payload !== undefined ? input.payload : (message || event || input),
    chatId: chatId ? String(chatId) : null,
    chatType: event?.chatType || (
      chatId && String(chatId).endsWith('@g.us') ? 'group'
        : (chatId === 'status@broadcast' ? 'broadcast'
          : (chatId && String(chatId).endsWith('@newsletter') ? 'newsletter' : (chatId ? 'dm' : 'system')))
    ),
    isGroup: Boolean(chatId && String(chatId).endsWith('@g.us')),
    isDm: Boolean(chatId && !String(chatId).endsWith('@g.us') && chatId !== 'status@broadcast' && !String(chatId).endsWith('@newsletter')),
    actorJid: actorJid ? String(actorJid) : null,
    actorNumber: actorNumber ? String(actorNumber) : null,
    actorName: String(message?.meta?.pushName || event?.actorName || input.actorName || ''),
    text,
    mediaKind: message?.meta?.mediaKind || event?.data?.mediaKind || (message?.meta?.isMediaOnly ? 'other' : (text ? 'text' : '')),
    fromSelf,
    message,
    event,
    timestamp: event?.createdAt || input.timestamp || new Date().toISOString(),
    __emmaDepth: Number(input.__emmaDepth || 0),
    __emmaOriginModule: input.__emmaOriginModule || null
  };
}

async function runWithTimeout(fn, timeoutMs, moduleId, eventName) {
  let timer = null;
  try {
    return await Promise.race([
      Promise.resolve().then(fn),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(createGuardedRuntimeError(
            'MODULE_TIMEOUT',
            `Module "${moduleId}" timed out after ${timeoutMs}ms handling "${eventName}".`
          ));
        }, Math.max(100, timeoutMs));
        timer.unref?.();
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function createWhatsAppEventRuntime({
  store = null,
  modulesDir = null,
  home = null,
  gateway = null,
  getGateway = null,
  settings = null,
  getSettings = null,
  hardware = null,
  logger = null,
  getAgentRuntime = null
} = {}) {
  const hw = hardware || getDefaultHardwareCoordinator();
  const rootDir = resolve(modulesDir || join(home || process.cwd(), 'whatsapp-modules'));
  const stateFilePath = join(rootDir, '.registry.json');
  const activeModules = new Map(); // id -> { meta, listeners, exports, timers, abortController, rev, cleanupFns, moduleObj }
  const memLogs = new Map(); // id -> array
  const globalLogs = [];
  const dedupeMap = new Map(); // key -> expiresAtMs
  const inFlight = new Set();
  const rawObservedEvents = new Set();
  let unsubscribeRawGateway = null;
  let attachedGateway = null;
  let initialized = false;
  let closed = false;

  const resolveGateway = () => (typeof getGateway === 'function' ? getGateway() : gateway);
  const resolveSettings = () => (typeof getSettings === 'function' ? getSettings() : settings);
  const resolveAgentRuntime = () => (typeof getAgentRuntime === 'function' ? getAgentRuntime() : null);

  const ensureRootDir = async () => {
    await mkdir(rootDir, { recursive: true });
  };

  const attachRawIngress = () => {
    const gw = resolveGateway();
    if (gw === attachedGateway) return;
    if (typeof unsubscribeRawGateway === 'function') {
      try { unsubscribeRawGateway(); } catch {}
      unsubscribeRawGateway = null;
    }
    attachedGateway = gw || null;
    if (gw && typeof gw.addRawEventListener === 'function') {
      unsubscribeRawGateway = gw.addRawEventListener(envelope => {
        if (closed) return;
        rawObservedEvents.add(envelope.eventName);
        dispatchRaw(envelope).catch(() => {});
      });
    }
  };

  const pushLog = (moduleId, level, message, { eventName = null, data = null } = {}) => {
    const entry = {
      id: randomUUID(),
      moduleId,
      level: String(level || 'info'),
      eventName: eventName ? String(eventName) : null,
      message: String(message || '').slice(0, 1000),
      data: data ?? null,
      createdAt: new Date().toISOString()
    };
    let bucket = memLogs.get(moduleId);
    if (!bucket) {
      bucket = [];
      memLogs.set(moduleId, bucket);
    }
    bucket.push(entry);
    if (bucket.length > MAX_LOGS_PER_MODULE) bucket.splice(0, bucket.length - MAX_LOGS_PER_MODULE);
    globalLogs.push(entry);
    if (globalLogs.length > MAX_LOGS_PER_MODULE * 5) globalLogs.splice(0, globalLogs.length - MAX_LOGS_PER_MODULE * 5);
    try { store?.recordWaModuleLog?.(entry); } catch {}
    if (level === 'error') {
      logger?.warn?.('WA_MOD', `[${moduleId}] ${entry.message}`, { eventName });
    }
    return entry;
  };

  const rememberDedupe = (key, ttlMs = DEDUPE_TTL_MS) => {
    if (!key) return true;
    const now = Date.now();
    if (dedupeMap.size > DEDUPE_MAX_ENTRIES) {
      for (const [k, exp] of dedupeMap.entries()) {
        if (exp <= now) dedupeMap.delete(k);
      }
    }
    const exp = dedupeMap.get(key);
    if (exp && exp > now) return false;
    dedupeMap.set(key, now + ttlMs);
    while (dedupeMap.size > DEDUPE_MAX_ENTRIES) {
      const oldest = dedupeMap.keys().next().value;
      if (oldest === undefined) break;
      dedupeMap.delete(oldest);
    }
    return true;
  };

  const readRegistryFallback = async () => {
    if (!existsSync(stateFilePath)) return [];
    try {
      const raw = await readFile(stateFilePath, 'utf8');
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  };

  const writeRegistryFallback = async () => {
    try {
      await ensureRootDir();
      const items = listMetaFromStoreOrMem();
      await writeFile(stateFilePath, JSON.stringify(items, null, 2), 'utf8');
    } catch {}
  };

  const fallbackMeta = new Map();
  const listMetaFromStoreOrMem = () => {
    if (store?.listWaModules) return store.listWaModules();
    return [...fallbackMeta.values()];
  };
  const getMeta = id => {
    if (store?.getWaModule) return store.getWaModule(id);
    return fallbackMeta.get(id) || null;
  };
  const saveMeta = record => {
    if (store?.upsertWaModule) {
      const saved = store.upsertWaModule(record);
      writeRegistryFallback().catch(() => {});
      return saved;
    }
    const now = new Date().toISOString();
    const existing = fallbackMeta.get(record.id);
    const next = {
      id: record.id,
      name: record.name || existing?.name || record.id,
      entry: record.entry || existing?.entry || `${record.id}.mjs`,
      dir: record.dir || existing?.dir || '.',
      description: record.description ?? existing?.description ?? '',
      enabled: record.enabled !== undefined ? Boolean(record.enabled) : (existing ? existing.enabled : true),
      bypassReadMode: record.bypassReadMode !== undefined ? Boolean(record.bypassReadMode) : (existing?.bypassReadMode ?? false),
      timeoutMs: Number(record.timeoutMs ?? existing?.timeoutMs ?? DEFAULT_MODULE_TIMEOUT_MS),
      maxConsecutiveErrors: Number(record.maxConsecutiveErrors ?? existing?.maxConsecutiveErrors ?? DEFAULT_MAX_CONSECUTIVE_ERRORS),
      version: Number(record.version ?? existing?.version ?? 1),
      ownerActorId: record.ownerActorId || existing?.ownerActorId || 'local-owner',
      lastError: record.lastError !== undefined ? record.lastError : (existing?.lastError ?? null),
      lastErrorAt: record.lastErrorAt !== undefined ? record.lastErrorAt : (existing?.lastErrorAt ?? null),
      consecutiveErrors: Number(record.consecutiveErrors ?? existing?.consecutiveErrors ?? 0),
      invocations: Number(record.invocations ?? existing?.invocations ?? 0),
      failures: Number(record.failures ?? existing?.failures ?? 0),
      lastEventAt: record.lastEventAt !== undefined ? record.lastEventAt : (existing?.lastEventAt ?? null),
      createdAt: existing?.createdAt || record.createdAt || now,
      updatedAt: now
    };
    fallbackMeta.set(next.id, next);
    writeRegistryFallback().catch(() => {});
    return next;
  };
  const removeMeta = id => {
    if (store?.deleteWaModule) store.deleteWaModule(id);
    fallbackMeta.delete(id);
    writeRegistryFallback().catch(() => {});
  };

  const makeKvFor = moduleId => {
    const memKv = new Map();
    return {
      get: key => {
        if (store?.getWaModuleState) return store.getWaModuleState(moduleId, String(key));
        return memKv.get(String(key));
      },
      set: (key, value) => {
        if (store?.setWaModuleState) return store.setWaModuleState(moduleId, String(key), value);
        memKv.set(String(key), value);
        return value;
      },
      delete: key => {
        if (store?.deleteWaModuleState) return store.deleteWaModuleState(moduleId, String(key));
        return memKv.delete(String(key));
      },
      list: () => {
        if (store?.listWaModuleState) return store.listWaModuleState(moduleId);
        return Object.fromEntries(memKv.entries());
      }
    };
  };

  const buildPolicyHandle = () => ({
    getOwnerNumbers: () => [...(store?.getSetting?.('whatsapp.allowedNumbers') || [])],
    getChatAccess: () => validateChatAccess(store?.getSetting?.('whatsapp.chatAccess') || DEFAULT_CHAT_ACCESS),
    isOwner: jidOrNumber => {
      if (!jidOrNumber) return false;
      const digits = String(jidOrNumber).split('@')[0].split(':')[0].replace(/\D/g, '');
      if (!digits) return false;
      const owners = (store?.getSetting?.('whatsapp.allowedNumbers') || []).map(n => String(n).replace(/\D/g, ''));
      return owners.includes(digits);
    },
    evaluateInbound: event => {
      if (!store) return { allowed: true, filtered: false };
      return evaluateStandaloneInboundPolicy({
        store,
        message: event?.message || null,
        event: event?.event || null,
        text: event?.text || '',
        senderNumber: event?.actorNumber || null,
        chatId: event?.chatId || null,
        actorId: event?.actorJid || null
      });
    },
    checkDestination: (targetJid, sourceChatId = null, actorId = 'local-owner') => {
      if (!store) return { allowed: true };
      return checkStandaloneDestinationPolicy({
        store,
        targetJid,
        sourceChatId: sourceChatId || targetJid,
        actorId,
        actorRole: 'owner',
        gateway: resolveGateway()
      });
    }
  });

  const getRuntimeHandleForModule = ({ testMode = false, testSocket = null } = {}) => {
    if (testMode && testSocket) {
      return {
        sock: testSocket,
        isConnected: () => true,
        state: () => ({ state: 'paired', mocked: true }),
        getOwnJid: () => '15550000000@s.whatsapp.net',
        getOwnNumber: () => '15550000000',
        normalizeJid: (jid, fb = null) => jid || fb || null,
        getCachedGroupMetadata: () => null,
        getStoredMessageContent: () => null,
        executeOperation: async args => testSocket.__mockExecuteOperation?.(args) || { ok: true, mocked: true, args },
        discover: () => ({ connected: true, mocked: true }),
        socketInfo: () => ({ connected: true, mocked: true }),
        availableEvents: () => [...rawObservedEvents]
      };
    }
    const gw = resolveGateway();
    if (gw && typeof gw.getRuntimeHandle === 'function') {
      return gw.getRuntimeHandle();
    }
    return {
      sock: null,
      isConnected: () => false,
      state: () => ({ state: 'unavailable' }),
      getOwnJid: () => null,
      getOwnNumber: () => null,
      normalizeJid: (jid, fb = null) => jid || fb || null,
      getCachedGroupMetadata: () => null,
      getStoredMessageContent: () => null,
      executeOperation: async () => { throw createGuardedRuntimeError('GATEWAY_UNAVAILABLE', 'WhatsApp gateway is not available.'); },
      discover: () => ({ connected: false }),
      socketInfo: () => ({ connected: false }),
      availableEvents: () => [...rawObservedEvents]
    };
  };

  const buildModuleContext = (instance, { testMode = false, testSocket = null, testLogs = null } = {}) => {
    const rt = getRuntimeHandleForModule({ testMode, testSocket });
    const moduleId = instance.meta.id;
    const moduleLabel = instance.meta.name || moduleId;
    const styledSock = wrapModuleSocketForStyleBox(rt.sock, moduleLabel);
    const styledBaileys = {
      ...rt,
      sock: styledSock,
      executeOperation: async (...args) => {
        if (args.length === 1 && args[0] && typeof args[0] === 'object') {
          const opObj = args[0];
          const op = String(opObj.operation || opObj.op || '').toLowerCase();
          if ((op === 'send_text' || op === 'reply') && typeof opObj.text === 'string') {
            const formatted = formatAndGuardModuleText(moduleLabel, opObj.text, opObj);
            return rt.executeOperation(stripFormatterOptions({ ...opObj, text: formatted }));
          }
        }
        return rt.executeOperation(...args);
      }
    };
    const modDirAbs = resolveSafeInside(rootDir, instance.meta.dir || '.');

    const logFn = level => (msg, data = null) => {
      if (Array.isArray(testLogs)) {
        testLogs.push({ level, message: String(msg), data, timestamp: new Date().toISOString() });
      }
      if (!testMode) pushLog(moduleId, level, msg, { data });
    };

    const addListener = (pattern, handler, opts = {}, once = false) => {
      if (typeof handler !== 'function') {
        throw createGuardedRuntimeError('MODULE_LISTENER_INVALID', `ctx.${once ? 'once' : 'on'} requires a function handler.`);
      }
      const entry = {
        id: randomUUID(),
        pattern: String(pattern || '*'),
        handler,
        once: Boolean(once),
        raw: opts?.raw === true,
        includeSelf: Boolean(opts?.includeSelf),
        bypassReadMode: opts?.bypassReadMode !== undefined ? Boolean(opts.bypassReadMode) : Boolean(instance.meta.bypassReadMode),
        dedupe: Boolean(opts?.dedupe),
        dedupeKey: typeof opts?.dedupeKey === 'function' ? opts.dedupeKey : null,
        priority: Number(opts?.priority || 0)
      };
      instance.listeners.push(entry);
      instance.listeners.sort((a, b) => b.priority - a.priority);
      return () => {
        const idx = instance.listeners.indexOf(entry);
        if (idx >= 0) instance.listeners.splice(idx, 1);
      };
    };

    const sendText = async (jid, text, opts = {}) => {
      const formatted = formatAndGuardModuleText(moduleLabel, text, opts);
      const cleanOpts = stripFormatterOptions(opts);
      if (testMode && testSocket) {
        return testSocket.sendMessage(jid, { text: formatted }, cleanOpts);
      }
      const gw = resolveGateway();
      if (gw && typeof gw.sendText === 'function') {
        return gw.sendText(jid, formatted, cleanOpts);
      }
      if (styledSock && typeof styledSock.sendMessage === 'function') {
        return styledSock.sendMessage(jid, { text: formatted }, cleanOpts);
      }
      throw createGuardedRuntimeError('GATEWAY_UNAVAILABLE', 'WhatsApp socket is not connected.');
    };

    const reply = async (event, text, opts = {}) => {
      const targetJid = event?.chatId || event?.payload?.key?.remoteJid;
      if (!targetJid) throw createGuardedRuntimeError('WHATSAPP_JID_INVALID', 'Event has no chatId to reply to.');
      const quoted = opts.quoted || (event?.message?.raw || (event?.payload?.key ? event.payload : undefined));
      const quotedMessageId = opts.quotedMessageId || event?.id || undefined;
      return sendText(targetJid, text, { ...opts, ...(quotedMessageId ? { quotedMessageId } : {}), ...(quoted ? { quoted } : {}) });
    };

    // Deliberate, opt-in-only bridge from a module into the agent's reasoning
    // loop. Never called by the runtime itself — modules run independently of
    // the agent loop by default; this exists only for a module to reach for
    // when IT decides agentic reasoning is worth the cost for one event.
    const askEmma = async (goal, opts = {}) => {
      const rt2 = resolveAgentRuntime();
      if (!rt2 || typeof rt2.createTask !== 'function') {
        throw createGuardedRuntimeError('AGENT_UNAVAILABLE', 'Agent runtime is not available to this module.');
      }
      if (typeof goal !== 'string' || !goal.trim()) {
        throw createGuardedRuntimeError('MODULE_ASK_EMMA_INVALID', 'ctx.askEmma(goal, opts) requires a non-empty goal string.');
      }
      // Never blindly grant owner privileges to module-spawned agent tasks.
      // Only allow owner role when backed by an explicitly verified owner event.
      const sourceEvent = opts.event || null;
      const verifiedOwnerEvent = Boolean(
        opts.verifiedOwner === true
        || (sourceEvent && (sourceEvent.isOwner === true || sourceEvent.fromSelf === true))
      );
      const requestedRole = verifiedOwnerEvent ? (opts.actorRole || 'owner') : 'external';
      const actorId = String(opts.actorId || sourceEvent?.actorJid || `module:${moduleId}`).slice(0, 160);
      const childAuth = deriveChildTaskAuthority({
        parentActorRole: verifiedOwnerEvent ? 'owner' : 'external',
        parentActorId: actorId,
        requestedRole,
        requestedGoal: goal.trim().slice(0, 4000),
        originChannel: INPUT_CHANNELS.AGENT_MESSAGE
      });
      return rt2.createTask({
        goal: goal.trim().slice(0, 4000),
        title: opts.title || `Module: ${moduleId}`,
        priority: opts.priority || 'normal',
        conversationId: opts.conversationId || sourceEvent?.chatId || instance.meta.id,
        actorId,
        actorRole: childAuth.actorRole,
        checkpoint: { securityProvenance: childAuth.provenance, originModule: moduleId },
        attachments: Array.isArray(opts.attachments) ? opts.attachments : [],
        triggerMessageId: opts.triggerMessageId || sourceEvent?.id || null,
        quotedMessageId: opts.quotedMessageId || null
      });
    };

    const ctx = {
      meta: {
        id: moduleId,
        name: instance.meta.name,
        entry: instance.meta.entry,
        dir: modDirAbs,
        modulesRoot: rootDir,
        rev: instance.rev,
        description: instance.meta.description,
        bypassReadMode: Boolean(instance.meta.bypassReadMode)
      },
      sock: styledSock,
      baileys: styledBaileys,
      askEmma,
      // Shared enforced formatter so every module renders success/error/warning/info
      // inside the same mobile-safe WhatsApp-native style box (see
      // apps/agent/module-output.mjs). Plain text sent via ctx.sendText, ctx.reply,
      // or text-only ctx.sock.sendMessage is auto-boxed idempotently.
      format: {
        success: (message, extra, options) => fmtSuccess(moduleLabel, message, extra, options),
        error: (message, extra, options) => fmtError(moduleLabel, message, extra, options),
        warning: (message, extra, options) => fmtWarning(moduleLabel, message, extra, options),
        info: (message, extra, options) => fmtInfo(moduleLabel, message, extra, options),
        box: (level, message, extra, options) => formatModuleOutput(moduleLabel, level, message, extra, options),
        ensure: (text, options) => ensureModuleOutput(moduleLabel, text, options),
        isFormatted: text => isFormattedModuleOutput(text)
      },
      on: (pattern, handler, opts) => addListener(pattern, handler, opts, false),
      once: (pattern, handler, opts) => addListener(pattern, handler, opts, true),
      off: (pattern, handler) => {
        for (let i = instance.listeners.length - 1; i >= 0; i -= 1) {
          const item = instance.listeners[i];
          if (item.pattern === String(pattern) && (!handler || item.handler === handler)) {
            instance.listeners.splice(i, 1);
          }
        }
      },
      emit: async (customEventName, payload = {}) => {
        const nextDepth = Number(payload?.__emmaDepth || 0) + 1;
        if (nextDepth > MAX_EVENT_DEPTH) {
          pushLog(moduleId, 'warn', `Blocked recursive custom event "${customEventName}" at depth ${nextDepth}`, { eventName: customEventName });
          return { blocked: true, reason: 'max_event_depth' };
        }
        return dispatchNormalized(normalizeIncomingEnvelope({
          id: `mod:${moduleId}:${randomUUID().slice(0, 8)}`,
          eventName: String(customEventName),
          socketEvent: 'module.event',
          payload,
          chatId: payload?.chatId || null,
          fromSelf: false,
          __emmaDepth: nextDepth,
          __emmaOriginModule: moduleId
        }));
      },
      sendText,
      reply,
      kv: makeKvFor(moduleId),
      policy: buildPolicyHandle(),
      modules: {
        list: () => list(),
        get: id => get(id),
        call: async (targetId, fnName, ...args) => {
          const target = activeModules.get(String(targetId));
          if (!target) throw createGuardedRuntimeError('MODULE_NOT_FOUND', `Module "${targetId}" is not running.`);
          const fn = target.exports?.[fnName] ?? target.moduleObj?.[fnName] ?? target.moduleObj?.default?.[fnName];
          if (typeof fn !== 'function') {
            throw createGuardedRuntimeError('MODULE_EXPORT_NOT_FOUND', `Module "${targetId}" does not export function "${fnName}".`);
          }
          return runWithTimeout(() => fn(...args), target.meta.timeoutMs || DEFAULT_MODULE_TIMEOUT_MS, target.meta.id, `call:${fnName}`);
        },
        emit: (customEventName, payload) => ctx.emit(customEventName, payload)
      },
      export: (name, value) => {
        instance.exports[String(name)] = value;
      },
      log: {
        debug: logFn('debug'),
        info: logFn('info'),
        warn: logFn('warn'),
        error: logFn('error')
      },
      signal: instance.abortController.signal,
      setTimeout: (fn, ms) => {
        const t = setTimeout(() => {
          instance.timers.delete(t);
          if (!instance.abortController.signal.aborted) {
            Promise.resolve().then(fn).catch(err => pushLog(moduleId, 'error', `Timer failed: ${err?.message}`));
          }
        }, ms);
        t.unref?.();
        instance.timers.add(t);
        return t;
      },
      setInterval: (fn, ms) => {
        const t = setInterval(() => {
          if (instance.abortController.signal.aborted) {
            clearInterval(t);
            instance.timers.delete(t);
            return;
          }
          Promise.resolve().then(fn).catch(err => pushLog(moduleId, 'error', `Interval failed: ${err?.message}`));
        }, ms);
        t.unref?.();
        instance.timers.add(t);
        return t;
      },
      clearTimer: t => {
        clearTimeout(t);
        clearInterval(t);
        instance.timers.delete(t);
      },
      settings: () => resolveSettings()
    };

    return ctx;
  };

  const cleanupInstance = async instance => {
    if (!instance) return;
    instance.listeners.length = 0;
    try { instance.abortController.abort(); } catch {}
    for (const timer of instance.timers) {
      clearTimeout(timer);
      clearInterval(timer);
    }
    instance.timers.clear();
    for (const fn of instance.cleanupFns.splice(0)) {
      try { await Promise.resolve(fn()); } catch (err) {
        pushLog(instance.meta.id, 'warn', `Cleanup error: ${err?.message}`);
      }
    }
    const teardown = instance.moduleObj?.teardown ?? instance.moduleObj?.default?.teardown;
    if (typeof teardown === 'function') {
      try { await runWithTimeout(() => teardown(instance.ctx), 3000, instance.meta.id, 'teardown'); } catch (err) {
        pushLog(instance.meta.id, 'warn', `Teardown error: ${err?.message}`);
      }
    }
  };

  const loadModuleExports = async (entryAbs, rev) => {
    const fileUrl = `${pathToFileURL(entryAbs).href}?emma_rev=${rev}&t=${Date.now()}`;
    return import(fileUrl);
  };

  const wireModuleExports = async (instance, mod, ctx) => {
    const setupFn = mod.setup ?? mod.default?.setup;
    if (typeof setupFn === 'function') {
      const cleanup = await runWithTimeout(() => setupFn(ctx), instance.meta.timeoutMs || DEFAULT_MODULE_TIMEOUT_MS, instance.meta.id, 'setup');
      if (typeof cleanup === 'function') instance.cleanupFns.push(cleanup);
    }
    const declaredEvents = mod.events ?? mod.default?.events ?? null;
    const handlerFn = mod.handle ?? mod.onEvent ?? mod.default?.handle ?? mod.default?.onEvent
      ?? (typeof mod.default === 'function' ? mod.default : null);
    if (typeof handlerFn === 'function') {
      const patterns = Array.isArray(declaredEvents) && declaredEvents.length
        ? declaredEvents
        : (typeof declaredEvents === 'string' && declaredEvents.trim() ? [declaredEvents.trim()] : ['*']);
      const opts = mod.options ?? mod.default?.options ?? {};
      for (const pattern of patterns) {
        ctx.on(pattern, event => handlerFn(event, ctx), opts);
      }
    }
  };

  const startModule = async id => {
    attachRawIngress();
    const normId = normalizeModuleId(id);
    const meta = getMeta(normId);
    if (!meta) throw createGuardedRuntimeError('MODULE_NOT_FOUND', `WhatsApp module "${normId}" does not exist.`);
    const entryAbs = resolveSafeInside(rootDir, meta.entry);
    if (!existsSync(entryAbs)) {
      throw createGuardedRuntimeError('MODULE_ENTRY_MISSING', `Entry file "${meta.entry}" is missing for module "${normId}".`);
    }

    // Stop any previous running instance cleanly so hot-reloads never duplicate listeners.
    const previous = activeModules.get(normId);
    if (previous) {
      await cleanupInstance(previous);
      activeModules.delete(normId);
    }

    const rev = (previous?.rev || 0) + 1;
    const instance = {
      meta,
      rev,
      listeners: [],
      exports: {},
      timers: new Set(),
      cleanupFns: [],
      abortController: new AbortController(),
      moduleObj: null,
      ctx: null,
      startedAt: new Date().toISOString()
    };

    try {
      const mod = await loadModuleExports(entryAbs, rev);
      instance.moduleObj = mod;
      const ctx = buildModuleContext(instance);
      instance.ctx = ctx;
      await wireModuleExports(instance, mod, ctx);
      activeModules.set(normId, instance);
      saveMeta({ ...meta, lastError: null, consecutiveErrors: 0 });
      pushLog(normId, 'info', `Module started (rev ${rev}, ${instance.listeners.length} listener(s))`);
      store?.audit?.({ action: 'wa_module.start', details: { id: normId, rev, listeners: instance.listeners.length } });
      return inspectInstance(normId);
    } catch (err) {
      await cleanupInstance(instance);
      const errMsg = err?.stack ? String(err.stack).slice(0, 600) : String(err?.message || err);
      saveMeta({
        ...meta,
        lastError: errMsg,
        lastErrorAt: new Date().toISOString(),
        consecutiveErrors: Number(meta.consecutiveErrors || 0) + 1,
        failures: Number(meta.failures || 0) + 1
      });
      pushLog(normId, 'error', `Failed to start module: ${err?.message || err}`);
      throw createGuardedRuntimeError(err?.code || 'MODULE_LOAD_FAILED', `Failed to start module "${normId}": ${err?.message || err}`);
    }
  };

  const stopModule = async id => {
    const normId = normalizeModuleId(id);
    const instance = activeModules.get(normId);
    if (!instance) return { id: normId, running: false, stopped: false };
    await cleanupInstance(instance);
    activeModules.delete(normId);
    pushLog(normId, 'info', 'Module stopped');
    store?.audit?.({ action: 'wa_module.stop', details: { id: normId } });
    return { id: normId, running: false, stopped: true };
  };

  const create = async ({
    id = null,
    name = null,
    code = '',
    entry = null,
    files = null,
    description = '',
    enabled = true,
    bypassReadMode = false,
    timeoutMs = DEFAULT_MODULE_TIMEOUT_MS,
    maxConsecutiveErrors = DEFAULT_MAX_CONSECUTIVE_ERRORS,
    ownerActorId = 'local-owner',
    start = true
  } = {}) => {
    await ensureRootDir();
    const normId = normalizeModuleId(id || name);
    if (getMeta(normId)) {
      throw createGuardedRuntimeError('MODULE_EXISTS', `Module "${normId}" already exists. Use action="update" to modify it.`);
    }
    if (typeof code !== 'string' || !code.trim()) {
      throw createGuardedRuntimeError('MODULE_CODE_REQUIRED', 'Provide JavaScript/ESM module source code in "code".');
    }
    const useSubdir = files && typeof files === 'object' && Object.keys(files).length > 0;
    const modDirRel = useSubdir ? normId : '.';
    const entryRel = entry
      ? String(entry).trim().replace(/^\/+/, '')
      : (useSubdir ? `${normId}/index.mjs` : `${normId}.mjs`);
    const entryAbs = resolveSafeInside(rootDir, entryRel);
    await mkdir(dirname(entryAbs), { recursive: true });
    await writeFile(entryAbs, code, 'utf8');

    if (useSubdir) {
      for (const [relFile, content] of Object.entries(files)) {
        const targetAbs = resolveSafeInside(join(rootDir, normId), relFile);
        await mkdir(dirname(targetAbs), { recursive: true });
        await writeFile(targetAbs, String(content ?? ''), 'utf8');
      }
    }

    const meta = saveMeta({
      id: normId,
      name: String(name || normId).trim(),
      entry: entryRel,
      dir: modDirRel,
      description: String(description || '').slice(0, 500),
      enabled: Boolean(enabled),
      bypassReadMode: Boolean(bypassReadMode),
      timeoutMs: Math.max(250, Math.min(120_000, Number(timeoutMs) || DEFAULT_MODULE_TIMEOUT_MS)),
      maxConsecutiveErrors: Math.max(1, Math.min(200, Number(maxConsecutiveErrors) || DEFAULT_MAX_CONSECUTIVE_ERRORS)),
      version: 1,
      ownerActorId
    });
    store?.audit?.({ action: 'wa_module.create', actorId: ownerActorId, details: { id: normId, entry: entryRel, enabled: meta.enabled } });

    if (start && meta.enabled) {
      return startModule(normId);
    }
    return inspectInstance(normId);
  };

  const update = async ({
    id = null,
    name = null,
    code = undefined,
    files = null,
    description = undefined,
    enabled = undefined,
    bypassReadMode = undefined,
    timeoutMs = undefined,
    maxConsecutiveErrors = undefined,
    reload = true
  } = {}) => {
    const normId = normalizeModuleId(id || name);
    const meta = getMeta(normId);
    if (!meta) throw createGuardedRuntimeError('MODULE_NOT_FOUND', `Module "${normId}" does not exist.`);

    if (typeof code === 'string') {
      const entryAbs = resolveSafeInside(rootDir, meta.entry);
      await mkdir(dirname(entryAbs), { recursive: true });
      await writeFile(entryAbs, code, 'utf8');
    }
    if (files && typeof files === 'object') {
      const baseDir = meta.dir && meta.dir !== '.' ? join(rootDir, meta.dir) : join(rootDir, normId);
      for (const [relFile, content] of Object.entries(files)) {
        const targetAbs = resolveSafeInside(baseDir, relFile);
        await mkdir(dirname(targetAbs), { recursive: true });
        await writeFile(targetAbs, String(content ?? ''), 'utf8');
      }
    }

    const updated = saveMeta({
      ...meta,
      ...(name ? { name: String(name).trim() } : {}),
      ...(description !== undefined ? { description: String(description || '').slice(0, 500) } : {}),
      ...(enabled !== undefined ? { enabled: Boolean(enabled) } : {}),
      ...(bypassReadMode !== undefined ? { bypassReadMode: Boolean(bypassReadMode) } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs: Math.max(250, Math.min(120_000, Number(timeoutMs) || DEFAULT_MODULE_TIMEOUT_MS)) } : {}),
      ...(maxConsecutiveErrors !== undefined ? { maxConsecutiveErrors: Math.max(1, Math.min(200, Number(maxConsecutiveErrors) || DEFAULT_MAX_CONSECUTIVE_ERRORS)) } : {}),
      version: Number(meta.version || 1) + (typeof code === 'string' || files ? 1 : 0)
    });
    store?.audit?.({ action: 'wa_module.update', details: { id: normId, version: updated.version, enabled: updated.enabled } });

    if (!updated.enabled) {
      await stopModule(normId);
    } else if (reload && (activeModules.has(normId) || typeof code === 'string' || files || enabled === true)) {
      return startModule(normId);
    }
    return inspectInstance(normId);
  };

  const writeSupportingFile = async ({ id, path: relPath, content }) => {
    const normId = normalizeModuleId(id);
    const meta = getMeta(normId);
    if (!meta) throw createGuardedRuntimeError('MODULE_NOT_FOUND', `Module "${normId}" does not exist.`);
    const targetAbs = resolveSafeInside(rootDir, relPath);
    await mkdir(dirname(targetAbs), { recursive: true });
    await writeFile(targetAbs, String(content ?? ''), 'utf8');
    store?.audit?.({ action: 'wa_module.write_file', details: { id: normId, path: relPath } });
    return { id: normId, path: relative(rootDir, targetAbs), bytes: Buffer.byteLength(String(content ?? ''), 'utf8'), saved: true };
  };

  const readSupportingFile = async ({ id, path: relPath }) => {
    const normId = id ? normalizeModuleId(id) : null;
    const targetRel = relPath || (normId ? getMeta(normId)?.entry : '');
    const targetAbs = resolveSafeInside(rootDir, targetRel);
    const info = await stat(targetAbs).catch(() => null);
    if (!info?.isFile()) throw createGuardedRuntimeError('MODULE_FILE_NOT_FOUND', `File "${targetRel}" was not found.`);
    const content = await readFile(targetAbs, 'utf8');
    return { path: relative(rootDir, targetAbs), bytes: info.size, content };
  };

  const deleteSupportingFile = async ({ id, path: relPath }) => {
    const normId = normalizeModuleId(id);
    const meta = getMeta(normId);
    if (!meta) throw createGuardedRuntimeError('MODULE_NOT_FOUND', `Module "${normId}" does not exist.`);
    const targetAbs = resolveSafeInside(rootDir, relPath);
    await rm(targetAbs, { force: true });
    return { id: normId, path: relative(rootDir, targetAbs), deleted: true };
  };

  const remove = async id => {
    const normId = normalizeModuleId(id);
    const meta = getMeta(normId);
    if (!meta) throw createGuardedRuntimeError('MODULE_NOT_FOUND', `Module "${normId}" does not exist.`);
    await stopModule(normId);
    try {
      if (meta.dir && meta.dir !== '.') {
        const dirAbs = resolveSafeInside(rootDir, meta.dir);
        await rm(dirAbs, { recursive: true, force: true });
      } else if (meta.entry) {
        const entryAbs = resolveSafeInside(rootDir, meta.entry);
        await rm(entryAbs, { force: true });
      }
    } catch {}
    memLogs.delete(normId);
    removeMeta(normId);
    store?.audit?.({ action: 'wa_module.delete', details: { id: normId } });
    return { id: normId, deleted: true };
  };

  const inspectInstance = async id => {
    const normId = normalizeModuleId(id);
    const meta = getMeta(normId);
    if (!meta) return null;
    const live = activeModules.get(normId);
    let source = null;
    try {
      const entryAbs = resolveSafeInside(rootDir, meta.entry);
      if (existsSync(entryAbs)) source = await readFile(entryAbs, 'utf8');
    } catch {}
    return {
      ...meta,
      running: Boolean(live),
      rev: live?.rev || 0,
      startedAt: live?.startedAt || null,
      subscriptions: live ? live.listeners.map(l => ({
        pattern: l.pattern,
        raw: l.raw,
        once: l.once,
        includeSelf: l.includeSelf,
        bypassReadMode: l.bypassReadMode,
        priority: l.priority
      })) : [],
      exports: live ? Object.keys(live.exports) : [],
      source,
      recentLogs: getLogs(normId, 20),
      kvKeys: Object.keys(makeKvFor(normId).list() || {})
    };
  };

  const list = () => {
    const metas = listMetaFromStoreOrMem();
    return metas.map(meta => {
      const live = activeModules.get(meta.id);
      return {
        ...meta,
        running: Boolean(live),
        rev: live?.rev || 0,
        startedAt: live?.startedAt || null,
        subscriptions: live ? [...new Set(live.listeners.map(l => l.pattern))] : [],
        listenerCount: live ? live.listeners.length : 0
      };
    });
  };

  const get = id => {
    const meta = getMeta(normalizeModuleId(id));
    if (!meta) return null;
    const live = activeModules.get(meta.id);
    return {
      ...meta,
      running: Boolean(live),
      rev: live?.rev || 0,
      subscriptions: live ? live.listeners.map(l => l.pattern) : []
    };
  };

  const getLogs = (moduleIdOrOpts = null, limitArg = 50) => {
    const isOpts = moduleIdOrOpts && typeof moduleIdOrOpts === 'object' && !Array.isArray(moduleIdOrOpts);
    const moduleId = isOpts ? (moduleIdOrOpts.moduleId ?? moduleIdOrOpts.id ?? null) : moduleIdOrOpts;
    const rawLimit = isOpts ? (moduleIdOrOpts.limit ?? limitArg) : limitArg;
    const cap = Math.max(1, Math.min(500, Number(rawLimit) || 50));
    if (store?.listWaModuleLogs) {
      return store.listWaModuleLogs({ moduleId: moduleId ? String(moduleId) : null, limit: cap });
    }
    if (moduleId) return (memLogs.get(String(moduleId)) || []).slice(-cap).reverse();
    return globalLogs.slice(-cap).reverse();
  };

  const hasReadModeBypassModule = ({ message = null, event = null } = {}) => {
    if (closed || activeModules.size === 0) return false;
    const normalized = normalizeIncomingEnvelope({ message, event });
    for (const instance of activeModules.values()) {
      for (const listener of instance.listeners) {
        if (!listener.bypassReadMode) continue;
        if (listener.raw) continue;
        if (normalized.fromSelf && !listener.includeSelf) continue;
        if (patternMatchesEvent(listener.pattern, normalized.eventName)
          || patternMatchesEvent(listener.pattern, normalized.socketEvent)) {
          return true;
        }
      }
    }
    return false;
  };

  const recordFailure = (instance, error, eventName) => {
    const moduleId = instance.meta.id;
    const currentMeta = getMeta(moduleId) || instance.meta;
    const consecutiveErrors = Number(currentMeta.consecutiveErrors || 0) + 1;
    const failures = Number(currentMeta.failures || 0) + 1;
    const errText = `${error?.code ? `[${error.code}] ` : ''}${error?.message || error}`.slice(0, 600);
    saveMeta({
      ...currentMeta,
      lastError: errText,
      lastErrorAt: new Date().toISOString(),
      consecutiveErrors,
      failures
    });
    pushLog(moduleId, 'error', errText, { eventName });

    const maxErr = Number(currentMeta.maxConsecutiveErrors || DEFAULT_MAX_CONSECUTIVE_ERRORS);
    if (consecutiveErrors >= maxErr && activeModules.has(moduleId)) {
      pushLog(moduleId, 'error', `Auto-stopped after ${consecutiveErrors} consecutive errors to protect runtime stability.`, { eventName });
      cleanupInstance(instance).catch(() => {});
      activeModules.delete(moduleId);
    }
  };

  const dispatchNormalized = async normalized => {
    if (closed || !normalized || activeModules.size === 0) {
      return { handled: false, matched: [], bypassedAgent: false, outcomes: [] };
    }
    if (normalized.__emmaDepth > MAX_EVENT_DEPTH) {
      return { handled: false, matched: [], bypassedAgent: false, outcomes: [], reason: 'max_event_depth' };
    }
    attachRawIngress();

    const tasks = [];
    for (const instance of [...activeModules.values()]) {
      if (normalized.__emmaOriginModule && normalized.__emmaOriginModule === instance.meta.id && normalized.__emmaDepth > 0) {
        continue;
      }
      for (const listener of [...instance.listeners]) {
        if (listener.raw !== Boolean(normalized.raw)) continue;
        if (normalized.fromSelf && !listener.includeSelf) continue;
        if (!patternMatchesEvent(listener.pattern, normalized.eventName)
          && !patternMatchesEvent(listener.pattern, normalized.socketEvent)) continue;
        if (listener.dedupe) {
          const customKey = listener.dedupeKey ? listener.dedupeKey(normalized) : null;
          const baseKey = customKey || (normalized.id ? `${normalized.chatId || ''}:${normalized.eventName}:${normalized.id}` : null);
          if (baseKey && !rememberDedupe(`${instance.meta.id}:${listener.id}:${baseKey}`)) continue;
        }
        tasks.push({ instance, listener });
      }
    }

    if (!tasks.length) {
      return { handled: false, matched: [], bypassedAgent: false, outcomes: [] };
    }

    const matchedSet = new Set();
    let bypassedAgent = false;
    const outcomes = [];

    const execPromise = hw.runParallelSettled(
      tasks,
      async ({ instance, listener }) => {
        if (listener.once) {
          const idx = instance.listeners.indexOf(listener);
          if (idx >= 0) instance.listeners.splice(idx, 1);
        }
        const started = Date.now();
        try {
          const result = await runWithTimeout(
            () => listener.handler(normalized, instance.ctx),
            instance.meta.timeoutMs || DEFAULT_MODULE_TIMEOUT_MS,
            instance.meta.id,
            normalized.eventName
          );
          const metaNow = getMeta(instance.meta.id) || instance.meta;
          saveMeta({
            ...metaNow,
            invocations: Number(metaNow.invocations || 0) + 1,
            consecutiveErrors: 0,
            lastEventAt: new Date().toISOString()
          });
          matchedSet.add(instance.meta.id);
          if (result && typeof result === 'object' && result.bypassAgent === true) {
            bypassedAgent = true;
          }
          const outcome = {
            moduleId: instance.meta.id,
            eventName: normalized.eventName,
            ok: true,
            durationMs: Date.now() - started,
            ...(result && typeof result === 'object' ? { result } : (result !== undefined ? { result } : {}))
          };
          outcomes.push(outcome);
          return outcome;
        } catch (err) {
          recordFailure(instance, err, normalized.eventName);
          const outcome = {
            moduleId: instance.meta.id,
            eventName: normalized.eventName,
            ok: false,
            errorCode: err?.code || 'MODULE_EXEC_FAILED',
            error: String(err?.message || err),
            durationMs: Date.now() - started
          };
          outcomes.push(outcome);
          return outcome;
        }
      },
      { lane: 'triggers' }
    );

    inFlight.add(execPromise);
    try {
      await execPromise;
    } finally {
      inFlight.delete(execPromise);
    }

    const matched = [...matchedSet];
    if (matched.length && !normalized.raw) {
      logger?.route?.('WhatsApp programmable modules handled event', {
        event: normalized.eventName,
        chat: normalized.chatId,
        modules: matched,
        bypassedAgent
      });
    }
    return {
      handled: outcomes.some(o => o.ok),
      matched,
      bypassedAgent,
      outcomes
    };
  };

  const dispatch = async ({ message = null, event = null, eventName = null, payload = undefined, raw = false } = {}) => {
    const normalized = normalizeIncomingEnvelope({ message, event, eventName, payload, raw });
    if (eventName) rawObservedEvents.add(String(eventName));
    return dispatchNormalized(normalized);
  };

  const dispatchRaw = async envelope => {
    const normalized = normalizeIncomingEnvelope({ ...envelope, raw: true });
    rawObservedEvents.add(normalized.eventName);
    return dispatchNormalized(normalized);
  };

  const testModule = async ({ id, eventName = 'messages.upsert', payload = {}, message = null, event = null, raw = false, liveSocket = false } = {}) => {
    const normId = normalizeModuleId(id);
    const meta = getMeta(normId);
    if (!meta) throw createGuardedRuntimeError('MODULE_NOT_FOUND', `Module "${normId}" does not exist.`);
    const entryAbs = resolveSafeInside(rootDir, meta.entry);
    if (!existsSync(entryAbs)) {
      throw createGuardedRuntimeError('MODULE_ENTRY_MISSING', `Entry file "${meta.entry}" is missing.`);
    }

    const mock = liveSocket ? null : buildMockTestSocket();
    const testLogs = [];
    const tempInstance = {
      meta,
      rev: Date.now(),
      listeners: [],
      exports: {},
      timers: new Set(),
      cleanupFns: [],
      abortController: new AbortController(),
      moduleObj: null,
      ctx: null
    };
    const started = Date.now();
    try {
      const mod = await loadModuleExports(entryAbs, tempInstance.rev);
      tempInstance.moduleObj = mod;
      const ctx = buildModuleContext(tempInstance, {
        testMode: !liveSocket,
        testSocket: mock?.sock || null,
        testLogs
      });
      tempInstance.ctx = ctx;
      await wireModuleExports(tempInstance, mod, ctx);

      const normalized = normalizeIncomingEnvelope({
        id: payload?.id || message?.messageId || `test-${randomUUID().slice(0, 8)}`,
        eventName,
        raw,
        payload,
        message,
        event,
        chatId: payload?.chatId || payload?.key?.remoteJid || message?.chatId || event?.chatId || '15550000001@s.whatsapp.net',
        text: payload?.text || message?.text || ''
      });

      const outcomes = [];
      for (const listener of tempInstance.listeners) {
        if (!patternMatchesEvent(listener.pattern, normalized.eventName)
          && !patternMatchesEvent(listener.pattern, normalized.socketEvent)) continue;
        try {
          const result = await runWithTimeout(
            () => listener.handler(normalized, ctx),
            meta.timeoutMs || DEFAULT_MODULE_TIMEOUT_MS,
            normId,
            `test:${normalized.eventName}`
          );
          outcomes.push({ pattern: listener.pattern, ok: true, result });
        } catch (err) {
          outcomes.push({ pattern: listener.pattern, ok: false, errorCode: err?.code || 'MODULE_TEST_ERROR', error: String(err?.message || err) });
        }
      }
      return {
        id: normId,
        ok: outcomes.every(o => o.ok),
        matchedListeners: outcomes.length,
        outcomes,
        socketCalls: mock ? mock.calls : null,
        logs: testLogs,
        durationMs: Date.now() - started
      };
    } catch (err) {
      return {
        id: normId,
        ok: false,
        errorCode: err?.code || 'MODULE_TEST_LOAD_ERROR',
        error: String(err?.message || err),
        socketCalls: mock ? mock.calls : null,
        logs: testLogs,
        durationMs: Date.now() - started
      };
    } finally {
      await cleanupInstance(tempInstance);
    }
  };

  const status = () => {
    const gw = resolveGateway();
    const rt = getRuntimeHandleForModule();
    const listenersByEvent = {};
    for (const instance of activeModules.values()) {
      for (const l of instance.listeners) {
        const key = `${l.raw ? 'raw:' : ''}${l.pattern}`;
        if (!listenersByEvent[key]) listenersByEvent[key] = [];
        listenersByEvent[key].push(instance.meta.id);
      }
    }
    return {
      rootDir,
      initialized,
      connected: rt.isConnected(),
      gatewayState: rt.state()?.state || 'unknown',
      totalModules: listMetaFromStoreOrMem().length,
      runningModules: activeModules.size,
      inFlight: inFlight.size,
      listenersByEvent,
      observedEvents: [...new Set([...(rt.availableEvents?.() || []), ...rawObservedEvents])],
      rawTapActive: Boolean(gw?.addRawEventListener && unsubscribeRawGateway)
    };
  };

  const startEnabled = async () => {
    await ensureRootDir();
    attachRawIngress();

    // Hydrate from fallback registry if SQLite store is empty or absent.
    const existing = listMetaFromStoreOrMem();
    if (!existing.length) {
      const diskItems = await readRegistryFallback();
      for (const item of diskItems) {
        if (item?.id) saveMeta(item);
      }
    }

    const metas = listMetaFromStoreOrMem();
    const results = [];
    for (const meta of metas) {
      if (!meta.enabled) continue;
      try {
        await startModule(meta.id);
        results.push({ id: meta.id, ok: true });
      } catch (err) {
        results.push({ id: meta.id, ok: false, error: err?.message || String(err) });
      }
    }
    initialized = true;
    return { started: results.filter(r => r.ok).length, failed: results.filter(r => !r.ok).length, results };
  };

  const close = async ({ timeoutMs = 1500 } = {}) => {
    closed = true;
    if (typeof unsubscribeRawGateway === 'function') {
      try { unsubscribeRawGateway(); } catch {}
      unsubscribeRawGateway = null;
    }
    attachedGateway = null;
    if (inFlight.size > 0) {
      let timer = null;
      await Promise.race([
        Promise.allSettled([...inFlight]),
        new Promise(res => {
          timer = setTimeout(res, Math.max(50, timeoutMs));
          timer.unref?.();
        })
      ]);
      if (timer) clearTimeout(timer);
    }
    for (const instance of [...activeModules.values()]) {
      await cleanupInstance(instance);
    }
    activeModules.clear();
  };

  // Discover any existing .mjs/.js files on disk for diagnostics
  const scanDiskFiles = async () => {
    try {
      await ensureRootDir();
      const entries = await readdir(rootDir, { withFileTypes: true });
      return entries
        .filter(e => !e.name.startsWith('.'))
        .map(e => ({ name: e.name, isDirectory: e.isDirectory() }));
    } catch {
      return [];
    }
  };

  return {
    rootDir,
    attachRawIngress,
    startEnabled,
    create,
    update,
    writeFile: writeSupportingFile,
    readFile: readSupportingFile,
    deleteFile: deleteSupportingFile,
    start: startModule,
    stop: stopModule,
    reload: startModule,
    delete: remove,
    inspect: inspectInstance,
    get,
    list,
    test: testModule,
    logs: getLogs,
    status,
    scanDiskFiles,
    hasReadModeBypassModule,
    dispatch,
    dispatchRaw,
    inFlightCount: () => inFlight.size,
    close
  };
}
