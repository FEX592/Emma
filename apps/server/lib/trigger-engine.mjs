import { stat, readFile } from 'node:fs/promises';
import { dirname, extname } from 'node:path';
import { normalizeTriggerEvent, triggerMatches, resolveTriggerTemplates } from './whatsapp-triggers.mjs';
import { executeDirectWhatsAppTriggerAction, SAFE_DIRECT_TRIGGER_TOOLS, isBlockedPairingOp } from '../../agent/fast-dispatch.mjs';
import {
  guardOutboundText,
  STORE_WHATSAPP_OPERATIONS,
  GATEWAY_CONVENIENCE_OPERATIONS,
  isPairingConnectionSocketMethodBlocked
} from '../../agent/outbound-guard.mjs';
import {
  runQuickAction,
  findQuickActions,
  getQuickAction,
  listQuickActions,
  resolveWritableQuickActionsDir,
  syncQuickActionsIndex
} from '../../agent/quick-actions.mjs';
import { runDiagnostics } from './diagnostics.mjs';
import { getDefaultHardwareCoordinator, inferHardwareLane } from './hardware-parallel.mjs';

const VALID_DIAGNOSE_SCOPES = new Set(['system', 'failure', 'recent_failures', 'whatsapp', 'queue', 'tasks', 'schedules', 'quick_actions', 'logs', 'task']);
const VALID_REPAIR_ACTIONS = new Set(['dedupe_memory', 'close_stuck_tasks', 'recover_inbound_queue', 'rebuild_indexes', 'clear_gateway_caches', 'reconnect_whatsapp']);
const SECRET_MEMORY_RE = /\b(password|api[_ -]?key|access[_ -]?token|refresh[_ -]?token|secret|private key)\b/i;

function normalizeTriggerTargetJid(rawTarget, fallbackConversationId = null, gateway = null) {
  const value = typeof rawTarget === 'string' ? rawTarget.trim() : '';
  const fallback = typeof fallbackConversationId === 'string' && fallbackConversationId.includes('@')
    ? fallbackConversationId.trim()
    : null;
  if (!value) return fallback;
  const lower = value.toLowerCase();
  if (lower === 'self' || lower === 'me') {
    const botJid = gateway?.selfIdentity?.()?.botJid;
    return botJid || fallback;
  }
  if (/^\+?[1-9]\d{7,14}$/.test(value.replace(/[\s().-]/g, ''))) {
    return `${value.replace(/[\s().+-]/g, '')}@s.whatsapp.net`;
  }
  if (/@c\.us$/i.test(value)) return value.replace(/@c\.us$/i, '@s.whatsapp.net');
  if (value.includes('@')) return value;
  return fallback || value;
}

