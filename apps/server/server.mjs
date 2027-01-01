import { createServer as httpCreateServer } from 'node:http';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PairingCoordinator } from '../gateway/pairing.mjs';
import { BaileysAdapter } from '../gateway/baileys.mjs';
import { runWithNaturalTyping, runWithNaturalRecording } from '../gateway/anti-ban.mjs';
import { Store } from './lib/store.mjs';
import { createLogger } from './lib/logger.mjs';
import { redact, safeError, newSessionSecret, cookieValue, constantTimeEqual, isAllowedHost } from './lib/security.mjs';
import { recoverStoredSettings, validateSettings, DEFAULT_PAIRING_SETTINGS, validatePairingSettings, DEFAULT_CHAT_ACCESS, applyChatAccessPatch, listChatScenarioPresets, normalizeChannelJid, normalizeGroupJid, validateChatAccess } from './lib/settings.mjs';
import { SECRET_KEYS, secretStatuses, setSecret, unsetSecret } from './lib/env.mjs';
import { AgentRuntime, executeTool, explicitlyRequestsVoiceReply } from '../agent/engine.mjs';
import { TTSProvider } from '../agent/tts.mjs';
import { createModelProvider } from '../agent/llm-provider.mjs';
import { guardOutboundText, stripRedundantQuotedMention } from '../agent/outbound-guard.mjs';
import { ChatSelector, describeInboundMessageEvent, evaluateChatAccess, isChannelJid, isGroupJid, phoneNumberFromJid } from '../agent/chat-selector.mjs';
import { ScheduledTaskService } from './lib/scheduler.mjs';
import { SystemUpdater } from './lib/updater.mjs';
import { activateCapabilities } from './lib/capabilities.mjs';
import { createHardwareCoordinator } from './lib/hardware-parallel.mjs';
import { createWhatsAppEventRuntime } from './lib/wa-event-runtime.mjs';
import { createQuickActionEngine } from './lib/quick-action-engine.mjs';
import { evaluateStandaloneInboundPolicy, isReadModeOnlyFilter } from './lib/standalone-tools.mjs';
import { createReplyBreaker } from './lib/reply-breaker.mjs';
import { ApiTrafficRegulator } from './lib/api-rate-regulator.mjs';
import { createSandboxManager } from '../sandbox/manager.mjs';
import { createResourceManager } from '../resources/manager.mjs';
import { inspectInstalledBaileysPackage, listInstalledBaileysFiles, readInstalledBaileysFile } from '../agent/execution-orchestrator.mjs';

const TYPES = { '.html':'text/html; charset=utf-8','.css':'text/css; charset=utf-8','.js':'text/javascript; charset=utf-8','.json':'application/json; charset=utf-8','.svg':'image/svg+xml' };
const MAX_BODY = 16 * 1024;
const MAX_ALLOWED_NUMBERS = 50;

function limitText(value, max = 280) {
  const clean = String(value ?? '').replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, Math.max(0, max - 1))}…` : clean;
}

function resolveHomePath(value) {
  const home = resolve(process.env.HOME || '.');
  return resolve(String(value).replace(/^\$HOME(?=\/|$)/, home).replace(/^~(?=\/|$)/, home));
}

function chatAccessPolicy(store) {
  return validateChatAccess(store.getSetting('whatsapp.chatAccess') || DEFAULT_CHAT_ACCESS);
}

function pairingSettingsForStore(store) {
  const saved = store.getSetting('whatsapp.pairingSettings');
  if (saved) return validatePairingSettings(saved);
  const configuredBrowser = String(process.env.EMMA_WA_BROWSER || '').trim().toLowerCase();
  const deviceProfile = configuredBrowser === 'ubuntu' ? 'desktop' : configuredBrowser === 'android' ? 'android' : DEFAULT_PAIRING_SETTINGS.deviceProfile;
  return validatePairingSettings({ ...DEFAULT_PAIRING_SETTINGS, deviceProfile });
}

function isReplyDestination({ senderNumber, chatId }) {
  if (isGroupJid(chatId)) return true;
  if (typeof chatId !== 'string' || !/^[A-Za-z0-9._:-]+@(s\.whatsapp\.net|c\.us|lid)$/i.test(chatId)) return false;
  const chatNumber = phoneNumberFromJid(chatId);
  return !chatNumber || !senderNumber || chatNumber === senderNumber;
}

function hasProviderCredential(settings) {
  if (settings.provider === 'anthropic') return Boolean(process.env.ANTHROPIC_API_KEY);
  if (settings.provider === 'custom') return Boolean(process.env.CUSTOM_API_KEY);
  return Boolean(process.env.OPENAI_API_KEY);
}

function validateAllowedNumbers(input) {
  if (!Array.isArray(input) || input.length > MAX_ALLOWED_NUMBERS) throw new TypeError(`Provide up to ${MAX_ALLOWED_NUMBERS} WhatsApp phone numbers.`);
  const numbers = input.map(value => typeof value === 'string' ? value.trim() : '');
  if (numbers.some(value => !/^\+?[1-9]\d{7,14}$/.test(value))) throw new TypeError('Each allowed number must include its country code and contain 8–15 digits.');
  return [...new Set(numbers.map(value => value.replace(/^\+/, '')))];
}

function formatFailureDetails(d = {}) {
  d = d && typeof d === 'object' ? d : {};
  const parts = [];
  if (d.status) parts.push(`HTTP ${d.status}`);
  if (d.received) parts.push(`received "${d.received}"`);
  if (d.tool) parts.push(`tool ${d.tool}`);
  if (d.requiredRole) parts.push(`needs ${d.requiredRole} role (this chat: ${d.actorRole || 'unknown-user'})`);
  if (d.networkError) parts.push(`network error ${d.networkError}`);
  if (d.endpoint) parts.push(`URL ${d.endpoint}`);
  if (d.model) parts.push(`model ${d.model}`);
  if (d.timeoutMs) parts.push(`timeout ${d.timeoutMs} ms`);
  if (d.providerDetail && d.providerDetail !== 'no provider error detail was returned') parts.push(`provider said: ${d.providerDetail}`);
  else if (d.status) parts.push('provider sent no error text');
  return parts.join(' · ').slice(0, 500);
}

function agentFailureReply(errorCode, taskId, failureDetails = {}, failureMessage = '') {
  const details = {
    PROVIDER_NOT_CONFIGURED: 'No model provider API key is configured. Add the required key in the EMMA dashboard.',
    PROVIDER_ENDPOINT_NOT_CONFIGURED: 'The custom model provider endpoint is missing. Configure the endpoint in the EMMA dashboard.',
    PROVIDER_AUTH_FAILED: 'The model provider rejected the API key. Check the configured key and provider account.',
    PROVIDER_MODEL_UNAVAILABLE: 'The configured model is unavailable for this provider account. Use an ID returned by the provider’s own model list, not only the public catalog.',
    PROVIDER_ENDPOINT_OR_MODEL_NOT_FOUND: 'The configured provider route or model ID was not found. Check that the endpoint is the provider’s OpenAI-compatible /v1/chat/completions route and that the model ID exactly matches a model available to this API key.',
    PROVIDER_QUOTA_OR_PAYMENT: 'The model provider reported a quota or payment problem. Check the provider account and billing status.',
    PROVIDER_BAD_REQUEST: 'The model provider rejected the request. Check the selected model and endpoint settings.',
    WORKSPACE_SYMLINK_DENIED: 'That file path uses a symlink, which is not allowed inside the agent root.',
    COMMAND_INVALID: 'EMMA received an invalid or oversized command request and did not run it.',
    COMMAND_TIMEOUT_INVALID: 'The requested command timeout is outside the supported range.',
    WHATSAPP_JID_INVALID: 'EMMA could not tell which WhatsApp chat or contact to use. Say who to message, with a country-code number such as +2348012345678, or ask from inside the target chat.',
    CAPABILITY_UNSUPPORTED: 'The model asked for a tool or capability EMMA does not support. Try rephrasing the request.',
    WHATSAPP_OPERATION_UNSUPPORTED: 'That WhatsApp or Baileys operation is not supported or is blocked for safety.',
    MODEL_PROPOSAL_INVALID: 'The model returned a response EMMA could not use. Try again, or choose a different model.',
    PROVIDER_UNREACHABLE: 'EMMA could not connect to the model provider. Check the endpoint host, your internet connection and DNS.',
    PROVIDER_TIMEOUT: 'The model provider did not respond before the timeout. Check connectivity or increase the request timeout.',
    PROVIDER_TRANSIENT: 'The model provider is temporarily unavailable. Check its status and try again shortly.',
    MODEL_RESPONSE_INVALID: 'The model provider returned an unsupported response. Check the selected model and endpoint compatibility.',
    PROVIDER_RESPONSE_INVALID: 'EMMA could not read the model provider response. Check the endpoint and provider compatibility.',
    WHATSAPP_RATE_LIMITED: 'WhatsApp is rate-limiting this account for that operation. Wait a minute and ask again.',
    WHATSAPP_CONNECTION_CLOSED: 'The WhatsApp connection dropped while EMMA was working. It reconnects automatically; ask again in a moment.',
    SESSION_NOT_PAIRED: 'WhatsApp is not connected right now. Check the pairing state in the EMMA dashboard.',
    WHATSAPP_NOT_FOUND: 'WhatsApp could not find that chat, group or contact.',
    WHATSAPP_NOT_AUTHORIZED: 'WhatsApp refused the operation; the account probably lacks permission (for example, it is not an admin of that group).',
    GATEWAY_UNAVAILABLE: 'The WhatsApp gateway is not available.',
    TASK_INTERRUPTED: 'EMMA restarted before this request finished. Please send it again.',
    AGENT_LOOP_STUCK: 'EMMA kept repeating the same action without progress and stopped.',
    AGENT_BUDGET_EXCEEDED: 'EMMA hit the configured task budget limit before finishing.'
  }[errorCode] || `EMMA hit an error it has no friendly explanation for (${errorCode || 'UNKNOWN_ERROR'})${failureMessage ? `: ${String(failureMessage).slice(0, 240)}` : ''}.`;
  const facts = formatFailureDetails(failureDetails);
  return `I couldn't finish that. ${details}${facts ? ` Details: ${facts}.` : ''} Reference: ${String(taskId).slice(0, 8)}.`;
}

