import { randomUUID } from 'node:crypto';
import { normalizeTriggerEvent, triggerMatches, resolveTriggerTemplates } from './whatsapp-triggers.mjs';
import { executeDirectWhatsAppTriggerAction } from '../../agent/fast-dispatch.mjs';
import { guardOutboundText, resolveWhatsappTargetJid } from '../../agent/outbound-guard.mjs';
import {
  checkStandaloneDestinationPolicy,
  deterministicStandaloneToolCheck,
  evaluateStandaloneInboundPolicy,
  executeStandaloneBotTool,
  isReadModeOnlyFilter,
  normalizeStandaloneJid
} from './standalone-tools.mjs';
import { getDefaultHardwareCoordinator, inferHardwareLane } from './hardware-parallel.mjs';

export function deterministicTriggerCheck(toolName, toolArgs = {}, { store = null, actorId = null, actorRole = 'owner', conversationId = null, gateway = null } = {}) {
  return deterministicStandaloneToolCheck(toolName, toolArgs, {
    store,
    actorId,
    actorRole,
    conversationId,
    gateway,
    triggerMode: true
  });
}

export async function executeStandaloneTriggerTool(name, rawArgs = {}, ctx = {}) {
  return executeStandaloneBotTool(name, rawArgs, {
    ...ctx,
    triggerMode: true
  });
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
  logger = null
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
    const policyDecision = evaluateStandaloneInboundPolicy({
      store,
      message,
      event,
      text: normalized.text,
      senderNumber: normalized.actorNumber,
      chatId: normalized.chatId,
      actorId: normalized.actorJid
    });
    const readModeBypassOnly = isReadModeOnlyFilter(policyDecision);
    if (!policyDecision.allowed || (policyDecision.filtered && !readModeBypassOnly)) return false;
    const ownerActors = getOwnerActorSet();
    const candidates = store.listWhatsAppTriggers({
      conversationId: normalized.chatId,
      includeGlobal: true,
      includeDisabled: false
    });
    for (let i = 0; i < candidates.length; i += 1) {
      const trigger = candidates[i];
      if (!ownerActors.has(trigger.ownerActorId)) continue;
      if (readModeBypassOnly && !trigger.bypassReadMode) continue;
      if (triggerMatches(trigger, normalized)) return true;
    }
    return false;
  };

  const evaluateAndClaim = ({ message = null, event = null } = {}) => {
    const normalized = normalizeTriggerEvent({ message, inboundEvent: event });
    if (!normalized.id || normalized.fromSelf || !normalized.chatId) {
      return { normalized, claimedTriggers: [], bypassedAgent: false };
    }
    const policyDecision = evaluateStandaloneInboundPolicy({
      store,
      message,
      event,
      text: normalized.text,
      senderNumber: normalized.actorNumber,
      chatId: normalized.chatId,
      actorId: normalized.actorJid
    });
    const readModeBypassOnly = isReadModeOnlyFilter(policyDecision);
    if (!policyDecision.allowed || (policyDecision.filtered && !readModeBypassOnly)) {
      return {
        normalized,
        claimedTriggers: [],
        bypassedAgent: false,
        policyBlocked: true,
        policyReason: policyDecision.reason,
        policySource: policyDecision.source
      };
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
      if (readModeBypassOnly && !trigger.bypassReadMode) continue;
      if (!triggerMatches(trigger, normalized)) continue;
      if (!store.claimWhatsAppTriggerEvent(trigger.id, claimKey)) continue;
      claimedTriggers.push(trigger);
    }
    const bypassedAgent = claimedTriggers.some(t => Boolean(t.bypassAgent));
    return { normalized, claimedTriggers, bypassedAgent, ...(readModeBypassOnly ? { readModeBypassOnly: true } : {}) };
  };

  const recordTriggerTranscript = ({ chatId, content, messageId = null, trigger, actionType }) => {
    if (!store?.addConversationMessage || !chatId || typeof content !== 'string' || !content.trim()) return;
    try {
      store.addConversationMessage({
        conversationId: chatId,
        senderId: 'emma',
        senderName: 'EMMA',
        senderRole: 'assistant',
        role: 'assistant',
        content: content.trim(),
        metadata: {
          standalone: true,
          source: 'whatsapp_trigger',
          triggerId: trigger.id,
          triggerName: trigger.name,
          actionType
        },
        messageId: messageId || null
      });
    } catch {}
  };

  const recordTriggerExecutionEvent = ({ trigger, normalized, actionOutcomes = [], ok = true }) => {
    if (!store?.recordWhatsAppEvent || !normalized?.chatId) return;
    try {
      store.recordWhatsAppEvent({
        eventId: `trig:${trigger.id}:${normalized.id || randomUUID().slice(0, 8)}:${Date.now()}`,
        direction: 'outbound',
        event: 'trigger.executed',
        socketEvent: 'whatsapp_trigger',
        protocolType: 'standalone_trigger',
        operation: 'trigger',
        action: trigger.name,
        subject: trigger.eventType || '*',
        chatId: normalized.chatId,
        actorName: 'EMMA (Trigger)',
        summary: `Standalone trigger "${trigger.name}" executed (${actionOutcomes.filter(a => a.ok).length}/${actionOutcomes.length} action(s))`,
        messageId: normalized.id || null,
        fromSelf: true,
        handled: true,
        actionable: false,
        data: {
          standalone: true,
          triggerId: trigger.id,
          triggerName: trigger.name,
          scope: trigger.scope,
          bypassAgent: Boolean(trigger.bypassAgent),
          ok: Boolean(ok),
          actions: actionOutcomes
        }
      });
    } catch {}
  };

  const run = ({ message = null, event = null } = {}) => {
    if (closed) return Promise.resolve({ matched: [], bypassedAgent: false });
    const execPromise = (async () => {
      const { normalized, claimedTriggers, bypassedAgent, policyBlocked, policyReason, policySource } = evaluateAndClaim({ message, event });
      if (!claimedTriggers.length) {
        return {
          matched: [],
          bypassedAgent: false,
          ...(policyBlocked ? { policyBlocked: true, policyReason, policySource } : {})
        };
      }

      const matched = claimedTriggers.map(t => t.name);
      const currentGateway = resolveGateway();
      const currentScheduler = resolveScheduler();
      const currentUpdater = resolveUpdater();
      const currentSettings = resolveSettings();
      const currentCaps = resolveCapabilities();

      const runSingleAction = async (trigger, originalAction) => {
        const action = resolveTriggerTemplates(originalAction, { ...normalized, messageId: normalized.id });
        const rawType = String(action?.type || '').trim().toLowerCase();
        if (rawType === 'agent' || rawType === 'create_task') {
          logger?.warn?.('TRIGGER', 'Ignored agent/create_task trigger action because triggers run strictly standalone without AgentRuntime', {
            trigger: trigger.name,
            action: rawType
          });
          return { type: rawType, ok: false, skipped: true, reason: 'standalone_triggers_no_agent_loop' };
        }
        try {
          if (rawType === 'send_text' && typeof action.text === 'string') {
            const guarded = guardOutboundText(action.text);
            if (!guarded.ok) {
              logger?.warn?.('TRIGGER', 'Blocked unsafe outbound trigger text', { trigger: trigger.name, reason: guarded.reason });
              return { type: rawType, ok: false, blocked: true, reason: guarded.reason || 'outbound_guard' };
            }
            action.text = guarded.text;
          }

          const rawTargetJid = rawType === 'tool' && String(action.tool || '').trim() === 'whatsapp_operation'
            ? (resolveWhatsappTargetJid(action.arguments?.operation, action.arguments) || normalized.chatId)
            : rawType === 'tool'
              ? (action.arguments?.target || action.arguments?.targetJid || action.arguments?.jid || action.arguments?.to || action.arguments?.chatId || normalized.chatId)
              : rawType === 'operation'
                ? (resolveWhatsappTargetJid(action.operation, action) || normalized.chatId)
                : (action.jid || action.target || action.targetJid || normalized.chatId);
          const isWhatsAppTriggerAction = rawType === 'send_text'
            || rawType === 'send_media'
            || rawType === 'operation'
            || (rawType === 'quick_action' && Boolean(action.replyResult || action.jid))
            || (rawType === 'tool' && ['whatsapp_operation', 'manage_sticker_packs'].includes(String(action.tool || '').trim()));
          if (store && isWhatsAppTriggerAction) {
            const destCheck = checkStandaloneDestinationPolicy({
              store,
              targetJid: rawTargetJid,
              sourceChatId: normalized.chatId,
              actorId: trigger.ownerActorId || 'local-owner',
              actorRole: 'owner',
              gateway: currentGateway
            });
            if (!destCheck.allowed) {
              logger?.warn?.('TRIGGER', 'Blocked trigger action by chatting policy', {
                trigger: trigger.name,
                action: rawType,
                target: rawTargetJid,
                reason: destCheck.reason
              });
              return { type: rawType, ok: false, blockedByPolicy: true, reason: destCheck.reason };
            }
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
            executeTool: (toolName, toolArgs, opts) => executeStandaloneBotTool(toolName, toolArgs, {
              ...opts,
              hardware: hw,
              triggerMode: true
            }),
            deterministicStepCheck: (toolName, toolArgs, ctx) => deterministicStandaloneToolCheck(toolName, toolArgs, {
              store,
              actorId: ctx?.actorId || trigger.ownerActorId || 'local-owner',
              actorRole: ctx?.actorRole || 'owner',
              conversationId: ctx?.conversationId || normalized.chatId,
              gateway: currentGateway,
              triggerMode: true
            })
          });

          if (direct?.handled) {
            if (rawType === 'send_text' && action.text) {
              recordTriggerTranscript({
                chatId: normalizeStandaloneJid(action.jid, normalized.chatId, currentGateway) || normalized.chatId,
                content: action.text,
                messageId: direct?.result?.messageId || null,
                trigger,
                actionType: 'send_text'
              });
            } else if (rawType === 'send_media') {
              recordTriggerTranscript({
                chatId: normalizeStandaloneJid(action.jid, normalized.chatId, currentGateway) || normalized.chatId,
                content: action.caption || `[Sent ${action.mediaType || action.kind || 'media'} via trigger "${trigger.name}"]`,
                messageId: direct?.result?.messageId || null,
                trigger,
                actionType: 'send_media'
              });
            } else if ((rawType === 'tool' && action.tool === 'whatsapp_operation') || rawType === 'operation') {
              const opArgs = rawType === 'operation' ? action : (action.arguments || {});
              const opName = String(opArgs?.operation || '');
              const trackedOps = new Set(['send_text', 'send_media', 'send_file', 'send_poll', 'vote_poll', 'sendMessage', 'relayMessage', 'raw_send', 'raw_relay']);
              if (trackedOps.has(opName)) {
                const resolvedRawTarget = resolveWhatsappTargetJid(opName, opArgs);
                const targetChat = normalizeStandaloneJid(resolvedRawTarget, normalized.chatId, currentGateway) || normalized.chatId;
                const payloadObj = Array.isArray(opArgs.socketArgs)
                  ? opArgs.socketArgs[1]
                  : (opArgs.content || opArgs.message || opArgs.payload || null);
                const rawPreview = (payloadObj && typeof payloadObj === 'object')
                  ? (payloadObj.text || payloadObj.caption || payloadObj.poll?.name || '')
                  : '';
                const sentContent = opArgs.text || opArgs.caption || opArgs.question || rawPreview
                  || `[Sent ${opArgs.mediaType || opName} via trigger "${trigger.name}"]`;
                recordTriggerTranscript({
                  chatId: targetChat,
                  content: String(sentContent),
                  messageId: direct?.result?.messageId || direct?.result?.key?.id || null,
                  trigger,
                  actionType: rawType
                });
              }
            }
            return { type: rawType, ok: true, ...(action.tool ? { tool: action.tool } : {}), ...(action.operation ? { operation: action.operation } : {}) };
          }

          return { type: rawType, ok: false, handled: false };
        } catch (error) {
          logger?.warn?.('TRIGGER', 'Standalone WhatsApp trigger action failed', {
            trigger: trigger.name,
            action: action?.type,
            error: error?.message
          });
          return { type: rawType, ok: false, errorCode: error?.code || 'TRIGGER_ACTION_FAILED', error: error?.message };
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
          if (!actions.length) {
            recordTriggerExecutionEvent({ trigger, normalized, actionOutcomes: [], ok: true });
            return;
          }
          const forceSequential = Boolean(trigger.sequential || actions.some(a => a?.sequential));
          let outcomes;
          if (forceSequential || actions.length === 1) {
            outcomes = [];
            for (const action of actions) {
              outcomes.push(await runSingleAction(trigger, action));
            }
          } else {
            const settled = await hw.runParallelSettled(
              actions,
              action => runSingleAction(trigger, action),
              { laneForItem: action => actionLaneFor(action) }
            );
            outcomes = settled.map(item => (item.status === 'fulfilled'
              ? item.value
              : { ok: false, error: item.reason?.message || 'Action error' }));
          }
          recordTriggerExecutionEvent({
            trigger,
            normalized,
            actionOutcomes: outcomes,
            ok: outcomes.every(item => item?.ok !== false)
          });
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
