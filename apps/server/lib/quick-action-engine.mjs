import { randomUUID } from 'node:crypto';
import {
  parseBotLaunchCommand,
  runQuickAction,
  QuickActionError
} from '../../agent/quick-actions.mjs';
import { formatQuickActionSummary } from '../../agent/fast-dispatch.mjs';
import {
  checkStandaloneDestinationPolicy,
  deterministicStandaloneToolCheck,
  evaluateStandaloneInboundPolicy,
  executeStandaloneBotTool,
  standaloneAllowedToolsForRole
} from './standalone-tools.mjs';
import { getDefaultHardwareCoordinator, inferHardwareLane } from './hardware-parallel.mjs';
import { DEFAULT_CHAT_ACCESS, validateChatAccess } from './settings.mjs';

const DIRECT_CHAT_DELIVERY_OPS = new Set([
  'send_text',
  'send_media',
  'send_file',
  'send_poll',
  'send_location',
  'forward_message',
  'send_vcard',
  'send_event',
  'send_link_preview',
  'send_call_button',
  'react',
  'edit_message',
  'delete_message',
  'pin_message',
  'star_message',
  'sticker_react'
]);

export function createQuickActionEngine({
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
  sendReply = null
} = {}) {
  const hw = hardware || getDefaultHardwareCoordinator();
  const inFlight = new Set();
  let closed = false;

  const resolveGateway = () => (typeof getGateway === 'function' ? getGateway() : gateway);
  const resolveScheduler = () => (typeof getScheduler === 'function' ? getScheduler() : scheduler);
  const resolveUpdater = () => (typeof getUpdater === 'function' ? getUpdater() : updater);
  const resolveSettings = () => (typeof getSettings === 'function' ? getSettings() : settings);
  const resolveCapabilities = () => (typeof getCapabilities === 'function' ? getCapabilities() : capabilities) || [];

  const match = text => parseBotLaunchCommand(text, workspace);

  const run = ({
    message = null,
    text = null,
    auth = null,
    senderNumber = null,
    senderName = null,
    quotedMessageId = null,
    sendReply: overrideSendReply = null,
    allowAcceptedInbound = false
  } = {}) => {
    if (closed) return Promise.resolve({ matched: false, ok: false, skipped: true });
    const rawText = typeof text === 'string' ? text : String(message?.text || '');
    const launch = parseBotLaunchCommand(rawText, workspace);
    if (!launch?.matched) {
      return Promise.resolve({ matched: false, ok: false });
    }

    const lane = inferHardwareLane('quick_action', launch) === 'disk' ? 'disk' : 'triggers';
    const work = (async () => {
      const release = await hw.acquire(lane);
      try {
        const startedAt = Date.now();
        const currentGateway = resolveGateway();
        const currentScheduler = resolveScheduler();
        const currentUpdater = resolveUpdater();
        const currentSettings = resolveSettings();
        const currentCaps = resolveCapabilities();
        const activeSendReply = typeof overrideSendReply === 'function' ? overrideSendReply : sendReply;

        const chatId = message?.chatId || 'local-dashboard';
        const triggerMessageId = message?.messageId || null;
        const effectiveQuotedId = quotedMessageId || message?.meta?.quotedMessageId || null;

        const inboundPolicy = evaluateStandaloneInboundPolicy({
          store,
          message,
          text: rawText,
          senderNumber,
          chatId,
          actorId: message?.senderJid || senderNumber || null,
          auth
        });
        if (!inboundPolicy.allowed || inboundPolicy.filtered) {
          logger?.route?.('Skipped standalone quick action due to chat policy', {
            chat: chatId,
            command: launch.command,
            source: inboundPolicy.source,
            reason: inboundPolicy.reason
          });
          return {
            matched: true,
            standalone: true,
            command: launch.command,
            slug: launch.slug,
            ok: false,
            skipped: true,
            filteredByPolicy: true,
            policySource: inboundPolicy.source,
            reason: inboundPolicy.reason,
            errorCode: 'CHAT_POLICY_FILTERED',
            durationMs: Date.now() - startedAt,
            replySent: false
          };
        }

        const effectiveAuth = inboundPolicy.auth || auth || { allowed: true, role: 'owner', isOwner: true };
        const actorRole = effectiveAuth.role || 'owner';
        const isOwnerRole = ['owner', 'local-owner'].includes(actorRole);
        const actorId = message?.senderJid || senderNumber
          ? `whatsapp:${senderNumber || message?.senderJid}`
          : 'local-owner';
        const ownerNumbers = store?.getSetting?.('whatsapp.allowedNumbers') || [];
        const memoryLinkOwnerActorId = isOwnerRole
          ? actorId
          : (ownerNumbers[0] ? `whatsapp:${ownerNumbers[0]}` : actorId);

        const chatAccess = validateChatAccess(store?.getSetting?.('whatsapp.chatAccess') || DEFAULT_CHAT_ACCESS);
        const nonOwnerTools = chatAccess.nonOwnerTools || DEFAULT_CHAT_ACCESS.nonOwnerTools;
        const allowedTools = standaloneAllowedToolsForRole(actorRole, { nonOwnerTools });

        const checkSourceDestinationPolicy = () => {
          if (allowAcceptedInbound || !store || chatId === 'local-dashboard') {
            return { allowed: true };
          }
          return checkStandaloneDestinationPolicy({
            store,
            targetJid: chatId,
            sourceChatId: chatId,
            actorId,
            actorRole,
            gateway: currentGateway
          });
        };

        const enforceLiveDestinationPolicy = () => {
          const destCheck = checkSourceDestinationPolicy();
          if (!destCheck.allowed) {
            throw Object.assign(new Error(destCheck.feedback || 'This chat is blocked by current owner policy.'), {
              code: destCheck.code || 'CHAT_POLICY_BLOCKED'
            });
          }
        };

        const recordAssistantTranscript = (content, msgId = null, extraMeta = {}) => {
          if (!store?.addConversationMessage || typeof content !== 'string' || !content.trim()) return;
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
                source: 'quick_action',
                command: launch.command,
                slug: launch.slug,
                ...extraMeta
              },
              messageId: msgId || null
            });
          } catch {}
        };

        const recordQuickActionEvent = ({ ok, durationMs = 0, stepCount = 0, tools = [], errorCode = null, summaryText = '' } = {}) => {
          if (!store?.recordWhatsAppEvent) return;
          try {
            store.recordWhatsAppEvent({
              eventId: `qa:${chatId}:${triggerMessageId || randomUUID().slice(0, 8)}:${Date.now()}`,
              direction: 'outbound',
              event: 'quick_action.executed',
              socketEvent: 'quick_action',
              protocolType: 'standalone_quick_action',
              operation: launch.command,
              action: ok ? 'succeeded' : 'failed',
              subject: launch.slug,
              chatId,
              actorName: senderName || 'EMMA',
              summary: `Standalone quick action ${launch.command} ${ok ? 'succeeded' : `failed (${errorCode || 'ERROR'})`} (${stepCount} steps, ${durationMs}ms)`,
              messageId: triggerMessageId,
              fromSelf: true,
              handled: true,
              actionable: false,
              data: {
                standalone: true,
                command: launch.command,
                slug: launch.slug,
                params: launch.params || {},
                actorId,
                actorRole,
                durationMs,
                ok: Boolean(ok),
                stepCount,
                tools,
                ...(errorCode ? { errorCode } : {}),
                ...(summaryText ? { replyPreview: summaryText.slice(0, 240) } : {})
              }
            });
          } catch {}
        };

        const directChatDeliveries = [];
        const trackedMentions = new Set();

        const stepRunner = async (stepTool, stepArgs, stepMeta = {}) => {
          enforceLiveDestinationPolicy();
          if (!allowedTools.has(stepTool)) {
            throw Object.assign(new Error(`Tool "${stepTool}" is not allowed for sender role (${actorRole}).`), {
              code: 'ACCESS_DENIED'
            });
          }
          const guard = deterministicStandaloneToolCheck(stepTool, stepArgs, {
            store,
            actorId,
            actorRole,
            conversationId: chatId,
            gateway: currentGateway,
            triggerMode: false,
            nonOwnerTools
          });
          if (guard.action !== 'proceed') {
            throw Object.assign(new Error(guard.feedback || guard.reason || 'Blocked by standalone safety policy.'), {
              code: guard.code || 'ACTION_RETHINK_BLOCKED'
            });
          }
          const stepRes = await executeStandaloneBotTool(stepTool, stepArgs, {
            workspace,
            store,
            taskId: null,
            actorId,
            actorRole,
            conversationId: chatId,
            memoryLinkOwnerActorId,
            gateway: currentGateway,
            scheduler: currentScheduler,
            updater: currentUpdater,
            settings: currentSettings,
            logger,
            repoRoot,
            home,
            env: stepMeta?.env || process.env,
            triggerMessageId,
            quotedMessageId: effectiveQuotedId,
            capabilities: currentCaps,
            hardware: hw,
            triggerMode: false
          });

          if (Array.isArray(stepArgs?.mentions)) {
            stepArgs.mentions.forEach(m => trackedMentions.add(m));
          }
          if (stepTool === 'whatsapp_operation' && DIRECT_CHAT_DELIVERY_OPS.has(String(stepArgs?.operation || '')) && stepRes?.ok !== false) {
            const targetJid = stepArgs?.jid || stepRes?.jid || stepRes?.chatId || chatId;
            if (targetJid === chatId) {
              directChatDeliveries.push({
                operation: stepArgs.operation,
                messageId: stepRes?.messageId || null,
                text: stepArgs?.text || stepArgs?.caption || ''
              });
              const recordedText = stepArgs?.text
                || stepArgs?.caption
                || (stepArgs.operation === 'send_media' || stepArgs.operation === 'send_file'
                  ? `[Sent ${stepArgs.mediaType || stepArgs.kind || 'media'} via ${launch.command}]`
                  : '');
              if (recordedText) {
                recordAssistantTranscript(recordedText, stepRes?.messageId || null, {
                  operation: stepArgs.operation,
                  ...(stepRes?.outboundEvent ? { outboundEvent: stepRes.outboundEvent } : {})
                });
              }
            }
          } else if (stepTool === 'manage_sticker_packs' && stepArgs?.action === 'send' && stepRes?.ok !== false) {
            directChatDeliveries.push({
              operation: 'send_media',
              messageId: stepRes?.messageId || null,
              text: stepArgs?.caption || ''
            });
            recordAssistantTranscript(
              stepArgs?.caption || `[Sent ${stepRes?.item?.kind || 'sticker'} via ${launch.command}]`,
              stepRes?.messageId || null,
              { operation: 'manage_sticker_packs.send' }
            );
          }

          return stepRes;
        };

        try {
          enforceLiveDestinationPolicy();
          if (!allowedTools.has('quick_action')) {
            throw Object.assign(new Error('Quick actions are not enabled for this sender.'), { code: 'ACCESS_DENIED' });
          }

          const qaResult = await runQuickAction({
            nameOrCommand: launch.command,
            params: launch.params || {},
            rawInput: rawText,
            workspace,
            store,
            taskId: null,
            actorId,
            actorRole,
            conversationId: chatId,
            idempotencyKey: triggerMessageId ? `wa-qa:${chatId}:${triggerMessageId}:${launch.slug}` : null,
            runtimeContext: {
              chatId,
              actorId,
              actorRole,
              triggerMessageId: triggerMessageId || '',
              quotedMessageId: effectiveQuotedId || '',
              senderJid: message?.senderJid || '',
              senderNumber: senderNumber || '',
              actorName: senderName || '',
              text: rawText
            },
            executeStep: stepRunner,
            hardware: hw
          });

          const stepTools = (qaResult?.steps || []).map(s => s.tool);
          const durationMs = qaResult?.durationMs ?? (Date.now() - startedAt);
          const summary = formatQuickActionSummary(qaResult.command || launch.command, qaResult);
          const normSummary = summary.trim().toLowerCase().replace(/\s+/g, ' ');
          const sentNorms = directChatDeliveries
            .map(d => String(d.text || '').trim().toLowerCase().replace(/\s+/g, ' '))
            .filter(Boolean);

          const needsReplyMessage = chatId !== 'local-dashboard'
            && typeof activeSendReply === 'function'
            && (!qaResult?.ok || (directChatDeliveries.length === 0 && !sentNorms.includes(normSummary)))
            && checkSourceDestinationPolicy().allowed;

          let replyResult = null;
          if (needsReplyMessage) {
            replyResult = await activeSendReply(chatId, summary, `qa-${launch.slug}-${Date.now()}`, {
              mentions: [...trackedMentions],
              quotedMessageId: triggerMessageId || null,
              dedupeKey: triggerMessageId ? `${chatId}:${triggerMessageId}:quick_action:${launch.slug}` : null,
              inboundMessageId: triggerMessageId,
              kind: 'quick_action',
              allowAcceptedInbound
            });
            if (replyResult?.ok) {
              recordAssistantTranscript(replyResult.text || summary, replyResult.messageId || null, {
                ...(replyResult.outboundEvent ? { outboundEvent: replyResult.outboundEvent } : {})
              });
            }
          }

          recordQuickActionEvent({
            ok: Boolean(qaResult?.ok),
            durationMs,
            stepCount: Array.isArray(qaResult?.steps) ? qaResult.steps.length : 0,
            tools: stepTools,
            summaryText: needsReplyMessage ? summary : (directChatDeliveries[0]?.text || '')
          });

          logger?.route?.('Executed standalone WhatsApp quick action', {
            chat: chatId,
            command: launch.command,
            actorRole,
            ok: Boolean(qaResult?.ok),
            ms: durationMs
          });

          return {
            matched: true,
            standalone: true,
            command: launch.command,
            slug: launch.slug,
            ok: Boolean(qaResult?.ok),
            durationMs,
            result: qaResult,
            replySent: Boolean(replyResult?.ok || directChatDeliveries.length > 0)
          };
        } catch (rawError) {
          const durationMs = Date.now() - startedAt;
          const error = rawError instanceof QuickActionError
            ? Object.assign(new Error(rawError.message), { code: rawError.code, details: rawError.details })
            : rawError;
          const code = error?.code || 'QUICK_ACTION_FAILED';
          const failText = code === 'ACCESS_DENIED' || code === 'CHAT_POLICY_BLOCKED' || code === 'WHATSAPP_NOT_PAIRED' || code === 'QUICK_ACTION_PARAMS_MISSING'
            ? `Could not run ${launch.command}: ${error.message}`
            : formatQuickActionSummary(launch.command, { ok: false, steps: [] });

          let failReply = null;
          if (chatId !== 'local-dashboard' && typeof activeSendReply === 'function' && checkSourceDestinationPolicy().allowed) {
            failReply = await activeSendReply(chatId, failText, `qa-err-${launch.slug}-${Date.now()}`, {
              quotedMessageId: triggerMessageId || null,
              dedupeKey: triggerMessageId ? `${chatId}:${triggerMessageId}:quick_action:fail:${launch.slug}` : null,
              inboundMessageId: triggerMessageId,
              kind: 'quick_action_error',
              allowAcceptedInbound
            }).catch(() => null);
            if (failReply?.ok) {
              recordAssistantTranscript(failReply.text || failText, failReply.messageId || null, { errorCode: code });
            }
          }

          recordQuickActionEvent({
            ok: false,
            durationMs,
            errorCode: code,
            summaryText: failText
          });

          logger?.warn?.('ROUTE', 'Standalone quick action failed', {
            chat: chatId,
            command: launch.command,
            code,
            error: error?.message
          });

          return {
            matched: true,
            standalone: true,
            command: launch.command,
            slug: launch.slug,
            ok: false,
            errorCode: code,
            error: error?.message || 'Quick action failed',
            durationMs,
            replySent: Boolean(failReply?.ok)
          };
        }
      } finally {
        release();
      }
    })().finally(() => {
      inFlight.delete(work);
    });

    inFlight.add(work);
    return work;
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
    match,
    run,
    inFlightCount: () => inFlight.size,
    close
  };
}
