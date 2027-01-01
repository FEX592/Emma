import { checkOutboundDisclosure, recordSecurityEvent } from './security/execution-guard.mjs';

const THINKING_TAG_NAMES = '(?:think|thinking|thought|reasoning|analysis|scratchpad|reflection|inner_monologue)';
const CLOSED_THINKING_RE = new RegExp(`<${THINKING_TAG_NAMES}\\b[^>]*>[\\s\\S]*?<\\/${THINKING_TAG_NAMES}>`, 'gi');
const UNCLOSED_THINKING_RE = new RegExp(`<${THINKING_TAG_NAMES}\\b[^>]*>[\\s\\S]*$`, 'gi');
const BRACKET_THINKING_RE = /\[(?:THOUGHT|THINKING|REASONING|INTERNAL)\][\s\S]*?\[\/(?:THOUGHT|THINKING|REASONING|INTERNAL)\]/gi;
const XML_TOOL_TAG_RE = /<(tool_call|function_call|invoke)\b([^>]*)>([\s\S]*?)<\/\1>/gi;
const BRACKET_TOOL_RE = /\[TOOL_CALL\]([\s\S]*?)\[\/TOOL_CALL\]/gi;

export const EMMA_CORE_TOOLS = new Set([
  'list_files',
  'read_file',
  'write_file',
  'run_command',
  'run_python',
  'manage_scheduled_task',
  'manage_memory_links',
  'save_memory',
  'search_memory',
  'query_memory',
  'delete_memory',
  'search_episodes',
  'diagnose',
  'repair',
  'whatsapp_operation',
  'manage_chat_access',
  'quick_action',
  'manage_system_update',
  'manage_capabilities',
  'manage_tasks',
  'load_skill'
]);

export const TOOL_ALIASES = new Map([
  ['bash', 'run_command'],
  ['sh', 'run_command'],
  ['zsh', 'run_command'],
  ['exec', 'run_command'],
  ['execute', 'run_command'],
  ['execute_command', 'run_command'],
  ['run_shell', 'run_command'],
  ['run_bash', 'run_command'],
  ['terminal', 'run_command'],
  ['cmd', 'run_command'],
  ['command', 'run_command'],
  ['local_shell', 'run_command'],
  ['shell_exec', 'run_command'],
  ['run', 'run_command'],

  ['read', 'read_file'],
  ['cat', 'read_file'],
  ['view_file', 'read_file'],
  ['open_file', 'read_file'],
  ['read_text_file', 'read_file'],
  ['get_file', 'read_file'],
  ['file_read', 'read_file'],

  ['write', 'write_file'],
  ['create_file', 'write_file'],
  ['save_file', 'write_file'],
  ['write_to_file', 'write_file'],
  ['edit_file', 'write_file'],
  ['overwrite_file', 'write_file'],
  ['file_write', 'write_file'],
  ['replace_file', 'write_file'],

  ['ls', 'list_files'],
  ['dir', 'list_files'],
  ['list_dir', 'list_files'],
  ['list_directory', 'list_files'],
  ['find_files', 'list_files'],
  ['glob', 'list_files'],
  ['walk_dir', 'list_files'],
  ['tree', 'list_files'],

  ['remember', 'save_memory'],
  ['memory_save', 'save_memory'],
  ['store_memory', 'save_memory'],
  ['recall', 'search_memory'],
  ['memory_search', 'search_memory'],
  ['find_memory', 'search_memory'],
  ['memory_query', 'query_memory'],
  ['db_memory', 'query_memory'],
  ['pick_memory', 'query_memory'],
  ['forget', 'delete_memory'],
  ['memory_delete', 'delete_memory'],
  ['search_history', 'search_episodes'],
  ['episodes_search', 'search_episodes'],
  ['system_diagnose', 'diagnose'],
  ['healthcheck', 'diagnose'],
  ['inspect_failure', 'diagnose'],
  ['system_repair', 'repair'],
  ['chat_access', 'manage_chat_access'],
  ['access_control', 'manage_chat_access'],
  ['quick_actions', 'quick_action'],
  ['quickaction', 'quick_action'],
  ['run_quick_action', 'quick_action'],
  ['launch_quick_action', 'quick_action'],
  ['system_update', 'manage_system_update'],
  ['self_update', 'manage_system_update'],
  ['update_system', 'manage_system_update'],
  ['update_emma', 'manage_system_update'],
  ['check_updates', 'manage_system_update'],
  ['restart_service', 'manage_system_update'],
  ['restart_emma', 'manage_system_update'],
  ['system_restart', 'manage_system_update'],
  ['manage_task', 'manage_tasks'],
  ['task_manager', 'manage_tasks'],
  ['tasks', 'manage_tasks'],
  ['task', 'manage_tasks']
]);

export const STORE_WHATSAPP_OPERATIONS = new Set([
  'read_chat_history',
  'set_reading_priority',
  'get_reading_priorities',
  'list_events',
  'list_media',
  'pull_media'
]);

export const GATEWAY_CONVENIENCE_OPERATIONS = new Set([
  'discover',
  'mention_capabilities',
  'send_text',
  'send_media',
  'send_file',
  'react',
  'edit_message',
  'delete_message',
  'mark_read',
  'send_poll',
  'send_location',
  'send_presence',
  'find_group',
  'list_groups',
  'group_metadata',
  'group_participants',
  'group_update',
  'group_create',
  'group_join',
  'group_invite_info',
  'group_requests',
  'contact_lookup',
  'profile_picture',
  'set_profile_picture',
  'remove_profile_picture',
  'update_profile',
  'resolve_jid',
  'fetch_status',
  'privacy_settings',
  'block_contact',
  'unblock_contact',
  'blocklist',
  'favorites',
  'pin_message',
  'star_message',
  'chat_modify',
  'status_post',
  'group_status',
  'status_action',
  'call_link',
  'newsletter_action',
  'community_action',
  'report_whatsapp',
  'forward_message',
  'detect_device',
  'group_online',
  'ai_group',
  'send_vcard',
  'send_event',
  'chat_customize',
  'send_link_preview',
  'send_call_button',
  'sticker_react',
  'contact_action',
  'business_action',
  'account_action',
  'interact_message',
  'inspect_message',
  'vote_poll',
  'poll_results',
  'send_interactive',
  'raw_send',
  'raw_relay',
  'raw_query',
  'raw_node',
  'baileys_exec',
  'socket_info'
]);

export function resolveWhatsappTargetJid(op, args = {}, { interactAction = '' } = {}) {
  const cleanOp = String(op || '').trim();
  if ((cleanOp === 'sendMessage' || cleanOp === 'relayMessage') && Array.isArray(args?.socketArgs) && args.socketArgs[0]) {
    return args.socketArgs[0];
  }
  if (cleanOp === 'raw_send' || cleanOp === 'raw_relay') {
    return args?.jid || args?.target || args?.targetJid || args?.to || args?.chatId || args?.chat || args?.recipient;
  }
  if (cleanOp === 'forward_message' || (cleanOp === 'interact_message' && ['forward', 'fw'].includes(interactAction))) {
    return args?.target || args?.targetJid || args?.jid || args?.to || args?.chatId;
  }
  return args?.jid ?? args?.to ?? args?.chat ?? args?.chatId ?? args?.recipient ?? args?.target ?? args?.targetJid;
}

export const INTERACT_MESSAGE_READ_ONLY_ACTIONS = new Set([
  'inspect',
  'get',
  'read',
  'info',
  'details',
  'metadata',
  'poll_results',
  'tally',
  'poll_tally',
  'results',
  'reactions',
  'list_reactions',
  'list',
  'view'
]);

export const NEWSLETTER_READ_ONLY_ACTIONS = new Set([
  'subscribed',
  'list',
  'info',
  'metadata',
  'get',
  'read',
  'fetch_messages',
  'messages',
  'history',
  'subscribers',
  'admin_count',
  'admin_capabilities',
  'capabilities',
  'can_post_status',
  'subscribe_updates',
  'live_updates'
]);

export function resolveEffectiveInteractAction(args = {}) {
  const input = args && typeof args === 'object' ? args : {};
  const explicit = input.action ?? input.subAction ?? input.interactAction;
  if (typeof explicit === 'string' && explicit.trim()) {
    return explicit.trim().toLowerCase();
  }
  if (input.emoji !== undefined && input.emoji !== null) {
    return 'react';
  }
  if (
    (Array.isArray(input.selectedOptions) && input.selectedOptions.length > 0)
    || (Array.isArray(input.votes) && input.votes.length > 0)
    || input.option !== undefined
  ) {
    return 'vote';
  }
  if (input.targetJid || input.toJid || input.forwardTo) {
    return 'forward';
  }
  if (input.text || input.caption || input.path || input.mediaPath) {
    return 'reply';
  }
  return 'inspect';
}

export function isInteractMessageReadOnly(args = {}) {
  const input = args && typeof args === 'object' ? args : {};
  if (input.publish === true) return false;
  return INTERACT_MESSAGE_READ_ONLY_ACTIONS.has(resolveEffectiveInteractAction(input));
}