export function deterministicTriggerCheck(toolName, toolArgs = {}, { actorRole = 'owner', gateway = null } = {}) {
  const cleanTool = String(toolName || '').trim();
  if (!SAFE_DIRECT_TRIGGER_TOOLS.has(cleanTool)) {
    return {
      action: 'rethink',
      deterministic: true,
      code: 'CAPABILITY_UNSUPPORTED',
      reason: 'tool_not_allowed_for_trigger',
      feedback: `Trigger tool "${cleanTool}" is not allowed in standalone trigger execution.`
    };
  }

  if (cleanTool === 'whatsapp_operation') {
    const op = String(toolArgs?.operation || '').trim();
    if (isPairingConnectionSocketMethodBlocked(op) || isBlockedPairingOp(op)) {
      return {
        action: 'rethink',
        deterministic: true,
        code: 'CAPABILITY_UNSUPPORTED',
        reason: 'pairing_connection_restricted',
        feedback: `Trigger operation "${op}" is blocked for pairing/connection safety.`
      };
    }
    const isStoreOp = STORE_WHATSAPP_OPERATIONS.has(op);
    const isGatewayOp = !isStoreOp && op !== 'discover';
    if (isGatewayOp) {
      if (typeof gateway?.executeOperation !== 'function') {
        return {
          action: 'rethink',
          deterministic: true,
          code: 'GATEWAY_UNAVAILABLE',
          reason: 'gateway_missing',
          feedback: `WhatsApp gateway is unavailable for trigger operation "${op}".`
        };
      }
      if (typeof gateway?.state === 'function') {
        const gwState = gateway.state();
        if (gwState?.state && gwState.state !== 'paired') {
          return {
            action: 'rethink',
            deterministic: true,
            code: 'WHATSAPP_NOT_PAIRED',
            reason: `gateway_state_${gwState.state}`,
            feedback: `Live WhatsApp socket is not connected (state="${gwState.state}").`
          };
        }
      }
    }
    if (['send_text', 'send_media', 'send_file'].includes(op)) {
      const outboundText = String(toolArgs?.text ?? toolArgs?.caption ?? '');
      if (outboundText) {
        const guarded = guardOutboundText(outboundText);
        if (!guarded.ok) {
          return {
            action: 'rethink',
            deterministic: true,
            code: 'OUTBOUND_LEAK_BLOCKED',
            reason: guarded.reason || 'outbound_guard',
            feedback: `Trigger outbound message blocked (${guarded.reason || 'unsafe content'}).`
          };
        }
      }
    }
  }

  if (cleanTool === 'save_memory') {
    const key = String(toolArgs?.key || '');
    const content = String(toolArgs?.content || toolArgs?.value || toolArgs?.text || '');
    if (SECRET_MEMORY_RE.test(`${key} ${content}`)) {
      return {
        action: 'rethink',
        deterministic: true,
        code: 'MEMORY_SECRET_DENIED',
        reason: 'secret_in_memory',
        feedback: 'Credentials and secrets must not be saved to memory by triggers.'
      };
    }
    if (toolArgs?.scope === 'global' && !['owner', 'local-owner'].includes(actorRole)) {
      return {
        action: 'rethink',
        deterministic: true,
        code: 'ACCESS_DENIED',
        reason: 'global_memory_owner_only',
        feedback: 'Only owners can save global shared memories.'
      };
    }
  }

  return { action: 'proceed', reason: 'standalone_trigger_checked' };
}

async function hydrateTriggerMedia(filePath, record = {}) {
  const info = await stat(filePath).catch(() => null);
  if (!info?.isFile()) return null;
  const maxInlineBytes = 256 * 1024;
  let base64 = null;
  if (info.size <= maxInlineBytes) {
    const buf = await readFile(filePath).catch(() => null);
    if (buf) base64 = buf.toString('base64');
  }
  return {
    path: filePath,
    bytes: info.size,
    kind: record.kind || 'document',
    fileName: record.fileName || null,
    mimetype: record.mimetype || null,
    messageId: record.messageId || null,
    conversationId: record.conversationId || null,
    ...(base64 ? { base64 } : { inlineOmitted: true })
  };
}

