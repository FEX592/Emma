import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  guardOutboundText,
  STORE_WHATSAPP_OPERATIONS,
  GATEWAY_CONVENIENCE_OPERATIONS,
  INTERACT_MESSAGE_READ_ONLY_ACTIONS,
  NEWSLETTER_READ_ONLY_ACTIONS,
  resolveEffectiveInteractAction,
  isInteractMessageReadOnly,
  isPairingConnectionSocketMethodBlocked,
  resolveWhatsappTargetJid,
  isValidSocketMethodPath,
  resolveSupportedWhatsAppOperation,
  normalizeWhatsAppOperationArgs,
  TOOL_ALIASES,
  WHATSAPP_OPERATION_ALIASES,
  normalizeToolKeyName
} from '../../agent/outbound-guard.mjs';
import { isBlockedPairingOp, SAFE_DIRECT_TRIGGER_TOOLS } from '../../agent/fast-dispatch.mjs';
import { runMemoryQuery } from '../../agent/memory-query.mjs';
import { authorizeExecution, validateMemoryWrite } from '../../agent/security/execution-guard.mjs';
import {
  runQuickAction,
  findQuickActions,
  getQuickAction,
  listQuickActions,
  saveQuickAction,
  deleteQuickAction,
  resolveWritableQuickActionsDir,
  syncQuickActionsIndex,
  QuickActionError
} from '../../agent/quick-actions.mjs';
import {
  evaluateChatAccess,
  evaluateInboundChatPolicy,
  isGroupJid,
  phoneNumberFromJid
} from '../../agent/chat-selector.mjs';
import { runDiagnostics } from './diagnostics.mjs';
import { getDefaultHardwareCoordinator } from './hardware-parallel.mjs';
import { DEFAULT_CHAT_ACCESS, normalizeGroupJid, policyForConversation, validateChatAccess } from './settings.mjs';
import { sanitizeChildEnv, resolveShell } from './security.mjs';
import { UpdateError, coerceBool, isValidGitRef } from './updater.mjs';

export const SAFE_STANDALONE_TRIGGER_TOOLS = new Set([
  ...SAFE_DIRECT_TRIGGER_TOOLS,
  'search_memory',
  'query_memory'
]);

export const STANDALONE_OWNER_TOOLS = new Set([
  'whatsapp_operation',
  'save_memory',
  'search_memory',
  'query_memory',
  'delete_memory',
  'manage_sticker_packs',
  'quick_action',
  'diagnose',
  'repair',
  'manage_system_update',
  'manage_whatsapp_modules',
  'list_files',
  'read_file',
  'write_file',
  'run_command',
  'run_python'
]);

export const STANDALONE_NON_OWNER_FULL_TOOLS = new Set([
  'whatsapp_operation',
  'save_memory',
  'search_memory',
  'query_memory',
  'delete_memory',
  'manage_sticker_packs',
  'quick_action',
  'diagnose',
  'repair',
  'list_files',
  'read_file',
  'write_file',
  'run_command',
  'run_python'
]);

export const STANDALONE_NON_OWNER_CHAT_TOOLS = new Set([
  'save_memory',
  'search_memory',
  'query_memory',
  'delete_memory',
  'quick_action'
]);

const VALID_DIAGNOSE_SCOPES = new Set([
  'system',
  'failure',
  'recent_failures',
  'whatsapp',
  'queue',
  'tasks',
  'schedules',
  'quick_actions',
  'automation',
  'provider',
  'database',
  'sandbox',
  'resources',
  'self_test',
  'logs',
  'task'
]);

const VALID_REPAIR_ACTIONS = new Set([
  'dedupe_memory',
  'close_stuck_tasks',
  'recover_inbound_queue',
  'rebuild_indexes',
  'clear_gateway_caches',
  'reconnect_whatsapp',
  'repair_sandbox',
  'cleanup_resources'
]);

const VALID_MEMORY_SCOPES = new Set(['actor', 'chat', 'global', 'all', 'chats']);
const VALID_MEMORY_KINDS = new Set(['preference', 'rule', 'fact', 'person', 'project', 'lesson']);
const VALID_SYSTEM_UPDATE_ACTIONS = new Set(['status', 'check', 'update', 'restart']);
const VALID_MODULE_ACTIONS = new Set([
  'status', 'list', 'get', 'create', 'update',
  'write_file', 'read_file', 'delete_file',
  'start', 'stop', 'reload', 'enable', 'disable', 'delete',
  'test', 'logs'
]);
const VALID_STICKER_PACK_ACTIONS = new Set(['list', 'save', 'add', 'use', 'send', 'delete']);
const SECRET_MEMORY_RE = /\b(password|api[_ -]?key|access[_ -]?token|refresh[_ -]?token|secret|private key)\b/i;

const CURRENT_CHAT_ALIASES = new Set(['', 'current', 'current chat', 'this chat', 'this', 'here', 'chat', 'conversation', 'current conversation']);
const JID_PATTERN = /^[^\s@]+@(?:[a-z0-9-]+(?:\.[a-z0-9-]+)+|lid|broadcast|newsletter|hosted|bot|interop|call)$/i;

const MUTATING_SAFE_SOCKET_EVENTS = {
  sendMessage: { event: 'outbound.message', socketEvent: 'messages.upsert', protocolType: 'sendMessage' },
  relayMessage: { event: 'outbound.message', socketEvent: 'messages.upsert', protocolType: 'relayMessage' },
  readMessages: { event: 'outbound.receipt', socketEvent: 'message-receipt.update', protocolType: 'readMessages' },
  sendPresenceUpdate: { event: 'outbound.presence', socketEvent: 'presence.update', protocolType: 'sendPresenceUpdate' },
  chatModify: { event: 'outbound.chat_modify', socketEvent: 'chats.update', protocolType: 'chatModify' },
  star: { event: 'outbound.star', socketEvent: 'messages.update', protocolType: 'star' },
  updateMediaMessage: { event: 'outbound.media_update', socketEvent: 'messages.update', protocolType: 'updateMediaMessage' },
  updateProfilePicture: { event: 'outbound.profile_update', socketEvent: 'contacts.update', protocolType: 'updateProfilePicture' },
  removeProfilePicture: { event: 'outbound.profile_update', socketEvent: 'contacts.update', protocolType: 'removeProfilePicture' },
  updateProfileName: { event: 'outbound.profile_update', socketEvent: 'contacts.update', protocolType: 'updateProfileName' },
  updateProfileStatus: { event: 'outbound.profile_update', socketEvent: 'contacts.update', protocolType: 'updateProfileStatus' },
  updateBlockStatus: { event: 'outbound.block', socketEvent: 'blocklist.update', protocolType: 'updateBlockStatus' },
  groupCreate: { event: 'outbound.group_create', socketEvent: 'groups.upsert', protocolType: 'groupCreate' },
  groupParticipantsUpdate: { event: 'outbound.group_participants', socketEvent: 'group-participants.update', protocolType: 'groupParticipantsUpdate' },
  groupUpdateSubject: { event: 'outbound.group_update', socketEvent: 'groups.update', protocolType: 'groups.update.subject' },
  groupUpdateDescription: { event: 'outbound.group_update', socketEvent: 'groups.update', protocolType: 'groups.update.description' },
  groupSettingUpdate: { event: 'outbound.group_update', socketEvent: 'groups.update', protocolType: 'groups.update.setting' },
  groupRevokeInvite: { event: 'outbound.group_update', socketEvent: 'groups.update', protocolType: 'groups.update.revoke_invite' },
  groupAcceptInvite: { event: 'outbound.group_update', socketEvent: 'groups.upsert', protocolType: 'groupAcceptInvite' },
  groupLeave: { event: 'outbound.group_update', socketEvent: 'group-participants.update', protocolType: 'group-participants.leave' },
  groupToggleEphemeral: { event: 'outbound.group_update', socketEvent: 'groups.update', protocolType: 'groups.update.ephemeral' },
  groupRequestParticipantsUpdate: { event: 'outbound.group_join_request', socketEvent: 'group.join-request', protocolType: 'groupRequestParticipantsUpdate' },
  groupJoinApprovalMode: { event: 'outbound.group_update', socketEvent: 'groups.update', protocolType: 'groups.update.join_approval' },
  groupMemberAddMode: { event: 'outbound.group_update', socketEvent: 'groups.update', protocolType: 'groups.update.member_add' }
};

function makeStandaloneError(code, message, details = {}) {
  const err = new Error(message);
  err.code = code;
  if (details && typeof details === 'object') err.details = details;
  return err;
}

export function standaloneAllowedToolsForRole(role = 'owner', { nonOwnerTools = DEFAULT_CHAT_ACCESS.nonOwnerTools } = {}) {
  if (role === 'owner' || role === 'local-owner') return STANDALONE_OWNER_TOOLS;
  return nonOwnerTools === 'chat' ? STANDALONE_NON_OWNER_CHAT_TOOLS : new Set();
}

export function normalizeStandaloneJid(rawTarget, fallbackConversationId = null, gateway = null) {
  const fallback = typeof fallbackConversationId === 'string' && JID_PATTERN.test(fallbackConversationId)
    ? fallbackConversationId
    : null;
  if (rawTarget === undefined || rawTarget === null) return fallback;
  if (typeof rawTarget !== 'string') return null;
  const value = rawTarget.trim();
  if (CURRENT_CHAT_ALIASES.has(value.toLowerCase())) return fallback;
  const lower = value.toLowerCase();
  if (lower === 'self' || lower === 'me') {
    const botJid = gateway?.selfIdentity?.()?.botJid;
    return botJid || fallback;
  }
  if (JID_PATTERN.test(value)) return value.replace(/@c\.us$/i, '@s.whatsapp.net');
  if (/^\d{8,15}-\d{8,}$/.test(value)) return `${value}@g.us`;
  const digits = value.replace(/^whatsapp:/i, '').replace(/[\s().-]/g, '');
  if (/^\+?[1-9]\d{7,14}$/.test(digits)) return `${digits.replace(/^\+/, '')}@s.whatsapp.net`;
  return fallback && !value.includes('@') ? null : (value.includes('@') ? value : null);
}

const OUTBOUND_POLICY_OPERATIONS = new Set([
  'send_text',
  'send_media',
  'send_file',
  'send_poll',
  'vote_poll',
  'send_interactive',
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
  'sticker_react',
  'group_participants',
  'group_update',
  'group_status',
  'chat_modify',
  'sendMessage',
  'relayMessage',
  'raw_send',
  'raw_relay',
  'raw_query',
  'raw_node'
]);

function resolveSenderDigits(senderNumber, message, event, actorId) {
  if (typeof senderNumber === 'string' && senderNumber.trim()) {
    return senderNumber.replace(/^\+/, '').split('@')[0].split(':')[0];
  }
  const cand = message?.senderJid || event?.actorJid || actorId || '';
  const cleaned = String(cand).replace(/^whatsapp:/i, '');
  const parsed = phoneNumberFromJid(cleaned);
  if (parsed) return parsed;
  const digits = cleaned.split('@')[0].split(':')[0].replace(/^\+/, '');
  return /^[1-9]\d{7,14}$/.test(digits) ? digits : null;
}

export function evaluateStandaloneInboundPolicy({
  store = null,
  message = null,
  event = null,
  text = '',
  senderNumber = null,
  chatId = '',
  actorId = null,
  auth = null
} = {}) {
  const effectiveChatId = chatId || message?.chatId || event?.chatId || '';
  if (effectiveChatId === 'local-dashboard') {
    return {
      allowed: true,
      filtered: false,
      source: 'local_dashboard',
      reason: 'local_dashboard',
      isOwner: true,
      isGroup: false,
      isTagged: false,
      auth: { allowed: true, isOwner: true, role: 'local-owner', reason: 'local_dashboard' }
    };
  }
  const rawOwners = store?.getSetting?.('whatsapp.allowedNumbers');
  const storedOwners = Array.isArray(rawOwners) ? rawOwners.map(n => String(n).replace(/^\+/, '').trim()).filter(Boolean) : [];
  const hasExplicitAuthBypass = storedOwners.length === 0 && Boolean(auth && auth.allowed === true);
  const policy = validateChatAccess(store?.getSetting?.('whatsapp.chatAccess') || DEFAULT_CHAT_ACCESS);
  const chatPriority = effectiveChatId ? (store?.getChatPriority?.(effectiveChatId) || null) : null;
  const resolvedSender = resolveSenderDigits(senderNumber, message, event, actorId);
  const resolvedText = typeof text === 'string' && text.length > 0
    ? text
    : String(message?.text ?? event?.summary ?? event?.event ?? '');

  return evaluateInboundChatPolicy({
    message,
    event,
    text: resolvedText,
    senderNumber: resolvedSender,
    chatId: effectiveChatId,
    ownerNumbers: hasExplicitAuthBypass ? null : storedOwners,
    isOwner: hasExplicitAuthBypass ? Boolean(auth?.isOwner) : null,
    policy,
    chatPriority
  });
}

const READ_MODE_FILTER_REASONS = new Set([
  'ambient_tagged_only',
  'event_tagged_only',
  'custom_policy_tagged_only',
  'ambient_random_skip'
]);

export function isReadModeOnlyFilter(policyDecision) {
  if (!policyDecision || !policyDecision.allowed || !policyDecision.filtered) return false;
  return policyDecision.source === 'read_mode' || READ_MODE_FILTER_REASONS.has(policyDecision.reason);
}