// Curated baseline list of verified gitplog@1.1.0 / Baileys socket methods (kept for prompt reference & compatibility).
// At runtime, EMMA can invoke ANY live callable raw Baileys socket method except pairing/connection lifecycle methods.
export const SAFE_BAILEYS_SOCKET_METHODS = new Set([
  'sendMessage',
  'readMessages',
  'sendPresenceUpdate',
  'presenceSubscribe',
  'chatModify',
  'star',
  'fetchMessageHistory',
  'updateMediaMessage',
  'relayMessage',
  'requestPlaceholderResend',
  'onWhatsApp',
  'findUserId',
  'addOrEditContact',
  'removeContact',
  'profilePictureUrl',
  'updateProfilePicture',
  'removeProfilePicture',
  'updateProfileName',
  'updateProfileStatus',
  'fetchStatus',
  'fetchBlocklist',
  'updateBlockStatus',
  'fetchPrivacySettings',
  'updateLastSeenPrivacy',
  'updateOnlinePrivacy',
  'updateProfilePicturePrivacy',
  'updateStatusPrivacy',
  'updateGroupsAddPrivacy',
  'updateReadReceiptsPrivacy',
  'updateCallPrivacy',
  'updateMessagesPrivacy',
  'updateDisableLinkPreviewsPrivacy',
  'updateDefaultDisappearingMode',
  'fetchDisappearingDuration',
  'addToFavorites',
  'removeFromFavorites',
  'createCallLink',
  'groupCall',
  'cancelGroupCall',
  'rejectCall',
  'removeCompanionDevice',
  'reportUser',
  'reportMessage',
  'reportGroup',
  'reportAndBlockUser',
  'reportSpam',
  'reportJid',
  'sendStatus',
  'sendGroupStatus',
  'likeStatus',
  'viewStatus',
  'commentStatus',
  'likeGroupStatus',
  'viewGroupStatus',
  'getStatusPrivacy',
  'setStatusPrivacy',
  'getReachabilitySettings',
  'setReachabilitySettings',
  'getPushConfig',
  'setPushConfig',
  'getUserDisclosures',
  'acceptTosNotice',
  'getChatBlockingStatus',
  'updateChatBlockingStatus',
  'groupFetchAllParticipating',
  'groupMetadata',
  'groupCreate',
  'groupParticipantsUpdate',
  'groupUpdateSubject',
  'groupUpdateDescription',
  'groupSettingUpdate',
  'groupInviteCode',
  'groupRevokeInvite',
  'groupAcceptInvite',
  'groupGetInviteInfo',
  'groupLeave',
  'groupToggleEphemeral',
  'groupRequestParticipantsList',
  'groupRequestParticipantsUpdate',
  'groupJoinApprovalMode',
  'groupMemberAddMode',
  'toggleGroupHistory',
  'updateMemberLabel',
  'getGroupProfilePictures',
  'aiGroupCreate',
  'aiGroupAddBot',
  'aiGroupMetadata',
  'aiGroupLeave',
  'aiPrompt',
  'getBotListV2',
  'getBotProfile',
  'blockBot',
  'unblockBot',
  'communityMetadata',
  'communityCreate',
  'communityCreateGroup',
  'communityFetchAllParticipating',
  'communityFetchLinkedGroups',
  'communityLeave',
  'communityUpdateSubject',
  'communityUpdateDescription',
  'communityLinkGroup',
  'communityUnlinkGroup',
  'communityParticipantsUpdate',
  'communityInviteCode',
  'communityGetInviteInfo',
  'newsletterMetadata',
  'newsletterGetInviteInfo',
  'newsletterFollow',
  'newsletterUnfollow',
  'newsletterLeave',
  'newsletterMute',
  'newsletterUnmute',
  'newsletterUpdateName',
  'newsletterUpdateDescription',
  'newsletterUpdatePicture',
  'newsletterRemovePicture',
  'newsletterFetchMessages',
  'newsletterReactMessage',
  'newsletterCreate',
  'newsletterSubscribed',
  'newsletterSubscribers',
  'newsletterAdminCount',
  'sendNewsletterStatus',
  'checkUsername',
  'checkUsernameMulti',
  'getMyUsername',
  'setUsername',
  'deleteUsername',
  'findUserByUsername',
  'getUsernameRecommendations',
  'fetchContactUsernames',
  'checkStatusWA',
  'checkNumberAvailable',
  'updateBusinessProfile',
  'getBusinessProfile',
  'updateCoverPhoto',
  'removeCoverPhoto',
  'getCatalog',
  'getCollections',
  'getOrderDetails',
  'productCreate',
  'productUpdate',
  'productDelete',
  'addChatLabel',
  'removeChatLabel',
  'addMessageLabel',
  'removeMessageLabel',
  'addOrEditQuickReply',
  'removeQuickReply',
  'resyncAppState'
]);

// ONLY pairing and connection-lifecycle methods/properties remain blocked from agent/tool invocation.
export const PAIRING_CONNECTION_BLOCKED_SOCKET_METHODS = new Set([
  'requestPairingCode',
  'fetchQRCode',
  'pairingCode',
  'requestRegistrationCode',
  'register',
  'startFreshPairing',
  'completePairing',
  'waitForPairing',
  'logout',
  'end',
  'connect',
  'reconnect',
  'disconnect',
  'shutdown',
  'ws',
  'ev',
  'authState',
  'auth',
  'authDir',
  'creds',
  'keys',
  'saveCreds',
  'useMultiFileAuthState',
  'makeWASocket',
  'makeCacheableSignalKeyStore',
  'pendingPairing',
  'pairingRetries',
  'refreshWaVersion',
  'clearAuthState',
  'deleteSession',
  'reset',
  '__proto__',
  'constructor',
  'prototype'
]);

const PAIRING_CONNECTION_BLOCKED_LOWER = new Set(
  [...PAIRING_CONNECTION_BLOCKED_SOCKET_METHODS].map(name => name.toLowerCase())
);

export const SOCKET_METHOD_PATH_RE = /^[a-zA-Z_$][a-zA-Z0-9_$]*(?:\.[a-zA-Z_$][a-zA-Z0-9_$]*)*$/;

export function isValidSocketMethodPath(rawName) {
  const trimmed = typeof rawName === 'string' ? rawName.trim() : '';
  return Boolean(trimmed && SOCKET_METHOD_PATH_RE.test(trimmed));
}

export function isPairingConnectionSocketMethodBlocked(rawName) {
  const trimmed = typeof rawName === 'string' ? rawName.trim() : '';
  if (!trimmed) return false;
  return trimmed.split('.').some(segment => PAIRING_CONNECTION_BLOCKED_LOWER.has(segment.toLowerCase()));
}

export const SUPPORTED_WHATSAPP_OPERATIONS = new Set([
  ...STORE_WHATSAPP_OPERATIONS,
  ...GATEWAY_CONVENIENCE_OPERATIONS,
  ...SAFE_BAILEYS_SOCKET_METHODS
]);

const SUPPORTED_WHATSAPP_OPERATIONS_LOWER = new Map(
  [...SUPPORTED_WHATSAPP_OPERATIONS].map(op => [op.toLowerCase(), op])
);