export async function executeStandaloneTriggerTool(name, rawArgs = {}, ctx = {}) {
  const {
    workspace = null,
    store = null,
    taskId = null,
    actorId = 'local-owner',
    actorRole = 'owner',
    conversationId = 'local-dashboard',
    gateway = null,
    settings = null,
    logger = null,
    repoRoot = process.cwd(),
    home = null,
    env = process.env,
    triggerMessageId = null,
    quotedMessageId = null,
    capabilities = [],
    hardware = null
  } = ctx;

  const hw = hardware || getDefaultHardwareCoordinator();
  const cleanName = String(name || '').trim();
  const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? { ...rawArgs } : {};

  if (!SAFE_DIRECT_TRIGGER_TOOLS.has(cleanName)) {
    throw Object.assign(new Error(`Trigger tool "${cleanName}" is not allowed in standalone execution.`), {
      code: 'CAPABILITY_UNSUPPORTED'
    });
  }

  if (cleanName === 'save_memory') {
    const content = typeof args.content === 'string'
      ? args.content
      : (typeof args.value === 'string' ? args.value : (typeof args.text === 'string' ? args.text : ''));
    const key = typeof args.key === 'string' ? args.key : '';
    if (!key.trim() || key.length > 80 || !content.trim() || content.length > 2000) {
      throw Object.assign(new Error('Provide a short memory key and non-empty content up to 2,000 characters.'), { code: 'MEMORY_INPUT_INVALID' });
    }
    if (SECRET_MEMORY_RE.test(`${key} ${content}`)) {
      throw Object.assign(new Error('Credentials and secrets must not be saved to agent memory.'), { code: 'MEMORY_SECRET_DENIED' });
    }
    const scope = args.scope || 'actor';
    if (scope === 'global' && !['owner', 'local-owner'].includes(actorRole)) {
      throw Object.assign(new Error('Only configured owners can save global shared memories.'), { code: 'ACCESS_DENIED' });
    }
    const saved = store.saveMemory(actorId || 'local-owner', key, content, {
      kind: args.kind,
      importance: args.importance,
      pinned: Boolean(args.pinned),
      source: 'trigger',
      scope,
      conversationId
    });
    return { saved: true, ...saved };
  }

  if (cleanName === 'manage_sticker_packs') {
    const actor = String(actorId || 'local-owner').slice(0, 160);
    const action = String(args.action || '').trim().toLowerCase();
    const slug = String(args.pack || 'recent').trim().toLowerCase();
    if (!store?.listStickerPacks || !store?.chooseStickerPackItem) {
      throw Object.assign(new Error('Sticker-pack storage is not available.'), { code: 'STICKER_PACKS_UNAVAILABLE' });
    }
    if (action === 'list') return { packs: store.listStickerPacks(actor) };
    if (action === 'delete') return { deleted: store.removeStickerPack(actor, slug), pack: slug };
    if (action === 'save' || action === 'add') {
      if (typeof args.path !== 'string' || !args.path.trim()) {
        throw Object.assign(new Error('Provide a verified local sticker or audio path.'), { code: 'STICKER_PACK_PATH_REQUIRED' });
      }
      const info = await stat(args.path).catch(() => null);
      if (!info?.isFile()) throw Object.assign(new Error('The sticker or audio path does not exist on disk.'), { code: 'STICKER_PACK_PATH_INVALID' });
      const kind = args.kind || (String(args.mimetype || '').toLowerCase().startsWith('audio/') ? 'audio' : 'sticker');
      if (!['sticker', 'audio'].includes(kind)) {
        throw Object.assign(new Error('Sticker-pack items must be kind sticker or audio.'), { code: 'STICKER_PACK_KIND_INVALID' });
      }
      const suffix = extname(args.path).toLowerCase();
      const mime = String(args.mimetype || '').toLowerCase();
      if (kind === 'sticker' && suffix !== '.webp' && mime !== 'image/webp') {
        throw Object.assign(new Error('Sticker items must be WebP media.'), { code: 'STICKER_PACK_KIND_INVALID' });
      }
      if (kind === 'audio' && !mime.startsWith('audio/') && !['.ogg', '.opus', '.mp3', '.m4a', '.wav'].includes(suffix)) {
        throw Object.assign(new Error('Audio-sticker items must be audio media.'), { code: 'STICKER_PACK_KIND_INVALID' });
      }
      return store.addStickerPackItem({
        ownerActorId: actor,
        slug,
        title: args.title || slug,
        description: args.description,
        command: args.command,
        kind,
        path: args.path,
        fileName: args.fileName,
        mimetype: args.mimetype,
        sourceMessageId: args.sourceMessageId
      });
    }
    const item = store.chooseStickerPackItem(actor, slug, args.kind || null);
    if (!item) throw Object.assign(new Error(`Sticker pack "${slug}" has no matching items.`), { code: 'STICKER_PACK_EMPTY' });
    const info = await stat(item.path).catch(() => null);
    if (!info?.isFile()) throw Object.assign(new Error('The selected sticker-pack item is no longer available on disk.'), { code: 'STICKER_PACK_ITEM_MISSING' });
    if (action === 'use') return item;
    if (action === 'send') {
      const target = normalizeTriggerTargetJid(conversationId, conversationId, gateway);
      if (!target) throw Object.assign(new Error('Sticker packs can only send into the current WhatsApp chat.'), { code: 'WHATSAPP_JID_INVALID' });
      if (!gateway?.executeOperation) throw Object.assign(new Error('The WhatsApp gateway is not available.'), { code: 'GATEWAY_UNAVAILABLE' });
      const result = await gateway.executeOperation({
        operation: 'send_media',
        jid: target,
        path: item.path,
        mediaType: item.kind === 'audio' ? 'audio' : 'sticker',
        caption: args.caption || ''
      });
      return { ...result, pack: item.pack, item: { kind: item.kind, fileName: item.fileName } };
    }
    throw Object.assign(new Error('Use list, save, add, use, send, or delete for sticker packs.'), { code: 'STICKER_PACK_ACTION_INVALID' });
  }

  if (cleanName === 'diagnose') {
    const scope = String(args.scope || 'system').trim();
    if (!VALID_DIAGNOSE_SCOPES.has(scope)) {
      throw Object.assign(new Error(`scope must be one of: ${[...VALID_DIAGNOSE_SCOPES].join(', ')}.`), { code: 'DIAGNOSE_SCOPE_INVALID' });
    }
    return runDiagnostics({ ...args, scope }, { store, gateway, settings, env, logger, workspace, home, repoRoot, capabilities, hardware: hw });
  }

  if (cleanName === 'repair') {
    const act = String(args.action || '').trim();
    if (!VALID_REPAIR_ACTIONS.has(act)) {
      throw Object.assign(new Error(`action must be one of: ${[...VALID_REPAIR_ACTIONS].join(', ')}.`), { code: 'REPAIR_ACTION_INVALID' });
    }
    if (act === 'dedupe_memory') return { action: act, ...store.dedupeMemories(actorId || 'local-owner') };
    if (act === 'close_stuck_tasks') return { action: act, closed: store.sweepStuckTasks() };
    if (act === 'recover_inbound_queue') {
      if (!store?.recoverInboundQueue) throw Object.assign(new Error('Inbound queue recovery is not available.'), { code: 'STORE_UNAVAILABLE' });
      return { action: act, ...store.recoverInboundQueue() };
    }
    if (act === 'rebuild_indexes') {
      const dir = resolveWritableQuickActionsDir(workspace);
      const indexPath = await syncQuickActionsIndex(dir);
      try { store?.db?.exec?.('PRAGMA wal_checkpoint(PASSIVE); PRAGMA optimize;'); } catch {}
      return { action: act, rebuilt: true, quickActionsIndexPath: indexPath };
    }
    if (act === 'clear_gateway_caches') {
      if (!gateway?.clearTransientCaches) throw Object.assign(new Error('The WhatsApp gateway does not support transient cache clearing.'), { code: 'GATEWAY_UNAVAILABLE' });
      return { action: act, cleared: gateway.clearTransientCaches() };
    }
    if (act === 'reconnect_whatsapp') {
      const state = gateway?.state?.();
      if (!gateway?.reconnect || !state) throw Object.assign(new Error('The WhatsApp gateway does not support reconnecting.'), { code: 'GATEWAY_UNAVAILABLE' });
      if (state.state === 'paired') return { action: act, changed: false, state, note: 'WhatsApp is already connected; nothing to repair.' };
      if (!state.registered) throw Object.assign(new Error('No WhatsApp session is paired.'), { code: 'WHATSAPP_NOT_PAIRED' });
      await gateway.reconnect();
      return { action: act, changed: true, state: gateway.state() };
    }
  }

  if (cleanName === 'quick_action') {
    const act = String(args.action || (args.command || args.name || args.slug ? 'run' : 'list')).trim().toLowerCase();
    if (act === 'list') {
      const statsMap = new Map((store?.listQuickActionStats?.() || []).map(s => [s.slug, s]));
      return {
        actions: listQuickActions(workspace).map(item => ({
          slug: item.slug,
          command: item.command,
          title: item.title,
          description: item.description,
          parameters: item.parameters,
          combines: item.combines,
          stats: statsMap.get(item.slug) || { runCount: 0, successCount: 0, failureCount: 0, avgDurationMs: 0 }
        }))
      };
    }
    if (act === 'find') {
      const query = args.query || args.name || '';
      return {
        query,
        matches: findQuickActions(query, workspace).map(item => ({
          slug: item.slug,
          command: item.command,
          title: item.title,
          description: item.description,
          parameters: item.parameters
        }))
      };
    }
    if (act === 'inspect') {
      const target = args.target || args.name || args.slug || args.command;
      const found = getQuickAction(target, workspace);
      if (!found) throw Object.assign(new Error(`Quick action "${target}" was not found.`), { code: 'QUICK_ACTION_NOT_FOUND' });
      const stats = (store?.listQuickActionStats?.() || []).find(s => s.slug === found.slug) || null;
      return { action: found, stats };
    }
    if (act === 'run') {
      const nameOrCmd = args.command || args.name || args.slug;
      const stepRunner = (stepTool, stepArgs, stepMeta) => {
        const guard = deterministicTriggerCheck(stepTool, stepArgs, { actorId, actorRole, conversationId, gateway });
        if (guard.action !== 'proceed') {
          throw Object.assign(new Error(guard.feedback || guard.reason), { code: guard.code || 'ACTION_RETHINK_BLOCKED' });
        }
        return executeStandaloneTriggerTool(stepTool, stepArgs, {
          ...ctx,
          env: stepMeta?.env || env,
          hardware: hw
        });
      };
      return runQuickAction({
        nameOrCommand: nameOrCmd,
        params: args.params || {},
        workspace,
        taskId,
        actorId,
        conversationId,
        idempotencyKey: taskId ? `${taskId}:${nameOrCmd}` : null,
        runtimeContext: {
          chatId: conversationId || '',
          actorId: actorId || '',
          actorRole: actorRole || '',
          triggerMessageId: triggerMessageId || '',
          quotedMessageId: quotedMessageId || ''
        },
        executeStep: stepRunner,
        store,
        hardware: hw
      });
    }
    throw Object.assign(new Error(`Unsupported quick_action action "${act}" inside trigger.`), { code: 'CAPABILITY_UNSUPPORTED' });
  }

  if (cleanName === 'whatsapp_operation') {
    const operationArgs = { ...args };
    if (operationArgs.jid === undefined) {
      const cand = operationArgs.to ?? operationArgs.chat ?? operationArgs.chatId ?? operationArgs.recipient ?? operationArgs.target;
      if (typeof cand === 'string') operationArgs.jid = cand;
    }
    const op = String(operationArgs.operation || '').trim();
    if (!op || isPairingConnectionSocketMethodBlocked(op) || isBlockedPairingOp(op)) {
      throw Object.assign(new Error(`WhatsApp operation "${op}" is blocked for safety.`), { code: 'CAPABILITY_UNSUPPORTED' });
    }
    if (op === 'get_reading_priorities') {
      const cap = Number.isInteger(operationArgs.limit) ? Math.max(1, Math.min(100, operationArgs.limit)) : 30;
      return { priorities: store.listChatPriorities(cap) };
    }
    if (op === 'set_reading_priority') {
      if (!['owner', 'local-owner'].includes(actorRole)) {
        throw Object.assign(new Error('Only configured owners can change chat reading priorities.'), { code: 'ACCESS_DENIED' });
      }
      const jid = normalizeTriggerTargetJid(operationArgs.jid, conversationId, gateway);
      if (!jid) throw Object.assign(new Error('Provide a valid chat jid.'), { code: 'WHATSAPP_JID_INVALID' });
      return {
        saved: true,
        chatPriority: store.setChatPriority(jid, { priority: operationArgs.priority || 'normal', reason: operationArgs.reason || undefined })
      };
    }
    if (op === 'list_events') {
      const jid = operationArgs.jid ? normalizeTriggerTargetJid(operationArgs.jid, conversationId, gateway) : null;
      const cap = Number.isInteger(operationArgs.limit) ? Math.max(1, Math.min(50, operationArgs.limit)) : 20;
      const direction = ['inbound', 'outbound'].includes(operationArgs.direction) ? operationArgs.direction : null;
      const events = store?.listWhatsAppEvents?.({
        event: operationArgs.event || operationArgs.query || null,
        direction,
        conversationId: jid,
        actionableOnly: Boolean(operationArgs.actionableOnly),
        limit: cap
      }) || [];
      return { chatId: jid || null, direction, count: events.length, events };
    }
    if (op === 'read_chat_history') {
      const jid = normalizeTriggerTargetJid(operationArgs.jid, conversationId, gateway);
      if (!jid) throw Object.assign(new Error('Provide a valid chat jid.'), { code: 'WHATSAPP_JID_INVALID' });
      const cap = Number.isInteger(operationArgs.limit) ? Math.max(1, Math.min(50, operationArgs.limit)) : 20;
      const messages = store.listConversationMessages(jid, { limit: cap, maxChars: 12_000 });
      store.setChatPriority(jid, { markRead: true });
      return { jid, count: messages.length, messages };
    }
    if (op === 'list_media') {
      const jid = operationArgs.jid ? normalizeTriggerTargetJid(operationArgs.jid, conversationId, gateway) : (conversationId?.includes('@') ? conversationId : null);
      const kind = operationArgs.kind || operationArgs.mediaType || null;
      const query = operationArgs.query || '';
      const cap = Number.isInteger(operationArgs.limit) ? Math.max(1, Math.min(50, operationArgs.limit)) : 15;
      const indexed = store?.listInboundMedia?.({ conversationId: jid, kind, query, limit: cap, allChats: !jid }) || [];
      const existing = (await Promise.all(indexed.map(async item => {
        if (!item?.path) return null;
        const info = await stat(item.path).catch(() => null);
        return info?.isFile() ? item : null;
      }))).filter(Boolean);
      if (existing.length > 0) {
        return { source: 'store_index', chatId: jid || null, directory: gateway?.mediaDir || dirname(existing[0].path), count: existing.length, items: existing };
      }
      if (typeof gateway?.listInboundMedia === 'function') {
        const gwListed = await gateway.listInboundMedia({ jid, kind, query, limit: cap });
        return { source: 'gateway_media_dir', ...gwListed, count: gwListed?.items?.length || 0 };
      }
      return { source: 'store_index', chatId: jid || null, directory: gateway?.mediaDir || null, count: 0, items: [] };
    }
    if (op === 'pull_media') {
      const jid = operationArgs.jid ? normalizeTriggerTargetJid(operationArgs.jid, conversationId, gateway) : (conversationId?.includes('@') ? conversationId : null);
      const kind = operationArgs.kind || operationArgs.mediaType || null;
      const query = operationArgs.query || '';
      const rawMsgRef = String(operationArgs.quotedMessageId || operationArgs.messageId || '').trim();
      let targetMsgId = rawMsgRef || null;
      if (rawMsgRef.toLowerCase() === 'quoted' || rawMsgRef.toLowerCase() === 'quoted_only') {
        const triggerMeta = (!quotedMessageId && triggerMessageId && store?.getConversationMessageById)
          ? store.getConversationMessageById(jid || conversationId, triggerMessageId)?.metadata
          : null;
        targetMsgId = quotedMessageId || triggerMeta?.quotedMessageId || null;
        if (rawMsgRef.toLowerCase() === 'quoted_only' && !targetMsgId) {
          return { ok: false, error: 'MEDIA_NOT_FOUND', message: 'No quoted media message on this command.', directory: gateway?.mediaDir || null };
        }
      } else if (rawMsgRef.toLowerCase() === 'current') {
        targetMsgId = triggerMessageId || null;
      }
      const indexed = store?.findInboundMedia?.({
        mediaId: operationArgs.mediaId || null,
        conversationId: jid,
        messageId: targetMsgId,
        kind,
        query,
        allChats: !jid
      }) || null;
      if (indexed?.path) {
        const hydrated = await hydrateTriggerMedia(indexed.path, indexed);
        if (hydrated) return { ok: true, source: 'store_index', ...hydrated };
      }
      if (typeof gateway?.pullInboundMedia === 'function') {
        const gwPulled = await gateway.pullInboundMedia({
          jid,
          messageId: targetMsgId,
          quotedMessageId: rawMsgRef.toLowerCase() === 'quoted' ? targetMsgId : null,
          kind,
          query
        });
        if (gwPulled?.ok && gwPulled?.path) return gwPulled;
      }
      return { ok: false, error: 'MEDIA_NOT_FOUND', message: 'No matching inbound media file is indexed or cached yet.', directory: gateway?.mediaDir || null };
    }

    if (!gateway?.executeOperation) {
      throw Object.assign(new Error('The WhatsApp gateway is not available.'), { code: 'GATEWAY_UNAVAILABLE' });
    }
    if (!operationArgs.jid && conversationId && conversationId.includes('@')) {
      operationArgs.jid = conversationId;
    } else if (operationArgs.jid) {
      operationArgs.jid = normalizeTriggerTargetJid(operationArgs.jid, conversationId, gateway);
    }

    const resolveMessageRef = rawRef => {
      const ref = typeof rawRef === 'string' ? rawRef.trim().toLowerCase() : '';
      if (ref === 'quoted') {
        const triggerMeta = (!quotedMessageId && triggerMessageId && store?.getConversationMessageById)
          ? store.getConversationMessageById(operationArgs.jid || conversationId, triggerMessageId)?.metadata
          : null;
        return quotedMessageId || triggerMeta?.quotedMessageId || 'latest';
      }
      if (ref === 'current') return triggerMessageId || rawRef;
      return rawRef;
    };
    if (typeof operationArgs.messageId === 'string') operationArgs.messageId = resolveMessageRef(operationArgs.messageId);
    if (typeof operationArgs.quotedMessageId === 'string') operationArgs.quotedMessageId = resolveMessageRef(operationArgs.quotedMessageId);

    if (op === 'send_text' && typeof operationArgs.text === 'string') {
      const guarded = guardOutboundText(operationArgs.text);
      if (!guarded.ok) {
        throw Object.assign(new Error(`Blocked outbound trigger text (${guarded.reason}).`), { code: 'OUTBOUND_LEAK_BLOCKED' });
      }
      operationArgs.text = guarded.text;
    }
    return gateway.executeOperation(operationArgs);
  }

  throw Object.assign(new Error(`Unsupported standalone trigger tool "${cleanName}".`), { code: 'CAPABILITY_UNSUPPORTED' });
}