export function checkStandaloneDestinationPolicy({
  store = null,
  targetJid = null,
  sourceChatId = null,
  actorId = null,
  actorRole = 'owner',
  gateway = null
} = {}) {
  const cleanTarget = normalizeStandaloneJid(targetJid, sourceChatId, gateway) || (typeof targetJid === 'string' ? targetJid.trim() : '');
  if (!cleanTarget || cleanTarget === 'local-dashboard') {
    return { allowed: true, reason: 'local_or_unspecified' };
  }
  if (cleanTarget === 'status@broadcast' || cleanTarget.endsWith('@newsletter')) {
    if (!['owner', 'local-owner'].includes(actorRole)) {
      return { allowed: false, code: 'ACCESS_DENIED', reason: 'owner_only_broadcast_channel', feedback: 'Only configured owners can post to statuses or channels.' };
    }
    return { allowed: true, reason: 'owner_broadcast_or_channel' };
  }

  const rawOwners = store?.getSetting?.('whatsapp.allowedNumbers');
  const ownerNumbers = Array.isArray(rawOwners) ? rawOwners.map(n => String(n).replace(/^\+/, '').trim()).filter(Boolean) : [];
  const policy = validateChatAccess(store?.getSetting?.('whatsapp.chatAccess') || DEFAULT_CHAT_ACCESS);
  const targetPriority = store?.getChatPriority?.(cleanTarget) || null;
  if (targetPriority?.priority === 'muted') {
    return {
      allowed: false,
      code: 'CHAT_POLICY_BLOCKED',
      reason: 'chat_muted',
      feedback: `Destination chat ${cleanTarget} is muted by owner priority policy.`
    };
  }

  const targetSettings = policyForConversation(policy, cleanTarget);
  const targetPolicyDecision = evaluateInboundChatPolicy({
    text: '',
    senderNumber: ownerNumbers[0] || resolveSenderDigits(null, null, null, actorId) || null,
    chatId: cleanTarget,
    ownerNumbers: null,
    isOwner: ['owner', 'local-owner'].includes(actorRole),
    policy,
    chatSettings: targetSettings,
    chatPriority: targetPriority
  });
  if (targetPolicyDecision.customRules?.muted) {
    return {
      allowed: false,
      code: 'CHAT_POLICY_BLOCKED',
      reason: 'custom_policy_muted',
      feedback: `Destination chat ${cleanTarget} is muted by owner custom chat policy.`
    };
  }

  const isCrossChat = Boolean(sourceChatId && sourceChatId !== 'local-dashboard' && cleanTarget !== sourceChatId);
  const isOwnerRole = ['owner', 'local-owner'].includes(actorRole);
  const isTargetGroup = isGroupJid(cleanTarget);

  if (isCrossChat && !isOwnerRole) {
    const actorDigits = resolveSenderDigits(null, null, null, actorId);
    const targetDigits = phoneNumberFromJid(cleanTarget) || cleanTarget.split('@')[0].split(':')[0].replace(/^\+/, '');
    const isSelfDm = !isTargetGroup && Boolean(actorDigits && targetDigits && actorDigits === targetDigits);
    if (!isSelfDm) {
      return {
        allowed: false,
        code: 'ACCESS_DENIED',
        reason: 'non_owner_cross_chat_blocked',
        feedback: `Chat boundary policy blocked cross-chat action (${sourceChatId} -> ${cleanTarget}): non-owners cannot message other chats or members.`
      };
    }
  }

  if (isTargetGroup) {
    const groupJid = normalizeGroupJid(cleanTarget) || cleanTarget;
    if (policy.blockedGroupJids.includes(groupJid)) {
      return { allowed: false, code: 'CHAT_POLICY_BLOCKED', reason: 'group_blocked', feedback: `Group ${groupJid} is blocked by owner group policy.` };
    }
    if (policy.groupPolicy === 'disabled') {
      return { allowed: false, code: 'CHAT_POLICY_BLOCKED', reason: 'groups_disabled', feedback: 'Group messaging is disabled by owner chatting policy.' };
    }
    if (policy.groupPolicy === 'allowlist' && !policy.groupJids.includes(groupJid)) {
      return { allowed: false, code: 'CHAT_POLICY_BLOCKED', reason: 'group_not_allowed', feedback: `Group ${groupJid} is not on the owner group allowlist.` };
    }
    if (targetPolicyDecision.customRules?.groupsDisabled) {
      return { allowed: false, code: 'CHAT_POLICY_BLOCKED', reason: 'custom_policy_groups_disabled', feedback: `Group ${groupJid} is disabled by owner custom chat policy.` };
    }
    return { allowed: true, reason: 'group_allowed', targetJid: groupJid };
  }

  const targetDigits = phoneNumberFromJid(cleanTarget) || cleanTarget.split('@')[0].split(':')[0].replace(/^\+/, '');
  if (targetPolicyDecision.customRules?.dmsDisabled) {
    return { allowed: false, code: 'CHAT_POLICY_BLOCKED', reason: 'custom_policy_dms_disabled', feedback: `Direct message to ${cleanTarget} is disabled by owner custom chat policy.` };
  }
  if (targetDigits && policy.blockedNumbers.includes(targetDigits)) {
    return { allowed: false, code: 'CHAT_POLICY_BLOCKED', reason: 'number_blocked', feedback: `Number +${targetDigits} is blocked by owner chatting policy.` };
  }
  if (targetDigits && targetPolicyDecision.customRules?.blockedNumbers?.includes(targetDigits)) {
    return { allowed: false, code: 'CHAT_POLICY_BLOCKED', reason: 'custom_policy_sender_blocked', feedback: `Number +${targetDigits} is blocked by owner custom chatting policy.` };
  }

  const targetIsOwner = Boolean(targetDigits && ownerNumbers.includes(targetDigits));
  if (!targetIsOwner && (ownerNumbers.length > 0 || !isOwnerRole)) {
    if (policy.dmPolicy === 'owners_only') {
      return { allowed: false, code: 'CHAT_POLICY_BLOCKED', reason: 'owners_only', feedback: `DM to ${cleanTarget} blocked: dmPolicy is owners_only.` };
    }
    if (policy.dmPolicy === 'allowlist' && (!targetDigits || !policy.directNumbers.includes(targetDigits))) {
      return { allowed: false, code: 'CHAT_POLICY_BLOCKED', reason: 'dm_not_allowed', feedback: `DM to ${cleanTarget} blocked: recipient is not on the DM allowlist.` };
    }
    if (targetPolicyDecision.customRules?.ownersOnly) {
      return { allowed: false, code: 'CHAT_POLICY_BLOCKED', reason: 'custom_policy_owners_only', feedback: `DM to ${cleanTarget} blocked by custom owners-only policy.` };
    }
    if (targetPolicyDecision.customRules?.allowedNumbers?.length > 0 && (!targetDigits || !targetPolicyDecision.customRules.allowedNumbers.includes(targetDigits))) {
      return { allowed: false, code: 'CHAT_POLICY_BLOCKED', reason: 'custom_policy_sender_not_allowed', feedback: `DM to ${cleanTarget} blocked by custom allowlist policy.` };
    }
  }
  return { allowed: true, reason: 'dm_allowed', targetJid: cleanTarget };
}

export function describeStandaloneOutboundEvent(operationArgs, result, fallbackChatId = null) {
  const op = String(operationArgs?.operation || '').trim();
  if (!op) return null;
  const chatId = operationArgs?.jid || result?.jid || result?.chatId || fallbackChatId || null;
  const messageId = result?.messageId || operationArgs?.messageId || null;
  if (op === 'send_text') {
    const protocolType = (Array.isArray(operationArgs?.mentions) && operationArgs.mentions.length) || operationArgs?.quotedMessageId
      ? 'extendedTextMessage'
      : 'conversation';
    return { direction: 'outbound', event: 'outbound.message', socketEvent: 'messages.upsert', protocolType, operation: op, ...(chatId ? { chatId } : {}), ...(messageId ? { messageId } : {}) };
  }
  if (op === 'send_media' || op === 'send_file') {
    const mediaType = result?.mediaType || operationArgs?.mediaType || operationArgs?.kind || 'document';
    const isPtt = mediaType === 'audio' && Boolean(operationArgs?.ptt);
    const protocolType = isPtt ? 'audioMessage (ptt)' : `${mediaType}Message`;
    return { direction: 'outbound', event: isPtt ? 'outbound.voice_note' : 'outbound.media', socketEvent: 'messages.upsert', protocolType, operation: op, action: isPtt ? 'voice_note' : mediaType, ...(chatId ? { chatId } : {}), ...(messageId ? { messageId } : {}) };
  }
  if (op === 'react') {
    const emoji = typeof operationArgs?.emoji === 'string' ? operationArgs.emoji : '';
    return { direction: 'outbound', event: 'outbound.reaction', socketEvent: 'messages.reaction', protocolType: 'reactionMessage', operation: op, action: emoji ? 'react' : 'unreact', ...(chatId ? { chatId } : {}), ...(messageId ? { messageId } : {}) };
  }
  if (op === 'edit_message') {
    return { direction: 'outbound', event: 'outbound.message_edit', socketEvent: 'messages.update', protocolType: 'protocolMessage.MESSAGE_EDIT', operation: op, action: 'edit', ...(chatId ? { chatId } : {}), ...(messageId ? { messageId } : {}) };
  }
  if (op === 'delete_message') {
    return { direction: 'outbound', event: 'outbound.message_delete', socketEvent: 'messages.delete', protocolType: 'protocolMessage.REVOKE', operation: op, action: 'delete', ...(chatId ? { chatId } : {}), ...(messageId ? { messageId } : {}) };
  }
  if (op === 'mark_read') {
    return { direction: 'outbound', event: 'outbound.receipt', socketEvent: 'message-receipt.update', protocolType: 'receipt.read', operation: op, action: 'read', ...(chatId ? { chatId } : {}) };
  }
  if (op === 'send_poll') {
    return { direction: 'outbound', event: 'outbound.poll', socketEvent: 'messages.upsert', protocolType: 'pollCreationMessage', operation: op, action: 'create_poll', ...(chatId ? { chatId } : {}), ...(messageId ? { messageId } : {}) };
  }
  if (op === 'send_location') {
    return { direction: 'outbound', event: 'outbound.location', socketEvent: 'messages.upsert', protocolType: 'locationMessage', operation: op, action: 'send_location', ...(chatId ? { chatId } : {}), ...(messageId ? { messageId } : {}) };
  }
  if (op === 'send_presence') {
    const state = operationArgs?.state || 'composing';
    return { direction: 'outbound', event: 'outbound.presence', socketEvent: 'presence.update', protocolType: `presence.${state}`, operation: op, action: state, ...(chatId ? { chatId } : {}) };
  }
  if (op === 'group_participants') {
    const pAction = operationArgs?.participantAction || 'update';
    return { direction: 'outbound', event: 'outbound.group_participants', socketEvent: 'group-participants.update', protocolType: `group-participants.${pAction}`, operation: op, action: pAction, ...(chatId ? { chatId } : {}) };
  }
  if (op === 'group_update') {
    const gAction = operationArgs?.groupAction || 'update';
    if (gAction === 'invite_code') return null;
    return {
      direction: 'outbound',
      event: 'outbound.group_update',
      socketEvent: gAction === 'leave' ? 'group-participants.update' : 'groups.update',
      protocolType: gAction === 'leave' ? 'group-participants.leave' : `groups.update.${gAction}`,
      operation: op,
      action: gAction,
      ...(chatId ? { chatId } : {})
    };
  }
  if (op === 'block_contact' || op === 'unblock_contact') {
    const act = op === 'block_contact' ? 'block' : 'unblock';
    return { direction: 'outbound', event: `outbound.${act}`, socketEvent: 'blocklist.update', protocolType: `blocklist.${act}`, operation: op, action: act, ...(chatId ? { chatId } : {}) };
  }
  const convenienceOutboundMeta = {
    group_create: { event: 'outbound.group_create', socketEvent: 'groups.upsert', protocolType: 'groupCreate' },
    group_join: { event: 'outbound.group_update', socketEvent: 'groups.upsert', protocolType: 'groupAcceptInvite' },
    group_requests: { event: 'outbound.group_join_request', socketEvent: 'group.join-request', protocolType: 'groupRequestParticipantsUpdate' },
    set_profile_picture: { event: 'outbound.profile_update', socketEvent: 'contacts.update', protocolType: 'updateProfilePicture' },
    remove_profile_picture: { event: 'outbound.profile_update', socketEvent: 'contacts.update', protocolType: 'removeProfilePicture' },
    update_profile: { event: 'outbound.profile_update', socketEvent: 'contacts.update', protocolType: 'updateProfile' },
    privacy_settings: { event: 'outbound.privacy_update', socketEvent: 'settings.update', protocolType: 'privacySettingsUpdate' },
    favorites: { event: 'outbound.favorites', socketEvent: 'chats.update', protocolType: 'favoritesUpdate' },
    pin_message: { event: 'outbound.pin_message', socketEvent: 'messages.update', protocolType: 'pinInChatMessage' },
    star_message: { event: 'outbound.star', socketEvent: 'messages.update', protocolType: 'star' },
    chat_modify: { event: 'outbound.chat_modify', socketEvent: 'chats.update', protocolType: 'chatModify' },
    group_status: { event: 'outbound.group_status', socketEvent: 'messages.upsert', protocolType: 'groupStatusMessage' },
    status_post: { event: 'outbound.status_post', socketEvent: 'messages.upsert', protocolType: 'status@broadcast' },
    call_link: { event: 'outbound.call_link', socketEvent: 'call', protocolType: 'call.link_create' },
    newsletter_action: { event: 'outbound.newsletter', socketEvent: 'newsletter-settings.update', protocolType: 'newsletterAction' },
    community_action: { event: 'outbound.community', socketEvent: 'groups.upsert', protocolType: 'communityAction' },
    report_whatsapp: { event: 'outbound.report', socketEvent: 'report', protocolType: 'report' },
    forward_message: { event: 'outbound.forward', socketEvent: 'messages.upsert', protocolType: 'forwardedMessage' },
    send_vcard: { event: 'outbound.vcard', socketEvent: 'messages.upsert', protocolType: 'contactMessage' },
    send_event: { event: 'outbound.event', socketEvent: 'messages.upsert', protocolType: 'eventMessage' },
    send_link_preview: { event: 'outbound.link_preview', socketEvent: 'messages.upsert', protocolType: 'extendedTextMessage' },
    send_call_button: { event: 'outbound.call_button', socketEvent: 'messages.upsert', protocolType: 'interactiveMessage.cta_call' },
    chat_customize: { event: 'outbound.chat_customize', socketEvent: 'chats.update', protocolType: 'chatTheme' },
    sticker_react: { event: 'outbound.sticker_react', socketEvent: 'messages.reaction', protocolType: 'messageAssociation.STICKER_REACTION' },
    contact_action: { event: 'outbound.contact_action', socketEvent: 'contacts.update', protocolType: 'contactAction' },
    ai_group: { event: 'outbound.ai_group', socketEvent: 'groups.upsert', protocolType: 'aiGroup' },
    business_action: { event: 'outbound.business', socketEvent: 'contacts.update', protocolType: 'businessAction' },
    account_action: { event: 'outbound.account', socketEvent: 'settings.update', protocolType: 'accountAction' },
    raw_send: { event: 'outbound.raw_send', socketEvent: 'messages.upsert', protocolType: 'raw.sendMessage' },
    raw_relay: { event: 'outbound.raw_relay', socketEvent: 'messages.upsert', protocolType: 'raw.relayMessage' },
    raw_query: { event: 'outbound.raw_query', socketEvent: 'iq.query', protocolType: 'raw.query' },
    raw_node: { event: 'outbound.raw_node', socketEvent: 'node.send', protocolType: 'raw.sendNode' }
  };
  if (op === 'vote_poll') {
    return { direction: 'outbound', event: 'outbound.poll_vote', socketEvent: 'poll.vote', protocolType: 'pollUpdateMessage', operation: op, action: 'vote', ...(chatId ? { chatId } : {}), ...(messageId ? { messageId } : {}) };
  }
  if (op === 'poll_results') {
    const subAct = String(operationArgs?.action || '').trim().toLowerCase();
    if (operationArgs?.publish === true || subAct === 'snapshot') {
      return { direction: 'outbound', event: 'outbound.poll_snapshot', socketEvent: 'messages.upsert', protocolType: 'pollResultSnapshotMessage', operation: op, action: 'snapshot', ...(chatId ? { chatId } : {}), ...(messageId ? { messageId } : {}) };
    }
    return null;
  }
  if (op === 'inspect_message') {
    return null;
  }
  if (op === 'send_interactive') {
    const mode = Array.isArray(operationArgs?.album) && operationArgs.album.length >= 2 ? 'album'
      : Array.isArray(operationArgs?.cards) && operationArgs.cards.length ? 'carousel'
      : Array.isArray(operationArgs?.sections) && operationArgs.sections.length ? 'list'
      : Array.isArray(operationArgs?.nativeFlow) && operationArgs.nativeFlow.length ? 'nativeFlow'
      : 'buttons';
    return { direction: 'outbound', event: 'outbound.interactive', socketEvent: 'messages.upsert', protocolType: `interactive.${mode}`, operation: op, action: mode, ...(chatId ? { chatId } : {}), ...(messageId ? { messageId } : {}) };
  }
  if (op === 'interact_message') {
    if (isInteractMessageReadOnly(operationArgs)) return null;
    const subAct = resolveEffectiveInteractAction(operationArgs);
    return { direction: 'outbound', event: `outbound.${subAct}`, socketEvent: subAct === 'react' || subAct === 'unreact' ? 'messages.reaction' : 'messages.upsert', protocolType: `interact.${subAct}`, operation: op, action: subAct, ...(chatId ? { chatId } : {}), ...(messageId ? { messageId } : {}) };
  }
  if (convenienceOutboundMeta[op]) {
    const subAct = String(operationArgs?.action || '').toLowerCase();
    if ((op === 'group_requests' && (subAct || 'list') === 'list')
      || (op === 'privacy_settings' && String(operationArgs?.action || (operationArgs?.feature ? 'set' : 'get')).toLowerCase() === 'get')
      || (op === 'community_action' && ['list', 'info', 'linked_groups', 'invite_code'].includes(subAct || 'list'))
      || (op === 'newsletter_action' && NEWSLETTER_READ_ONLY_ACTIONS.has(subAct || 'info'))
      || (op === 'chat_customize' && subAct === 'list')
      || (op === 'sticker_react' && subAct === 'metadata')
      || (op === 'contact_action' && subAct === 'disappearing')
      || (op === 'ai_group' && ['bots_list', 'bot_profile', 'metadata', 'info'].includes(subAct || 'bots_list'))
      || (op === 'business_action' && ['profile_get', 'catalog', 'collections', 'order_details'].includes(subAct || 'profile_get'))
      || (op === 'account_action' && ['username_get', 'username_check', 'username_find', 'username_recommendations', 'ban_check', 'check_number', 'fetch_history', 'status_privacy_get', 'reachability_get', 'push_config_get', 'disclosures', 'chat_blocking_get'].includes(subAct || 'username_get'))) {
      return null;
    }
    const meta = convenienceOutboundMeta[op];
    return { direction: 'outbound', event: meta.event, socketEvent: meta.socketEvent, protocolType: meta.protocolType, operation: op, ...(chatId ? { chatId } : {}), ...(messageId ? { messageId } : {}) };
  }
  if (MUTATING_SAFE_SOCKET_EVENTS[op]) {
    const meta = MUTATING_SAFE_SOCKET_EVENTS[op];
    return { direction: 'outbound', event: meta.event, socketEvent: meta.socketEvent, protocolType: meta.protocolType, operation: op, ...(chatId ? { chatId } : {}), ...(messageId ? { messageId } : {}) };
  }
  if (!STORE_WHATSAPP_OPERATIONS.has(op) && !GATEWAY_CONVENIENCE_OPERATIONS.has(op) && isValidSocketMethodPath(op)) {
    return { direction: 'outbound', event: 'outbound.socket_call', socketEvent: op, protocolType: op, operation: op, ...(chatId ? { chatId } : {}), ...(messageId ? { messageId } : {}) };
  }
  return null;
}