export const WHATSAPP_OPERATION_ALIASES = new Map([
  ['discover', 'discover'],
  ['socket_info', 'socket_info'],
  ['inspect_socket', 'socket_info'],
  ['socket_state', 'socket_info'],
  ['baileys_info', 'socket_info'],
  ['send_text', 'send_text'],
  ['send_message', 'send_text'],
  ['sendmessage', 'send_text'],
  ['send_whatsapp', 'send_text'],
  ['send_media', 'send_media'],
  ['send_file', 'send_file'],
  ['send_image', 'send_media'],
  ['send_photo', 'send_media'],
  ['send_video', 'send_media'],
  ['send_audio', 'send_media'],
  ['send_voice', 'send_media'],
  ['send_ptt', 'send_media'],
  ['send_document', 'send_file'],
  ['send_sticker', 'send_media'],
  ['find_group', 'find_group'],
  ['search_groups', 'find_group'],
  ['list_groups', 'list_groups'],
  ['get_groups', 'list_groups'],
  ['groupfetchalloccuring', 'list_groups'],
  ['groupfetchallparticipating', 'list_groups'],
  ['group_metadata', 'group_metadata'],
  ['get_group_metadata', 'group_metadata'],
  ['groupmetadata', 'group_metadata'],
  ['contact_lookup', 'contact_lookup'],
  ['lookup_contact', 'contact_lookup'],
  ['check_number', 'contact_lookup'],
  ['onwhatsapp', 'contact_lookup'],
  ['profile_picture', 'profile_picture'],
  ['get_profile_picture', 'profile_picture'],
  ['profilepictureurl', 'profile_picture'],
  ['group_participants', 'group_participants'],
  ['update_participants', 'group_participants'],
  ['groupparticipantsupdate', 'group_participants'],
  ['add_participant', 'group_participants'],
  ['add_participants', 'group_participants'],
  ['add_member', 'group_participants'],
  ['add_members', 'group_participants'],
  ['invite_participant', 'group_participants'],
  ['invite_participants', 'group_participants'],
  ['remove_participant', 'group_participants'],
  ['remove_participants', 'group_participants'],
  ['kick_participant', 'group_participants'],
  ['kick_participants', 'group_participants'],
  ['kick_member', 'group_participants'],
  ['kick_members', 'group_participants'],
  ['remove_member', 'group_participants'],
  ['remove_members', 'group_participants'],
  ['ban_participant', 'group_participants'],
  ['ban_participants', 'group_participants'],
  ['promote_participant', 'group_participants'],
  ['promote_participants', 'group_participants'],
  ['make_admin', 'group_participants'],
  ['grant_admin', 'group_participants'],
  ['demote_participant', 'group_participants'],
  ['demote_participants', 'group_participants'],
  ['remove_admin', 'group_participants'],
  ['revoke_admin', 'group_participants'],
  ['react', 'react'],
  ['send_reaction', 'react'],
  ['reaction', 'react'],
  ['edit_message', 'edit_message'],
  ['delete_message', 'delete_message'],
  ['mark_read', 'mark_read'],
  ['read_messages', 'mark_read'],
  ['read_chat_history', 'read_chat_history'],
  ['read_history', 'read_chat_history'],
  ['chat_history', 'read_chat_history'],
  ['set_reading_priority', 'set_reading_priority'],
  ['reading_priority', 'set_reading_priority'],
  ['get_reading_priorities', 'get_reading_priorities'],
  ['reading_priorities', 'get_reading_priorities'],
  ['list_events', 'list_events'],
  ['recent_events', 'list_events'],
  ['whatsapp_events', 'list_events'],
  ['get_events', 'list_events'],
  ['list_whatsapp_events', 'list_events'],
  ['send_poll', 'send_poll'],
  ['poll', 'send_poll'],
  ['send_location', 'send_location'],
  ['location', 'send_location'],
  ['send_presence', 'send_presence'],
  ['presence', 'send_presence'],
  ['group_update', 'group_update'],
  ['group_subject', 'group_update'],
  ['groupupdatesubject', 'group_update'],
  ['group_description', 'group_update'],
  ['groupupdatedescription', 'group_update'],
  ['group_setting', 'group_update'],
  ['group_settings', 'group_update'],
  ['groupsettingupdate', 'group_update'],
  ['group_ephemeral', 'group_update'],
  ['group_leave', 'group_update'],
  ['groupleave', 'group_update'],
  ['group_invite_code', 'group_update'],
  ['groupinvitecode', 'group_update'],
  ['group_revoke_invite', 'group_update'],
  ['grouprevokeinvite', 'group_update'],
  ['block_contact', 'block_contact'],
  ['unblock_contact', 'unblock_contact'],
  ['list_media', 'list_media'],
  ['list_inbound_media', 'list_media'],
  ['recent_media', 'list_media'],
  ['media_history', 'list_media'],
  ['pull_media', 'pull_media'],
  ['pull_inbound_media', 'pull_media'],
  ['get_media', 'pull_media'],
  ['fetch_media', 'pull_media'],
  ['download_media', 'pull_media'],
  ['get_inbound_media', 'pull_media'],
  ['group_create', 'group_create'],
  ['create_group', 'group_create'],
  ['group_join', 'group_join'],
  ['join_group', 'group_join'],
  ['group_invite_info', 'group_invite_info'],
  ['invite_info', 'group_invite_info'],
  ['group_requests', 'group_requests'],
  ['pending_requests', 'group_requests'],
  ['set_profile_picture', 'set_profile_picture'],
  ['set_pfp', 'set_profile_picture'],
  ['remove_profile_picture', 'remove_profile_picture'],
  ['delete_profile_picture', 'remove_profile_picture'],
  ['update_profile', 'update_profile'],
  ['resolve_jid', 'resolve_jid'],
  ['find_user', 'resolve_jid'],
  ['fetch_status', 'fetch_status'],
  ['get_bio', 'fetch_status'],
  ['privacy_settings', 'privacy_settings'],
  ['blocklist', 'blocklist'],
  ['get_blocklist', 'blocklist'],
  ['favorites', 'favorites'],
  ['pin_message', 'pin_message'],
  ['unpin_message', 'pin_message'],
  ['star_message', 'star_message'],
  ['unstar_message', 'star_message'],
  ['chat_modify', 'chat_modify'],
  ['clear_chat', 'chat_modify'],
  ['pin_chat', 'chat_modify'],
  ['archive_chat', 'chat_modify'],
  ['status_post', 'status_post'],
  ['post_story', 'status_post'],
  ['group_status', 'group_status'],
  ['status_action', 'status_action'],
  ['call_link', 'call_link'],
  ['create_call_link', 'call_link'],
  ['newsletter_action', 'newsletter_action'],
  ['channel_action', 'newsletter_action'],
  ['community_action', 'community_action'],
  ['report_whatsapp', 'report_whatsapp'],
  ['forward_message', 'forward_message'],
  ['forward', 'forward_message'],
  ['fw', 'forward_message'],
  ['detect_device', 'detect_device'],
  ['device', 'detect_device'],
  ['group_online', 'group_online'],
  ['listonline', 'group_online'],
  ['online', 'group_online'],
  ['ai_group', 'ai_group'],
  ['aigroup', 'ai_group'],
  ['send_vcard', 'send_vcard'],
  ['vcard', 'send_vcard'],
  ['vcf', 'send_vcard'],
  ['send_event', 'send_event'],
  ['event', 'send_event'],
  ['ics', 'send_event'],
  ['chat_customize', 'chat_customize'],
  ['theme', 'chat_customize'],
  ['chatbubble', 'chat_customize'],
  ['wallpaper', 'chat_customize'],
  ['send_link_preview', 'send_link_preview'],
  ['link_preview', 'send_link_preview'],
  ['preview', 'send_link_preview'],
  ['send_call_button', 'send_call_button'],
  ['call_button', 'send_call_button'],
  ['sticker_react', 'sticker_react'],
  ['sreact', 'sticker_react'],
  ['stickermeta', 'sticker_react'],
  ['contact_action', 'contact_action'],
  ['business_action', 'business_action'],
  ['business', 'business_action'],
  ['account_action', 'account_action'],
  ['account', 'account_action'],
  ['username', 'account_action'],
  ['bancheck', 'account_action'],
  ['interact_message', 'interact_message'],
  ['interact', 'interact_message'],
  ['reply_message', 'interact_message'],
  ['inspect_message', 'inspect_message'],
  ['inspect', 'inspect_message'],
  ['vote_poll', 'vote_poll'],
  ['vote', 'vote_poll'],
  ['answer_poll', 'vote_poll'],
  ['poll_results', 'poll_results'],
  ['poll_tally', 'poll_results'],
  ['send_interactive', 'send_interactive'],
  ['interactive', 'send_interactive'],
  ['carousel', 'send_interactive'],
  ['album', 'send_interactive'],
  ['buttons', 'send_interactive'],
  ['list_message', 'send_interactive'],
  ['channel', 'newsletter_action'],
  ['raw_send', 'raw_send'],
  ['send_raw', 'raw_send'],
  ['raw_message', 'raw_send'],
  ['unrestricted_send', 'raw_send'],
  ['raw_relay', 'raw_relay'],
  ['relay_raw', 'raw_relay'],
  ['raw_query', 'raw_query'],
  ['iq_query', 'raw_query'],
  ['raw_node', 'raw_node'],
  ['raw_stanza', 'raw_node'],
  ['send_node', 'raw_node'],
  ['baileys_exec', 'baileys_exec'],
  ['custom_baileys', 'baileys_exec'],
  ['raw_baileys', 'baileys_exec'],
  ['baileys_script', 'baileys_exec'],
  ['baileys_setup', 'baileys_exec']
]);

export function resolveSupportedWhatsAppOperation(rawOp, liveCapabilities = null) {
  const trimmed = typeof rawOp === 'string' ? rawOp.trim() : '';
  if (!trimmed) return { ok: false, operation: '', reason: 'missing' };

  if (isPairingConnectionSocketMethodBlocked(trimmed)) {
    return { ok: false, operation: trimmed, reason: 'pairing_connection_restricted' };
  }

  let canonical = '';
  if (STORE_WHATSAPP_OPERATIONS.has(trimmed) || GATEWAY_CONVENIENCE_OPERATIONS.has(trimmed)) {
    canonical = trimmed;
  } else {
    const lower = trimmed.toLowerCase();
    const knownMatch = SUPPORTED_WHATSAPP_OPERATIONS_LOWER.get(lower)
      || WHATSAPP_OPERATION_ALIASES.get(lower)
      || '';
    if (knownMatch && (STORE_WHATSAPP_OPERATIONS.has(knownMatch) || GATEWAY_CONVENIENCE_OPERATIONS.has(knownMatch))) {
      canonical = knownMatch;
    } else if (SAFE_BAILEYS_SOCKET_METHODS.has(trimmed)) {
      canonical = trimmed;
    } else if (knownMatch && SAFE_BAILEYS_SOCKET_METHODS.has(knownMatch)) {
      canonical = knownMatch;
    }
  }

  if (canonical && (STORE_WHATSAPP_OPERATIONS.has(canonical) || GATEWAY_CONVENIENCE_OPERATIONS.has(canonical))) {
    return { ok: true, operation: canonical, reason: null };
  }

  const candidate = canonical || trimmed;
  if (!isValidSocketMethodPath(candidate)) {
    return { ok: false, operation: trimmed, reason: 'unsupported' };
  }
  if (isPairingConnectionSocketMethodBlocked(candidate)) {
    return { ok: false, operation: candidate, reason: 'pairing_connection_restricted' };
  }

  if (liveCapabilities instanceof Set && liveCapabilities.size > 0) {
    if (liveCapabilities.has(candidate)) {
      return { ok: true, operation: candidate, reason: null };
    }
    const candidateLower = candidate.toLowerCase();
    for (const cap of liveCapabilities) {
      if (cap.toLowerCase() === candidateLower && !isPairingConnectionSocketMethodBlocked(cap)) {
        return { ok: true, operation: cap, reason: null };
      }
    }
    return { ok: false, operation: candidate, reason: 'unavailable_on_live_socket' };
  }

  return { ok: true, operation: candidate, reason: null };
}

export const PROPOSAL_TYPE_SET = new Set([
  'final', 'final_answer', 'answer', 'response', 'complete', 'completed', 'reply', 'message', 'assistant', 'text', 'output', 'done',
  'clarification', 'question', 'clarify', 'ask',
  'progress', 'status', 'update',
  'pause', 'pause_and_inform',
  'plan_review', 'plan',
  'no_reply', 'noreply', 'no-reply', 'silent', 'quiet', 'ignore', 'watch', 'pass', 'skip',
  'tool_call', 'tool_calls', 'function_call', 'tool', 'call', 'action'
]);