function send(res, code, body, headers = {}) {
  const data = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  res.writeHead(code, { 'content-type': typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8', 'content-length': data.length, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'permissions-policy': 'camera=(), microphone=(), geolocation=()', ...headers });
  res.end(data);
}

async function bodyJson(req, { maxBytes = MAX_BODY } = {}) {
  const parts = [];
  let size = 0;
  for await (const part of req) {
    size += part.length;
    if (size > maxBytes) throw Object.assign(new Error('Request body is too large.'), { status: 413, code: 'BODY_TOO_LARGE' });
    parts.push(part);
  }
  if (size === 0) return {};
  if (!String(req.headers['content-type'] || '').startsWith('application/json')) throw Object.assign(new Error('Expected application/json.'), { status: 415, code: 'CONTENT_TYPE_REQUIRED' });
  try { return JSON.parse(Buffer.concat(parts).toString('utf8')); }
  catch { throw Object.assign(new Error('Malformed JSON.'), { status: 400, code: 'INVALID_JSON' }); }
}

function getRequestOrigin(req) {
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const proto = forwardedProto || (req.socket.encrypted ? 'https' : (req.headers.origin === `https://${host}` ? 'https' : 'http'));
  return `${proto}://${host}`;
}

export async function createApp({ home, agentRoot = null, repoRoot = resolve('.'), publicDir = resolve('public'), host = '127.0.0.1', port = 3000, allowRemote = false, trustedHosts = [], dashboardToken = null, authRequired = true, adapter, agentProvider = null, reviewResponses = agentProvider ? false : 'smart', store: providedStore, chatSelector = null, updater: providedUpdater = null, hardware: providedHardware = null, sandbox: providedSandbox = null, resources: providedResources = null, onRestartRequested = null, logger = null, autoTaskAck = undefined, typingOptions = undefined, replyBreakerOptions = undefined } = {}) {
  const remote = !['127.0.0.1', '::1', 'localhost'].includes(host);
  if (remote && !allowRemote) throw new Error('Non-loopback bind refused. Set EMMA_ALLOW_REMOTE=1 only behind trusted authentication and TLS.');
  const actualHome = home || process.env.EMMA_HOME || resolve(process.env.HOME || '.', '.emma');
  const actualAgentRoot = resolveHomePath(agentRoot || process.env.EMMA_AGENT_ROOT || '~/emma');
  await mkdir(actualAgentRoot, { recursive: true, mode: 0o700 });
  const appLogger = logger || createLogger();
  const store = providedStore || await new Store(resolve(actualHome, 'data', 'emma.sqlite')).open();
  const hardware = providedHardware || createHardwareCoordinator({ paths: [actualHome, actualAgentRoot, repoRoot], logger: appLogger });
  await hardware.snapshot().catch(() => null);
  const sandbox = providedSandbox || createSandboxManager({ home: join(actualHome, 'sandbox'), repoRoot, logger: appLogger, hardware });
  await sandbox.init({ skipLiveProbes: process.env.EMMA_SANDBOX_SKIP_PROBES === '1' }).catch(err => {
    appLogger.warn('SANDBOX', 'Sandbox initialization degraded', { error: err?.message || String(err) });
  });
  let resources;
  const rateRegulator = new ApiTrafficRegulator({ store, logger: appLogger });
  const selector = chatSelector || new ChatSelector({ appLogger, store });
  const replyBreaker = createReplyBreaker(replyBreakerOptions);
  const updater = providedUpdater || new SystemUpdater({
    repoRoot,
    home: actualHome,
    store,
    logger: appLogger,
    onShutdownRequested: onRestartRequested
  });
  let agent;
  let scheduler;
  let selectedAdapter;
  let settings;
  let capabilityTools = [];
  const activeRepliesByChat = new Map();
  const currentGroupReplyAllowed = chatId => {
    if (isChannelJid(chatId)) {
      const policy = chatAccessPolicy(store);
      const channelJid = normalizeChannelJid(chatId) || chatId;
      if (policy.blockedChannelJids.includes(channelJid)) return { allowed: false, reason: 'channel_blocked' };
      if (policy.channelPolicy === 'disabled') return { allowed: false, reason: 'channels_disabled' };
      if (policy.channelPolicy === 'allowlist' && !policy.channelJids.includes(channelJid)) return { allowed: false, reason: 'channel_not_allowed' };
      return { allowed: true, reason: 'channel_allowed' };
    }
    if (!isGroupJid(chatId)) return { allowed: true, reason: 'not_group' };
    const policy = chatAccessPolicy(store);
    const groupJid = normalizeGroupJid(chatId) || chatId;
    if (policy.blockedGroupJids.includes(groupJid)) return { allowed: false, reason: 'group_blocked' };
    if (policy.groupPolicy === 'disabled') return { allowed: false, reason: 'groups_disabled' };
    if (policy.groupPolicy === 'allowlist' && !policy.groupJids.includes(groupJid)) return { allowed: false, reason: 'group_not_allowed' };
    return { allowed: true, reason: 'group_allowed' };
  };
  const sendSafeReply = async (chatId, text, correlationId, optionsOrMentions = []) => {
    const activeCount = activeRepliesByChat.get(chatId) || 0;
    activeRepliesByChat.set(chatId, activeCount + 1);
    let dedupeKey = null;
    try {
      const opts = Array.isArray(optionsOrMentions)
        ? { mentions: optionsOrMentions, quotedMessageId: null }
        : (optionsOrMentions && typeof optionsOrMentions === 'object' ? optionsOrMentions : {});
      const destination = currentGroupReplyAllowed(chatId);
      if (!destination.allowed && !opts.allowOwnerPolicyChange && !opts.allowAcceptedInbound) {
        appLogger.route('Withheld outbound group reply after policy changed', { chat: chatId, reason: destination.reason });
        store.diagnostic({ level: 'warn', code: 'WHATSAPP_REPLY_WITHHELD', summary: 'The outbound group reply was withheld because the current owner group policy no longer allows this destination.', correlationId, details: { reason: destination.reason } });
        return { ok: false, messageId: null, text: '', quotedMessageId: null, withheld: true, errorCode: 'WHATSAPP_REPLY_WITHHELD', error: `Withheld by group policy (${destination.reason})` };
      }
      const guarded = guardOutboundText(String(text || ''));
      if (!guarded.ok) {
        appLogger.warn('WA_OUT', 'Blocked leaked internal output before sending to WhatsApp', { reason: guarded.reason, chat: chatId });
        store.diagnostic({ level: 'warn', code: 'OUTBOUND_LEAK_BLOCKED', summary: `Blocked leaked internal output before sending to WhatsApp (${guarded.reason}).`, correlationId });
        return { ok: false, messageId: null, text: '', quotedMessageId: null, errorCode: 'OUTBOUND_LEAK_BLOCKED', error: `Blocked leaked internal output (${guarded.reason})` };
      }
      let cleanText = guarded.text;
      const allowNoMention = Boolean(opts.noMention || opts.allowNoMention);
      const mentionAll = !allowNoMention && Boolean(opts.mentionAll);
      let mentions = allowNoMention ? [] : (Array.isArray(opts.mentions) ? opts.mentions : []);
      const quotedMessageId = typeof opts.quotedMessageId === 'string' && opts.quotedMessageId.trim() ? opts.quotedMessageId.trim() : null;
      if (!mentionAll && !allowNoMention && quotedMessageId && !opts.fromMe) {
        const quotedRecord = (opts.quotedSenderName || opts.quotedSenderId)
          ? { senderName: opts.quotedSenderName || '', senderId: opts.quotedSenderId || '' }
          : store.getConversationMessageById?.(chatId, quotedMessageId);
        if (quotedRecord && quotedRecord.role !== 'assistant' && quotedRecord.senderId !== 'emma') {
          const normalized = stripRedundantQuotedMention({
            text: cleanText,
            mentions,
            quotedSenderName: quotedRecord.senderName || '',
            quotedSenderId: quotedRecord.senderId || ''
          });
          cleanText = normalized.text;
          mentions = normalized.mentions;
        }
      }
      dedupeKey = typeof opts.dedupeKey === 'string' && opts.dedupeKey.trim() ? opts.dedupeKey.trim() : null;
      if (dedupeKey) {
        const claim = store.claimOutbound?.({
          dedupeKey,
          conversationId: chatId,
          inboundMessageId: opts.inboundMessageId || null,
          taskId: opts.taskId || correlationId || null,
          kind: opts.kind || 'reply'
        });
        if (claim && !claim.claimed) return { ok: false, duplicate: true, messageId: claim.sentMessageId || null, text: '', quotedMessageId };
      }
      const sendOpts = {
        ...(mentions.length > 0 ? { mentions } : {}),
        ...(mentionAll ? { mentionAll: true } : {}),
        ...(allowNoMention ? { allowNoMention: true } : {}),
        ...(quotedMessageId ? { quotedMessageId } : {}),
        ...(opts.fromMe ? { fromMe: true } : {})
      };
      const hasSendOpts = Object.keys(sendOpts).length > 0;
      let sendRes = null;
      if (selectedAdapter.sendTextWithTyping) {
        sendRes = hasSendOpts
          ? await selectedAdapter.sendTextWithTyping(chatId, cleanText, sendOpts)
          : await selectedAdapter.sendTextWithTyping(chatId, cleanText);
      } else {
        if (typeof selectedAdapter.sendTyping === 'function') {
          await runWithNaturalTyping({
            jid: chatId,
            text: cleanText,
            sendPresence: (state, targetJid) => selectedAdapter.sendTyping(targetJid, state),
            typingOptions
          });
        }
        sendRes = hasSendOpts
          ? await selectedAdapter.sendText(chatId, cleanText, sendOpts)
          : await selectedAdapter.sendText(chatId, cleanText);
      }
      store.finishOutbound?.({ dedupeKey, status: 'sent', sentMessageId: sendRes?.messageId || null });
      const outboundEvent = {
        direction: 'outbound',
        event: 'outbound.message',
        socketEvent: 'messages.upsert',
        protocolType: mentions.length > 0 || mentionAll || quotedMessageId ? 'extendedTextMessage' : 'conversation',
        operation: 'send_text',
        action: opts.kind || 'reply',
        chatId,
        ...(sendRes?.mentionAllUsed ? { mentionAll: true } : {}),
        ...(sendRes?.mentionOutcome ? { mentionOutcome: sendRes.mentionOutcome } : {}),
        ...(sendRes?.messageId ? { messageId: sendRes.messageId } : {})
      };
      if (!selectedAdapter?.emitOutboundEvent) {
        try {
          store.recordWhatsAppEvent?.({
            eventId: `out:message:${chatId}:${sendRes?.messageId || randomUUID().slice(0, 8)}:${Date.now()}`,
            ...outboundEvent,
            actorName: 'EMMA',
            summary: `Sent WhatsApp text (${outboundEvent.protocolType})`,
            fromSelf: true,
            handled: true,
            actionable: false,
            data: { messageId: sendRes?.messageId || undefined, quotedMessageId: quotedMessageId || undefined }
          });
        } catch {}
      }
      return { ok: true, messageId: sendRes?.messageId || null, text: cleanText, quotedMessageId, outboundEvent };
    } catch (error) {
      appLogger.error('WA_OUT', 'WhatsApp could not send reply', { code: error.code || 'WHATSAPP_REPLY_FAILED', chat: chatId, error: error?.message });
      store.finishOutbound?.({ dedupeKey, status: 'retryable', error: error?.message || 'send failed' });
      store.diagnostic({ level: 'error', code: error.code || 'WHATSAPP_REPLY_FAILED', summary: 'The agent result was ready, but WhatsApp could not send the reply.', correlationId });
      return { ok: false, messageId: null, text: '', quotedMessageId: typeof optionsOrMentions?.quotedMessageId === 'string' ? optionsOrMentions.quotedMessageId : null, errorCode: error?.code || 'WHATSAPP_REPLY_FAILED', error: error?.message || 'send failed' };
    } finally {
      const remaining = (activeRepliesByChat.get(chatId) || 1) - 1;
      if (remaining <= 0) activeRepliesByChat.delete(chatId);
      else activeRepliesByChat.set(chatId, remaining);
    }
  };
  const sendSafeVoiceReply = async (chatId, speechText, emotion, correlationId, options = {}) => {
    const destination = currentGroupReplyAllowed(chatId);
    if (!destination.allowed && !options.allowOwnerPolicyChange && !options.allowAcceptedInbound) return { ok: false, withheld: true };
    if (!selectedAdapter?.executeOperation) return { ok: false, fallbackText: true };
    let filePath = null;
    const dedupeKey = options.dedupeKey || null;
    try {
      const generated = await new TTSProvider({ settings: agent.settings, logger: appLogger }).synthesize({ text: speechText, emotion });
      const directory = join(actualHome, 'media', 'outbound');
      await mkdir(directory, { recursive: true, mode: 0o700 });
      filePath = join(directory, `voice-${randomUUID()}.ogg`);
      await writeFile(filePath, generated.audio, { mode: 0o600, flag: 'wx' });
      if (dedupeKey) {
        const claim = store.claimOutbound?.({ dedupeKey, conversationId: chatId, inboundMessageId: options.inboundMessageId || null, taskId: options.taskId || correlationId || null, kind: 'voice' });
        if (claim && !claim.claimed) return { ok: false, duplicate: true };
      }
      if (!selectedAdapter.sendTextWithTyping && typeof selectedAdapter.sendTyping === 'function') {
        await runWithNaturalRecording({
          jid: chatId,
          audio: generated.audio,
          audioBytes: generated.audio?.length || 0,
          text: speechText,
          durationMs: generated.durationMs || null,
          sendPresence: (state, targetJid) => selectedAdapter.sendTyping(targetJid, state)
        });
      }
      const sent = await selectedAdapter.executeOperation({
        operation: 'send_media',
        jid: chatId,
        mediaType: 'audio',
        path: filePath,
        ptt: true,
        mimetype: generated.mimetype,
        speechText,
        ...(generated.durationMs ? { durationMs: generated.durationMs } : {}),
        quotedMessageId: options.quotedMessageId || undefined,
        fromMe: Boolean(options.fromMe)
      });
      store.finishOutbound?.({ dedupeKey, status: 'sent', sentMessageId: sent?.messageId || null });
      const outboundEvent = {
        direction: 'outbound',
        event: 'outbound.voice_note',
        socketEvent: 'messages.upsert',
        protocolType: 'audioMessage (ptt)',
        operation: 'send_media',
        action: 'voice_note',
        chatId,
        ...(sent?.messageId ? { messageId: sent.messageId } : {})
      };
      if (!selectedAdapter?.emitOutboundEvent) {
        try {
          store.recordWhatsAppEvent?.({
            eventId: `out:voice:${chatId}:${sent?.messageId || randomUUID().slice(0, 8)}:${Date.now()}`,
            ...outboundEvent,
            actorName: 'EMMA',
            summary: 'Sent WhatsApp voice note (audioMessage ptt)',
            fromSelf: true,
            handled: true,
            actionable: false,
            data: { mediaType: 'audio', ptt: true, mimetype: generated.mimetype, messageId: sent?.messageId || undefined }
          });
        } catch {}
      }
      appLogger.waOut('Sent WhatsApp voice note', {
        chat: chatId,
        messageId: sent?.messageId || undefined,
        bytes: generated.audio.length,
        latencyMs: generated.latencyMs,
        voice: generated.voice || undefined,
        emotion: emotion || 'Neutral'
      });
      return { ok: true, messageId: sent?.messageId || null, outboundEvent };
    } catch (error) {
      store.finishOutbound?.({ dedupeKey, status: 'retryable', error: error?.message || 'TTS failed' });
      const failureCode = /^TTS_[A-Z_]{1,64}$/.test(String(error.code || '')) ? error.code : 'VOICE_DELIVERY_FAILED';
      const detail = limitText(error?.detail || error?.message || 'TTS failed', 280);
      const provider = error?.provider || agent.settings?.ttsProvider;
      const endpoint = error?.endpoint;
      appLogger.warn('TTS', 'Voice note could not be delivered; clean text fallback will be used', {
        code: failureCode,
        ...(error?.status ? { status: error.status } : {}),
        ...(provider ? { provider } : {}),
        ...(endpoint ? { endpoint } : {}),
        detail
      });
      store.diagnostic({
        level: 'warn',
        code: failureCode,
        summary: limitText(error?.message || 'Voice note synthesis failed; text fallback was used.', 280),
        correlationId,
        details: {
          ...(error?.status ? { status: error.status } : {}),
          ...(provider ? { provider } : {}),
          ...(endpoint ? { endpoint } : {}),
          detail
        }
      });
      return { ok: false, fallbackText: true, failureCode };
    } finally {
      if (filePath) await rm(filePath, { force: true }).catch(() => {});
    }
  };
  const deliverModelSystemNotification = async ({
    kind = 'system_notice',
    chatId,
    event = {},
    quoteMessageId = null,
    quoteFromMe = false,
    dedupeKey = null,
    inboundMessageId = null,
    taskId = null,
    allowOwnerPolicyChange = false,
    allowAcceptedInbound = false,
    allowSuppress = true,
    allowVoice = true,
    allowReaction = false,
    fallbackText = ''
  } = {}) => {
    if (!chatId || shuttingDown) return { ok: false, skipped: true, reason: 'unavailable' };
    const decision = typeof agent?.composeSystemNotification === 'function'
      ? await agent.composeSystemNotification({
          kind,
          chatId,
          event,
          quoteMessageId,
          fallbackText,
          allowSuppress,
          allowVoice,
          allowReaction
        })
      : {
          shouldSend: Boolean(!allowSuppress && fallbackText),
          delivery: (!allowSuppress && fallbackText) ? 'text' : 'silent',
          text: (!allowSuppress && fallbackText) ? String(fallbackText).trim() : '',
          quote: Boolean(quoteMessageId),
          reason: 'no_compose_helper',
          modelDecided: false
        };
    if (!decision?.shouldSend || decision.delivery === 'silent') {
      appLogger.route('System notification suppressed by model decision', {
        kind,
        chat: chatId,
        reason: decision?.reason || 'suppressed'
      });
      return { ok: false, suppressed: true, decision };
    }
    if (decision.delivery === 'react' && quoteMessageId && decision.reactionEmoji && typeof selectedAdapter?.executeOperation === 'function') {
      try {
        const reactRes = await selectedAdapter.executeOperation({
          operation: 'react',
          jid: chatId,
          messageId: quoteMessageId,
          fromMe: Boolean(quoteFromMe),
          emoji: decision.reactionEmoji
        });
        return { ok: Boolean(reactRes?.accepted), delivery: 'react', reactionEmoji: decision.reactionEmoji, decision };
      } catch {}
      if (!decision.text) return { ok: false, suppressed: true, decision };
    }
    const useQuote = decision.quote !== false && Boolean(quoteMessageId);
    if (decision.delivery === 'voice') {
      const voiceRes = await sendSafeVoiceReply(chatId, decision.speechText || decision.text, decision.emotion, taskId || kind, {
        ...(useQuote ? { quotedMessageId: quoteMessageId, ...(quoteFromMe ? { fromMe: true } : {}) } : {}),
        ...(dedupeKey ? { dedupeKey: `${dedupeKey}:voice` } : {}),
        ...(inboundMessageId ? { inboundMessageId } : {}),
        ...(taskId ? { taskId } : {}),
        allowOwnerPolicyChange,
        allowAcceptedInbound
      });
      if (voiceRes?.ok) return { ...voiceRes, text: decision.text, delivery: 'voice', decision };
      if (!voiceRes?.fallbackText) return { ...voiceRes, delivery: 'voice', decision };
    }
    const sent = await sendSafeReply(chatId, decision.text, taskId || kind, {
      ...(useQuote ? { quotedMessageId: quoteMessageId, ...(quoteFromMe ? { fromMe: true } : {}) } : {}),
      ...(dedupeKey ? { dedupeKey } : {}),
      ...(inboundMessageId ? { inboundMessageId } : {}),
      ...(taskId ? { taskId } : {}),
      kind,
      allowOwnerPolicyChange,
      allowAcceptedInbound
    });
    return { ...sent, delivery: 'text', text: sent?.text || decision.text, decision };
  };
  const chatQueues = new Map();
  const activeTaskSlotHolders = new Map();
  const detachedTaskPromises = new Set();
  let activeInboundCount = 0;
  let shuttingDown = false;
  let closingPromise = null;

  const waEventRuntime = createWhatsAppEventRuntime({
    store,
    home: actualHome,
    getGateway: () => selectedAdapter,
    getSettings: () => settings,
    hardware,
    logger: appLogger,
    // Modules run independently of the agent loop by default (ctx.on/emit/sendText
    // never touch AgentRuntime). This lazy getter is the sole, deliberate opt-in:
    // a module calls ctx.askEmma(...) only when IT decides the agent's reasoning
    // is worth the cost, via AgentRuntime.createTask — never invoked automatically.
    getAgentRuntime: () => agent
  });

  const quickActionEngine = createQuickActionEngine({
    store,
    getGateway: () => selectedAdapter,
    getScheduler: () => scheduler,
    getUpdater: () => updater,
    getSettings: () => settings,
    getCapabilities: () => capabilityTools,
    workspace: actualAgentRoot,
    home: actualHome,
    repoRoot,
    hardware,
    logger: appLogger,
    sendReply: (chatId, text, correlationId, opts) => sendSafeReply(chatId, text, correlationId, opts)
  });

  const persistInboundAttachments = (message, { actorId, senderName, isOwner }) => {
    const atts = Array.isArray(message?.meta?.attachments) ? message.meta.attachments : [];
    for (const att of atts) {
      if (!att?.path) continue;
      store.recordInboundMedia?.({
        conversationId: message.chatId,
        messageId: att.sourceMessageId || message.messageId,
        senderId: actorId,
        senderName,
        kind: att.kind || message?.meta?.mediaKind || 'document',
        fileName: att.fileName || null,
        mimetype: att.mimetype || null,
        bytes: att.bytes || 0,
        path: att.path,
        caption: message.text || null,
        isViewOnce: Boolean(att.isViewOnce),
        downloaded: att.downloaded !== false
      });
      if (isOwner && att.kind === 'sticker') {
        store.addStickerPackItem?.({
          ownerActorId: actorId,
          slug: 'recent',
          title: 'Recent Stickers',
          description: 'Stickers EMMA has recently received from the owner.',
          command: '/sticker pack=recent kind=sticker',
          kind: 'sticker',
          path: att.path,
          fileName: att.fileName || null,
          mimetype: att.mimetype || 'image/webp',
          sourceMessageId: att.sourceMessageId || message.messageId
        });
      }
    }
  };

  const resolveInboundMessageDetails = async message => {
    const senderIdentity = message?.meta?.senderIdentity || null;
    const verifiedFromMeta = senderIdentity?.status === 'resolved' && senderIdentity?.pnJid
      ? phoneNumberFromJid(senderIdentity.pnJid)
      : null;
    const senderNumber = verifiedFromMeta
      || (typeof selectedAdapter?.resolvePhoneNumber === 'function'
        ? await selectedAdapter.resolvePhoneNumber(message?.senderJid, { groupJid: isGroupJid(message?.chatId) ? message.chatId : null })
        : null)
      || phoneNumberFromJid(message?.senderJid);
    const isMediaOnly = Boolean((message?.meta?.isMediaOnly || !message?.text) && (message?.meta?.mediaKind || message?.mediaKind));
    if ((!message?.text && !isMediaOnly) || !message?.chatId) {
      return { valid: false };
    }

    const senderLidUser = message?.meta?.senderLid ? String(message.meta.senderLid).split('@')[0].split(':')[0] : null;
    const botNumber = message?.meta?.botNumber ? String(message.meta.botNumber).split('@')[0].split(':')[0] : null;
    const botLid = message?.meta?.botLid ? String(message.meta.botLid).split('@')[0].split(':')[0] : null;
    const isSelfSender = Boolean(
      message?.fromSelf
      || message?.fromMe
      || message?.key?.fromMe
      || message?.meta?.fromSelf
      || selectedAdapter.isSelfMessage?.(message)
      || (message?.messageId && store.isAssistantMessage?.(message.chatId, message.messageId))
      || (senderNumber && botNumber && senderNumber === botNumber)
      || (senderLidUser && botLid && senderLidUser === botLid)
    );

    const validDestination = isReplyDestination({ senderNumber, chatId: message.chatId });
    const ownerNumbers = store.getSetting('whatsapp.allowedNumbers') || [];
    const policy = chatAccessPolicy(store);
    const auth = isSelfSender
      ? { allowed: true, isOwner: false, role: 'assistant', reason: 'self' }
      : evaluateChatAccess({ senderNumber, chatId: message.chatId, text: message.text || '', ownerNumbers, policy });

    const actorId = isSelfSender
      ? 'emma'
      : `whatsapp:${senderNumber || message.senderJid || message.chatId}`;
    const senderName = isSelfSender
      ? 'EMMA'
      : (message?.meta?.pushName
        || message?.senderName
        || selectedAdapter.getContactName?.(message?.senderJid, { chatId: message?.chatId })
        || (senderNumber ? `+${senderNumber}` : String(message.senderJid || message.chatId)));
    const isGroup = isGroupJid(message.chatId);
    const effectiveMediaKind = message?.meta?.mediaKind || message?.mediaKind || null;
    const mediaLabel = effectiveMediaKind
      ? `[${effectiveMediaKind}${message?.meta?.fileName ? `: ${message.meta.fileName}` : ''}]`
      : '';
    const hasSyntheticMediaPlaceholder = Boolean(isMediaOnly && message.text && String(message.text).trim().startsWith('['));
    const baseText = message.text
      ? ((mediaLabel && !hasSyntheticMediaPlaceholder) ? `${message.text} ${mediaLabel}` : message.text)
      : mediaLabel;
    const quotedRecord = message?.meta?.quotedMessageId
      ? store.getConversationMessageById?.(message.chatId, message.meta.quotedMessageId)
      : null;
    const repliedToSelf = Boolean(
      message?.meta?.repliedToSelf
      || (quotedRecord && (quotedRecord.role === 'assistant' || quotedRecord.senderId === 'emma'))
    );
    const effectiveQuotedText = message?.meta?.quotedText || quotedRecord?.content || '';
    const quoteSender = repliedToSelf
      ? 'EMMA (your own earlier message): '
      : (message?.meta?.quotedSenderName ? `${message.meta.quotedSenderName}: ` : '');
    const quotePrefix = effectiveQuotedText
      ? `[Replying to ${quoteSender}${String(effectiveQuotedText).slice(0, 300)}]\n`
      : '';
    const transcriptContent = `${quotePrefix}${baseText}`;
    const inboundMessageEvent = describeInboundMessageEvent(message, isGroup);

    return {
      valid: true,
      senderNumber,
      isMediaOnly,
      isSelfSender,
      validDestination,
      ownerNumbers,
      policy,
      auth,
      actorId,
      senderName,
      isGroup,
      effectiveMediaKind,
      repliedToSelf,
      effectiveQuotedText,
      transcriptContent,
      inboundMessageEvent,
      senderIdentity
    };
  };

  const preflightInboundMessage = async (message, options = {}) => {
    if (shuttingDown) return { skip: true };
    const fromHistorySync = Boolean(options?.fromHistorySync);
    const details = options?.preflightDetails || await resolveInboundMessageDetails(message);
    if (!details.valid) return { skip: true };
    const {
      senderNumber,
      isSelfSender,
      validDestination,
      ownerNumbers,
      policy,
      auth,
      actorId,
      senderName,
      isGroup,
      effectiveMediaKind,
      repliedToSelf,
      effectiveQuotedText,
      transcriptContent,
      inboundMessageEvent,
      senderIdentity
    } = details;

    if (isSelfSender) {
      if (!fromHistorySync) {
        appLogger.route('Ignored self/echo inbound message', {
          chat: message.chatId,
          sender: senderNumber || message.senderJid,
          messageId: message?.messageId || undefined
        });
      }
      return { skip: true };
    }

    if (!validDestination) return { skip: true };

    if (!auth.allowed) {
      if (!fromHistorySync) {
        appLogger.route('Ignored unauthorized inbound message', { chat: message.chatId, sender: senderNumber || message.senderJid, reason: auth.reason });
      }
      return { skip: true };
    }

    if (message?.messageId) {
      const claim = store.claimInboundMessage?.({ conversationId: message.chatId, messageId: message.messageId });
      const alreadyStored = Boolean(store.getConversationMessageById?.(message.chatId, message.messageId));
      if ((claim && !claim.claimed) || (!claim && alreadyStored)) {
        if (!fromHistorySync) {
          appLogger.route('Ignored duplicate inbound message', { chat: message.chatId, sender: senderNumber || message.senderJid, messageId: message.messageId });
        }
        options?.onPreflightOutcome?.({ duplicate: true, inserted: false, triggersMatched: 0 });
        return { skip: true };
      }
    }
    const updateInbound = (status, taskId = null, error = null) => {
      if (message?.messageId) store.updateInboundMessage?.({ conversationId: message.chatId, messageId: message.messageId, status, taskId, error });
    };

    const effectiveCreatedAt = options?.createdAt || new Date().toISOString();
    appLogger.waIn(
      message?.meta?.viewOnceUnavailable
        ? 'Inbound WhatsApp view-once (media withheld)'
        : (fromHistorySync ? 'Inbound WhatsApp message (sync)' : 'Inbound WhatsApp message'),
      {
        chat: message.chatId,
        sender: `${senderName} (${auth.role})`,
        type: isGroup ? 'group' : 'dm',
        media: effectiveMediaKind || undefined,
        viewOnce: message?.meta?.viewOnceUnavailable ? 'unavailable' : undefined,
        attachments: message?.meta?.attachments?.length || undefined,
        quoted: message?.meta?.quotedMessageId || undefined,
        repliedToSelf: repliedToSelf || undefined,
        messageId: message?.messageId || undefined
      },
      transcriptContent
    );

    const storedId = store.addConversationMessage({
      conversationId: message.chatId,
      senderId: actorId,
      senderName,
      senderRole: auth.role,
      role: 'user',
      content: transcriptContent,
      messageType: effectiveMediaKind || (message?.text ? 'text' : 'other'),
      metadata: {
        rawType: message?.rawType || 'notify',
        socketEvent: inboundMessageEvent.socketEvent,
        protocolType: inboundMessageEvent.protocolType,
        isVoiceNote: inboundMessageEvent.isVoiceNote,
        isViewOnce: inboundMessageEvent.isViewOnce,
        ...(inboundMessageEvent.viewOnceUnavailable ? { viewOnceUnavailable: true } : {}),
        quotedMessageId: message?.meta?.quotedMessageId || null,
        ...(options?.extraMetadata && typeof options.extraMetadata === 'object' ? options.extraMetadata : {})
      },
      attachments: message?.meta?.attachments || [],
      messageId: message.messageId,
      createdAt: effectiveCreatedAt
    });
    persistInboundAttachments(message, { actorId, senderName, isOwner: auth.role === 'owner' });
    const existingPriority = store.getChatPriority?.(message.chatId);
    const nextLastMessageAt = !existingPriority?.lastMessageAt || effectiveCreatedAt > existingPriority.lastMessageAt
      ? effectiveCreatedAt
      : existingPriority.lastMessageAt;
    if (options?.incrementUnread === false) {
      store.setChatPriority?.(message.chatId, { lastMessageAt: nextLastMessageAt });
    } else {
      store.setChatPriority?.(message.chatId, { lastMessageAt: nextLastMessageAt, incrementUnread: true });
    }

    const inboundPolicy = evaluateStandaloneInboundPolicy({
      store,
      message,
      text: message.text || '',
      senderNumber,
      chatId: message.chatId,
      actorId,
      auth
    });
    const policyBlocksStandalone = Boolean(!inboundPolicy.allowed || (inboundPolicy.filtered && !inboundPolicy.ownerPolicyInstruction));
    const readModeOnlyFilter = isReadModeOnlyFilter(inboundPolicy);

    // Execute EMMA-owned programmable WhatsApp event modules independently in their parallel lane
    // (read-mode-only filters still allow modules flagged bypassReadMode: true).
    const moduleResult = policyBlocksStandalone && !readModeOnlyFilter
      ? { handled: false, matched: [], bypassedAgent: false, policyBlocked: true, policyReason: inboundPolicy.reason, policySource: inboundPolicy.source }
      : await waEventRuntime.dispatch({ message, eventName: 'messages.upsert' });
    options?.onPreflightOutcome?.({
      inserted: Boolean(storedId),
      duplicate: false,
      triggersMatched: Array.isArray(moduleResult?.matched) ? moduleResult.matched.length : 0
    });
    if (moduleResult?.bypassedAgent) {
      updateInbound('completed');
      selector.noteProcessedMessage(message.messageId);
      appLogger.route('Bypassed chat screening and agent loop after WhatsApp module execution', { chat: message.chatId, modules: moduleResult.matched });
      return { skip: true, moduleResult };
    }
    if (readModeOnlyFilter && moduleResult?.matched?.length) {
      updateInbound('completed');
      selector.noteProcessedMessage(message.messageId);
      appLogger.route('Executed read-mode-bypass WhatsApp module without waking agent loop', { chat: message.chatId, modules: moduleResult.matched, reason: inboundPolicy.reason });
      return { skip: true, moduleResult };
    }
    if (readModeOnlyFilter) {
      updateInbound('ignored', null, inboundPolicy.reason || 'read_mode_filtered');
      selector.noteProcessedMessage(message.messageId);
      appLogger.route('Inbound filtered by read mode before screening', {
        chat: message.chatId,
        sender: `${senderName} (${auth.role})`,
        source: inboundPolicy.source,
        reason: inboundPolicy.reason,
        messageId: message?.messageId || undefined
      });
      return { skip: true, policyFiltered: true, reason: inboundPolicy.reason, moduleResult };
    }

    // Execute slash quick-actions completely standalone (generic WhatsApp bot style) BEFORE chatQueues and WITHOUT AgentRuntime.
    const qaMatch = message?.text ? quickActionEngine.match(message.text) : null;
    if (qaMatch?.matched) {
      if (policyBlocksStandalone) {
        updateInbound('ignored', null, inboundPolicy.reason || 'chat_policy_filtered');
        selector.noteProcessedMessage(message.messageId);
        appLogger.route('Skipped standalone quick action filtered by chat policy', {
          chat: message.chatId,
          command: qaMatch.command,
          source: inboundPolicy.source,
          reason: inboundPolicy.reason
        });
        return { skip: true, policyFiltered: true, reason: inboundPolicy.reason, moduleResult };
      }
      const quickActionResult = await quickActionEngine.run({
        message,
        text: message.text,
        auth,
        senderNumber,
        senderName,
        quotedMessageId: message?.meta?.quotedMessageId || null,
        allowAcceptedInbound: false
      });
      updateInbound(quickActionResult?.ok ? 'completed' : 'needs_attention', null, quickActionResult?.error || null);
      selector.noteProcessedMessage(message.messageId);
      if (quickActionResult?.replySent) selector.noteReplySent(message.chatId);
      appLogger.route('Executed standalone WhatsApp quick action outside agent loop', {
        chat: message.chatId,
        command: qaMatch.command,
        ok: Boolean(quickActionResult?.ok)
      });
      return { skip: true, moduleResult, quickActionResult };
    }

    if (!agent || !selectedAdapter?.sendText) {
      updateInbound(moduleResult?.matched?.length ? 'completed' : 'ignored');
      return { skip: true, moduleResult };
    }

    return {
      skip: false,
      senderNumber,
      ownerNumbers,
      policy,
      auth,
      updateInbound,
      actorId,
      senderName,
      isGroup,
      repliedToSelf,
      effectiveQuotedText,
      transcriptContent,
      inboundMessageEvent,
      senderIdentity,
      moduleResult
    };
  };

  const processInbound = async (message, preflight = null, slotControl = null) => {
    if (shuttingDown) return;
    const ctx = preflight || await preflightInboundMessage(message);
    if (!ctx || ctx.skip) return;
    const {
      senderNumber,
      ownerNumbers,
      policy,
      auth,
      updateInbound,
      actorId,
      senderName,
      isGroup,
      repliedToSelf,
      effectiveQuotedText,
      transcriptContent,
      inboundMessageEvent,
      senderIdentity
    } = ctx;

    const missingProviderReason = (!agentProvider || agentProvider.requiresEnvCredentials)
      ? (!hasProviderCredential(settings)
          ? 'missing_key'
          : (settings.provider === 'custom' && !settings.endpoint ? 'missing_endpoint' : null))
      : null;
    const hasModel = !missingProviderReason;
    let missingModelError = null;
    const onMissingModel = () => {
      if (missingProviderReason === 'missing_key') {
        appLogger.warn('MODEL', 'Model provider API key missing — message not screened', { provider: settings.provider });
        store.diagnostic({ level: 'warn', code: 'PROVIDER_NOT_CONFIGURED', summary: 'No model provider API key is configured; inbound WhatsApp message was not processed.', correlationId: message?.messageId });
        missingModelError = 'Model provider API key is not configured.';
      } else if (missingProviderReason === 'missing_endpoint') {
        appLogger.warn('MODEL', 'Custom provider endpoint missing — message not screened');
        store.diagnostic({ level: 'warn', code: 'PROVIDER_ENDPOINT_NOT_CONFIGURED', summary: 'Custom model provider endpoint is missing; inbound WhatsApp message was not processed.', correlationId: message?.messageId });
        missingModelError = 'Custom model provider endpoint is not configured.';
      }
    };

    const participants = selectedAdapter.getChatParticipants?.(message.chatId) || [];
    for (const mentioned of message?.meta?.mentionedContacts || []) {
      if (!mentioned?.phoneNumber || participants.some(participant => participant.phoneNumber === mentioned.phoneNumber)) continue;
      participants.push({ name: mentioned.name || `+${mentioned.phoneNumber}`, phoneNumber: mentioned.phoneNumber, user: mentioned.user || '' });
    }

    const selectionMessage = repliedToSelf && !message?.meta?.repliedToSelf
      ? {
          ...message,
          meta: {
            ...(message?.meta || {}),
            repliedToSelf: true,
            quotedSenderName: 'EMMA',
            quotedText: effectiveQuotedText
          }
        }
      : message;

    let selection;
    try {
      selection = await selector.select({
        message: selectionMessage,
        transcriptContent,
        senderNumber,
        senderName,
        ownerNumbers,
        policy,
        participants,
        transcript: store.listConversationMessages(message.chatId, { limit: 8 }),
        agent,
        store,
        hasModel,
        onMissingModel,
        inboundMessageEvent
      });
    } catch (error) {
      appLogger.warn('ROUTE', 'Model screening failed', { chat: message.chatId, code: error.code || 'WHATSAPP_SCREENING_FAILED', error: error.message });
      store.diagnostic({ level: 'warn', code: error.code || 'WHATSAPP_SCREENING_FAILED', summary: 'The inbound WhatsApp message could not be screened by the model; no reply was sent.', correlationId: message?.messageId, details: { retryable: Boolean(error.retryable) } });
      updateInbound(error.retryable ? 'retryable' : 'ignored', null, error.message);
      return;
    }
    if (selection?.missingModel) {
      updateInbound('retryable', null, missingModelError || 'Model provider is not configured.');
      return;
    }
    if (!selection?.engage) { updateInbound('ignored'); return; }

    const quietAction = Boolean(selection.actionIntent?.quietAction);
    const allowOwnerPolicyChange = Boolean(auth.isOwner && selection.actionIntent?.reason === 'owner_chat_policy_instruction');
    if (!quietAction && !allowOwnerPolicyChange && !replyBreaker.allow(message.chatId, actorId)) {
      appLogger.route('Paused replies to rapid sender via reply breaker', { chat: message.chatId, sender: actorId, messageId: message?.messageId || undefined });
      store.diagnostic({
        level: 'warn',
        code: 'WHATSAPP_REPLY_BREAKER_TRIPPED',
        summary: 'Paused rapid replies to this sender in this chat to avoid a reply loop.',
        correlationId: message?.messageId || undefined,
        details: { chat: message.chatId, sender: actorId }
      });
      selector.noteProcessedMessage(message.messageId);
      updateInbound('ignored', null, 'Reply breaker paused rapid replies.');
      return;
    }
    // The inbound selector has already admitted this message under the
    // authoritative policy snapshot. Keep a lease for this task's replies in
    // the same chat so a later settings write cannot strand an accepted task
    // between triage and delivery. Scheduled/external sends do not receive it.
    const allowAcceptedInbound = Boolean(selection.allowed && selection.auth?.allowed);

    const taskDestination = currentGroupReplyAllowed(message.chatId);
    if (!quietAction && !allowOwnerPolicyChange && !allowAcceptedInbound && !taskDestination.allowed) {
      appLogger.route('Withheld task because current group policy denied the destination before typing started', { chat: message.chatId, reason: taskDestination.reason });
      store.diagnostic({ level: 'warn', code: 'WHATSAPP_REPLY_WITHHELD', summary: `The task was stopped because the current owner group policy denied this destination (${taskDestination.reason}).`, correlationId: message?.messageId, details: { reason: taskDestination.reason, chat: message.chatId } });
      updateInbound('ignored', null, `Destination denied: ${taskDestination.reason}`);
      return;
    }
    const stopTypingKeepalive = () => {};

    try {
      const initialSent = [];
      const sentTextsForInbound = [];
      let deliveryFailed = false;
      let sentCountForMessage = 0;
      let lastBotMessageId = null;
      const recordSentMessage = (content, messageId = null, outboundEvent = null) => {
        sentCountForMessage += 1;
        if (typeof content === 'string' && content.trim()) sentTextsForInbound.push(content.trim());
        if (messageId) lastBotMessageId = messageId;
        try {
          store.addConversationMessage({
            conversationId: message.chatId,
            senderId: 'emma',
            senderName: 'EMMA',
            senderRole: 'assistant',
            role: 'assistant',
            content,
            ...(outboundEvent ? { metadata: { outboundEvent } } : {}),
            messageId
          });
        } catch {}
      };
      const notifyBackgroundResult = async ({ task: child, status }) => {
        if (!child || child.conversationId !== message.chatId || !selectedAdapter?.sendText) return null;
        const goal = limitText(child.goal, 220);
        const completed = status === 'completed';
        const result = completed && child.resultType !== 'no_reply' ? limitText(child.result, 700) : '';
        const quote = lastBotMessageId || message.messageId || null;
        const sent = await deliverModelSystemNotification({
          kind: completed ? 'background_task_completed' : 'background_task_failed',
          chatId: message.chatId,
          event: {
            goal,
            status: completed ? 'completed' : 'failed',
            ...(result ? { result } : {}),
            ...(!completed ? { diagnostic: agentFailureReply(child.errorCode, child.id, {}, child.result || '') } : {})
          },
          quoteMessageId: quote,
          quoteFromMe: Boolean(lastBotMessageId && quote === lastBotMessageId),
          dedupeKey: `${message.chatId}:${child.id}:background:${completed ? 'completed' : 'failed'}`,
          taskId: child.id,
          allowOwnerPolicyChange,
          allowAcceptedInbound,
          allowSuppress: completed && child.resultType === 'no_reply',
          allowVoice: true,
          allowReaction: Boolean(quote),
          fallbackText: completed
            ? (result || `Finished: ${goal}`)
            : `Couldn't finish "${goal}" just now.`
        });
        if (sent?.ok && sent.delivery !== 'react') {
          recordSentMessage(sent.text || '', sent.messageId || null, sent.outboundEvent || null);
        }
        return sent;
      };

      const isRealTask = Boolean(selection.screening?.isTask || selection.actionIntent?.needsAction);
      const screeningReply = !isRealTask
        && selection.screening?.isTask === false
        && selection.screening?.delivery !== 'voice'
        && !explicitlyRequestsVoiceReply(message.text || '')
        && !allowOwnerPolicyChange
        && !selection.directQuickAction
        && !quietAction
        && !(message?.meta?.attachments?.length > 0)
        && typeof selection.screening?.reply === 'string'
        && selection.screening.reply.trim()
        ? selection.screening.reply.trim()
        : '';
      if (screeningReply) {
        stopTypingKeepalive();
        const directRes = await sendSafeReply(message.chatId, screeningReply, message.messageId, {
          quotedMessageId: isGroup && message.messageId ? message.messageId : null,
          dedupeKey: `${message.chatId}:${message.messageId}:final`,
          inboundMessageId: message.messageId,
          kind: 'final',
          allowOwnerPolicyChange,
          allowAcceptedInbound
        });
        if (directRes?.ok) {
          recordSentMessage(directRes.text || screeningReply, directRes.messageId || null, directRes.outboundEvent || null);
          selector.noteReplySent(message.chatId);
          selector.noteProcessedMessage(message.messageId);
          updateInbound('completed', null);
        } else if (directRes?.duplicate) {
          selector.noteProcessedMessage(message.messageId);
          updateInbound('completed', null);
        } else {
          updateInbound('retryable', null, 'Direct casual reply could not be delivered.');
        }
        return;
      }
      const screeningAck = isRealTask && typeof selection.screening?.ack === 'string' && selection.screening.ack.trim()
        ? selection.screening.ack.trim()
        : '';
      let ackSendPromise = null;
      if (screeningAck && !quietAction) {
        // Seed initialSent immediately so the task loop knows an ack is already going out,
        // and send the ack concurrently with task execution instead of blocking task start on typing delay.
        initialSent.push({ kind: 'ack', text: screeningAck });
        ackSendPromise = sendSafeReply(message.chatId, screeningAck, message.messageId, {
          quotedMessageId: message.messageId || null,
          dedupeKey: `${message.chatId}:${message.messageId}:screening-ack`,
          inboundMessageId: message.messageId,
          kind: 'ack',
          allowOwnerPolicyChange,
          allowAcceptedInbound
        }).then(ackRes => {
          if (ackRes?.ok) {
            recordSentMessage(ackRes.text || screeningAck, ackRes.messageId || null, ackRes.outboundEvent || null);
            initialSent[0] = {
              kind: 'ack',
              text: ackRes.text || screeningAck,
              ...(ackRes.messageId ? { messageId: ackRes.messageId } : {}),
              ...(ackRes.quotedMessageId ? { quotedMessageId: ackRes.quotedMessageId } : {}),
              ...(ackRes.outboundEvent ? { outboundEvent: ackRes.outboundEvent } : {})
            };
          } else {
            deliveryFailed = true;
          }
          return ackRes;
        }).catch(() => {
          deliveryFailed = true;
          return null;
        });
      }
      const shouldAutoAck = (selection.directQuickAction || screeningAck || quietAction)
        ? false
        : (typeof autoTaskAck === 'boolean' ? autoTaskAck : false);

      let progressCount = 0;
      let progressSeq = 0;
      let lastProgressAt = 0;
      let progressInFlight = false;
      const bodyText = transcriptContent;
      const taskGoal = isGroup ? `[${senderName}${auth.isOwner ? ' · owner' : ''}]: ${bodyText}` : bodyText;
      const task = await agent.createTask({
        goal: taskGoal,
        actorId,
        actorRole: auth.role,
        identityResolution: senderIdentity || message?.meta?.senderIdentity || null,
        chatIdentity: message?.meta?.chatIdentity || null,
        rawRemoteJid: message?.meta?.rawRemoteJid || null,
        rawParticipant: message?.meta?.rawParticipant || null,
        mentions: {
          mentionedSelf: Boolean(message?.meta?.mentionedSelf),
          mentionedOther: Boolean(message?.meta?.mentionedOther),
          mentionedAll: Boolean(message?.meta?.mentionedAll),
          mentionedJids: Array.isArray(message?.meta?.mentionedJids) ? message.meta.mentionedJids.slice(0, 30) : [],
          mentionedContacts: inboundMessageEvent?.mentionedContacts || []
        },
        conversationId: message.chatId,
        participants,
        attachments: message?.meta?.attachments || [],
        triggerMessageId: message?.messageId || null,
        quotedMessageId: message?.meta?.quotedMessageId || null,
        autoTaskAck: shouldAutoAck,
        initialSent,
        isTagged: Boolean(selection.isTagged),
        inboundMessageEvent,
        screeningContext: selection.actionIntent
          ? {
              ...selection.actionIntent,
              ...(selection.directQuickAction ? { directQuickAction: selection.directQuickAction } : {}),
              acceptedInbound: allowAcceptedInbound,
              inboundMessageEvent,
              ...(repliedToSelf ? { inboundQuotedSelf: true, quotedSelfText: String(effectiveQuotedText).slice(0, 300) } : {})
            }
          : {
              ...(selection.directQuickAction ? { directQuickAction: selection.directQuickAction } : {}),
              acceptedInbound: allowAcceptedInbound,
              inboundMessageEvent,
              ...(repliedToSelf ? { inboundQuotedSelf: true, quotedSelfText: String(effectiveQuotedText).slice(0, 300) } : {})
            },
        onOutboundAction: (targetJid, actionResult) => {
          if (targetJid) selector.noteReplySent(targetJid);
          if (targetJid === message.chatId) {
            if (typeof actionResult?.text === 'string' && actionResult.text.trim()) {
              sentTextsForInbound.push(actionResult.text.trim());
            }
            if (actionResult?.messageId) {
              lastBotMessageId = actionResult.messageId;
              sentCountForMessage += 1;
            }
          }
        },
        onBackgroundResult: notifyBackgroundResult,
        initialMessage: { role: 'user', content: taskGoal },
        onAck: async (ackText, taskId) => {
          const ackRes = await sendSafeReply(message.chatId, ackText, taskId, {
            quotedMessageId: message.messageId || null,
            dedupeKey: `${message.chatId}:${message.messageId}:task-ack`,
            inboundMessageId: message.messageId,
            taskId,
            kind: 'ack',
            allowOwnerPolicyChange,
            allowAcceptedInbound
          });
          if (ackRes?.ok) recordSentMessage(ackRes.text || ackText, ackRes.messageId || null);
          return ackRes;
        },
        onProgress: async (text, taskId) => {
          const now = Date.now();
          if (progressInFlight || progressCount >= 4 || (lastProgressAt > 0 && now - lastProgressAt < 8_000)) return null;
          const formatted = String(text || '').trim();
          if (!formatted) return null;
          progressInFlight = true;
          const seq = ++progressSeq;
          try {
            const progressQuote = lastBotMessageId || message.messageId || null;
            const progressRes = await sendSafeReply(message.chatId, formatted, taskId, {
              quotedMessageId: progressQuote,
              fromMe: Boolean(lastBotMessageId && progressQuote === lastBotMessageId),
              dedupeKey: `${message.chatId}:${message.messageId}:progress:${seq}`,
              inboundMessageId: message.messageId,
              taskId,
              kind: 'progress',
              allowOwnerPolicyChange,
              allowAcceptedInbound
            });
            if (progressRes?.ok) {
              progressCount += 1;
              lastProgressAt = Date.now();
              recordSentMessage(progressRes.text || formatted, progressRes.messageId || null);
            }
            return progressRes;
          } finally {
            progressInFlight = false;
          }
        }
      });
      updateInbound('task_created', task.id);
      const runPromise = agent.running.get(task.id);
      let taskWasDetached = false;
      const finalizeTaskDelivery = async () => {
        try {
          if (ackSendPromise) await ackSendPromise;
          const current = store.getTask(task.id);
          if (current?.status === 'completed') {
            if (current.resultType === 'no_reply' || !String(current.result || '').trim()) {
              updateInbound('completed', task.id);
              selector.noteProcessedMessage(message.messageId);
              return;
            }
            const replyOpts = agent.getTaskReplyOptions?.(task.id) || { mentions: agent.getTaskMentions?.(task.id) || [], quotedMessageId: null };
            const followUps = agent.getTaskFollowUps?.(task.id) || [];
            const resolveQuoteTarget = (rawQuoted, _isFollowUp = false, noQuoteFlag = false) => {
              if (noQuoteFlag || rawQuoted === false || (typeof rawQuoted === 'string' && rawQuoted.trim().toLowerCase() === 'none')) {
                return { quotedMessageId: null, fromMe: false };
              }
              if (rawQuoted) {
                const lower = String(rawQuoted).trim().toLowerCase();
                if (['current', 'latest', 'self', 'trigger'].includes(lower)) return { quotedMessageId: message.messageId || null, fromMe: false };
                if (['previous', 'last_sent', 'self_last'].includes(lower)) {
                  const target = lastBotMessageId || message.messageId || null;
                  return { quotedMessageId: target, fromMe: Boolean(lastBotMessageId && target === lastBotMessageId) };
                }
                return { quotedMessageId: rawQuoted, fromMe: Boolean(lastBotMessageId && rawQuoted === lastBotMessageId) };
              }
              // Do NOT automatically quote — the model chooses explicitly via quotedMessageId/replyTo.
              return { quotedMessageId: null, fromMe: false };
            };
            const primaryQuote = resolveQuoteTarget(replyOpts.quotedMessageId, false, Boolean(replyOpts.noQuote));
            const reportDelivery = (kind, res, textPreview, quoteId) => {
              if (res?.duplicate) return;
              agent.recordWaDeliveryOutcome?.({
                taskId: task.id,
                conversationId: message.chatId,
                chatId: message.chatId,
                kind,
                ok: Boolean(res?.ok),
                messageId: res?.messageId || null,
                quotedMessageId: res?.quotedMessageId ?? quoteId ?? null,
                textPreview,
                errorCode: res?.ok ? null : (res?.errorCode || res?.failureCode || 'WHATSAPP_REPLY_FAILED'),
                reason: res?.ok ? '' : (res?.error || (res?.fallbackText ? 'Voice delivery failed; fell back to text' : 'WhatsApp send failed')),
                fallbackText: Boolean(res?.fallbackText)
              });
            };
            const alreadySentFinalNorm = sentTextsForInbound
              .map(text => String(text || '').trim().toLowerCase().replace(/\s+/g, ' '))
              .filter(Boolean);
            const currentNorm = String(current.result || '').trim().toLowerCase().replace(/\s+/g, ' ');
            if (currentNorm && !alreadySentFinalNorm.includes(currentNorm)) {
              let voiceSent = false;
              let voiceFallback = false;
              if (replyOpts.delivery === 'voice') {
                const voiceRes = await sendSafeVoiceReply(message.chatId, replyOpts.speechText || current.result, replyOpts.emotion, task.id, {
                  quotedMessageId: primaryQuote.quotedMessageId,
                  fromMe: primaryQuote.fromMe,
                  dedupeKey: `${message.chatId}:${message.messageId}:final:voice`,
                  inboundMessageId: message.messageId,
                  taskId: task.id,
                  allowOwnerPolicyChange,
                  allowAcceptedInbound
                });
                voiceSent = Boolean(voiceRes?.ok);
                voiceFallback = Boolean(voiceRes?.fallbackText);
                if (voiceSent) {
                  reportDelivery('voice', voiceRes, replyOpts.speechText || current.result, primaryQuote.quotedMessageId);
                  agent.clearVoiceDeliveryFeedback?.(message.chatId);
                  recordSentMessage(current.result, voiceRes.messageId || null, voiceRes.outboundEvent || null);
                } else if (voiceFallback) {
                  agent.recordVoiceDeliveryFailure?.(message.chatId, voiceRes.failureCode, { taskId: task.id });
                } else if (!voiceRes?.duplicate) {
                  reportDelivery('voice', voiceRes, replyOpts.speechText || current.result, primaryQuote.quotedMessageId);
                  deliveryFailed = true;
                }
              }
              if (!voiceSent && (replyOpts.delivery !== 'voice' || voiceFallback)) {
                const primaryRes = await sendSafeReply(message.chatId, current.result, task.id, {
                  mentions: replyOpts.noMention ? [] : (replyOpts.mentions || []),
                  ...(replyOpts.mentionAll ? { mentionAll: true } : {}),
                  ...(replyOpts.noMention ? { noMention: true } : {}),
                  quotedMessageId: primaryQuote.quotedMessageId,
                  fromMe: primaryQuote.fromMe,
                  dedupeKey: `${message.chatId}:${message.messageId}:final`,
                  inboundMessageId: message.messageId,
                  taskId: task.id,
                  kind: 'final',
                  allowOwnerPolicyChange,
                  allowAcceptedInbound
                });
                reportDelivery('final', primaryRes, current.result, primaryQuote.quotedMessageId);
                if (primaryRes?.ok) recordSentMessage(current.result, primaryRes.messageId || null, primaryRes.outboundEvent || null);
                else if (!primaryRes?.duplicate) deliveryFailed = true;
              }
            }
            for (const [followUpIndex, extra] of followUps.entries()) {
              const extraQuote = resolveQuoteTarget(extra.quotedMessageId, true, Boolean(extra.noQuote));
              const extraRes = await sendSafeReply(message.chatId, extra.text, task.id, {
                mentions: replyOpts.noMention ? [] : (extra.mentions || replyOpts.mentions || []),
                ...(replyOpts.noMention ? { noMention: true } : {}),
                quotedMessageId: extraQuote.quotedMessageId,
                fromMe: extraQuote.fromMe,
                dedupeKey: `${message.chatId}:${message.messageId}:followup:${followUpIndex}`,
                inboundMessageId: message.messageId,
                taskId: task.id,
                kind: 'followup',
                allowOwnerPolicyChange,
                allowAcceptedInbound
              });
              reportDelivery('followup', extraRes, extra.text, extraQuote.quotedMessageId);
              if (extraRes?.ok) {
                recordSentMessage(extra.text, extraRes.messageId || null, extraRes.outboundEvent || null);
              } else if (!extraRes?.duplicate) deliveryFailed = true;
            }
            selector.noteReplySent(message.chatId);
            selector.noteProcessedMessage(message.messageId);
            updateInbound(deliveryFailed ? 'retryable' : 'completed', task.id, deliveryFailed ? 'One or more outbound replies were not delivered.' : null);
            return;
          }
          if (current?.status === 'cancelled' || current?.status === 'paused') {
            const pausedPhase = current.checkpoint?.pausedAtPhase;
            const tState = current.taskState || '';
            const needsUserAttention = current.status === 'paused' && (
              pausedPhase === 'loop_guard'
              || pausedPhase === 'model_decision'
              || pausedPhase === 'dependency_wait'
              || tState === 'awaiting_user_input'
              || tState === 'waiting_external_dependency'
            );
            if (needsUserAttention) {
              const warningNote = String(current.result || '').trim();
              const warningNorm = warningNote.toLowerCase().replace(/\s+/g, ' ');
              const alreadySentNorms = sentTextsForInbound
                .map(text => String(text || '').trim().toLowerCase().replace(/\s+/g, ' '))
                .filter(Boolean);
              if (warningNote && !alreadySentNorms.includes(warningNorm)) {
                const pausedRes = await sendSafeReply(message.chatId, warningNote, task.id, {
                  quotedMessageId: null,
                  dedupeKey: `${message.chatId}:${message.messageId}:paused`,
                  inboundMessageId: message.messageId,
                  taskId: task.id,
                  kind: 'final',
                  allowOwnerPolicyChange,
                  allowAcceptedInbound
                });
                if (!pausedRes?.duplicate) {
                  agent.recordWaDeliveryOutcome?.({
                    taskId: task.id,
                    conversationId: message.chatId,
                    chatId: message.chatId,
                    kind: 'paused',
                    ok: Boolean(pausedRes?.ok),
                    messageId: pausedRes?.messageId || null,
                    quotedMessageId: pausedRes?.quotedMessageId ?? null,
                    textPreview: warningNote,
                    errorCode: pausedRes?.ok ? null : (pausedRes?.errorCode || 'WHATSAPP_REPLY_FAILED'),
                    reason: pausedRes?.ok ? '' : (pausedRes?.error || 'WhatsApp send failed')
                  });
                }
                if (pausedRes?.ok) recordSentMessage(warningNote, pausedRes.messageId || null, pausedRes.outboundEvent || null);
              }
              selector.noteProcessedMessage(message.messageId);
              const detail = pausedPhase === 'loop_guard'
                ? `Task stopped after exhausting autonomous loop recovery (${current.checkpoint?.loopWarning?.code || 'AGENT_LOOP_STUCK'}); awaiting user guidance.`
                : (tState === 'waiting_external_dependency' || pausedPhase === 'dependency_wait'
                  ? 'Task waiting on an unavailable external dependency.'
                  : 'Task paused to request user input or confirmation.');
              updateInbound('needs_attention', task.id, detail);
              return;
            }
            selector.noteProcessedMessage(message.messageId);
            updateInbound('completed', task.id, current.status === 'cancelled' ? 'Task cancelled cooperatively.' : 'Task paused cooperatively by user.');
            return;
          }
          if (current?.status === 'failed') {
            const failure = store.getTaskFailure(task.id);
            appLogger.error('TASK', 'WhatsApp agent task failed before reply', { taskId: task.id.slice(0, 8), code: current.errorCode, error: failure?.message });
            store.diagnostic({ level: 'error', code: current.errorCode || 'WHATSAPP_AGENT_FAILED', summary: `Agent task failed before a WhatsApp reply could be sent${failure?.message ? `: ${failure.message}` : '.'}`, correlationId: task.id, details: failure?.details || {} });
            const diagnostic = agentFailureReply(current.errorCode, task.id, failure?.details, failure?.message);
            const safeFallback = current.result || 'Ugh, I hit a snag and could not finish that. Please try again in a moment.';
            const failureText = typeof agent?.explainFailure === 'function'
              ? await agent.explainFailure(diagnostic, current.errorCode, safeFallback)
              : safeFallback;
            const failureRes = await sendSafeReply(message.chatId, failureText, task.id, {
              quotedMessageId: null,
              dedupeKey: `${message.chatId}:${message.messageId}:failure`,
              inboundMessageId: message.messageId,
              taskId: task.id,
              kind: 'failure',
              allowOwnerPolicyChange,
              allowAcceptedInbound
            });
            if (!failureRes?.duplicate) {
              agent.recordWaDeliveryOutcome?.({
                taskId: task.id,
                conversationId: message.chatId,
                chatId: message.chatId,
                kind: 'failure',
                ok: Boolean(failureRes?.ok),
                messageId: failureRes?.messageId || null,
                quotedMessageId: failureRes?.quotedMessageId ?? null,
                textPreview: failureText,
                errorCode: failureRes?.ok ? null : (failureRes?.errorCode || 'WHATSAPP_REPLY_FAILED'),
                reason: failureRes?.ok ? '' : (failureRes?.error || 'WhatsApp send failed')
              });
            }
            const toolCompleted = store.listTaskTraces?.(task.id)?.some(trace => trace.event === 'tool.result') || false;
            const retryableProviderFailure = ['PROVIDER_TRANSIENT', 'PROVIDER_TIMEOUT', 'PROVIDER_UNREACHABLE'].includes(current.errorCode);
            const recoveryStatus = retryableProviderFailure && !toolCompleted ? 'retryable' : (failureRes?.ok ? 'completed' : 'needs_attention');
            updateInbound(recoveryStatus, task.id, recoveryStatus === 'retryable' ? 'Transient model failure; awaiting inbound redelivery.' : (failureRes?.ok ? null : 'Task may have caused side effects or failed outside a safe retry window.'));
          }
        } finally {
          stopTypingKeepalive();
        }
      };

      const deliveryPromise = (runPromise ? runPromise.catch(() => {}) : Promise.resolve()).then(finalizeTaskDelivery);
      if (isRealTask && slotControl && runPromise) {
        slotControl.attachTask(deliveryPromise, () => {
          taskWasDetached = true;
          stopTypingKeepalive();
        });
      }
      await deliveryPromise;
    } finally {
      slotControl?.detachTask?.();
      stopTypingKeepalive();
    }
  };
  const PRIORITY_RANK = { high: 0, normal: 1, low: 2, muted: 3 };
  const drainInboundQueues = () => {
    if (chatQueues.size === 0) return;
    const liveProfile = hardware.snapshotSync().profile;
    const totalLimit = Math.max(1, liveProfile.inboundTotal);
    const perChatLimit = Math.max(1, liveProfile.inboundPerChat);
    const orderedQueues = chatQueues.size > 1
      ? [...chatQueues.entries()].sort(([chatA], [chatB]) => {
          const pA = PRIORITY_RANK[store.getChatPriority?.(chatA)?.priority || 'normal'] ?? 1;
          const pB = PRIORITY_RANK[store.getChatPriority?.(chatB)?.priority || 'normal'] ?? 1;
          return pA - pB;
        }).map(([, q]) => q)
      : [...chatQueues.values()];
    let madeProgress = true;
    while (activeInboundCount < totalLimit && madeProgress) {
      madeProgress = false;
      for (const queue of orderedQueues) {
        if (activeInboundCount >= totalLimit) break;
        if (queue.active >= perChatLimit || queue.pending.length === 0) continue;
        queue.pending.shift()();
        madeProgress = true;
      }
    }
  };
  const handleInbound = async (message, options = {}) => {
    if (shuttingDown) return;
    const preflight = await preflightInboundMessage(message, options);
    if (!preflight || preflight.skip || shuttingDown) return;
    const key = String(message?.chatId || 'default');
    let queue = chatQueues.get(key);
    if (!queue) {
      queue = { active: 0, pending: [], promises: new Set() };
      chatQueues.set(key, queue);
    }
    const releaseExistingTaskSlots = () => {
      const holders = activeTaskSlotHolders.get(key);
      if (!holders || holders.size === 0) return;
      for (const releaseHolder of [...holders]) {
        try { releaseHolder(); } catch {}
      }
    };
    return new Promise(resolveInbound => {
      const start = () => {
        queue.active += 1;
        activeInboundCount += 1;
        let slotReleased = false;
        let holderRelease = null;
        let trackedDetached = null;
        const releaseQueueSlot = () => {
          if (slotReleased) return;
          slotReleased = true;
          if (holderRelease) {
            const holders = activeTaskSlotHolders.get(key);
            if (holders) {
              holders.delete(holderRelease);
              if (holders.size === 0) activeTaskSlotHolders.delete(key);
            }
          }
          queue.active -= 1;
          activeInboundCount -= 1;
          queue.promises.delete(work);
          if (queue.active === 0 && queue.pending.length === 0 && chatQueues.get(key) === queue) chatQueues.delete(key);
          drainInboundQueues();
        };
        const slotControl = {
          attachTask(deliveryPromise, onDetach) {
            if (slotReleased) return;
            holderRelease = () => {
              if (slotReleased) return;
              try { onDetach?.(); } catch {}
              trackedDetached = deliveryPromise.finally(() => detachedTaskPromises.delete(trackedDetached));
              detachedTaskPromises.add(trackedDetached);
              releaseQueueSlot();
            };
            let holders = activeTaskSlotHolders.get(key);
            if (!holders) {
              holders = new Set();
              activeTaskSlotHolders.set(key, holders);
            }
            holders.add(holderRelease);
            // If another message arrived in this same chat while screening ran, detach immediately so it is never stalled.
            if (queue.pending.length > 0) holderRelease();
          },
          detachTask() {
            if (holderRelease) {
              const holders = activeTaskSlotHolders.get(key);
              if (holders) {
                holders.delete(holderRelease);
                if (holders.size === 0) activeTaskSlotHolders.delete(key);
              }
              holderRelease = null;
            }
          }
        };
        let work;
        work = Promise.resolve().then(() => processInbound(message, preflight, slotControl)).catch(error => {
          if (!shuttingDown && message?.messageId) {
            const ledger = store.getInboundMessage?.(message.chatId, message.messageId);
            const traces = ledger?.taskId ? store.listTaskTraces?.(ledger.taskId) || [] : [];
            const status = traces.some(trace => trace.event === 'tool.result') ? 'needs_attention' : 'retryable';
            store.updateInboundMessage?.({ conversationId: message.chatId, messageId: message.messageId, status, error: error?.message || 'Unexpected inbound processing failure.' });
          }
          if (!shuttingDown) {
            appLogger.error('ROUTE', 'Unexpected error handling inbound WhatsApp message', {
              chat: message.chatId,
              messageId: message?.messageId || undefined,
              code: error?.code || 'WHATSAPP_INBOUND_FAILED',
              error: error?.message || String(error)
            });
            store.diagnostic({ level: 'error', code: error?.code || 'WHATSAPP_INBOUND_FAILED', summary: 'Unexpected error handling inbound WhatsApp message.', correlationId: message?.messageId });
          }
        }).finally(() => {
          releaseQueueSlot();
          resolveInbound();
        });
        queue.promises.add(work);
      };
      queue.pending.push(start);
      // Never let a running real task block a new message (chat, question, or stop/kill command) in the same chat/group.
      releaseExistingTaskSlots();
      drainInboundQueues();
      if (queue.pending.includes(start)) {
        appLogger.route('Queued inbound message behind active turn', {
          chat: message.chatId,
          messageId: message?.messageId || undefined,
          chatActive: queue.active,
          chatPending: queue.pending.length,
          totalActive: activeInboundCount
        });
      }
    });
  };
  const preflightInboundEvent = async event => {
    if (!event || typeof event !== 'object') return { skip: true };
    try {
      store.recordWhatsAppEvent?.(event);
    } catch {}
    if (shuttingDown || event.fromSelf || !event.chatId) return { skip: true };
    const hasReadBypass = waEventRuntime.hasReadModeBypassModule({ event });
    // Always deliver normalized inbound events to EMMA-owned modules (even non-actionable events).
    const preflightModuleResult = await waEventRuntime.dispatch({ event }).catch(() => ({ handled: false, matched: [], bypassedAgent: false }));
    if (preflightModuleResult?.bypassedAgent) {
      if (event.eventId) store.markWhatsAppEventHandled?.(event.eventId, true);
      appLogger.route('Bypassed event screening and agent loop after WhatsApp module execution', { chat: event.chatId, event: event.event, modules: preflightModuleResult.matched });
      return { skip: true, moduleResult: preflightModuleResult };
    }
    if (!event.actionable) {
      if (preflightModuleResult?.matched?.length && event.eventId) store.markWhatsAppEventHandled?.(event.eventId, true);
      return { skip: true, moduleResult: preflightModuleResult };
    }
    const updateEventInbound = (status, taskId = null, error = null) => {
      if (!event.eventId) return;
      store.updateInboundMessage?.({ conversationId: event.chatId, messageId: event.eventId, status, taskId, error });
      if (status === 'retryable') store.markWhatsAppEventHandled?.(event.eventId, false);
      else if (['completed', 'ignored', 'needs_attention'].includes(status)) store.markWhatsAppEventHandled?.(event.eventId, true);
    };

    const ownerNumbers = store.getSetting('whatsapp.allowedNumbers') || [];
    const policy = chatAccessPolicy(store);
    const senderNumber = event.actorNumber || event.participants?.[0]?.phoneNumber || null;
    const auth = evaluateChatAccess({ senderNumber, chatId: event.chatId, text: event.summary || event.event || '', ownerNumbers, policy });
    if (!auth.allowed) {
      appLogger.route('Ignored unauthorized inbound WhatsApp event', { chat: event.chatId, event: event.event, reason: auth.reason });
      store.markWhatsAppEventHandled?.(event.eventId, true);
      return { skip: true, moduleResult: preflightModuleResult };
    }

    const eventPolicy = evaluateStandaloneInboundPolicy({
      store,
      event,
      text: event.summary || event.event || '',
      senderNumber,
      chatId: event.chatId,
      actorId: event.actorJid || event.senderJid || null,
      auth
    });
    const readModeOnlyEventFilter = isReadModeOnlyFilter(eventPolicy);
    if (!eventPolicy.allowed || (eventPolicy.filtered && !readModeOnlyEventFilter)) {
      appLogger.route('Skipped WhatsApp event filtered by chat policy', {
        chat: event.chatId,
        event: event.event,
        source: eventPolicy.source,
        reason: eventPolicy.reason
      });
      if (event.eventId) store.markWhatsAppEventHandled?.(event.eventId, true);
      return { skip: true, policyFiltered: true, reason: eventPolicy.reason, moduleResult: preflightModuleResult };
    }
    if (readModeOnlyEventFilter) {
      if (event.eventId) store.markWhatsAppEventHandled?.(event.eventId, true);
      return { skip: true, policyFiltered: !(hasReadBypass && preflightModuleResult?.matched?.length), reason: eventPolicy.reason, moduleResult: preflightModuleResult };
    }

    if (event.eventId) {
      const claim = store.claimInboundMessage?.({ conversationId: event.chatId, messageId: event.eventId });
      if (claim && !claim.claimed) {
        appLogger.route('Ignored duplicate inbound WhatsApp event', { chat: event.chatId, event: event.event, eventId: event.eventId });
        return { skip: true, moduleResult: preflightModuleResult };
      }
    }

    if (!agent || !selectedAdapter?.sendText) {
      updateEventInbound(preflightModuleResult?.matched?.length ? 'completed' : 'ignored');
      return { skip: true, moduleResult: preflightModuleResult };
    }
    return {
      skip: false,
      ownerNumbers,
      policy,
      senderNumber,
      auth,
      updateEventInbound,
      moduleResult: preflightModuleResult
    };
  };
  const processInboundEvent = async (event, preflight = null) => {
    const ctx = preflight || await preflightInboundEvent(event);
    if (!ctx || ctx.skip) return;
    const { ownerNumbers, policy, senderNumber, auth, updateEventInbound } = ctx;

    const participants = [...(selectedAdapter.getChatParticipants?.(event.chatId) || [])];
    for (const p of Array.isArray(event.participants) ? event.participants : []) {
      if (!p || p.isSelf) continue;
      const already = participants.some(item =>
        (p.phoneNumber && item.phoneNumber === p.phoneNumber)
        || (p.jid && item.id === p.jid)
        || (p.name && item.name && item.name.toLowerCase() === p.name.toLowerCase())
      );
      if (!already) {
        participants.push({
          id: p.jid || p.lid || '',
          user: p.phoneNumber || '',
          name: p.name || (p.phoneNumber ? `+${p.phoneNumber}` : ''),
          phoneNumber: p.phoneNumber || null,
          admin: p.admin || null
        });
      }
    }

    const isGroup = isGroupJid(event.chatId);
    const actorId = `whatsapp:${senderNumber || event.senderJid || event.chatId}`;
    const actorLabel = event.actorName || event.participants?.[0]?.name || (senderNumber ? `+${senderNumber}` : 'WhatsApp');
    const eventTranscriptText = `[WhatsApp Event · ${event.event}] ${event.summary || event.action || 'update'}`;
    appLogger.waIn('Inbound WhatsApp event', {
      chat: event.chatId,
      event: event.event,
      action: event.action || undefined,
      subject: event.subject || undefined,
      participants: event.participants?.length || undefined
    }, event.summary || event.event);

    const priorTranscript = store.listConversationMessages(event.chatId, { limit: 8 });
    try {
      store.addConversationMessage({
        conversationId: event.chatId,
        senderId: actorId,
        senderName: actorLabel,
        senderRole: auth.role,
        role: 'user',
        content: eventTranscriptText,
        messageType: 'event',
        metadata: { eventId: event.eventId || null, event: event.event, action: event.action || null, subject: event.subject || '' },
        messageId: event.eventId || null
      });
    } catch {}

    const missingEventProviderReason = (!agentProvider || agentProvider.requiresEnvCredentials)
      ? (!hasProviderCredential(settings)
          ? 'missing_key'
          : (settings.provider === 'custom' && !settings.endpoint ? 'missing_endpoint' : null))
      : null;
    const hasEventModel = !missingEventProviderReason;
    let missingEventModelError = null;
    const onMissingEventModel = () => {
      if (missingEventProviderReason === 'missing_key') {
        appLogger.warn('MODEL', 'Model provider API key missing — WhatsApp event not screened', { provider: settings.provider, event: event.event });
        missingEventModelError = 'Model provider API key is not configured.';
      } else if (missingEventProviderReason === 'missing_endpoint') {
        appLogger.warn('MODEL', 'Custom provider endpoint missing — WhatsApp event not screened', { event: event.event });
        missingEventModelError = 'Custom model provider endpoint is not configured.';
      }
    };

    let selection;
    try {
      selection = await selector.selectEvent({
        event,
        ownerNumbers,
        policy,
        participants,
        transcript: priorTranscript,
        agent,
        store,
        hasModel: hasEventModel,
        onMissingModel: onMissingEventModel
      });
    } catch (error) {
      appLogger.warn('ROUTE', 'Model screening failed for WhatsApp event', { chat: event.chatId, event: event.event, code: error.code || 'WHATSAPP_EVENT_SCREENING_FAILED', error: error.message });
      updateEventInbound(error.retryable ? 'retryable' : 'ignored', null, error.message);
      return;
    }
    if (selection?.missingModel) {
      updateEventInbound('retryable', null, missingEventModelError || 'Model provider is not configured.');
      return;
    }
    if (!selection?.engage) { updateEventInbound('ignored'); return; }

    const quietAction = Boolean(selection.actionIntent?.quietAction);
    const allowAcceptedInbound = Boolean(selection.allowed && selection.auth?.allowed);
    const taskDestination = currentGroupReplyAllowed(event.chatId);
    if (!quietAction && !allowAcceptedInbound && !taskDestination.allowed) { updateEventInbound('ignored', null, `Destination denied: ${taskDestination.reason}`); return; }

    const participantsNote = Array.isArray(event.participants) && event.participants.length
      ? ` — Members: ${event.participants.map(p => p.name || (p.phoneNumber ? `+${p.phoneNumber}` : p.jid)).filter(Boolean).join(', ')}`
      : '';
    const goal = `[WhatsApp Event · ${event.event}${event.action ? ` (${event.action})` : ''}]: ${event.summary || event.event}${participantsNote}`;
    const sentTextsForEvent = [];
    let lastBotMessageId = null;
    let eventDeliveryFailed = false;
    const recordSentEventMsg = (content, messageId = null) => {
      if (typeof content === 'string' && content.trim()) sentTextsForEvent.push(content.trim());
      if (messageId) lastBotMessageId = messageId;
      try {
        store.addConversationMessage({
          conversationId: event.chatId,
          senderId: 'emma',
          senderName: 'EMMA',
          senderRole: 'assistant',
          role: 'assistant',
          content,
          messageId
        });
      } catch {}
    };
    const notifyBackgroundResult = async ({ task: child, status }) => {
      if (!child || child.conversationId !== event.chatId || !selectedAdapter?.sendText) return null;
      const goal = limitText(child.goal, 220);
      const completed = status === 'completed';
      const result = completed && child.resultType !== 'no_reply' ? limitText(child.result, 700) : '';
      const quote = lastBotMessageId || null;
      const sent = await deliverModelSystemNotification({
        kind: completed ? 'background_task_completed' : 'background_task_failed',
        chatId: event.chatId,
        event: {
          goal,
          status: completed ? 'completed' : 'failed',
          ...(result ? { result } : {}),
          ...(!completed ? { diagnostic: agentFailureReply(child.errorCode, child.id, {}, child.result || '') } : {})
        },
        quoteMessageId: quote,
        quoteFromMe: Boolean(quote),
        dedupeKey: `${event.chatId}:${child.id}:background:${completed ? 'completed' : 'failed'}`,
        taskId: child.id,
        allowOwnerPolicyChange,
        allowAcceptedInbound,
        allowSuppress: completed && child.resultType === 'no_reply',
        allowVoice: true,
        allowReaction: Boolean(quote),
        fallbackText: completed
          ? (result || `Finished: ${goal}`)
          : `Couldn't finish "${goal}" just now.`
      });
      if (sent?.ok && sent.delivery !== 'react') recordSentEventMsg(sent.text || '', sent.messageId || null);
      return sent;
    };

    const task = await agent.createTask({
      goal,
      actorId,
      actorRole: auth.role,
      identityResolution: event?.participants?.[0]?.identityResolution || event?.identityResolution || null,
      conversationId: event.chatId,
      participants,
      triggerMessageId: null,
      quotedMessageId: null,
      autoTaskAck: false,
      isTagged: false,
      inboundEvent: event,
      screeningContext: {
        ...(selection.actionIntent || {}),
        acceptedInbound: allowAcceptedInbound,
        inboundEvent: event
      },
      onOutboundAction: (targetJid, actionResult) => {
        if (targetJid) selector.noteReplySent(targetJid);
        if (targetJid === event.chatId) {
          if (typeof actionResult?.text === 'string' && actionResult.text.trim()) sentTextsForEvent.push(actionResult.text.trim());
          if (actionResult?.messageId) lastBotMessageId = actionResult.messageId;
        }
      },
      onBackgroundResult: notifyBackgroundResult,
      initialMessage: { role: 'user', content: goal }
    });
    updateEventInbound('task_created', task.id);
    const runPromise = agent.running.get(task.id);
    if (runPromise) await runPromise.catch(() => {});
    const current = store.getTask(task.id);
    if (current?.status === 'completed') {
      if (current.resultType === 'no_reply' || !String(current.result || '').trim()) {
        updateEventInbound('completed', task.id);
        return;
      }
      const replyOpts = agent.getTaskReplyOptions?.(task.id) || { mentions: agent.getTaskMentions?.(task.id) || [], quotedMessageId: null };
      const followUps = agent.getTaskFollowUps?.(task.id) || [];
      const defaultMentions = (replyOpts.noMention || replyOpts.mentionAll)
        ? []
        : (isGroup
          ? (Array.isArray(replyOpts.mentions) && replyOpts.mentions.length > 0
              ? replyOpts.mentions
              : (event.participants || []).filter(p => !p.isSelf).map(p => p.name || p.jid).filter(Boolean))
          : (replyOpts.mentions || []));
      const alreadyNorm = sentTextsForEvent.map(t => String(t || '').trim().toLowerCase().replace(/\s+/g, ' ')).filter(Boolean);
      const currentNorm = String(current.result || '').trim().toLowerCase().replace(/\s+/g, ' ');
      if (currentNorm && !alreadyNorm.includes(currentNorm)) {
        let voiceSent = false;
        let voiceFallback = false;
        if (replyOpts.delivery === 'voice') {
          const voiceRes = await sendSafeVoiceReply(event.chatId, replyOpts.speechText || current.result, replyOpts.emotion, task.id, {
            dedupeKey: `${event.chatId}:event:${event.eventId}:final:voice`,
            taskId: task.id,
            allowAcceptedInbound
          });
          voiceSent = Boolean(voiceRes?.ok);
          voiceFallback = Boolean(voiceRes?.fallbackText);
          if (!voiceRes?.duplicate) {
            agent.recordWaDeliveryOutcome?.({
              taskId: task.id,
              conversationId: event.chatId,
              chatId: event.chatId,
              kind: 'event_voice',
              ok: voiceSent,
              messageId: voiceRes?.messageId || null,
              textPreview: replyOpts.speechText || current.result,
              errorCode: voiceSent ? null : (voiceRes?.failureCode || 'VOICE_DELIVERY_FAILED'),
              reason: voiceSent ? '' : (voiceFallback ? 'Voice delivery failed; fell back to text' : 'Voice delivery failed'),
              fallbackText: voiceFallback
            });
          }
          if (voiceSent) recordSentEventMsg(current.result, voiceRes.messageId || null);
          else if (!voiceFallback && !voiceRes?.duplicate) eventDeliveryFailed = true;
        }
        if (!voiceSent && (replyOpts.delivery !== 'voice' || voiceFallback)) {
          const primaryRes = await sendSafeReply(event.chatId, current.result, task.id, {
            mentions: defaultMentions,
            ...(replyOpts.mentionAll ? { mentionAll: true } : {}),
            ...(replyOpts.noMention ? { noMention: true } : {}),
            dedupeKey: `${event.chatId}:event:${event.eventId}:final`,
            taskId: task.id,
            kind: 'event_reply',
            allowAcceptedInbound
          });
          if (!primaryRes?.duplicate) {
            agent.recordWaDeliveryOutcome?.({
              taskId: task.id,
              conversationId: event.chatId,
              chatId: event.chatId,
              kind: 'event_reply',
              ok: Boolean(primaryRes?.ok),
              messageId: primaryRes?.messageId || null,
              textPreview: current.result,
              errorCode: primaryRes?.ok ? null : (primaryRes?.errorCode || 'WHATSAPP_REPLY_FAILED'),
              reason: primaryRes?.ok ? '' : (primaryRes?.error || 'WhatsApp send failed')
            });
          }
          if (primaryRes?.ok) recordSentEventMsg(current.result, primaryRes.messageId || null);
          else if (!primaryRes?.duplicate) eventDeliveryFailed = true;
        }
      }
      for (const [idx, extra] of followUps.entries()) {
        const extraRes = await sendSafeReply(event.chatId, extra.text, task.id, {
          mentions: extra.mentions || defaultMentions,
          quotedMessageId: lastBotMessageId || null,
          fromMe: Boolean(lastBotMessageId),
          dedupeKey: `${event.chatId}:event:${event.eventId}:followup:${idx}`,
          taskId: task.id,
          kind: 'event_followup',
          allowAcceptedInbound
        });
        if (!extraRes?.duplicate) {
          agent.recordWaDeliveryOutcome?.({
            taskId: task.id,
            conversationId: event.chatId,
            chatId: event.chatId,
            kind: 'event_followup',
            ok: Boolean(extraRes?.ok),
            messageId: extraRes?.messageId || null,
            quotedMessageId: lastBotMessageId || null,
            textPreview: extra.text,
            errorCode: extraRes?.ok ? null : (extraRes?.errorCode || 'WHATSAPP_REPLY_FAILED'),
            reason: extraRes?.ok ? '' : (extraRes?.error || 'WhatsApp send failed')
          });
        }
        if (extraRes?.ok) recordSentEventMsg(extra.text, extraRes.messageId || null);
        else if (!extraRes?.duplicate) eventDeliveryFailed = true;
      }
      selector.noteReplySent(event.chatId);
      if (eventDeliveryFailed) {
        const toolCompleted = store.listTaskTraces?.(task.id)?.some(trace => trace.event === 'tool.result') || false;
        updateEventInbound(toolCompleted ? 'needs_attention' : 'retryable', task.id, 'One or more event replies were not delivered.');
      } else updateEventInbound('completed', task.id);
    } else if (current?.status === 'failed') {
      const toolCompleted = store.listTaskTraces?.(task.id)?.some(trace => trace.event === 'tool.result') || false;
      const retryableProviderFailure = ['PROVIDER_TRANSIENT', 'PROVIDER_TIMEOUT', 'PROVIDER_UNREACHABLE'].includes(current.errorCode);
      updateEventInbound(retryableProviderFailure && !toolCompleted ? 'retryable' : 'needs_attention', task.id, `Task failed (${current.errorCode || 'unknown'}).`);
    }
  };
  const handleInboundEvent = async event => {
    if (!event || typeof event !== 'object' || shuttingDown) return;
    const preflight = await preflightInboundEvent(event);
    if (!preflight || preflight.skip || shuttingDown) return;
    const key = String(event.chatId || 'default');
    let queue = chatQueues.get(key);
    if (!queue) {
      queue = { active: 0, pending: [], promises: new Set() };
      chatQueues.set(key, queue);
    }
    return new Promise(resolveEvent => {
      const start = () => {
        queue.active += 1;
        activeInboundCount += 1;
        let work;
        work = Promise.resolve().then(() => processInboundEvent(event, preflight)).catch(error => {
          if (event?.eventId && event?.chatId) {
            const ledger = store.getInboundMessage?.(event.chatId, event.eventId);
            const traces = ledger?.taskId ? store.listTaskTraces?.(ledger.taskId) || [] : [];
            const status = traces.some(trace => trace.event === 'tool.result') ? 'needs_attention' : 'retryable';
            store.updateInboundMessage?.({ conversationId: event.chatId, messageId: event.eventId, status, taskId: ledger?.taskId || null, error: error?.message || 'Unexpected event-processing failure.' });
            store.markWhatsAppEventHandled?.(event.eventId, status !== 'retryable');
          }
          if (!shuttingDown) {
            store.diagnostic({ level: 'error', code: error?.code || 'WHATSAPP_EVENT_FAILED', summary: 'Unexpected error handling inbound WhatsApp socket event.', correlationId: event?.eventId });
          }
        }).finally(() => {
          queue.active -= 1;
          activeInboundCount -= 1;
          queue.promises.delete(work);
          if (queue.active === 0 && queue.pending.length === 0 && chatQueues.get(key) === queue) chatQueues.delete(key);
          drainInboundQueues();
          resolveEvent();
        });
        queue.promises.add(work);
      };
      queue.pending.push(start);
      drainInboundQueues();
    });
  };
  let pendingWhatsAppRestartNotice = null;
  let sendingRestartNotice = false;
  const maybeSendRestartCompletionNotice = async () => {
    if (!pendingWhatsAppRestartNotice || sendingRestartNotice || shuttingDown) return;
    if (selectedAdapter?.state?.().state !== 'paired' || !selectedAdapter?.sendText) return;
    sendingRestartNotice = true;
    const notice = pendingWhatsAppRestartNotice;
    pendingWhatsAppRestartNotice = null;
    try {
      const shortBefore = notice.previousCommit ? notice.previousCommit.slice(0, 7) : null;
      const shortAfter = notice.targetCommit ? notice.targetCommit.slice(0, 7) : null;
      const isUpdateRestart = notice.kind === 'update' && notice.updated && shortBefore && shortAfter;
      const fallback = isUpdateRestart
        ? `Pulled the latest updates (${shortBefore} -> ${shortAfter}) and restarted cleanly—back online.`
        : 'Restarted cleanly and back online.';
      await deliverModelSystemNotification({
        kind: isUpdateRestart ? 'update_restart_complete' : 'restart_complete',
        chatId: notice.conversationId,
        event: {
          restartKind: notice.kind || 'restart',
          updated: Boolean(notice.updated),
          ...(shortBefore ? { previousCommit: shortBefore } : {}),
          ...(shortAfter ? { targetCommit: shortAfter } : {}),
          source: notice.source || 'system'
        },
        dedupeKey: `system-restart-complete:${notice.requestedAt || 'latest'}`,
        taskId: `restart-${Date.now()}`,
        allowOwnerPolicyChange: true,
        allowAcceptedInbound: true,
        allowSuppress: false,
        allowVoice: false,
        allowReaction: false,
        fallbackText: fallback
      });
    } finally {
      sendingRestartNotice = false;
    }
  };
  const onGatewayState = snapshot => {
    if (!snapshot?.state || !['unpaired', 'pairing', 'reconnecting', 'paired', 'logged_out', 'failed'].includes(snapshot.state)) return;
    agent?.recordGatewayConnectionState?.(snapshot.state);
    const hint = snapshot.state === 'paired'
      ? 'Live WhatsApp session connected.'
      : snapshot.state === 'pairing'
      ? 'WhatsApp pairing is starting. The code is private; display it only on this local dashboard.'
      : null;
    store.setPairing({ state: snapshot.state, mode: snapshot.adapter, sessionHint: hint, lastErrorCode: snapshot.lastErrorCode || null });
    if (snapshot.state === 'paired') {
      maybeSendRestartCompletionNotice().catch(() => {});
      agent?.taskComm?.flushPendingDeliveries?.().catch(() => {});
    }
  };
  if (process.env.EMMA_WHATSAPP_MODE && process.env.EMMA_WHATSAPP_MODE !== 'live') throw new Error('Unsupported EMMA_WHATSAPP_MODE; remove it and use the live WhatsApp adapter.');
  const savedPairingSettings = pairingSettingsForStore(store);
  const rawSyncInboundWindowMs = Number(process.env.EMMA_SYNC_INBOUND_MAX_AGE_MS);
  const syncInboundWindowMs = Number.isFinite(rawSyncInboundWindowMs) && rawSyncInboundWindowMs > 0
    ? rawSyncInboundWindowMs
    : 6 * 60 * 60_000;
  const handleHistorySyncBatch = async batch => {
    const rawMessages = Array.isArray(batch?.messages) ? batch.messages : [];
    const sortedMessages = [...rawMessages]
      .filter(m => m && typeof m.chatId === 'string' && m.chatId.trim() && (typeof m.text === 'string' && m.text.trim() || m?.meta?.mediaKind || m?.mediaKind))
      .sort((a, b) => {
        const tsA = Date.parse(a.timestampIso || '') || (Number(a.timestampSec || 0) > 0 ? Number(a.timestampSec) * 1000 : 0);
        const tsB = Date.parse(b.timestampIso || '') || (Number(b.timestampSec || 0) > 0 ? Number(b.timestampSec) * 1000 : 0);
        return tsA - tsB;
      });

    let inserted = 0;
    let skippedDuplicate = 0;
    let triggersMatched = 0;
    const touchedChats = new Set();
    const touchedPriority = new Map();
    const inboundByChat = new Map();
    const isAppendBatch = batch?.trigger === 'socket_append';

    for (const msg of sortedMessages) {
      if (shuttingDown) break;
      const conv = String(msg.chatId).trim();
      if (conv === 'status@broadcast' || conv.endsWith('@newsletter')) continue;

      if (msg.messageId && store.getConversationMessageById?.(conv, msg.messageId)) {
        skippedDuplicate += 1;
        continue;
      }

      const details = await resolveInboundMessageDetails(msg);
      if (!details.valid) continue;

      const parsedIso = Date.parse(msg.timestampIso || '');
      const tsMs = Number.isFinite(parsedIso) && parsedIso > 0
        ? parsedIso
        : (Number(msg.timestampSec || 0) > 0 ? Number(msg.timestampSec) * 1000 : Date.now());
      const createdAt = new Date(tsMs).toISOString();
      const effectiveIsAppend = isAppendBatch || msg?.rawType === 'append';
      const syncType = String(msg?.syncType || batch?.syncType || 'RECENT');
      const isFreshSyncInbound = !details.isSelfSender && (Date.now() - tsMs) <= syncInboundWindowMs;
      const extraMetadata = {
        rawType: msg?.rawType || (effectiveIsAppend ? 'append' : 'history'),
        ...(msg?.meta?.mentionedSelf ? { mentionedSelf: true } : {}),
        ...(details.repliedToSelf ? { repliedToSelf: true } : {}),
        fromSelf: details.isSelfSender,
        historySync: true,
        lightweight: true,
        syncType,
        timestampSec: Number(msg?.timestampSec || 0) > 0 ? Number(msg.timestampSec) : Math.floor(tsMs / 1000)
      };

      // Route fresh, authorized, non-self synced messages through EMMA's full normal inbound pipeline.
      if (isFreshSyncInbound && details.validDestination && details.auth.allowed && !shuttingDown) {
        touchedChats.add(conv);
        if (!inboundByChat.has(conv)) inboundByChat.set(conv, []);
        inboundByChat.get(conv).push({
          msg,
          details,
          createdAt,
          extraMetadata,
          incrementUnread: true
        });
        continue;
      }

      // Self echoes and older historical backfill are stored silently as context without waking EMMA or flooding logs.
      if (!details.isSelfSender && msg.messageId) {
        const claim = store.claimInboundMessage?.({ conversationId: conv, messageId: msg.messageId });
        if (claim && !claim.claimed) {
          skippedDuplicate += 1;
          continue;
        }
      }

      const storedId = store.addConversationMessage({
        conversationId: conv,
        senderId: details.isSelfSender ? 'emma' : details.actorId,
        senderName: details.senderName,
        senderRole: details.isSelfSender ? 'assistant' : (details.auth.allowed ? details.auth.role : 'participant'),
        role: details.isSelfSender ? 'assistant' : 'user',
        content: details.transcriptContent,
        messageType: details.effectiveMediaKind || (msg?.text ? 'text' : 'history'),
        metadata: {
          ...extraMetadata,
          socketEvent: details.inboundMessageEvent.socketEvent,
          protocolType: details.inboundMessageEvent.protocolType,
          isVoiceNote: details.inboundMessageEvent.isVoiceNote,
          isViewOnce: details.inboundMessageEvent.isViewOnce,
          ...(details.inboundMessageEvent.viewOnceUnavailable ? { viewOnceUnavailable: true } : {}),
          quotedMessageId: msg?.meta?.quotedMessageId || null,
          mediaKind: details.effectiveMediaKind
        },
        attachments: [],
        messageId: msg.messageId || null,
        createdAt
      });

      if (!storedId) {
        if (!details.isSelfSender && msg.messageId) {
          store.updateInboundMessage?.({ conversationId: conv, messageId: msg.messageId, status: 'ignored', error: 'empty_sync_content' });
        }
        continue;
      }

      inserted += 1;
      touchedChats.add(conv);
      const prevTouch = touchedPriority.get(conv) || '';
      if (!prevTouch || createdAt > prevTouch) touchedPriority.set(conv, createdAt);

      if (!details.isSelfSender && msg.messageId) {
        store.updateInboundMessage?.({
          conversationId: conv,
          messageId: msg.messageId,
          status: 'ignored',
          error: null
        });
      }
    }

    for (const [conv, lastAt] of touchedPriority.entries()) {
      const existing = store.getChatPriority?.(conv);
      const nextLast = !existing?.lastMessageAt || lastAt > existing.lastMessageAt ? lastAt : existing.lastMessageAt;
      store.setChatPriority?.(conv, { lastMessageAt: nextLast });
    }

    // Run distinct chats concurrently while preserving strict chronological order inside each chat.
    await Promise.all([...inboundByChat.values()].map(async entries => {
      for (const entry of entries) {
        if (shuttingDown) break;
        await handleInbound(entry.msg, {
          fromHistorySync: true,
          preflightDetails: entry.details,
          createdAt: entry.createdAt,
          extraMetadata: entry.extraMetadata,
          incrementUnread: entry.incrementUnread,
          onPreflightOutcome: outcome => {
            if (outcome?.duplicate) skippedDuplicate += 1;
            if (outcome?.inserted) inserted += 1;
            if (outcome?.triggersMatched > 0) triggersMatched += outcome.triggersMatched;
          }
        });
      }
    }));

    const res = {
      inserted,
      skippedDuplicate,
      chatsTouched: touchedChats.size,
      triggersMatched
    };
    if (res.inserted > 0) {
      broadcastSse?.('activity', { topic: 'history_sync', inserted: res.inserted, chatsTouched: res.chatsTouched });
    }
    return res;
  };
  const getHistorySyncAnchors = ({ limit } = {}) => store.listHistorySyncAnchors ? store.listHistorySyncAnchors({ limit }) : [];
  selectedAdapter = adapter || new BaileysAdapter({
    home: actualHome,
    onMessage: message => handleInbound(message),
    onEvent: event => handleInboundEvent(event),
    onState: onGatewayState,
    onHistorySync: handleHistorySyncBatch,
    getHistorySyncAnchors,
    appLogger,
    browserProfile: savedPairingSettings.deviceProfile
  });
  if (!selectedAdapter.liveIntegration) throw new Error('A live WhatsApp adapter is required.');
  if (selectedAdapter.liveIntegration && selectedAdapter.onMessage !== undefined) selectedAdapter.onMessage = message => handleInbound(message);
  if (selectedAdapter.liveIntegration && selectedAdapter.onEvent !== undefined) selectedAdapter.onEvent = event => handleInboundEvent(event);
  if (selectedAdapter.liveIntegration && selectedAdapter.onState !== undefined) selectedAdapter.onState = onGatewayState;
  if (selectedAdapter.liveIntegration && selectedAdapter.onHistorySync !== undefined) selectedAdapter.onHistorySync = handleHistorySyncBatch;
  if (selectedAdapter.liveIntegration && selectedAdapter.getHistorySyncAnchors !== undefined) selectedAdapter.getHistorySyncAnchors = getHistorySyncAnchors;
  const pairing = new PairingCoordinator({ store, adapter: selectedAdapter });
  if (selectedAdapter.initialize) await selectedAdapter.initialize();
  if (selectedAdapter.state?.().state === 'paired' && store.getPairing().state !== 'paired') store.setPairing({ state: 'paired', mode: selectedAdapter.kind, sessionHint: 'Saved WhatsApp session loaded.' });
  let localSession = newSessionSecret();
  const configuredDashboardToken = (typeof dashboardToken === 'string' && dashboardToken.trim())
    ? dashboardToken.trim()
    : (String(process.env.EMMA_DASHBOARD_TOKEN || '').trim());
  const activeDashboardToken = configuredDashboardToken || newSessionSecret();
  // If no dashboard token was configured (neither argument nor env var),
  // the local dashboard stays open without auth. Requiring auth with an
  // unknowable random secret would lock the user out permanently.
  const requireDashboardAuth = Boolean(authRequired && configuredDashboardToken);
  const envFile = resolve(actualHome, '.env');
  const configuredSettings = store.getSettings();
  const recoveredSettings = recoverStoredSettings(configuredSettings.runtime);
  settings = recoveredSettings.settings;
  if (recoveredSettings.recovered) {
    const updatedAt = new Date().toISOString();
    store.setSetting('runtime', settings);
    store.setSetting('runtimeUpdatedAt', updatedAt);
    store.diagnostic({ level: 'warn', code: 'UNSUPPORTED_PROVIDER_RESET', summary: 'Saved settings selected a provider that is no longer implemented. Runtime settings were reset to the OpenAI default; configure a supported provider to use the agent.' });
    store.audit({ action: 'settings.unsupported-provider-reset', details: { provider: 'unsupported', resetTo: settings.provider } });
  }
  // Preserve saved chat policies exactly across restarts. Missing fields receive defaults via validateChatAccess;
  // an explicit owner-selected tagged_only mode must never be silently upgraded to adaptive.
  // A crash or restart leaves tasks 'running' forever; close them honestly before accepting new work.
  const interruptedTasks = store.sweepStuckTasks();
  if (interruptedTasks) store.diagnostic({ level: 'warn', code: 'TASK_INTERRUPTED', summary: `${interruptedTasks} task(s) were reconciled after restart: claims with no completed tools are retryable; tasks that may have side effects are preserved for review.` });
  const capabilityActivation = await activateCapabilities({ repoRoot, home: actualHome, logger: appLogger });
  capabilityTools = capabilityActivation.tools;
  if (!capabilityActivation.ok) store.diagnostic({ level: 'warn', code: 'CAPABILITY_OVERLAY_REJECTED', summary: 'The Emma capabilities branch was not activated; the previous validated capability set remains active.' });
  const pendingRestart = store.getSetting('system.pendingUpdateRestart');
  if (pendingRestart && typeof pendingRestart === 'object') {
    store.setSetting('system.pendingUpdateRestart', null);
    const completedAt = new Date().toISOString();
    store.setSetting('system.lastCompletedRestart', { ...pendingRestart, completedAt });
    const shortBefore = pendingRestart.previousCommit ? String(pendingRestart.previousCommit).slice(0, 7) : null;
    const shortAfter = pendingRestart.targetCommit ? String(pendingRestart.targetCommit).slice(0, 7) : null;
    store.diagnostic({
      level: 'info',
      code: pendingRestart.kind === 'update' ? 'SYSTEM_UPDATE_RESTART_COMPLETED' : 'SYSTEM_RESTART_COMPLETED',
      summary: pendingRestart.kind === 'update' && pendingRestart.updated && shortBefore && shortAfter
        ? `Update restart completed (${shortBefore} -> ${shortAfter}) via git pull and ./run.sh.`
        : 'Service restart completed cleanly via ./run.sh.'
    });
    store.audit({
      action: 'system.restart.completed',
      details: {
        kind: pendingRestart.kind || 'restart',
        source: pendingRestart.source || 'unknown',
        updated: Boolean(pendingRestart.updated),
        previousCommit: pendingRestart.previousCommit || null,
        targetCommit: pendingRestart.targetCommit || null
      }
    });
    if (typeof pendingRestart.conversationId === 'string' && /@(?:s\.whatsapp\.net|g\.us|lid)$/i.test(pendingRestart.conversationId)) {
      pendingWhatsAppRestartNotice = pendingRestart;
    }
  }
  const deliverCapabilityNotification = async (notification) => {
    if (!notification || notification.validated !== true || notification.saved !== true) return;
    if (notification.action === 'proposed') return;
    const text = String(notification.message || '').trim();
    if (!text) return;
    const notifId = notification.id || null;
    const userChat = notification.conversationId && notification.conversationId !== 'local-dashboard'
      ? String(notification.conversationId)
      : null;
    const allowedNumbers = store.getSetting('whatsapp.allowedNumbers') || [];
    const ownerDigits = allowedNumbers.length ? String(allowedNumbers[0] || '').replace(/\D/g, '') : '';
    const ownerChat = ownerDigits ? `${ownerDigits}@s.whatsapp.net` : null;
    const userIsOwnerChat = Boolean(userChat && ownerChat && userChat.toLowerCase() === ownerChat.toLowerCase());

    let deliveredUser = false;
    let deliveredOwner = false;
    if (selectedAdapter?.sendText) {
      if (userChat) {
        try {
          const sent = await deliverModelSystemNotification({
            kind: 'capability_notification',
            chatId: userChat,
            event: {
              audience: userIsOwnerChat ? 'owner' : 'user',
              title: notification.title || '',
              action: notification.action || '',
              notificationKind: notification.kind || '',
              summary: text
            },
            dedupeKey: `${userChat}:capnotif:${notification.dedupeKey}`,
            taskId: notification.taskId || notifId || 'capability',
            allowOwnerPolicyChange: userIsOwnerChat,
            allowAcceptedInbound: true,
            allowSuppress: true,
            allowVoice: false,
            allowReaction: false,
            fallbackText: text
          });
          if (sent?.ok) {
            deliveredUser = true;
            if (userIsOwnerChat) deliveredOwner = true;
          }
        } catch {}
      }
      if (ownerChat && !userIsOwnerChat && !deliveredOwner) {
        try {
          const sentOwner = await deliverModelSystemNotification({
            kind: 'capability_notification',
            chatId: ownerChat,
            event: {
              audience: 'owner',
              sourceChat: userChat || 'dashboard',
              title: notification.title || '',
              action: notification.action || '',
              notificationKind: notification.kind || '',
              summary: text
            },
            dedupeKey: `${ownerChat}:capnotif:${notification.dedupeKey}`,
            taskId: notification.taskId || notifId || 'capability',
            allowOwnerPolicyChange: true,
            allowAcceptedInbound: true,
            allowSuppress: true,
            allowVoice: false,
            allowReaction: false,
            fallbackText: text
          });
          if (sentOwner?.ok) deliveredOwner = true;
        } catch {}
      }
    }
    if (notifId && (deliveredUser || deliveredOwner)) {
      try { store.markCapabilityNotificationDelivered?.(notifId, { user: deliveredUser, owner: deliveredOwner }); } catch {}
    }
  };
  const deliverRepairNotification = async (notification) => {
    if (!notification || !notification.problem || !notification.actionTaken) return;
    if (notification.repairStatus === 'completed' && notification.verified !== true) return;
    const text = String(notification.message || '').trim();
    if (!text) return;
    const notifId = notification.id || null;
    const userChat = notification.conversationId && notification.conversationId !== 'local-dashboard'
      ? String(notification.conversationId)
      : null;
    const allowedNumbers = store.getSetting('whatsapp.allowedNumbers') || [];
    const ownerDigits = allowedNumbers.length ? String(allowedNumbers[0] || '').replace(/\D/g, '') : '';
    const ownerChat = ownerDigits ? `${ownerDigits}@s.whatsapp.net` : null;
    const userIsOwnerChat = Boolean(userChat && ownerChat && userChat.toLowerCase() === ownerChat.toLowerCase());

    let deliveredUser = false;
    let deliveredOwner = false;
    if (selectedAdapter?.sendText) {
      if (userChat) {
        try {
          const sent = await deliverModelSystemNotification({
            kind: 'repair_notification',
            chatId: userChat,
            event: {
              audience: userIsOwnerChat ? 'owner' : 'user',
              category: notification.category || '',
              repairStatus: notification.repairStatus || '',
              verified: Boolean(notification.verified),
              problem: String(notification.problem || '').slice(0, 300),
              actionTaken: String(notification.actionTaken || '').slice(0, 300),
              summary: text
            },
            dedupeKey: `${userChat}:repairnotif:${notification.dedupeKey}`,
            taskId: notification.taskId || notifId || 'repair',
            allowOwnerPolicyChange: userIsOwnerChat,
            allowAcceptedInbound: true,
            allowSuppress: true,
            allowVoice: false,
            allowReaction: false,
            fallbackText: text
          });
          if (sent?.ok) {
            deliveredUser = true;
            if (userIsOwnerChat) deliveredOwner = true;
          }
        } catch {}
      }
      if (ownerChat && !userIsOwnerChat && !deliveredOwner) {
        try {
          const sentOwner = await deliverModelSystemNotification({
            kind: 'repair_notification',
            chatId: ownerChat,
            event: {
              audience: 'owner',
              sourceChat: userChat || 'dashboard',
              category: notification.category || '',
              repairStatus: notification.repairStatus || '',
              verified: Boolean(notification.verified),
              problem: String(notification.problem || '').slice(0, 300),
              actionTaken: String(notification.actionTaken || '').slice(0, 300),
              summary: text
            },
            dedupeKey: `${ownerChat}:repairnotif:${notification.dedupeKey}`,
            taskId: notification.taskId || notifId || 'repair',
            allowOwnerPolicyChange: true,
            allowAcceptedInbound: true,
            allowSuppress: true,
            allowVoice: false,
            allowReaction: false,
            fallbackText: text
          });
          if (sentOwner?.ok) deliveredOwner = true;
        } catch {}
      }
    }
    if (notifId && (deliveredUser || deliveredOwner)) {
      try { store.markSystemRepairNotificationDelivered?.(notifId, { user: deliveredUser, owner: deliveredOwner }); } catch {}
    }
  };
  resources = providedResources || createResourceManager({
    home: join(actualHome, 'resources'),
    repoRoot,
    sandbox,
    logger: appLogger,
    onNotify: (notif) => deliverCapabilityNotification({
      validated: true,
      saved: true,
      action: notif.kind || 'resource_updated',
      kind: notif.kind || 'resource_updated',
      title: notif.title || 'Resource update',
      message: `${notif.title || 'Resource updated'}: ${notif.reason || ''}${notif.source ? ` (source: ${notif.source})` : ''}`.trim(),
      taskId: notif.taskId || null,
      conversationId: notif.conversationId || 'local-dashboard',
      dedupeKey: `resource:${notif.kind || 'update'}:${notif.title || 'item'}:${Date.now()}`
    })
  });
  await resources.init().catch(err => {
    appLogger.warn('RESOURCES', 'Resource intelligence initialization degraded', { error: err?.message || String(err) });
  });
  if (!agentProvider) agentProvider = createModelProvider({ settings, logger: appLogger });
  agent = new AgentRuntime({ store, settings, workspace: actualAgentRoot, provider: agentProvider, gateway: selectedAdapter, waEventRuntime, updater, hardware, rateRegulator, sandbox, resources, repoRoot, home: actualHome, capabilities: capabilityActivation.tools, reviewResponses, logger: appLogger, onCapabilityNotification: deliverCapabilityNotification, onRepairNotification: deliverRepairNotification });
  agent.taskComm?.setDeliverFn?.(async ({ conversationId, text, quoteMessageId, fromMe, dedupeKey, taskId, eventType }) =>
    sendSafeReply(conversationId, text, taskId || 'task-comm', {
      quotedMessageId: quoteMessageId || null,
      fromMe: Boolean(fromMe),
      dedupeKey,
      taskId,
      kind: eventType === 'task_completed' ? 'final' : 'progress',
      allowAcceptedInbound: true
    })
  );
  await waEventRuntime.startEnabled().catch(err => appLogger.warn?.('WA_MOD', `Startup module recovery error: ${err?.message || err}`));
  agent.recordGatewayConnectionState?.(selectedAdapter.state?.().state);
  if (selectedAdapter.state?.().state === 'paired') {
    agent.taskComm?.flushPendingDeliveries?.().catch(() => {});
  }
  scheduler = new ScheduledTaskService({
    store,
    agent,
    gateway: selectedAdapter,
    workspace: actualAgentRoot,
    home: actualHome,
    repoRoot,
    updater,
    settings,
    capabilities: capabilityActivation.tools,
    hardware,
    executeTool,
    deterministicToolCheck: (toolName, toolArgs, ctx) => agent?.deterministicToolCheck?.(toolName, toolArgs, {
      actorId: ctx?.actorId || 'local-owner',
      actorRole: ctx?.actorRole || 'owner',
      conversationId: ctx?.conversationId || 'local-dashboard',
      goal: ctx?.goal || '',
      screeningContext: { fastDirectOwnerAction: true }
    }),
    sendReply: (chatId, text, options) => sendSafeReply(chatId, text, options?.taskId || options?.dedupeKey, options),
    logger: appLogger
  });
  agent.scheduler = scheduler;
  await scheduler.start();
  if (pendingWhatsAppRestartNotice && selectedAdapter.state?.().state === 'paired') {
    maybeSendRestartCompletionNotice().catch(() => {});
  }
  const sseClients = new Set();
  const ssePending = new Map();
  const writeSseFrame = (event, data = {}) => {
    if (sseClients.size === 0 || shuttingDown) return;
    const frame = `event: ${event}\ndata: ${JSON.stringify({ ...data, at: Date.now() })}\n\n`;
    for (const client of [...sseClients]) {
      try {
        client.res.write(frame);
      } catch {
        clearInterval(client.heartbeat);
        sseClients.delete(client);
      }
    }
  };
  const broadcastSse = (event, data = {}) => {
    if (sseClients.size === 0 || shuttingDown) return;
    if (ssePending.has(event)) return;
    const timer = setTimeout(() => {
      const payload = ssePending.get(event)?.data || data;
      ssePending.delete(event);
      writeSseFrame(event, payload);
    }, 60);
    timer.unref?.();
    ssePending.set(event, { timer, data });
  };
  const unsubscribeStoreSse = store.onChange?.((topic, payload) => {
    if (topic === 'pairing') {
      broadcastSse('pairing', payload || {});
    } else if (topic === 'settings') {
      broadcastSse('status', payload || {});
      broadcastSse('sessions', payload || {});
    } else if (topic === 'task' || topic === 'schedule' || topic === 'message') {
      broadcastSse('activity', { topic, ...(payload || {}) });
    }
  }) || null;

  const buildSessionCookieHeader = (req, value, maxAge = 43200) => {
    const isHttps = String(req.headers['x-forwarded-proto'] || '').includes('https') || Boolean(req.socket.encrypted) || String(req.headers.referer || '').startsWith('https://') || String(req.headers.origin || '').startsWith('https://');
    const isIframeOrManagedHttps = isHttps && (req.headers['sec-fetch-dest'] === 'iframe' || Boolean(process.env.APPLET_ID || process.env.K_SERVICE));
    const sameSite = isIframeOrManagedHttps ? 'SameSite=None; Secure' : `SameSite=Strict${isHttps ? '; Secure' : ''}`;
    return `emma.local=${encodeURIComponent(value)}; Path=/; HttpOnly; ${sameSite}; Max-Age=${maxAge}`;
  };
  const hasValidBearerToken = (req) => {
    const authHeader = String(req.headers.authorization || '').trim();
    if (!authHeader.toLowerCase().startsWith('bearer ')) return false;
    const supplied = authHeader.slice(7).trim();
    return Boolean(supplied && constantTimeEqual(supplied, activeDashboardToken));
  };
  const isAuthorizedRequest = (req) => {
    if (!requireDashboardAuth) return true;
    if (hasValidBearerToken(req)) return true;
    const cookie = cookieValue(req.headers.cookie, 'emma.local');
    return Boolean(cookie && constantTimeEqual(cookie, localSession));
  };

  const server = httpCreateServer(async (req, res) => {
    const correlationId = randomUUID();
    try {
      if (!isAllowedHost(req.headers.host, { bindHost: host, allowRemote, trustedHosts })) {
        return send(res, 403, { error: { code: 'HOST_REJECTED', summary: 'Invalid Host header rejected.' } });
      }
      const origin = getRequestOrigin(req);
      const url = new URL(req.url || '/', origin);
      const isApi = url.pathname.startsWith('/api/');
      if (req.method === 'GET' && url.pathname === '/api/health') return send(res, 200, { ok: true, service: 'emma-control-plane', version: '0.1.0', storage: 'sqlite', pairingAdapter: pairing.adapter.kind, liveIntegration: Boolean(pairing.adapter.liveIntegration), host, port, remoteBindWarning: remote });
      if (isApi && req.method === 'GET' && url.pathname === '/api/auth/status') {
        return send(res, 200, { authenticated: isAuthorizedRequest(req), authRequired: requireDashboardAuth });
      }
      if (isApi && req.method === 'POST' && url.pathname === '/api/auth/login') {
        if (req.headers.origin && req.headers.origin !== origin) {
          return send(res, 403, { error: { code: 'ORIGIN_REJECTED', summary: 'Cross-origin request rejected.' } });
        }
        const body = await bodyJson(req);
        const token = typeof body?.token === 'string' ? body.token.trim() : '';
        if (!token || !constantTimeEqual(token, activeDashboardToken)) {
          return send(res, 401, { error: { code: 'INVALID_DASHBOARD_TOKEN', summary: 'Invalid dashboard access token.' } });
        }
        return send(res, 200, { authenticated: true, authRequired: requireDashboardAuth }, { 'set-cookie': buildSessionCookieHeader(req, localSession) });
      }
      if (isApi && req.method === 'POST' && url.pathname === '/api/auth/logout') {
        if (req.headers.origin && req.headers.origin !== origin) {
          return send(res, 403, { error: { code: 'ORIGIN_REJECTED', summary: 'Cross-origin request rejected.' } });
        }
        localSession = newSessionSecret();
        return send(res, 200, { authenticated: false, authRequired: requireDashboardAuth }, { 'set-cookie': buildSessionCookieHeader(req, '', 0) });
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        const bearerOk = hasValidBearerToken(req);
        // Reject cross-origin requests only when an Origin header is actually
        // present and doesn't match our own origin. Same-origin requests
        // without an Origin header must not be blocked here.
        if (req.headers.origin && req.headers.origin !== origin) {
          return send(res, 403, { error: { code: 'ORIGIN_REJECTED', summary: 'Cross-origin request rejected.' } });
        }
        if (!isAuthorizedRequest(req)) {
          return send(res, 401, { error: { code: 'AUTH_REQUIRED', summary: 'Sign in with your dashboard access token.' } });
        }
      }
      if (isApi && req.method === 'GET' && !isAuthorizedRequest(req)) {
        return send(res, 401, { error: { code: 'AUTH_REQUIRED', summary: 'Sign in with your dashboard access token.' } });
      }
      if (isApi && req.method === 'GET' && url.pathname === '/api/events') {
        if (shuttingDown) return send(res, 503, { error: { code: 'SERVER_CLOSING', summary: 'Server is shutting down.' } });
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
          'x-content-type-options': 'nosniff',
          'referrer-policy': 'no-referrer'
        });
        res.write(`event: ready\ndata: ${JSON.stringify({ ok: true, at: Date.now() })}\n\n`);
        const heartbeat = setInterval(() => {
          try { res.write(': ping\n\n'); } catch {
            clearInterval(heartbeat);
            sseClients.delete(client);
          }
        }, 25_000);
        heartbeat.unref?.();
        const client = { res, heartbeat };
        sseClients.add(client);
        const cleanupClient = () => {
          clearInterval(heartbeat);
          sseClients.delete(client);
        };
        req.once('close', cleanupClient);
        res.once('close', cleanupClient);
        return;
      }
      if (isApi && req.method === 'GET' && url.pathname === '/api/status') {
        const ownerNumberCount = (store.getSetting('whatsapp.allowedNumbers') || []).length;
        const hwSnapshot = hardware.snapshotSync();
        const sbStatus = sandbox?.status?.() || null;
        const resStatus = resources?.status?.() || null;
        return send(res, 200, {
          service: 'healthy',
          pairing: pairing.state(),
          settingsUpdatedAt: store.getSetting('runtimeUpdatedAt') || null,
          ownerNumberCount,
          allowedNumberCount: ownerNumberCount,
          hardware: { cpu: hwSnapshot.cpu, gpu: hwSnapshot.gpu, memory: hwSnapshot.memory, disk: hwSnapshot.disk, parallel: hwSnapshot.profile, workerPools: hardware.workerPoolStats?.() || null },
          sandbox: sbStatus ? { initialized: sbStatus.initialized, recommendedBackend: sbStatus.recommended?.backend || null, recommendedIsolation: sbStatus.recommended?.isolationLevel || null, environmentsCount: Array.isArray(sbStatus.environments) ? sbStatus.environments.length : 0, runningProcesses: Number(sbStatus.activeProcesses || 0) } : null,
          resources: resStatus ? { initialized: resStatus.initialized, stats: resStatus.stats, sources: resStatus.sources } : null,
          capabilities: [{ id: 'whatsapp.pair', availability: 'live', effects: ['whatsapp-account-link', 'whatsapp-messaging'] }, { id: 'whatsapp.agent', availability: 'owner-controlled', effects: ['autonomous-replies-under-owner-control'] }, { id: 'provider.configure', availability: 'settings-only' }],
          warnings: ['With zero owner numbers configured, WhatsApp access is locked. Once an owner is set, EMMA manages conversations under owner control.', 'WhatsApp auth state stays on this machine and is never returned by the API.', remote ? 'Remote bind is enabled; do not expose this server publicly.' : null].filter(Boolean)
        });
      }
      if (isApi && req.method === 'GET' && url.pathname === '/api/whatsapp/allowlist') return send(res, 200, { numbers: store.getSetting('whatsapp.allowedNumbers') || [], maxNumbers: MAX_ALLOWED_NUMBERS });
      if (isApi && req.method === 'PUT' && url.pathname === '/api/whatsapp/allowlist') {
        const body = await bodyJson(req);
        const numbers = validateAllowedNumbers(body.numbers);
        store.setSetting('whatsapp.allowedNumbers', numbers);
        store.audit({ action: 'whatsapp.allowlist.update', correlationId, details: { numberCount: numbers.length } });
        return send(res, 200, { numbers, maxNumbers: MAX_ALLOWED_NUMBERS, saved: true });
      }
      if (isApi && req.method === 'GET' && url.pathname === '/api/whatsapp/access/presets') {
        return send(res, 200, { presets: listChatScenarioPresets() });
      }
      if (isApi && req.method === 'GET' && url.pathname === '/api/whatsapp/access') {
        return send(res, 200, { ...chatAccessPolicy(store), ownerCount: (store.getSetting('whatsapp.allowedNumbers') || []).length });
      }
      if (isApi && req.method === 'PATCH' && url.pathname === '/api/whatsapp/access') {
        const patch = await bodyJson(req);
        const nextPolicy = applyChatAccessPatch(chatAccessPolicy(store), patch);
        store.setSetting('whatsapp.chatAccess', nextPolicy);
        store.audit({
          action: 'whatsapp.chatAccess.patch',
          correlationId,
          details: {
            dmPolicy: nextPolicy.dmPolicy,
            groupPolicy: nextPolicy.groupPolicy,
            channelPolicy: nextPolicy.channelPolicy,
            groupReadMode: nextPolicy.groupReadMode,
            groupTaggerMode: nextPolicy.groupTagging.mode,
            overrideCount: Object.keys(nextPolicy.chatOverrides || {}).length,
            customChatPolicyCount: Object.keys(nextPolicy.customPolicies?.chats || {}).length,
            nonOwnerTools: nextPolicy.nonOwnerTools
          }
        });
        return send(res, 200, { ...nextPolicy, saved: true });
      }
      if (isApi && req.method === 'PUT' && url.pathname === '/api/whatsapp/access') {
        const submittedPolicy = await bodyJson(req);
        const nextPolicy = validateChatAccess({ ...chatAccessPolicy(store), ...submittedPolicy });
        store.setSetting('whatsapp.chatAccess', nextPolicy);
        store.audit({ action: 'whatsapp.chatAccess.update', correlationId, details: { dmPolicy: nextPolicy.dmPolicy, groupPolicy: nextPolicy.groupPolicy, groupReadMode: nextPolicy.groupReadMode, groupTaggerMode: nextPolicy.groupTagging.mode, groupTaggerNumberCount: nextPolicy.groupTagging.numbers.length, nonOwnerTools: nextPolicy.nonOwnerTools } });
        return send(res, 200, { ...nextPolicy, saved: true });
      }
      if (isApi && req.method === 'GET' && url.pathname === '/api/capability-notifications') {
        const limit = Number(url.searchParams.get('limit') || 30);
        return send(res, 200, { notifications: store.listCapabilityNotifications({ limit }) });
      }
      if (isApi && req.method === 'GET' && url.pathname === '/api/repair-notifications') {
        const category = url.searchParams.get('category') || null;
        const status = url.searchParams.get('status') || null;
        const limit = Number(url.searchParams.get('limit') || 30);
        return send(res, 200, { notifications: store.listSystemRepairNotifications({ category, status, limit }) });
      }
      if (isApi && req.method === 'GET' && url.pathname === '/api/reflections') {
        const status = url.searchParams.get('status') || null;
        const destination = url.searchParams.get('destination') || null;
        const limit = Number(url.searchParams.get('limit') || 30);
        return send(res, 200, { reflections: store.listTaskReflections({ status, destination, limit }) });
      }
      if (isApi && req.method === 'GET' && url.pathname === '/api/whatsapp/events') {
        const eventFilter = url.searchParams.get('event') || null;
        const rawDirection = String(url.searchParams.get('direction') || '').trim().toLowerCase();
        const directionFilter = rawDirection === 'inbound' || rawDirection === 'outbound' ? rawDirection : null;
        const chatFilter = url.searchParams.get('chatId') || null;
        const actionableOnly = ['1', 'true'].includes(String(url.searchParams.get('actionableOnly') || url.searchParams.get('actionable') || '').toLowerCase());
        const rawLimit = Number.parseInt(url.searchParams.get('limit') || '30', 10);
        const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(100, rawLimit)) : 30;
        return send(res, 200, { events: store.listWhatsAppEvents({ event: eventFilter, direction: directionFilter, conversationId: chatFilter, actionableOnly, limit }) });
      }
      if (isApi && req.method === 'GET' && url.pathname === '/api/whatsapp/modules') {
        return send(res, 200, { rootDir: waEventRuntime.rootDir, status: waEventRuntime.status(), modules: waEventRuntime.list() });
      }
      if (isApi && req.method === 'POST' && url.pathname === '/api/whatsapp/modules') {
        const body = await bodyJson(req, { maxBytes: 256 * 1024 });
        const created = await waEventRuntime.create({
          id: body.id || body.name,
          name: body.name || body.id,
          code: body.code ?? '',
          files: body.files || null,
          entry: body.entry || null,
          description: body.description || '',
          enabled: body.enabled !== false,
          bypassReadMode: Boolean(body.bypassReadMode),
          timeoutMs: body.timeoutMs,
          maxConsecutiveErrors: body.maxConsecutiveErrors,
          ownerActorId: 'local-owner',
          start: body.start !== false && body.enabled !== false
        });
        store.audit({ action: 'whatsapp.module.create', correlationId, details: { id: created.id } });
        return send(res, 201, created);
      }
      if (isApi && url.pathname.startsWith('/api/whatsapp/modules/')) {
        const rest = url.pathname.slice('/api/whatsapp/modules/'.length).split('/').filter(Boolean);
        const modId = rest[0] ? decodeURIComponent(rest[0]) : '';
        const subAction = rest[1] ? decodeURIComponent(rest[1]).toLowerCase() : '';
        if (!modId) return send(res, 400, { error: { code: 'INVALID_MODULE_ID', summary: 'Provide a module id.' } });
        if (req.method === 'GET' && !subAction) {
          const mod = waEventRuntime.get(modId);
          if (!mod) return send(res, 404, { error: { code: 'WA_MODULE_NOT_FOUND', summary: `No WhatsApp module "${modId}" exists.` } });
          return send(res, 200, mod);
        }
        if (req.method === 'GET' && subAction === 'logs') {
          const limit = Number.parseInt(url.searchParams.get('limit') || '80', 10) || 80;
          return send(res, 200, { moduleId: modId, logs: waEventRuntime.logs({ moduleId: modId, limit }) });
        }
        if (req.method === 'PUT' && !subAction) {
          const body = await bodyJson(req, { maxBytes: 256 * 1024 });
          const updated = await waEventRuntime.update({
            id: modId,
            name: body.name || null,
            code: body.code !== undefined ? body.code : undefined,
            files: body.files || null,
            description: body.description !== undefined ? body.description : undefined,
            enabled: body.enabled !== undefined ? Boolean(body.enabled) : undefined,
            bypassReadMode: body.bypassReadMode !== undefined ? Boolean(body.bypassReadMode) : undefined,
            timeoutMs: body.timeoutMs,
            maxConsecutiveErrors: body.maxConsecutiveErrors,
            reload: body.start !== false
          });
          store.audit({ action: 'whatsapp.module.update', correlationId, details: { id: modId } });
          return send(res, 200, updated);
        }
        if (req.method === 'DELETE' && !subAction) {
          const deleted = await waEventRuntime.delete(modId);
          store.audit({ action: 'whatsapp.module.delete', correlationId, details: { id: modId } });
          return send(res, 200, deleted);
        }
        if (req.method === 'POST' && ['start', 'stop', 'reload', 'enable', 'disable', 'test'].includes(subAction)) {
          const body = await bodyJson(req, { maxBytes: 256 * 1024 });
          let out;
          if (subAction === 'start' || subAction === 'reload') out = await waEventRuntime.reload(modId);
          else if (subAction === 'stop') out = await waEventRuntime.stop(modId);
          else if (subAction === 'enable') out = await waEventRuntime.update({ id: modId, enabled: true, reload: true });
          else if (subAction === 'disable') out = await waEventRuntime.update({ id: modId, enabled: false, reload: false });
          else if (subAction === 'test') out = await waEventRuntime.test({
            id: modId,
            eventName: body.eventName || null,
            payload: body.payload,
            message: body.message || null,
            event: body.event || null,
            raw: Boolean(body.raw),
            liveSocket: Boolean(body.liveSocket)
          });
          store.audit({ action: `whatsapp.module.${subAction}`, correlationId, details: { id: modId } });
          return send(res, 200, out);
        }
      }
      if (isApi && req.method === 'GET' && url.pathname === '/api/whatsapp/sessions') {
        const sessions = await pairing.listSessions();
        const activeState = pairing.state();
        return send(res, 200, {
          sessions,
          activeSessionId: selectedAdapter.kind || 'baileys',
          activeState: activeState.state,
          totalSessions: sessions.length
        });
      }
      if (isApi && req.method === 'DELETE' && (url.pathname.startsWith('/api/whatsapp/sessions/') || url.pathname === '/api/whatsapp/sessions')) {
        let sessionId = url.pathname.startsWith('/api/whatsapp/sessions/')
          ? decodeURIComponent(url.pathname.slice('/api/whatsapp/sessions/'.length)).trim()
          : '';
        if (!sessionId) {
          const body = await bodyJson(req).catch(() => ({}));
          sessionId = String(body.id || body.sessionId || selectedAdapter.kind || 'baileys').trim();
        }
        if (!sessionId || sessionId.includes('/') || sessionId.includes('..') || !/^[a-zA-Z0-9._-]+$/.test(sessionId)) {
          return send(res, 400, { error: { code: 'INVALID_SESSION_ID', summary: 'Provide a valid alphanumeric session name.' } });
        }
        const result = await pairing.deleteSession(sessionId);
        store.diagnostic({ level: 'info', code: 'SESSION_DELETED', summary: `WhatsApp session "${sessionId}" deleted and auth files cleared.`, correlationId });
        store.audit({ action: 'whatsapp.session.delete', correlationId, details: { sessionId } });
        return send(res, 200, { ok: true, deleted: sessionId, ...result });
      }
      if (isApi && req.method === 'POST' && ((url.pathname.startsWith('/api/whatsapp/sessions/') && url.pathname.endsWith('/check')) || url.pathname === '/api/whatsapp/sessions/check')) {
        const sessions = await pairing.listSessions();
        const activeState = pairing.state();
        return send(res, 200, {
          checked: true,
          sessions,
          activeSessionId: selectedAdapter.kind || 'baileys',
          activeState: activeState.state
        });
      }
      if (isApi && req.method === 'POST' && url.pathname.startsWith('/api/whatsapp/sessions/') && url.pathname.endsWith('/reconnect')) {
        const state = await pairing.reconnect();
        store.audit({ action: 'pairing.reconnect', correlationId, details: { mode: pairing.adapter.kind } });
        return send(res, 200, state);
      }
      if (isApi && req.method === 'GET' && url.pathname === '/api/pairing/settings') return send(res, 200, pairingSettingsForStore(store));
      if (isApi && req.method === 'PUT' && url.pathname === '/api/pairing/settings') {
        const next = validatePairingSettings(await bodyJson(req));
        store.setSetting('whatsapp.pairingSettings', next);
        store.audit({ action: 'pairing.settings.update', correlationId, details: next });
        return send(res, 200, { ...next, saved: true });
      }
      if (isApi && req.method === 'GET' && url.pathname === '/api/pairing') {
        const settingsForPairing = pairingSettingsForStore(store);
        const pairingState = pairing.state();
        const pending = pairing.pendingPairingState();
        const activeDeviceProfile = pending?.deviceProfile
          || (['paired', 'reconnecting'].includes(pairingState.state) ? selectedAdapter.browserProfile : null)
          || settingsForPairing.deviceProfile;
        return send(res, 200, {
          ...pairingState,
          settings: settingsForPairing,
          deviceProfile: activeDeviceProfile,
          pairing: pending
        });
      }
      if (isApi && req.method === 'POST' && url.pathname === '/api/pairing/start') {
        const body = await bodyJson(req);
        const defaults = pairingSettingsForStore(store);
        const selected = validatePairingSettings({ method: body.method || defaults.method, deviceProfile: body.deviceProfile || defaults.deviceProfile });
        const result = await pairing.startFresh({
          phoneNumber: String(body.phoneNumber || '').replace(/\D/g, ''),
          method: selected.method,
          deviceProfile: selected.deviceProfile
        });
        store.setSetting('whatsapp.pairingSettings', selected);
        store.audit({ action: 'pairing.live.start', correlationId, details: { mode: pairing.adapter.kind, method: selected.method, deviceProfile: selected.deviceProfile } });
        return send(res, 200, { ...result, settings: selected, deviceProfile: selected.deviceProfile });
      }
      if (isApi && req.method === 'POST' && url.pathname === '/api/pairing/reconnect') {
        const state = await pairing.reconnect();
        store.audit({ action: 'pairing.reconnect', correlationId, details: { mode: pairing.adapter.kind } });
        return send(res, 200, state);
      }
      if (isApi && req.method === 'DELETE' && url.pathname === '/api/pairing') {
        const body = await bodyJson(req);
        if (body.confirm !== 'RESET SESSION') return send(res, 400, { error: { code: 'RESET_CONFIRMATION_REQUIRED', summary: 'Confirm by sending exactly “RESET SESSION”.' } });
        const state = await pairing.reset();
        store.audit({ action: 'pairing.reset', correlationId, details: { mode: pairing.adapter.kind } });
        return send(res, 200, state);
      }
      if (isApi && req.method === 'GET' && url.pathname === '/api/settings') return send(res, 200, settings);
      if (isApi && req.method === 'PUT' && url.pathname === '/api/settings') {
        const next = validateSettings(await bodyJson(req));
        const ttsSettingsChanged = ['voiceEnabled', 'ttsProvider', 'ttsModel', 'ttsEndpoint', 'ttsVoice', 'ttsLanguage', 'ttsEncoding', 'ttsSampleRateHz'].some(key => settings[key] !== next[key]);
        settings = next;
        agent.settings = settings;
        if (agent.provider) agent.provider.settings = settings;
        scheduler.settings = settings;
        if (ttsSettingsChanged) agent.clearVoiceDeliveryFeedback?.();
        store.setSetting('runtime', next);
        store.setSetting('runtimeUpdatedAt', new Date().toISOString());
        store.audit({ action: 'settings.update', correlationId, details: { provider: next.provider, model: next.model, endpointConfigured: Boolean(next.endpoint) } });
        return send(res, 200, { ...settings, saved: true });
      }
      if (isApi && req.method === 'POST' && url.pathname === '/api/settings/tts-test') {
        const body = await bodyJson(req).catch(() => ({}));
        const testSettings = validateSettings({ ...settings, ...(body && typeof body === 'object' && !Array.isArray(body) ? body : {}) });
        const startedAt = Date.now();
        try {
          const generated = await new TTSProvider({ settings: testSettings, logger: appLogger }).synthesize({ text: 'Voice check from EMMA.' });
          return send(res, 200, {
            ok: true,
            provider: generated.provider || testSettings.ttsProvider,
            endpoint: generated.endpoint || undefined,
            mimetype: generated.mimetype,
            bytes: generated.audio.length,
            latencyMs: Date.now() - startedAt
          });
        } catch (err) {
          const code = /^TTS_[A-Z_]{1,64}$/.test(String(err?.code || '')) ? err.code : 'TTS_PROVIDER_FAILED';
          appLogger.warn('TTS', 'Settings TTS test failed', {
            code,
            ...(err?.status ? { status: err.status } : {}),
            ...(err?.provider ? { provider: err.provider } : {}),
            ...(err?.endpoint ? { endpoint: err.endpoint } : {}),
            detail: limitText(err?.detail || err?.message || 'TTS test failed.', 280)
          });
          const status = code === 'TTS_ENDPOINT_NOT_CONFIGURED' || code === 'TTS_TEXT_INVALID' ? 400 : (code === 'TTS_AUTH_FAILED' ? 401 : 502);
          return send(res, status, {
            error: {
              code,
              summary: limitText(err?.message || 'TTS test failed.', 280),
              ...(err?.status ? { upstreamStatus: err.status } : {}),
              ...(err?.endpoint ? { endpoint: err.endpoint } : {})
            }
          });
        }
      }
      if (isApi && req.method === 'GET' && url.pathname === '/api/env') return send(res, 200, { secrets: secretStatuses(), notice: 'Values are never returned by this API.' });
      if (isApi && req.method === 'PUT' && url.pathname.startsWith('/api/env/')) {
        const name = decodeURIComponent(url.pathname.slice('/api/env/'.length));
        if (!SECRET_KEYS.includes(name)) return send(res, 400, { error: { code: 'ENV_KEY_NOT_ALLOWED', summary: 'This variable is not editable from the dashboard.' } });
        const body = await bodyJson(req);
        await setSecret(envFile, name, body.value);
        if (name === 'TTS_API_KEY') agent.clearVoiceDeliveryFeedback?.();
        store.audit({ action: 'environment.secret.set', correlationId, details: { name, value: '[REDACTED]' } });
        return send(res, 200, { name, configured: true, saved: true, value: '[REDACTED]' });
      }
      if (isApi && req.method === 'DELETE' && url.pathname.startsWith('/api/env/')) {
        const name = decodeURIComponent(url.pathname.slice('/api/env/'.length));
        if (!SECRET_KEYS.includes(name)) return send(res, 400, { error: { code: 'ENV_KEY_NOT_ALLOWED', summary: 'This variable is not editable from the dashboard.' } });
        await unsetSecret(envFile, name);
        if (name === 'TTS_API_KEY') agent.clearVoiceDeliveryFeedback?.();
        store.audit({ action: 'environment.secret.remove', correlationId, details: { name, value: '[REDACTED]' } });
        return send(res, 200, { name, configured: false, removed: true });
      }
      if (isApi && req.method === 'GET' && url.pathname === '/api/diagnostics') return send(res, 200, { events: store.listDiagnostics(), rateRegulator: rateRegulator.diagnostics(), audit: store.db.prepare('SELECT created_at AS createdAt,action,outcome,correlation_id AS correlationId,details_json AS detailsJson FROM audit_events ORDER BY created_at DESC LIMIT 100').all().map(row => ({ ...row, details: JSON.parse(row.detailsJson), detailsJson: undefined })) });
      if (isApi && req.method === 'GET' && url.pathname === '/api/errors') {
        const qTaskId = url.searchParams.get('taskId') || null;
        const qConvId = url.searchParams.get('conversationId') || null;
        const qLimit = Number(url.searchParams.get('limit') || 50);
        return send(res, 200, { errors: store.listSavedErrors({ taskId: qTaskId, conversationId: qConvId, limit: qLimit }) });
      }
      if (isApi && req.method === 'POST' && url.pathname === '/api/memory/query') {
        const body = await bodyJson(req);
        const query = typeof body?.query === 'string' ? body.query : '';
        const request = typeof body?.request === 'string' ? body.request : query;
        const keywords = Array.isArray(body?.keywords) ? body.keywords.slice(0, 12).map(k => String(k)) : [];
        const result = await agent.queryMemory({
          request,
          query,
          keywords,
          actorId: typeof body?.actorId === 'string' && body.actorId.trim() ? body.actorId.trim() : 'local-owner',
          actorRole: typeof body?.actorRole === 'string' && body.actorRole.trim() ? body.actorRole.trim() : 'owner',
          senderName: typeof body?.senderName === 'string' ? body.senderName : '',
          conversationId: typeof body?.conversationId === 'string' ? body.conversationId : null,
          isGroup: Boolean(body?.isGroup),
          scope: typeof body?.scope === 'string' ? body.scope : null,
          kind: typeof body?.kind === 'string' ? body.kind : null,
          about: typeof body?.about === 'string' ? body.about : null,
          limit: Number.isInteger(body?.limit) ? Math.max(1, Math.min(20, body.limit)) : 8,
          candidateLimit: Number.isInteger(body?.candidateLimit) ? Math.max(5, Math.min(100, body.candidateLimit)) : 45,
          includeMessages: body?.includeMessages !== false,
          includeEpisodes: body?.includeEpisodes !== false,
          includeLessons: body?.includeLessons !== false,
          useModelSelector: body?.useModelSelector !== false
        });
        return send(res, 200, result);
      }
      if (isApi && req.method === 'GET' && url.pathname === '/api/system/update') {
        const status = await updater.getStatus();
        return send(res, 200, { ...status, lastCompletedRestart: store.getSetting('system.lastCompletedRestart') || null });
      }
      if (isApi && req.method === 'POST' && url.pathname === '/api/system/update/check') {
        const body = await bodyJson(req).catch(() => ({}));
        const result = await updater.checkForUpdates({ remote: body.remote, branch: body.branch });
        return send(res, 200, result);
      }
      if (isApi && req.method === 'POST' && url.pathname === '/api/system/update/apply') {
        const body = await bodyJson(req).catch(() => ({}));
        const result = await updater.applyUpdate({
          remote: body.remote,
          branch: body.branch,
          allowDirty: Boolean(body.allowDirty),
          restart: body.restart === undefined ? true : Boolean(body.restart),
          conversationId: 'local-dashboard',
          actorId: 'local-owner',
          source: 'dashboard'
        });
        return send(res, 200, result);
      }
      if (isApi && req.method === 'POST' && url.pathname === '/api/system/restart') {
        const result = await updater.restartService({
          conversationId: 'local-dashboard',
          actorId: 'local-owner',
          source: 'dashboard'
        });
        return send(res, 200, result);
      }
      // Sandbox subsystem routes (protected by dashboard auth/Host/Origin middleware above)
      if (isApi && req.method === 'GET' && url.pathname === '/api/sandbox') {
        return send(res, 200, sandbox.status());
      }
      if (isApi && req.method === 'POST' && url.pathname === '/api/sandbox/discover') {
        return send(res, 200, await sandbox.discover({ force: true }));
      }
      if (isApi && req.method === 'GET' && url.pathname === '/api/sandbox/config') {
        return send(res, 200, sandbox.getConfig());
      }
      if (isApi && req.method === 'PUT' && url.pathname === '/api/sandbox/config') {
        const body = await bodyJson(req);
        const updated = await sandbox.updateConfig(body);
        store.audit({ action: 'sandbox.config.update', correlationId, details: { defaultBackend: updated.defaultBackend } });
        return send(res, 200, updated);
      }
      if (isApi && req.method === 'GET' && url.pathname === '/api/sandbox/audit') {
        const limit = Number(url.searchParams.get('limit') || 50);
        return send(res, 200, { entries: await sandbox.audit({ limit }) });
      }
      if (isApi && req.method === 'GET' && url.pathname === '/api/sandbox/environments') {
        return send(res, 200, { environments: sandbox.listEnvironments() });
      }
      if (isApi && req.method === 'POST' && url.pathname === '/api/sandbox/environments') {
        const body = await bodyJson(req);
        const created = await sandbox.createEnvironment(body);
        store.audit({ action: 'sandbox.env.create', correlationId, details: { id: created.id, backend: created.backend } });
        return send(res, 201, created);
      }
      if (isApi && url.pathname.startsWith('/api/sandbox/environments/')) {
        const parts = url.pathname.slice('/api/sandbox/environments/'.length).split('/').filter(Boolean).map(p => decodeURIComponent(p));
        const envId = parts[0];
        const sub = parts[1] || '';
        const arg = parts[2] || '';
        if (!envId) return send(res, 400, { error: { code: 'SANDBOX_ENV_ID_INVALID', summary: 'Environment ID is required.' } });
        if (!sub && req.method === 'GET') {
          const found = sandbox.getEnvironment(envId);
          return found ? send(res, 200, found) : send(res, 404, { error: { code: 'SANDBOX_ENV_NOT_FOUND', summary: 'Sandbox environment not found.' } });
        }
        if (!sub && req.method === 'PUT') {
          const body = await bodyJson(req);
          return send(res, 200, await sandbox.updateEnvironment(envId, body));
        }
        if (!sub && req.method === 'DELETE') {
          const preserve = url.searchParams.get('preserveWorkspace') !== 'false';
          const out = await sandbox.removeEnvironment(envId, { preserveWorkspace: preserve });
          store.audit({ action: 'sandbox.env.remove', correlationId, details: { id: envId, preserveWorkspace: preserve } });
          return send(res, 200, out);
        }
        if (sub === 'exec' && req.method === 'POST') {
          const body = await bodyJson(req);
          return send(res, 200, await sandbox.exec(envId, body));
        }
        if (sub === 'files' && req.method === 'POST') {
          const body = await bodyJson(req);
          return send(res, 200, await sandbox.files(envId, body));
        }
        if (sub === 'files' && req.method === 'GET') {
          return send(res, 200, await sandbox.files(envId, { op: url.searchParams.get('op') || 'list', path: url.searchParams.get('path') || '.' }));
        }
        if (sub === 'processes' && !arg && req.method === 'GET') {
          return send(res, 200, { processes: await sandbox.processes(envId) });
        }
        if (sub === 'processes' && arg && req.method === 'GET') {
          return send(res, 200, await sandbox.readProcessLogs(envId, arg));
        }
        if (sub === 'processes' && arg && req.method === 'DELETE') {
          return send(res, 200, await sandbox.stopProcess(envId, arg));
        }
        if (sub === 'diagnose' && (req.method === 'GET' || req.method === 'POST')) {
          return send(res, 200, await sandbox.diagnose(envId));
        }
        if (sub === 'repair' && req.method === 'POST') {
          const body = await bodyJson(req).catch(() => ({}));
          return send(res, 200, await sandbox.repair(envId, { dryRun: Boolean(body.dryRun) }));
        }
      }
      // Resource intelligence subsystem routes
      if (isApi && req.method === 'GET' && url.pathname === '/api/resources') {
        return send(res, 200, resources.status());
      }
      if (isApi && (req.method === 'GET' || req.method === 'POST') && url.pathname === '/api/resources/discover') {
        const body = req.method === 'POST' ? await bodyJson(req).catch(() => ({})) : {};
        return send(res, 200, await resources.discover({
          query: body.query ?? url.searchParams.get('q') ?? url.searchParams.get('query') ?? '',
          category: body.category ?? url.searchParams.get('category') ?? null,
          domain: body.domain ?? url.searchParams.get('domain') ?? null,
          ecosystem: body.ecosystem ?? url.searchParams.get('ecosystem') ?? null,
          live: body.live !== undefined ? Boolean(body.live) : ['1', 'true'].includes(String(url.searchParams.get('live') || '').toLowerCase()),
          limit: Number(body.limit ?? url.searchParams.get('limit') ?? 30)
        }));
      }
      if (isApi && req.method === 'POST' && url.pathname === '/api/resources/inspect') {
        const body = await bodyJson(req);
        return send(res, 200, await resources.inspect({
          id: body.id || null,
          ecosystem: body.ecosystem || null,
          name: body.name || null,
          url: body.url || null,
          query: body.query || '',
          projectRoot: repoRoot
        }));
      }
      if (isApi && req.method === 'GET' && url.pathname === '/api/resources/repos') {
        const q = url.searchParams.get('q') || url.searchParams.get('query') || '';
        const domain = url.searchParams.get('domain') || null;
        const live = ['1', 'true'].includes(String(url.searchParams.get('live') || '').toLowerCase());
        if (q || live || domain) {
          return send(res, 200, await resources.discoverSkillRepos({ query: q, domain, live, limit: Number(url.searchParams.get('limit') || 20) }));
        }
        return send(res, 200, resources.listSkillRepos());
      }
      if (isApi && req.method === 'POST' && url.pathname === '/api/resources/repos/inspect') {
        const body = await bodyJson(req);
        return send(res, 200, await resources.inspectRepo({ repo: body.repo || body.url, ref: body.ref || null, followDirectories: body.followDirectories !== false }));
      }
      if (isApi && req.method === 'GET' && url.pathname === '/api/resources/skills') {
        const activeOnly = ['1', 'true'].includes(String(url.searchParams.get('activeOnly') || '').toLowerCase());
        return send(res, 200, { skills: await resources.listSkills({ activeOnly }) });
      }
      if (isApi && req.method === 'POST' && url.pathname === '/api/resources/skills/adopt') {
        const body = await bodyJson(req);
        const adopted = await resources.adoptSkill({ ...body, conversationId: 'local-dashboard' });
        store.audit({ action: 'resources.skill.adopt', correlationId, details: { slug: adopted.skill?.id || body.slug } });
        return send(res, 201, adopted);
      }
      if (isApi && req.method === 'POST' && url.pathname === '/api/resources/skills/install') {
        const body = await bodyJson(req);
        const installed = await resources.installSkill({ ...body, conversationId: 'local-dashboard' });
        store.audit({ action: 'resources.skill.install', correlationId, details: { repo: body.repo, slug: installed.skill?.id, method: installed.method } });
        return send(res, 201, installed);
      }
      if (isApi && req.method === 'POST' && url.pathname === '/api/resources/skills/check-updates') {
        const body = await bodyJson(req).catch(() => ({}));
        return send(res, 200, await resources.checkSkillUpdates(body.slug || null));
      }
      if (isApi && req.method === 'POST' && /^\/api\/resources\/skills\/[^/]+\/(active|update|rollback)$/.test(url.pathname)) {
        const parts = url.pathname.split('/');
        const slug = decodeURIComponent(parts[4]);
        const op = parts[5];
        const body = await bodyJson(req).catch(() => ({}));
        if (op === 'active') return send(res, 200, await resources.setSkillActive(slug, body.active !== false));
        if (op === 'update') return send(res, 200, await resources.updateSkill(slug, { allowMediumRisk: body.allowMediumRisk !== false }));
        if (op === 'rollback') return send(res, 200, await resources.rollbackSkill(slug));
      }
      if (isApi && req.method === 'POST' && url.pathname === '/api/resources/test') {
        const body = await bodyJson(req);
        return send(res, 200, await resources.testResource(body));
      }
      if (isApi && req.method === 'DELETE' && url.pathname.startsWith('/api/resources/skills/')) {
        const slug = decodeURIComponent(url.pathname.slice('/api/resources/skills/'.length));
        const removed = await resources.removeSkill(slug);
        store.audit({ action: 'resources.skill.remove', correlationId, details: { slug } });
        return send(res, 200, removed);
      }
      if (isApi && req.method === 'POST' && url.pathname === '/api/resources/acquire') {
        const body = await bodyJson(req);
        const acquired = await resources.acquire({ ...body, projectRoot: repoRoot, conversationId: 'local-dashboard' });
        store.audit({ action: 'resources.acquire', correlationId, details: { ecosystem: body.ecosystem, name: body.name, ok: acquired.ok } });
        return send(res, 200, acquired);
      }
      if (isApi && req.method === 'POST' && url.pathname === '/api/resources/security') {
        const body = await bodyJson(req).catch(() => ({}));
        return send(res, 200, await resources.securityCheck({ envId: body.envId || null, targetDir: repoRoot }));
      }
      if (isApi && req.method === 'GET' && url.pathname === '/api/resources/diagnose') {
        return send(res, 200, await resources.diagnose());
      }
      if (isApi && req.method === 'POST' && url.pathname === '/api/resources/cleanup') {
        return send(res, 200, await resources.cleanupCache());
      }
      if (isApi && req.method === 'GET' && url.pathname === '/api/baileys/library') {
        const query = url.searchParams.get('q') || url.searchParams.get('query') || '';
        const limit = Number(url.searchParams.get('limit') || 400);
        const listing = listInstalledBaileysFiles(repoRoot, { query, limit });
        const pkg = inspectInstalledBaileysPackage(repoRoot);
        return send(res, 200, {
          ...listing,
          docs: pkg.docs || [],
          libModules: pkg.libModules || [],
          toolsAwareness: {
            rawShell: {
              enabled: true,
              modes: ['command', 'argv (shell: false)', 'background', 'run_python'],
              boundary: 'Authorized workspace/repo; auth paths protected.'
            },
            rawBaileys: {
              enabled: true,
              codeFormatOperation: 'baileys_exec',
              codeFormatParam: 'code',
              convenienceOps: ['list_groups', 'find_group', 'group_metadata', 'contact_lookup', 'read_chat_history', 'resolve_jid', 'socket_info', 'send_text', 'raw_send', 'raw_relay', 'raw_query', 'raw_node'],
              bindings: [
                'sock', 'baileys', 'proto', 'jidNormalizedUser', 'jidDecode', 'areJidsSameUser',
                'isJidGroup', 'isJidBroadcast', 'isJidNewsletter', 'getContentType',
                'extractMessageContent', 'generateWAMessageFromContent', 'generateWAMessageContent',
                'prepareWAMessageMedia', 'downloadMediaMessage', 'delay',
                'Button', 'Carousel', 'AIRich', 'A2UI', 'MetaA2UI', 'CFC',
                'helpers', 'ctx', 'console', 'Buffer'
              ],
              boundary: 'Live single socket only; pairing/auth lifecycle (ev, ws, creds, logout, connect) strictly blocked.'
            },
            libraryReadAccess: {
              enabled: listing.installed,
              packageName: listing.name,
              version: listing.version,
              totalFiles: listing.totalFiles
            }
          }
        });
      }
      if (isApi && req.method === 'GET' && url.pathname === '/api/baileys/library/file') {
        const relPath = url.searchParams.get('path') || '';
        const startLine = Number(url.searchParams.get('startLine') || 1);
        const endLine = Number(url.searchParams.get('endLine') || (startLine + 249));
        return send(res, 200, readInstalledBaileysFile(relPath, repoRoot, { startLine, endLine }));
      }
      if (isApi) return send(res, 404, { error: { code: 'NOT_FOUND', summary: 'API route not found.' } });

      const pathname = url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname);
      const file = resolve(publicDir, `.${pathname}`);
      if (!file.startsWith(resolve(publicDir) + sep) && file !== resolve(publicDir, 'index.html')) return send(res, 404, 'Not found');
      const info = await stat(file).catch(() => null);
      if (!info?.isFile()) return send(res, 404, 'Not found');
      let data = await readFile(file);
      const headers = { 'content-type': TYPES[extname(file)] || 'application/octet-stream', 'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'" };
      if (req.method === 'HEAD') data = Buffer.alloc(0);
      res.writeHead(200, { ...headers, 'content-length': data.length, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' });
      return res.end(data);
    } catch (error) {
      const normalized = safeError(error);
      const statusByCode = { PAIRING_STATE_CONFLICT: 409, SESSION_NOT_PAIRED: 409, INVALID_STATE_TRANSITION: 409, PAIRING_EXPIRED: 410, PAIRING_CODE_INVALID: 400, UNSUPPORTED_OPERATION: 400, ENV_KEY_NOT_ALLOWED: 400, ENV_VALUE_INVALID: 400, TASK_INVALID: 400, TASK_NOT_FOUND: 404, PROVIDER_NOT_CONFIGURED: 503, NOT_GIT_REPO: 400, GIT_REMOTE_INVALID: 400, GIT_BRANCH_INVALID: 400, GIT_DIRTY_WORKING_TREE: 409, UPDATE_IN_PROGRESS: 409, GIT_NOT_FOUND: 503, PNPM_NOT_FOUND: 503, RESTART_UNAVAILABLE: 503, RUN_SCRIPT_NOT_FOUND: 500, GIT_CHECK_FAILED: 502, GIT_PULL_FAILED: 502, PNPM_INSTALL_FAILED: 502, RESTART_SPAWN_FAILED: 500, SANDBOX_ENV_NOT_FOUND: 404, SANDBOX_PROC_NOT_FOUND: 404, SANDBOX_ENV_ID_INVALID: 400, SANDBOX_ENV_EXISTS: 409, SANDBOX_PATH_DENIED: 403, SANDBOX_MOUNT_DENIED: 403, SANDBOX_BACKEND_UNAVAILABLE: 503, SANDBOX_ISOLATION_INSUFFICIENT: 400, SANDBOX_INVALID_PACKAGE: 400, RESOURCE_URL_BLOCKED: 400, RESOURCE_URL_INVALID: 400, RESOURCE_PACKAGE_INVALID: 400, RESOURCE_POLICY_BLOCKED: 403, RESOURCE_SKILL_INVALID: 400, RESOURCE_NOT_FOUND: 404, RESOURCE_PATH_ESCAPE: 403, GITHUB_REPO_INVALID: 400, GITHUB_REPO_NOT_FOUND: 404, GITHUB_RATE_LIMITED: 429, SKILL_NOT_FOUND: 404, SKILL_NOT_FOUND_IN_REPO: 404, SKILL_SELECTION_REQUIRED: 409, SKILL_SECURITY_BLOCKED: 403, SKILL_REVIEW_REQUIRED: 409, SKILL_BACKUP_NOT_FOUND: 404, SKILL_UPDATE_UNAVAILABLE: 400 };
      const status = error.status || (error instanceof TypeError ? 400 : statusByCode[error.code] || 500);
      const safeSummary = ({ PAIRING_STATE_CONFLICT: 'A session is already active. Reconnect or reset it explicitly first.', SESSION_NOT_PAIRED: 'There is no connected WhatsApp session to reconnect.', INVALID_STATE_TRANSITION: 'That pairing state change is not allowed.' })[error.code] || normalized.summary;
      store.diagnostic({ level: status >= 500 ? 'error' : 'warn', code: normalized.code, summary: normalized.summary, correlationId, details: { diagnostic: normalized.diagnostic } });
      return send(res, status, { error: { code: normalized.code, summary: safeSummary, retryable: Boolean(error.retryable || normalized.retryable), correlationId } });
    }
  });
  const close = ({ forceTimeoutMs = 3000 } = {}) => {
    if (closingPromise) return closingPromise;
    shuttingDown = true;
    unsubscribeStoreSse?.();
    for (const pending of ssePending.values()) clearTimeout(pending.timer);
    ssePending.clear();
    for (const client of [...sseClients]) {
      clearInterval(client.heartbeat);
      try { client.res.end(); } catch {}
    }
    sseClients.clear();
    closingPromise = (async () => {
      const closeServer = new Promise(resolveClose => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          resolveClose();
        };
        if (!server.listening) {
          server.closeIdleConnections?.();
          return finish();
        }
        const forceSockets = setTimeout(() => {
          server.closeAllConnections?.();
          finish();
        }, Math.min(800, Math.max(100, forceTimeoutMs)));
        forceSockets.unref?.();
        server.close(() => {
          clearTimeout(forceSockets);
          finish();
        });
        server.closeIdleConnections?.();
      });

      await closeServer;
      await Promise.allSettled([
        waEventRuntime.close({ timeoutMs: Math.min(1200, Math.max(100, forceTimeoutMs)) }),
        quickActionEngine.close({ timeoutMs: Math.min(800, Math.max(100, forceTimeoutMs)) })
      ]);
      await scheduler.close();
      await agent.shutdown?.({ timeoutMs: Math.min(1500, Math.max(100, forceTimeoutMs)) });
      if (chatQueues.size > 0 || detachedTaskPromises.size > 0) {
        for (const queue of chatQueues.values()) {
          for (const start of queue.pending.splice(0)) start();
        }
        const inFlight = [
          ...[...chatQueues.values()].flatMap(queue => [...queue.promises]),
          ...detachedTaskPromises
        ];
        let queueTimer = null;
        await Promise.race([
          Promise.allSettled(inFlight),
          new Promise(resolveWait => {
            queueTimer = setTimeout(resolveWait, 400);
            queueTimer.unref?.();
          })
        ]);
        if (queueTimer) clearTimeout(queueTimer);
      }
      await selectedAdapter.shutdown?.();
      await sandbox?.close?.();
      rateRegulator.close?.();
      hardware.close?.();
      store.close();
    })();
    return closingPromise;
  };

  return { server, store, pairing, agent, taskComm: agent?.taskComm, scheduler, waEventRuntime, quickActionEngine, updater, hardware, rateRegulator, sandbox, resources, chatSelector: selector, host, port, remote, agentRoot: actualAgentRoot, close };
}