export function deterministicStandaloneToolCheck(toolName, rawToolArgs = {}, {
  store = null,
  actorId = null,
  actorRole = 'owner',
  conversationId = null,
  gateway = null,
  triggerMode = false,
  nonOwnerTools = DEFAULT_CHAT_ACCESS.nonOwnerTools
} = {}) {
  const cleanTool = String(toolName || '').trim();
  const toolArgs = normalizeStandaloneToolArgs(cleanTool, rawToolArgs);
  if (triggerMode && !SAFE_STANDALONE_TRIGGER_TOOLS.has(cleanTool)) {
    return {
      action: 'rethink',
      deterministic: true,
      code: 'CAPABILITY_UNSUPPORTED',
      reason: 'tool_not_allowed_for_trigger',
      feedback: `Trigger tool "${cleanTool}" is not allowed in standalone trigger execution.`
    };
  }

  const roleTools = standaloneAllowedToolsForRole(actorRole, { nonOwnerTools });
  if (!roleTools.has(cleanTool)) {
    return {
      action: 'rethink',
      deterministic: true,
      code: 'CAPABILITY_UNSUPPORTED',
      reason: 'role_tool_denied',
      feedback: `Tool "${cleanTool}" is not allowed for role ${actorRole}.`
    };
  }

  if (cleanTool === 'whatsapp_operation') {
    const op = String(toolArgs?.operation || '').trim();
    if (!op || isPairingConnectionSocketMethodBlocked(op) || isBlockedPairingOp(op)) {
      return {
        action: 'rethink',
        deterministic: true,
        code: 'CAPABILITY_UNSUPPORTED',
        reason: 'pairing_connection_restricted',
        feedback: `Operation "${op}" is blocked for pairing/connection safety.`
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
          feedback: `WhatsApp gateway is unavailable for operation "${op}".`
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
    const isPollPublish = op === 'poll_results' && (toolArgs?.publish === true || String(toolArgs?.action || '').trim().toLowerCase() === 'snapshot');
    const isMutatingInteract = op === 'interact_message' && !isInteractMessageReadOnly(toolArgs);
    const isMutatingNewsletter = op === 'newsletter_action' && !NEWSLETTER_READ_ONLY_ACTIONS.has(String(toolArgs?.action || 'info').trim().toLowerCase());
    if ((OUTBOUND_POLICY_OPERATIONS.has(op) || isPollPublish || isMutatingInteract || isMutatingNewsletter) && store) {
      const interactAct = op === 'interact_message' ? resolveEffectiveInteractAction(toolArgs) : '';
      const rawTarget = resolveWhatsappTargetJid(op, toolArgs, { interactAction: interactAct });
      if (isMutatingNewsletter && !['owner', 'local-owner'].includes(actorRole)) {
        return {
          action: 'rethink',
          deterministic: true,
          code: 'ACCESS_DENIED',
          reason: 'owner_only_broadcast_channel',
          feedback: 'Only configured owners can post to statuses or channels.'
        };
      }
      const destCheck = checkStandaloneDestinationPolicy({
        store,
        targetJid: rawTarget ?? conversationId,
        sourceChatId: conversationId,
        actorId,
        actorRole,
        gateway
      });
      if (!destCheck.allowed) {
        return {
          action: 'rethink',
          deterministic: true,
          code: destCheck.code || 'CHAT_POLICY_BLOCKED',
          reason: destCheck.reason,
          feedback: destCheck.feedback
        };
      }
    }
    const outboundStrings = [];
    if (['send_text', 'send_media', 'send_file', 'send_interactive', 'send_poll', 'edit_message', 'interact_message', 'newsletter_action', 'raw_send', 'raw_relay', 'sendMessage', 'relayMessage'].includes(op)) {
      for (const field of [toolArgs?.text, toolArgs?.caption, toolArgs?.title, toolArgs?.subtitle, toolArgs?.footer, toolArgs?.question, toolArgs?.name, toolArgs?.option]) {
        if (typeof field === 'string' && field.trim()) outboundStrings.push(field);
      }
      const rawPayload = Array.isArray(toolArgs?.socketArgs)
        ? toolArgs.socketArgs[1]
        : (toolArgs?.content || toolArgs?.message || toolArgs?.payload || null);
      if (rawPayload && typeof rawPayload === 'object' && toolArgs?.bypassGuard !== true) {
        for (const field of [rawPayload.text, rawPayload.caption]) {
          if (typeof field === 'string' && field.trim()) outboundStrings.push(field);
        }
      }
      for (const arr of [toolArgs?.options, toolArgs?.values]) {
        if (Array.isArray(arr)) {
          for (const item of arr) {
            if (typeof item === 'string' && item.trim()) outboundStrings.push(item);
            else if (item && typeof item === 'object' && typeof item.name === 'string' && item.name.trim()) outboundStrings.push(item.name);
          }
        }
      }
      for (const list of [toolArgs?.buttons, toolArgs?.nativeFlow]) {
        if (Array.isArray(list)) {
          for (const btn of list) {
            if (typeof btn === 'string' && btn.trim()) outboundStrings.push(btn);
            else if (btn && typeof btn === 'object') {
              for (const k of ['text', 'title', 'label', 'copyText', 'url']) {
                if (typeof btn[k] === 'string' && btn[k].trim()) outboundStrings.push(btn[k]);
              }
            }
          }
        }
      }
      if (Array.isArray(toolArgs?.cards)) {
        for (const card of toolArgs.cards) {
          if (card && typeof card === 'object') {
            for (const k of ['title', 'body', 'text', 'caption', 'footer']) {
              if (typeof card[k] === 'string' && card[k].trim()) outboundStrings.push(card[k]);
            }
          }
        }
      }
      if (Array.isArray(toolArgs?.album)) {
        for (const item of toolArgs.album) {
          if (item && typeof item === 'object' && typeof item.caption === 'string' && item.caption.trim()) outboundStrings.push(item.caption);
        }
      }
    }
    for (const outboundText of outboundStrings) {
      const guarded = guardOutboundText(outboundText);
      if (!guarded.ok) {
        return {
          action: 'rethink',
          deterministic: true,
          code: 'OUTBOUND_LEAK_BLOCKED',
          reason: guarded.reason || 'outbound_guard',
          feedback: `Outbound message blocked (${guarded.reason || 'unsafe content'}).`
        };
      }
    }
  }

  if (cleanTool === 'manage_sticker_packs' && String(toolArgs?.action || '').trim().toLowerCase() === 'send' && store) {
    const destCheck = checkStandaloneDestinationPolicy({
      store,
      targetJid: conversationId,
      sourceChatId: conversationId,
      actorId,
      actorRole,
      gateway
    });
    if (!destCheck.allowed) {
      return {
        action: 'rethink',
        deterministic: true,
        code: destCheck.code || 'CHAT_POLICY_BLOCKED',
        reason: destCheck.reason,
        feedback: destCheck.feedback
      };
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
        feedback: 'Credentials and secrets must not be saved to memory.'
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

  return { action: 'proceed', reason: 'standalone_checked' };
}

async function hydratePulledMedia(filePath, record = {}) {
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

function stripStandaloneOuterQuotes(value) {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    if (trimmed.length >= 2) return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function deleteStandaloneNullKeys(obj, keys) {
  for (const key of keys) {
    if (obj[key] === null || obj[key] === undefined) delete obj[key];
    else if (typeof obj[key] === 'string' && !obj[key].trim()) delete obj[key];
  }
}

function coerceStandaloneLineInt(value) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'number') return Number.isSafeInteger(value) ? value : value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    if (/^-?\d+$/.test(trimmed)) return Number(trimmed);
  }
  return value;
}

function tryParseStandaloneJsonObject(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function normalizeStandaloneToolArgs(toolName, rawArgs) {
  if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) return {};
  const args = { ...rawArgs };
  if (toolName === 'run_command' || toolName === 'run_python') {
    if (toolName === 'run_command') {
      if (args.command === undefined || args.command === null) {
        const cand = args.cmd ?? args.shell ?? args.script;
        if (typeof cand === 'string') args.command = cand;
      }
      if (args.command === null) delete args.command;
    } else {
      if (args.code === undefined || args.code === null) {
        const cand = args.script ?? args.python ?? args.source ?? args.input ?? args.command;
        if (typeof cand === 'string') args.code = cand;
      }
      if (args.code === null) delete args.code;
    }
    if (args.timeoutMs === undefined || args.timeoutMs === null || args.timeoutMs === '') {
      const coercedTimeout = coerceStandaloneLineInt(args.timeout);
      if (coercedTimeout !== undefined) args.timeoutMs = coercedTimeout;
      else delete args.timeoutMs;
    } else {
      const coercedMs = coerceStandaloneLineInt(args.timeoutMs);
      if (coercedMs === undefined) delete args.timeoutMs;
      else args.timeoutMs = coercedMs;
    }
  } else if (toolName === 'write_file' || toolName === 'list_files') {
    if (args.path === undefined || args.path === null) {
      const cand = args.file_path ?? args.filePath ?? args.filepath ?? args.filename ?? args.fileName ?? args.target_file ?? args.targetPath ?? args.file ?? args.dir ?? args.directory ?? args.folder ?? args.root ?? args.target;
      if (typeof cand === 'string') args.path = cand;
    }
    if (typeof args.path === 'string') args.path = stripStandaloneOuterQuotes(args.path);
    if (toolName === 'write_file') {
      if (args.content === undefined || args.content === null) {
        const cand = args.text ?? args.data ?? args.body ?? args.file_text ?? args.value;
        if (typeof cand === 'string') args.content = cand;
      }
      if (args.path === null) delete args.path;
    } else {
      deleteStandaloneNullKeys(args, ['path', 'recursive', 'maxEntries', 'max_entries', 'limit']);
      if (args.recursive !== undefined) args.recursive = coerceBool(args.recursive, false);
      const coercedMax = coerceStandaloneLineInt(args.maxEntries ?? args.max_entries ?? args.limit);
      if (coercedMax !== undefined) args.maxEntries = coercedMax;
      else delete args.maxEntries;
      delete args.max_entries;
      delete args.limit;
    }
  } else if (toolName === 'read_file') {
    return normalizeStandaloneReadFileArgs(args);
  } else if (toolName === 'save_memory' || toolName === 'search_memory' || toolName === 'query_memory' || toolName === 'delete_memory') {
    deleteStandaloneNullKeys(args, ['scope', 'kind', 'about', 'query', 'request', 'importance', 'pinned', 'keywords', 'includeMessages', 'includeEpisodes', 'includeLessons', 'includeTriggers', 'limit', 'candidateLimit', 'modelSelect']);
    if (toolName === 'search_memory' || toolName === 'query_memory') {
      if (typeof args.keywords === 'string' && args.keywords.trim()) {
        args.keywords = args.keywords.split(/[,;\n]+/).map(k => k.trim()).filter(Boolean).slice(0, 12);
      }
      if (args.limit !== undefined) {
        const lim = coerceStandaloneLineInt(args.limit);
        if (lim !== undefined) args.limit = lim;
      }
      if (args.candidateLimit !== undefined) {
        const clim = coerceStandaloneLineInt(args.candidateLimit);
        if (clim !== undefined) args.candidateLimit = clim;
      }
      if (typeof args.scope === 'string') args.scope = args.scope.trim().toLowerCase();
      if (args.includeMessages !== undefined) args.includeMessages = coerceBool(args.includeMessages, true);
      if (args.includeEpisodes !== undefined) args.includeEpisodes = coerceBool(args.includeEpisodes, true);
      if (args.includeLessons !== undefined) args.includeLessons = coerceBool(args.includeLessons, true);
      if (args.includeTriggers !== undefined) args.includeTriggers = coerceBool(args.includeTriggers, true);
      if (args.modelSelect !== undefined) args.modelSelect = coerceBool(args.modelSelect, false);
    }
    if (toolName === 'save_memory') {
      if ((args.content === undefined || args.content === null) && typeof args.value === 'string') args.content = args.value;
      if ((args.content === undefined || args.content === null) && typeof args.text === 'string') args.content = args.text;
      if (args.importance !== undefined) {
        const imp = coerceStandaloneLineInt(args.importance);
        if (imp !== undefined) args.importance = imp;
      }
      if (args.pinned !== undefined) args.pinned = coerceBool(args.pinned, false);
    }
  } else if (toolName === 'manage_sticker_packs') {
    if ((args.pack === undefined || args.pack === null || args.pack === '') && typeof (args.packName ?? args.slug) === 'string') {
      args.pack = args.packName ?? args.slug;
    }
    if ((args.path === undefined || args.path === null || args.path === '') && typeof (args.file_path ?? args.filePath ?? args.filepath) === 'string') {
      args.path = args.file_path ?? args.filePath ?? args.filepath;
    }
    deleteStandaloneNullKeys(args, ['action', 'pack', 'title', 'description', 'command', 'path', 'kind', 'fileName', 'mimetype', 'sourceMessageId', 'caption']);
    if (typeof args.action === 'string') args.action = args.action.trim().toLowerCase();
    if (typeof args.kind === 'string') args.kind = args.kind.trim().toLowerCase();
    if (typeof args.path === 'string') args.path = stripStandaloneOuterQuotes(args.path);
  } else if (toolName === 'diagnose') {
    if ((args.scope === undefined || args.scope === null || args.scope === '') && typeof (args.target ?? args.check) === 'string') {
      args.scope = args.target ?? args.check;
    }
    deleteStandaloneNullKeys(args, ['scope', 'ref', 'level', 'tag', 'query', 'probe', 'limit']);
    if (typeof args.scope === 'string') args.scope = args.scope.trim().toLowerCase();
    if (typeof args.level === 'string') args.level = args.level.trim().toLowerCase();
    if (args.limit !== undefined) {
      const lim = coerceStandaloneLineInt(args.limit);
      if (lim !== undefined) args.limit = lim;
    }
    if (args.probe !== undefined) args.probe = coerceBool(args.probe, false);
  } else if (toolName === 'repair') {
    deleteStandaloneNullKeys(args, ['action']);
    if (typeof args.action === 'string') args.action = args.action.trim().toLowerCase();
  } else if (toolName === 'manage_system_update') {
    deleteStandaloneNullKeys(args, ['action', 'remote', 'branch', 'allowDirty', 'restart']);
    if (typeof args.action === 'string') args.action = args.action.trim().toLowerCase();
    if (args.allowDirty !== undefined) args.allowDirty = coerceBool(args.allowDirty, false);
    if (args.restart !== undefined) args.restart = coerceBool(args.restart, true);
  } else if (toolName === 'manage_whatsapp_modules') {
    if ((args.id === undefined || args.id === null || (typeof args.id === 'string' && !args.id.trim())) && typeof (args.moduleId ?? args.module_id ?? args.module ?? args.moduleName ?? args.module_name ?? args.slug ?? args.target) === 'string') {
      args.id = (args.moduleId ?? args.module_id ?? args.module ?? args.moduleName ?? args.module_name ?? args.slug ?? args.target).trim();
    }
    if ((args.path === undefined || args.path === null || (typeof args.path === 'string' && !args.path.trim())) && typeof (args.filePath ?? args.file_path ?? args.file) === 'string') {
      args.path = (args.filePath ?? args.file_path ?? args.file).trim();
    }
    if ((!args.id && !args.name) && typeof args.path === 'string' && args.path.trim()) {
      const normPath = args.path.trim().replace(/\\/g, '/').replace(/^\.\//, '');
      const modPathMatch = normPath.match(/^(?:.*\/)?(?:whatsapp-modules|modules)\/([a-z0-9][a-z0-9._-]{0,63})\/(.+)$/i);
      if (modPathMatch && !modPathMatch[2].split('/').includes('..')) {
        args.id = modPathMatch[1];
        args.path = modPathMatch[2];
      }
    }
    if ((args.code === undefined || args.code === null) && typeof (args.source ?? args.script) === 'string') {
      args.code = args.source ?? args.script;
    }
    if ((args.bypassReadMode === undefined || args.bypassReadMode === null) && args.bypass_read_mode !== undefined && args.bypass_read_mode !== null) args.bypassReadMode = args.bypass_read_mode;
    if ((args.timeoutMs === undefined || args.timeoutMs === null) && args.timeout_ms !== undefined && args.timeout_ms !== null) args.timeoutMs = args.timeout_ms;
    if ((args.maxConsecutiveErrors === undefined || args.maxConsecutiveErrors === null) && args.max_consecutive_errors !== undefined && args.max_consecutive_errors !== null) args.maxConsecutiveErrors = args.max_consecutive_errors;
    if ((args.liveSocket === undefined || args.liveSocket === null) && args.live_socket !== undefined && args.live_socket !== null) args.liveSocket = args.live_socket;
    if ((args.eventName === undefined || args.eventName === null) && args.event_name !== undefined && args.event_name !== null) args.eventName = args.event_name;
    deleteStandaloneNullKeys(args, [
      'action', 'id', 'name', 'code', 'entry', 'path', 'content', 'files',
      'description', 'enabled', 'bypassReadMode', 'timeoutMs', 'maxConsecutiveErrors',
      'eventName', 'payload', 'message', 'event', 'raw', 'liveSocket', 'limit', 'start'
    ]);
    if (typeof args.action === 'string') args.action = args.action.trim().toLowerCase();
    if (args.enabled !== undefined) args.enabled = coerceBool(args.enabled, true);
    if (args.bypassReadMode !== undefined) args.bypassReadMode = coerceBool(args.bypassReadMode, false);
    if (args.raw !== undefined) args.raw = coerceBool(args.raw, false);
    if (args.liveSocket !== undefined) args.liveSocket = coerceBool(args.liveSocket, false);
    if (args.start !== undefined) args.start = coerceBool(args.start, true);
    if (typeof args.files === 'string') {
      const parsed = tryParseStandaloneJsonObject(args.files);
      if (parsed) args.files = parsed;
    }
    if (typeof args.message === 'string') {
      const parsed = tryParseStandaloneJsonObject(args.message);
      if (parsed) args.message = parsed;
    }
    if (typeof args.event === 'string') {
      const parsed = tryParseStandaloneJsonObject(args.event);
      if (parsed) args.event = parsed;
    }
    if (typeof args.payload === 'string') {
      const parsed = tryParseStandaloneJsonObject(args.payload);
      if (parsed) args.payload = parsed;
    }
    if (args.timeoutMs !== undefined) {
      const n = Number(args.timeoutMs);
      if (Number.isFinite(n)) args.timeoutMs = n;
    }
    if (args.maxConsecutiveErrors !== undefined) {
      const n = Number(args.maxConsecutiveErrors);
      if (Number.isFinite(n)) args.maxConsecutiveErrors = n;
    }
    if (args.limit !== undefined) {
      const n = Number(args.limit);
      if (Number.isFinite(n)) args.limit = n;
    }
  } else if (toolName === 'quick_action') {
    if (args.action === null || (typeof args.action === 'string' && !args.action.trim())) delete args.action;
    if (typeof args.action === 'string') args.action = args.action.trim().toLowerCase();
    deleteStandaloneNullKeys(args, ['name', 'command', 'target', 'query', 'newSlug', 'params', 'definition', 'slug', 'title', 'description', 'parameters', 'steps', 'combines']);
    if (typeof args.params === 'string') {
      const parsed = tryParseStandaloneJsonObject(args.params);
      if (parsed) args.params = parsed;
    }
    if (typeof args.definition === 'string') {
      const parsed = tryParseStandaloneJsonObject(args.definition);
      if (parsed) args.definition = parsed;
    }
  } else if (toolName === 'whatsapp_operation') {
    const normalizedWa = normalizeWhatsAppOperationArgs(args);
    for (const key of Object.keys(args)) {
      if (!(key in normalizedWa)) delete args[key];
    }
    Object.assign(args, normalizedWa);
    deleteStandaloneNullKeys(args, ['keywords']);
    if (typeof args.keywords === 'string' && args.keywords.trim()) {
      args.keywords = args.keywords.split(/[,;\n]+/).map(k => k.trim()).filter(Boolean).slice(0, 12);
    }
    for (const numKey of ['limit', 'count']) {
      if (args[numKey] === null || args[numKey] === '') delete args[numKey];
      else if (args[numKey] !== undefined) {
        const coerced = coerceStandaloneLineInt(args[numKey]);
        if (coerced !== undefined) args[numKey] = coerced;
      }
    }
  }
  return args;
}

function normalizeStandaloneReadFileArgs(rawArgs) {
  if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) return rawArgs;
  const args = { ...rawArgs };
  if (args.path === undefined) {
    const pathCandidate = args.file_path ?? args.filePath ?? args.filepath ?? args.filename ?? args.fileName ?? args.target_file ?? args.targetPath ?? args.file ?? args.target;
    if (typeof pathCandidate === 'string') args.path = pathCandidate;
  }
  if (typeof args.path === 'string') {
    args.path = args.path.trim();
    if ((args.path.startsWith('"') && args.path.endsWith('"')) || (args.path.startsWith("'") && args.path.endsWith("'"))) {
      if (args.path.length >= 2) args.path = args.path.slice(1, -1).trim();
    }
  }
  const rawStart = args.startLine !== undefined ? args.startLine
    : (args.start_line ?? args.fromLine ?? args.from_line ?? args.lineStart ?? args.line_start ?? args.start ?? args.from);
  const rawEnd = args.endLine !== undefined ? args.endLine
    : (args.end_line ?? args.toLine ?? args.to_line ?? args.lineEnd ?? args.line_end ?? args.end ?? args.to);
  const rawOffset = args.offset !== undefined ? coerceStandaloneLineInt(args.offset) : undefined;
  const rawLimit = coerceStandaloneLineInt(args.limit ?? args.numLines ?? args.num_lines ?? args.lineCount ?? args.line_count ?? args.lines);
  const rawFocusLine = coerceStandaloneLineInt(args.line ?? args.lineNumber ?? args.line_number);

  let startLine = coerceStandaloneLineInt(rawStart);
  let endLine = coerceStandaloneLineInt(rawEnd);

  if (startLine === undefined && rawOffset !== undefined) {
    startLine = rawOffset === 0 ? 1 : rawOffset;
  }
  if (endLine === undefined && Number.isSafeInteger(rawLimit) && rawLimit >= 1) {
    const baseStart = Number.isSafeInteger(startLine) && startLine >= 1 ? startLine : 1;
    startLine = baseStart;
    endLine = baseStart + rawLimit - 1;
  }
  if (startLine === undefined && endLine === undefined && Number.isSafeInteger(rawFocusLine) && rawFocusLine >= 1) {
    startLine = Math.max(1, rawFocusLine - 25);
    endLine = rawFocusLine + 75;
  }
  return { ...args, startLine, endLine };
}

function expandStandaloneHome(requested, env = process.env) {
  if (typeof requested !== 'string') return requested;
  const trimmed = requested.trim();
  if (trimmed === '~' || trimmed.startsWith('~/')) {
    const homeDir = env?.HOME || process.env.HOME || os.homedir();
    if (homeDir) return trimmed === '~' ? homeDir : join(homeDir, trimmed.slice(2));
  }
  return trimmed;
}

const STANDALONE_READ_FULL_MAX_BYTES = 2 * 1024 * 1024;
const STANDALONE_READ_SLICE_MAX_BYTES = 32 * 1024 * 1024;

async function readStandaloneUtf8SliceStream(filePath, startLine, requestedEndLine) {
  const CHUNK_BYTES = 64 * 1024;
  const fh = await open(filePath, 'r');
  try {
    let totalLines = 0;
    let carry = '';
    let remainder = Buffer.alloc(0);
    const collected = [];
    const buf = Buffer.allocUnsafe(CHUNK_BYTES);
    let sawAnyBytes = false;
    while (true) {
      const { bytesRead } = await fh.read(buf, 0, CHUNK_BYTES, null);
      if (bytesRead <= 0) break;
      sawAnyBytes = true;
      const chunkBuf = remainder.length > 0 ? Buffer.concat([remainder, buf.subarray(0, bytesRead)]) : buf.subarray(0, bytesRead);
      let validEnd = chunkBuf.length;
      if (validEnd > 0 && (chunkBuf[validEnd - 1] & 0x80) !== 0) {
        let lead = validEnd - 1;
        while (lead > 0 && lead >= chunkBuf.length - 4 && (chunkBuf[lead] & 0xc0) === 0x80) lead -= 1;
        const leadByte = chunkBuf[lead];
        if ((leadByte & 0xc0) === 0xc0) {
          const expectedLen = (leadByte & 0xe0) === 0xc0 ? 2 : (leadByte & 0xf0) === 0xe0 ? 3 : (leadByte & 0xf8) === 0xf0 ? 4 : 1;
          if (chunkBuf.length - lead < expectedLen) validEnd = lead;
        }
      }
      remainder = validEnd < chunkBuf.length ? Buffer.from(chunkBuf.subarray(validEnd)) : Buffer.alloc(0);
      const text = carry + chunkBuf.subarray(0, validEnd).toString('utf8');
      const parts = text.split(/\r?\n/);
      carry = parts.pop() ?? '';
      for (const line of parts) {
        totalLines += 1;
        if (totalLines >= startLine && totalLines <= requestedEndLine) collected.push(line);
      }
    }
    if (remainder.length > 0) carry += remainder.toString('utf8');
    if (sawAnyBytes) {
      totalLines += 1;
      if (totalLines >= startLine && totalLines <= requestedEndLine) collected.push(carry);
    }
    return { totalLines, collected };
  } finally {
    await fh.close();
  }
}

async function assertStandaloneTextReadable(target, relPath, size) {
  const sampleSize = Math.min(Number(size) || 0, 8192);
  if (sampleSize <= 0) return;
  const fh = await open(target, 'r');
  try {
    const buf = Buffer.allocUnsafe(sampleSize);
    const { bytesRead } = await fh.read(buf, 0, sampleSize, 0);
    if (bytesRead > 0 && buf.subarray(0, bytesRead).includes(0)) {
      throw makeStandaloneError('BINARY_FILE_UNSUPPORTED', `"${relPath}" is a binary file (${size} bytes) and cannot be read as UTF-8 text.`);
    }
  } finally {
    await fh.close();
  }
}

function workspacePath(root, requested) {
  if (typeof requested !== 'string' || !requested.trim()) {
    throw makeStandaloneError('WORKSPACE_PATH_INVALID', 'A workspace path is required.');
  }
  const base = resolve(root);
  const target = resolve(base, requested);
  const rel = relative(base, target);
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw makeStandaloneError('WORKSPACE_ACCESS_DENIED', 'The path must stay inside the configured workspace root.');
  }
  return { base, target, relative: rel || '.' };
}

async function assertNoSymlink(target, base) {
  const absoluteBase = resolve(base);
  let ancestor = sep;
  if (absoluteBase !== sep) {
    for (const part of absoluteBase.split(sep).filter(Boolean)) {
      ancestor = join(ancestor, part);
      const info = await lstat(ancestor).catch(() => null);
      if (info?.isSymbolicLink()) {
        throw makeStandaloneError('WORKSPACE_SYMLINK_DENIED', 'The configured workspace root cannot use a symlinked directory.');
      }
    }
  }
  const parts = relative(absoluteBase, target).split(sep).filter(Boolean);
  let current = absoluteBase;
  for (const part of parts) {
    current = join(current, part);
    const info = await lstat(current).catch(() => null);
    if (info?.isSymbolicLink?.()) {
      throw makeStandaloneError('WORKSPACE_SYMLINK_DENIED', 'Symlinked workspace paths are not allowed.');
    }
  }
}

async function resolveStandaloneStickerPath(requestedPath, { workspace = null, home = null, gateway = null, env = process.env } = {}) {
  const expanded = expandStandaloneHome(requestedPath, env);
  const candidateRoots = [];
  if (home) candidateRoots.push(join(resolve(home), 'media', 'inbound'));
  if (gateway?.mediaDir) candidateRoots.push(resolve(gateway.mediaDir));
  if (workspace) candidateRoots.push(resolve(workspace));
  if (!candidateRoots.length) {
    throw makeStandaloneError('WORKSPACE_NOT_FOUND', 'No workspace or media root is configured for sticker packs.');
  }
  if (isAbsolute(expanded)) {
    const resolvedTarget = resolve(expanded);
    const matchedBase = candidateRoots.find(base => resolvedTarget === base || resolvedTarget.startsWith(base + sep));
    if (!matchedBase) {
      throw makeStandaloneError('WORKSPACE_ACCESS_DENIED', 'Sticker or audio path must stay inside the workspace or inbound media directory.');
    }
    await assertNoSymlink(resolvedTarget, matchedBase);
    return resolvedTarget;
  }
  const base = workspace ? resolve(workspace) : candidateRoots[0];
  const loc = workspacePath(base, expanded);
  await assertNoSymlink(loc.target, loc.base);
  return loc.target;
}

async function runStandaloneCommand(args, { workspace, store, correlationId = null, env = process.env, stdinText = null }) {
  if (typeof args.command !== 'string' || !args.command.trim()) {
    throw makeStandaloneError('COMMAND_INVALID', 'Provide a non-empty shell command.');
  }
  const timeoutMs = (args.timeoutMs === undefined || args.timeoutMs === null || args.timeoutMs === '') ? 120_000 : args.timeoutMs;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600_000) {
    throw makeStandaloneError('COMMAND_TIMEOUT_INVALID', 'Command timeout must be a positive safe integer no greater than 600000 ms.');
  }
  const maxCaptureBytes = 128 * 1024;
  const root = resolve(workspace);
  const rootInfo = await stat(root).catch(() => null);
  if (!rootInfo?.isDirectory()) {
    throw makeStandaloneError('WORKSPACE_NOT_FOUND', 'The configured agent root was not found.');
  }
  const hasStdin = typeof stdinText === 'string';
  const startedAt = Date.now();
  const commandPreview = String(hasStdin ? `python3 - <<'PY'\n${stdinText}` : args.command).slice(0, 400);
  store?.audit?.({ action: 'standalone.command.start', correlationId, details: { command: commandPreview, timeoutMs, commandLength: hasStdin ? stdinText.length : args.command.length } });
  return await new Promise((resolvePromise, rejectPromise) => {
    let stdout = '';
    let stderr = '';
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;
    let killTimer = null;
    let settled = false;
    const safeEnv = sanitizeChildEnv(env || process.env);
    const child = spawn(resolveShell(safeEnv), ['-c', args.command], { cwd: root, env: safeEnv, detached: true, stdio: [hasStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    if (hasStdin && child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(stdinText);
    }
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
    };
    const finalize = (exitCode, signal) => {
      if (settled) return;
      settled = true;
      cleanup();
      const durationMs = Date.now() - startedAt;
      const result = { exitCode, signal, timedOut, durationMs, stdout, stderr, stdoutTruncated, stderrTruncated };
      store?.audit?.({ action: 'standalone.command.finish', correlationId, outcome: timedOut ? 'timeout' : exitCode === 0 ? 'success' : 'nonzero', details: { command: commandPreview, exitCode, timedOut, durationMs, stdoutTruncated, stderrTruncated } });
      resolvePromise(result);
    };
    const capture = (current, chunk, setValue, setTruncated) => {
      const incoming = chunk.toString('utf8');
      const combined = current + incoming;
      if (Buffer.byteLength(combined, 'utf8') <= maxCaptureBytes) setValue(combined);
      else {
        const bytes = Buffer.from(combined, 'utf8');
        const head = bytes.subarray(0, Math.floor(maxCaptureBytes * 0.7)).toString('utf8');
        const tail = bytes.subarray(-Math.floor(maxCaptureBytes * 0.3)).toString('utf8');
        setValue(`${head}\n…[output truncated]…\n${tail}`);
        setTruncated(true);
      }
    };
    child.stdout.on('data', chunk => capture(stdout, chunk, value => { stdout = value; }, value => { stdoutTruncated ||= value; }));
    child.stderr.on('data', chunk => capture(stderr, chunk, value => { stderr = value; }, value => { stderrTruncated ||= value; }));
    const timer = setTimeout(() => {
      timedOut = true;
      try { process.kill(-child.pid, 'SIGTERM'); } catch {}
      killTimer = setTimeout(() => {
        try { process.kill(-child.pid, 'SIGKILL'); } catch {}
        setTimeout(() => {
          if (settled) return;
          try { child.stdout?.destroy(); } catch {}
          try { child.stderr?.destroy(); } catch {}
          finalize(null, 'SIGKILL');
        }, 500).unref?.();
      }, 1500);
      killTimer.unref?.();
    }, timeoutMs);
    timer.unref?.();
    child.once('error', error => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(makeStandaloneError('COMMAND_EXECUTION_FAILED', `The command could not start (${error.code || 'spawn error'}).`));
    });
    child.once('close', (exitCode, signal) => {
      finalize(exitCode, signal);
    });
  });
}

export async function executeManageWhatsAppModulesTool(rawArgs = {}, {
  actorId = 'local-owner',
  actorRole = 'owner',
  waEventRuntime = null
} = {}) {
  if (!['owner', 'local-owner'].includes(actorRole)) {
    throw makeStandaloneError('ACCESS_DENIED', 'Only the owner can create or manage WhatsApp event modules.');
  }
  if (!waEventRuntime) {
    throw makeStandaloneError('WA_MODULES_UNAVAILABLE', 'WhatsApp programmable event runtime is not available.');
  }
  const args = normalizeStandaloneToolArgs('manage_whatsapp_modules', rawArgs);
  const action = String(args.action || 'list').trim().toLowerCase();
  if (!VALID_MODULE_ACTIONS.has(action)) {
    throw makeStandaloneError(
      'MODEL_PROPOSAL_INVALID',
      `Unsupported manage_whatsapp_modules action "${action}". Use status, list, get, create, update, write_file, read_file, delete_file, start, stop, reload, enable, disable, delete, test, or logs.`
    );
  }
  const id = args.id || args.name || null;
  const requireId = () => {
    if (!id || !String(id).trim()) {
      throw makeStandaloneError('MODEL_PROPOSAL_INVALID', `Action "${action}" requires id (or name).`);
    }
    return String(id).trim();
  };
  try {
    switch (action) {
      case 'status':
        return waEventRuntime.status();
      case 'list':
        return {
          rootDir: waEventRuntime.rootDir,
          status: waEventRuntime.status(),
          modules: waEventRuntime.list()
        };
      case 'get': {
        const mod = waEventRuntime.get(requireId());
        if (!mod) throw makeStandaloneError('WA_MODULE_NOT_FOUND', `No WhatsApp module "${id}" exists.`);
        return mod;
      }
      case 'create':
        return await waEventRuntime.create({
          id: args.id || args.name,
          name: args.name || args.id,
          code: args.code ?? '',
          files: args.files || null,
          entry: args.entry || null,
          description: args.description || '',
          enabled: args.enabled !== false,
          bypassReadMode: Boolean(args.bypassReadMode),
          timeoutMs: args.timeoutMs,
          maxConsecutiveErrors: args.maxConsecutiveErrors,
          ownerActorId: actorId || 'local-owner',
          start: args.start !== false && args.enabled !== false
        });
      case 'update':
        return await waEventRuntime.update({
          id: requireId(),
          name: args.name || null,
          code: args.code !== undefined ? args.code : undefined,
          files: args.files || null,
          description: args.description !== undefined ? args.description : undefined,
          enabled: args.enabled !== undefined ? Boolean(args.enabled) : undefined,
          bypassReadMode: args.bypassReadMode !== undefined ? Boolean(args.bypassReadMode) : undefined,
          timeoutMs: args.timeoutMs,
          maxConsecutiveErrors: args.maxConsecutiveErrors,
          reload: args.start !== false
        });
      case 'write_file':
        if (!args.path) throw makeStandaloneError('MODEL_PROPOSAL_INVALID', 'write_file requires path.');
        return await waEventRuntime.writeFile({ id: requireId(), path: args.path, content: args.content ?? args.code ?? '' });
      case 'read_file':
        if (!args.path) throw makeStandaloneError('MODEL_PROPOSAL_INVALID', 'read_file requires path.');
        return await waEventRuntime.readFile({ id: requireId(), path: args.path });
      case 'delete_file':
        if (!args.path) throw makeStandaloneError('MODEL_PROPOSAL_INVALID', 'delete_file requires path.');
        return await waEventRuntime.deleteFile({ id: requireId(), path: args.path });
      case 'start':
      case 'reload':
        return await waEventRuntime.reload(requireId());
      case 'stop':
        return await waEventRuntime.stop(requireId());
      case 'enable':
        return await waEventRuntime.update({ id: requireId(), enabled: true, reload: true });
      case 'disable':
        return await waEventRuntime.update({ id: requireId(), enabled: false, reload: false });
      case 'delete':
        return await waEventRuntime.delete(requireId());
      case 'test':
        return await waEventRuntime.test({
          id: requireId(),
          eventName: args.eventName || null,
          payload: args.payload,
          message: args.message || null,
          event: args.event || null,
          raw: Boolean(args.raw),
          liveSocket: Boolean(args.liveSocket)
        });
      case 'logs':
        return {
          moduleId: id ? String(id).trim() : null,
          logs: waEventRuntime.logs({ moduleId: id ? String(id).trim() : null, limit: args.limit || 80 })
        };
      default:
        throw makeStandaloneError('MODEL_PROPOSAL_INVALID', `Unsupported manage_whatsapp_modules action "${action}".`);
    }
  } catch (error) {
    if (error?.code && !String(error.code).startsWith('ERR_')) throw error;
    throw makeStandaloneError('WA_MODULE_ERROR', error?.message || String(error));
  }
}

export async function executeStandaloneBotTool(name, rawArgs = {}, ctx = {}) {
  const {
    workspace = null,
    store = null,
    taskId = null,
    actorId = 'local-owner',
    actorRole = 'owner',
    conversationId = 'local-dashboard',
    memoryLinkOwnerActorId = null,
    gateway = null,
    scheduler = null,
    updater = null,
    settings = null,
    logger = null,
    repoRoot = process.cwd(),
    home = null,
    env = process.env,
    triggerMessageId = null,
    quotedMessageId = null,
    capabilities = [],
    hardware = null,
    sandbox = null,
    resources = null,
    waEventRuntime = null,
    triggerMode = false
  } = ctx;

  const hasExplicitRepoRoot = Boolean(ctx && Object.prototype.hasOwnProperty.call(ctx, 'repoRoot') && ctx.repoRoot);
  const hw = hardware || getDefaultHardwareCoordinator();
  const rawName = normalizeToolKeyName(String(name || '').trim());
  const rawLower = rawName.toLowerCase();
  const baseObjArgs = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {};
  let cleanName = TOOL_ALIASES.get(rawLower) || rawName;
  let effectiveRawArgs = rawArgs;
  const waPrefixed = rawName.match(/^(?:whatsapp_operation|whatsapp|wa|baileys|sock)[.:/]([a-zA-Z0-9_.$]+)$/i);
  const waOpCandidate = waPrefixed ? waPrefixed[1] : rawName;
  if (!STANDALONE_OWNER_TOOLS.has(cleanName) && (waPrefixed || WHATSAPP_OPERATION_ALIASES.has(waOpCandidate.toLowerCase()))) {
    cleanName = 'whatsapp_operation';
    const opAlias = WHATSAPP_OPERATION_ALIASES.get(waOpCandidate.toLowerCase()) || waOpCandidate;
    effectiveRawArgs = normalizeWhatsAppOperationArgs({ operation: opAlias, ...baseObjArgs }, waOpCandidate);
  }
  const args = normalizeStandaloneToolArgs(cleanName, effectiveRawArgs);
  const chatAccess = validateChatAccess(store?.getSetting?.('whatsapp.chatAccess') || DEFAULT_CHAT_ACCESS);
  const nonOwnerTools = chatAccess.nonOwnerTools || DEFAULT_CHAT_ACCESS.nonOwnerTools;

  if (triggerMode && !SAFE_STANDALONE_TRIGGER_TOOLS.has(cleanName)) {
    throw makeStandaloneError('CAPABILITY_UNSUPPORTED', `Trigger tool "${cleanName}" is not allowed in standalone execution.`);
  }
  const allowedTools = standaloneAllowedToolsForRole(actorRole, { nonOwnerTools });
  if (cleanName !== 'query_memory' && !allowedTools.has(cleanName)) {
    throw makeStandaloneError('ACCESS_DENIED', `Tool "${cleanName}" is not allowed for role ${actorRole}.`, { tool: cleanName, actorRole });
  }
  const standaloneAuth = authorizeExecution({
    tool: cleanName,
    args,
    actorId: actorId || null,
    actorRole: actorRole !== undefined ? actorRole : null,
    store,
    taskId
  });
  if (!standaloneAuth.allowed) {
    throw makeStandaloneError(standaloneAuth.code || 'ACCESS_DENIED', standaloneAuth.reason || `Execution denied for tool "${cleanName}".`, { tool: cleanName, actorRole: actorRole || 'missing' });
  }

  if (cleanName === 'save_memory') {
    const content = typeof args.content === 'string'
      ? args.content
      : (typeof args.value === 'string' ? args.value : (typeof args.text === 'string' ? args.text : ''));
    const key = typeof args.key === 'string' ? args.key : '';
    if (!key.trim() || key.length > 80 || !content.trim() || content.length > 2000) {
      throw makeStandaloneError('MEMORY_INPUT_INVALID', 'Provide a short memory key and non-empty content up to 2,000 characters.');
    }
    if (SECRET_MEMORY_RE.test(`${key} ${content}`)) {
      throw makeStandaloneError('MEMORY_SECRET_DENIED', 'Credentials and secrets must not be saved to agent memory.');
    }
    const scope = args.scope || 'actor';
    if (!VALID_MEMORY_SCOPES.has(scope)) throw makeStandaloneError('MODEL_PROPOSAL_INVALID', `Unsupported memory scope "${scope}".`);
    if (args.kind !== undefined && !VALID_MEMORY_KINDS.has(args.kind)) {
      throw makeStandaloneError('MODEL_PROPOSAL_INVALID', `Unsupported memory kind "${args.kind}".`);
    }
    if (scope === 'global' && !['owner', 'local-owner'].includes(actorRole)) {
      throw makeStandaloneError('ACCESS_DENIED', 'Only configured owners can save global shared memories.');
    }
    const resolvedMemorySource = ctx.memorySource || (triggerMode ? 'trigger' : 'quick_action');
    const memCheck = validateMemoryWrite({
      key,
      content,
      kind: args.kind || 'fact',
      scope,
      importance: args.importance,
      pinned: Boolean(args.pinned),
      actorRole: actorRole || 'external',
      source: resolvedMemorySource,
      store,
      taskId,
      actorId: actorId || 'local-owner'
    });
    if (!memCheck.allowed) {
      throw makeStandaloneError(memCheck.code || 'MEMORY_POISONING_BLOCKED', memCheck.reason || 'Untrusted or instruction-override content cannot be saved to memory.');
    }
    const saved = store.saveMemory(actorId || 'local-owner', key, content, {
      kind: memCheck.kind,
      importance: memCheck.importance,
      pinned: memCheck.pinned,
      source: resolvedMemorySource,
      scope: memCheck.scope,
      conversationId,
      trustLevel: memCheck.trustLevel,
      memoryClass: memCheck.memoryClass
    });
    return { saved: true, ...saved, ...(memCheck.downgraded ? { securityDowngraded: true } : {}) };
  }

  if (cleanName === 'search_memory') {
    if (args.scope !== undefined && !VALID_MEMORY_SCOPES.has(args.scope)) {
      throw makeStandaloneError('MODEL_PROPOSAL_INVALID', `Unsupported memory scope "${args.scope}".`);
    }
    const isOwnerRole = ['owner', 'local-owner'].includes(actorRole);
    const reqScope = args.scope || null;
    const isCrossChat = reqScope === 'all' || reqScope === 'chats';
    const hasQuery = Boolean(String(args.query || '').trim() || (Array.isArray(args.keywords) && args.keywords.length > 0));
    const searchLimit = Number.isInteger(args.limit) ? Math.max(1, Math.min(50, args.limit)) : (isCrossChat ? 15 : 20);
    const memories = store.searchMemory(actorId || 'local-owner', args.query || '', {
      keywords: args.keywords || [],
      kind: args.kind || null,
      scope: reqScope,
      conversationId,
      about: args.about || null,
      linkOwnerActorId: memoryLinkOwnerActorId || actorId,
      isOwner: isOwnerRole,
      limit: searchLimit,
      touch: true
    }).map(({ key, content, kind, importance, pinned, scope, conversationId: memConv, updatedAt }) => ({
      key,
      content,
      kind,
      importance,
      pinned,
      scope,
      ...(memConv ? { chatId: memConv } : {}),
      updatedAt
    }));
    const includeMessages = args.includeMessages ?? (isCrossChat && hasQuery && !args.about);
    const includeEpisodes = args.includeEpisodes ?? (isCrossChat && hasQuery && !args.about);
    const includeTriggers = args.includeTriggers ?? (isCrossChat && hasQuery && !args.about);
    const out = {
      scope: reqScope || 'default',
      accessScope: isOwnerRole ? 'all_chats' : 'user_related_chats',
      memories
    };
    if (includeMessages && typeof store.searchConversationMessages === 'function') {
      out.messages = store.searchConversationMessages({
        actorId: actorId || 'local-owner',
        query: args.query || '',
        keywords: args.keywords || [],
        conversationId,
        scope: isCrossChat ? 'all' : (reqScope === 'chat' ? 'chat' : 'all'),
        isOwner: isOwnerRole,
        limit: Math.min(20, searchLimit)
      });
    }
    if (includeEpisodes && typeof store.searchEpisodes === 'function') {
      out.episodes = store.searchEpisodes({
        actorId: actorId || 'local-owner',
        query: args.query || '',
        keywords: args.keywords || [],
        conversationId,
        scope: isCrossChat ? 'all' : (reqScope === 'chat' ? 'chat' : 'actor'),
        isOwner: isOwnerRole,
        limit: Math.min(10, searchLimit)
      });
    }
    if (includeTriggers && typeof store.crossChatRecall === 'function') {
      const recalled = store.crossChatRecall({
        actorId: actorId || 'local-owner',
        conversationId,
        query: args.query || '',
        keywords: args.keywords || [],
        isOwner: isOwnerRole,
        limit: Math.min(8, searchLimit)
      });
      if (recalled.triggers.length) out.triggers = recalled.triggers;
    }
    return out;
  }

  if (cleanName === 'query_memory') {
    const isGroupChat = typeof conversationId === 'string' && conversationId.endsWith('@g.us');
    return runMemoryQuery({
      store,
      provider: ctx.provider || null,
      settings: settings || {},
      rateRegulator: ctx.rateRegulator || null,
      request: args.request || ctx.taskGoal || args.query || '',
      query: args.query || args.request || ctx.taskGoal || '',
      keywords: args.keywords || [],
      actorId: actorId || 'local-owner',
      actorRole: actorRole || 'external',
      senderName: ctx.senderName || '',
      conversationId,
      isGroup: isGroupChat,
      scope: args.scope || null,
      kind: args.kind || null,
      about: args.about || null,
      limit: Number.isInteger(args.limit) ? Math.max(1, Math.min(20, args.limit)) : 8,
      candidateLimit: Number.isInteger(args.candidateLimit) ? Math.max(5, Math.min(100, args.candidateLimit)) : 45,
      includeMessages: args.includeMessages !== undefined ? Boolean(args.includeMessages) : true,
      includeEpisodes: args.includeEpisodes !== undefined ? Boolean(args.includeEpisodes) : true,
      includeLessons: args.includeLessons !== undefined ? Boolean(args.includeLessons) : true,
      useModelSelector: Boolean(args.modelSelect === true || ctx.useModelMemorySelector === true)
    });
  }

  if (cleanName === 'delete_memory') {
    if (typeof args.key !== 'string' || !args.key.trim()) {
      throw makeStandaloneError('MEMORY_INPUT_INVALID', 'Provide the exact memory key to forget.');
    }
    const scope = args.scope || 'actor';
    if (!VALID_MEMORY_SCOPES.has(scope)) throw makeStandaloneError('MODEL_PROPOSAL_INVALID', `Unsupported memory scope "${scope}".`);
    if (scope === 'global' && !['owner', 'local-owner'].includes(actorRole)) {
      throw makeStandaloneError('ACCESS_DENIED', 'Only configured owners can delete global shared memories.');
    }
    return { deleted: store.deleteMemory(actorId || 'local-owner', args.key, { scope, conversationId }) };
  }

  if (cleanName === 'manage_sticker_packs') {
    const actor = String(actorId || 'local-owner').slice(0, 160);
    const action = String(args.action || '').trim().toLowerCase();
    if (!VALID_STICKER_PACK_ACTIONS.has(action)) {
      throw makeStandaloneError('STICKER_PACK_ACTION_INVALID', 'Use list, save, add, use, send, or delete for sticker packs.');
    }
    const slug = String(args.pack || 'recent').trim().toLowerCase();
    if (!store?.listStickerPacks || !store?.chooseStickerPackItem) {
      throw makeStandaloneError('STICKER_PACKS_UNAVAILABLE', 'Sticker-pack storage is not available.');
    }
    if (action === 'list') return { packs: store.listStickerPacks(actor) };
    if (action === 'delete') return { deleted: store.removeStickerPack(actor, slug), pack: slug };
    if (action === 'save' || action === 'add') {
      if (typeof args.path !== 'string' || !args.path.trim()) {
        throw makeStandaloneError('STICKER_PACK_PATH_REQUIRED', 'Provide a verified local sticker or audio path.');
      }
      const verifiedPath = await resolveStandaloneStickerPath(args.path, { workspace, home, gateway, env });
      const info = await stat(verifiedPath).catch(() => null);
      if (!info?.isFile()) throw makeStandaloneError('STICKER_PACK_PATH_INVALID', 'The sticker or audio path does not exist on disk.');
      const kind = args.kind || (String(args.mimetype || '').toLowerCase().startsWith('audio/') ? 'audio' : 'sticker');
      if (!['sticker', 'audio'].includes(kind)) {
        throw makeStandaloneError('STICKER_PACK_KIND_INVALID', 'Sticker-pack items must be kind sticker or audio.');
      }
      const suffix = extname(verifiedPath).toLowerCase();
      const mime = String(args.mimetype || '').toLowerCase();
      if (kind === 'sticker' && suffix !== '.webp' && mime !== 'image/webp') {
        throw makeStandaloneError('STICKER_PACK_KIND_INVALID', 'Sticker items must be WebP media.');
      }
      if (kind === 'audio' && !mime.startsWith('audio/') && !['.ogg', '.opus', '.mp3', '.m4a', '.wav'].includes(suffix)) {
        throw makeStandaloneError('STICKER_PACK_KIND_INVALID', 'Audio-sticker items must be audio media.');
      }
      return store.addStickerPackItem({
        ownerActorId: actor,
        slug,
        title: args.title || slug,
        description: args.description,
        command: args.command,
        kind,
        path: verifiedPath,
        fileName: args.fileName || basename(verifiedPath),
        mimetype: args.mimetype,
        sourceMessageId: args.sourceMessageId
      });
    }
    const item = store.chooseStickerPackItem(actor, slug, args.kind || null);
    if (!item) throw makeStandaloneError('STICKER_PACK_EMPTY', `Sticker pack "${slug}" has no matching items.`);
    const info = await stat(item.path).catch(() => null);
    if (!info?.isFile()) throw makeStandaloneError('STICKER_PACK_ITEM_MISSING', 'The selected sticker-pack item is no longer available on disk.');
    if (action === 'use') return item;
    if (action === 'send') {
      const target = normalizeStandaloneJid(conversationId, conversationId, gateway);
      if (!target) throw makeStandaloneError('WHATSAPP_JID_INVALID', 'Sticker packs can only send into the current WhatsApp chat.');
      if (store) {
        const destCheck = checkStandaloneDestinationPolicy({
          store,
          targetJid: target,
          sourceChatId: conversationId,
          actorId,
          actorRole,
          gateway
        });
        if (!destCheck.allowed) {
          throw makeStandaloneError(destCheck.code || 'CHAT_POLICY_BLOCKED', destCheck.feedback, { reason: destCheck.reason });
        }
      }
      if (!gateway?.executeOperation) throw makeStandaloneError('GATEWAY_UNAVAILABLE', 'The WhatsApp gateway is not available.');
      const result = await gateway.executeOperation({
        operation: 'send_media',
        jid: target,
        path: item.path,
        mediaType: item.kind === 'audio' ? 'audio' : 'sticker',
        caption: args.caption || ''
      });
      return { ...result, pack: item.pack, item: { kind: item.kind, fileName: item.fileName } };
    }
    throw makeStandaloneError('STICKER_PACK_ACTION_INVALID', 'Use list, save, add, use, send, or delete for sticker packs.');
  }

  if (cleanName === 'diagnose') {
    const scope = String(args.scope || 'system').trim();
    if (!VALID_DIAGNOSE_SCOPES.has(scope)) {
      throw makeStandaloneError('DIAGNOSE_SCOPE_INVALID', `scope must be one of: ${[...VALID_DIAGNOSE_SCOPES].join(', ')}.`);
    }
    const result = await runDiagnostics({ ...args, scope }, { store, gateway, settings, env, logger, workspace, home, repoRoot, capabilities, hardware: hw, sandbox, resources });
    if (scope === 'task' && !result) {
      throw makeStandaloneError('DIAGNOSE_REF_NOT_FOUND', 'No task matches that Reference.');
    }
    return result;
  }

  if (cleanName === 'repair') {
    const act = String(args.action || '').trim();
    if (!VALID_REPAIR_ACTIONS.has(act)) {
      throw makeStandaloneError('REPAIR_ACTION_INVALID', `action must be one of: ${[...VALID_REPAIR_ACTIONS].join(', ')}.`);
    }
    if (act === 'dedupe_memory') return { action: act, ...store.dedupeMemories(actorId || 'local-owner') };
    if (act === 'close_stuck_tasks') return { action: act, closed: store.sweepStuckTasks() };
    if (act === 'recover_inbound_queue') {
      if (!store?.recoverInboundQueue) throw makeStandaloneError('STORE_UNAVAILABLE', 'Inbound queue recovery is not available.');
      return { action: act, ...store.recoverInboundQueue() };
    }
    if (act === 'rebuild_indexes') {
      const dir = resolveWritableQuickActionsDir(workspace);
      const indexPath = await syncQuickActionsIndex(dir);
      try { store?.db?.exec?.('PRAGMA wal_checkpoint(PASSIVE); PRAGMA optimize;'); } catch {}
      return { action: act, rebuilt: true, quickActionsIndexPath: indexPath };
    }
    if (act === 'clear_gateway_caches') {
      if (!gateway?.clearTransientCaches) throw makeStandaloneError('GATEWAY_UNAVAILABLE', 'The WhatsApp gateway does not support transient cache clearing.');
      return { action: act, cleared: gateway.clearTransientCaches() };
    }
    if (act === 'reconnect_whatsapp') {
      const state = gateway?.state?.();
      if (!gateway?.reconnect || !state) throw makeStandaloneError('GATEWAY_UNAVAILABLE', 'The WhatsApp gateway does not support reconnecting.');
      if (state.state === 'paired') return { action: act, changed: false, state, note: 'WhatsApp is already connected; nothing to repair.' };
      if (!state.registered) throw makeStandaloneError('WHATSAPP_NOT_PAIRED', 'No WhatsApp session is paired.');
      await gateway.reconnect();
      return { action: act, changed: true, state: gateway.state() };
    }
    if (act === 'repair_sandbox') {
      if (!sandbox?.repair) throw makeStandaloneError('SANDBOX_UNAVAILABLE', 'The sandbox subsystem is not attached in this runtime.');
      return { action: act, ...(await sandbox.repair(args.envId || null)) };
    }
    if (act === 'cleanup_resources') {
      if (!resources?.cleanupCache) throw makeStandaloneError('RESOURCES_UNAVAILABLE', 'The resource intelligence subsystem is not attached in this runtime.');
      return { action: act, ...(await resources.cleanupCache()) };
    }
  }

  if (cleanName === 'manage_system_update') {
    if (!['owner', 'local-owner'].includes(actorRole)) {
      throw makeStandaloneError('ACCESS_DENIED', 'Only configured owners can check updates, pull updates, or restart EMMA.');
    }
    if (!updater) throw makeStandaloneError('UPDATER_UNAVAILABLE', 'The system updater is not configured in this runtime.');
    const action = String(args.action || 'status').trim().toLowerCase();
    if (!VALID_SYSTEM_UPDATE_ACTIONS.has(action)) {
      throw makeStandaloneError('CAPABILITY_UNSUPPORTED', `Unsupported manage_system_update action "${action}".`);
    }
    if (args.remote !== undefined && !isValidGitRef(String(args.remote))) {
      throw makeStandaloneError('MODEL_PROPOSAL_INVALID', 'Invalid git remote name.');
    }
    if (args.branch !== undefined && !isValidGitRef(String(args.branch))) {
      throw makeStandaloneError('MODEL_PROPOSAL_INVALID', 'Invalid git branch name.');
    }
    try {
      if (action === 'status') return await updater.getStatus();
      if (action === 'check') return await updater.checkForUpdates({ remote: args.remote, branch: args.branch });
      if (action === 'update') {
        const allowDirty = args.allowDirty === true;
        const restart = args.restart === undefined ? true : Boolean(args.restart);
        return await updater.applyUpdate({
          remote: args.remote || undefined,
          branch: args.branch || undefined,
          allowDirty,
          restart,
          conversationId,
          actorId,
          source: 'whatsapp-owner-standalone'
        });
      }
      if (action === 'restart') {
        return await updater.restartService({
          conversationId,
          actorId,
          source: 'whatsapp-owner-standalone'
        });
      }
    } catch (error) {
      if (error instanceof UpdateError) throw makeStandaloneError(error.code, error.message, error.details);
      throw error;
    }
  }

  if (cleanName === 'manage_whatsapp_modules') {
    return executeManageWhatsAppModulesTool(args, { actorId, actorRole, waEventRuntime });
  }

  if (cleanName === 'quick_action') {
    const act = String(args.action || (args.command || args.name || args.slug ? 'run' : 'list')).trim().toLowerCase();
    try {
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
        if (!found) throw makeStandaloneError('QUICK_ACTION_NOT_FOUND', `Quick action "${target}" was not found.`);
        const stats = (store?.listQuickActionStats?.() || []).find(s => s.slug === found.slug) || null;
        return { action: found, stats };
      }
      if (act === 'create' || act === 'save') {
        if (!['owner', 'local-owner'].includes(actorRole)) {
          throw makeStandaloneError('ACCESS_DENIED', 'Only configured owners can create or modify reusable quick actions.');
        }
        const defInput = args.definition && typeof args.definition === 'object'
          ? args.definition
          : {
              slug: args.slug || args.name || args.command,
              title: args.title,
              description: args.description,
              parameters: args.parameters,
              steps: args.steps,
              combines: args.combines
            };
        if (act === 'create') {
          const slug = defInput.slug || defInput.name || defInput.command;
          const existing = getQuickAction(slug, workspace);
          if (existing) throw makeStandaloneError('QUICK_ACTION_ALREADY_EXISTS', `Quick action "${existing.command}" already exists.`);
        }
        return await saveQuickAction(defInput, { workspace, overwrite: act !== 'create' });
      }
      if (act === 'edit') {
        if (!['owner', 'local-owner'].includes(actorRole)) {
          throw makeStandaloneError('ACCESS_DENIED', 'Only configured owners can edit reusable quick actions.');
        }
        const target = args.target || args.name || args.slug || args.command;
        const existing = getQuickAction(target, workspace);
        if (!existing) throw makeStandaloneError('QUICK_ACTION_NOT_FOUND', `Quick action "${target}" was not found.`);
        const patch = args.definition && typeof args.definition === 'object' ? { ...args.definition } : {};
        if (args.newSlug !== undefined) patch.slug = args.newSlug;
        for (const key of ['title', 'description', 'parameters', 'steps', 'combines']) {
          if (args[key] !== undefined) patch[key] = args[key];
        }
        const definition = { ...existing, ...patch };
        const saved = await saveQuickAction(definition, { workspace });
        if (saved.slug !== existing.slug) await deleteQuickAction(existing.slug, { workspace });
        return { ...saved, operation: 'edit', previousSlug: existing.slug };
      }
      if (act === 'delete') {
        if (!['owner', 'local-owner'].includes(actorRole)) {
          throw makeStandaloneError('ACCESS_DENIED', 'Only configured owners can delete quick actions.');
        }
        const target = args.target || args.name || args.slug || args.command;
        return await deleteQuickAction(target, { workspace });
      }
      if (act === 'run') {
        const nameOrCmd = args.command || args.name || args.slug;
        const stepRunner = (stepTool, stepArgs, stepMeta) => {
          if (!allowedTools.has(stepTool)) {
            throw makeStandaloneError('ACCESS_DENIED', `Tool "${stepTool}" is not allowed for role ${actorRole}.`, { tool: stepTool, actorRole });
          }
          const guard = deterministicStandaloneToolCheck(stepTool, stepArgs, {
            store,
            actorId,
            actorRole,
            conversationId,
            gateway,
            triggerMode,
            nonOwnerTools
          });
          if (guard.action !== 'proceed') {
            throw makeStandaloneError(guard.code || 'ACTION_RETHINK_BLOCKED', guard.feedback || guard.reason);
          }
          return executeStandaloneBotTool(stepTool, stepArgs, {
            ...ctx,
            env: stepMeta?.env || env,
            hardware: hw
          });
        };
        return await runQuickAction({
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
      throw makeStandaloneError('CAPABILITY_UNSUPPORTED', `Unsupported quick_action action "${act}".`);
    } catch (error) {
      if (error instanceof QuickActionError) throw makeStandaloneError(error.code, error.message, error.details);
      throw error;
    }
  }

  if (cleanName === 'whatsapp_operation') {
    const operationArgs = normalizeWhatsAppOperationArgs(args);
    const rawOp = String(operationArgs.operation || '').trim();
    if (!rawOp || isPairingConnectionSocketMethodBlocked(rawOp) || isBlockedPairingOp(rawOp)) {
      throw makeStandaloneError('CAPABILITY_UNSUPPORTED', `WhatsApp operation "${rawOp}" is blocked for safety.`);
    }
    const resolvedOp = resolveSupportedWhatsAppOperation(rawOp);
    const op = resolvedOp.ok ? resolvedOp.operation : rawOp;
    operationArgs.operation = op;
    if (op === 'get_reading_priorities') {
      const cap = Number.isInteger(operationArgs.limit) ? Math.max(1, Math.min(100, operationArgs.limit)) : 30;
      return { priorities: store.listChatPriorities(cap) };
    }
    if (op === 'set_reading_priority') {
      if (!['owner', 'local-owner'].includes(actorRole)) {
        throw makeStandaloneError('ACCESS_DENIED', 'Only configured owners can change chat reading priorities.');
      }
      const jid = normalizeStandaloneJid(operationArgs.jid, conversationId, gateway);
      if (!jid) throw makeStandaloneError('WHATSAPP_JID_INVALID', 'Provide a valid chat jid.');
      return {
        saved: true,
        chatPriority: store.setChatPriority(jid, { priority: operationArgs.priority || 'normal', reason: operationArgs.reason || undefined })
      };
    }
    if (op === 'list_events') {
      const jid = operationArgs.jid ? normalizeStandaloneJid(operationArgs.jid, conversationId, gateway) : null;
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
      const cap = Number.isInteger(operationArgs.limit) ? Math.max(1, Math.min(50, operationArgs.limit)) : 20;
      const rawJid = String(operationArgs.jid || '').trim().toLowerCase();
      const searchAll = rawJid === 'all' || rawJid === '*';
      const hasQuery = Boolean(String(operationArgs.query || '').trim() || (Array.isArray(operationArgs.keywords) && operationArgs.keywords.length));
      if ((searchAll || hasQuery) && typeof store.searchConversationMessages === 'function') {
        const isOwnerRole = ['owner', 'local-owner'].includes(actorRole);
        const targetJid = searchAll ? null : normalizeStandaloneJid(operationArgs.jid, conversationId, gateway);
        const messages = store.searchConversationMessages({
          actorId: actorId || 'local-owner',
          query: operationArgs.query || '',
          keywords: operationArgs.keywords || [],
          conversationId: searchAll ? conversationId : targetJid,
          scope: searchAll ? 'all' : 'chat',
          isOwner: isOwnerRole,
          limit: cap
        });
        return { jid: searchAll ? 'all' : targetJid, query: operationArgs.query || null, count: messages.length, messages };
      }
      const jid = normalizeStandaloneJid(operationArgs.jid, conversationId, gateway);
      if (!jid) throw makeStandaloneError('WHATSAPP_JID_INVALID', 'Provide a valid chat jid.');
      const messages = store.listConversationMessages(jid, { limit: cap, maxChars: 12_000 });
      store.setChatPriority(jid, { markRead: true });
      return { jid, count: messages.length, messages };
    }
    if (op === 'list_media') {
      const jid = operationArgs.jid ? normalizeStandaloneJid(operationArgs.jid, conversationId, gateway) : (conversationId?.includes('@') ? conversationId : null);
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
      const jid = operationArgs.jid ? normalizeStandaloneJid(operationArgs.jid, conversationId, gateway) : (conversationId?.includes('@') ? conversationId : null);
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
        const hydrated = await hydratePulledMedia(indexed.path, indexed);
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
        if (gwPulled?.ok && gwPulled?.path) {
          store?.recordInboundMedia?.({
            conversationId: gwPulled.conversationId || jid || conversationId || 'local-dashboard',
            messageId: gwPulled.messageId || targetMsgId || null,
            senderId: actorId,
            kind: gwPulled.kind,
            fileName: gwPulled.fileName,
            mimetype: gwPulled.mimetype,
            bytes: gwPulled.bytes,
            path: gwPulled.path,
            downloaded: true
          });
          return gwPulled;
        }
      }
      if (typeof gateway?.executeOperation === 'function' && gateway?.state?.()?.state === 'paired') {
        const gwRes = await gateway.executeOperation({ ...operationArgs, operation: 'pull_media', jid, messageId: targetMsgId || operationArgs.messageId }).catch(() => null);
        if (gwRes?.ok && gwRes?.path) return gwRes;
      }
      return { ok: false, error: 'MEDIA_NOT_FOUND', message: 'No matching inbound media file is indexed or cached yet.', directory: gateway?.mediaDir || null };
    }

    if (!gateway?.executeOperation) {
      throw makeStandaloneError('GATEWAY_UNAVAILABLE', 'The WhatsApp gateway is not available.');
    }
    const JID_SCOPED_OPS = new Set([
      'send_text', 'send_media', 'send_file', 'group_metadata', 'group_online', 'profile_picture', 'group_participants',
      'group_update', 'group_requests', 'pin_message', 'star_message', 'chat_modify',
      'report_whatsapp', 'block_contact', 'unblock_contact', 'mark_read', 'edit_message', 'delete_message',
      'react', 'send_poll', 'send_location', 'send_vcard', 'send_event', 'send_link_preview', 'send_call_button',
      'sticker_react'
    ]);
    if (JID_SCOPED_OPS.has(op)) {
      const jid = normalizeStandaloneJid(operationArgs.jid, conversationId, gateway);
      if (!jid) {
        throw makeStandaloneError('WHATSAPP_JID_INVALID', 'Provide a valid WhatsApp JID or phone number.');
      }
      operationArgs.jid = jid;
    } else if (operationArgs.jid) {
      operationArgs.jid = normalizeStandaloneJid(operationArgs.jid, conversationId, gateway) || operationArgs.jid;
    } else if (conversationId && conversationId.includes('@')) {
      operationArgs.jid = normalizeStandaloneJid(conversationId, conversationId, gateway) || conversationId;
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

    if (OUTBOUND_POLICY_OPERATIONS.has(op) && store) {
      const policyTarget = resolveWhatsappTargetJid(op, operationArgs);
      const destCheck = checkStandaloneDestinationPolicy({
        store,
        targetJid: policyTarget || conversationId,
        sourceChatId: conversationId,
        actorId,
        actorRole,
        gateway
      });
      if (!destCheck.allowed) {
        throw makeStandaloneError(destCheck.code || 'CHAT_POLICY_BLOCKED', destCheck.feedback, { reason: destCheck.reason });
      }
    }

    if (op === 'send_text' && typeof operationArgs.text === 'string') {
      const guarded = guardOutboundText(operationArgs.text);
      if (!guarded.ok) {
        throw makeStandaloneError('OUTBOUND_LEAK_BLOCKED', `Blocked outbound text (${guarded.reason}).`);
      }
      operationArgs.text = guarded.text;
    }
    const gwRes = await gateway.executeOperation(operationArgs);
    if (gwRes && typeof gwRes === 'object' && !Array.isArray(gwRes) && !gwRes.outboundEvent) {
      const outboundEvent = describeStandaloneOutboundEvent(operationArgs, gwRes, conversationId);
      if (outboundEvent) return { ...gwRes, outboundEvent };
    }
    return gwRes;
  }

  if (cleanName === 'run_python') {
    if (typeof args.code !== 'string' || !args.code.trim() || args.code.length > 100_000) {
      throw makeStandaloneError('COMMAND_INVALID', 'Provide Python 3 code up to 100,000 characters.');
    }
    const pyEnv = sanitizeChildEnv(hw.buildEnv(env));
    const timeoutMs = (args.timeoutMs === undefined || args.timeoutMs === null || args.timeoutMs === '') ? 120_000 : args.timeoutMs;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600_000) {
      throw makeStandaloneError('COMMAND_TIMEOUT_INVALID', 'Command timeout must be a positive safe integer no greater than 600000 ms.');
    }
    const root = resolve(workspace);
    const rootInfo = await stat(root).catch(() => null);
    if (!rootInfo?.isDirectory()) throw makeStandaloneError('WORKSPACE_NOT_FOUND', 'The configured agent root was not found.');
    if (typeof hw.runPythonFast === 'function') {
      try {
        const poolRes = await hw.runPythonFast({ code: args.code, workspace: root, env: pyEnv, timeoutMs });
        return {
          exitCode: poolRes.timedOut ? null : (poolRes.exitCode ?? 0),
          signal: null,
          timedOut: Boolean(poolRes.timedOut),
          stdout: String(poolRes.stdout || ''),
          stderr: String(poolRes.stderr || ''),
          stdoutTruncated: false,
          stderrTruncated: false,
          warmPoolHit: Boolean(poolRes.warmHit)
        };
      } catch {}
    }
    return runStandaloneCommand({ command: 'python3 -', timeoutMs }, { workspace, store, correlationId: taskId, env: pyEnv, stdinText: args.code });
  }

  if (cleanName === 'run_command') {
    return runStandaloneCommand(args, { workspace, store, correlationId: taskId, env: sanitizeChildEnv(hw.buildEnv(env)) });
  }

  if (cleanName === 'read_file') {
    const readArgs = normalizeStandaloneReadFileArgs(args);
    if (typeof readArgs?.path !== 'string' || !readArgs.path.trim()) {
      throw makeStandaloneError('WORKSPACE_PATH_INVALID', 'read_file requires a non-empty file path.');
    }
    if (readArgs.startLine !== undefined && (!Number.isSafeInteger(readArgs.startLine) || readArgs.startLine < 1)) {
      throw makeStandaloneError('INPUT_INVALID', 'read_file.startLine must be a positive integer (>= 1).');
    }
    if (readArgs.endLine !== undefined && (!Number.isSafeInteger(readArgs.endLine) || readArgs.endLine < 1)) {
      throw makeStandaloneError('INPUT_INVALID', 'read_file.endLine must be a positive integer (>= 1).');
    }
    if (readArgs.startLine !== undefined && readArgs.endLine !== undefined && readArgs.endLine < readArgs.startLine) {
      throw makeStandaloneError('INPUT_INVALID', 'read_file.endLine must be greater than or equal to startLine.');
    }

    const resolveCandidate = async (candidatePath) => {
      const expanded = expandStandaloneHome(candidatePath, env);
      const ownerEligible = ['owner', 'local-owner'].includes(actorRole);
      const wsBase = resolve(workspace);
      try {
        const wsLoc = workspacePath(workspace, expanded);
        await assertNoSymlink(wsLoc.target, wsLoc.base);
        const wsInfo = await stat(wsLoc.target).catch(() => null);
        if (wsInfo) return { location: wsLoc, info: wsInfo };
        if (hasExplicitRepoRoot && ownerEligible && resolve(repoRoot) !== wsBase) {
          const repoLoc = workspacePath(repoRoot, expanded);
          await assertNoSymlink(repoLoc.target, repoLoc.base);
          const repoInfo = await stat(repoLoc.target).catch(() => null);
          if (repoInfo) return { location: repoLoc, info: repoInfo };
        }
        return { location: wsLoc, info: null };
      } catch (wsErr) {
        if (wsErr?.code !== 'WORKSPACE_ACCESS_DENIED') throw wsErr;
        if (home) {
          const mediaInboundRoot = join(resolve(home), 'media', 'inbound');
          const resolvedExpanded = isAbsolute(expanded) ? resolve(expanded) : null;
          if (resolvedExpanded && (resolvedExpanded === mediaInboundRoot || resolvedExpanded.startsWith(mediaInboundRoot + sep))) {
            const mediaLoc = workspacePath(mediaInboundRoot, resolvedExpanded);
            await assertNoSymlink(mediaLoc.target, mediaLoc.base);
            const mediaInfo = await stat(mediaLoc.target).catch(() => null);
            return { location: { ...mediaLoc, relative: relative(resolve(home), mediaLoc.target) || mediaLoc.relative }, info: mediaInfo };
          }
        }
        if (hasExplicitRepoRoot && ownerEligible && isAbsolute(expanded)) {
          const repoBase = resolve(repoRoot);
          const resolvedExpanded = resolve(expanded);
          if (resolvedExpanded === repoBase || resolvedExpanded.startsWith(repoBase + sep)) {
            const repoLoc = workspacePath(repoBase, resolvedExpanded);
            await assertNoSymlink(repoLoc.target, repoLoc.base);
            const repoInfo = await stat(repoLoc.target).catch(() => null);
            return { location: repoLoc, info: repoInfo };
          }
        }
        throw wsErr;
      }
    };

    let effectiveStartLine = readArgs.startLine;
    let effectiveEndLine = readArgs.endLine;
    let resolved = await resolveCandidate(readArgs.path);
    if (!resolved.info && effectiveStartLine === undefined && effectiveEndLine === undefined) {
      const lineSuffix = readArgs.path.match(/^(.+?)(?::(\d+)(?:-(\d+))?|#L(\d+)(?:-L?(\d+))?)$/i);
      if (lineSuffix) {
        const cleanSubPath = lineSuffix[1].trim();
        const sNum = Number(lineSuffix[2] || lineSuffix[4]);
        const eRaw = lineSuffix[3] || lineSuffix[5];
        if (cleanSubPath && Number.isSafeInteger(sNum) && sNum >= 1) {
          const alt = await resolveCandidate(cleanSubPath);
          if (alt.info) {
            resolved = alt;
            if (eRaw) {
              const eNum = Number(eRaw);
              if (Number.isSafeInteger(eNum) && eNum >= sNum) {
                effectiveStartLine = sNum;
                effectiveEndLine = eNum;
              }
            } else {
              effectiveStartLine = Math.max(1, sNum - 25);
              effectiveEndLine = sNum + 75;
            }
          }
        }
      }
    }

    const { location: targetLoc, info } = resolved;
    if (!info) throw makeStandaloneError('WORKSPACE_NOT_FOUND', `Workspace file "${readArgs.path}" was not found.`);
    if (info.isDirectory()) throw makeStandaloneError('WORKSPACE_IS_DIRECTORY', `"${targetLoc.relative}" is a directory; use list_files instead.`);
    if (!info.isFile()) throw makeStandaloneError('WORKSPACE_NOT_FOUND', 'Workspace file was not found.');

    await assertStandaloneTextReadable(targetLoc.target, targetLoc.relative, info.size);
    const hasSlice = effectiveStartLine !== undefined || effectiveEndLine !== undefined;
    if (!hasSlice) {
      if (info.size > STANDALONE_READ_FULL_MAX_BYTES) {
        throw makeStandaloneError('FILE_TOO_LARGE', `"${targetLoc.relative}" is ${(info.size / (1024 * 1024)).toFixed(2)} MB; pass startLine and endLine to read specific line slices.`);
      }
      const rawContent = await readFile(targetLoc.target, 'utf8');
      return { path: targetLoc.relative, content: rawContent };
    }

    if (info.size > STANDALONE_READ_SLICE_MAX_BYTES) {
      throw makeStandaloneError('FILE_TOO_LARGE', `"${targetLoc.relative}" exceeds the 32 MB line-slice read limit.`);
    }
    const startLine = Number.isInteger(effectiveStartLine) && effectiveStartLine >= 1 ? effectiveStartLine : 1;
    const requestedEnd = Number.isInteger(effectiveEndLine) && effectiveEndLine >= startLine ? effectiveEndLine : startLine + 199;

    if (info.size === 0) {
      return {
        path: targetLoc.relative,
        startLine: 1,
        endLine: 0,
        totalLines: 0,
        content: '',
        eof: true,
        message: 'File is empty (0 bytes).'
      };
    }

    if (info.size > STANDALONE_READ_FULL_MAX_BYTES) {
      const streamed = await readStandaloneUtf8SliceStream(targetLoc.target, startLine, requestedEnd);
      const totalLines = streamed.totalLines;
      if (startLine > totalLines) {
        return {
          path: targetLoc.relative,
          startLine,
          endLine: totalLines,
          totalLines,
          content: '',
          eof: true,
          message: `Requested startLine ${startLine} is beyond EOF (${totalLines} total lines).`
        };
      }
      return {
        path: targetLoc.relative,
        startLine,
        endLine: Math.min(totalLines, requestedEnd),
        totalLines,
        content: streamed.collected.join('\n')
      };
    }

    const rawContent = await readFile(targetLoc.target, 'utf8');
    const lines = rawContent.split(/\r?\n/);
    const totalLines = lines.length;
    if (startLine > totalLines) {
      return {
        path: targetLoc.relative,
        startLine,
        endLine: totalLines,
        totalLines,
        content: '',
        eof: true,
        message: `Requested startLine ${startLine} is beyond EOF (${totalLines} total lines).`
      };
    }
    const endLine = Math.min(totalLines, requestedEnd);
    const slice = lines.slice(startLine - 1, endLine).join('\n');
    return { path: targetLoc.relative, startLine, endLine, totalLines, content: slice };
  }

  if (['list_files', 'write_file'].includes(cleanName)) {
    if (cleanName === 'write_file' && (typeof args.path !== 'string' || !args.path.trim())) {
      throw makeStandaloneError('WORKSPACE_PATH_INVALID', 'A workspace path is required.');
    }
    const location = workspacePath(workspace, args.path || '.');
    await assertNoSymlink(location.target, location.base);
    if (cleanName === 'list_files') {
      if (args.maxEntries !== undefined && (!Number.isSafeInteger(args.maxEntries) || args.maxEntries < 1)) {
        throw makeStandaloneError('INPUT_INVALID', 'list_files.maxEntries must be a positive integer (>= 1).');
      }
      const targetInfo = await stat(location.target).catch(() => null);
      if (!targetInfo) throw makeStandaloneError('WORKSPACE_NOT_FOUND', 'Workspace directory was not found.');
      if (!targetInfo.isDirectory()) throw makeStandaloneError('WORKSPACE_NOT_DIRECTORY', `"${location.relative}" is not a directory; use read_file for files.`);
      if (!args.recursive) {
        const entries = await readdir(location.target, { withFileTypes: true }).catch(() => {
          throw makeStandaloneError('WORKSPACE_NOT_FOUND', 'Workspace directory was not found.');
        });
        return { path: location.relative, entries: entries.map(entry => ({ name: entry.name, type: entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : 'other' })) };
      }
      const maxEntries = Number.isInteger(args.maxEntries) ? Math.max(1, Math.min(500, args.maxEntries)) : 200;
      const collected = [];
      let truncated = false;
      const walk = async (dir, prefix) => {
        if (truncated) return;
        const dirEntries = await readdir(dir, { withFileTypes: true }).catch(() => {
          throw makeStandaloneError('WORKSPACE_NOT_FOUND', 'Workspace directory was not found.');
        });
        dirEntries.sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of dirEntries) {
          if (collected.length >= maxEntries) { truncated = true; return; }
          const relName = prefix ? `${prefix}/${entry.name}` : entry.name;
          const type = entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : 'other';
          collected.push({ name: relName, type });
          if (entry.isDirectory() && entry.name !== '.git' && entry.name !== 'node_modules') {
            await walk(join(dir, entry.name), relName);
            if (truncated) return;
          }
        }
      };
      await walk(location.target, '');
      return { path: location.relative, recursive: true, truncated, entries: collected };
    }
    if (cleanName === 'write_file') {
      const existingTargetInfo = await lstat(location.target).catch(() => null);
      if (existingTargetInfo?.isDirectory()) {
        throw makeStandaloneError('WORKSPACE_IS_DIRECTORY', `"${location.relative}" is a directory and cannot be overwritten with write_file.`);
      }
      if (typeof args.content !== 'string') throw makeStandaloneError('INPUT_INVALID', 'File content must be text.');
      const byteLength = Buffer.byteLength(args.content, 'utf8');
      let releaseDisk = null;
      if (byteLength >= 512 * 1024) {
        releaseDisk = await hw.acquire('disk', { requiredDiskBytes: byteLength });
      }
      try {
        await mkdir(resolve(location.target, '..'), { recursive: true, mode: 0o700 });
        const temp = `${location.target}.emma-${process.pid}-${randomUUID()}.tmp`;
        try {
          await writeFile(temp, args.content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
          await rename(temp, location.target);
        } catch (writeErr) {
          await unlink(temp).catch(() => {});
          throw writeErr;
        }
        store?.audit?.({ action: 'standalone.workspace.write', correlationId: taskId, details: { path: location.relative, bytes: args.content.length } });
        return { path: location.relative, bytes: args.content.length, written: true };
      } finally {
        releaseDisk?.();
      }
    }
  }

  throw makeStandaloneError('CAPABILITY_UNSUPPORTED', `Unsupported standalone tool "${cleanName}".`);
}