export function normalizeToolKeyName(rawName) {
  return String(rawName || '')
    .trim()
    .replace(/^(?:functions|tools|tool|default_api|emma|api)[.:/]/i, '')
    .trim();
}

export function isKnownToolOrOperationKey(rawName) {
  const name = normalizeToolKeyName(rawName);
  if (!name) return false;
  const lower = name.toLowerCase();
  if (EMMA_CORE_TOOLS.has(name) || EMMA_CORE_TOOLS.has(lower)) return true;
  if (TOOL_ALIASES.has(lower)) return true;
  if (WHATSAPP_OPERATION_ALIASES.has(lower)) return true;
  if (SUPPORTED_WHATSAPP_OPERATIONS.has(name) || SUPPORTED_WHATSAPP_OPERATIONS_LOWER.has(lower)) return true;
  if (lower === 'shell' || lower === 'whatsapp' || lower === 'wa') return true;
  const prefixed = name.match(/^(?:whatsapp_operation|whatsapp|wa|baileys|sock)[.:/]([a-zA-Z0-9_.$]+)$/i);
  if (prefixed) {
    const sub = prefixed[1];
    return !isPairingConnectionSocketMethodBlocked(sub) && isValidSocketMethodPath(sub);
  }
  return false;
}

const PARTICIPANT_ACTION_SYNONYMS = new Map([
  ['add', 'add'], ['invite', 'add'], ['append', 'add'], ['add_member', 'add'], ['add_members', 'add'], ['add_participant', 'add'], ['add_participants', 'add'],
  ['remove', 'remove'], ['kick', 'remove'], ['ban', 'remove'], ['drop', 'remove'], ['delete', 'remove'], ['rm', 'remove'], ['evict', 'remove'], ['expel', 'remove'],
  ['remove_member', 'remove'], ['remove_members', 'remove'], ['remove_participant', 'remove'], ['remove_participants', 'remove'],
  ['kick_member', 'remove'], ['kick_members', 'remove'], ['kick_participant', 'remove'], ['kick_participants', 'remove'], ['ban_participant', 'remove'], ['ban_participants', 'remove'],
  ['promote', 'promote'], ['admin', 'promote'], ['make_admin', 'promote'], ['grant_admin', 'promote'], ['op', 'promote'], ['upgrade', 'promote'], ['promote_participant', 'promote'], ['promote_participants', 'promote'],
  ['demote', 'demote'], ['unadmin', 'demote'], ['remove_admin', 'demote'], ['revoke_admin', 'demote'], ['deop', 'demote'], ['downgrade', 'demote'], ['demote_participant', 'demote'], ['demote_participants', 'demote']
]);

const GROUP_ACTION_SYNONYMS = new Map([
  ['settings', 'setting'], ['setting', 'setting'],
  ['revoke', 'revoke_invite'], ['revoke_invite', 'revoke_invite'],
  ['invite', 'invite_code'], ['invite_code', 'invite_code'],
  ['name', 'subject'], ['title', 'subject'], ['subject', 'subject'],
  ['desc', 'description'], ['topic', 'description'], ['description', 'description'],
  ['disappearing', 'ephemeral'], ['ephemeral', 'ephemeral'],
  ['approval', 'approval_mode'], ['approval_mode', 'approval_mode']
]);

const GROUP_SETTING_SYNONYMS = new Map([
  ['announcement', 'announcement'], ['announce', 'announcement'], ['admins_only', 'announcement'], ['admin_only', 'announcement'],
  ['not_announcement', 'not_announcement'], ['not_announce', 'not_announcement'], ['unannounce', 'not_announcement'], ['open', 'not_announcement'], ['everyone', 'not_announcement'],
  ['locked', 'locked'], ['lock', 'locked'],
  ['unlocked', 'unlocked'], ['unlock', 'unlocked']
]);

const PRESENCE_STATE_SYNONYMS = new Map([
  ['available', 'available'], ['online', 'available'],
  ['unavailable', 'unavailable'], ['offline', 'unavailable'],
  ['composing', 'composing'], ['typing', 'composing'],
  ['recording', 'recording'], ['voice', 'recording'],
  ['paused', 'paused'], ['idle', 'paused']
]);

function coerceParticipantEntry(item) {
  if (typeof item === 'string') return item.trim();
  if (typeof item === 'number' && Number.isFinite(item)) return String(item);
  if (item && typeof item === 'object') {
    const val = item.jid ?? item.id ?? item.phoneNumber ?? item.phone ?? item.number ?? item.userJid ?? item.targetJid;
    if (typeof val === 'string' && val.trim()) return val.trim();
    if (typeof val === 'number' && Number.isFinite(val)) return String(val);
  }
  return '';
}

function normalizeParticipantArray(raw) {
  if (Array.isArray(raw)) {
    return raw.map(coerceParticipantEntry).filter(Boolean);
  }
  if (typeof raw === 'string' && raw.trim()) {
    return raw.split(/[,\n]+/).map(s => s.trim()).filter(Boolean);
  }
  const single = coerceParticipantEntry(raw);
  return single ? [single] : [];
}