export function createTriggerEngine({
  store,
  gateway = null,
  getGateway = null,
  scheduler = null,
  getScheduler = null,
  updater = null,
  getUpdater = null,
  settings = null,
  getSettings = null,
  workspace = null,
  home = null,
  repoRoot = process.cwd(),
  capabilities = [],
  getCapabilities = null,
  hardware = null,
  logger = null,
  onAgentAction = null
} = {}) {
  const hw = hardware || getDefaultHardwareCoordinator();
  const inFlight = new Set();
  let closed = false;

  const resolveGateway = () => (typeof getGateway === 'function' ? getGateway() : gateway);
  const resolveScheduler = () => (typeof getScheduler === 'function' ? getScheduler() : scheduler);
  const resolveUpdater = () => (typeof getUpdater === 'function' ? getUpdater() : updater);
  const resolveSettings = () => (typeof getSettings === 'function' ? getSettings() : settings);
  const resolveCapabilities = () => (typeof getCapabilities === 'function' ? getCapabilities() : capabilities) || [];

  const getOwnerActorSet = () => {
    const ownerNumbers = store?.getSetting?.('whatsapp.allowedNumbers') || [];
    return new Set([
      'local-owner',
      ...ownerNumbers.map(number => `whatsapp:${String(number).replace(/^\+/, '')}`)
    ]);
  };

  const hasMatchingTrigger = ({ message = null, event = null } = {}) => {
    if (closed || !store?.listWhatsAppTriggers) return false;
    const normalized = normalizeTriggerEvent({ message, inboundEvent: event });
    if (!normalized.id || normalized.fromSelf || !normalized.chatId) return false;
    const ownerActors = getOwnerActorSet();
    const candidates = store.listWhatsAppTriggers({
      conversationId: normalized.chatId,
      includeGlobal: true,
      includeDisabled: false
    });
    for (let i = 0; i < candidates.length; i += 1) {
      const trigger = candidates[i];
      if (!ownerActors.has(trigger.ownerActorId)) continue;
      if (triggerMatches(trigger, normalized)) return true;
    }
    return false;
  };

  const evaluateAndClaim = ({ message = null, event = null } = {}) => {
    const normalized = normalizeTriggerEvent({ message, inboundEvent: event });
    if (!normalized.id || normalized.fromSelf || !normalized.chatId) {
      return { normalized, claimedTriggers: [], bypassedAgent: false };
    }
    const ownerActors = getOwnerActorSet();
    const triggers = store.listWhatsAppTriggers({
      conversationId: normalized.chatId,
      includeGlobal: true,
      includeDisabled: false
    });
    const claimKey = `${String(normalized.chatId).slice(0, 80)}:${String(normalized.id).slice(0, 95)}`;
    const claimedTriggers = [];
    for (let i = 0; i < triggers.length; i += 1) {
      const trigger = triggers[i];
      if (!ownerActors.has(trigger.ownerActorId)) continue;
      if (!triggerMatches(trigger, normalized)) continue;
      if (!store.claimWhatsAppTriggerEvent(trigger.id, claimKey)) continue;
      claimedTriggers.push(trigger);
    }
    const bypassedAgent = claimedTriggers.some(t => Boolean(t.bypassAgent));
    return { normalized, claimedTriggers, bypassedAgent };
  };

  const run = ({ message = null, event = null } = {}) => {
    if (closed) return Promise.resolve({ matched: [], bypassedAgent: false });
    const execPromise = (async () => {
      const { normalized, claimedTriggers, bypassedAgent } = evaluateAndClaim({ message, event });
      if (!claimedTriggers.length) return { matched: [], bypassedAgent: false };

      const matched = claimedTriggers.map(t => t.name);
      const currentGateway = resolveGateway();
      const currentScheduler = resolveScheduler();
      const currentUpdater = resolveUpdater();
      const currentSettings = resolveSettings();
      const currentCaps = resolveCapabilities();

      const runSingleAction = async (trigger, originalAction) => {
        const action = resolveTriggerTemplates(originalAction, { ...normalized, messageId: normalized.id });
        try {
          if (action?.type === 'send_text' && typeof action.text === 'string') {
            const guarded = guardOutboundText(action.text);
            if (!guarded.ok) {
              logger?.warn?.('TRIGGER', 'Blocked unsafe outbound trigger text', { trigger: trigger.name, reason: guarded.reason });
              return;
            }
            action.text = guarded.text;
          }
          const direct = await executeDirectWhatsAppTriggerAction({
            action,
            trigger,
            normalizedEvent: normalized,
            store,
            gateway: currentGateway,
            scheduler: currentScheduler,
            updater: currentUpdater,
            settings: currentSettings,
            logger,
            workspace,
            home,
            repoRoot,
            capabilities: currentCaps,
            executeTool: (toolName, toolArgs, opts) => executeStandaloneTriggerTool(toolName, toolArgs, {
              ...opts,
              hardware: hw
            }),
            deterministicStepCheck: (toolName, toolArgs, ctx) => deterministicTriggerCheck(toolName, toolArgs, {
              actorId: ctx?.actorId || trigger.ownerActorId,
              actorRole: ctx?.actorRole || 'owner',
              conversationId: ctx?.conversationId || normalized.chatId,
              gateway: currentGateway
            })
          });
          if (!direct.handled && (action?.type === 'agent' || action?.type === 'create_task')) {
            if (typeof onAgentAction === 'function') {
              await onAgentAction({ trigger, action, normalized, event, message });
            } else {
              logger?.warn?.('TRIGGER', 'Trigger action requested agent escalation, but triggers are running standalone without an agent handler', {
                trigger: trigger.name,
                action: action.type
              });
            }
          }
        } catch (error) {
          logger?.warn?.('TRIGGER', 'Standalone WhatsApp trigger action failed', {
            trigger: trigger.name,
            action: action?.type,
            error: error?.message
          });
        }
      };

      const actionLaneFor = action => {
        const rawType = String(action?.type || '').toLowerCase();
        if (rawType === 'send_media') return 'disk';
        if (rawType === 'tool' || rawType === 'quick_action') {
          return inferHardwareLane(action.tool || 'quick_action', action.arguments || action) === 'disk'
            ? 'disk'
            : 'triggers';
        }
        return 'triggers';
      };

      await hw.runParallelSettled(
        claimedTriggers,
        async trigger => {
          const actions = Array.isArray(trigger.actions) ? trigger.actions : [];
          if (!actions.length) return;
          const forceSequential = Boolean(trigger.sequential || actions.some(a => a?.sequential));
          if (forceSequential || actions.length === 1) {
            for (const action of actions) await runSingleAction(trigger, action);
          } else {
            await hw.runParallelSettled(
              actions,
              action => runSingleAction(trigger, action),
              { laneForItem: action => actionLaneFor(action) }
            );
          }
        },
        { lane: 'triggers' }
      );

      if (matched.length) {
        logger?.route?.('WhatsApp triggers matched (standalone)', { chat: normalized.chatId, triggers: matched, bypassedAgent });
      }
      return { matched, bypassedAgent };
    })().finally(() => {
      inFlight.delete(execPromise);
    });

    inFlight.add(execPromise);
    return execPromise;
  };

  const close = async ({ timeoutMs = 1500 } = {}) => {
    closed = true;
    if (inFlight.size === 0) return;
    let timer = null;
    await Promise.race([
      Promise.allSettled([...inFlight]),
      new Promise(resolve => {
        timer = setTimeout(resolve, Math.max(50, timeoutMs));
        timer.unref?.();
      })
    ]);
    if (timer) clearTimeout(timer);
  };

  return {
    hasMatchingTrigger,
    run,
    inFlightCount: () => inFlight.size,
    close
  };
}