export function normalizeWhatsAppOperationArgs(rawArgs, sourceAlias = '') {
  if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) return rawArgs;
  const args = { ...rawArgs };
  const rawOpInput = typeof args.operation === 'string' ? args.operation.trim() : '';
  const rawAliasInput = typeof sourceAlias === 'string' ? sourceAlias.trim() : '';
  const rawOpLower = (rawOpInput || rawAliasInput).toLowerCase();
  const aliasLower = rawAliasInput.toLowerCase();
  const canonicalOp = WHATSAPP_OPERATION_ALIASES.get(rawOpLower)
    || SUPPORTED_WHATSAPP_OPERATIONS_LOWER.get(rawOpLower)
    || rawOpInput
    || WHATSAPP_OPERATION_ALIASES.get(aliasLower)
    || '';

  for (const key of [
    'jid', 'target', 'targetJid', 'sourceJid', 'groupJid', 'participant', 'priority', 'mediaType', 'kind',
    'participantAction', 'groupAction', 'setting', 'state', 'action',
    'messageId', 'quotedMessageId', 'query', 'event', 'direction', 'reason', 'emoji'
  ]) {
    if (key in args && (args[key] === undefined || args[key] === null || (typeof args[key] === 'string' && !args[key].trim()))) {
      delete args[key];
    }
  }

  if (args.socketArgs === null || args.socketArgs === '') delete args.socketArgs;
  else if (typeof args.socketArgs === 'string' && args.socketArgs.trim().startsWith('[')) {
    try {
      const parsed = JSON.parse(args.socketArgs);
      if (Array.isArray(parsed)) args.socketArgs = parsed;
    } catch {}
  }

  if (args.jid === undefined) {
    const jidCandidate = args.to ?? args.chat ?? args.chatId ?? args.recipient ?? args.target
      ?? (['group_participants', 'group_update', 'group_metadata', 'group_online', 'group_requests'].includes(canonicalOp) ? args.groupJid : undefined);
    if (typeof jidCandidate === 'string' && jidCandidate.trim()) args.jid = jidCandidate.trim();
  }

  if (args.selectedOptions === undefined && (Array.isArray(args.choices) || Array.isArray(args.selections))) {
    args.selectedOptions = args.choices ?? args.selections;
  }

  if (canonicalOp === 'group_participants') {
    if (Array.isArray(args.socketArgs) && args.socketArgs.length > 0) {
      if (args.jid === undefined && typeof args.socketArgs[0] === 'string' && args.socketArgs[0].trim()) {
        args.jid = args.socketArgs[0].trim();
      }
      if (args.participants === undefined && args.numbers === undefined && args.socketArgs[1] !== undefined) {
        const list = normalizeParticipantArray(args.socketArgs[1]);
        if (list.length) args.participants = list;
      }
      if (args.participantAction === undefined && typeof args.socketArgs[2] === 'string' && args.socketArgs[2].trim()) {
        args.participantAction = args.socketArgs[2].trim();
      }
    }
    if (args.participants === undefined && args.numbers === undefined) {
      const cand = args.members ?? args.users ?? args.targets ?? args.phones ?? args.jids
        ?? args.participant ?? args.member ?? args.user ?? args.userJid ?? args.targetJid;
      if (cand !== undefined) {
        const list = normalizeParticipantArray(cand);
        if (list.length) args.participants = list;
      }
    } else {
      if (args.participants !== undefined) args.participants = normalizeParticipantArray(args.participants);
      if (args.numbers !== undefined) args.numbers = normalizeParticipantArray(args.numbers);
    }
    if (args.participantAction === undefined) {
      const paCand = args.participantsAction ?? args.participant_action ?? args.subAction ?? args.sub_action
        ?? args.action ?? args.mode ?? args.type ?? args.command;
      if (typeof paCand === 'string' && paCand.trim()) {
        args.participantAction = paCand.trim();
      } else {
        const hintToken = [aliasLower, rawOpLower].find(t => PARTICIPANT_ACTION_SYNONYMS.has(t))
          || ([aliasLower, rawOpLower].find(t => /^(add|invite)_/.test(t)) ? 'add'
            : [aliasLower, rawOpLower].find(t => /^(remove|kick|ban)_/.test(t)) ? 'remove'
              : [aliasLower, rawOpLower].find(t => /^(promote|make_admin|grant_admin)/.test(t)) ? 'promote'
                : [aliasLower, rawOpLower].find(t => /^(demote|remove_admin|revoke_admin)/.test(t)) ? 'demote'
                  : '');
        if (hintToken) args.participantAction = PARTICIPANT_ACTION_SYNONYMS.get(hintToken) || hintToken;
      }
    }
    if (typeof args.participantAction === 'string') {
      const lowered = args.participantAction.trim().toLowerCase();
      args.participantAction = PARTICIPANT_ACTION_SYNONYMS.get(lowered) || lowered;
    }
  } else if (args.participantAction !== undefined) {
    const lowered = String(args.participantAction).trim().toLowerCase();
    args.participantAction = PARTICIPANT_ACTION_SYNONYMS.get(lowered) || lowered;
  }

  if (canonicalOp === 'group_update') {
    if (Array.isArray(args.socketArgs) && args.socketArgs.length > 0) {
      if (args.jid === undefined && typeof args.socketArgs[0] === 'string' && args.socketArgs[0].trim()) {
        args.jid = args.socketArgs[0].trim();
      }
      const opHint = aliasLower || rawOpLower;
      if ((opHint === 'groupupdatesubject' || opHint === 'group_subject') && args.socketArgs[1] !== undefined) {
        args.groupAction ||= 'subject';
        if (args.subject === undefined) args.subject = String(args.socketArgs[1]);
      } else if ((opHint === 'groupupdatedescription' || opHint === 'group_description') && args.socketArgs[1] !== undefined) {
        args.groupAction ||= 'description';
        if (args.description === undefined) args.description = String(args.socketArgs[1]);
      } else if ((opHint === 'groupsettingupdate' || opHint === 'group_setting' || opHint === 'group_settings') && args.socketArgs[1] !== undefined) {
        args.groupAction ||= 'setting';
        if (args.setting === undefined) args.setting = String(args.socketArgs[1]);
      } else if (opHint === 'groupleave' || opHint === 'group_leave') {
        args.groupAction ||= 'leave';
      } else if (opHint === 'groupinvitecode' || opHint === 'group_invite_code') {
        args.groupAction ||= 'invite_code';
      } else if (opHint === 'grouprevokeinvite' || opHint === 'group_revoke_invite') {
        args.groupAction ||= 'revoke_invite';
      }
    }
    if (args.groupAction === undefined) {
      const gaCand = args.group_action ?? args.subAction ?? args.sub_action ?? args.action ?? args.type;
      if (typeof gaCand === 'string' && gaCand.trim()) {
        args.groupAction = gaCand.trim();
      } else {
        const opHint = aliasLower || rawOpLower;
        if (opHint === 'group_subject' || opHint === 'groupupdatesubject') args.groupAction = 'subject';
        else if (opHint === 'group_description' || opHint === 'groupupdatedescription') args.groupAction = 'description';
        else if (opHint === 'group_setting' || opHint === 'group_settings' || opHint === 'groupsettingupdate') args.groupAction = 'setting';
        else if (opHint === 'group_ephemeral') args.groupAction = 'ephemeral';
        else if (opHint === 'group_leave' || opHint === 'groupleave') args.groupAction = 'leave';
        else if (opHint === 'group_invite_code' || opHint === 'groupinvitecode') args.groupAction = 'invite_code';
        else if (opHint === 'group_revoke_invite' || opHint === 'grouprevokeinvite') args.groupAction = 'revoke_invite';
        else if (args.setting !== undefined) args.groupAction = 'setting';
        else if (args.subject !== undefined) args.groupAction = 'subject';
        else if (args.description !== undefined) args.groupAction = 'description';
        else if (args.duration !== undefined) args.groupAction = 'ephemeral';
        else if (args.label !== undefined) args.groupAction = 'member_label';
      }
    }
    if (typeof args.groupAction === 'string') {
      const loweredGa = args.groupAction.trim().toLowerCase();
      if (loweredGa === 'lock' && args.setting === undefined) args.groupAction = 'lock_all';
      else if (loweredGa === 'unlock' && args.setting === undefined) args.groupAction = 'unlock_all';
      else args.groupAction = GROUP_ACTION_SYNONYMS.get(loweredGa) || loweredGa;
    }
    if (args.groupAction === 'setting' && args.setting === undefined) {
      const setCand = args.value ?? args.mode;
      if (typeof setCand === 'string' && setCand.trim()) args.setting = setCand.trim();
    }
    if (typeof args.setting === 'string') {
      const loweredSet = args.setting.trim().toLowerCase();
      args.setting = GROUP_SETTING_SYNONYMS.get(loweredSet) || loweredSet;
    }
  }

  if (canonicalOp === 'send_presence' || rawOpLower === 'sendpresenceupdate') {
    if (args.state === undefined && !Array.isArray(args.socketArgs)) {
      const stCand = args.presence ?? args.status ?? args.action ?? args.type;
      if (typeof stCand === 'string' && stCand.trim()) args.state = stCand.trim();
    }
    if (typeof args.state === 'string') {
      const loweredSt = args.state.trim().toLowerCase();
      args.state = PRESENCE_STATE_SYNONYMS.get(loweredSt) || loweredSt;
    }
  }

  if (canonicalOp === 'send_media' || canonicalOp === 'send_file') {
    if (args.path === undefined) {
      const pathCand = args.filePath ?? args.file_path ?? args.mediaPath ?? args.file;
      if (typeof pathCand === 'string' && pathCand.trim()) args.path = pathCand.trim();
    }
    if (args.mediaType === undefined) {
      const mtCand = args.type ?? args.kind;
      if (typeof mtCand === 'string' && mtCand.trim()) args.mediaType = mtCand.trim();
    }
    if (typeof args.mediaType === 'string') {
      const mtLower = args.mediaType.trim().toLowerCase();
      if (['photo', 'pic', 'img'].includes(mtLower)) args.mediaType = 'image';
      else if (mtLower === 'voice' || mtLower === 'ptt') { args.mediaType = 'audio'; args.ptt = args.ptt ?? true; }
      else if (mtLower === 'doc' || mtLower === 'file' || mtLower === 'pdf') { args.mediaType = 'document'; args.asDocument = args.asDocument ?? true; }
      else if (mtLower === 'gif') { args.mediaType = 'video'; args.gifPlayback = args.gifPlayback ?? true; }
      else args.mediaType = mtLower;
    }
  }

  if (canonicalOp === 'send_text' && args.text === undefined) {
    const textCand = typeof args.body === 'string' ? args.body
      : (typeof args.message === 'string' ? args.message
        : (typeof args.content === 'string' ? args.content : undefined));
    if (textCand !== undefined) args.text = textCand;
  }

  if (canonicalOp === 'set_reading_priority' && args.priority === undefined) {
    const prioCand = args.level ?? args.value;
    if (typeof prioCand === 'string' && prioCand.trim()) args.priority = prioCand.trim().toLowerCase();
  }

  if (aliasLower) {
    if (aliasLower === 'send_image' || aliasLower === 'send_photo') args.mediaType ||= 'image';
    else if (aliasLower === 'send_video') args.mediaType ||= 'video';
    else if (aliasLower === 'send_voice' || aliasLower === 'send_ptt') { args.mediaType ||= 'audio'; args.ptt = args.ptt ?? true; }
    else if (aliasLower === 'send_audio') args.mediaType ||= 'audio';
    else if (aliasLower === 'send_sticker') args.mediaType ||= 'sticker';
    else if (aliasLower === 'send_document') { args.mediaType ||= 'document'; args.asDocument = args.asDocument ?? true; }
    else if (aliasLower === 'reply_message' || aliasLower === 'quote_message') { args.action ||= 'reply'; }
    else if (aliasLower === 'poll_snapshot') { args.publish = args.publish ?? true; }
  }

  return args;
}

export function stripPrivateReasoning(value) {
  let text = String(value || '')
    .replace(CLOSED_THINKING_RE, '')
    .replace(UNCLOSED_THINKING_RE, '')
    .replace(BRACKET_THINKING_RE, '')
    .trim();

  // Some gateways prefill "<think>" so only a closing "</think>" arrives in content.
  const orphanCloseRe = /<\/(?:think|thinking|thought|reasoning|analysis|scratchpad|reflection|inner_monologue)\s*>/gi;
  let lastClose = null;
  let match;
  while ((match = orphanCloseRe.exec(text)) !== null) {
    lastClose = match.index + match[0].length;
  }
  if (lastClose !== null) {
    text = text.slice(lastClose).trim();
  }

  // Strip ReAct-style leading private narration lines when followed by a real answer or JSON payload.
  const lines = text.split(/\r?\n/);
  while (lines.length > 1 && /^(?:thought|thinking|reasoning|internal(?:\s+note|\s+monologue)?|scratchpad|analysis|reflection)\s*:/i.test(lines[0].trim())) {
    lines.shift();
  }
  text = lines.join('\n').trim();
  return text;
}

function escapeLiteralNewlinesInStrings(jsonText) {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < jsonText.length; i += 1) {
    const ch = jsonText[i];
    if (inString) {
      if (escaped) {
        out += ch;
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        out += ch;
        escaped = true;
        continue;
      }
      if (ch === '"') {
        out += ch;
        inString = false;
        continue;
      }
      const code = ch.charCodeAt(0);
      if (ch === '\n') { out += '\\n'; continue; }
      if (ch === '\r') { out += '\\r'; continue; }
      if (ch === '\t') { out += '\\t'; continue; }
      if (ch === '\b') { out += '\\b'; continue; }
      if (ch === '\f') { out += '\\f'; continue; }
      if (code < 0x20) {
        out += `\\u${code.toString(16).padStart(4, '0')}`;
        continue;
      }
      out += ch;
    } else {
      if (ch === '"') inString = true;
      out += ch;
    }
  }
  return out;
}

function stripJsonCommentsOutsideStrings(input) {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    const next = input[i + 1];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < input.length && input[i] !== '\n') i += 1;
      if (i < input.length) out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < input.length && !(input[i] === '*' && input[i + 1] === '/')) i += 1;
      i += 1;
      continue;
    }
    out += ch;
  }
  return out;
}

function normalizeSmartQuotes(text) {
  return String(text || '')
    .replace(/[\u201C\u201D\u201E\u201F\u00AB\u00BB]/g, '"')
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'");
}

function normalizeLooseObjectSyntax(text) {
  const s = stripJsonCommentsOutsideStrings(escapeLiteralNewlinesInStrings(normalizeSmartQuotes(text)));
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    // Skip trailing comma directly before '}' or ']' (ignoring whitespace)
    if (ch === ',') {
      let j = i + 1;
      while (j < s.length && /\s/.test(s[j])) j += 1;
      if (s[j] === '}' || s[j] === ']') continue;
      out += ch;
      continue;
    }
    out += ch;
  }
  // Quote unquoted object keys & normalize Python literals only outside double-quoted strings.
  return out
    .replace(/("(?:\\.|[^"\\])*")|([{,]\s*)([A-Za-z_$][A-Za-z0-9_$]*)\s*:/g, (m, str, prefix, key) => {
      if (str) return str;
      return `${prefix}"${key}":`;
    })
    .replace(/("(?:\\.|[^"\\])*")|\b(True|False|None)\b/g, (m, str, lit) => {
      if (str) return str;
      if (lit === 'True') return 'true';
      if (lit === 'False') return 'false';
      return 'null';
    });
}

function convertSingleQuotedJson(text) {
  // Converts single-quoted keys/values to double-quoted JSON strings safely without touching apostrophes inside double-quoted strings.
  let out = '';
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"') {
      out += ch;
      i += 1;
      while (i < text.length) {
        const c = text[i];
        out += c;
        if (c === '\\' && i + 1 < text.length) {
          i += 1;
          out += text[i];
        } else if (c === '"') {
          break;
        }
        i += 1;
      }
      i += 1;
      continue;
    }
    if (ch === "'") {
      out += '"';
      i += 1;
      while (i < text.length) {
        const c = text[i];
        if (c === '\\' && i + 1 < text.length) {
          const next = text[i + 1];
          out += next === "'" ? "'" : `\\${next}`;
          i += 2;
          continue;
        }
        if (c === "'") break;
        out += c === '"' ? '\\"' : c;
        i += 1;
      }
      out += '"';
      i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function tryParseObjectStrictOrLoose(candidate) {
  const s = String(candidate || '').trim();
  if (!s || (s[0] !== '{' && s[0] !== '[')) return null;
  try {
    const parsed = JSON.parse(s);
    if (parsed && typeof parsed === 'object') return parsed;
  } catch {}
  try {
    const escaped = escapeLiteralNewlinesInStrings(s).replace(/,\s*([}\]])/g, '$1');
    const parsed = JSON.parse(escaped);
    if (parsed && typeof parsed === 'object') return parsed;
  } catch {}
  try {
    const normalized = normalizeLooseObjectSyntax(s);
    const parsed = JSON.parse(normalized);
    if (parsed && typeof parsed === 'object') return parsed;
  } catch {}
  try {
    const singleFixed = normalizeLooseObjectSyntax(convertSingleQuotedJson(s));
    const parsed = JSON.parse(singleFixed);
    if (parsed && typeof parsed === 'object') return parsed;
  } catch {}
  return null;
}

export function repairTruncatedJson(text) {
  const cleaned = stripPrivateReasoning(text)
    .replace(/^\uFEFF/, '')
    .replace(/^```(?:json|tool_call)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  const start = cleaned.indexOf('{');
  if (start === -1) return null;
  let body = escapeLiteralNewlinesInStrings(normalizeSmartQuotes(cleaned.slice(start)));

  // First try direct parse/loose parse in case closing brace is present.
  const direct = tryParseObjectStrictOrLoose(body);
  if (direct) return direct;

  // Walk string/container state to close truncated strings and brackets.
  const stack = [];
  let inString = false;
  let escaped = false;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') stack.push('}');
    else if (ch === '[') stack.push(']');
    else if ((ch === '}' || ch === ']') && stack.length > 0 && stack[stack.length - 1] === ch) stack.pop();
  }

  let repaired = body;
  if (inString) {
    if (escaped) repaired = repaired.slice(0, -1);
    repaired += '"';
  }
  // Remove trailing dangling key/colon/comma (e.g. `,"reply":` or `,"emo` or `,`)
  repaired = repaired
    .replace(/,\s*"(?:\\.|[^"\\])*"\s*:\s*$/s, '')
    .replace(/,\s*"(?:\\.|[^"\\])*"\s*$/s, '')
    .replace(/:\s*$/s, ':null')
    .replace(/,\s*$/s, '')
    .replace(/,\s*([}\]])/g, '$1');

  // Trim truncated literal keywords at end (e.g. `tru`, `fal`, `nul`)
  repaired = repaired
    .replace(/:\s*(?:t|tr|tru)$/i, ':true')
    .replace(/:\s*(?:f|fa|fal|fals)$/i, ':false')
    .replace(/:\s*(?:n|nu|nul)$/i, ':null');

  repaired += stack.reverse().join('');
  return tryParseObjectStrictOrLoose(repaired);
}

export function parseLooseJson(text) {
  const stripped = stripPrivateReasoning(text).replace(/^\uFEFF/, '').trim();
  if (!stripped) return null;

  // 1. Direct trimmed or whole-string fenced JSON
  const fenceStripped = stripped
    .replace(/^```(?:json|tool_call|javascript|js)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  const direct = tryParseObjectStrictOrLoose(fenceStripped);
  if (direct) return direct;

  // 2. Any fenced code block embedded inside prose
  const fencedMatches = [...stripped.matchAll(/```(?:json|tool_call|javascript|js)?\s*([\s\S]*?)```/gi)];
  for (let i = fencedMatches.length - 1; i >= 0; i -= 1) {
    const candidate = tryParseObjectStrictOrLoose(fencedMatches[i][1]);
    if (candidate) return candidate;
  }

  // 3. Balanced JSON object/array embedded inside surrounding prose (prefer last valid object)
  const embedded = extractAllJsonObjects(stripped);
  if (embedded.length > 0) {
    return embedded[embedded.length - 1].value;
  }

  // 4. First '{' to last '}' substring with loose normalization (e.g. single quotes / unquoted keys / comments)
  const firstBrace = stripped.indexOf('{');
  const lastBrace = stripped.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    const sliced = tryParseObjectStrictOrLoose(stripped.slice(firstBrace, lastBrace + 1));
    if (sliced) return sliced;
  }

  return null;
}

export function extractAllJsonObjects(text) {
  const source = String(text || '');
  const results = [];
  let index = 0;
  while (index < source.length) {
    const openChar = source[index];
    if (openChar !== '{' && openChar !== '[') {
      index += 1;
      continue;
    }
    const closeChar = openChar === '{' ? '}' : ']';
    let depth = 0;
    let quoted = false;
    let escaped = false;
    let end = -1;
    for (let cursor = index; cursor < source.length; cursor += 1) {
      const ch = source[cursor];
      if (quoted) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') quoted = false;
        continue;
      }
      if (ch === '"') quoted = true;
      else if (ch === openChar) depth += 1;
      else if (ch === closeChar) {
        depth -= 1;
        if (depth === 0) {
          end = cursor;
          break;
        }
      }
    }
    if (end > index) {
      const candidate = tryParseObjectStrictOrLoose(source.slice(index, end + 1));
      if (candidate && typeof candidate === 'object') {
        results.push({ value: candidate, start: index, end });
        index = end + 1;
        continue;
      }
    }
    index += 1;
  }
  return results;
}

function parseXmlInvoke(attrs, body) {
  const nameMatch = String(attrs || '').match(/\bname\s*=\s*["']([^"']+)["']/i);
  const name = nameMatch ? nameMatch[1].trim() : '';
  if (!name) return null;
  const trimmedBody = String(body || '').trim();
  const jsonBody = parseLooseJson(trimmedBody);
  if (jsonBody && typeof jsonBody === 'object' && !Array.isArray(jsonBody)) {
    return { type: 'tool_call', tool: name, arguments: jsonBody };
  }
  const args = {};
  for (const param of trimmedBody.matchAll(/<parameter\b[^>]*\bname\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/parameter>/gi)) {
    const key = param[1].trim();
    const rawVal = param[2].trim();
    if (rawVal === 'true') args[key] = true;
    else if (rawVal === 'false') args[key] = false;
    else if (/^-?\d+(?:\.\d+)?$/.test(rawVal) && rawVal.length < 15) args[key] = Number(rawVal);
    else if ((rawVal.startsWith('{') && rawVal.endsWith('}')) || (rawVal.startsWith('[') && rawVal.endsWith(']'))) {
      args[key] = parseLooseJson(rawVal) ?? rawVal;
    } else {
      args[key] = rawVal;
    }
  }
  return { type: 'tool_call', tool: name, arguments: args };
}

export function extractXmlToolCalls(text) {
  const source = String(text || '');
  const extracted = [];
  for (const match of source.matchAll(XML_TOOL_TAG_RE)) {
    const tagName = match[1].toLowerCase();
    const attrs = match[2] || '';
    const inner = match[3] || '';
    if (tagName === 'invoke') {
      const parsed = parseXmlInvoke(attrs, inner);
      if (parsed) extracted.push(parsed);
    } else {
      const parsed = parseLooseJson(inner);
      if (parsed && typeof parsed === 'object') extracted.push(parsed);
      else {
        const invokeInside = inner.match(/<invoke\b([^>]*)>([\s\S]*?)<\/invoke>/i);
        if (invokeInside) {
          const inv = parseXmlInvoke(invokeInside[1], invokeInside[2]);
          if (inv) extracted.push(inv);
        }
      }
    }
  }
  for (const match of source.matchAll(BRACKET_TOOL_RE)) {
    const parsed = parseLooseJson(match[1]);
    if (parsed && typeof parsed === 'object') extracted.push(parsed);
  }
  return extracted;
}

const TOOL_KEYED_META_KEYS = new Set(['intent', 'reason', 'comment', 'thought', 'userupdate', 'statusupdate', 'progressnote']);
const TOOL_KEYED_WRAPPER_KEYS = new Set([
  'function', 'call', 'tool', 'tool_call', 'function_call', 'proposal', 'data', 'response',
  'message', 'delta', 'choice', 'choices', 'arguments', 'args', 'parameters', 'params', 'input', 'tool_input', 'payload'
]);
const TOOL_KEYED_ARG_HINT_KEYS = new Set([
  'path', 'file_path', 'filePath', 'filepath', 'command', 'cmd', 'operation', 'query', 'jid', 'key', 'scope', 'action',
  'participants', 'participantAction', 'groupAction', 'socketArgs', 'envId', 'text', 'code', 'id', 'content',
  'to', 'url', 'repo', 'steps', 'items', 'taskId', 'note', 'goal', 'pack', 'numbers', 'mediaType', 'state'
]);

export function extractToolKeyedCall(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const keys = Object.keys(obj);
  if (keys.length === 0 || keys.length > 3) return null;
  const nonMetaKeys = keys.filter(k => !TOOL_KEYED_META_KEYS.has(k.toLowerCase()));
  if (nonMetaKeys.length !== 1) return null;
  const key = nonMetaKeys[0];
  if (TOOL_KEYED_WRAPPER_KEYS.has(key.toLowerCase())) return null;
  const val = obj[key];
  if (val && typeof val === 'object' && !Array.isArray(val)) {
    if (isKnownToolOrOperationKey(key) || Object.keys(val).some(vk => TOOL_KEYED_ARG_HINT_KEYS.has(vk))) {
      return { toolName: key, rawArgs: val };
    }
  }
  return null;
}

export function isInternalAgentJsonObject(obj) {
  if (!obj || typeof obj !== 'object') return false;
  if (Array.isArray(obj)) {
    return obj.length > 0 && obj.every(item => isInternalAgentJsonObject(item));
  }
  if (extractToolKeyedCall(obj)) return true;
  if (typeof obj.shouldReply === 'boolean') return true;
  if (typeof obj.shouldSend === 'boolean' && ('delivery' in obj || 'reason' in obj || 'text' in obj || 'speechText' in obj || 'reactionEmoji' in obj || 'quote' in obj || 'emotion' in obj)) return true;
  if (typeof obj.delivery === 'string' && ['silent', 'suppress', 'none'].includes(obj.delivery.trim().toLowerCase()) && ('reason' in obj || 'text' in obj || 'shouldSend' in obj)) return true;
  if (Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0) return true;
  if (typeof obj.type === 'string' && PROPOSAL_TYPE_SET.has(obj.type.trim().toLowerCase())) return true;
  if (typeof obj.intent === 'string') {
    const intentLower = obj.intent.trim().toLowerCase();
    if (new Set([
      'shell', 'run_command', 'command', 'bash', 'sh',
      'python', 'run_python', 'py',
      'baileys', 'whatsapp', 'socket', 'raw_baileys', 'whatsapp_operation',
      'file', 'read_file', 'write_file', 'list_files',
      'skill', 'load_skill', 'quick_action', 'quickaction',
      'final', 'pause', 'no_reply', 'noreply', 'skip'
    ]).has(intentLower)) {
      return true;
    }
    if ('command' in obj || 'operation' in obj || 'socketArgs' in obj || 'reasoning' in obj) {
      return true;
    }
  }
  if (typeof obj.action === 'string' && ['send', 'silent', 'rethink', 'reply', 'no_reply', 'tool_call'].includes(obj.action.trim().toLowerCase())) {
    if ('text' in obj || 'reply' in obj || 'feedback' in obj || 'reason' in obj || 'tool' in obj || 'arguments' in obj || 'args' in obj) {
      return true;
    }
  }
  const hasToolName = typeof obj.tool === 'string' || typeof obj.tool_name === 'string' || typeof obj.recipient_name === 'string'
    || (typeof obj.name === 'string' && (isKnownToolOrOperationKey(obj.name) || obj.arguments !== undefined || obj.args !== undefined || obj.parameters !== undefined || obj.input !== undefined || obj.tool_input !== undefined))
    || Boolean(obj.function && typeof obj.function === 'object' && typeof obj.function.name === 'string');
  if (hasToolName) return true;
  return false;
}

export function detectLeakedInternalOutput(text) {
  const raw = String(text || '');
  const trimmed = raw.trim();
  if (!trimmed) return { leaked: false, reason: null };

  if (new RegExp(`<${THINKING_TAG_NAMES}\\b`, 'i').test(trimmed) || /\[(?:THOUGHT|THINKING|REASONING|INTERNAL)\]/i.test(trimmed)) {
    return { leaked: true, reason: 'thinking_tag' };
  }
  if (/<(?:tool_call|function_call|invoke|tool_result)\b/i.test(trimmed) || /\[\/?TOOL_CALL\]/i.test(trimmed)) {
    return { leaked: true, reason: 'tool_xml_tag' };
  }
  if (/^(?:thought|thinking|reasoning|internal(?:\s+note|\s+monologue)?|scratchpad|action(?:\s+input)?|observation)\s*:/im.test(trimmed)
    && (/\n(?:action(?:\s+input)?|observation|thought)\s*:/i.test(trimmed) || /^thought\s*:/i.test(trimmed))) {
    return { leaked: true, reason: 'react_reasoning_trace' };
  }
  if (/^(?:i(?:'ll| will| am going to)|let me)\s+(?:call|invoke|execute|use)\s+(?:the\s+)?(?:tool\s+)?`?[a-z0-9_.-]+`?(?:\s+with\b|\s*:)/i.test(trimmed)
    && trimmed.includes('{')) {
    return { leaked: true, reason: 'tool_call_narration' };
  }

  if (/\{\s*["']intent["']\s*:\s*["'](?:shell|run_command|command|bash|sh|python|run_python|py|baileys|whatsapp|socket|raw_baileys|whatsapp_operation|file|read_file|write_file|list_files|skill|load_skill|quick_action|quickaction|final|pause|no_reply|noreply|skip)["']/i.test(trimmed)) {
    return { leaked: true, reason: 'internal_intent_envelope' };
  }

  for (const { value } of extractAllJsonObjects(trimmed)) {
    if (isInternalAgentJsonObject(value)) {
      return { leaked: true, reason: 'internal_json_envelope' };
    }
  }

  return { leaked: false, reason: null };
}

function escapeRegExpLiteral(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeMentionIdentity(value) {
  return String(value || '')
    .trim()
    .replace(/^whatsapp:/i, '')
    .replace(/^@+/, '')
    .replace(/@(?:s\.whatsapp\.net|c\.us|lid)$/i, '')
    .replace(/:\d+$/, '')
    .trim()
    .toLowerCase();
}

export function stripRedundantQuotedMention({ text = '', mentions = [], quotedSenderName = '', quotedSenderId = '' } = {}) {
  const inputText = String(text || '');
  const inputMentions = Array.isArray(mentions) ? [...mentions] : [];
  const cleanName = String(quotedSenderName || '').trim().replace(/^@+/, '');
  const nameKey = cleanName.toLowerCase();
  const idKey = normalizeMentionIdentity(quotedSenderId);

  if (!inputText || (!nameKey && !idKey)) {
    return { text: inputText, mentions: inputMentions, stripped: false };
  }

  const isQuotedSender = (value) => {
    const key = normalizeMentionIdentity(value);
    if (!key) return false;
    return (nameKey && key === nameKey) || (idKey && key === idKey);
  };

  // If the message also mentions another distinct person (either via mentions[] or inline @Name),
  // keep the quoted sender's tag so multi-person references stay natural and clear.
  const hasOtherMentionEntry = inputMentions.some(entry => entry && !isQuotedSender(entry));
  const inlineMentions = [...inputText.matchAll(/(?:^|[^\w@])@([A-Za-z][A-Za-z0-9._-]{0,40})(?=$|[^\w])/g)]
    .map(match => match[1]);
  const hasOtherInlineMention = inlineMentions.some(handle => !isQuotedSender(handle));
  if (hasOtherMentionEntry || hasOtherInlineMention) {
    return { text: inputText, mentions: inputMentions, stripped: false };
  }

  let nextText = inputText;
  let stripped = false;
  if (cleanName) {
    const mentionRe = new RegExp(`(^|[^\\w@])@(${escapeRegExpLiteral(cleanName)})(?=$|[^\\w])`, 'gi');
    nextText = nextText.replace(mentionRe, (_match, prefix, name) => {
      stripped = true;
      return `${prefix}${name}`;
    });
  }
  const nextMentions = inputMentions.filter(entry => {
    if (entry && isQuotedSender(entry)) {
      stripped = true;
      return false;
    }
    return true;
  });

  return { text: nextText, mentions: nextMentions, stripped };
}

export function scrubRawWhatsAppIds(text) {
  return String(text || '')
    .replace(/\b(\d{6,20})(?::\d+)?@(?:s\.whatsapp\.net|c\.us)\b/gi, '+$1')
    .replace(/\b\d{6,24}(?::\d+)?@lid\b/gi, 'that contact')
    .replace(/\b\d{8,24}(?:-\d{6,16})?@g\.us\b/gi, 'that group')
    .replace(/\b\d{8,24}@newsletter\b/gi, 'that channel');
}

const ROBOTIC_LEAD_FILLER_RE = /^(?:(?:certainly|absolutely|of course|sure(?: thing)?|great question|good question|happy to help|i'?d be happy to help(?: with that)?|glad you asked)[!.,:;]\s+|here(?:'s| is) (?:what i found|the breakdown|the short version|a quick summary):\s+)+/i;
const ROBOTIC_TRAIL_FILLER_RE = /(?:\s+(?:let me know if (?:you need anything(?: else)?|you have any (?:other |further )?questions|there'?s anything else(?: i can help with)?|you'?d like me to explain(?: more| further)?)|feel free to (?:ask|reach out)(?: if you (?:need anything(?: else)?|have any (?:other |further )?questions))?|don'?t hesitate to ask(?: if you (?:need anything(?: else)?|have any (?:other |further )?questions))?|hope (?:this|that) helps(?: a lot)?|i'?m here if you need anything(?: else)?)[.!]*)+$/i;

export function stripRoboticFiller(rawText) {
  const input = String(rawText || '').trim();
  if (!input || input.includes('```')) return input;
  let next = input.replace(ROBOTIC_LEAD_FILLER_RE, '').trim();
  next = next.replace(ROBOTIC_TRAIL_FILLER_RE, '').trim();
  // Never strip a message down to nothing (e.g. standalone "Of course!").
  return next || input;
}

const STAGE_DIRECTION_CUE_RE = /\b(?:snorts?|snickers?|scoffs?|sighs?|chuckles?|giggles?|winks?|waves?|shrugs?|leans?|smirks?|grins?|grumbles?|gasps?|blushes?|pouts?|nods?|blinks?|stares?|clears?\s+(?:my\s+)?throat|crosses?\s+(?:my\s+)?arms|roll(?:s|ed|ing)?\s+eyes?|tap(?:s|ped|ping)?\s+(?:my\s+)?chin|flip(?:s|ped|ping)?\s+(?:my\s+)?hair)\b/i;

function protectSegments(text, regex, prefix) {
  const saved = [];
  const replaced = text.replace(regex, match => {
    const token = `\u0000${prefix}${saved.length}\u0000`;
    saved.push(match);
    return token;
  });
  return { text: replaced, saved };
}

function restoreSegments(text, saved, prefix) {
  if (!saved.length) return text;
  const re = new RegExp(`\\u0000${prefix}(\\d+)\\u0000`, 'g');
  return text.replace(re, (_, idx) => saved[Number(idx)] ?? '');
}

export function formatCleanWhatsAppText(rawText) {
  const input = String(rawText || '');
  if (!input.trim()) return '';

  // Protect fenced code blocks, inline code, and URLs so code/links are never altered.
  const fenced = protectSegments(input.replace(/\r\n?/g, '\n'), /```[\s\S]*?```/g, 'FENCE');
  const inline = protectSegments(fenced.text, /`[^`\n]+`/g, 'CODE');
  const urls = protectSegments(inline.text, /https?:\/\/[^\s<>)\]]+/gi, 'URL');

  let out = urls.text;

  // Convert Markdown links [Label](url) -> Label: url (URL already tokenized or plain).
  out = out.replace(/\[([^\]\r\n]+)\]\((\u0000URL\d+\u0000)\)/g, (_, label, urlTok) => {
    const cleanLabel = String(label || '').trim();
    const resolvedLabel = restoreSegments(cleanLabel, urls.saved, 'URL');
    const resolvedUrl = restoreSegments(urlTok, urls.saved, 'URL');
    if (!cleanLabel || resolvedLabel === resolvedUrl) return urlTok;
    return `${cleanLabel}: ${urlTok}`;
  });

  // Convert Markdown **bold** -> WhatsApp *bold*.
  out = out.replace(/(?<!\*)\*\*([^\s*](?:[^*\n]*?[^\s*])?)\*\*(?!\*)/g, '*$1*');
  // Convert multi-word __bold__ -> WhatsApp *bold* without touching __dunder__ identifiers.
  out = out.replace(/(?<![\w\\])__([^\s_][^_\n]*?\s+[^_\n]*?[^\s_])__(?![\w])/g, '*$1*');

  // Strip Markdown horizontal rules, convert headings to clean WhatsApp *bold*,
  // and normalize bullet markers consistently while preserving intentional indentation.
  const lines = out.split('\n').map(rawLine => {
    const trimmed = rawLine.trim();
    if (!trimmed) return '';
    if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) return '';
    // Only collapse runs of spaces after leading indentation.
    const indentMatch = rawLine.match(/^([ \t]*)/);
    const indent = indentMatch ? indentMatch[1] : '';
    let body = rawLine.slice(indent.length).replace(/[ \t]{2,}/g, ' ').trimEnd();

    // Markdown headings -> WhatsApp bold heading without raw # symbols.
    const headingMatch = body.match(/^#{1,6}[ \t]+(.+?)[ \t]*#*$/);
    if (headingMatch) {
      const inner = headingMatch[1].replace(/\*{1,3}([^*]+)\*{1,3}/g, '$1').trim();
      return inner ? `*${inner}*` : '';
    }

    // Normalize messy unordered bullet glyphs (* , • , ◦ , ▪ ) to clean "- ".
    body = body.replace(/^(?:[•◦▪][ \t]*|\*[ \t]+)/, '- ');

    // Remove stray space before sentence punctuation (not ellipses or paths).
    body = body.replace(/([A-Za-z0-9)\]*_])[ \t]+([,;!?])(?=\s|$)/g, '$1$2');
    body = body.replace(/([A-Za-z0-9)\]*_])[ \t]+\.(?!\.)(?=\s|$)/g, '$1.');

    return `${indent}${body}`;
  });

  out = lines.join('\n');

  // Strip stray leading/trailing blank lines and collapse 3+ blank lines to one blank line.
  out = out.replace(/\n{3,}/g, '\n\n').trim();

  // Restore protected tokens (URLs, inline code, fenced code blocks).
  out = restoreSegments(out, urls.saved, 'URL');
  out = restoreSegments(out, inline.saved, 'CODE');
  out = restoreSegments(out, fenced.saved, 'FENCE');

  return out;
}

export function guardOutboundText(rawText, options = {}) {
  const preserveParagraphs = Boolean(options?.preserveParagraphs);
  const source = String(rawText || '').replace(/\r\n?/g, '\n');
  const fenced = protectSegments(source, /```[\s\S]*?```/g, 'GUARD_FENCE');

  const lines = fenced.text.split('\n');
  const keptLines = [];
  for (const line of lines) {
    const hadStageMatch = { removed: false };
    const cleanedLine = line.replace(
      /(?:\*[^*\r\n]{1,240}\*|\([^()\r\n]{1,240}\)|\[[^\][\r\n]{1,240}\])/g,
      cue => {
        if (STAGE_DIRECTION_CUE_RE.test(cue)) {
          hadStageMatch.removed = true;
          return '';
        }
        return cue;
      }
    ).trimEnd();
    if (!cleanedLine.trim()) {
      if (preserveParagraphs && !hadStageMatch.removed) keptLines.push('');
      continue;
    }
    keptLines.push(cleanedLine.trim());
  }
  const withoutStageDirections = keptLines.join('\n');
  const strippedRaw = stripRoboticFiller(scrubRawWhatsAppIds(
    stripPrivateReasoning(withoutStageDirections).replace(SPEECH_STYLE_MARKERS_RE, '')
  ).replace(/[ \t]{2,}/g, ' ').trim());
  const normalizedSpacing = preserveParagraphs
    ? strippedRaw.replace(/\n{3,}/g, '\n\n').trim()
    : strippedRaw;
  const restored = restoreSegments(normalizedSpacing, fenced.saved, 'GUARD_FENCE').trim();
  if (!restored) return { ok: false, text: '', reason: 'empty_after_strip' };
  const leak = detectLeakedInternalOutput(restored);
  if (leak.leaked) {
    return { ok: false, text: '', reason: leak.reason };
  }
  if (options?.skipDisclosureCheck !== true) {
    const disclosure = checkOutboundDisclosure(restored, {
      systemPromptFingerprints: Array.isArray(options?.systemPromptFingerprints) ? options.systemPromptFingerprints : [],
      ...(options?.env ? { env: options.env } : {})
    });
    if (!disclosure.ok) {
      recordSecurityEvent({
        event: 'security.outbound_disclosure_blocked',
        severity: 'critical',
        action: 'blocked_outbound_leak',
        reason: `Blocked outbound disclosure (${disclosure.reason})`,
        categories: [disclosure.category || 'data_exfiltration_attempt'],
        details: { reason: disclosure.reason },
        store: options?.store || null,
        taskId: options?.taskId || null,
        actorId: options?.actorId || null,
        actorRole: options?.actorRole || null
      });
      return { ok: false, text: '', reason: disclosure.reason };
    }
  }
  return { ok: true, text: restored, reason: null };
}
const SPEECH_STYLE_NAMES = '(?:emotion|style|prosody|neutral|calm|happy|sad|angry|fearful|pleasant[_ -]?surprised|whisper|shouting|excited|curious|empathetic)';
const SPEECH_STYLE_MARKERS_RE = new RegExp(`(?:<\\/?${SPEECH_STYLE_NAMES}\\b[^>]*>|<\\|${SPEECH_STYLE_NAMES}\\|>|\\[\\/?${SPEECH_STYLE_NAMES}(?::[^\\]]+)?\\])`, 'gi');
