import dns from 'node:dns';
import net from 'node:net';
import https from 'node:https';
import { mkdir, chmod, rm, readFile, writeFile, stat, readdir } from 'node:fs/promises';
import { basename, extname, resolve, join } from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import makeWASocket, * as gitplogLib from 'gitplog';
const {
  Browsers,
  DEFAULT_CACHE_TTLS,
  DisconnectReason,
  PROCESSABLE_HISTORY_TYPES,
  WAMessageStubType,
  aesEncryptGCM,
  decryptPollVote,
  downloadAndProcessHistorySyncNotification,
  getHistoryMsg,
  hmacSign,
  jidNormalizedUser,
  proto,
  useMultiFileAuthState,
  makeCacheableSignalKeyStore,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  generateWAMessageContent
} = gitplogLib;
import QRCode from 'qrcode';
import {
  GATEWAY_CONVENIENCE_OPERATIONS,
  PAIRING_CONNECTION_BLOCKED_SOCKET_METHODS,
  STORE_WHATSAPP_OPERATIONS,
  formatCleanWhatsAppText,
  guardOutboundText,
  isInteractMessageReadOnly,
  isPairingConnectionSocketMethodBlocked,
  isValidSocketMethodPath,
  resolveEffectiveInteractAction
} from '../agent/outbound-guard.mjs';
import { inspectInstalledBaileysPackage } from '../agent/execution-orchestrator.mjs';
import {
  classifyJid,
  createIdentityResolver,
  getTrustedPhoneNumber,
  isLidLikeType,
  isPnLikeType
} from './identity-resolver.mjs';
import {
  MENTION_ALL_MEMBER_LIMIT,
  MENTION_OUTCOMES,
  evaluateMentionAllEligibility,
  isAdminRole,
  isMentionAllSentinel,
  isSelfParticipant,
  probeNativeMentionAllSupport,
  resolveParticipantCandidates
} from '../agent/mentions.mjs';
import { typingDelayMs, computeNaturalRecordingDurationMs, WhatsAppAntiBanRegulator } from './anti-ban.mjs';

dns.setDefaultResultOrder?.('ipv4first');
net.setDefaultAutoSelectFamilyAttemptTimeout?.(5000);

const TERMINAL_CODES = new Set([DisconnectReason.loggedOut, DisconnectReason.connectionReplaced, DisconnectReason.forbidden, DisconnectReason.multideviceMismatch]);
const NETWORK_ERROR_CODES = new Set(['ETIMEDOUT', 'ENETUNREACH', 'ECONNREFUSED', 'EHOSTUNREACH', 'EAI_AGAIN', 'ENOTFOUND', 'ECONNRESET']);
const GROUP_METADATA_CACHE_TTL_MS = 5 * 60_000;
function createTtlCache({ stdTTL = 3600, maxEntries = 5000 } = {}) {
  const defaultTtlMs = Math.max(1000, Number(stdTTL || 3600) * 1000);
  const store = new Map();
  const pruneExpired = (now = Date.now()) => {
    for (const [k, entry] of store.entries()) {
      if (entry.expiresAt <= now) store.delete(k);
    }
  };
  return {
    get(key) {
      const entry = store.get(key);
      if (!entry) return undefined;
      if (entry.expiresAt <= Date.now()) {
        store.delete(key);
        return undefined;
      }
      return entry.value;
    },
    set(key, value, ttl) {
      const now = Date.now();
      const ttlMs = Number.isFinite(ttl) && ttl > 0 ? ttl * 1000 : defaultTtlMs;
      if (store.has(key)) store.delete(key);
      store.set(key, { value, expiresAt: now + ttlMs });
      if (store.size > maxEntries) {
        pruneExpired(now);
        while (store.size > maxEntries) {
          const oldest = store.keys().next().value;
          if (oldest === undefined) break;
          store.delete(oldest);
        }
      }
    },
    del(key) {
      store.delete(key);
    },
    flushAll() {
      store.clear();
    },
    get size() {
      return store.size;
    }
  };
}
function browserForProfile(profile) { return profile === 'desktop' ? Browsers.ubuntu('Chrome') : Browsers.android('13'); }
function isValidWaVersionTuple(version) {
  return Array.isArray(version) && version.length >= 3 && version.every(part => Number.isInteger(part) && part >= 0);
}
function versionsEqual(a, b) {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((part, idx) => part === b[idx]);
}
const STUB_TYPE_NAME_BY_CODE = new Map(
  Object.entries(WAMessageStubType || {})
    .filter(([, value]) => typeof value === 'number')
    .map(([name, value]) => [value, name])
);
export const ALL_WHATSAPP_INBOUND_EVENTS = [
  'connection.update',
  'creds.update',
  'messaging-history.set',
  'messaging-history.status',
  'chats.upsert',
  'chats.update',
  'chats.delete',
  'chats.lock',
  'chats.phoneNumberShare',
  'contacts.upsert',
  'contacts.update',
  'lid-mapping.update',
  'messages.upsert',
  'messages.update',
  'messages.delete',
  'messages.media-update',
  'messages.reaction',
  'message-receipt.update',
  'message-capping.update',
  'groups.upsert',
  'groups.update',
  'group-participants.update',
  'group.join-request',
  'group.member-tag.update',
  'presence.update',
  'poll.vote',
  'call',
  'blocklist.set',
  'blocklist.update',
  'labels.edit',
  'labels.association',
  'settings.update',
  'newsletter.live-update',
  'newsletter-participants.update',
  'newsletter.reaction',
  'newsletter-settings.update',
  'newsletter.status',
  'newsletter.view',
  'fake-chat'
];
const READ_ONLY_SAFE_SOCKET_METHODS = new Set([
  'onWhatsApp',
  'profilePictureUrl',
  'groupMetadata',
  'groupFetchAllParticipating',
  'groupInviteCode',
  'groupGetInviteInfo',
  'groupRequestParticipantsList',
  'fetchBlocklist',
  'fetchPrivacySettings',
  'fetchDisappearingDuration',
  'fetchStatus',
  'getBusinessProfile',
  'getGroupProfilePictures',
  'newsletterMetadata',
  'newsletterSubscribers',
  'newsletterAdminCount',
  'newsletterFetchMessages',
  'newsletterFetchUpdates',
  'newsletterSubscribed',
  'communityMetadata',
  'communityFetchAllParticipating',
  'communityFetchLinkedGroups',
  'communityInviteCode',
  'communityGetInviteInfo',
  'checkStatusWA',
  'fetchAccountReachoutTimelock',
  'fetchNewChatMessageCap',
  'generateMessageTag',
  'getPrivacySettings',
  'getPrivacyContactList',
  'getTextStatusList',
  'fetchUserPictureInfo',
  'fetchMobileConfig',
  'getTrustedDevices',
  'getCatalog',
  'getCollections',
  'getOrderDetails',
  'getStatusPrivacy',
  'getReachabilitySettings',
  'getPushConfig',
  'getUserDisclosures',
  'getChatBlockingStatus',
  'aiGroupMetadata',
  'getBotListV2',
  'getBotProfile',
  'checkNumberAvailable',
  'checkUsername',
  'checkUsernameMulti',
  'getMyUsername',
  'getUsernameRecommendations',
  'findUserByUsername',
  'fetchContactUsernames'
]);

function isReadOnlySocketMethod(op) {
  if (!op) return false;
  if (READ_ONLY_SAFE_SOCKET_METHODS.has(op)) return true;
  if (op.startsWith('signalRepository.')) return true;
  return false;
}

function hasOwnOrCustomProtoProperty(obj, key) {
  for (let current = obj; current && current !== Object.prototype && current !== Function.prototype; current = Object.getPrototypeOf(current)) {
    if (Object.prototype.hasOwnProperty.call(current, key)) return true;
  }
  return false;
}

function reviveSocketBuffers(value, depth = 0) {
  if (depth > 12 || value === null || value === undefined || typeof value !== 'object') return value;
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return value;
  if (Array.isArray(value)) return value.map(item => reviveSocketBuffers(item, depth + 1));
  if (
    value.type === 'Buffer'
    && Array.isArray(value.data)
    && value.data.length <= 16 * 1024 * 1024
    && value.data.every(n => Number.isInteger(n) && n >= 0 && n <= 255)
  ) {
    return Buffer.from(value.data);
  }
  if (
    value.type === 'Uint8Array'
    && Array.isArray(value.data)
    && value.data.length <= 16 * 1024 * 1024
    && value.data.every(n => Number.isInteger(n) && n >= 0 && n <= 255)
  ) {
    return new Uint8Array(value.data);
  }
  if (typeof value.__bufferBase64 === 'string') {
    return Buffer.from(value.__bufferBase64, 'base64');
  }
  if (typeof value.__base64 === 'string' && Object.keys(value).length === 1) {
    return Buffer.from(value.__base64, 'base64');
  }
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, reviveSocketBuffers(v, depth + 1)]));
}

function parseSocketCallArgs(socketArgs) {
  return socketArgs.map(arg => {
    if (typeof arg !== 'string') return reviveSocketBuffers(arg);
    const trimmed = arg.trim();
    if (trimmed === 'true') return true;
    if (trimmed === 'false') return false;
    if (trimmed === 'null') return null;
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      try {
        return reviveSocketBuffers(JSON.parse(trimmed));
      } catch {}
    }
    return arg;
  });
}

function extractErrorCode(err) {
  if (!err || typeof err !== 'object') return null;
  if (typeof err.code === 'string' && err.code) return err.code;
  if (Array.isArray(err.errors)) {
    for (const inner of err.errors) {
      const nested = extractErrorCode(inner);
      if (nested) return nested;
    }
  }
  return null;
}

function isNetworkConnectError(err) {
  if (!err || typeof err !== 'object') return false;
  if (NETWORK_ERROR_CODES.has(err.code)) return true;
  return Array.isArray(err.errors) && err.errors.some(inner => isNetworkConnectError(inner));
}

function createSafeLogger(custom) {
  if (custom && typeof custom.child === 'function') return custom;
  const noop = () => {};
  const dummy = {
    level: 'silent',
    child: () => dummy,
    trace: noop,
    debug: noop,
    info: noop,
    warn: noop,
    error: noop,
    fatal: noop
  };
  return custom && typeof custom === 'object' ? Object.assign(dummy, custom, { child: () => dummy }) : dummy;
}

const EXTENSION_MIME_TYPES = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.heic': 'image/heic',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.webm': 'video/webm',
  '.3gp': 'video/3gpp',
  '.m4v': 'video/x-m4v',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg; codecs=opus',
  '.opus': 'audio/ogg; codecs=opus',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.amr': 'audio/amr',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.xml': 'application/xml',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.ts': 'text/typescript',
  '.py': 'text/x-python',
  '.sh': 'application/x-sh',
  '.zip': 'application/zip',
  '.tar': 'application/x-tar',
  '.gz': 'application/gzip',
  '.7z': 'application/x-7z-compressed',
  '.rar': 'application/vnd.rar',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.apk': 'application/vnd.android.package-archive',
  '.epub': 'application/epub+zip',
  '.rtf': 'application/rtf',
  '.odt': 'application/vnd.oasis.opendocument.text',
  '.ods': 'application/vnd.oasis.opendocument.spreadsheet',
  '.odp': 'application/vnd.oasis.opendocument.presentation',
  '.yaml': 'text/yaml',
  '.yml': 'text/yaml',
  '.toml': 'text/toml',
  '.sql': 'application/sql',
  '.log': 'text/plain'
};

const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.bmp', '.heic']);
const VIDEO_EXTENSIONS = new Set(['.mp4', '.mov', '.mkv', '.avi', '.webm', '.3gp', '.m4v', '.gif']);
const AUDIO_EXTENSIONS = new Set(['.mp3', '.ogg', '.opus', '.wav', '.m4a', '.aac', '.flac', '.amr']);
const TEXT_LIKE_MIMES = new Set(['application/json', 'application/xml', 'application/javascript', 'text/javascript', 'application/x-sh']);
const MAX_MEDIA_DOWNLOAD_BYTES = 15 * 1024 * 1024;
const MAX_MODEL_INLINE_BYTES = 6 * 1024 * 1024;
const MAX_TEXT_PREVIEW_CHARS = 16_000;

function extensionForMime(mime, fallback = '') {
  const clean = String(mime || '').split(';')[0].trim().toLowerCase();
  for (const [ext, candidate] of Object.entries(EXTENSION_MIME_TYPES)) {
    if (candidate.split(';')[0].trim().toLowerCase() === clean) return ext;
  }
  return fallback;
}

async function cacheWhatsAppImage(url, mediaDir) {
  let remote;
  try { remote = new URL(url); } catch { throw Object.assign(new Error('Profile-picture URL is invalid.'), { code: 'WHATSAPP_MEDIA_URL_INVALID' }); }
  const hostname = remote.hostname.toLowerCase();
  if (remote.protocol !== 'https:' || (hostname !== 'whatsapp.net' && !hostname.endsWith('.whatsapp.net'))) {
    throw Object.assign(new Error('Only WhatsApp-hosted profile-picture URLs can be downloaded.'), { code: 'WHATSAPP_MEDIA_URL_INVALID' });
  }
  let response;
  try { response = await fetch(remote); } catch (error) {
    throw Object.assign(new Error('The WhatsApp profile picture could not be downloaded.', { cause: error }), { code: 'WHATSAPP_MEDIA_DOWNLOAD_FAILED' });
  }
  const contentType = String(response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!response.ok || !contentType.startsWith('image/')) {
    throw Object.assign(new Error('The WhatsApp profile picture could not be downloaded as an image.'), { code: 'WHATSAPP_MEDIA_DOWNLOAD_FAILED' });
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!bytes.length || bytes.length > 8 * 1024 * 1024) {
    throw Object.assign(new Error('The WhatsApp profile picture is empty or too large.'), { code: 'WHATSAPP_MEDIA_DOWNLOAD_FAILED' });
  }
  const extension = contentType === 'image/png' ? '.png' : contentType === 'image/webp' ? '.webp' : '.jpg';
  const cacheDir = join(mediaDir, 'profile-pictures');
  await mkdir(cacheDir, { recursive: true, mode: 0o700 });
  const cachedPath = join(cacheDir, `${randomUUID()}${extension}`);
  await writeFile(cachedPath, bytes, { mode: 0o600 });
  return cachedPath;
}

function isTextLikeAttachment(mime, fileName = '') {
  const cleanMime = String(mime || '').split(';')[0].trim().toLowerCase();
  if (cleanMime.startsWith('text/') || TEXT_LIKE_MIMES.has(cleanMime)) return true;
  const ext = extname(String(fileName || '')).toLowerCase();
  return ['.txt', '.md', '.csv', '.json', '.xml', '.js', '.mjs', '.ts', '.py', '.sh', '.yml', '.yaml', '.log'].includes(ext);
}

function statusCode(error) { return Number(error?.output?.statusCode || error?.statusCode || error?.data?.statusCode || 0); }
const MESSAGE_TEXT_FIELDS = new Set([
  'conversation', 'text', 'caption', 'title', 'name', 'description', 'displayname', 'vcard',
  'selecteddisplaytext', 'displaytext', 'selectedbuttonid', 'selectedrowid', 'selectedid', 'body', 'footer',
  'header', 'question', 'questiontext', 'prompt', 'optionname', 'artist', 'album', 'trackname',
  'productname', 'ordertext', 'formattedname', 'address', 'location', 'phonenumber', 'email', 'joinlink', 'invitelink',
  'invitecode', 'groupname', 'groupsubject',
  'currency', 'amount', 'degreeslatitude', 'degreeslongitude', 'latitude', 'longitude', 'starttime',
  'endtime', 'duration', 'sequenceNumber', 'liveoffset', 'speed', 'isCanceled', 'iscancelled',
  'selectedoption'
].map(value => value.toLowerCase()));
const MESSAGE_TEXT_IGNORED_FIELDS = new Set([
  'messagecontextinfo', 'contextinfo', 'senderkeydistributionmessage', 'fastRatchetKeySenderKeyDistributionMessage',
  'mediakey', 'filesha256', 'fileencsha256', 'thumbnailsha256', 'thumbnailencsha256', 'thumbnaildirectpath',
  'directpath', 'streamingsidecar', 'jpegthumbnail', 'thumbnail', 'mimetype', 'filelength', 'mediaKeyTimestamp',
  'message', 'key', 'participant', 'participantPn', 'senderPn', 'senderLid', 'remoteJid', 'remoteJidAlt'
].map(value => value.toLowerCase()));
const MEDIA_MESSAGE_TYPES = new Map([
  ['imageMessage', 'image'], ['instantImageMessage', 'image'],
  ['videoMessage', 'video'], ['instantVideoMessage', 'video'], ['ptvMessage', 'video'],
  ['audioMessage', 'audio'], ['documentMessage', 'document'], ['stickerMessage', 'sticker']
]);
const NON_CONVERSATIONAL_MESSAGE_TYPES = new Set([
  'messageContextInfo', 'senderKeyDistributionMessage', 'fastRatchetKeySenderKeyDistributionMessage',
  'protocolMessage', 'placeholderMessage', 'secretEncryptedMessage', 'messageHistoryBundle',
  'messageHistoryNotice', 'rootSecretDistributeMessage'
]);

function unwrapMessageShape(message) {
  let content = message?.message;
  const wrapperTypes = [];
  for (let depth = 0; depth < 8; depth += 1) {
    if (!content || typeof content !== 'object') break;
    const wrapper = Object.entries(content).find(([, value]) =>
      value && typeof value === 'object' && value.message && typeof value.message === 'object'
    );
    if (!wrapper) break;
    wrapperTypes.push(wrapper[0]);
    content = wrapper[1].message;
  }
  return { unwrapped: content, wrapperTypes };
}

function unwrapMessage(message) {
  return unwrapMessageShape(message).unwrapped;
}
function inspectWhatsAppMessageShape(message) {
  const { unwrapped: content, wrapperTypes } = unwrapMessageShape(message);
  const ignoredKeys = new Set(['messageContextInfo', 'senderKeyDistributionMessage']);
  const contentKeys = content && typeof content === 'object'
    ? Object.keys(content).filter(k => !ignoredKeys.has(k) && content[k] !== undefined && content[k] !== null)
    : [];
  const waMessageType = contentKeys[0] || (typeof message?.messageStubType === 'number' ? 'protocolStub' : 'unknown');
  const mediaInfo = extractMediaInfo(content);
  const mediaKind = mediaInfo?.kind || null;
  const isViewOnce = isViewOnceMessage(message, content);
  const isVoiceNote = Boolean(content?.audioMessage?.ptt);
  return { unwrapped: content, wrapperTypes, waMessageType, mediaKind, mediaInfo, isViewOnce, isVoiceNote };
}
function chatCategoryFromJid(jid) {
  if (typeof jid !== 'string' || !jid) return 'system';
  if (jid.endsWith('@g.us')) return 'group';
  if (jid.endsWith('@newsletter')) return 'newsletter';
  if (jid.endsWith('@broadcast')) return 'broadcast';
  if (jid.includes('@')) return 'dm';
  return 'system';
}
function eventCategoryForSocketEvent(eventName, isStub = false) {
  if (isStub) return 'message_stub';
  const map = {
    'connection.update': 'connection',
    'creds.update': 'credentials',
    'messaging-history.set': 'history',
    'messaging-history.status': 'history',
    'chats.upsert': 'chat',
    'chats.update': 'chat',
    'chats.delete': 'chat',
    'chats.lock': 'chat',
    'chats.phoneNumberShare': 'chat',
    'contacts.upsert': 'contact',
    'contacts.update': 'contact',
    'lid-mapping.update': 'contact',
    'messages.upsert': 'message',
    'messages.update': 'message_update',
    'messages.delete': 'message_delete',
    'messages.media-update': 'message_media',
    'messages.reaction': 'reaction',
    'message-receipt.update': 'receipt',
    'message-capping.update': 'message_update',
    'groups.upsert': 'group_metadata',
    'groups.update': 'group_metadata',
    'group-participants.update': 'group_participants',
    'group.join-request': 'group_join_request',
    'group.member-tag.update': 'group_member_tag',
    'presence.update': 'presence',
    'poll.vote': 'poll_vote',
    call: 'call',
    'blocklist.set': 'blocklist',
    'blocklist.update': 'blocklist',
    'labels.edit': 'labels',
    'labels.association': 'labels',
    'settings.update': 'settings',
    'fake-chat': 'security'
  };
  if (map[eventName]) return map[eventName];
  if (String(eventName || '').startsWith('newsletter')) return 'newsletter';
  return 'socket_event';
}
function isViewOnceMessage(message, unwrapped = null) {
  const content = message?.message;
  const mediaViewOnce = Object.entries(unwrapped || {}).some(([key, value]) => MEDIA_MESSAGE_TYPES.has(key) && value?.viewOnce);
  return Boolean(
    message?.key?.isViewOnce
    || content?.viewOnceMessage
    || content?.viewOnceMessageV2
    || content?.viewOnceMessageV2Extension
    || unwrapped?.imageMessage?.viewOnce
    || unwrapped?.videoMessage?.viewOnce
    || unwrapped?.audioMessage?.viewOnce
    || mediaViewOnce
  );
}
function extractContextInfo(content) {
  return content?.extendedTextMessage?.contextInfo
    || content?.imageMessage?.contextInfo
    || content?.videoMessage?.contextInfo
    || content?.documentMessage?.contextInfo
    || content?.audioMessage?.contextInfo
    || content?.stickerMessage?.contextInfo
    || content?.ptvMessage?.contextInfo
    || content?.instantImageMessage?.contextInfo
    || content?.instantVideoMessage?.contextInfo
    || Object.values(content || {}).map(value => value?.contextInfo).find(Boolean)
    || null;
}
function inferMediaKind(typeKey, mediaObj) {
  const knownKind = MEDIA_MESSAGE_TYPES.get(typeKey);
  if (knownKind) return knownKind;
  const lowerKey = String(typeKey || '').toLowerCase();
  if (lowerKey.includes('sticker')) return 'sticker';
  if (lowerKey.includes('ptv')) return 'video';
  const mimetype = String(mediaObj?.mimetype || '').split(';')[0].trim().toLowerCase();
  if (mimetype.startsWith('image/')) return 'image';
  if (mimetype.startsWith('video/')) return 'video';
  if (mimetype.startsWith('audio/')) return 'audio';
  if (lowerKey.includes('image')) return 'image';
  if (lowerKey.includes('video')) return 'video';
  if (lowerKey.includes('audio')) return 'audio';
  return 'document';
}
function extractMediaInfo(content) {
  if (!content || typeof content !== 'object') return null;
  for (const [typeKey, mediaObj] of Object.entries(content)) {
    if (!mediaObj || typeof mediaObj !== 'object') continue;
    if (MEDIA_MESSAGE_TYPES.has(typeKey)) return { key: typeKey, kind: MEDIA_MESSAGE_TYPES.get(typeKey), payload: mediaObj };
    if (NON_CONVERSATIONAL_MESSAGE_TYPES.has(typeKey) || (mediaObj.message && typeof mediaObj.message === 'object')) continue;
    const hasMediaPointer = Boolean(mediaObj.mediaKey || mediaObj.directPath || mediaObj.fileLength || mediaObj.url || mediaObj.thumbnailDirectPath);
    const looksLikeMediaKey = /(?:image|video|audio|document|sticker|ptv)Message$/i.test(typeKey);
    if (!hasMediaPointer || (!mediaObj.mimetype && !looksLikeMediaKey)) continue;
    return { key: typeKey, kind: inferMediaKind(typeKey, mediaObj), payload: mediaObj };
  }
  return null;
}
function extractMediaKind(content) {
  const mediaInfo = extractMediaInfo(content);
  if (mediaInfo) return mediaInfo.kind;
  if (content?.locationMessage || content?.liveLocationMessage || content?.requestLocationMessage || content?.requestLocationUpdateMessage) return 'location';
  if (content?.contactMessage || content?.contactsArrayMessage) return 'contact';
  if (content?.reactionMessage || content?.encReactionMessage) return 'reaction';
  if (Object.keys(content || {}).some(key => /^poll(?:Creation|Update|Result|Add)/i.test(key))) return 'poll';
  return null;
}
function humanizeMessageType(type) {
  return String(type || 'unknown').replace(/Message$/i, '').replace(/[_-]+/g, ' ').replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z])([A-Z][a-z])/g, '$1 $2').trim() || 'unknown';
}
function normalizeMessageFieldKey(key) {
  return String(key || '').replace(/[_-]+/g, '').toLowerCase();
}
function collectUserFacingMessageText(content) {
  const values = [];
  const seen = new Set();
  const add = (key, value) => {
    const clean = String(value ?? '').replace(/\s+/g, ' ').trim();
    if (!clean || values.length >= 16) return;
    const normalizedKey = normalizeMessageFieldKey(key);
    const identity = `${normalizedKey}:${clean}`;
    if (seen.has(identity)) return;
    seen.add(identity);
    const label = normalizedKey === 'conversation' || normalizedKey === 'text' || normalizedKey === 'caption' || normalizedKey === 'description' || normalizedKey === 'vcard'
      ? ''
      : `${humanizeMessageType(key)}: `;
    values.push(`${label}${clean}`);
  };
  const visit = (value, key = '', depth = 0) => {
    if (depth > 6 || values.length >= 16 || value === null || value === undefined) return;
    const normalizedKey = normalizeMessageFieldKey(key);
    if (MESSAGE_TEXT_IGNORED_FIELDS.has(normalizedKey)) return;
    if (normalizedKey === 'paramsjson' && typeof value === 'string') {
      try { visit(JSON.parse(value), '', depth + 1); } catch {}
      return;
    }
    if (typeof value === 'string') {
      if (MESSAGE_TEXT_FIELDS.has(normalizedKey)) add(key, value);
      return;
    }
    if (typeof value === 'number' || typeof value === 'boolean') {
      if (MESSAGE_TEXT_FIELDS.has(normalizedKey)) add(key, value);
      return;
    }
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return;
    if (Array.isArray(value)) {
      for (const item of value.slice(0, 20)) visit(item, key, depth + 1);
      return;
    }
    if (typeof value === 'object') {
      for (const [childKey, childValue] of Object.entries(value)) visit(childValue, childKey, depth + 1);
    }
  };
  visit(content);
  return values.join('\n').slice(0, 6000);
}
function messageText(message) {
  const content = unwrapMessage(message);
  const liveLocation = content?.liveLocationMessage;
  const liveLocationText = liveLocation
    ? `[live location: ${liveLocation.degreesLatitude ?? 'unknown'}, ${liveLocation.degreesLongitude ?? 'unknown'}${liveLocation.caption ? `; ${liveLocation.caption}` : ''}]`
    : '';
  return content?.conversation
    || content?.extendedTextMessage?.text
    || content?.imageMessage?.caption
    || content?.videoMessage?.caption
    || content?.ptvMessage?.caption
    || content?.documentMessage?.caption
    || (content?.contactMessage ? [content.contactMessage.displayName, content.contactMessage.vcard].filter(Boolean).join('\n') : '')
    || content?.contactsArrayMessage?.contacts?.map(item => [item?.displayName, item?.vcard].filter(Boolean).join('\n')).filter(Boolean).join('\n')
    || content?.reactionMessage?.text
    || (() => {
      const poll = Object.entries(content || {}).find(([key]) => /^pollCreationMessage(?:V\d+)?$/i.test(key))?.[1];
      return poll ? collectUserFacingMessageText(poll) : '';
    })()
    || content?.pollUpdateMessage?.name
    || (() => {
      const snap = content?.pollResultSnapshotMessage || content?.pollResultSnapshotMessageV3;
      if (!snap) return '';
      const rows = (Array.isArray(snap.pollVotes) ? snap.pollVotes : [])
        .map(v => `${v?.optionName || 'Option'}: ${Number(v?.optionVoteCount ?? 0)}`)
        .join(', ');
      return `[poll results: ${snap.name || 'Poll'}${rows ? ` — ${rows}` : ''}]`;
    })()
    || (content?.pollAddOptionMessage?.addOption?.optionName
      ? `[poll option added: ${content.pollAddOptionMessage.addOption.optionName}]`
      : '')
    || (content?.locationMessage ? `[location: ${content.locationMessage.degreesLatitude}, ${content.locationMessage.degreesLongitude}]` : '')
    || liveLocationText
    || content?.buttonsResponseMessage?.selectedDisplayText
    || content?.listResponseMessage?.title
    || content?.templateButtonReplyMessage?.selectedDisplayText
    || (content?.interactiveResponseMessage ? collectUserFacingMessageText(content.interactiveResponseMessage) : '')
    || collectUserFacingMessageText(content);
}
function jidUser(jid) {
  if (typeof jid !== 'string') return '';
  return jid.split('@')[0].split(':')[0];
}
function canonicalPhoneJid(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^\+?[1-9]\d{7,14}$/.test(trimmed)) return `${trimmed.replace(/^\+/, '')}@s.whatsapp.net`;
  const match = trimmed.match(/^([1-9]\d{7,14})(?::\d+)?@(s\.whatsapp\.net|c\.us|hosted)$/i);
  if (!match) return null;
  const domain = match[2].toLowerCase() === 'hosted' ? 'hosted' : 's.whatsapp.net';
  return `${match[1]}@${domain}`;
}
function isLidLikeJid(value) {
  const info = classifyJid(value);
  return info.valid && isLidLikeType(info.idType);
}
function isPnLikeJid(value) {
  const info = classifyJid(value);
  return info.valid && isPnLikeType(info.idType);
}
function identityJid(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const trimmed = value.trim();
  const info = classifyJid(trimmed);
  if (info.valid) {
    if (info.server === 'c.us') return `${info.user}@s.whatsapp.net`;
    return info.canonicalJid;
  }
  return canonicalPhoneJid(trimmed) || (trimmed.includes('@') ? trimmed.replace(/:\d+@/, '@') : null);
}
function participantIdentityJids(participant = {}) {
  return [...new Set([
    participant?.id,
    participant?.jid,
    participant?.lid,
    participant?.phoneNumber,
    participant?.pn
  ].map(identityJid).filter(Boolean))];
}
function withOperationTimeout(work, timeoutMs = 30_000) {
  let timer;
  return Promise.race([
    Promise.resolve().then(work),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error('WhatsApp operation timed out.'), { code: 'WHATSAPP_OPERATION_TIMEOUT', retryable: true })), timeoutMs);
      timer.unref?.();
    })
  ]).finally(() => clearTimeout(timer));
}
function scrubRawWhatsAppIds(text) {
  return String(text || '').replace(/\b[0-9]{8,15}(?::[0-9]+)?@(s\.whatsapp\.net|c\.us|g\.us|lid|broadcast|newsletter)\b/gi, '[contact]');
}
function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
function inferMediaDescriptor(filePath, requestedType, asDocument = false) {
  const ext = extname(String(filePath || '')).toLowerCase();
  const normalizedRequested = typeof requestedType === 'string' ? requestedType.trim().toLowerCase() : '';
  let mediaType;
  if (asDocument) {
    mediaType = 'document';
  } else if (['image', 'video', 'audio', 'document', 'sticker'].includes(normalizedRequested)) {
    mediaType = normalizedRequested;
  } else if (['photo', 'pic', 'picture'].includes(normalizedRequested)) {
    mediaType = 'image';
  } else if (['voice', 'ptt', 'sound'].includes(normalizedRequested)) {
    mediaType = 'audio';
  } else if (['file', 'doc', 'pdf', 'archive', 'zip', 'text', 'code', 'binary'].includes(normalizedRequested)) {
    mediaType = 'document';
  } else if (IMAGE_EXTENSIONS.has(ext)) {
    mediaType = 'image';
  } else if (ext === '.webp') {
    mediaType = normalizedRequested === 'sticker' ? 'sticker' : 'image';
  } else if (VIDEO_EXTENSIONS.has(ext)) {
    mediaType = 'video';
  } else if (AUDIO_EXTENSIONS.has(ext)) {
    mediaType = 'audio';
  } else {
    mediaType = 'document';
  }
  const fallbackMime = mediaType === 'image' ? 'image/jpeg'
    : mediaType === 'sticker' ? 'image/webp'
    : mediaType === 'video' ? 'video/mp4'
    : mediaType === 'audio' ? 'audio/mpeg'
    : 'application/octet-stream';
  const mimetype = EXTENSION_MIME_TYPES[ext] || fallbackMime;
  const fileName = basename(String(filePath || '')) || 'file';
  return { mediaType, mimetype, fileName, isGif: ext === '.gif' };
}
export { typingDelayMs };

function sanitizeSocketResult(value, seen = new WeakSet(), depth = 0) {
  if (value === null || value === undefined || ['string', 'number', 'boolean'].includes(typeof value)) return value;
  if (typeof value === 'bigint') return value.toString();
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return { type: 'binary', bytes: value.byteLength };
  if (typeof value === 'function') return '[function]';
  if (typeof value !== 'object') return String(value);
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (value instanceof RegExp) return value.toString();
  if (value instanceof Error) {
    return {
      name: value.name || 'Error',
      message: value.message || String(value),
      ...(value.code !== undefined ? { code: value.code } : {})
    };
  }
  if (value.constructor?.name === 'Long' && typeof value.toString === 'function') {
    return value.toString();
  }
  if (depth >= 10) return '[max_depth]';
  if (seen.has(value)) return '[circular]';
  seen.add(value);
  if (value instanceof Map) {
    const out = {};
    let count = 0;
    for (const [k, v] of value.entries()) {
      if (count >= 200) {
        out.__truncated = true;
        out.__remaining = value.size - count;
        break;
      }
      out[String(k)] = sanitizeSocketResult(v, seen, depth + 1);
      count += 1;
    }
    return out;
  }
  if (value instanceof Set) {
    const items = [];
    let count = 0;
    for (const item of value.values()) {
      if (count >= 200) {
        items.push({ __truncated: true, __remaining: value.size - count });
        break;
      }
      items.push(sanitizeSocketResult(item, seen, depth + 1));
      count += 1;
    }
    return items;
  }
  if (Array.isArray(value)) {
    if (value.length > 500) {
      return [
        ...value.slice(0, 500).map(item => sanitizeSocketResult(item, seen, depth + 1)),
        { __truncated: true, __remaining: value.length - 500 }
      ];
    }
    return value.map(item => sanitizeSocketResult(item, seen, depth + 1));
  }
  const entries = Object.entries(value);
  if (entries.length > 300) {
    const out = Object.fromEntries(entries.slice(0, 300).map(([key, item]) => [key, sanitizeSocketResult(item, seen, depth + 1)]));
    out.__truncated = true;
    out.__remainingKeys = entries.length - 300;
    return out;
  }
  return Object.fromEntries(entries.map(([key, item]) => [key, sanitizeSocketResult(item, seen, depth + 1)]));
}

export function extractPollCreationData(message) {
  const unwrapped = unwrapMessage(message?.message && typeof message.message === 'object' ? message : { message });
  if (!unwrapped || typeof unwrapped !== 'object') return null;
  const versions = [
    ['pollCreationMessage', 1],
    ['pollCreationMessageV2', 2],
    ['pollCreationMessageV3', 3],
    ['pollCreationMessageV4', 4],
    ['pollCreationMessageV5', 5],
    ['pollCreationMessageV6', 6]
  ];
  let pollMsg = null;
  let version = 1;
  for (const [key, ver] of versions) {
    if (unwrapped[key] && typeof unwrapped[key] === 'object') {
      pollMsg = unwrapped[key];
      version = ver;
      break;
    }
  }
  if (!pollMsg) return null;
  const rawOptions = Array.isArray(pollMsg.options) ? pollMsg.options : [];
  const options = rawOptions.map((opt, index) => {
    const name = String(opt?.optionName ?? opt?.name ?? opt ?? '').trim();
    const hash = name ? createHash('sha256').update(name).digest('hex') : '';
    return { name, hash, index };
  }).filter(opt => opt.name);
  const encKey = pollMsg.encKey || unwrapped.messageContextInfo?.messageSecret || message?.messageContextInfo?.messageSecret || null;
  const isQuiz = pollMsg.pollType === 1 || pollMsg.pollType === 'QUIZ' || pollMsg.pollType === 'quiz' || version === 5;
  const contentType = pollMsg.pollContentType;
  const isImagePoll = contentType === 1 || String(contentType || '').toUpperCase() === 'IMAGE';
  return {
    question: String(pollMsg.name || '').trim(),
    selectableCount: Number.isInteger(Number(pollMsg.selectableOptionsCount)) ? Number(pollMsg.selectableOptionsCount) : 1,
    options,
    encKey: encKey ? Buffer.from(encKey) : null,
    pollType: isQuiz ? 'quiz' : 'standard',
    correctAnswer: pollMsg.correctAnswer?.optionName ? String(pollMsg.correctAnswer.optionName) : null,
    hideVoter: Boolean(pollMsg.hideParticipantName),
    canAddOption: Boolean(pollMsg.allowAddOption),
    isImagePoll,
    version
  };
}

export function encryptPollVotePayload({ creationKey, creationMessage = null, selectedOptions = [], voterJid, pollCreatorJid: explicitCreatorJid = null, meJid, encKey = null } = {}) {
  const pollMsgId = String(creationKey?.id || '');
  if (!pollMsgId) {
    throw Object.assign(new Error('Poll creation message ID is required to encrypt vote.'), { code: 'WHATSAPP_POLL_KEY_INVALID' });
  }
  const extracted = creationMessage ? extractPollCreationData(creationMessage) : null;
  const pollEncKey = encKey ? Buffer.from(encKey) : extracted?.encKey;
  if (!pollEncKey || pollEncKey.length === 0) {
    throw Object.assign(new Error('Poll encryption key is required to encrypt vote.'), { code: 'WHATSAPP_POLL_KEY_INVALID' });
  }
  const rawCreator = explicitCreatorJid
    || (creationKey?.fromMe
      ? (meJid || creationKey?.remoteJid || '')
      : (creationKey?.participant || creationKey?.remoteJid || meJid || ''));
  const pollCreatorJid = jidNormalizedUser(String(rawCreator || ''));
  const normVoterJid = jidNormalizedUser(String(voterJid || meJid || ''));
  const rawChoices = Array.isArray(selectedOptions) ? selectedOptions : [selectedOptions];
  const hashBuffers = rawChoices
    .filter(item => item !== undefined && item !== null && item !== '')
    .map(item => {
      if (Buffer.isBuffer(item) || item instanceof Uint8Array) return Buffer.from(item);
      const str = String(item).trim();
      if (/^[a-f0-9]{64}$/i.test(str)) return Buffer.from(str, 'hex');
      if (extracted?.options?.length) {
        const byName = extracted.options.find(o => o.name.toLowerCase() === str.toLowerCase());
        if (byName?.hash) return Buffer.from(byName.hash, 'hex');
        const idx = Number(str);
        if (Number.isInteger(idx) && idx >= 1 && idx <= extracted.options.length && extracted.options[idx - 1]?.hash) {
          return Buffer.from(extracted.options[idx - 1].hash, 'hex');
        }
      }
      return createHash('sha256').update(str).digest();
    });
  const encoded = proto.Message.PollVoteMessage.encode({ selectedOptions: hashBuffers }).finish();
  const sign = Buffer.concat([
    Buffer.from(pollMsgId),
    Buffer.from(pollCreatorJid),
    Buffer.from(normVoterJid),
    Buffer.from('Poll Vote'),
    new Uint8Array([1])
  ]);
  const key0 = hmacSign(pollEncKey, new Uint8Array(32), 'sha256');
  const encDerivedKey = hmacSign(sign, key0, 'sha256');
  const encIv = randomBytes(12);
  const aad = Buffer.from(`${pollMsgId}\u0000${normVoterJid}`);
  const encPayload = aesEncryptGCM(encoded, encDerivedKey, encIv, aad);
  return { encPayload, encIv };
}

const ACTIVE_AUTH_DIR_OWNERS = new Map();

export class BaileysAdapter {
  constructor({ home, onMessage = null, onEvent = null, onState = null, onHistorySync = null, getHistorySyncAnchors = null, historySync = undefined, historySyncProcessor = undefined, logger = undefined, appLogger = null, socketFactory = makeWASocket, authStateLoader = useMultiFileAuthState, mediaDownloader = undefined, versionFetcher = fetchLatestWaWebVersion, antiBan = undefined, browser = undefined, browserProfile = undefined } = {}) {
    this.kind = 'baileys'; this.liveIntegration = true; this.home = resolve(home); this.authDir = resolve(this.home, 'auth', 'baileys'); this.mediaDir = resolve(this.home, 'media', 'inbound'); this.onMessage = onMessage; this.onEvent = onEvent; this.onState = onState; this.onHistorySync = onHistorySync; this.getHistorySyncAnchors = getHistorySyncAnchors; this.historySyncProcessor = typeof historySyncProcessor === 'function' ? historySyncProcessor : null; this.appLogger = appLogger; this.logger = createSafeLogger(logger || appLogger?.asBaileysLogger?.()); this.socketFactory = socketFactory; this.versionFetcher = versionFetcher; this.waVersion = null; this.versionRefreshPromise = null; this.lastVersionCheckAt = 0; this.browserOverridden = browser !== undefined; this.browserProfile = browserProfile || (String(process.env.EMMA_WA_BROWSER || 'android').trim().toLowerCase() === 'ubuntu' ? 'desktop' : 'android'); this.browser = browser || browserForProfile(this.browserProfile); this.authStateLoader = authStateLoader; this.customMediaDownloader = typeof mediaDownloader === 'function' ? mediaDownloader : null; this.mediaDownloader = this.customMediaDownloader || downloadMediaMessage; this.sock = null; this.authState = null; this.saveCreds = null; this.pendingCredSaves = new Set(); this.status = 'unpaired'; this.lastErrorCode = null; this.pendingPairing = null; this.connecting = null; this.reconnectTimer = null; this.reconnectAttempt = 0; this.pairingRetries = 0; this.pendingIdentitySwitch = false; this.identitySwitchAttempts = 0; this.hasConnectedOnce = false; this.preferIPv4 = process.env.EMMA_WA_FORCE_IPV4 === '1' || process.env.EMMA_WA_FORCE_IPV4 === 'true'; this.lidToPhone = new Map(); this.phoneToLid = new Map(); this.identityResolver = createIdentityResolver({ getSocket: () => this.sock }); this.jidNames = new Map(); this.groupParticipants = new Map(); this.groupMetadataCache = new Map(); this.recentMessages = new Map(); this.pollVotes = new Map(); this.sentMessageIds = new Set(); this.readMessageIds = new Set(); this.recentEventKeys = new Map(); this.connectionWaiters = new Set(); this.rawEventListeners = new Set(); this.observedEventNames = new Set(ALL_WHATSAPP_INBOUND_EVENTS); this.selfProfileCache = { bio: null, bioSetAt: null, profilePicUrl: null, businessProfile: null, verifiedName: null, fetchedAt: null }; this._selfProfilePromise = null; this.stopped = false;
    this.antiBan = antiBan instanceof WhatsAppAntiBanRegulator
      ? antiBan
      : new WhatsAppAntiBanRegulator({ logger: appLogger, ...(antiBan && typeof antiBan === 'object' ? antiBan : {}) });
    this.pendingContactHydrations = new Set();
    this.presences = new Map();
    this.msgRetryCounterCache = createTtlCache({ stdTTL: DEFAULT_CACHE_TTLS?.MSG_RETRY || 3600, maxEntries: 5000 });
    this.decryptFailures = { count: 0, noSessionCount: 0, lastAt: null, lastChatId: null, lastMessageId: null, lastReason: null };
    this.historySyncConfig = {
      enabled: historySync?.enabled !== false,
      conversationCount: Math.max(5, Math.min(100, Number(historySync?.conversationCount) || 25)),
      messagesPerConversation: Math.max(5, Math.min(50, Number(historySync?.messagesPerConversation) || 20)),
      anchorChatsLimit: Math.max(1, Math.min(30, Number(historySync?.anchorChatsLimit) || 10)),
      perChatMessagesCount: Math.max(5, Math.min(50, Number(historySync?.perChatMessagesCount) || 20)),
      cooldownMs: Math.max(0, Number(historySync?.cooldownMs ?? 15_000))
    };
    this.historySyncInFlight = null;
    this.historySyncState = {
      enabled: this.historySyncConfig.enabled,
      lightweight: true,
      inProgress: false,
      lastSyncAt: null,
      lastSyncMs: 0,
      lastTrigger: null,
      lastMode: null,
      totalSyncRuns: 0,
      totalBatches: 0,
      totalMessagesSynced: 0,
      totalChatsTouched: 0,
      skippedMediaDownloads: 0,
      lastError: null
    };
  }

  recordSentMessageId(messageId) {
    if (!messageId || typeof messageId !== 'string') return;
    if (this.sentMessageIds.has(messageId)) this.sentMessageIds.delete(messageId);
    this.sentMessageIds.add(messageId);
    while (this.sentMessageIds.size > 2000) {
      const oldest = this.sentMessageIds.values().next().value;
      if (oldest === undefined) break;
      this.sentMessageIds.delete(oldest);
    }
  }

  isSelfMessageId(messageId) {
    return Boolean(messageId && this.sentMessageIds.has(String(messageId)));
  }

  isSelfMessage(messageOrMeta) {
    if (!messageOrMeta || typeof messageOrMeta !== 'object') return false;
    if (messageOrMeta.fromMe || messageOrMeta.key?.fromMe || messageOrMeta.meta?.fromSelf) return true;
    const msgId = messageOrMeta.messageId || messageOrMeta.key?.id;
    if (this.isSelfMessageId(msgId)) return true;
    const botUser = jidUser(this.sock?.user?.id || this.authState?.creds?.me?.id || '');
    const botLid = jidUser(this.sock?.user?.lid || this.authState?.creds?.me?.lid || '');
    const senderCandidates = [
      messageOrMeta.senderJid,
      messageOrMeta.meta?.senderLid,
      messageOrMeta.key?.participantPn,
      messageOrMeta.key?.participant
    ];
    for (const candidate of senderCandidates) {
      const u = jidUser(candidate);
      if (u && ((botUser && u === botUser) || (botLid && u === botLid))) return true;
    }
    return false;
  }

  rememberMessageKey(key, message = null, resolvedJid = null) {
    if (!key?.id) return;
    if (key.fromMe) this.recordSentMessageId(key.id);
    const remoteJid = resolvedJid || key.remoteJid || '';
    const stored = {
      key: { ...key, ...(remoteJid ? { remoteJid } : {}) },
      rawKey: { ...key },
      message: message || null
    };
    const entries = [];
    if (remoteJid) entries.push(`${remoteJid}:${key.id}`);
    if (key.remoteJid && key.remoteJid !== remoteJid) entries.push(`${key.remoteJid}:${key.id}`);
    entries.push(`id:${key.id}`);
    for (const cacheKey of entries) {
      if (this.recentMessages.has(cacheKey)) this.recentMessages.delete(cacheKey);
      this.recentMessages.set(cacheKey, stored);
    }
    while (this.recentMessages.size > 1000) {
      const oldest = this.recentMessages.keys().next().value;
      if (oldest === undefined) break;
      this.recentMessages.delete(oldest);
    }
  }

  getStoredMessageContent(key) {
    if (!key?.id) return undefined;
    const found = (key.remoteJid && this.recentMessages.get(`${key.remoteJid}:${key.id}`))
      || this.recentMessages.get(`id:${key.id}`);
    if (!found?.message) return undefined;
    return found.message.message || found.message;
  }

  recordPollCreation({
    messageId,
    jid,
    question = '',
    options = [],
    selectableCount = 1,
    encKey = null,
    pollType = 'standard',
    correctAnswer = null,
    isImagePoll = false,
    hideVoter = false,
    canAddOption = false,
    creatorJid = null,
    rawRemoteJid = null,
    serverId = null
  } = {}) {
    if (!messageId) return null;
    const normalizedOptions = (Array.isArray(options) ? options : []).map((opt, index) => {
      const name = typeof opt === 'string' ? opt.trim() : String(opt?.name ?? opt?.optionName ?? '').trim();
      const hash = opt?.hash || (name ? createHash('sha256').update(name).digest('hex') : '');
      return { name, hash, index };
    }).filter(opt => opt.name);
    const existing = this.pollVotes.get(messageId);
    const record = {
      messageId: String(messageId),
      jid: jid || existing?.jid || null,
      rawRemoteJid: rawRemoteJid || existing?.rawRemoteJid || jid || null,
      question: question || existing?.question || '',
      options: normalizedOptions.length ? normalizedOptions : (existing?.options || []),
      selectableCount: Number.isInteger(Number(selectableCount)) ? Number(selectableCount) : (existing?.selectableCount || 1),
      encKey: encKey ? Buffer.from(encKey) : (existing?.encKey || null),
      pollType: pollType || existing?.pollType || 'standard',
      correctAnswer: correctAnswer ?? existing?.correctAnswer ?? null,
      isImagePoll: Boolean(isImagePoll || existing?.isImagePoll),
      hideVoter: Boolean(hideVoter || existing?.hideVoter),
      canAddOption: Boolean(canAddOption || existing?.canAddOption),
      creatorJid: creatorJid || existing?.creatorJid || null,
      serverId: serverId || existing?.serverId || null,
      votesByVoter: existing?.votesByVoter instanceof Map ? existing.votesByVoter : new Map(),
      channelTallies: existing?.channelTallies instanceof Map ? existing.channelTallies : new Map(),
      createdAt: existing?.createdAt || Date.now()
    };
    if (this.pollVotes.has(messageId)) this.pollVotes.delete(messageId);
    this.pollVotes.set(messageId, record);
    while (this.pollVotes.size > 500) {
      const oldest = this.pollVotes.keys().next().value;
      if (oldest === undefined) break;
      this.pollVotes.delete(oldest);
    }
    return record;
  }

  recordPollVote({ messageId, voterJid, selectedOptions = [] } = {}) {
    const rec = messageId ? this.pollVotes.get(String(messageId)) : null;
    if (!rec) return null;
    const normVoter = jidNormalizedUser(String(voterJid || 'unknown'));
    const rawList = Array.isArray(selectedOptions) ? selectedOptions : [selectedOptions];
    const resolvedNames = rawList.map(item => {
      if (Buffer.isBuffer(item) || item instanceof Uint8Array) {
        const hex = Buffer.from(item).toString('hex').toLowerCase();
        return rec.options.find(o => o.hash.toLowerCase() === hex)?.name || hex;
      }
      const str = String(item || '').trim();
      const byHash = rec.options.find(o => o.hash.toLowerCase() === str.toLowerCase());
      if (byHash) return byHash.name;
      const byName = rec.options.find(o => o.name.toLowerCase() === str.toLowerCase());
      if (byName) return byName.name;
      return str;
    }).filter(Boolean);
    if (resolvedNames.length === 0) rec.votesByVoter.delete(normVoter);
    else rec.votesByVoter.set(normVoter, resolvedNames);
    return resolvedNames;
  }

  computePollTally(pollRec) {
    if (!pollRec) return null;
    const optionMap = new Map();
    for (const opt of pollRec.options || []) {
      optionMap.set(opt.name, { name: opt.name, hash: opt.hash, count: 0, voters: [] });
    }
    for (const [voter, selections] of pollRec.votesByVoter.entries()) {
      for (const name of selections) {
        let entry = optionMap.get(name);
        if (!entry) {
          entry = { name, hash: createHash('sha256').update(name).digest('hex'), count: 0, voters: [] };
          optionMap.set(name, entry);
        }
        entry.count += 1;
        if (!pollRec.hideVoter) entry.voters.push(voter);
      }
    }
    for (const [name, count] of pollRec.channelTallies.entries()) {
      let entry = optionMap.get(name);
      if (!entry) {
        entry = { name, hash: createHash('sha256').update(name).digest('hex'), count: 0, voters: [] };
        optionMap.set(name, entry);
      }
      entry.count = Math.max(entry.count, Number(count) || 0);
    }
    const options = [...optionMap.values()];
    const totalVotes = options.reduce((sum, opt) => sum + opt.count, 0);
    return {
      messageId: pollRec.messageId,
      jid: pollRec.jid,
      question: pollRec.question,
      pollType: pollRec.pollType,
      isImagePoll: Boolean(pollRec.isImagePoll),
      hideVoter: Boolean(pollRec.hideVoter),
      totalVotes,
      voterCount: pollRec.votesByVoter.size,
      options
    };
  }

  getLatestMessageRecord(jid) {
    if (!jid || typeof jid !== 'string') return null;
    for (const [, stored] of [...this.recentMessages.entries()].reverse()) {
      if (stored?.key?.id && stored.key.remoteJid === jid) {
        return {
          key: { ...stored.key, remoteJid: stored.key.remoteJid || jid },
          rawKey: stored.rawKey ? { ...stored.rawKey } : { ...stored.key, remoteJid: stored.key.remoteJid || jid },
          message: stored.message || null
        };
      }
    }
    return null;
  }

  getLatestPollRecord(jid) {
    if (!jid || typeof jid !== 'string') return null;
    for (const [, pollRec] of [...this.pollVotes.entries()].reverse()) {
      if (pollRec?.messageId && (pollRec.jid === jid || pollRec.rawRemoteJid === jid)) {
        const stored = this.recentMessages.get(`${jid}:${pollRec.messageId}`)
          || (pollRec.rawRemoteJid ? this.recentMessages.get(`${pollRec.rawRemoteJid}:${pollRec.messageId}`) : null)
          || this.recentMessages.get(`id:${pollRec.messageId}`);
        if (stored?.key?.id) {
          return {
            key: { ...stored.key, remoteJid: stored.key.remoteJid || jid },
            rawKey: stored.rawKey ? { ...stored.rawKey } : { ...stored.key },
            message: stored.message || null,
            pollRec
          };
        }
        const syntheticKey = {
          remoteJid: pollRec.rawRemoteJid || jid,
          id: pollRec.messageId,
          fromMe: Boolean(pollRec.creatorJid && [this.sock?.user?.id, this.sock?.user?.lid, this.authState?.creds?.me?.id, this.authState?.creds?.me?.lid].filter(Boolean).map(v => jidNormalizedUser(String(v))).includes(jidNormalizedUser(String(pollRec.creatorJid)))),
          ...(jid.endsWith('@g.us') && pollRec.creatorJid ? { participant: pollRec.creatorJid } : {})
        };
        return { key: syntheticKey, rawKey: { ...syntheticKey }, message: null, pollRec };
      }
    }
    for (const [, stored] of [...this.recentMessages.entries()].reverse()) {
      if (stored?.key?.id && stored.key.remoteJid === jid && stored.message && extractPollCreationData(stored.message)) {
        return {
          key: { ...stored.key, remoteJid: stored.key.remoteJid || jid },
          rawKey: stored.rawKey ? { ...stored.rawKey } : { ...stored.key },
          message: stored.message
        };
      }
    }
    return null;
  }

  async resolvePollVoteIdentities({ jid, record, pollRec = null } = {}) {
    const mePnRaw = identityJid(this.sock?.user?.id || this.authState?.creds?.me?.id || '');
    const mePn = mePnRaw ? jidNormalizedUser(mePnRaw) : '';
    const meLidRaw = identityJid(
      this.sock?.user?.lid
      || this.authState?.creds?.me?.lid
      || (mePn ? this.phoneToLid.get(mePn) : '')
      || ''
    );
    const meLid = meLidRaw ? jidNormalizedUser(meLidRaw) : '';
    const rawKey = record?.rawKey || record?.key || {};
    const targetIsGroup = Boolean(typeof jid === 'string' && jid.endsWith('@g.us'));
    let wireTargetJid = rawKey.remoteJid || jid;
    if (targetIsGroup) {
      let groupMeta = this.getCachedGroupMetadata(jid);
      if (!groupMeta && typeof this.sock?.groupMetadata === 'function') {
        try {
          groupMeta = await this.sock.groupMetadata(jid);
          if (groupMeta) this.rememberGroupMetadata(groupMeta);
        } catch {}
      }
      const addressingMode = groupMeta?.addressingMode
        || (String(rawKey.participant || '').endsWith('@s.whatsapp.net') ? 'pn' : 'lid');
      const useLid = addressingMode === 'lid' && Boolean(meLid);
      const voterJid = jidNormalizedUser(useLid ? meLid : (mePn || meLid || jid));
      let pollCreatorJid;
      if (record?.key?.fromMe) {
        pollCreatorJid = voterJid;
      } else {
        const rawCreator = rawKey.participant || pollRec?.creatorJid || record?.key?.participant || '';
        const normCreator = rawCreator ? jidNormalizedUser(String(rawCreator)) : '';
        if (useLid && normCreator.endsWith('@s.whatsapp.net')) {
          const mappedLid = this.phoneToLid.get(identityJid(normCreator));
          pollCreatorJid = mappedLid ? jidNormalizedUser(mappedLid) : normCreator;
        } else if (!useLid && normCreator.endsWith('@lid')) {
          const mappedPn = this.lidToPhone.get(identityJid(normCreator));
          pollCreatorJid = mappedPn ? jidNormalizedUser(mappedPn) : normCreator;
        } else {
          pollCreatorJid = normCreator || voterJid;
        }
      }
      const pollCreationKey = {
        remoteJid: jid,
        id: record.key.id,
        fromMe: Boolean(record.key.fromMe),
        ...(rawKey.participant || record.key.participant ? { participant: rawKey.participant || record.key.participant } : {})
      };
      return { wireTargetJid: jid, pollCreationKey, voterJid, pollCreatorJid, addressingMode, useLid };
    }
    const isLidDm = Boolean(
      (typeof rawKey.remoteJid === 'string' && rawKey.remoteJid.endsWith('@lid'))
      || (typeof pollRec?.rawRemoteJid === 'string' && pollRec.rawRemoteJid.endsWith('@lid'))
      || (typeof jid === 'string' && jid.endsWith('@lid'))
    );
    if (isLidDm) {
      wireTargetJid = (typeof rawKey.remoteJid === 'string' && rawKey.remoteJid.endsWith('@lid'))
        ? rawKey.remoteJid
        : ((typeof pollRec?.rawRemoteJid === 'string' && pollRec.rawRemoteJid.endsWith('@lid')) ? pollRec.rawRemoteJid : jid);
    } else {
      wireTargetJid = jid;
    }
    const useLid = isLidDm && Boolean(meLid);
    const voterJid = jidNormalizedUser(useLid ? meLid : (mePn || meLid || wireTargetJid));
    const pollCreatorJid = record?.key?.fromMe
      ? voterJid
      : jidNormalizedUser(String(isLidDm ? wireTargetJid : (pollRec?.creatorJid || rawKey.remoteJid || record?.key?.remoteJid || wireTargetJid)));
    const pollCreationKey = {
      remoteJid: wireTargetJid,
      id: record.key.id,
      fromMe: Boolean(record.key.fromMe)
    };
    return { wireTargetJid, pollCreationKey, voterJid, pollCreatorJid, addressingMode: useLid ? 'lid' : 'pn', useLid };
  }

  resolveMessageRecord({ jid, messageId, fromMe = false, participant = undefined }) {
    if (!messageId || typeof messageId !== 'string') {
      throw Object.assign(new Error('A WhatsApp messageId is required.'), { code: 'WHATSAPP_MESSAGE_ID_REQUIRED' });
    }
    const trimmed = messageId.trim();
    if (['latest', 'recent', 'last', 'quoted', 'current'].includes(trimmed.toLowerCase())) {
      const latest = this.getLatestMessageRecord(jid);
      if (latest) return latest;
      throw Object.assign(new Error('No recent cached message was found in this chat yet. Pass a specific messageId or reply to a message.'), { code: 'WHATSAPP_MESSAGE_ID_REQUIRED' });
    }
    const found = (jid && this.recentMessages.get(`${jid}:${trimmed}`)) || this.recentMessages.get(`id:${trimmed}`);
    if (found) {
      return {
        key: {
          ...found.key,
          remoteJid: found.key?.remoteJid || jid,
          id: trimmed,
          ...(participant && !found.key?.participant ? { participant } : {})
        },
        rawKey: found.rawKey ? { ...found.rawKey } : { ...found.key, remoteJid: found.key?.remoteJid || jid, id: trimmed },
        message: found.message || null
      };
    }
    return {
      key: {
        remoteJid: jid,
        id: trimmed,
        fromMe: Boolean(fromMe),
        ...(participant ? { participant } : {})
      },
      message: null
    };
  }

  async refreshWaVersion({ force = false, timeoutMs = 8_000 } = {}) {
    if (!this.versionFetcher || process.env.EMMA_WA_UPDATE_ON_BOOT === '0') return this.waVersion;
    if (!force && this.versionRefreshPromise) {
      await this.versionRefreshPromise;
      return this.waVersion;
    }
    const maxAgeMs = 15 * 60_000;
    if (!force && this.waVersion && Date.now() - this.lastVersionCheckAt < maxAgeMs) {
      return this.waVersion;
    }
    const runWithTimeout = async fetcher => {
      let timeout;
      try {
        return await Promise.race([
          Promise.resolve().then(() => fetcher()),
          new Promise((_, reject) => {
            timeout = setTimeout(() => reject(Object.assign(new Error('WhatsApp version check timed out.'), { code: 'BAILEYS_VERSION_CHECK_TIMEOUT' })), timeoutMs);
            timeout.unref?.();
          })
        ]);
      } finally {
        if (timeout) clearTimeout(timeout);
      }
    };
    const fetchers = [{ name: 'wa-web', fn: this.versionFetcher }];
    if (this.versionFetcher === fetchLatestWaWebVersion && typeof fetchLatestBaileysVersion === 'function') {
      fetchers.push({ name: 'baileys-registry', fn: fetchLatestBaileysVersion });
    }
    const promise = (async () => {
      let lastError = null;
      for (const candidate of fetchers) {
        try {
          const latest = await runWithTimeout(candidate.fn);
          if (this.stopped) return this.waVersion;
          if (isValidWaVersionTuple(latest?.version) && latest?.isLatest !== false && !latest?.error) {
            this.waVersion = latest.version;
            this.lastVersionCheckAt = Date.now();
            this.appLogger?.gateway?.('WhatsApp Web protocol version refreshed', {
              version: latest.version.join('.'),
              source: candidate.name
            });
            return this.waVersion;
          }
          if (latest?.error) lastError = latest.error;
        } catch (error) {
          lastError = error;
        }
      }
      this.logger?.warn?.(
        { errorCode: lastError?.code || 'BAILEYS_VERSION_CHECK_FAILED' },
        'Latest WhatsApp Web version check failed; keeping bundled compatibility default'
      );
      return this.waVersion;
    })();
    this.versionRefreshPromise = promise;
    try {
      return await promise;
    } finally {
      if (this.versionRefreshPromise === promise) this.versionRefreshPromise = null;
    }
  }

  async initialize() {
    await mkdir(this.authDir, { recursive: true, mode: 0o700 }); await chmod(this.authDir, 0o700).catch(() => {});
    const auth = await this.authStateLoader(this.authDir); this.authState = auth.state; this.saveCreds = auth.saveCreds;
    if (this.socketFactory === makeWASocket && this.versionFetcher && process.env.EMMA_WA_UPDATE_ON_BOOT !== '0') {
      this.refreshWaVersion().catch(() => {});
    }
    // Identity selection: fresh installs use Web identity for pairing; existing
    // registered credentials use Android identity directly.
    if (this.authState.creds.registered) {
      this.browserProfile = 'android';
      if (!this.browserOverridden) this.browser = browserForProfile('android');
      await this.connect();
    } else {
      this.browserProfile = 'desktop';
      if (!this.browserOverridden) this.browser = browserForProfile('desktop');
      this.status = 'unpaired';
    }
    this.onState?.(this.state());
    return this.state();
  }

  state() { return { state: this.status, adapter: this.kind, liveIntegration: true, registered: Boolean(this.authState?.creds?.registered), lastErrorCode: this.lastErrorCode }; }
  emitState() { this.onState?.(this.state()); }

  selfIdentity() {
    const rawJid = this.sock?.user?.id || this.authState?.creds?.me?.id || '';
    const rawLid = this.sock?.user?.lid || this.authState?.creds?.me?.lid || '';
    const botJid = rawJid ? identityJid(rawJid) : null;
    const botNumber = botJid ? (jidUser(botJid) || null) : null;
    const botLid = rawLid ? identityJid(rawLid) : null;
    const rawName = this.sock?.user?.name || this.authState?.creds?.me?.name || null;
    const botName = typeof rawName === 'string' && rawName.trim() ? rawName.trim() : null;
    const rawVerified = this.sock?.user?.verifiedName || this.selfProfileCache?.verifiedName || null;
    const verifiedName = typeof rawVerified === 'string' && rawVerified.trim() ? rawVerified.trim() : null;
    const profile = this.selfProfileCache || {};
    return {
      botJid,
      botNumber,
      phone: botNumber ? `+${botNumber}` : null,
      botLid,
      botName,
      verifiedName,
      bio: profile.bio || null,
      bioSetAt: profile.bioSetAt || null,
      profilePicUrl: profile.profilePicUrl || null,
      hasProfilePic: Boolean(profile.profilePicUrl),
      businessProfile: profile.businessProfile || null,
      browserProfile: this.browserProfile || null,
      state: this.status || 'unpaired',
      registered: Boolean(this.authState?.creds?.registered),
      profileFetchedAt: profile.fetchedAt || null
    };
  }

  async refreshSelfProfile({ force = false, maxAgeMs = 300_000 } = {}) {
    const id = this.selfIdentity();
    if (!this.sock || this.status !== 'paired' || !id.botJid) return id;
    const lastFetched = this.selfProfileCache?.fetchedAt ? Date.parse(this.selfProfileCache.fetchedAt) : 0;
    if (!force && lastFetched && (Date.now() - lastFetched) < maxAgeMs) return id;
    if (this._selfProfilePromise) {
      await this._selfProfilePromise.catch(() => {});
      return this.selfIdentity();
    }
    this._selfProfilePromise = (async () => {
      const next = { ...this.selfProfileCache };
      // 1. Bio / About status
      if (typeof this.sock?.fetchStatus === 'function') {
        try {
          const statusRes = await this.sock.fetchStatus(id.botJid);
          const entry = Array.isArray(statusRes) ? statusRes[0] : statusRes;
          const rawBio = entry?.status?.status ?? entry?.status ?? entry?.text ?? null;
          if (typeof rawBio === 'string') {
            next.bio = rawBio.trim() || null;
          }
          const rawSetAt = entry?.setAt ?? entry?.status?.setAt ?? null;
          if (rawSetAt) {
            next.bioSetAt = rawSetAt instanceof Date ? rawSetAt.toISOString() : String(rawSetAt);
          }
        } catch {}
      }
      // 2. Profile picture URL (try full image, fallback to preview)
      if (typeof this.sock?.profilePictureUrl === 'function') {
        let picUrl = null;
        try {
          picUrl = await this.sock.profilePictureUrl(id.botJid, 'image');
        } catch {
          try {
            picUrl = await this.sock.profilePictureUrl(id.botJid, 'preview');
          } catch {}
        }
        next.profilePicUrl = typeof picUrl === 'string' && picUrl.trim() ? picUrl.trim() : null;
      }
      // 3. Business profile (optional, silently skipped for standard accounts)
      if (typeof this.sock?.getBusinessProfile === 'function') {
        try {
          const bp = await this.sock.getBusinessProfile(id.botJid);
          if (bp && typeof bp === 'object') {
            const compact = {
              ...(bp.description ? { description: String(bp.description).slice(0, 300) } : {}),
              ...(bp.category ? { category: String(bp.category).slice(0, 100) } : {}),
              ...(bp.email ? { email: String(bp.email).slice(0, 120) } : {}),
              ...(Array.isArray(bp.website) && bp.website.length ? { website: bp.website.slice(0, 3).map(String) } : {}),
              ...(bp.address ? { address: String(bp.address).slice(0, 200) } : {})
            };
            next.businessProfile = Object.keys(compact).length ? compact : null;
          }
        } catch {}
      }
      next.fetchedAt = new Date().toISOString();
      this.selfProfileCache = next;
    })();
    try {
      await this._selfProfilePromise;
    } finally {
      this._selfProfilePromise = null;
    }
    return this.selfIdentity();
  }

  diagnosticSnapshot() {
    const antiBan = this.antiBan && typeof this.antiBan.snapshot === 'function'
      ? this.antiBan.snapshot()
      : undefined;
    const identity = this.selfIdentity();
    return {
      ...this.state(),
      ...identity,
      stopped: Boolean(this.stopped),
      connecting: Boolean(this.connecting),
      pendingPairing: Boolean(this.pendingPairing),
      socketReady: Boolean(this.sock),
      hasSendMessage: typeof this.sock?.sendMessage === 'function',
      hasBotIdentity: Boolean(identity.botJid),
      reconnectAttempt: Number(this.reconnectAttempt || 0),
      pairingRetries: Number(this.pairingRetries || 0),
      pendingCredSaves: this.pendingCredSaves?.size || 0,
      browserProfile: this.browserProfile || null,
      waVersion: Array.isArray(this.waVersion) ? this.waVersion : null,
      preferIPv4: Boolean(this.preferIPv4),
      decryptFailures: { ...this.decryptFailures },
      historySync: { ...this.historySyncState },
      caches: {
        lidToPhone: this.lidToPhone?.size || 0,
        phoneToLid: this.phoneToLid?.size || 0,
        jidNames: this.jidNames?.size || 0,
        groupParticipants: this.groupParticipants?.size || 0,
        groupMetadataCache: this.groupMetadataCache?.size || 0,
        recentMessages: this.recentMessages?.size || 0,
        sentMessageIds: this.sentMessageIds?.size || 0,
        readMessageIds: this.readMessageIds?.size || 0,
        recentEventKeys: this.recentEventKeys?.size || 0,
        presences: this.presences?.size || 0,
        msgRetryCounterCache: this.msgRetryCounterCache?.size || 0
      },
      ...(antiBan ? { antiBan } : {})
    };
  }

  clearTransientCaches() {
    const cleared = {
      groupMetadataCache: this.groupMetadataCache?.size || 0,
      recentEventKeys: this.recentEventKeys?.size || 0,
      presences: this.presences?.size || 0
    };
    this.groupMetadataCache?.clear?.();
    this.recentEventKeys?.clear?.();
    this.presences?.clear?.();
    return cleared;
  }

  recordContactName(jid, name) {
    if (typeof jid !== 'string' || !jid.includes('@') || typeof name !== 'string') return;
    const clean = name.replace(/[\r\n]+/g, ' ').trim().slice(0, 80);
    const user = jidUser(jid);
    if (!clean || clean === user) return;
    this.jidNames.set(jid, clean);
    if (user) this.jidNames.set(user, clean);
    const linkedPhone = this.lidToPhone.get(jid);
    if (linkedPhone) {
      this.jidNames.set(linkedPhone, clean);
      const pnUser = jidUser(linkedPhone);
      if (pnUser) this.jidNames.set(pnUser, clean);
    }
    const linkedLid = this.phoneToLid.get(jid);
    if (linkedLid) {
      this.jidNames.set(linkedLid, clean);
      const lidUser = jidUser(linkedLid);
      if (lidUser) this.jidNames.set(lidUser, clean);
    }
  }

  lookupName(jid) {
    if (typeof jid !== 'string' || !jid) return '';
    return this.jidNames.get(jid)
      || this.jidNames.get(this.lidToPhone.get(jid) || '')
      || this.jidNames.get(this.phoneToLid.get(jid) || '')
      || this.jidNames.get(jidUser(jid))
      || '';
  }

  getContactName(jid) {
    return this.lookupName(jid);
  }

  rememberContacts(contacts = []) {
    for (const contact of contacts || []) {
      const lid = typeof contact?.lid === 'string' && contact.lid.endsWith('@lid') ? contact.lid : (typeof contact?.id === 'string' && contact.id.endsWith('@lid') ? contact.id : null);
      const rawPn = typeof contact?.phoneNumber === 'string' ? contact.phoneNumber : (typeof contact?.pn === 'string' ? contact.pn : (typeof contact?.id === 'string' && canonicalPhoneJid(contact.id) ? contact.id : null));
      const pn = rawPn ? canonicalPhoneJid(rawPn) : null;
      if (lid && pn) {
        this.rememberLidPhoneMapping(lid, pn);
      }
      const displayName = contact?.notify || contact?.name || contact?.verifiedName || contact?.pushName || '';
      if (lid && displayName) this.recordContactName(lid, displayName);
      if (pn && displayName) this.recordContactName(pn, displayName);
      if (typeof contact?.id === 'string' && displayName) this.recordContactName(contact.id, displayName);
    }
  }

  trackContactHydration(contacts = []) {
    const work = this.hydrateContactAliases(contacts);
    this.pendingContactHydrations.add(work);
    work.then(
      () => this.pendingContactHydrations.delete(work),
      () => this.pendingContactHydrations.delete(work)
    );
    return work;
  }

  async hydrateContactAliases(contacts = []) {
    const list = Array.isArray(contacts) ? contacts : [];
    this.rememberContacts(list);
    const pending = [];
    for (const contact of list) {
      const lid = typeof contact?.lid === 'string' && contact.lid.endsWith('@lid')
        ? contact.lid
        : (typeof contact?.id === 'string' && contact.id.endsWith('@lid') ? contact.id : null);
      const rawPhone = contact?.phoneNumber || contact?.pn || (typeof contact?.id === 'string' ? contact.id : null);
      const phone = canonicalPhoneJid(rawPhone);
      const lookupId = phone || lid;
      if (!lookupId || !this.sock?.findUserId) continue;
      pending.push(async () => {
        try {
          const identity = await this.sock.findUserId(lookupId);
          const resolvedPhone = canonicalPhoneJid(identity?.phoneNumber) || phone;
          const resolvedLid = typeof identity?.lid === 'string' && identity.lid.endsWith('@lid') ? identity.lid : lid;
          if (resolvedPhone && resolvedLid) {
            this.rememberLidPhoneMapping(resolvedLid, resolvedPhone);
            const displayName = contact?.notify || contact?.name || contact?.verifiedName || contact?.pushName || '';
            if (displayName) {
              this.recordContactName(resolvedPhone, displayName);
              this.recordContactName(resolvedLid, displayName);
            }
          }
        } catch {}
      });
    }
    for (let i = 0; i < pending.length; i += 40) {
      await Promise.all(pending.slice(i, i + 40).map(resolve => resolve()));
    }
  }

  rememberLidPhoneMapping(lid, phoneJid, { persist = true } = {}) {
    if (typeof lid !== 'string' || typeof phoneJid !== 'string') return false;
    const lidInfo = classifyJid(lid);
    const pnInfo = classifyJid(phoneJid);
    if (!lidInfo.valid || !pnInfo.valid) return false;
    if (!isLidLikeType(lidInfo.idType) || !isPnLikeType(pnInfo.idType)) return false;
    // Keep hosted and standard mappings strictly domain-qualified (never strip @hosted / @hosted.lid).
    const lidKey = lidInfo.canonicalJid;
    const phoneKey = pnInfo.server === 'c.us' ? `${pnInfo.user}@s.whatsapp.net` : pnInfo.canonicalJid;
    this.lidToPhone.set(lidKey, phoneKey);
    this.phoneToLid.set(phoneKey, lidKey);
    // Forward standard @lid <-> @s.whatsapp.net pairs to gitplog's native persistent store.
    if (persist && !lidInfo.isHosted && !pnInfo.isHosted && this.identityResolver?.hasNativeStore?.()) {
      this.identityResolver.storeMappings([{ lid: lidInfo.originalJid, pn: pnInfo.originalJid }]).catch(() => {});
    }
    return true;
  }

  async resolveIdentity(jid, options = {}) {
    return this.identityResolver.resolveIdentity(jid, options);
  }

  async resolvePhoneNumber(value, { groupJid = null } = {}) {
    if (typeof value !== 'string' || !value.trim()) return null;
    const raw = value.trim();
    const phoneJid = canonicalPhoneJid(raw);
    if (phoneJid) return jidUser(phoneJid);
    const barePhone = raw.replace(/^\+/, '').replace(/[\s().-]/g, '');
    if (/^[1-9]\d{7,14}$/.test(barePhone)) return barePhone;

    const directJid = raw.replace(/^@/, '');
    if (isLidLikeJid(directJid)) {
      const resolution = await this.identityResolver.resolveIdentity(directJid);
      const trusted = getTrustedPhoneNumber(resolution);
      if (trusted) {
        this.rememberLidPhoneMapping(directJid, resolution.pnJid, { persist: false });
        return trusted;
      }
      const resolved = await this.resolvePhoneJid(directJid, { groupJid });
      const number = canonicalPhoneJid(resolved);
      return number ? jidUser(number) : null; // Never mistake opaque LID digits for a phone number.
    }
    if (directJid.includes('@')) {
      const resolved = canonicalPhoneJid(directJid);
      return resolved ? jidUser(resolved) : null;
    }

    const groupMap = typeof groupJid === 'string' ? this.groupParticipants.get(groupJid) : null;
    const needle = directJid.replace(/^@/, '');
    const taggedDigits = needle.match(/^(\d{6,20})$/)?.[1];
    if (taggedDigits) {
      const matches = [...(groupMap?.values() || [])].filter(entry =>
        entry.user === taggedDigits
        || [entry.id, entry.lid, entry.pn, ...(entry.aliases || [])].some(alias => jidUser(alias) === taggedDigits)
      );
      const numbers = [...new Set(matches.map(entry => canonicalPhoneJid(entry.pn || this.lidToPhone.get(entry.id) || this.lidToPhone.get(entry.lid || '') || entry.id)).filter(Boolean).map(jidUser))];
      return numbers.length === 1 ? numbers[0] : null;
    }

    const normalized = this.normalizeName(needle);
    if (!normalized || !groupMap) return null;
    const matches = [...groupMap.values()].filter(entry => this.normalizeName(
      entry.name || [entry.id, ...(entry.aliases || [])].map(alias => this.lookupName(alias)).find(Boolean) || ''
    ) === normalized);
    const numbers = [...new Set(matches.map(entry => canonicalPhoneJid(entry.pn || this.lidToPhone.get(entry.id) || this.lidToPhone.get(entry.lid || '') || entry.id)).filter(Boolean).map(jidUser))];
    return numbers.length === 1 ? numbers[0] : null;
  }

  async resolvePhoneJid(jid, { groupJid = null } = {}) {
    if (typeof jid !== 'string' || !jid) return jid;
    const info = classifyJid(jid);
    if (!info.valid) return jid;
    if (isPnLikeType(info.idType)) return jid;
    if (!isLidLikeType(info.idType)) return jid;

    // 1. Primary: gitplog's native LID -> PN mapping store (cache + persistent store).
    try {
      const resolution = await this.identityResolver.resolveIdentity(info.originalJid);
      if (resolution.status === 'resolved' && resolution.pnJid) {
        this.rememberLidPhoneMapping(info.originalJid, resolution.pnJid, { persist: false });
        return resolution.pnJid;
      }
    } catch {}

    // 2. Ephemeral gateway view (only when already learned from verified events/metadata).
    const canonicalLid = info.canonicalJid;
    let cached = canonicalPhoneJid(this.lidToPhone.get(canonicalLid));
    if (cached) return cached;

    // 3. Group metadata can carry the trusted PN↔LID pair even when an inbound
    // message key omits participantAlt/participantPn and the signal cache is cold.
    if (typeof groupJid === 'string' && groupJid.endsWith('@g.us') && this.sock?.groupMetadata) {
      try {
        const metadata = this.getCachedGroupMetadata(groupJid) || await this.sock.groupMetadata(groupJid);
        if (metadata) this.rememberGroupMetadata(metadata);
      } catch {}
      cached = canonicalPhoneJid(this.lidToPhone.get(canonicalLid));
      if (cached) return cached;
    }

    // 4. Optional socket fallback (findUserId) — only persists verified standard pairs.
    try {
      const userId = await this.sock?.findUserId?.(info.originalJid);
      const resolvedPhone = canonicalPhoneJid(userId?.phoneNumber);
      if (resolvedPhone) {
        this.rememberLidPhoneMapping(info.originalJid, resolvedPhone, { persist: true });
        return resolvedPhone;
      }
    } catch {}
    // Never fabricate a phone number or strip the original LID/device/hosted domain.
    return info.originalJid;
  }

  rememberGroupMetadata(group) {
    const groupId = group?.id;
    if (typeof groupId !== 'string' || !groupId.endsWith('@g.us')) return;
    const prevMeta = this.groupMetadataCache.get(groupId)?.metadata || {};
    const mergedMeta = {
      ...prevMeta,
      ...group,
      ...(Array.isArray(group?.participants) ? { participants: group.participants } : (Array.isArray(prevMeta.participants) ? { participants: prevMeta.participants } : {}))
    };
    if (this.groupMetadataCache.has(groupId)) this.groupMetadataCache.delete(groupId);
    this.groupMetadataCache.set(groupId, { metadata: mergedMeta, cachedAt: Date.now() });
    while (this.groupMetadataCache.size > 500) {
      const oldest = this.groupMetadataCache.keys().next().value;
      if (oldest === undefined) break;
      this.groupMetadataCache.delete(oldest);
    }

    const map = this.groupParticipants.get(groupId) || new Map();
    for (const participant of group?.participants || []) {
      const aliases = participantIdentityJids(participant);
      if (!aliases.length) continue;
      const id = identityJid(participant?.id) || identityJid(participant?.jid) || aliases[0];
      const lid = aliases.find(isLidLikeJid) || this.phoneToLid.get(id) || null;
      const rawPn = participant?.phoneNumber || participant?.pn || aliases.find(isPnLikeJid);
      const pn = canonicalPhoneJid(rawPn) || this.lidToPhone.get(id) || null;
      if (lid && pn) this.rememberLidPhoneMapping(lid, pn);

      const matched = [...map.entries()].find(([, entry]) => {
        const known = [entry?.id, entry?.lid, entry?.pn, ...(entry?.aliases || [])].map(identityJid).filter(Boolean);
        return aliases.some(alias => known.includes(alias));
      });
      const mapKey = matched?.[0] || id;
      const previous = matched?.[1] || {};
      const mergedAliases = [...new Set([...(previous.aliases || []), ...aliases].map(identityJid).filter(Boolean))];
      const name = participant?.notify || participant?.name || participant?.verifiedName ||
        mergedAliases.map(alias => this.lookupName(alias)).find(Boolean) || '';
      if (name) for (const alias of mergedAliases) this.recordContactName(alias, name);
      map.set(mapKey, {
        ...previous,
        id: previous.id || id,
        aliases: mergedAliases,
        lid: lid || previous.lid || null,
        pn: pn || previous.pn || null,
        name: name || previous.name || '',
        admin: participant?.admin ?? previous.admin ?? null,
        user: jidUser(id)
      });
    }
    this.groupParticipants.set(groupId, map);
  }

  getCachedGroupMetadata(jid) {
    if (typeof jid !== 'string' || !jid.endsWith('@g.us')) return undefined;
    const entry = this.groupMetadataCache.get(jid);
    if (!entry) return undefined;
    if (Date.now() - entry.cachedAt > GROUP_METADATA_CACHE_TTL_MS) {
      this.groupMetadataCache.delete(jid);
      return undefined;
    }
    return entry.metadata;
  }

  applyGroupParticipantsUpdate({ id, author = null, authorPn = null, participants = [], action = '' } = {}) {
    if (typeof id !== 'string' || !id.endsWith('@g.us') || !Array.isArray(participants) || !participants.length) return;
    if (typeof author === 'string' && author.endsWith('@lid') && authorPn) {
      this.rememberLidPhoneMapping(author, authorPn);
    }
    const act = String(action || '').toLowerCase();
    const map = this.groupParticipants.get(id) || new Map();
    const cached = this.groupMetadataCache.get(id);
    const cachedParticipants = Array.isArray(cached?.metadata?.participants) ? [...cached.metadata.participants] : [];
    for (const rawParticipant of participants) {
      const obj = typeof rawParticipant === 'string' ? { id: rawParticipant } : (rawParticipant && typeof rawParticipant === 'object' ? rawParticipant : null);
      if (!obj) continue;
      const aliases = participantIdentityJids(obj);
      const pId = identityJid(obj.id || obj.jid || obj.lid || obj.phoneNumber || obj.pn) || aliases[0];
      if (!pId) continue;
      const lid = aliases.find(isLidLikeJid) || this.phoneToLid.get(pId) || null;
      const rawPn = obj.phoneNumber || obj.pn || aliases.find(isPnLikeJid);
      const pn = canonicalPhoneJid(rawPn) || this.lidToPhone.get(pId) || null;
      if (lid && pn) this.rememberLidPhoneMapping(lid, pn);
      const mergedAliases = [...new Set([...aliases, lid, pn].map(identityJid).filter(Boolean))];
      const matchedEntry = [...map.entries()].find(([, entry]) => {
        const known = [entry?.id, entry?.lid, entry?.pn, ...(entry?.aliases || [])].map(identityJid).filter(Boolean);
        return mergedAliases.some(alias => known.includes(alias));
      });
      const mapKey = matchedEntry?.[0] || pId;
      const cachedMatchIdx = cachedParticipants.findIndex(item => {
        const itemAliases = participantIdentityJids(item || {});
        return mergedAliases.some(alias => itemAliases.includes(alias));
      });

      if (act === 'remove' || act === 'leave') {
        map.delete(mapKey);
        if (cachedMatchIdx >= 0) cachedParticipants.splice(cachedMatchIdx, 1);
      } else if (['add', 'promote', 'demote', 'modify'].includes(act)) {
        const prev = matchedEntry?.[1] || map.get(mapKey) || {};
        const admin = act === 'promote' ? 'admin' : (act === 'demote' ? null : (obj.admin ?? prev.admin ?? null));
        const name = obj.notify || obj.name || obj.verifiedName || obj.pushName
          || prev.name
          || mergedAliases.map(alias => this.lookupName(alias)).find(Boolean)
          || '';
        if (name) {
          for (const alias of mergedAliases) this.recordContactName(alias, name);
        }
        const finalAliases = [...new Set([...(prev.aliases || []), ...mergedAliases].map(identityJid).filter(Boolean))];
        map.set(mapKey, {
          ...prev,
          id: prev.id || pId,
          aliases: finalAliases,
          lid: lid || prev.lid || null,
          pn: pn || prev.pn || null,
          name: name || prev.name || '',
          admin,
          user: jidUser(prev.id || pId)
        });
        const cachedNext = {
          ...(cachedMatchIdx >= 0 ? cachedParticipants[cachedMatchIdx] : {}),
          id: prev.id || pId,
          ...(lid ? { lid } : {}),
          ...(pn ? { phoneNumber: pn, pn } : {}),
          ...(name ? { notify: name } : {}),
          admin
        };
        if (cachedMatchIdx >= 0) cachedParticipants[cachedMatchIdx] = cachedNext;
        else cachedParticipants.push(cachedNext);
      }
    }
    this.groupParticipants.set(id, map);
    if (cached) {
      this.groupMetadataCache.set(id, {
        metadata: { ...cached.metadata, participants: cachedParticipants, size: cachedParticipants.length },
        cachedAt: Date.now()
      });
    }
  }

  async fetchGroupParticipants(jid) {
    if (!this.sock || this.status !== 'paired' || typeof jid !== 'string' || !jid.endsWith('@g.us')) return [];
    const existing = this.groupParticipants.get(jid);
    if (existing?.size) return [...existing.values()];
    try {
      const meta = await this.sock.groupMetadata(jid);
      if (meta) this.rememberGroupMetadata(meta);
    } catch {}
    return [...(this.groupParticipants.get(jid)?.values() || [])];
  }

  getChatParticipants(chatId) {
    const botUser = jidUser(this.sock?.user?.id || this.authState?.creds?.me?.id || '');
    const botLid = jidUser(
      this.sock?.user?.lid
      || this.authState?.creds?.me?.lid
      || (botUser ? this.phoneToLid.get(`${botUser}@s.whatsapp.net`) : '')
      || ''
    );
    const list = [...(this.groupParticipants.get(chatId)?.values() || [])];
    return list
      .filter(entry => {
        const u = jidUser(entry.id);
        return (!botUser || u !== botUser) && (!botLid || u !== botLid);
      })
      .map(entry => ({
        id: entry.id,
        user: entry.user || jidUser(entry.id),
        name: entry.name || this.lookupName(entry.id) || (entry.pn ? `+${jidUser(entry.pn)}` : ''),
        phoneNumber: canonicalPhoneJid(entry.pn || this.lidToPhone.get(entry.id) || this.lidToPhone.get(entry.lid || '') || entry.id)
          ? jidUser(canonicalPhoneJid(entry.pn || this.lidToPhone.get(entry.id) || this.lidToPhone.get(entry.lid || '') || entry.id)) : null,
        admin: entry.admin || null
      }));
  }

  getSelfIdentityJids() {
    const out = new Set();
    const rawId = identityJid(this.sock?.user?.id || this.authState?.creds?.me?.id || '');
    const rawLid = identityJid(this.sock?.user?.lid || this.authState?.creds?.me?.lid || '');
    if (rawId) {
      out.add(rawId);
      const mappedLid = this.phoneToLid.get(rawId);
      if (mappedLid) out.add(identityJid(mappedLid));
    }
    if (rawLid) {
      out.add(rawLid);
      const mappedPn = this.lidToPhone.get(rawLid);
      if (mappedPn) out.add(identityJid(mappedPn));
    }
    return [...out].filter(Boolean);
  }

  async getNativeMentionAllSupport() {
    if (typeof this.nativeMentionAllSupported === 'boolean') {
      return {
        supported: this.nativeMentionAllSupported,
        mechanism: this.nativeMentionAllSupported ? 'mentionAll' : null,
        wireField: this.nativeMentionAllSupported ? 'extendedTextMessage.contextInfo.nonJidMentions' : null
      };
    }
    if (!this._mentionAllProbePromise) {
      this._mentionAllProbePromise = probeNativeMentionAllSupport({
        generateWAMessageContentFn: this.generateWAMessageContentFn || generateWAMessageContent
      });
    }
    return this._mentionAllProbePromise;
  }

  async getGroupMentionCapabilities(jid, { refresh = false } = {}) {
    const isGroup = typeof jid === 'string' && jid.endsWith('@g.us');
    const support = await this.getNativeMentionAllSupport();
    if (!isGroup) {
      return {
        chatId: jid,
        isGroup: false,
        nativeMentionAll: support,
        eligibility: evaluateMentionAllEligibility({ chatId: jid, isGroup: false, nativeMentionAllSupported: support.supported })
      };
    }
    let meta = refresh ? undefined : this.getCachedGroupMetadata(jid);
    if ((!meta || !Array.isArray(meta.participants)) && this.sock?.groupMetadata && this.status === 'paired') {
      try {
        meta = await this.sock.groupMetadata(jid);
        if (meta) this.rememberGroupMetadata(meta);
      } catch {}
    }
    const selfJids = this.getSelfIdentityJids();
    const participants = Array.isArray(meta?.participants) && meta.participants.length
      ? meta.participants
      : [...(this.groupParticipants.get(jid)?.values() || [])];
    const groupSize = Math.max(Number(meta?.size || 0), participants.length);
    const selfEntry = participants.find(p => isSelfParticipant(p, selfJids)) || null;
    const selfIsAdmin = selfEntry ? isAdminRole(selfEntry.admin) : null;
    return {
      chatId: jid,
      isGroup: true,
      groupSize,
      threshold: MENTION_ALL_MEMBER_LIMIT,
      selfIsAdmin,
      nativeMentionAll: support,
      eligibility: evaluateMentionAllEligibility({
        chatId: jid,
        isGroup: true,
        participants,
        groupSize,
        selfIsAdmin,
        selfJids,
        nativeMentionAllSupported: support.supported
      })
    };
  }

  resolveMentions(jid, text, explicitMentions = [], {
    hidetag = false,
    mentionAll = false,
    allowMassIndividualFallback = false,
    nativeMentionAllSupported = true,
    strictGroupOnly = null
  } = {}) {
    const isGroup = typeof jid === 'string' && jid.endsWith('@g.us');
    const enforceGroupOnly = strictGroupOnly === null ? isGroup : Boolean(strictGroupOnly);
    const selfJids = this.getSelfIdentityJids();

    const groupParticipantList = [...(this.groupParticipants.get(jid)?.values() || [])];
    const cachedMeta = isGroup ? this.getCachedGroupMetadata(jid) : undefined;
    const metaParticipants = Array.isArray(cachedMeta?.participants) ? cachedMeta.participants : [];

    const normalizedExplicit = Array.isArray(explicitMentions)
      ? explicitMentions
      : (typeof explicitMentions === 'string' && explicitMentions.trim() ? [explicitMentions] : []);
    const wantsAll = Boolean(mentionAll) || normalizedExplicit.some(isMentionAllSentinel);
    const wantsAdmins = normalizedExplicit.some(m => ['@admins', 'admins', '@admin', 'admin'].includes(String(m || '').trim().toLowerCase()));
    const specificTargets = normalizedExplicit.filter(m => {
      const s = String(m || '').trim().toLowerCase();
      return s && !isMentionAllSentinel(s) && !['@admins', 'admins', '@admin', 'admin'].includes(s);
    });

    // Build authoritative candidate pool strictly from current group participants for @g.us chats.
    const pool = [];
    const seenIds = new Set();
    const addPoolEntry = (p, { preferLid = false } = {}) => {
      if (!p) return;
      const rawId = identityJid(p.id || p.jid || p.lid || p.phoneNumber || p.pn);
      if (!rawId) return;
      const aliases = participantIdentityJids(p);
      const lid = aliases.find(isLidLikeJid) || (p.lid ? identityJid(p.lid) : null) || this.phoneToLid.get(rawId) || null;
      const pn = canonicalPhoneJid(p.pn || p.phoneNumber || aliases.find(isPnLikeJid)) || this.lidToPhone.get(rawId) || null;
      const mergedAliases = [...new Set([...aliases, rawId, lid, pn].map(identityJid).filter(Boolean))];
      if (mergedAliases.some(a => seenIds.has(a))) return;
      for (const a of mergedAliases) seenIds.add(a);
      const pId = (preferLid && lid) ? lid : rawId;
      const names = new Set();
      if (p.name) names.add(p.name);
      if (p.notify) names.add(p.notify);
      if (p.verifiedName) names.add(p.verifiedName);
      for (const a of mergedAliases) {
        const looked = this.lookupName(a);
        if (looked) names.add(looked);
      }
      const nameList = [...names];
      pool.push({
        id: pId,
        jid: pId,
        lid: lid || null,
        pn: pn || null,
        aliases: mergedAliases,
        name: nameList[0] || '',
        contactAliases: nameList,
        admin: p.admin || null
      });
    };

    if (isGroup) {
      for (const p of groupParticipantList) addPoolEntry(p);
      if (pool.length === 0) {
        for (const p of metaParticipants) addPoolEntry(p);
      }
      // If group metadata has never been loaded for this chat yet, allow individual
      // contact resolution from observed jidNames (still strictly refusing @all without metadata).
      if (pool.length === 0 && !wantsAll) {
        for (const [knownJid, knownName] of this.jidNames.entries()) {
          if (knownJid.includes('@') && !knownJid.endsWith('@g.us')) {
            addPoolEntry({ id: knownJid, name: knownName }, { preferLid: true });
          }
        }
      }
    } else {
      for (const [knownJid, knownName] of this.jidNames.entries()) {
        if (knownJid.includes('@') && !knownJid.endsWith('@g.us')) {
          addPoolEntry({ id: knownJid, name: knownName }, { preferLid: true });
        }
      }
    }

    let wireText = String(text || '');
    const resolvedJids = new Set();
    const explicitlyResolved = new Set();
    let useNativeMentionAll = false;
    let outcome = MENTION_OUTCOMES.NONE;
    let eligibility = null;
    let warning = null;
    let ambiguous = [];
    let unresolved = [];
    let excludedNonMembers = [];

    if (wantsAll) {
      const groupSize = Math.max(Number(cachedMeta?.size || 0), pool.length);
      const selfEntry = pool.find(p => isSelfParticipant(p, selfJids)) || null;
      const selfIsAdmin = selfEntry ? isAdminRole(selfEntry.admin) : null;
      eligibility = evaluateMentionAllEligibility({
        chatId: jid,
        isGroup,
        participants: pool,
        groupSize,
        selfIsAdmin,
        selfJids,
        nativeMentionAllSupported: Boolean(nativeMentionAllSupported)
      });
      if (eligibility.allowed) {
        useNativeMentionAll = true;
        outcome = MENTION_OUTCOMES.ALL;
        if (!hidetag && !/(?:^|\s)@all\b/i.test(wireText)) {
          wireText = wireText.trim() ? `@all ${wireText.trim()}` : '@all';
        }
      } else if (allowMassIndividualFallback && isGroup && pool.length > 0) {
        for (const p of pool) {
          if (!isSelfParticipant(p, selfJids)) {
            resolvedJids.add(p.id);
            explicitlyResolved.add(p.id);
          }
        }
        outcome = resolvedJids.size > 1 ? MENTION_OUTCOMES.MULTIPLE : (resolvedJids.size === 1 ? MENTION_OUTCOMES.INDIVIDUAL : MENTION_OUTCOMES.NONE);
        warning = `${eligibility.reason} Used explicitly authorized individual mentions fallback.`;
      } else {
        outcome = MENTION_OUTCOMES.UNSUPPORTED;
        warning = eligibility.reason;
      }
    }

    if (wantsAdmins && isGroup) {
      for (const p of pool) {
        if (isAdminRole(p.admin) && !isSelfParticipant(p, selfJids)) {
          resolvedJids.add(p.id);
          explicitlyResolved.add(p.id);
        }
      }
    }

    if (specificTargets.length > 0) {
      const targetInfo = resolveParticipantCandidates(specificTargets, pool, {
        strictGroupOnly: enforceGroupOnly,
        selfJids
      });
      ambiguous = targetInfo.ambiguous;
      unresolved = targetInfo.unresolved;
      excludedNonMembers = targetInfo.excludedNonMembers;
      for (const hit of targetInfo.resolved) {
        resolvedJids.add(hit.primaryJid);
        explicitlyResolved.add(hit.primaryJid);
      }
    }

    // Match inline @DisplayName tokens (longest first), skipping ambiguous duplicate names.
    const nameMap = new Map();
    for (const p of pool) {
      if (isSelfParticipant(p, selfJids)) continue;
      for (const name of p.contactAliases || []) {
        if (!name || name.length < 2) continue;
        const key = this.normalizeName(name);
        if (!key) continue;
        const list = nameMap.get(key) || [];
        if (!list.some(item => item.id === p.id)) list.push({ name, id: p.id, user: jidUser(p.id) });
        nameMap.set(key, list);
      }
    }
    const uniqueNamePairs = [];
    for (const [normKey, entries] of nameMap.entries()) {
      if (entries.length === 1) uniqueNamePairs.push({ ...entries[0], normKey });
    }
    uniqueNamePairs.sort((a, b) => b.name.length - a.name.length);
    for (const pair of uniqueNamePairs) {
      const pattern = new RegExp(`(^|[\\s([{"'])@${escapeRegex(pair.name)}(?=$|[\\s.,!?;:)"'\\]])`, 'gi');
      if (pattern.test(wireText)) {
        resolvedJids.add(pair.id);
        wireText = wireText.replace(pattern, `$1@${pair.user}`);
      }
    }

    // Match explicit @<digits> handles strictly against known eligible pool entries.
    for (const match of wireText.matchAll(/(?:^|[\s([{"'])@(\d{6,20})(?=$|[\s.,!?;:)"'\]])/g)) {
      const digits = match[1];
      const matches = pool.filter(p => !isSelfParticipant(p, selfJids) && (
        jidUser(p.id) === digits
        || (p.pn && jidUser(p.pn) === digits)
        || (p.lid && jidUser(p.lid) === digits)
      ));
      if (matches.length === 1) {
        resolvedJids.add(matches[0].id);
      }
    }

    // If caller supplied explicit mentions without @tags in the message body, prepend native @user handles unless hidetag is requested.
    if (!hidetag && explicitlyResolved.size > 0) {
      const missingTags = [];
      for (const targetJid of explicitlyResolved) {
        const user = jidUser(targetJid);
        if (user && !new RegExp(`@${escapeRegex(user)}\\b`).test(wireText)) {
          missingTags.push(`@${user}`);
        }
      }
      if (missingTags.length > 0) {
        wireText = wireText.trim() ? `${missingTags.join(' ')} ${wireText}` : missingTags.join(' ');
      }
    }

    if (outcome !== MENTION_OUTCOMES.ALL && outcome !== MENTION_OUTCOMES.UNSUPPORTED) {
      if (ambiguous.length > 0) outcome = MENTION_OUTCOMES.CLARIFY;
      else if (resolvedJids.size > 1) outcome = MENTION_OUTCOMES.MULTIPLE;
      else if (resolvedJids.size === 1) outcome = MENTION_OUTCOMES.INDIVIDUAL;
      else outcome = MENTION_OUTCOMES.NONE;
    }

    return {
      wireText,
      mentions: [...resolvedJids],
      mentionAll: useNativeMentionAll,
      outcome,
      ambiguous,
      unresolved,
      excludedNonMembers,
      eligibility,
      warning
    };
  }

  async connect() {
    if (this.stopped) return this.state(); if (this.connecting) return this.connecting;
    const existingOwner = ACTIVE_AUTH_DIR_OWNERS.get(this.authDir);
    if (existingOwner && existingOwner !== this && existingOwner.sock && !existingOwner.stopped) {
      throw Object.assign(
        new Error('Another active BaileysGateway instance already owns this WhatsApp auth directory. Reuse the existing socket instance.'),
        { code: 'SOCKET_OWNERSHIP_CONFLICT' }
      );
    }
    ACTIVE_AUTH_DIR_OWNERS.set(this.authDir, this);
    this.connecting = (async () => {
      await mkdir(this.authDir, { recursive: true, mode: 0o700 });
      await chmod(this.authDir, 0o700).catch(() => {});
      if (!this.authState || !this.saveCreds) {
        const auth = await this.authStateLoader(this.authDir);
        this.authState = auth.state;
        this.saveCreds = auth.saveCreds;
      }
      if (this.stopped) return this.state();
      const previous = this.sock;
      if (previous) {
        this.sock = null;
        try { previous.end?.(); } catch {}
      }
      if (this.socketFactory === makeWASocket && this.versionFetcher && process.env.EMMA_WA_UPDATE_ON_BOOT !== '0') {
        await this.refreshWaVersion();
        if (this.stopped) return this.state();
      }
      const socketAuth = this.authState?.keys
        && typeof this.authState.keys.get === 'function'
        && typeof this.authState.keys.set === 'function'
        ? { ...this.authState, keys: makeCacheableSignalKeyStore(this.authState.keys, this.logger) }
        : this.authState;
      const socketConfig = {
        auth: socketAuth,
        ...(this.waVersion ? { version: this.waVersion } : {}),
        markOnlineOnConnect: false,
        syncFullHistory: false,
        shouldSyncHistoryMessage: ({ syncType } = {}) => syncType !== 2 && syncType !== 1,
        printQRInTerminal: false,
        browser: this.browser,
        connectTimeoutMs: 30_000,
        keepAliveIntervalMs: 30_000,
        msgRetryCounterCache: this.msgRetryCounterCache,
        cachedGroupMetadata: async jid => this.getCachedGroupMetadata(jid),
        getMessage: async key => this.getStoredMessageContent(key),
        ...(this.logger ? { logger: this.logger } : {})
      };
      if (this.preferIPv4 && this.socketFactory === makeWASocket) {
        socketConfig.agent = new https.Agent({ family: 4 });
      }
      const sock = this.socketFactory(socketConfig);
      this.sock = sock;
      if (sock && typeof sock.on === 'function') {
        sock.on('error', err => {
          if (sock === this.sock) {
            if (isNetworkConnectError(err)) this.preferIPv4 = true;
            this.lastErrorCode = extractErrorCode(err) || 'SOCKET_ERROR';
            this.logger?.error?.({ errorCode: this.lastErrorCode, message: err?.message }, 'Socket error encountered');
          }
        });
      }
      if (sock?.ws && typeof sock.ws.on === 'function') {
        sock.ws.on('error', err => {
          if (sock === this.sock) {
            if (isNetworkConnectError(err)) this.preferIPv4 = true;
            this.lastErrorCode = extractErrorCode(err) || 'WEBSOCKET_ERROR';
            this.logger?.error?.({ errorCode: this.lastErrorCode, message: err?.message }, 'WebSocket error encountered');
          }
        });
      }
      sock.ev.on('creds.update', (...args) => {
        if (sock === this.sock) {
          const save = Promise.resolve(this.saveCreds?.(...args)).catch(error => {
            this.logger?.error?.({ errorCode: error?.code || 'CREDS_SAVE_FAILED', message: error?.message }, 'Failed to persist WhatsApp credentials');
          });
          this.pendingCredSaves.add(save);
          save.finally(() => this.pendingCredSaves.delete(save)).catch(() => {});
        }
      });
      sock.ev.on('contacts.upsert', contacts => { if (sock === this.sock) return this.trackContactHydration(contacts); });
      sock.ev.on('contacts.update', contacts => { if (sock === this.sock) return this.trackContactHydration(contacts); });
      sock.ev.on('lid-mapping.update', mapping => {
        if (sock !== this.sock || !mapping) return;
        const items = Array.isArray(mapping) ? mapping : [mapping];
        const pairs = [];
        for (const item of items) {
          if (item?.lid && item?.pn) {
            this.rememberLidPhoneMapping(item.lid, item.pn, { persist: false });
            pairs.push({ lid: item.lid, pn: item.pn });
          }
        }
        if (pairs.length > 0) {
          this.identityResolver.storeMappings(pairs).catch(() => {});
        }
      });
      sock.ev.on('messaging-history.set', history => { if (sock === this.sock) return this.handleHistorySyncPayload(history, { trigger: 'socket_history_set' }); });
      sock.ev.on('groups.upsert', groups => { if (sock === this.sock && Array.isArray(groups)) groups.forEach(group => this.rememberGroupMetadata(group)); });
      sock.ev.on('groups.update', groups => { if (sock === this.sock && Array.isArray(groups)) groups.forEach(group => this.rememberGroupMetadata(group)); });
      sock.ev.on('group-participants.update', event => { if (sock === this.sock) this.applyGroupParticipantsUpdate(event); });
      sock.ev.on('connection.update', update => { if (sock === this.sock) this.handleConnection(update); });
      sock.ev.on('messages.upsert', event => { if (sock === this.sock) return this.handleMessages(event); });
      for (const eventName of ALL_WHATSAPP_INBOUND_EVENTS) {
        sock.ev.on(eventName, payload => {
          if (sock === this.sock) return this.handleInboundSocketEvent(eventName, payload);
        });
      }
      // Universal raw event ingress: intercept sock.ev.emit so unknown/future Baileys events
      // reach EMMA's programmable modules verbatim (never expose creds.update auth payloads).
      if (sock?.ev && typeof sock.ev.emit === 'function' && !sock.ev.__emmaUniversalTap) {
        const originalEmit = sock.ev.emit.bind(sock.ev);
        const adapterRef = this;
        sock.ev.emit = function emmaUniversalEmit(eventName, ...args) {
          const emitted = originalEmit(eventName, ...args);
          if (sock === adapterRef.sock && typeof eventName === 'string') {
            adapterRef.observedEventNames.add(eventName);
            if (eventName !== 'creds.update' && adapterRef.rawEventListeners.size > 0) {
              adapterRef.emitRawSocketEvent(eventName, args[0], args.slice(1));
            }
          }
          return emitted;
        };
        Object.defineProperty(sock.ev, '__emmaUniversalTap', { value: true, enumerable: false });
      }
      this.status = this.pendingPairing ? 'pairing' : 'reconnecting';
      return this.state();
    })().finally(() => { this.connecting = null; });
    return this.connecting;
  }

  rememberRecentEventKey(key, ttlMs = 15_000) {
    if (!key || typeof key !== 'string') return false;
    const now = Date.now();
    for (const [k, exp] of this.recentEventKeys.entries()) {
      if (exp <= now) this.recentEventKeys.delete(k);
    }
    const existingExp = this.recentEventKeys.get(key);
    if (existingExp && existingExp > now) return false;
    this.recentEventKeys.set(key, now + ttlMs);
    while (this.recentEventKeys.size > 500) {
      const oldest = this.recentEventKeys.keys().next().value;
      if (oldest === undefined) break;
      this.recentEventKeys.delete(oldest);
    }
    return true;
  }

  hasRecentEventKey(key) {
    if (!key || typeof key !== 'string') return false;
    const exp = this.recentEventKeys.get(key);
    if (!exp) return false;
    if (exp <= Date.now()) {
      this.recentEventKeys.delete(key);
      return false;
    }
    return true;
  }

  isSelfUser(candidate) {
    if (!candidate || typeof candidate !== 'string') return false;
    const botUser = jidUser(this.sock?.user?.id || this.authState?.creds?.me?.id || '');
    const botLid = jidUser(this.sock?.user?.lid || this.authState?.creds?.me?.lid || '');
    const u = jidUser(candidate);
    return Boolean(u && ((botUser && u === botUser) || (botLid && u === botLid)));
  }

  async resolveEventParticipant(rawParticipant, { groupJid = null } = {}) {
    const obj = typeof rawParticipant === 'string'
      ? { id: rawParticipant }
      : (rawParticipant && typeof rawParticipant === 'object' ? rawParticipant : null);
    if (!obj) return null;
    const rawPrimary = obj.id || obj.jid || obj.phoneNumber || obj.pn || obj.lid || null;
    const aliases = participantIdentityJids(obj);
    const primary = identityJid(rawPrimary) || aliases[0];
    if (!primary) return null;
    const primaryInfo = classifyJid(rawPrimary || primary);
    const lid = aliases.find(isLidLikeJid) || this.phoneToLid.get(primary) || null;
    const explicitPn = canonicalPhoneJid(obj.phoneNumber || obj.pn || aliases.find(isPnLikeJid));
    let identityResolution = primaryInfo.valid
      ? {
          originalJid: primaryInfo.originalJid,
          resolvedJid: explicitPn || null,
          idType: primaryInfo.idType,
          resolvedIdType: explicitPn ? classifyJid(explicitPn).idType : null,
          pnJid: explicitPn || (isPnLikeType(primaryInfo.idType) ? primaryInfo.originalJid : null),
          lidJid: lid || (isLidLikeType(primaryInfo.idType) ? primaryInfo.originalJid : null),
          isHosted: primaryInfo.isHosted,
          isDeviceSpecific: primaryInfo.isDeviceSpecific,
          status: explicitPn ? 'resolved' : (isPnLikeType(primaryInfo.idType) ? 'resolved' : 'unresolved'),
          source: explicitPn ? 'event' : 'input',
          error: null
        }
      : {
          originalJid: rawPrimary,
          resolvedJid: null,
          idType: 'invalid',
          resolvedIdType: null,
          pnJid: null,
          lidJid: null,
          isHosted: false,
          isDeviceSpecific: false,
          status: 'invalid',
          source: 'none',
          error: null
        };
    let resolvedJid = explicitPn;
    if (!resolvedJid && isLidLikeJid(rawPrimary || primary)) {
      const lookup = await this.identityResolver.resolveIdentity(rawPrimary || primary);
      if (lookup.status === 'resolved' && lookup.pnJid) {
        resolvedJid = lookup.pnJid;
        identityResolution = lookup;
      } else {
        const fallback = await this.resolvePhoneJid(rawPrimary || primary, { groupJid });
        const fallbackPn = canonicalPhoneJid(fallback);
        if (fallbackPn) {
          resolvedJid = fallbackPn;
          identityResolution = {
            ...lookup,
            resolvedJid: fallbackPn,
            resolvedIdType: classifyJid(fallbackPn).idType,
            pnJid: fallbackPn,
            status: 'resolved',
            source: 'group_metadata'
          };
        } else {
          identityResolution = lookup;
        }
      }
    }
    const effectiveJid = resolvedJid || primary;
    if (lid && canonicalPhoneJid(effectiveJid)) this.rememberLidPhoneMapping(lid, effectiveJid, { persist: true });
    const pn = canonicalPhoneJid(effectiveJid) || canonicalPhoneJid(this.lidToPhone.get(lid || '') || '');
    const phoneNumber = pn ? getTrustedPhoneNumber(pn) : null;
    const name = obj.notify || obj.name || obj.verifiedName || obj.pushName
      || [primary, lid, pn, ...aliases].map(a => this.lookupName(a)).find(Boolean)
      || (phoneNumber ? `+${phoneNumber}` : '');
    if (name && name !== `+${phoneNumber}`) {
      for (const a of [primary, lid, pn, ...aliases].filter(Boolean)) this.recordContactName(a, name);
    }
    const isSelf = this.isSelfUser(primary) || (lid ? this.isSelfUser(lid) : false) || (pn ? this.isSelfUser(pn) : false);
    return {
      jid: pn || primary,
      rawJid: rawPrimary || primary,
      ...(lid ? { lid } : {}),
      ...(phoneNumber ? { phoneNumber } : {}),
      identityResolution,
      name: name || (isSelf ? 'EMMA' : ''),
      ...(obj.admin ? { admin: obj.admin } : {}),
      isSelf
    };
  }

  async resolveGroupSubject(chatId) {
    if (typeof chatId !== 'string' || !chatId.endsWith('@g.us')) return '';
    const cached = this.getCachedGroupMetadata(chatId);
    if (cached?.subject) return cached.subject;
    if (this.sock?.groupMetadata && this.status === 'paired') {
      try {
        const meta = await this.sock.groupMetadata(chatId);
        if (meta) {
          this.rememberGroupMetadata(meta);
          if (meta.subject) return meta.subject;
        }
      } catch {}
    }
    return '';
  }

  async normalizeSocketEvent(eventName, rawPayload, options = {}) {
    const timestamp = new Date().toISOString();
    const safeEventId = `${eventName}:${Date.now()}:${randomUUID().slice(0, 8)}`;

    if (eventName === 'creds.update') {
      const keys = rawPayload && typeof rawPayload === 'object' ? Object.keys(rawPayload).filter(k => !/key|secret|noise|identity|signed/i.test(k)) : [];
      return {
        eventId: safeEventId,
        direction: 'inbound',
        event: eventName,
        socketEvent: eventName,
        eventCategory: 'credentials',
        protocolType: 'creds.update',
        chatType: 'system',
        chatId: null,
        isGroup: false,
        actorJid: null,
        actorNumber: null,
        actorName: '',
        senderJid: null,
        messageId: null,
        participants: [],
        action: 'creds_update',
        subject: '',
        summary: 'WhatsApp credentials updated locally (secret material redacted).',
        timestamp,
        actionable: false,
        fromSelf: true,
        data: { updatedFields: keys }
      };
    }

    if (eventName === 'connection.update') {
      const sanitized = sanitizeSocketResult(rawPayload || {});
      if (sanitized && typeof sanitized === 'object' && 'qr' in sanitized) sanitized.qr = '[REDACTED]';
      const connAction = rawPayload?.connection || (rawPayload?.qr ? 'qr' : 'update');
      return {
        eventId: safeEventId,
        direction: 'inbound',
        event: eventName,
        socketEvent: eventName,
        eventCategory: 'connection',
        protocolType: `connection.${connAction}`,
        chatType: 'system',
        chatId: null,
        isGroup: false,
        actorJid: null,
        actorNumber: null,
        actorName: '',
        senderJid: null,
        messageId: null,
        participants: [],
        action: connAction,
        subject: '',
        summary: `Connection update: ${rawPayload?.connection || (rawPayload?.qr ? 'pairing_code_ready' : 'status')}`,
        timestamp,
        actionable: false,
        fromSelf: true,
        data: sanitized
      };
    }

    if (eventName === 'messaging-history.set') {
      return {
        eventId: safeEventId,
        direction: 'inbound',
        event: eventName,
        socketEvent: eventName,
        eventCategory: 'history',
        protocolType: 'messaging-history.set',
        chatType: 'system',
        chatId: null,
        isGroup: false,
        actorJid: null,
        actorNumber: null,
        actorName: '',
        senderJid: null,
        messageId: null,
        participants: [],
        action: 'history_sync',
        subject: '',
        summary: `History sync batch (${rawPayload?.chats?.length || 0} chats, ${rawPayload?.contacts?.length || 0} contacts, ${rawPayload?.messages?.length || 0} messages)`,
        timestamp,
        actionable: false,
        fromSelf: false,
        data: {
          chats: rawPayload?.chats?.length || 0,
          contacts: rawPayload?.contacts?.length || 0,
          messages: rawPayload?.messages?.length || 0,
          syncType: rawPayload?.syncType ?? null,
          isLatest: Boolean(rawPayload?.isLatest)
        }
      };
    }

    if (this.pendingContactHydrations.size) {
      await Promise.allSettled([...this.pendingContactHydrations]);
    }

    if (eventName === 'group-participants.update') {
      const chatId = rawPayload?.id || null;
      const action = String(rawPayload?.action || 'update').toLowerCase();
      const rawAuthor = rawPayload?.authorPn || rawPayload?.author || null;
      const rawParticipantList = Array.isArray(rawPayload?.participants) ? rawPayload.participants : [];
      const [actorResolved, resolvedParticipants, subject] = await Promise.all([
        rawAuthor
          ? this.resolveEventParticipant(
              { id: rawPayload?.author || rawAuthor, phoneNumber: rawPayload?.authorPn },
              { groupJid: chatId }
            )
          : Promise.resolve(null),
        Promise.all(rawParticipantList.map(rawItem => this.resolveEventParticipant(rawItem, { groupJid: chatId }))),
        this.resolveGroupSubject(chatId)
      ]);
      const participants = resolvedParticipants.filter(Boolean);
      const actorIsSelf = Boolean(actorResolved?.isSelf);
      const allSelf = participants.length > 0 && participants.every(p => p.isSelf);
      const fromSelf = (actorIsSelf && (participants.length === 0 || allSelf || ['add', 'remove', 'promote', 'demote'].includes(action)))
        || (['remove', 'leave'].includes(action) && allSelf);
      const namesList = participants.map(p => p.name || (p.phoneNumber ? `+${p.phoneNumber}` : 'someone')).join(', ');
      const actorLabel = actorResolved?.name || (actorResolved?.phoneNumber ? `+${actorResolved.phoneNumber}` : '');
      const groupLabel = subject || 'this group';
      const verbMap = {
        add: 'joined',
        remove: 'was removed from',
        leave: 'left',
        promote: 'was promoted to admin in',
        demote: 'was demoted from admin in',
        modify: 'updated profile in'
      };
      const summary = `${namesList || 'A member'} ${verbMap[action] || `(${action}) in`} ${groupLabel}${actorLabel && action !== 'leave' ? ` (by ${actorLabel})` : ''}`.trim();
      const dedupeSig = chatId && participants.length
        ? `gp:${chatId}:${action}:${participants.map(p => p.phoneNumber || jidUser(p.jid)).filter(Boolean).sort().join(',')}`
        : null;
      if (dedupeSig) this.rememberRecentEventKey(dedupeSig, 15_000);
      const actionable = !fromSelf && ['add', 'remove', 'leave', 'promote', 'demote'].includes(action) && Boolean(chatId);
      const eventId = `gp:${chatId || 'unknown'}:${action}:${participants.map(p => jidUser(p.jid)).join(',') || randomUUID().slice(0, 6)}:${Math.floor(Date.now() / 5000)}`;
      return {
        eventId,
        direction: 'inbound',
        event: eventName,
        socketEvent: eventName,
        eventCategory: 'group_participants',
        protocolType: `group-participants.${action}`,
        chatType: chatCategoryFromJid(chatId),
        chatId,
        isGroup: Boolean(chatId?.endsWith('@g.us')),
        actorJid: actorResolved?.jid || rawAuthor || null,
        actorNumber: actorResolved?.phoneNumber || null,
        actorName: actorResolved?.name || '',
        senderJid: actorResolved?.jid || participants[0]?.jid || null,
        messageId: null,
        participants,
        action,
        subject,
        summary,
        timestamp,
        actionable,
        fromSelf,
        data: sanitizeSocketResult({ id: chatId, author: actorResolved?.jid || rawPayload?.author || null, action, subject, participants })
      };
    }

    if (eventName === 'group.join-request') {
      const chatId = rawPayload?.id || null;
      const action = String(rawPayload?.action || 'created').toLowerCase();
      const requesterRaw = rawPayload?.participantPn || rawPayload?.participant || null;
      const requester = requesterRaw ? await this.resolveEventParticipant(
        { id: rawPayload?.participant || requesterRaw, phoneNumber: rawPayload?.participantPn },
        { groupJid: chatId }
      ) : null;
      const author = rawPayload?.author ? await this.resolveEventParticipant(
        { id: rawPayload.author, phoneNumber: rawPayload.authorPn },
        { groupJid: chatId }
      ) : null;
      const subject = await this.resolveGroupSubject(chatId);
      const fromSelf = Boolean(author?.isSelf || requester?.isSelf);
      const reqLabel = requester?.name || (requester?.phoneNumber ? `+${requester.phoneNumber}` : 'someone');
      const summary = `${reqLabel} join request (${action}) in ${subject || 'this group'}${rawPayload?.method ? ` via ${rawPayload.method}` : ''}`;
      return {
        eventId: `gjr:${chatId || 'unknown'}:${jidUser(requester?.jid || '') || randomUUID().slice(0, 6)}:${action}:${Math.floor(Date.now() / 5000)}`,
        direction: 'inbound',
        event: eventName,
        socketEvent: eventName,
        eventCategory: 'group_join_request',
        protocolType: `group.join-request.${action}`,
        chatType: chatCategoryFromJid(chatId),
        chatId,
        isGroup: Boolean(chatId?.endsWith('@g.us')),
        actorJid: author?.jid || requester?.jid || null,
        actorNumber: author?.phoneNumber || requester?.phoneNumber || null,
        actorName: author?.name || requester?.name || '',
        senderJid: requester?.jid || author?.jid || null,
        messageId: null,
        participants: requester ? [requester] : [],
        action,
        subject,
        summary,
        timestamp,
        actionable: !fromSelf && Boolean(chatId) && action === 'created',
        fromSelf,
        data: sanitizeSocketResult(rawPayload)
      };
    }

    if (eventName === 'groups.upsert' || eventName === 'groups.update') {
      const list = Array.isArray(rawPayload) ? rawPayload : (rawPayload ? [rawPayload] : []);
      const first = list[0] || {};
      const chatId = first.id || null;
      const subject = first.subject || await this.resolveGroupSubject(chatId);
      const author = first.author || first.subjectOwner || first.owner || null;
      const actor = author ? await this.resolveEventParticipant({ id: author, phoneNumber: first.authorPn || first.subjectOwnerPn || first.ownerPn }, { groupJid: chatId }) : null;
      const fromSelf = Boolean(actor?.isSelf);
      const changedKeys = Object.keys(first).filter(k => !['id', 'author', 'authorPn'].includes(k));
      const action = eventName === 'groups.upsert' ? 'upsert' : (changedKeys[0] || 'update');
      const summary = eventName === 'groups.upsert'
        ? `Joined or discovered group "${subject || chatId || 'group'}" (${first.participants?.length || 0} members)`
        : `Group "${subject || chatId || 'group'}" updated (${changedKeys.join(', ') || 'metadata'})`;
      return {
        eventId: `${eventName}:${chatId || 'multi'}:${changedKeys.join(',') || 'meta'}:${Math.floor(Date.now() / 5000)}`,
        direction: 'inbound',
        event: eventName,
        socketEvent: eventName,
        eventCategory: 'group_metadata',
        protocolType: `${eventName}.${action}`,
        chatType: chatCategoryFromJid(chatId),
        chatId,
        isGroup: Boolean(chatId?.endsWith('@g.us')),
        actorJid: actor?.jid || null,
        actorNumber: actor?.phoneNumber || null,
        actorName: actor?.name || '',
        senderJid: actor?.jid || null,
        messageId: null,
        participants: [],
        action,
        subject,
        summary,
        timestamp,
        actionable: !fromSelf && Boolean(chatId) && (eventName === 'groups.upsert' || changedKeys.some(k => ['subject', 'desc', 'announce', 'restrict', 'memberAddMode', 'joinApprovalMode'].includes(k))),
        fromSelf,
        data: sanitizeSocketResult(list.length <= 5 ? { changedFields: changedKeys, updates: list } : { changedFields: changedKeys, count: list.length, ids: list.map(g => g?.id).filter(Boolean) })
      };
    }

    if (eventName === 'call') {
      const calls = Array.isArray(rawPayload) ? rawPayload : (rawPayload ? [rawPayload] : []);
      const first = calls[0] || {};
      const rawChat = first.groupJid || first.chatId || first.from || null;
      const chatId = rawChat?.endsWith('@lid') ? await this.resolvePhoneJid(rawChat) : rawChat;
      const caller = first.from ? await this.resolveEventParticipant(
        { id: first.from, phoneNumber: first.callerPn },
        { groupJid: chatId?.endsWith('@g.us') ? chatId : null }
      ) : null;
      const fromSelf = Boolean(caller?.isSelf);
      const status = String(first.status || 'offer').toLowerCase();
      const callerLabel = caller?.name || (caller?.phoneNumber ? `+${caller.phoneNumber}` : 'someone');
      const callKind = first.isVideo ? 'video' : 'voice';
      const summary = `${first.isGroup ? 'Group ' : ''}${callKind} call (${status}) from ${callerLabel}`;
      return {
        eventId: `call:${first.id || randomUUID().slice(0, 8)}:${status}`,
        direction: 'inbound',
        event: eventName,
        socketEvent: eventName,
        eventCategory: 'call',
        protocolType: `call.${callKind}.${status}`,
        chatType: chatCategoryFromJid(chatId),
        chatId,
        isGroup: Boolean(first.isGroup || chatId?.endsWith('@g.us')),
        actorJid: caller?.jid || null,
        actorNumber: caller?.phoneNumber || null,
        actorName: caller?.name || '',
        senderJid: caller?.jid || null,
        messageId: first.id || null,
        participants: caller ? [caller] : [],
        action: status,
        subject: first.groupJid ? await this.resolveGroupSubject(first.groupJid) : '',
        summary,
        timestamp,
        actionable: !fromSelf && Boolean(chatId) && ['offer', 'timeout'].includes(status),
        fromSelf,
        data: sanitizeSocketResult({ callId: first.id || null, status, isVideo: Boolean(first.isVideo), isGroup: Boolean(first.isGroup), calls })
      };
    }

    if (eventName === 'messages.reaction') {
      const items = Array.isArray(rawPayload) ? rawPayload : (rawPayload ? [rawPayload] : []);
      const first = items[0] || {};
      const key = first.key || {};
      const rawChat = key.remoteJid || null;
      const chatId = rawChat?.endsWith('@lid') ? (canonicalPhoneJid(key.remoteJidAlt) || await this.resolvePhoneJid(rawChat)) : rawChat;
      const reactionKey = first.reaction?.key || {};
      const rawReactor = reactionKey.participant || reactionKey.participantAlt || key.participant || rawChat;
      const reactor = rawReactor ? await this.resolveEventParticipant({ id: rawReactor }, { groupJid: chatId?.endsWith('@g.us') ? chatId : null }) : null;
      const fromSelf = Boolean(reactionKey.fromMe || key.fromMe || reactor?.isSelf);
      const emoji = first.reaction?.text || '';
      const summary = emoji
        ? `${reactor?.name || 'Someone'} reacted ${emoji} to a message`
        : `${reactor?.name || 'Someone'} removed a reaction`;
      return {
        eventId: `react:${chatId || 'unknown'}:${key.id || 'msg'}:${jidUser(reactor?.jid || '') || 'u'}:${emoji || 'clear'}:${Math.floor(Date.now() / 2000)}`,
        direction: 'inbound',
        event: eventName,
        socketEvent: eventName,
        eventCategory: 'reaction',
        protocolType: 'reactionMessage',
        chatType: chatCategoryFromJid(chatId),
        chatId,
        isGroup: Boolean(chatId?.endsWith('@g.us')),
        actorJid: reactor?.jid || null,
        actorNumber: reactor?.phoneNumber || null,
        actorName: reactor?.name || '',
        senderJid: reactor?.jid || null,
        messageId: key.id || null,
        participants: reactor ? [reactor] : [],
        action: emoji ? 'react' : 'unreact',
        subject: await this.resolveGroupSubject(chatId),
        summary,
        timestamp,
        actionable: !fromSelf && Boolean(chatId) && Boolean(emoji),
        fromSelf,
        data: sanitizeSocketResult({ targetMessageId: key.id || null, emoji, items })
      };
    }

    if (eventName === 'poll.vote') {
      const items = Array.isArray(rawPayload) ? rawPayload : (rawPayload ? [rawPayload] : []);
      const first = items[0] || {};
      const key = first.pollCreationMessageKey || first.key || {};
      const rawChat = key.remoteJid || null;
      const chatId = rawChat?.endsWith('@lid')
        ? (canonicalPhoneJid(key.remoteJidAlt) || await this.resolvePhoneJid(rawChat))
        : rawChat;
      const pollId = key.id || null;
      const voterRaw = first.voterJid || first.voter || first.participant || first.pollUpdateMessageKey?.participant || first.pollUpdateMessageKey?.remoteJid || chatId;
      const voter = voterRaw ? await this.resolveEventParticipant({ id: voterRaw }, { groupJid: chatId?.endsWith('@g.us') ? chatId : null }) : null;
      const fromSelf = Boolean(first.pollUpdateMessageKey?.fromMe || voter?.isSelf);
      if (!options?.skipPollApply) {
        this.applyInboundPollUpdates(eventName, items);
      }
      const pollRec = pollId ? (this.pollVotes.get(pollId) || null) : null;
      const selectedOptions = this.resolvePollOptionNamesFromUpdate(pollRec, first);
      const selectedOptionHashes = Array.isArray(first.selectedOptionHashes)
        ? first.selectedOptionHashes.map(h => (Buffer.isBuffer(h) || h instanceof Uint8Array ? Buffer.from(h).toString('hex') : String(h)))
        : [];
      const unselectedOptions = Array.isArray(first.unselectedOptions) ? first.unselectedOptions : [];
      const tally = pollRec ? this.computePollTally(pollRec) : null;
      const isChannel = Boolean(chatId?.endsWith('@newsletter'));
      return {
        eventId: `poll:${chatId || 'unknown'}:${pollId || 'poll'}:${jidUser(voter?.jid || '') || randomUUID().slice(0, 6)}:${Math.floor(Date.now() / 2000)}`,
        direction: 'inbound',
        event: eventName,
        socketEvent: eventName,
        eventCategory: 'poll_vote',
        protocolType: 'pollUpdateMessage',
        chatType: isChannel ? 'newsletter' : chatCategoryFromJid(chatId),
        chatId,
        isGroup: Boolean(chatId?.endsWith('@g.us')),
        isChannel,
        actorJid: voter?.jid || null,
        actorNumber: voter?.phoneNumber || null,
        actorName: voter?.name || '',
        senderJid: voter?.jid || null,
        messageId: pollId,
        participants: voter ? [voter] : [],
        action: selectedOptions.length ? 'vote' : 'unvote',
        subject: chatId?.endsWith('@g.us') ? await this.resolveGroupSubject(chatId) : '',
        summary: selectedOptions.length
          ? `${voter?.name || 'Someone'} voted on poll${pollRec?.question ? ` "${pollRec.question}"` : ''}: ${selectedOptions.join(', ')}`
          : `${voter?.name || 'Someone'} cleared their vote on a poll`,
        timestamp,
        actionable: !fromSelf && Boolean(chatId),
        fromSelf,
        data: sanitizeSocketResult({
          pollMessageId: pollId,
          voterJid: voter?.jid || voterRaw || null,
          selectedOptions,
          selectedOptionHashes,
          unselectedOptions,
          selectedOptionCount: selectedOptions.length,
          tally,
          items
        })
      };
    }

    if (eventName === 'messages.update') {
      const items = Array.isArray(rawPayload) ? rawPayload : (rawPayload ? [rawPayload] : []);
      const first = items[0] || {};
      const key = first.key || {};
      const rawChat = key.remoteJid || null;
      const chatId = rawChat?.endsWith('@lid') ? (canonicalPhoneJid(key.remoteJidAlt) || await this.resolvePhoneJid(rawChat)) : rawChat;
      const update = first.update || {};
      const editedText = update.message ? messageText({ message: update.message }) : '';
      const hasEdit = Boolean(update.message);
      const hasPollUpdates = Array.isArray(update.pollUpdates) && update.pollUpdates.length > 0;
      if (hasPollUpdates && !options?.skipPollApply) {
        this.applyInboundPollUpdates(eventName, items);
      }
      const pollRec = hasPollUpdates && key.id ? (this.pollVotes.get(key.id) || null) : null;
      const normalizedPollUpdates = hasPollUpdates
        ? update.pollUpdates.map(pu => ({
            voterJid: pu?.voterJid || pu?.pollUpdateMessageKey?.participant || pu?.pollUpdateMessageKey?.remoteJid || null,
            selectedOptions: this.resolvePollOptionNamesFromUpdate(pollRec, pu)
          }))
        : undefined;
      const firstPollSelection = normalizedPollUpdates?.[0]?.selectedOptions || [];
      const tally = pollRec ? this.computePollTally(pollRec) : undefined;
      const action = hasEdit ? 'message_edit' : (hasPollUpdates ? 'poll_update' : (update.status !== undefined ? `status_${update.status}` : 'message_update'));
      const rawSender = key.participantPn || key.participant || rawChat;
      const actor = rawSender ? await this.resolveEventParticipant({ id: rawSender }, { groupJid: chatId?.endsWith('@g.us') ? chatId : null }) : null;
      const fromSelf = Boolean(key.fromMe || actor?.isSelf || this.isSelfMessageId(key.id));
      const isChannel = Boolean(chatId?.endsWith('@newsletter'));
      return {
        eventId: `msgupd:${chatId || 'unknown'}:${key.id || 'msg'}:${action}:${Math.floor(Date.now() / 2000)}`,
        direction: 'inbound',
        event: eventName,
        socketEvent: eventName,
        eventCategory: 'message_update',
        protocolType: hasEdit ? 'protocolMessage.MESSAGE_EDIT' : (hasPollUpdates ? 'pollUpdateMessage' : 'messages.update'),
        chatType: isChannel ? 'newsletter' : chatCategoryFromJid(chatId),
        chatId,
        isGroup: Boolean(chatId?.endsWith('@g.us')),
        isChannel,
        actorJid: actor?.jid || null,
        actorNumber: actor?.phoneNumber || null,
        actorName: actor?.name || '',
        senderJid: actor?.jid || null,
        messageId: key.id || null,
        participants: actor ? [actor] : [],
        action,
        subject: chatId?.endsWith('@g.us') ? await this.resolveGroupSubject(chatId) : '',
        summary: hasEdit
          ? `${actor?.name || 'Someone'} edited a message${editedText ? `: "${editedText.slice(0, 120)}"` : ''}`
          : (hasPollUpdates
              ? `Poll updated${pollRec?.question ? ` ("${pollRec.question}")` : ''}${firstPollSelection.length ? `: ${firstPollSelection.join(', ')}` : ''}`
              : `${eventName} (${action})`),
        timestamp,
        actionable: false,
        fromSelf,
        data: sanitizeSocketResult({
          messageId: key.id || null,
          action,
          editedText: editedText || undefined,
          status: update.status ?? undefined,
          ...(hasPollUpdates ? { pollUpdates: normalizedPollUpdates, selectedOptions: [...firstPollSelection], tally } : {}),
          count: items.length
        })
      };
    }

    if (eventName === 'messages.delete') {
      const isAll = Boolean(rawPayload?.all);
      const keys = Array.isArray(rawPayload?.keys) ? rawPayload.keys : [];
      const firstKey = keys[0] || {};
      const chatId = rawPayload?.jid || firstKey.remoteJid || null;
      const rawActor = firstKey.participantPn || firstKey.participant || null;
      const actor = rawActor ? await this.resolveEventParticipant({ id: rawActor }, { groupJid: chatId?.endsWith('@g.us') ? chatId : null }) : null;
      const fromSelf = Boolean(firstKey.fromMe || actor?.isSelf || this.isSelfMessageId(firstKey.id));
      const deletedIds = keys.map(k => k?.id).filter(Boolean);
      return {
        eventId: `msgdel:${chatId || 'unknown'}:${deletedIds[0] || (isAll ? 'all' : 'batch')}:${Math.floor(Date.now() / 2000)}`,
        direction: 'inbound',
        event: eventName,
        socketEvent: eventName,
        eventCategory: 'message_delete',
        protocolType: isAll ? 'messages.delete.all' : 'protocolMessage.REVOKE',
        chatType: chatCategoryFromJid(chatId),
        chatId,
        isGroup: Boolean(chatId?.endsWith('@g.us')),
        actorJid: actor?.jid || null,
        actorNumber: actor?.phoneNumber || null,
        actorName: actor?.name || '',
        senderJid: actor?.jid || null,
        messageId: deletedIds[0] || null,
        participants: actor ? [actor] : [],
        action: isAll ? 'clear_chat' : 'delete',
        subject: await this.resolveGroupSubject(chatId),
        summary: isAll
          ? `Chat history cleared`
          : `${actor?.name || (fromSelf ? 'EMMA' : 'Someone')} deleted ${deletedIds.length || 1} message(s)`,
        timestamp,
        actionable: false,
        fromSelf,
        data: sanitizeSocketResult({ all: isAll, deletedIds })
      };
    }

    if (eventName === 'message-receipt.update') {
      const items = Array.isArray(rawPayload) ? rawPayload : (rawPayload ? [rawPayload] : []);
      const first = items[0] || {};
      const key = first.key || {};
      const receipt = first.receipt || {};
      const chatId = key.remoteJid || null;
      const rawUser = receipt.userJid || key.participant || chatId;
      const actor = rawUser ? await this.resolveEventParticipant({ id: rawUser }, { groupJid: chatId?.endsWith('@g.us') ? chatId : null }) : null;
      const receiptStatus = receipt.playedTimestamp ? 'played' : (receipt.readTimestamp ? 'read' : (receipt.receiptTimestamp ? 'delivered' : 'receipt'));
      return {
        eventId: `receipt:${chatId || 'unknown'}:${key.id || 'msg'}:${receiptStatus}:${jidUser(actor?.jid || '') || 'u'}`,
        direction: 'inbound',
        event: eventName,
        socketEvent: eventName,
        eventCategory: 'receipt',
        protocolType: `receipt.${receiptStatus}`,
        chatType: chatCategoryFromJid(chatId),
        chatId,
        isGroup: Boolean(chatId?.endsWith('@g.us')),
        actorJid: actor?.jid || null,
        actorNumber: actor?.phoneNumber || null,
        actorName: actor?.name || '',
        senderJid: actor?.jid || null,
        messageId: key.id || null,
        participants: actor ? [actor] : [],
        action: receiptStatus,
        subject: await this.resolveGroupSubject(chatId),
        summary: `${actor?.name || 'Recipient'} ${receiptStatus} message${items.length > 1 ? ` (${items.length} updates)` : ''}`,
        timestamp,
        actionable: false,
        fromSelf: Boolean(actor?.isSelf),
        data: sanitizeSocketResult({ status: receiptStatus, messageIds: items.map(i => i?.key?.id).filter(Boolean).slice(0, 10) })
      };
    }

    if (eventName === 'presence.update') {
      const rawChat = rawPayload?.id || null;
      const chatId = rawChat?.endsWith('@lid') ? await this.resolvePhoneJid(rawChat) : rawChat;
      const entries = Object.entries(rawPayload?.presences || {});
      for (const [pKey, pVal] of entries) {
        if (!pVal || typeof pVal !== 'object') continue;
        const pResolved = await this.resolveEventParticipant({ id: pKey }, { groupJid: chatId?.endsWith('@g.us') ? chatId : null }).catch(() => null);
        const entryRecord = {
          lastKnownPresence: pVal.lastKnownPresence || 'unknown',
          lastSeen: pVal.lastSeen ?? null,
          at: Date.now()
        };
        if (chatId) {
          this.presences.set(`${chatId}:${pKey}`, entryRecord);
          if (pResolved?.jid) this.presences.set(`${chatId}:${pResolved.jid}`, entryRecord);
          if (pResolved?.lid) this.presences.set(`${chatId}:${pResolved.lid}`, entryRecord);
        }
        this.presences.set(pKey, entryRecord);
        if (pResolved?.jid) this.presences.set(pResolved.jid, entryRecord);
      }
      const [participantRaw, presenceData] = entries[0] || [];
      const actor = participantRaw ? await this.resolveEventParticipant({ id: participantRaw }, { groupJid: chatId?.endsWith('@g.us') ? chatId : null }) : null;
      const presenceState = String(presenceData?.lastKnownPresence || 'unknown');
      return {
        eventId: `presence:${chatId || 'unknown'}:${jidUser(actor?.jid || participantRaw || '') || 'u'}:${presenceState}:${Math.floor(Date.now() / 3000)}`,
        direction: 'inbound',
        event: eventName,
        socketEvent: eventName,
        eventCategory: 'presence',
        protocolType: `presence.${presenceState}`,
        chatType: chatCategoryFromJid(chatId),
        chatId,
        isGroup: Boolean(chatId?.endsWith('@g.us')),
        actorJid: actor?.jid || null,
        actorNumber: actor?.phoneNumber || null,
        actorName: actor?.name || '',
        senderJid: actor?.jid || null,
        messageId: null,
        participants: actor ? [actor] : [],
        action: presenceState,
        subject: await this.resolveGroupSubject(chatId),
        summary: `${actor?.name || 'Participant'} presence: ${presenceState}`,
        timestamp,
        actionable: false,
        fromSelf: Boolean(actor?.isSelf),
        data: sanitizeSocketResult({ presenceState, participant: actor || participantRaw || null })
      };
    }

    if (eventName === 'messages.upsert') {
      const type = rawPayload?.type || 'notify';
      const msgs = Array.isArray(rawPayload?.messages) ? rawPayload.messages : [];
      const first = msgs[0] || {};
      const key = first.key || {};
      const rawChat = key.remoteJid || null;
      const chatId = rawChat?.endsWith('@lid')
        ? (canonicalPhoneJid(key.remoteJidAlt) || await this.resolvePhoneJid(rawChat))
        : rawChat;
      const stubCode = typeof first.messageStubType === 'number' ? first.messageStubType : null;
      const stubName = stubCode !== null ? (STUB_TYPE_NAME_BY_CODE.get(stubCode) || `STUB_${stubCode}`) : null;
      if (stubName) {
        const parsedParams = (Array.isArray(first.messageStubParameters) ? first.messageStubParameters : []).map(item => {
          if (typeof item !== 'string') return item;
          try { return JSON.parse(item); } catch { return item; }
        });
        if (stubName === 'CIPHERTEXT') {
          const reasonText = parsedParams
            .map(item => (typeof item === 'string' ? item : ''))
            .filter(Boolean)
            .join(' | ')
            .slice(0, 180) || 'CIPHERTEXT';
          const isNoSession = /no[_ ]session|no matching session/i.test(reasonText);
          this.decryptFailures.count += 1;
          if (isNoSession) this.decryptFailures.noSessionCount += 1;
          this.decryptFailures.lastAt = timestamp;
          this.decryptFailures.lastChatId = chatId || null;
          this.decryptFailures.lastMessageId = key.id || null;
          this.decryptFailures.lastReason = reasonText;
          this.logger?.warn?.(
            { chatId: chatId || null, messageId: key.id || null, reason: reasonText, count: this.decryptFailures.count },
            'Inbound WhatsApp message failed Signal decryption (CIPHERTEXT stub)'
          );
        }
        const actorRaw = first.participantPn || first.participant || key.participantPn || key.participant || null;
        const stubGroupJid = chatId?.endsWith('@g.us') ? chatId : null;
        const candidateParams = parsedParams.filter(
          param => !(typeof param === 'string' && !param.includes('@') && !/^\+?\d{7,15}$/.test(param))
        );
        const [actor, resolvedStubParticipants, subject] = await Promise.all([
          actorRaw
            ? this.resolveEventParticipant(
                { id: actorRaw, phoneNumber: first.participantPn || key.participantPn },
                { groupJid: stubGroupJid }
              )
            : Promise.resolve(null),
          Promise.all(candidateParams.map(param => this.resolveEventParticipant(param, { groupJid: stubGroupJid }))),
          this.resolveGroupSubject(chatId)
        ]);
        const participants = resolvedStubParticipants.filter(Boolean);
        const fromSelf = Boolean(key.fromMe || actor?.isSelf || this.isSelfMessageId(key.id));
        const participantActionMap = {
          GROUP_PARTICIPANT_ADD: 'add',
          GROUP_PARTICIPANT_REMOVE: 'remove',
          GROUP_PARTICIPANT_LEAVE: 'leave',
          GROUP_PARTICIPANT_PROMOTE: 'promote',
          GROUP_PARTICIPANT_DEMOTE: 'demote'
        };
        const mappedGpAction = participantActionMap[stubName];
        const gpSig = mappedGpAction && chatId && participants.length
          ? `gp:${chatId}:${mappedGpAction}:${participants.map(p => p.phoneNumber || jidUser(p.jid)).filter(Boolean).sort().join(',')}`
          : null;
        const alreadyHandledByGroupEvent = Boolean(gpSig && this.hasRecentEventKey(gpSig));
        if (mappedGpAction && chatId && participants.length && !alreadyHandledByGroupEvent) {
          this.applyGroupParticipantsUpdate({ id: chatId, participants: parsedParams, action: mappedGpAction });
        }
        const actionableStubs = new Set([
          'GROUP_PARTICIPANT_ADD',
          'GROUP_PARTICIPANT_REMOVE',
          'GROUP_PARTICIPANT_LEAVE',
          'GROUP_PARTICIPANT_PROMOTE',
          'GROUP_PARTICIPANT_DEMOTE',
          'GROUP_CHANGE_SUBJECT',
          'GROUP_CHANGE_DESCRIPTION',
          'GROUP_CHANGE_ANNOUNCE',
          'GROUP_CHANGE_RESTRICT',
          'GROUP_MEMBERSHIP_JOIN_APPROVAL_REQUEST',
          'CALL_MISSED_VOICE',
          'CALL_MISSED_VIDEO',
          'CALL_MISSED_GROUP_VOICE',
          'CALL_MISSED_GROUP_VIDEO'
        ]);
        return {
          eventId: key.id ? `stub:${chatId || 'chat'}:${key.id}` : safeEventId,
          direction: 'inbound',
          event: eventName,
          socketEvent: eventName,
          eventCategory: 'message_stub',
          protocolType: `stub.${stubName}`,
          chatType: chatCategoryFromJid(chatId),
          chatId,
          isGroup: Boolean(chatId?.endsWith('@g.us')),
          actorJid: actor?.jid || null,
          actorNumber: actor?.phoneNumber || null,
          actorName: actor?.name || first.pushName || '',
          senderJid: actor?.jid || participants[0]?.jid || null,
          messageId: key.id || null,
          participants,
          action: stubName,
          subject,
          summary: `${stubName}${participants.length ? ` (${participants.map(p => p.name || p.phoneNumber || 'member').join(', ')})` : ''}${subject ? ` in ${subject}` : ''}`,
          timestamp,
          actionable: Boolean(type === 'notify' && !fromSelf && !alreadyHandledByGroupEvent && actionableStubs.has(stubName) && chatId),
          fromSelf,
          data: sanitizeSocketResult({ type, messageId: key.id || null, stubType: stubCode, stubName, parameters: parsedParams, duplicateOfGroupEvent: alreadyHandledByGroupEvent })
        };
      }
      const shape = inspectWhatsAppMessageShape(first);
      const rawSender = key.participantPn || key.participantAlt || key.participant || key.senderPn || key.remoteJidAlt || chatId;
      const actor = rawSender ? await this.resolveEventParticipant(
        { id: rawSender, phoneNumber: key.participantPn || key.senderPn, pushName: first.pushName },
        { groupJid: chatId?.endsWith('@g.us') ? chatId : null }
      ) : null;
      const fromSelf = Boolean(key.fromMe || actor?.isSelf || this.isSelfMessageId(key.id));
      const unavailableViewOnce = Boolean(first?.key?.isViewOnce && !shape.mediaInfo && !messageText(first));
      const protocolType = unavailableViewOnce && shape.waMessageType === 'unknown' ? 'unavailableViewOnce' : shape.waMessageType;
      const actorLabel = first.pushName || actor?.name || (actor?.phoneNumber ? `+${actor.phoneNumber}` : 'sender');
      return {
        eventId: key.id ? `msg:${chatId || 'chat'}:${key.id}:${type}` : safeEventId,
        direction: 'inbound',
        event: eventName,
        socketEvent: eventName,
        eventCategory: 'message',
        protocolType,
        chatType: chatCategoryFromJid(chatId),
        chatId,
        isGroup: Boolean(chatId?.endsWith('@g.us')),
        actorJid: actor?.jid || key.participant || chatId || null,
        actorNumber: actor?.phoneNumber || null,
        actorName: actorLabel,
        senderJid: actor?.jid || key.participant || chatId || null,
        messageId: key.id || null,
        participants: actor ? [actor] : [],
        action: `${type}:${protocolType}`,
        subject: chatId?.endsWith('@g.us') ? await this.resolveGroupSubject(chatId) : '',
        summary: unavailableViewOnce
          ? `Inbound ${type} unavailable view-once message from ${actorLabel}${msgs.length > 1 ? ` (+${msgs.length - 1} more)` : ''}`
          : `Inbound ${type} ${shape.waMessageType}${shape.isVoiceNote ? ' (voice note)' : ''}${shape.isViewOnce ? ' (view-once)' : ''} from ${actorLabel}${msgs.length > 1 ? ` (+${msgs.length - 1} more)` : ''}`,
        timestamp,
        actionable: false,
        fromSelf,
        data: {
          type,
          waMessageType: protocolType,
          wrapperTypes: shape.wrapperTypes,
          mediaKind: shape.mediaKind,
          isVoiceNote: shape.isVoiceNote,
          isViewOnce: shape.isViewOnce,
          ...(unavailableViewOnce ? { viewOnceUnavailable: true } : {}),
          count: msgs.length,
          messageIds: msgs.slice(0, 10).map(m => m?.key?.id).filter(Boolean)
        }
      };
    }

    if (eventName === 'newsletter.live-update') {
      const payload = rawPayload && typeof rawPayload === 'object' ? rawPayload : {};
      const chJid = String(payload.newsletter || payload.id || payload.jid || '') || null;
      if (!options?.skipPollApply) {
        this.applyInboundPollUpdates(eventName, payload);
      }
      const messages = Array.isArray(payload.messages) ? payload.messages : [];
      const firstMsg = messages[0] || {};
      const totalVotes = messages.reduce((sum, m) => sum + (Array.isArray(m?.votes) ? m.votes.length : 0), 0);
      const totalReactions = messages.reduce((sum, m) => sum + (Array.isArray(m?.reactions) ? m.reactions.length : 0), 0);
      return {
        eventId: `nl:live:${chJid || 'unknown'}:${firstMsg.serverId ?? firstMsg.server_id ?? 'batch'}:${Math.floor(Date.now() / 2000)}`,
        direction: 'inbound',
        event: eventName,
        socketEvent: eventName,
        eventCategory: 'newsletter',
        protocolType: 'newsletter.live_update',
        chatType: 'newsletter',
        chatId: chJid,
        isGroup: false,
        isChannel: true,
        actorJid: null,
        actorNumber: null,
        actorName: '',
        senderJid: null,
        messageId: firstMsg.serverId !== undefined ? String(firstMsg.serverId) : (firstMsg.server_id !== undefined ? String(firstMsg.server_id) : null),
        participants: [],
        action: 'live_update',
        subject: '',
        summary: `Channel live update (${messages.length} post(s)${totalReactions ? `, ${totalReactions} reaction update(s)` : ''}${totalVotes ? `, ${totalVotes} poll vote update(s)` : ''})`,
        timestamp,
        actionable: false,
        fromSelf: false,
        data: sanitizeSocketResult({ newsletter: chJid, messages })
      };
    }

    if (eventName === 'newsletter.reaction') {
      const payload = rawPayload && typeof rawPayload === 'object' ? rawPayload : {};
      const chJid = String(payload.id || payload.newsletter || payload.jid || '') || null;
      const serverId = payload.server_id ?? payload.serverId ?? null;
      const code = String(payload.reaction?.code || '');
      return {
        eventId: `nl:react:${chJid || 'unknown'}:${serverId || 'post'}:${code || 'clear'}:${Math.floor(Date.now() / 2000)}`,
        direction: 'inbound',
        event: eventName,
        socketEvent: eventName,
        eventCategory: 'newsletter',
        protocolType: 'newsletter.reaction',
        chatType: 'newsletter',
        chatId: chJid,
        isGroup: false,
        isChannel: true,
        actorJid: null,
        actorNumber: null,
        actorName: '',
        senderJid: null,
        messageId: serverId !== null ? String(serverId) : null,
        participants: [],
        action: code ? 'reaction' : 'reaction_removed',
        subject: '',
        summary: code ? `Channel post reaction ${code} (post ${serverId ?? 'unknown'})` : `Channel post reaction removed (post ${serverId ?? 'unknown'})`,
        timestamp,
        actionable: false,
        fromSelf: false,
        data: sanitizeSocketResult({ channelId: chJid, serverId, reaction: payload.reaction || null })
      };
    }

    if (eventName === 'newsletter.view') {
      const payload = rawPayload && typeof rawPayload === 'object' ? rawPayload : {};
      const chJid = String(payload.id || payload.newsletter || payload.jid || '') || null;
      const serverId = payload.server_id ?? payload.serverId ?? null;
      const count = Number(payload.count ?? 0);
      return {
        eventId: `nl:view:${chJid || 'unknown'}:${serverId || 'post'}:${Math.floor(Date.now() / 3000)}`,
        direction: 'inbound',
        event: eventName,
        socketEvent: eventName,
        eventCategory: 'newsletter',
        protocolType: 'newsletter.view',
        chatType: 'newsletter',
        chatId: chJid,
        isGroup: false,
        isChannel: true,
        actorJid: null,
        actorNumber: null,
        actorName: '',
        senderJid: null,
        messageId: serverId !== null ? String(serverId) : null,
        participants: [],
        action: 'view',
        subject: '',
        summary: `Channel post view count: ${count} (post ${serverId ?? 'unknown'})`,
        timestamp,
        actionable: false,
        fromSelf: false,
        data: sanitizeSocketResult({ channelId: chJid, serverId, count })
      };
    }

    if (eventName === 'newsletter-participants.update') {
      const payload = rawPayload && typeof rawPayload === 'object' ? rawPayload : {};
      const chJid = String(payload.id || payload.newsletter || payload.jid || '') || null;
      const author = payload.author ? await this.resolveEventParticipant({ id: payload.author }) : null;
      const targetUser = payload.user ? await this.resolveEventParticipant({ id: payload.user }) : null;
      const action = String(payload.action || 'update');
      const newRole = payload.new_role || payload.role || null;
      return {
        eventId: `nl:part:${chJid || 'unknown'}:${jidUser(targetUser?.jid || payload.user || '') || 'u'}:${action}:${Math.floor(Date.now() / 2000)}`,
        direction: 'inbound',
        event: eventName,
        socketEvent: eventName,
        eventCategory: 'newsletter',
        protocolType: `newsletter.participant.${action}`,
        chatType: 'newsletter',
        chatId: chJid,
        isGroup: false,
        isChannel: true,
        actorJid: author?.jid || payload.author || null,
        actorNumber: author?.phoneNumber || null,
        actorName: author?.name || '',
        senderJid: author?.jid || payload.author || null,
        messageId: null,
        participants: targetUser ? [targetUser] : [],
        action,
        subject: '',
        summary: `Channel participant ${action}${newRole ? ` (${newRole})` : ''}`,
        timestamp,
        actionable: false,
        fromSelf: Boolean(author?.isSelf),
        data: sanitizeSocketResult({ channelId: chJid, author: payload.author || null, user: payload.user || null, action, newRole })
      };
    }

    if (eventName === 'newsletter-settings.update') {
      const payload = rawPayload && typeof rawPayload === 'object' ? rawPayload : {};
      const chJid = String(payload.id || payload.newsletter || payload.jid || '') || null;
      const update = payload.update && typeof payload.update === 'object' ? payload.update : {};
      const changedKeys = Object.keys(update);
      return {
        eventId: `nl:set:${chJid || 'unknown'}:${changedKeys.join(',') || 'settings'}:${Math.floor(Date.now() / 2000)}`,
        direction: 'inbound',
        event: eventName,
        socketEvent: eventName,
        eventCategory: 'newsletter',
        protocolType: 'newsletter.settings',
        chatType: 'newsletter',
        chatId: chJid,
        isGroup: false,
        isChannel: true,
        actorJid: null,
        actorNumber: null,
        actorName: '',
        senderJid: null,
        messageId: null,
        participants: [],
        action: changedKeys.length ? changedKeys.join(',') : 'settings_update',
        subject: typeof update.name === 'string' ? update.name : '',
        summary: `Channel settings updated${changedKeys.length ? ` (${changedKeys.join(', ')})` : ''}`,
        timestamp,
        actionable: false,
        fromSelf: false,
        data: sanitizeSocketResult({ channelId: chJid, update })
      };
    }

    if (eventName === 'newsletter.status') {
      const payload = rawPayload && typeof rawPayload === 'object' ? rawPayload : {};
      const chJid = String(payload.id || payload.newsletter || payload.jid || '') || null;
      const messageId = payload.messageId || (payload.serverId !== undefined ? String(payload.serverId) : null);
      return {
        eventId: `nl:status:${chJid || 'unknown'}:${messageId || randomUUID().slice(0, 6)}`,
        direction: 'inbound',
        event: eventName,
        socketEvent: eventName,
        eventCategory: 'newsletter',
        protocolType: 'newsletter.status',
        chatType: 'newsletter',
        chatId: chJid,
        isGroup: false,
        isChannel: true,
        actorJid: null,
        actorNumber: null,
        actorName: '',
        senderJid: null,
        messageId,
        participants: [],
        action: payload.isSender ? 'status_sent' : 'status_received',
        subject: '',
        summary: `Channel status update${payload.viewsCount !== undefined ? ` (${payload.viewsCount} views)` : ''}`,
        timestamp,
        actionable: false,
        fromSelf: Boolean(payload.isSender),
        data: sanitizeSocketResult(payload)
      };
    }

    if (eventName === 'group.member-tag.update') {
      const payload = rawPayload && typeof rawPayload === 'object' ? rawPayload : {};
      const chatId = payload.groupId || payload.id || null;
      const participantRaw = payload.participantAlt || payload.participant || null;
      const [actor, subject] = await Promise.all([
        participantRaw ? this.resolveEventParticipant({ id: participantRaw }, { groupJid: chatId }) : Promise.resolve(null),
        this.resolveGroupSubject(chatId)
      ]);
      const label = typeof payload.label === 'string' ? payload.label : '';
      return {
        eventId: `gmtag:${chatId || 'unknown'}:${jidUser(actor?.jid || participantRaw || '') || 'u'}:${Math.floor(Date.now() / 2000)}`,
        direction: 'inbound',
        event: eventName,
        socketEvent: eventName,
        eventCategory: 'group_member_tag',
        protocolType: 'protocolMessage.GROUP_MEMBER_LABEL_CHANGE',
        chatType: chatCategoryFromJid(chatId),
        chatId,
        isGroup: Boolean(chatId?.endsWith('@g.us')),
        actorJid: actor?.jid || participantRaw || null,
        actorNumber: actor?.phoneNumber || null,
        actorName: actor?.name || '',
        senderJid: actor?.jid || participantRaw || null,
        messageId: null,
        participants: actor ? [actor] : [],
        action: 'member_tag_update',
        subject,
        summary: `${actor?.name || 'Member'} tag updated to "${label}"${subject ? ` in ${subject}` : ''}`,
        timestamp,
        actionable: false,
        fromSelf: Boolean(actor?.isSelf),
        data: sanitizeSocketResult({ groupId: chatId, label, participant: actor || participantRaw || null, messageTimestamp: payload.messageTimestamp ?? null })
      };
    }

    if (eventName.startsWith('chats.')) {
      const items = Array.isArray(rawPayload) ? rawPayload : (rawPayload ? [rawPayload] : []);
      const first = typeof items[0] === 'string' ? { id: items[0] } : (items[0] || {});
      const rawChat = first.id || first.chatId || null;
      const chatId = typeof rawChat === 'string' && rawChat.endsWith('@lid') ? await this.resolvePhoneJid(rawChat) : rawChat;
      const subAction = eventName.split('.')[1] || 'update';
      return {
        eventId: `chat:${subAction}:${chatId || 'batch'}:${Math.floor(Date.now() / 2000)}`,
        direction: 'inbound',
        event: eventName,
        socketEvent: eventName,
        eventCategory: 'chat',
        protocolType: eventName,
        chatType: chatCategoryFromJid(chatId),
        chatId,
        isGroup: Boolean(chatId?.endsWith('@g.us')),
        isChannel: Boolean(chatId?.endsWith('@newsletter')),
        actorJid: null,
        actorNumber: null,
        actorName: '',
        senderJid: null,
        messageId: null,
        participants: [],
        action: subAction,
        subject: chatId?.endsWith('@g.us') ? await this.resolveGroupSubject(chatId) : '',
        summary: `Chat ${subAction}${items.length > 1 ? ` (${items.length} chats)` : ''}`,
        timestamp,
        actionable: false,
        fromSelf: false,
        data: sanitizeSocketResult({
          count: items.length,
          ...(eventName === 'chats.lock' ? { locked: Boolean(first.locked) } : {}),
          ...(eventName === 'chats.delete' ? { ids: items.map(i => (typeof i === 'string' ? i : i?.id)).filter(Boolean).slice(0, 20) } : { items: items.slice(0, 10) })
        })
      };
    }

    if (eventName.startsWith('contacts.')) {
      const items = Array.isArray(rawPayload) ? rawPayload : (rawPayload ? [rawPayload] : []);
      const first = items[0] || {};
      const rawChat = first.id || first.phoneNumber || null;
      const chatId = typeof rawChat === 'string' && rawChat.endsWith('@lid') ? await this.resolvePhoneJid(rawChat) : rawChat;
      const subAction = eventName.split('.')[1] || 'update';
      return {
        eventId: `contact:${subAction}:${chatId || 'batch'}:${Math.floor(Date.now() / 2000)}`,
        direction: 'inbound',
        event: eventName,
        socketEvent: eventName,
        eventCategory: 'contact',
        protocolType: eventName,
        chatType: chatCategoryFromJid(chatId),
        chatId,
        isGroup: false,
        actorJid: chatId || null,
        actorNumber: chatId ? jidUser(chatId) : null,
        actorName: first.name || first.notify || first.verifiedName || '',
        senderJid: chatId || null,
        messageId: null,
        participants: [],
        action: subAction,
        subject: '',
        summary: `Contacts ${subAction} (${items.length})`,
        timestamp,
        actionable: false,
        fromSelf: false,
        data: sanitizeSocketResult({ count: items.length, items: items.slice(0, 10) })
      };
    }

    if (eventName === 'blocklist.set' || eventName === 'blocklist.update') {
      const payload = rawPayload && typeof rawPayload === 'object' ? rawPayload : {};
      const list = Array.isArray(payload.blocklist) ? payload.blocklist : [];
      const action = eventName === 'blocklist.set' ? 'set' : String(payload.type || 'update');
      return {
        eventId: `block:${action}:${list.length}:${Math.floor(Date.now() / 2000)}`,
        direction: 'inbound',
        event: eventName,
        socketEvent: eventName,
        eventCategory: 'blocklist',
        protocolType: `blocklist.${action}`,
        chatType: 'global',
        chatId: list[0] || null,
        isGroup: false,
        actorJid: null,
        actorNumber: null,
        actorName: '',
        senderJid: null,
        messageId: null,
        participants: [],
        action,
        subject: '',
        summary: `Blocklist ${action} (${list.length} contact(s))`,
        timestamp,
        actionable: false,
        fromSelf: false,
        data: sanitizeSocketResult({ type: action, count: list.length, blocklist: list.slice(0, 25) })
      };
    }

    if (eventName === 'labels.edit' || eventName === 'labels.association') {
      const payload = rawPayload && typeof rawPayload === 'object' ? rawPayload : {};
      const assoc = payload.association || {};
      const chatId = assoc.chatId || null;
      const action = eventName === 'labels.edit' ? (payload.deleted ? 'delete' : 'edit') : String(payload.type || 'update');
      return {
        eventId: `label:${action}:${payload.id || assoc.labelId || 'lbl'}:${Math.floor(Date.now() / 2000)}`,
        direction: 'inbound',
        event: eventName,
        socketEvent: eventName,
        eventCategory: 'labels',
        protocolType: `${eventName}.${action}`,
        chatType: chatId ? chatCategoryFromJid(chatId) : 'global',
        chatId,
        isGroup: Boolean(chatId?.endsWith('@g.us')),
        actorJid: null,
        actorNumber: null,
        actorName: '',
        senderJid: null,
        messageId: assoc.messageId || null,
        participants: [],
        action,
        subject: '',
        summary: eventName === 'labels.edit'
          ? `Label ${action}: ${payload.name || payload.id || 'label'}`
          : `Label ${action} (${assoc.type || 'association'})`,
        timestamp,
        actionable: false,
        fromSelf: false,
        data: sanitizeSocketResult(payload)
      };
    }

    if (eventName === 'settings.update') {
      const payload = rawPayload && typeof rawPayload === 'object' ? rawPayload : {};
      const setting = String(payload.setting || 'unknown');
      return {
        eventId: `settings:${setting}:${Math.floor(Date.now() / 2000)}`,
        direction: 'inbound',
        event: eventName,
        socketEvent: eventName,
        eventCategory: 'settings',
        protocolType: `settings.${setting}`,
        chatType: 'global',
        chatId: null,
        isGroup: false,
        actorJid: null,
        actorNumber: null,
        actorName: '',
        senderJid: null,
        messageId: null,
        participants: [],
        action: setting,
        subject: '',
        summary: `Account setting updated: ${setting}`,
        timestamp,
        actionable: false,
        fromSelf: false,
        data: sanitizeSocketResult({ setting, value: payload.value })
      };
    }

    if (eventName === 'messaging-history.status') {
      const payload = rawPayload && typeof rawPayload === 'object' ? rawPayload : {};
      const status = String(payload.status || 'unknown');
      return {
        eventId: `histstatus:${payload.syncType ?? 'sync'}:${status}:${Math.floor(Date.now() / 2000)}`,
        direction: 'inbound',
        event: eventName,
        socketEvent: eventName,
        eventCategory: 'history',
        protocolType: `history.${status}`,
        chatType: 'global',
        chatId: null,
        isGroup: false,
        actorJid: null,
        actorNumber: null,
        actorName: '',
        senderJid: null,
        messageId: null,
        participants: [],
        action: status,
        subject: '',
        summary: `History sync ${status} (type ${payload.syncType ?? 'unknown'})`,
        timestamp,
        actionable: false,
        fromSelf: false,
        data: sanitizeSocketResult({ syncType: payload.syncType ?? null, status, explicit: Boolean(payload.explicit) })
      };
    }

    if (eventName === 'messages.media-update') {
      const items = Array.isArray(rawPayload) ? rawPayload : (rawPayload ? [rawPayload] : []);
      const first = items[0] || {};
      const key = first.key || {};
      const chatId = key.remoteJid || null;
      const errCode = first.error?.output?.statusCode ?? first.error?.statusCode ?? null;
      return {
        eventId: `mediaupd:${chatId || 'unknown'}:${key.id || 'media'}:${Math.floor(Date.now() / 2000)}`,
        direction: 'inbound',
        event: eventName,
        socketEvent: eventName,
        eventCategory: 'message_media',
        protocolType: first.error ? 'media_retry.error' : 'media_retry.success',
        chatType: chatCategoryFromJid(chatId),
        chatId,
        isGroup: Boolean(chatId?.endsWith('@g.us')),
        actorJid: null,
        actorNumber: null,
        actorName: '',
        senderJid: null,
        messageId: key.id || null,
        participants: [],
        action: first.error ? 'retry_error' : 'retry_update',
        subject: '',
        summary: `Media update (${items.length})${errCode ? ` error ${errCode}` : ''}`,
        timestamp,
        actionable: false,
        fromSelf: Boolean(key.fromMe),
        data: sanitizeSocketResult({ count: items.length, errorStatusCode: errCode, messageIds: items.map(i => i?.key?.id).filter(Boolean).slice(0, 10) })
      };
    }

    if (eventName === 'message-capping.update') {
      const payload = rawPayload && typeof rawPayload === 'object' ? rawPayload : {};
      return {
        eventId: `msgcap:${Math.floor(Date.now() / 2000)}`,
        direction: 'inbound',
        event: eventName,
        socketEvent: eventName,
        eventCategory: 'message_update',
        protocolType: 'message_capping.update',
        chatType: 'global',
        chatId: null,
        isGroup: false,
        actorJid: null,
        actorNumber: null,
        actorName: '',
        senderJid: null,
        messageId: null,
        participants: [],
        action: 'capping_update',
        subject: '',
        summary: 'Message capping info updated',
        timestamp,
        actionable: false,
        fromSelf: false,
        data: sanitizeSocketResult(payload)
      };
    }

    if (eventName === 'fake-chat') {
      const payload = rawPayload && typeof rawPayload === 'object' ? rawPayload : {};
      const chatId = payload.jid || null;
      const ids = Array.isArray(payload.ids) ? payload.ids : [];
      return {
        eventId: `fakechat:${chatId || 'unknown'}:${ids[0] || randomUUID().slice(0, 6)}`,
        direction: 'inbound',
        event: eventName,
        socketEvent: eventName,
        eventCategory: 'security',
        protocolType: `fake_chat.${payload.type || 'receipt'}`,
        chatType: chatCategoryFromJid(chatId),
        chatId,
        isGroup: Boolean(chatId?.endsWith('@g.us')),
        actorJid: chatId,
        actorNumber: chatId ? jidUser(chatId) : null,
        actorName: '',
        senderJid: chatId,
        messageId: ids[0] || null,
        participants: [],
        action: String(payload.type || 'unknown_receipt'),
        subject: '',
        summary: `Unexpected receipt for unknown message ID(s) (${ids.length})`,
        timestamp,
        actionable: false,
        fromSelf: false,
        data: sanitizeSocketResult({ jid: chatId, ids, type: payload.type || null })
      };
    }

    // Generic observational normalization for remaining events (e.g. lid-mapping.update)
    const firstItem = Array.isArray(rawPayload) ? (rawPayload[0] || {}) : (rawPayload && typeof rawPayload === 'object' ? rawPayload : {});
    const rawChat = firstItem?.id
      || firstItem?.chatId
      || firstItem?.jid
      || firstItem?.key?.remoteJid
      || (Array.isArray(firstItem?.keys) ? firstItem.keys[0]?.remoteJid : null)
      || null;
    const chatId = typeof rawChat === 'string' && rawChat.endsWith('@lid')
      ? await this.resolvePhoneJid(rawChat)
      : (typeof rawChat === 'string' ? rawChat : null);
    const actorRaw = firstItem?.participant || firstItem?.key?.participant || (firstItem?.presences ? Object.keys(firstItem.presences)[0] : null) || null;
    const actor = actorRaw ? await this.resolveEventParticipant({ id: actorRaw }, { groupJid: chatId?.endsWith('@g.us') ? chatId : null }) : null;
    const genericAction = String(firstItem?.type || firstItem?.status || firstItem?.action || eventName.split('.').pop() || 'update');
    return {
      eventId: safeEventId,
      direction: 'inbound',
      event: eventName,
      socketEvent: eventName,
      eventCategory: eventCategoryForSocketEvent(eventName, false),
      protocolType: `${eventName}.${genericAction}`,
      chatType: chatCategoryFromJid(chatId),
      chatId,
      isGroup: Boolean(chatId?.endsWith('@g.us')),
      actorJid: actor?.jid || null,
      actorNumber: actor?.phoneNumber || null,
      actorName: actor?.name || '',
      senderJid: actor?.jid || null,
      messageId: firstItem?.key?.id || null,
      participants: actor ? [actor] : [],
      action: genericAction,
      subject: chatId?.endsWith('@g.us') ? await this.resolveGroupSubject(chatId) : '',
      summary: `${eventName}${chatId ? ` (${chatId.endsWith('@g.us') ? 'group' : 'chat'})` : ''}`,
      timestamp,
      actionable: false,
      fromSelf: Boolean(firstItem?.key?.fromMe || actor?.isSelf),
      data: sanitizeSocketResult(Array.isArray(rawPayload) ? rawPayload.slice(0, 10) : rawPayload)
    };
  }

  emitOutboundEvent({
    event,
    socketEvent,
    protocolType,
    operation = '',
    action = '',
    chatId = null,
    messageId = null,
    quotedMessageId = null,
    targetMessageId = null,
    participants = [],
    subject = '',
    summary = '',
    data = {}
  } = {}) {
    if (!this.onEvent || typeof this.onEvent !== 'function' || !event) return null;
    const botJid = identityJid(this.sock?.user?.id || this.authState?.creds?.me?.id || '');
    const botNumber = botJid ? jidUser(botJid) : null;
    const normalized = {
      eventId: `out:${event}:${chatId || 'global'}:${messageId || randomUUID().slice(0, 8)}:${Date.now()}`,
      direction: 'outbound',
      event,
      socketEvent: socketEvent || event,
      eventCategory: 'outbound',
      protocolType: protocolType || operation || event,
      operation: operation || event,
      chatType: chatCategoryFromJid(chatId),
      chatId: chatId || null,
      isGroup: Boolean(typeof chatId === 'string' && chatId.endsWith('@g.us')),
      actorJid: botJid || null,
      actorNumber: botNumber || null,
      actorName: 'EMMA',
      senderJid: botJid || null,
      messageId: messageId || targetMessageId || null,
      participants: Array.isArray(participants) ? participants : [],
      action: action || operation || event,
      subject: subject || (typeof chatId === 'string' && chatId.endsWith('@g.us') ? (this.getCachedGroupMetadata(chatId)?.subject || '') : ''),
      summary: summary || `Sent ${protocolType || operation || event}${chatId ? '' : ' (global)'}`,
      timestamp: new Date().toISOString(),
      actionable: false,
      fromSelf: true,
      handled: true,
      data: sanitizeSocketResult({
        operation: operation || undefined,
        messageId: messageId || undefined,
        quotedMessageId: quotedMessageId || undefined,
        targetMessageId: targetMessageId || undefined,
        ...data
      })
    };
    Promise.resolve(this.onEvent(normalized)).catch(error => {
      this.logger?.error?.({ errorCode: error?.code || 'OUTBOUND_EVENT_HANDLER_FAILED', event }, 'Outbound socket event handling failed');
    });
    return normalized;
  }

  ensurePollRecordForId(pollId, fallbackJid = null) {
    if (!pollId) return null;
    let pollRec = this.pollVotes.get(String(pollId)) || null;
    if (pollRec) return pollRec;
    const stored = (fallbackJid && this.recentMessages.get(`${fallbackJid}:${pollId}`))
      || this.recentMessages.get(`id:${pollId}`);
    if (!stored?.message) return null;
    const extracted = extractPollCreationData(stored.message);
    if (!extracted) return null;
    const key = stored.key || {};
    const meJid = this.sock?.user?.id || this.authState?.creds?.me?.id || null;
    pollRec = this.recordPollCreation({
      messageId: String(pollId),
      jid: key.remoteJid || fallbackJid || null,
      question: extracted.question,
      options: extracted.options,
      selectableCount: extracted.selectableCount,
      encKey: extracted.encKey,
      pollType: extracted.pollType,
      correctAnswer: extracted.correctAnswer,
      isImagePoll: extracted.isImagePoll,
      hideVoter: extracted.hideVoter,
      canAddOption: extracted.canAddOption,
      creatorJid: key.fromMe ? (meJid || key.remoteJid || fallbackJid) : (key.participant || key.remoteJid || fallbackJid),
      serverId: key.server_id || key.serverId || null
    });
    return pollRec;
  }

  resolvePollOptionNamesFromUpdate(pollRec, pu = {}) {
    const hashMap = new Map((pollRec?.options || []).map(o => [String(o.hash || '').toLowerCase(), o.name]));
    const rawHashes = (Array.isArray(pu.vote?.selectedOptions) && pu.vote.selectedOptions.length)
      ? pu.vote.selectedOptions
      : (Array.isArray(pu.selectedOptionHashes) ? pu.selectedOptionHashes : []);
    if (rawHashes.length && hashMap.size) {
      const fromHashes = rawHashes.map(item => {
        const hex = (Buffer.isBuffer(item) || item instanceof Uint8Array)
          ? Buffer.from(item).toString('hex').toLowerCase()
          : String(item || '').trim().toLowerCase();
        return hashMap.get(hex) || null;
      }).filter(Boolean);
      if (fromHashes.length) return fromHashes;
    }
    if (Array.isArray(pu.selectedOptions) && pu.selectedOptions.length) {
      const clean = pu.selectedOptions
        .map(item => {
          if (Buffer.isBuffer(item) || item instanceof Uint8Array) {
            const hex = Buffer.from(item).toString('hex').toLowerCase();
            return hashMap.get(hex) || hex;
          }
          const str = String(item || '').trim();
          return hashMap.get(str.toLowerCase()) || str;
        })
        .filter(item => item && item !== 'Unknown');
      if (clean.length) return clean;
    }
    return [];
  }

  applySinglePollUpdate(pollId, fallbackJid, pu) {
    if (!pollId || !pu || typeof pu !== 'object') return;
    const pollRec = this.ensurePollRecordForId(pollId, fallbackJid);
    if (!pollRec) return;
    const meJid = this.sock?.user?.id || this.authState?.creds?.me?.id || '';
    const meLid = this.sock?.user?.lid || this.authState?.creds?.me?.lid || '';
    const voterFallback = pu.voterJid
      || pu.voter
      || (pu.pollUpdateMessageKey?.fromMe ? meJid : (pu.pollUpdateMessageKey?.participant || pu.pollUpdateMessageKey?.remoteJid || fallbackJid || ''));
    const voterJid = jidNormalizedUser(String(voterFallback || 'unknown'));
    const hasDecryptedPayload = Array.isArray(pu.selectedOptions) || Array.isArray(pu.selectedOptionHashes) || Array.isArray(pu.vote?.selectedOptions);
    if (hasDecryptedPayload) {
      const resolvedNames = this.resolvePollOptionNamesFromUpdate(pollRec, pu);
      this.recordPollVote({ messageId: pollId, voterJid, selectedOptions: resolvedNames });
      return;
    }
    const vote = pu.vote;
    if (!vote?.encPayload || !vote?.encIv || !pollRec.encKey) return;
    const creatorKeyJid = pollRec.creatorJid || pu.pollCreationMessageKey?.participant || pu.pollCreationMessageKey?.remoteJid || fallbackJid || '';
    const creatorCandidates = [...new Set([
      pu.pollCreationMessageKey?.fromMe ? meLid : null,
      pu.pollCreationMessageKey?.fromMe ? meJid : null,
      creatorKeyJid,
      creatorKeyJid && String(creatorKeyJid).endsWith('@lid') ? this.lidToPhone.get(identityJid(creatorKeyJid)) : null,
      creatorKeyJid && String(creatorKeyJid).endsWith('@s.whatsapp.net') ? this.phoneToLid.get(identityJid(creatorKeyJid)) : null
    ].filter(Boolean).map(v => jidNormalizedUser(String(v))))];
    const voterCandidates = [...new Set([
      voterJid,
      pu.pollUpdateMessageKey?.participant,
      pu.pollUpdateMessageKey?.participantAlt,
      pu.pollUpdateMessageKey?.remoteJid,
      pu.pollUpdateMessageKey?.fromMe ? meLid : null,
      pu.pollUpdateMessageKey?.fromMe ? meJid : null,
      voterJid && voterJid.endsWith('@lid') ? this.lidToPhone.get(identityJid(voterJid)) : null,
      voterJid && voterJid.endsWith('@s.whatsapp.net') ? this.phoneToLid.get(identityJid(voterJid)) : null
    ].filter(Boolean).map(v => jidNormalizedUser(String(v))))];
    for (const pollCreatorJid of creatorCandidates) {
      for (const candidateVoter of voterCandidates) {
        try {
          const decrypted = decryptPollVote(
            { encPayload: vote.encPayload, encIv: vote.encIv },
            { pollCreatorJid, pollMsgId: pollId, pollEncKey: pollRec.encKey, voterJid: candidateVoter }
          );
          this.recordPollVote({ messageId: pollId, voterJid: candidateVoter, selectedOptions: decrypted?.selectedOptions || [] });
          return;
        } catch {}
      }
    }
  }

  applyInboundPollUpdates(eventName, rawPayload) {
    if (eventName === 'poll.vote') {
      const items = Array.isArray(rawPayload) ? rawPayload : (rawPayload ? [rawPayload] : []);
      for (const pu of items) {
        const key = pu?.pollCreationMessageKey || pu?.key || {};
        this.applySinglePollUpdate(key.id, key.remoteJid || null, pu);
      }
      return;
    }
    if (eventName === 'messages.update') {
      const items = Array.isArray(rawPayload) ? rawPayload : (rawPayload ? [rawPayload] : []);
      for (const item of items) {
        const pollId = item?.key?.id;
        const pollUpdates = item?.update?.pollUpdates;
        if (!pollId || !Array.isArray(pollUpdates) || pollUpdates.length === 0) continue;
        for (const pu of pollUpdates) {
          this.applySinglePollUpdate(pollId, item.key.remoteJid || null, {
            ...pu,
            pollCreationMessageKey: pu?.pollCreationMessageKey || item.key
          });
        }
      }
      return;
    }
    if (eventName === 'newsletter.live-update' && rawPayload && typeof rawPayload === 'object') {
      const chJid = String(rawPayload.newsletter || rawPayload.id || rawPayload.jid || '');
      if (Array.isArray(rawPayload.messages)) {
        for (const msg of rawPayload.messages) {
          const srvId = msg?.serverId ?? msg?.server_id;
          if (!Array.isArray(msg?.votes)) continue;
          for (const pollRec of this.pollVotes.values()) {
            if (pollRec.jid === chJid && (srvId === undefined || srvId === null || !pollRec.serverId || String(pollRec.serverId) === String(srvId))) {
              for (const voteEntry of msg.votes) {
                const count = Number(voteEntry?.count ?? voteEntry?.senderCount ?? 0);
                if (voteEntry?.optionHash) {
                  const hashHex = String(voteEntry.optionHash).toLowerCase();
                  const matched = pollRec.options.find(o => String(o.hash || '').toLowerCase() === hashHex);
                  pollRec.channelTallies.set(matched ? matched.name : hashHex, count);
                } else if (voteEntry?.name) {
                  pollRec.channelTallies.set(String(voteEntry.name), count);
                }
              }
            }
          }
        }
      }
    }
  }

  addRawEventListener(listener) {
    if (typeof listener !== 'function') return () => {};
    this.rawEventListeners.add(listener);
    return () => { this.rawEventListeners.delete(listener); };
  }

  emitRawSocketEvent(eventName, payload, extraArgs = []) {
    if (!eventName || eventName === 'creds.update' || this.rawEventListeners.size === 0) return;
    const envelope = {
      eventName: String(eventName),
      socketEvent: String(eventName),
      raw: true,
      payload,
      ...(extraArgs.length ? { extraArgs } : {}),
      timestamp: new Date().toISOString()
    };
    for (const listener of [...this.rawEventListeners]) {
      try {
        Promise.resolve(listener(envelope)).catch(err => {
          this.logger?.error?.({ errorCode: err?.code || 'RAW_EVENT_LISTENER_FAILED', event: eventName, message: err?.message }, 'Raw event listener failed');
        });
      } catch (err) {
        this.logger?.error?.({ errorCode: err?.code || 'RAW_EVENT_LISTENER_FAILED', event: eventName, message: err?.message }, 'Raw event listener threw');
      }
    }
  }

  getRuntimeHandle() {
    const adapterRef = this;
    const sockProxy = new Proxy({}, {
      get(_target, prop) {
        if (typeof prop === 'symbol') return undefined;
        const propName = String(prop);
        if (propName === 'then' || propName === 'toJSON') return undefined;
        if (isPairingConnectionSocketMethodBlocked(propName)) {
          throw Object.assign(
            new Error(`Socket property/method "${propName}" is blocked for pairing, auth, and connection lifecycle safety.`),
            { code: 'PAIRING_LIFECYCLE_BLOCKED' }
          );
        }
        const liveSock = adapterRef.sock;
        if (!liveSock) return undefined;
        const value = liveSock[prop];
        if (typeof value === 'function') {
          return (...args) => value.apply(liveSock, args);
        }
        return value;
      },
      set(_target, prop, value) {
        const propName = String(prop);
        if (isPairingConnectionSocketMethodBlocked(propName)) {
          throw Object.assign(
            new Error(`Cannot mutate blocked socket property "${propName}".`),
            { code: 'PAIRING_LIFECYCLE_BLOCKED' }
          );
        }
        throw Object.assign(
          new Error(`Direct mutation of live socket property "${propName}" is not allowed. Use socket methods or module ctx.`),
          { code: 'SOCKET_MUTATION_BLOCKED' }
        );
      },
      has(_target, prop) {
        if (typeof prop === 'symbol') return false;
        if (isPairingConnectionSocketMethodBlocked(String(prop))) return false;
        return Boolean(adapterRef.sock && prop in adapterRef.sock);
      },
      ownKeys() {
        if (!adapterRef.sock) return [];
        return Reflect.ownKeys(adapterRef.sock).filter(k => typeof k === 'string' && !isPairingConnectionSocketMethodBlocked(k));
      },
      getOwnPropertyDescriptor(_target, prop) {
        if (!adapterRef.sock || typeof prop === 'symbol' || isPairingConnectionSocketMethodBlocked(String(prop))) return undefined;
        const desc = Object.getOwnPropertyDescriptor(adapterRef.sock, prop);
        if (!desc) return undefined;
        return { ...desc, configurable: true };
      }
    });

    return {
      sock: sockProxy,
      isConnected: () => Boolean(adapterRef.sock && adapterRef.status === 'paired'),
      state: () => adapterRef.state(),
      getOwnJid: () => adapterRef.sock?.user?.id || null,
      getOwnNumber: () => {
        const id = adapterRef.sock?.user?.id || '';
        return id ? String(id).split('@')[0].split(':')[0].replace(/\D/g, '') : null;
      },
      getOwnIdentity: () => adapterRef.selfIdentity(),
      refreshSelfProfile: opts => adapterRef.refreshSelfProfile(opts),
      normalizeJid: (jid, fallback = null) => adapterRef.normalizeJid?.(jid, fallback) || jid || fallback || null,
      getCachedGroupMetadata: jid => adapterRef.getCachedGroupMetadata?.(jid) || null,
      getStoredMessageContent: key => adapterRef.getStoredMessageContent?.(key) || null,
      executeOperation: args => adapterRef.executeOperation(args),
      discover: () => adapterRef.socketInfo?.() || { connected: Boolean(adapterRef.sock && adapterRef.status === 'paired') },
      socketInfo: () => adapterRef.socketInfo?.() || { connected: Boolean(adapterRef.sock && adapterRef.status === 'paired') },
      availableEvents: () => [...adapterRef.observedEventNames]
    };
  }

  async handleInboundSocketEvent(eventName, rawPayload) {
    this.observedEventNames.add(String(eventName));
    if (eventName === 'messages.update' || eventName === 'poll.vote' || eventName === 'newsletter.live-update') {
      this.applyInboundPollUpdates(eventName, rawPayload);
    }
    if (eventName !== 'creds.update' && this.rawEventListeners.size > 0 && !(this.sock?.ev?.__emmaUniversalTap)) {
      this.emitRawSocketEvent(eventName, rawPayload);
    }
    if (!this.onEvent || typeof this.onEvent !== 'function') return null;
    try {
      const normalized = await this.normalizeSocketEvent(eventName, rawPayload, { skipPollApply: true });
      if (!normalized) return null;
      await Promise.resolve(this.onEvent(normalized));
      return normalized;
    } catch (error) {
      this.logger?.error?.({ errorCode: error?.code || 'INBOUND_EVENT_HANDLER_FAILED', event: eventName }, 'Inbound socket event handling failed');
      return null;
    }
  }

  async handleConnection({ connection, lastDisconnect, qr }) {
    const pending = this.pendingPairing;
    if (qr && pending && !pending.requesting && (pending.method === 'qr' ? !pending.qrDataUrl : (!pending.code && pending.phoneNumber))) {
      pending.requesting = true;
      try {
        if (pending.method === 'qr') pending.qrDataUrl = await QRCode.toDataURL(qr, { width: 280, margin: 2, errorCorrectionLevel: 'M' });
        else pending.code = await this.sock.requestPairingCode(pending.phoneNumber);
        pending.expiresAt = new Date(Date.now() + 120_000).toISOString();
        this.emitState();
      } catch (error) {
        this.lastErrorCode = error?.code || (pending.method === 'qr' ? 'QR_RENDER_FAILED' : 'PAIRING_CODE_REQUEST_FAILED');
        this.status = 'failed';
        this.emitState();
      } finally {
        if (this.pendingPairing === pending) pending.requesting = false;
      }
    }
    if (connection === 'open') {
      const wasReconnect = Boolean(!this.pendingPairing && (this.authState?.creds?.registered || this.status === 'reconnecting' || this.hasConnectedOnce));
      const reconnectTrigger = this.hasConnectedOnce ? 'reconnect' : 'session_reconnect';
      this.hasConnectedOnce = true;
      this.status = 'paired';
      this.lastErrorCode = null;
      this.reconnectAttempt = 0;
      this.pairingRetries = 0;
      if (this.pendingPairing) this.pendingPairing = null;

      this.appLogger?.gateway?.('WhatsApp gateway connected', { adapter: this.kind, state: 'paired', reconnect: wasReconnect });
      this.settleConnectionWaiters(null, this.state());
      this.refreshSelfProfile().catch(() => {});
      if (wasReconnect && this.historySyncConfig.enabled) {
        this.runLightweightHistorySync({ trigger: reconnectTrigger }).catch(() => {});
      }
    }
    if (connection === 'close') {
      if (this.stopped) { this.status = this.authState?.creds?.registered ? 'reconnecting' : 'unpaired'; this.emitState(); return; }
      const code = statusCode(lastDisconnect?.error);
      const rawNetError = lastDisconnect?.error?.data;
      if (isNetworkConnectError(lastDisconnect?.error) || isNetworkConnectError(rawNetError)) {
        this.preferIPv4 = true;
      }
      const netCode = extractErrorCode(rawNetError) || extractErrorCode(lastDisconnect?.error);
      const isRestartRequired = code === DisconnectReason.restartRequired;
      if (isRestartRequired) {
        this.lastErrorCode = null;
        this.reconnectAttempt = 0;
        // WhatsApp requested a restart after pairing completed - this is the signal
        // to switch from Web pairing identity to Android companion identity while
        // preserving persisted credentials.
        if (this.authState?.creds?.registered && !this.pendingIdentitySwitch && this.identitySwitchAttempts < 1) {
          this.pendingIdentitySwitch = true;
          this.identitySwitchAttempts += 1;
          this.status = 'pairing';
          this.emitState();
          this.scheduleReconnect(100);
          return;
        }
      } else {
        this.lastErrorCode = code === DisconnectReason.loggedOut
          ? 'LOGGED_OUT'
          : (netCode && (!code || code === 500 || code === 408) ? `BAILEYS_${netCode}` : `BAILEYS_${code || 'CONNECTION_CLOSED'}`);
      }

      if (this.pendingPairing && !this.authState?.creds?.registered) {
        if (
          code === 405 &&
          !this.pendingPairing.code &&
          !this.pendingPairing.versionRefreshedOn405 &&
          this.socketFactory === makeWASocket &&
          this.versionFetcher &&
          process.env.EMMA_WA_UPDATE_ON_BOOT !== '0'
        ) {
          const previousVersion = this.waVersion ? [...this.waVersion] : null;
          this.pendingPairing.versionRefreshedOn405 = true;
          this.status = 'pairing';
          this.emitState();
          const refreshed = await this.refreshWaVersion({ force: true });
          if (this.stopped || !this.pendingPairing || this.authState?.creds?.registered) return;
          if (refreshed && !versionsEqual(refreshed, previousVersion)) {
            this.appLogger?.gateway?.('WhatsApp rejected protocol version (405); retrying pairing with refreshed WA Web version', {
              previousVersion: previousVersion ? previousVersion.join('.') : 'bundled-default',
              version: refreshed.join('.')
            });
            this.scheduleReconnect(150);
            return;
          }
        }
        const fatalForPairing = TERMINAL_CODES.has(code) || code === DisconnectReason.badSession || code === 401 || code === 405;
        if (!this.pendingPairing.code && !fatalForPairing && this.pairingRetries < 2) {
          this.pairingRetries += 1;
          this.status = 'pairing';
          this.scheduleReconnect(isRestartRequired ? 150 : 500);
          this.emitState();
          return;
        }
        const pairingMethod = this.pendingPairing.method;
        const deviceProfile = this.pendingPairing.deviceProfile;
        const rawServerReason = rawNetError?.reason ?? rawNetError?.attrs?.code ?? rawNetError?.code;
        const serverReason = typeof rawServerReason === 'string' || typeof rawServerReason === 'number'
          ? rawServerReason
          : undefined;
        this.pendingPairing = null;
        this.status = TERMINAL_CODES.has(code) && code !== DisconnectReason.multideviceMismatch ? 'logged_out' : 'failed';
        this.appLogger?.warn?.('GATEWAY', 'WhatsApp pairing closed before completion', {
          state: this.status,
          code: this.lastErrorCode,
          statusCode: code || undefined,
          serverReason,
          serverErrorTag: typeof rawNetError?.tag === 'string' ? rawNetError.tag : undefined,
          pairingMethod,
          deviceProfile,
          ...(code === 405 ? {
            waVersion: Array.isArray(this.waVersion) ? this.waVersion.join('.') : 'bundled-default',
            hint: 'WhatsApp rejected the client version (405). Ensure outbound HTTPS to web.whatsapp.com/sw.js works and retry pairing.'
          } : {})
        });
        this.settleConnectionWaiters(Object.assign(new Error('WhatsApp pairing connection closed before completion.'), { code: this.lastErrorCode, retryable: this.status === 'failed' }));
        this.emitState();
        return;
      }

      if (TERMINAL_CODES.has(code)) {
        this.pendingPairing = null;
        this.status = code === DisconnectReason.multideviceMismatch ? 'failed' : 'logged_out';
        this.appLogger?.warn?.('GATEWAY', 'WhatsApp session terminated', { state: this.status, code: this.lastErrorCode });
      } else {
        if (this.pendingPairing && this.authState?.creds?.registered) {
          this.pendingPairing = null;
        }
        this.status = 'reconnecting';
        this.appLogger?.gateway?.('WhatsApp connection closed — scheduling reconnect', { state: 'reconnecting', code: this.lastErrorCode || 'RESTART_REQUIRED' });
        if (!this.stopped) this.scheduleReconnect(isRestartRequired ? 150 : undefined);
      }
      this.settleConnectionWaiters(Object.assign(new Error('WhatsApp connection closed before becoming ready.'), { code: this.lastErrorCode, retryable: this.status === 'reconnecting' }));
    }
    if (connection === 'open' || connection === 'close') this.emitState();
  }

  settleConnectionWaiters(error, state = null) {
    for (const waiter of this.connectionWaiters) { clearTimeout(waiter.timer); error ? waiter.reject(error) : waiter.resolve(state); }
    this.connectionWaiters.clear();
  }

  waitForConnection(timeoutMs = 30_000) {
    if (this.status === 'paired') return Promise.resolve(this.state());
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, timer: null };
      waiter.timer = setTimeout(() => { this.connectionWaiters.delete(waiter); reject(Object.assign(new Error('Timed out waiting for WhatsApp to reconnect.'), { code: 'NETWORK_TIMEOUT', retryable: true })); }, timeoutMs);
      this.connectionWaiters.add(waiter);
    });
  }

  scheduleReconnect(overrideDelayMs = undefined) {
    clearTimeout(this.reconnectTimer);
    let delayMs;
    if (typeof overrideDelayMs === 'number') {
      delayMs = Math.max(0, overrideDelayMs);
    } else {
      const rateLimitedReconnect = /429|463|503/.test(String(this.lastErrorCode || ''));
      const baseMs = Math.min(20_000, 1000 * (2 ** Math.min(4, this.reconnectAttempt)));
      const floorMs = rateLimitedReconnect ? Math.max(5_000, baseMs) : baseMs;
      const jitterMs = Math.round(Math.random() * Math.min(1500, Math.round(floorMs * 0.3)));
      delayMs = floorMs + jitterMs;
      this.reconnectAttempt += 1;
    }
    const doConnect = this.pendingIdentitySwitch ? this.switchToAndroidIdentity() : this.connect();
    this.reconnectTimer = setTimeout(() => { this.reconnectTimer = null; doConnect.catch(() => {}); }, delayMs);
    this.reconnectTimer.unref?.();
  }

  async extractInboundAttachment(rawMessage, unwrapped, mediaKind, { isViewOnce = false, mediaMessageKey = null } = {}) {
    if (!mediaKind || !unwrapped) return null;
    const mediaInfo = extractMediaInfo(unwrapped);
    const mediaObj = unwrapped[mediaMessageKey || mediaInfo?.key || `${mediaKind}Message`];
    if (!mediaObj || typeof mediaObj !== 'object') return null;
    const rawMime = String(mediaObj.mimetype || '').split(';')[0].trim().toLowerCase();
    const rawFileName = mediaObj.fileName || `${mediaKind}${extensionForMime(rawMime, '')}`;
    const safeFileName = basename(String(rawFileName)).replace(/[^A-Za-z0-9._-]/g, '_') || `${mediaKind}.bin`;
    const ext = extname(safeFileName).toLowerCase();
    const mimetype = (!rawMime || rawMime === 'application/octet-stream') && EXTENSION_MIME_TYPES[ext]
      ? EXTENSION_MIME_TYPES[ext]
      : (rawMime || (mediaKind === 'image' ? 'image/jpeg' : mediaKind === 'sticker' ? 'image/webp' : mediaKind === 'audio' ? 'audio/ogg' : mediaKind === 'video' ? 'video/mp4' : 'application/octet-stream'));
    const declaredBytes = Number(mediaObj.fileLength || 0);
    const canonicalMediaKey = `${mediaKind}Message`;
    const isDirectlyPresent = Boolean(
      rawMessage?.message
      && typeof rawMessage.message === 'object'
      && rawMessage.message[canonicalMediaKey] === mediaObj
    );
    const downloadMessage = isDirectlyPresent
      ? rawMessage
      : { ...rawMessage, message: { [canonicalMediaKey]: mediaObj } };
    const hasDownloadKeys = Boolean(mediaObj.mediaKey || mediaObj.directPath || this.customMediaDownloader);
    if (!hasDownloadKeys || !this.mediaDownloader) {
      return { kind: mediaKind, mimetype, fileName: safeFileName, bytes: declaredBytes || 0, downloaded: false, isViewOnce };
    }
    if (declaredBytes > MAX_MEDIA_DOWNLOAD_BYTES) {
      this.appLogger?.warn?.('MEDIA', 'Skipping oversized inbound WhatsApp attachment', { kind: mediaKind, fileName: safeFileName, bytes: declaredBytes });
      return { kind: mediaKind, mimetype, fileName: safeFileName, bytes: declaredBytes, downloaded: false, error: 'ATTACHMENT_TOO_LARGE', isViewOnce };
    }
    try {
      const ctx = this.sock ? { logger: this.logger, reuploadRequest: this.sock.updateMediaMessage?.bind(this.sock) } : undefined;
      const buf = await this.mediaDownloader(downloadMessage, 'buffer', {}, ctx);
      if (!Buffer.isBuffer(buf) || buf.byteLength === 0) return { kind: mediaKind, mimetype, fileName: safeFileName, bytes: 0, downloaded: false, isViewOnce };
      if (buf.byteLength > MAX_MEDIA_DOWNLOAD_BYTES) {
        return { kind: mediaKind, mimetype, fileName: safeFileName, bytes: buf.byteLength, downloaded: false, error: 'ATTACHMENT_TOO_LARGE', isViewOnce };
      }
      await mkdir(this.mediaDir, { recursive: true, mode: 0o700 });
      const savedName = `${Date.now()}-${randomUUID().slice(0, 8)}-${safeFileName}`;
      const savedPath = join(this.mediaDir, savedName);
      await writeFile(savedPath, buf, { mode: 0o600 });
      const attachment = {
        kind: mediaKind,
        mimetype,
        fileName: safeFileName,
        bytes: buf.byteLength,
        path: savedPath,
        downloaded: true,
        isViewOnce
      };
      if (isTextLikeAttachment(mimetype, safeFileName)) {
        attachment.textPreview = buf.toString('utf8').slice(0, MAX_TEXT_PREVIEW_CHARS);
      } else if (buf.byteLength <= MAX_MODEL_INLINE_BYTES && ['image', 'sticker', 'audio', 'document', 'video'].includes(mediaKind)) {
        attachment.base64 = buf.toString('base64');
      }
      this.appLogger?.media?.('Inbound WhatsApp attachment ready for model', { kind: mediaKind, fileName: safeFileName, mimetype, bytes: buf.byteLength, path: savedPath });
      return attachment;
    } catch (error) {
      this.appLogger?.warn?.('MEDIA', 'Failed to download inbound WhatsApp attachment', { kind: mediaKind, fileName: safeFileName, error: error?.message || 'download failed' });
      return { kind: mediaKind, mimetype, fileName: safeFileName, bytes: declaredBytes || 0, downloaded: false, error: error?.message || 'DOWNLOAD_FAILED', isViewOnce };
    }
  }

  async normalizeInboundMessage(message, {
    rawType = 'notify',
    syncType = null,
    downloadMedia = true,
    includeSelf = false,
    allowRemoteLookup = true
  } = {}) {
    if (!message || typeof message !== 'object') return null;
    const key = message?.key || {};
    const rawJid = key.remoteJid || null;
    if (!rawJid || rawJid === 'status@broadcast' || String(rawJid).endsWith('@newsletter')) return null;
    if (typeof message?.messageStubType === 'number') return null;

    let botUser = jidUser(this.sock?.user?.id || this.authState?.creds?.me?.id || '');
    let botLid = jidUser(
      this.sock?.user?.lid
      || this.authState?.creds?.me?.lid
      || (botUser ? this.phoneToLid.get(`${botUser}@s.whatsapp.net`) : '')
      || ''
    );

    const shape = inspectWhatsAppMessageShape(message);
    if (NON_CONVERSATIONAL_MESSAGE_TYPES.has(shape.waMessageType)) return null;
    const unwrapped = shape.unwrapped;
    const isViewOnce = shape.isViewOnce;
    const mediaKind = shape.mediaKind;
    let text = messageText(message);
    const hadOriginalText = Boolean(text);

    const alternateJid = key.remoteJidAlt;
    const rawParticipant = key.participant || key.participantLid || null;
    const participantAliases = [key.participantAlt, key.participantPn, key.senderPn, key.senderLid].filter(Boolean);
    const alternateParticipantJid = participantAliases.find(value => canonicalPhoneJid(value)) || participantAliases[0] || null;
    if (isLidLikeJid(rawJid)) this.rememberLidPhoneMapping(rawJid, alternateJid);
    if (rawParticipant && isLidLikeJid(rawParticipant)) this.rememberLidPhoneMapping(rawParticipant, alternateParticipantJid || key.senderPn || key.participantPn);
    if (key.senderLid && isLidLikeJid(key.senderLid)) this.rememberLidPhoneMapping(key.senderLid, key.senderPn || alternateParticipantJid);
    if (key.participantLid && isLidLikeJid(key.participantLid)) this.rememberLidPhoneMapping(key.participantLid, key.participantPn || alternateParticipantJid);

    const rawJidInfo = classifyJid(rawJid);
    let chatIdentity = null;
    let jid = rawJid;
    if (isLidLikeJid(rawJid)) {
      const altPn = canonicalPhoneJid(alternateJid);
      if (altPn) {
        jid = altPn;
        chatIdentity = {
          originalJid: rawJid,
          resolvedJid: altPn,
          idType: rawJidInfo.idType,
          resolvedIdType: classifyJid(altPn).idType,
          pnJid: altPn,
          lidJid: rawJid,
          isHosted: rawJidInfo.isHosted,
          isDeviceSpecific: rawJidInfo.isDeviceSpecific,
          status: 'resolved',
          source: 'message_key',
          error: null
        };
      } else if (allowRemoteLookup) {
        const res = await this.identityResolver.resolveIdentity(rawJid);
        if (res.status === 'resolved' && res.pnJid) {
          this.rememberLidPhoneMapping(rawJid, res.pnJid, { persist: false });
          jid = res.pnJid;
          chatIdentity = res;
        } else {
          const fallback = canonicalPhoneJid(this.lidToPhone.get(rawJidInfo.canonicalJid) || '');
          if (fallback) {
            jid = fallback;
            chatIdentity = { ...res, resolvedJid: fallback, resolvedIdType: classifyJid(fallback).idType, pnJid: fallback, status: 'resolved', source: 'cache' };
          } else {
            const remoteFallback = canonicalPhoneJid(await this.resolvePhoneJid(rawJid));
            if (remoteFallback) {
              jid = remoteFallback;
              chatIdentity = { ...res, resolvedJid: remoteFallback, resolvedIdType: classifyJid(remoteFallback).idType, pnJid: remoteFallback, status: 'resolved', source: 'fallback' };
            } else {
              chatIdentity = res;
            }
          }
        }
      } else {
        const cached = canonicalPhoneJid(this.lidToPhone.get(rawJidInfo.canonicalJid) || '');
        if (cached) {
          jid = cached;
          chatIdentity = {
            originalJid: rawJid,
            resolvedJid: cached,
            idType: rawJidInfo.idType,
            resolvedIdType: classifyJid(cached).idType,
            pnJid: cached,
            lidJid: rawJid,
            isHosted: rawJidInfo.isHosted,
            isDeviceSpecific: rawJidInfo.isDeviceSpecific,
            status: 'resolved',
            source: 'cache',
            error: null
          };
        } else {
          chatIdentity = await this.identityResolver.resolveIdentity(rawJid, { allowLookup: true });
          if (chatIdentity.status === 'resolved' && chatIdentity.pnJid) {
            this.rememberLidPhoneMapping(rawJid, chatIdentity.pnJid, { persist: false });
            jid = chatIdentity.pnJid;
          }
        }
      }
    } else {
      chatIdentity = {
        originalJid: rawJid,
        resolvedJid: rawJidInfo.valid ? rawJid : null,
        idType: rawJidInfo.idType,
        resolvedIdType: rawJidInfo.valid ? rawJidInfo.idType : null,
        pnJid: isPnLikeType(rawJidInfo.idType) ? rawJid : null,
        lidJid: null,
        isHosted: rawJidInfo.isHosted,
        isDeviceSpecific: rawJidInfo.isDeviceSpecific,
        status: rawJidInfo.valid ? (isPnLikeType(rawJidInfo.idType) ? 'resolved' : 'passthrough') : 'invalid',
        source: 'input',
        error: null
      };
    }

    if (key.id) {
      this.rememberMessageKey(key, message, jid || undefined);
    }

    const rawSender = alternateParticipantJid || rawParticipant || alternateJid || jid;
    const rawSenderInfo = classifyJid(rawSender);
    let senderJid = canonicalPhoneJid(rawSender) || rawSender;
    let senderIdentity = null;
    if (isLidLikeJid(rawSender)) {
      const cachedSenderPn = canonicalPhoneJid(this.lidToPhone.get(rawSenderInfo.canonicalJid) || '');
      if (cachedSenderPn) {
        senderJid = cachedSenderPn;
        senderIdentity = {
          originalJid: rawSender,
          resolvedJid: cachedSenderPn,
          idType: rawSenderInfo.idType,
          resolvedIdType: classifyJid(cachedSenderPn).idType,
          pnJid: cachedSenderPn,
          lidJid: rawSender,
          isHosted: rawSenderInfo.isHosted,
          isDeviceSpecific: rawSenderInfo.isDeviceSpecific,
          status: 'resolved',
          source: 'cache',
          error: null
        };
      } else {
        const res = await this.identityResolver.resolveIdentity(rawSender);
        if (res.status === 'resolved' && res.pnJid) {
          this.rememberLidPhoneMapping(rawSender, res.pnJid, { persist: false });
          senderJid = res.pnJid;
          senderIdentity = res;
        } else if (allowRemoteLookup) {
          const fallback = await this.resolvePhoneJid(rawSender, { groupJid: jid?.endsWith('@g.us') ? jid : null });
          const fallbackPn = canonicalPhoneJid(fallback);
          if (fallbackPn) {
            senderJid = fallbackPn;
            senderIdentity = {
              ...res,
              resolvedJid: fallbackPn,
              resolvedIdType: classifyJid(fallbackPn).idType,
              pnJid: fallbackPn,
              status: 'resolved',
              source: 'group_metadata'
            };
          } else {
            senderIdentity = res;
          }
        } else {
          senderIdentity = res;
        }
      }
    } else if (rawSenderInfo.valid && isPnLikeType(rawSenderInfo.idType)) {
      senderIdentity = {
        originalJid: rawSender,
        resolvedJid: rawSender,
        idType: rawSenderInfo.idType,
        resolvedIdType: rawSenderInfo.idType,
        pnJid: rawSender,
        lidJid: isLidLikeJid(rawParticipant) ? rawParticipant : (isLidLikeJid(key.senderLid) ? key.senderLid : null),
        isHosted: rawSenderInfo.isHosted,
        isDeviceSpecific: rawSenderInfo.isDeviceSpecific,
        status: 'resolved',
        source: 'input',
        error: null
      };
    } else {
      senderIdentity = {
        originalJid: rawSender || null,
        resolvedJid: null,
        idType: rawSenderInfo.idType,
        resolvedIdType: null,
        pnJid: null,
        lidJid: null,
        isHosted: rawSenderInfo.isHosted,
        isDeviceSpecific: rawSenderInfo.isDeviceSpecific,
        status: rawSenderInfo.valid ? 'passthrough' : 'invalid',
        source: 'input',
        error: null
      };
    }

    const inboundPollCreation = key.id && jid ? extractPollCreationData(message) : null;
    if (inboundPollCreation) {
      const pollGroupMeta = jid.endsWith('@g.us') ? this.getCachedGroupMetadata(jid) : null;
      const mePn = identityJid(this.sock?.user?.id || this.authState?.creds?.me?.id || '');
      const meLid = identityJid(this.sock?.user?.lid || this.authState?.creds?.me?.lid || (mePn ? this.phoneToLid.get(mePn) : '') || '');
      const isGroupLid = jid.endsWith('@g.us') && (pollGroupMeta?.addressingMode || 'lid') === 'lid' && Boolean(meLid);
      const isDmLid = !jid.endsWith('@g.us') && Boolean(rawJid.endsWith('@lid')) && Boolean(meLid);
      this.recordPollCreation({
        messageId: key.id,
        jid,
        rawRemoteJid: rawJid || jid,
        question: inboundPollCreation.question,
        options: inboundPollCreation.options,
        selectableCount: inboundPollCreation.selectableCount,
        encKey: inboundPollCreation.encKey,
        pollType: inboundPollCreation.pollType,
        correctAnswer: inboundPollCreation.correctAnswer,
        isImagePoll: inboundPollCreation.isImagePoll,
        hideVoter: inboundPollCreation.hideVoter,
        canAddOption: inboundPollCreation.canAddOption,
        creatorJid: key.fromMe
          ? ((isGroupLid || isDmLid) ? meLid : (mePn || jid))
          : (rawParticipant || rawJid || senderJid || jid),
        serverId: key.server_id || key.serverId || null
      });
    }

    const pushName = typeof message?.pushName === 'string' ? message.pushName.trim() : '';
    if (pushName) {
      this.recordContactName(senderJid, pushName);
      if (rawParticipant) this.recordContactName(rawParticipant, pushName);
    }

    if (jid?.endsWith('@g.us') && (rawParticipant || senderJid)) {
      const groupMap = this.groupParticipants.get(jid) || new Map();
      const participantKey = rawParticipant || senderJid;
      const participantIds = [participantKey, senderJid, ...participantAliases].map(identityJid).filter(Boolean);
      const matched = [...groupMap.entries()].find(([, entry]) =>
        participantIds.some(candidate => [entry?.id, entry?.lid, entry?.pn, ...(entry?.aliases || [])].map(identityJid).includes(candidate))
      );
      const mapKey = matched?.[0] || participantKey;
      const prev = matched?.[1] || groupMap.get(mapKey) || {};
      const aliases = [...new Set([...(prev.aliases || []), ...participantIds].map(identityJid).filter(Boolean))];
      groupMap.set(mapKey, {
        ...prev,
        id: prev.id || participantKey,
        aliases,
        lid: aliases.find(value => value.endsWith('@lid')) || prev.lid || null,
        pn: aliases.find(value => value.endsWith('@s.whatsapp.net')) || prev.pn || null,
        name: pushName || prev.name || aliases.map(alias => this.lookupName(alias)).find(Boolean) || '',
        user: jidUser(prev.id || participantKey)
      });
      this.groupParticipants.set(jid, groupMap);
    }

    const senderUser = jidUser(rawSender) || jidUser(senderJid);
    const participantUser = jidUser(rawParticipant);
    const isSelfSender = Boolean(
      key.fromMe
      || (senderUser && ((botUser && senderUser === botUser) || (botLid && senderUser === botLid)))
      || (participantUser && ((botUser && participantUser === botUser) || (botLid && participantUser === botLid)))
      || (key.id && this.isSelfMessageId(key.id))
    );

    const isUnavailableViewOnce = Boolean(!text && !mediaKind && isViewOnce && key.isViewOnce);
    if (isUnavailableViewOnce) {
      text = '[View-once message — media withheld by WhatsApp for this linked device]';
    }
    if (!text && !mediaKind && shape.waMessageType !== 'unknown' && shape.waMessageType !== 'protocolStub'
      && !NON_CONVERSATIONAL_MESSAGE_TYPES.has(shape.waMessageType)) {
      text = collectUserFacingMessageText(unwrapped) || `[WhatsApp ${humanizeMessageType(shape.waMessageType)} message received]`;
    }

    if (!downloadMedia && mediaKind) {
      // Lightweight sync strictly skips downloading media blobs and substitutes a compact placeholder when captionless.
      this.historySyncState.skippedMediaDownloads += 1;
      if (!text) {
        const docFileName = unwrapped?.documentMessage?.fileName || '';
        text = shape.isVoiceNote
          ? '[Voice note]'
          : (docFileName ? `[${mediaKind}: ${docFileName}]` : `[${mediaKind} attachment]`);
      }
    }

    if ((!text && !mediaKind) || !jid || (isSelfSender && !includeSelf)) {
      return null;
    }
    if (downloadMedia && !isSelfSender) {
      this.antiBan.recordInbound(jid);
    }

    const contextInfo = extractContextInfo(unwrapped);
    const mentionedJids = Array.isArray(contextInfo?.mentionedJid) ? contextInfo.mentionedJid.filter(j => typeof j === 'string' && j.trim()) : [];
    const targetGroupJid = jid.endsWith('@g.us') ? jid : null;
    if (allowRemoteLookup && targetGroupJid && !botLid && mentionedJids.some(isLidLikeJid)) {
      if (!this.getCachedGroupMetadata(targetGroupJid) && this.sock?.groupMetadata) {
        try {
          const meta = await this.sock.groupMetadata(targetGroupJid);
          if (meta) this.rememberGroupMetadata(meta);
        } catch {}
      }
      if (botUser) {
        botLid = botLid || jidUser(this.phoneToLid.get(`${botUser}@s.whatsapp.net`) || '');
      }
    }

    const boundedMentions = mentionedJids.slice(0, 30);
    const mentionResolutionMap = boundedMentions.length
      ? await this.identityResolver.resolveMany(boundedMentions, { allowLookup: true })
      : new Map();
    if (allowRemoteLookup && targetGroupJid && boundedMentions.length) {
      await Promise.allSettled(
        boundedMentions
          .filter(item => {
            if (!isLidLikeJid(item)) return false;
            const res = mentionResolutionMap.get(item);
            return !res || (res.status !== 'resolved' && !this.lidToPhone.has(identityJid(item)));
          })
          .slice(0, 10)
          .map(async item => {
            const resolved = await this.resolvePhoneJid(item, { groupJid: targetGroupJid });
            const resolvedPn = canonicalPhoneJid(resolved);
            if (resolvedPn) {
              const info = classifyJid(item);
              mentionResolutionMap.set(item, {
                originalJid: item,
                resolvedJid: resolvedPn,
                idType: info.idType,
                resolvedIdType: classifyJid(resolvedPn).idType,
                pnJid: resolvedPn,
                lidJid: item,
                user: info.user,
                device: info.device,
                server: info.server,
                domainType: info.domainType,
                isHosted: info.isHosted,
                isDeviceSpecific: info.isDeviceSpecific,
                status: 'resolved',
                source: 'group_metadata',
                error: null
              });
            }
          })
      );
      if (botUser) {
        botLid = botLid || jidUser(this.phoneToLid.get(`${botUser}@s.whatsapp.net`) || '');
      }
    }

    const isSelfMention = item => {
      const info = classifyJid(item);
      if (!info.valid) return false;
      const normalizedItem = info.canonicalJid;
      if (isPnLikeType(info.idType) && botUser && info.user === botUser) return true;
      if (isLidLikeType(info.idType) && botLid && info.user === botLid) return true;
      const resolved = mentionResolutionMap.get(item);
      if (resolved?.status === 'resolved' && resolved.pnJid && botUser) {
        const pnInfo = classifyJid(resolved.pnJid);
        if (pnInfo.valid && isPnLikeType(pnInfo.idType) && pnInfo.user === botUser) return true;
      }
      if (isLidLikeType(info.idType) && normalizedItem && botUser) {
        const mappedPhone = canonicalPhoneJid(this.lidToPhone.get(normalizedItem));
        const mappedInfo = classifyJid(mappedPhone);
        if (mappedInfo.valid && isPnLikeType(mappedInfo.idType) && mappedInfo.user === botUser) return true;
      }
      return false;
    };
    const mentionedSelf = boundedMentions.some(isSelfMention);
    const mentionedOther = boundedMentions.some(item => !isSelfMention(item));
    const mentionedAll = Boolean(contextInfo?.nonJidMentions);

    const quotedMessageId = contextInfo?.stanzaId || '';
    const quotedParticipant = contextInfo?.participant || '';
    const quotedUser = jidUser(quotedParticipant);
    const quotedRecord = quotedMessageId
      ? (this.recentMessages.get(`${jid}:${quotedMessageId}`) || this.recentMessages.get(`id:${quotedMessageId}`) || null)
      : null;
    const repliedToSelf = Boolean(
      (quotedUser && ((botUser && quotedUser === botUser) || (botLid && quotedUser === botLid)))
      || quotedRecord?.key?.fromMe === true
      || (quotedMessageId && this.isSelfMessageId(quotedMessageId))
    );
    if (quotedMessageId && contextInfo?.quotedMessage && !quotedRecord) {
      const quotedWrapper = {
        key: {
          remoteJid: jid,
          id: quotedMessageId,
          fromMe: repliedToSelf,
          ...(quotedParticipant ? { participant: quotedParticipant } : {})
        },
        message: contextInfo.quotedMessage
      };
      this.rememberMessageKey(quotedWrapper.key, quotedWrapper, jid);
    }

    const mentionsAndQuotedTask = async () => {
      if (text && boundedMentions.length) {
        if (allowRemoteLookup && targetGroupJid) await this.fetchGroupParticipants(targetGroupJid);
        for (const mJid of boundedMentions) {
          const u = jidUser(mJid);
          if (!u) continue;
          const res = mentionResolutionMap.get(mJid);
          const label = isSelfMention(mJid)
            ? 'EMMA'
            : (this.lookupName(mJid) || (res?.pnJid ? this.lookupName(res.pnJid) : '') || (res?.lidJid ? this.lookupName(res.lidJid) : ''));
          if (label) {
            text = text.replace(new RegExp(`@${escapeRegex(u)}\\b`, 'g'), `@${label}`);
          }
        }
      }
      const resolvedContacts = await Promise.all(
        boundedMentions.map(async mentionedJid => {
          if (isSelfMention(mentionedJid)) return null;
          const info = classifyJid(mentionedJid);
          let resolution = mentionResolutionMap.get(mentionedJid) || null;
          let phoneNumber = getTrustedPhoneNumber(resolution);
          if (!phoneNumber && isLidLikeType(info.idType) && allowRemoteLookup) {
            const fallbackPn = canonicalPhoneJid(await this.resolvePhoneJid(mentionedJid, { groupJid: targetGroupJid }));
            if (fallbackPn) {
              phoneNumber = getTrustedPhoneNumber(fallbackPn);
              resolution = {
                ...(resolution || {}),
                originalJid: mentionedJid,
                resolvedJid: fallbackPn,
                idType: info.idType,
                resolvedIdType: classifyJid(fallbackPn).idType,
                pnJid: fallbackPn,
                lidJid: mentionedJid,
                status: 'resolved',
                source: 'fallback',
                error: null
              };
            }
          }
          if (!phoneNumber && isLidLikeType(info.idType) && info.canonicalJid) {
            const cachedPn = canonicalPhoneJid(this.lidToPhone.get(info.canonicalJid) || '');
            if (cachedPn) {
              phoneNumber = getTrustedPhoneNumber(cachedPn);
              resolution = {
                ...(resolution || {}),
                originalJid: mentionedJid,
                resolvedJid: cachedPn,
                idType: info.idType,
                resolvedIdType: classifyJid(cachedPn).idType,
                pnJid: cachedPn,
                lidJid: mentionedJid,
                status: 'resolved',
                source: 'cache',
                error: null
              };
            }
          }
          if (!phoneNumber && isPnLikeType(info.idType)) {
            phoneNumber = getTrustedPhoneNumber(mentionedJid);
          }
          const pnJid = resolution?.pnJid || (phoneNumber ? (info.isHosted ? `${phoneNumber}@hosted` : `${phoneNumber}@s.whatsapp.net`) : null);
          const lidJid = resolution?.lidJid || (isLidLikeType(info.idType) ? mentionedJid : null);
          const displayName = this.lookupName(mentionedJid)
            || (pnJid ? this.lookupName(pnJid) : '')
            || (lidJid ? this.lookupName(lidJid) : '')
            || '';
          return {
            name: displayName,
            jid: mentionedJid,
            originalJid: mentionedJid,
            resolvedJid: resolution?.resolvedJid || pnJid || null,
            pnJid,
            lidJid,
            phoneNumber: phoneNumber || null,
            idType: resolution?.idType || info.idType,
            status: resolution?.status || (phoneNumber ? 'resolved' : (info.valid ? 'unresolved' : 'invalid')),
            isHosted: Boolean(info.isHosted),
            isDeviceSpecific: Boolean(info.isDeviceSpecific),
            user: info.user || jidUser(mentionedJid) || ''
          };
        })
      );
      return resolvedContacts.filter(Boolean);
    };

    const attachmentsTask = async () => {
      if (!downloadMedia) return [];
      const downloadedAttachment = shape.mediaInfo
        ? await this.extractInboundAttachment(message, unwrapped, mediaKind, { isViewOnce, mediaMessageKey: shape.mediaInfo.key })
        : null;
      const list = downloadedAttachment ? [downloadedAttachment] : [];
      if (!downloadedAttachment && contextInfo?.quotedMessage) {
        const quotedMsgContainer = {
          key: {
            remoteJid: jid,
            id: quotedMessageId || randomUUID(),
            fromMe: repliedToSelf,
            ...(quotedParticipant ? { participant: quotedParticipant } : {})
          },
          message: contextInfo.quotedMessage
        };
        const quotedUnwrapped = unwrapMessage(quotedMsgContainer);
        const quotedMediaInfo = extractMediaInfo(quotedUnwrapped);
        const quotedMediaKind = extractMediaKind(quotedUnwrapped);
        if (quotedMediaInfo) {
          const quotedAttachment = await this.extractInboundAttachment(
            quotedMsgContainer,
            quotedUnwrapped,
            quotedMediaKind,
            { isViewOnce: isViewOnceMessage(quotedMsgContainer, quotedUnwrapped), mediaMessageKey: quotedMediaInfo.key }
          );
          if (quotedAttachment) {
            quotedAttachment.fromQuotedMessage = true;
            if (quotedMessageId) quotedAttachment.sourceMessageId = quotedMessageId;
            list.push(quotedAttachment);
          }
        }
      }
      return list;
    };

    const [mentionedContacts, attachments] = await Promise.all([mentionsAndQuotedTask(), attachmentsTask()]);

    const quotedSenderName = repliedToSelf
      ? 'EMMA'
      : (quotedParticipant ? this.lookupName(quotedParticipant) : '');
    let quotedText = contextInfo?.quotedMessage ? messageText({ message: contextInfo.quotedMessage }) : '';
    if (quotedText) {
      const quotedCtx = extractContextInfo(contextInfo?.quotedMessage);
      const quotedMentions = Array.isArray(quotedCtx?.mentionedJid) ? quotedCtx.mentionedJid : [];
      for (const mJid of quotedMentions) {
        const u = jidUser(mJid);
        if (!u) continue;
        const label = isSelfMention(mJid) ? 'EMMA' : this.lookupName(mJid);
        if (label) quotedText = quotedText.replace(new RegExp(`@${escapeRegex(u)}\\b`, 'g'), `@${label}`);
      }
      if (botUser) quotedText = quotedText.replace(new RegExp(`@${escapeRegex(botUser)}\\b`, 'g'), '@EMMA');
      if (botLid) quotedText = quotedText.replace(new RegExp(`@${escapeRegex(botLid)}\\b`, 'g'), '@EMMA');
      quotedText = quotedText.replace(/@(\d{10,20})\b/g, (match, digits) => {
        const label = this.lookupName(`${digits}@s.whatsapp.net`) || this.lookupName(`${digits}@lid`);
        return label ? `@${label}` : match;
      });
    }

    const fileName = unwrapped?.documentMessage?.fileName || '';
    const rawTs = Number(message?.messageTimestamp?.low ?? message?.messageTimestamp ?? 0);
    const timestampSec = Number.isFinite(rawTs) && rawTs > 0 ? rawTs : Math.floor(Date.now() / 1000);
    const timestampIso = new Date(timestampSec * 1000).toISOString();

    const payload = downloadMedia
      ? {
          messageId: key.id || randomUUID(),
          chatId: jid,
          senderJid,
          text,
          timestamp: message.messageTimestamp || timestampSec,
          rawType
        }
      : {
          messageId: key.id || null,
          chatId: jid,
          senderJid: senderJid || jid,
          senderId: senderJid || jid,
          senderName: isSelfSender ? 'EMMA' : (pushName || this.lookupName(senderJid) || ''),
          fromSelf: isSelfSender,
          mediaKind: mediaKind || null,
          syncType: String(syncType || 'RECENT'),
          timestampSec,
          timestampIso,
          text: String(text).slice(0, 1200),
          rawType,
          timestamp: message.messageTimestamp || timestampSec
        };

    Object.defineProperty(payload, 'meta', {
      value: {
        socketEvent: 'messages.upsert',
        waMessageType: isUnavailableViewOnce && shape.waMessageType === 'unknown' ? 'unavailableViewOnce' : shape.waMessageType,
        wrapperTypes: shape.wrapperTypes,
        isVoiceNote: shape.isVoiceNote,
        pushName,
        rawRemoteJid: rawJid,
        rawParticipant: rawParticipant || null,
        senderLid: (rawParticipant && isLidLikeJid(rawParticipant)) ? rawParticipant : (isLidLikeJid(rawJid) ? rawJid : (isLidLikeJid(key.senderLid) ? key.senderLid : null)),
        senderIdentity,
        chatIdentity,
        quotedMessageId,
        quotedText: quotedText ? String(quotedText).slice(0, 500) : '',
        quotedSenderName,
        mentionedSelf,
        mentionedOther,
        mentionedAll,
        mentionedJids,
        mentionedContacts,
        repliedToSelf,
        mediaKind,
        isViewOnce,
        viewOnceUnavailable: isUnavailableViewOnce,
        fileName: fileName || attachments[0]?.fileName || '',
        attachments,
        isMediaOnly: Boolean(!hadOriginalText && mediaKind),
        fromSelf: isSelfSender,
        botNumber: botUser || null,
        botLid: botLid || null,
        ...(!downloadMedia ? { historySync: true, lightweight: true, syncType: String(syncType || 'RECENT') } : {})
      },
      enumerable: false
    });
    return payload;
  }

  async extractLightweightHistoryRecord(message, { syncType = 'RECENT', rawType = 'history', allowRemoteLookup = false } = {}) {
    return this.normalizeInboundMessage(message, {
      rawType,
      syncType,
      downloadMedia: false,
      includeSelf: true,
      allowRemoteLookup
    });
  }

  async handleHistorySyncPayload(history = {}, { trigger = 'socket_history_set' } = {}) {
    if (!history || typeof history !== 'object') return { ingested: 0, chatsCount: 0, contactsCount: 0 };
    for (const mapping of Array.isArray(history.lidPnMappings) ? history.lidPnMappings : []) {
      if (mapping?.lid && mapping?.pn) this.rememberLidPhoneMapping(mapping.lid, mapping.pn);
    }
    for (const chat of Array.isArray(history.chats) ? history.chats : []) {
      if (chat?.id?.endsWith('@g.us') && (chat.subject || chat.name)) {
        this.rememberGroupMetadata({ id: chat.id, subject: chat.subject || chat.name, ...(Array.isArray(chat.participants) ? { participants: chat.participants } : {}) });
      }
      const chatDisplay = chat?.name || chat?.displayName || '';
      if (chat?.id && chatDisplay && !chat.id.endsWith('@g.us')) {
        this.recordContactName(chat.id, chatDisplay);
      }
    }
    const contacts = Array.isArray(history.contacts) ? history.contacts : [];
    if (contacts.length > 0) {
      await this.trackContactHydration(contacts).catch(() => {});
    }

    const rawMessages = Array.isArray(history.messages) ? history.messages : [];
    const syncType = history.syncType ?? trigger;
    const isAppendTrigger = trigger === 'socket_append';
    if (isAppendTrigger && this.pendingContactHydrations.size) {
      await Promise.allSettled([...this.pendingContactHydrations]);
    }
    const normalizedMessages = [];
    for (const item of rawMessages) {
      const msg = (item?.message && item.message.key) ? item.message : item;
      const record = await this.normalizeInboundMessage(msg, {
        rawType: isAppendTrigger ? 'append' : 'history',
        syncType,
        downloadMedia: false,
        includeSelf: true,
        allowRemoteLookup: isAppendTrigger
      });
      if (record) normalizedMessages.push(record);
    }

    let persisted = { inserted: 0, skippedDuplicate: 0, chatsTouched: 0 };
    if (normalizedMessages.length > 0 && typeof this.onHistorySync === 'function') {
      try {
        const res = await this.onHistorySync({
          trigger,
          syncType: String(syncType),
          isLatest: Boolean(history.isLatest),
          chatsCount: Array.isArray(history.chats) ? history.chats.length : 0,
          contactsCount: contacts.length,
          messages: normalizedMessages
        });
        if (res && typeof res === 'object') persisted = { ...persisted, ...res };
      } catch (error) {
        this.historySyncState.lastError = error?.message || 'HISTORY_SYNC_PERSIST_FAILED';
        this.logger?.warn?.({ errorCode: error?.code || 'HISTORY_SYNC_PERSIST_FAILED' }, 'Failed to persist lightweight WhatsApp history batch');
      }
    }

    this.historySyncState.totalBatches += 1;
    this.historySyncState.totalMessagesSynced += persisted.inserted || normalizedMessages.length;
    this.historySyncState.totalChatsTouched += persisted.chatsTouched || new Set(normalizedMessages.map(m => m.chatId)).size;
    return {
      ingested: normalizedMessages.length,
      inserted: persisted.inserted,
      skippedDuplicate: persisted.skippedDuplicate,
      chatsTouched: persisted.chatsTouched,
      chatsCount: Array.isArray(history.chats) ? history.chats.length : 0,
      contactsCount: contacts.length
    };
  }

  async runLightweightHistorySync({ trigger = 'reconnect', force = false } = {}) {
    if (!this.historySyncConfig.enabled) return { skipped: true, reason: 'disabled' };
    if (this.stopped || !this.sock || this.status !== 'paired') return { skipped: true, reason: 'not_paired' };
    if (this.historySyncInFlight) return this.historySyncInFlight;
    const now = Date.now();
    if (!force && !this.historySyncState.lastError && this.historySyncState.lastSyncMs > 0 && (now - this.historySyncState.lastSyncMs) < this.historySyncConfig.cooldownMs) {
      return { skipped: true, reason: 'cooldown' };
    }

    const work = (async () => {
      this.historySyncState.inProgress = true;
      this.historySyncState.lastError = null;
      const startedAt = Date.now();
      const batchesBefore = this.historySyncState.totalBatches;
      let mode = 'passive_ready';
      let onDemandRequested = false;
      let anchorFetchesRequested = 0;

      try {
        if (typeof this.sock?.requestRecentConversationsOnDemand === 'function') {
          try {
            await withOperationTimeout(
              () => this.sock.requestRecentConversationsOnDemand({
                conversationCount: this.historySyncConfig.conversationCount,
                messagesPerConversation: this.historySyncConfig.messagesPerConversation
              }),
              15_000
            );
            onDemandRequested = true;
            mode = 'on_demand_recent';
          } catch (error) {
            this.historySyncState.lastError = error?.message || 'ON_DEMAND_SYNC_FAILED';
          }
        }

        const receivedImmediateBatches = this.historySyncState.totalBatches > batchesBefore;
        if ((!onDemandRequested || force || !receivedImmediateBatches) && typeof this.sock?.fetchMessageHistory === 'function') {
          let anchors = [];
          try {
            const loaded = await this.getHistorySyncAnchors?.({ limit: this.historySyncConfig.anchorChatsLimit });
            if (Array.isArray(loaded)) anchors = loaded;
          } catch {}
          if (anchors.length === 0 && this.recentMessages.size > 0) {
            const byChat = new Map();
            for (const stored of this.recentMessages.values()) {
              const k = stored?.key;
              if (!k?.id || !k?.remoteJid || k.remoteJid === 'status@broadcast' || String(k.remoteJid).endsWith('@newsletter')) continue;
              const tsSec = Number(stored?.message?.messageTimestamp?.low ?? stored?.message?.messageTimestamp ?? 0);
              const tsMs = tsSec > 0 ? tsSec * 1000 : Date.now();
              byChat.set(k.remoteJid, { chatId: k.remoteJid, messageId: k.id, fromMe: Boolean(k.fromMe), timestampMs: tsMs });
            }
            anchors = [...byChat.values()].slice(0, this.historySyncConfig.anchorChatsLimit);
          }

          for (const anchor of anchors.slice(0, this.historySyncConfig.anchorChatsLimit)) {
            if (this.stopped || this.status !== 'paired' || !this.sock) break;
            try {
              await withOperationTimeout(
                () => this.sock.fetchMessageHistory(
                  this.historySyncConfig.perChatMessagesCount,
                  { remoteJid: anchor.chatId, id: anchor.messageId, fromMe: Boolean(anchor.fromMe) },
                  anchor.timestampMs || Date.now()
                ),
                10_000
              );
              anchorFetchesRequested += 1;
            } catch (error) {
              this.historySyncState.lastError = error?.message || 'ANCHOR_HISTORY_FETCH_FAILED';
              break;
            }
          }
          if (anchorFetchesRequested > 0) {
            mode = onDemandRequested ? 'on_demand_and_anchors' : 'anchor_fetch';
          }
        }

        const completedAtMs = Date.now();
        this.historySyncState.lastSyncMs = completedAtMs;
        this.historySyncState.lastSyncAt = new Date(completedAtMs).toISOString();
        this.historySyncState.lastTrigger = trigger;
        this.historySyncState.lastMode = mode;
        this.historySyncState.totalSyncRuns += 1;
        return {
          ok: true,
          lightweight: true,
          trigger,
          mode,
          onDemandRequested,
          anchorFetchesRequested,
          durationMs: completedAtMs - startedAt
        };
      } finally {
        this.historySyncState.inProgress = false;
        if (this.historySyncInFlight === work) this.historySyncInFlight = null;
      }
    })();

    this.historySyncInFlight = work;
    return work;
  }

  async handleMessages({ messages, type }) {
    const batch = Array.isArray(messages) ? messages : [];
    const regularMessages = [];
    for (const message of batch) {
      const histNotification = getHistoryMsg(message?.message);
      if (histNotification) {
        const syncType = histNotification.syncType;
        const alreadyHandledByLib = PROCESSABLE_HISTORY_TYPES.includes(syncType);
        if (!alreadyHandledByLib && syncType !== 2 && syncType !== 1) {
          const dedupeId = message?.key?.id ? `histsync:${message.key.id}` : '';
          if (!dedupeId || this.rememberRecentEventKey(dedupeId, 60_000)) {
            try {
              const processor = this.historySyncProcessor || downloadAndProcessHistorySyncNotification;
              const data = await processor(histNotification, this.sock?.options || {}, this.logger);
              if (data?.lidPnMappings?.length) {
                await this.identityResolver.storeMappings(data.lidPnMappings).catch(() => {});
              }
              if (data) {
                await this.handleHistorySyncPayload(data, { trigger: 'socket_history_notification' });
              }
            } catch (error) {
              this.historySyncState.lastError = error?.message || 'HISTORY_NOTIFICATION_SYNC_FAILED';
              this.logger?.warn?.({ errorCode: error?.code || 'HISTORY_NOTIFICATION_SYNC_FAILED', syncType }, 'Failed to download history sync notification');
            }
          }
        }
        continue;
      }
      regularMessages.push(message);
    }

    if (type === 'append') {
      if (regularMessages.length > 0) {
        await this.handleHistorySyncPayload({ messages: regularMessages, syncType: 'APPEND' }, { trigger: 'socket_append' });
      }
      return;
    }
    if (type !== 'notify' || regularMessages.length === 0) return;
    if (this.pendingContactHydrations.size) await Promise.allSettled([...this.pendingContactHydrations]);

    const perChatOrder = new Map();
    const messageSlots = regularMessages.map(message => {
      const key = message?.key || {};
      const chatOrderKey = canonicalPhoneJid(key.remoteJidAlt) || key.remoteJid || '__default__';
      let chatState = perChatOrder.get(chatOrderKey);
      if (!chatState) {
        chatState = { cursor: 0, slots: [] };
        perChatOrder.set(chatOrderKey, chatState);
      }
      const slot = { ready: false, skipped: false, payload: null };
      chatState.slots.push(slot);
      return { message, slot, chatState };
    });

    const drainChatSlots = chatState => {
      while (chatState.cursor < chatState.slots.length) {
        const entry = chatState.slots[chatState.cursor];
        if (!entry.ready) break;
        chatState.cursor += 1;
        if (!entry.skipped && entry.payload) {
          Promise.resolve(this.onMessage?.(entry.payload)).catch(error =>
            this.logger?.error?.({ errorCode: error?.code || 'INBOUND_HANDLER_FAILED' }, 'Inbound message handling failed')
          );
        }
      }
    };

    await Promise.allSettled(messageSlots.map(async ({ message, slot, chatState }) => {
      try {
        const payload = await this.normalizeInboundMessage(message, {
          rawType: type,
          downloadMedia: true,
          includeSelf: false,
          allowRemoteLookup: true
        });
        if (!payload) {
          slot.skipped = true;
          return;
        }
        slot.payload = payload;
      } catch (error) {
        slot.skipped = true;
        this.logger?.error?.({ errorCode: error?.code || 'INBOUND_PREP_FAILED', message: error?.message }, 'Inbound message preparation failed');
      } finally {
        slot.ready = true;
        drainChatSlots(chatState);
      }
    }));
  }

  async startFreshPairing({ phoneNumber = '', method = 'code', deviceProfile = this.browserProfile } = {}) {
    if (!['code', 'qr'].includes(method)) throw Object.assign(new Error('Choose phone-number code or QR pairing.'), { code: 'PAIRING_METHOD_INVALID' });
    if (method === 'code' && (!phoneNumber || !/^\d{8,15}$/.test(phoneNumber))) throw Object.assign(new Error('Enter a phone number with country code and digits only.'), { code: 'PHONE_NUMBER_INVALID' });
    if (!['android', 'desktop'].includes(deviceProfile)) throw Object.assign(new Error('Choose Android companion or desktop device profile.'), { code: 'PAIRING_PROFILE_INVALID' });
    if (this.status === 'paired' || this.authState?.creds?.registered) throw Object.assign(new Error('A registered session already exists.'), { code: 'PAIRING_STATE_CONFLICT' });
    // Force Web browser identity for fresh installs per pairing architecture.
    // Existing credentials use Android identity directly (set in initialize()).
    if (!this.authState?.creds?.registered) {
        deviceProfile = 'desktop';
    }
    this.browserProfile = deviceProfile;
    if (!this.browserOverridden) this.browser = browserForProfile(deviceProfile);
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.stopped = false;
    this.pairingRetries = 0;
    this.lastErrorCode = null;
    if (this.authState?.creds?.me || ['failed', 'logged_out'].includes(this.status) || this.sock) {
      const prev = this.sock;
      this.sock = null;
      if (prev) { try { prev.end?.(); } catch {} }
      await rm(this.authDir, { recursive: true, force: true });
      await mkdir(this.authDir, { recursive: true, mode: 0o700 });
      await chmod(this.authDir, 0o700).catch(() => {});
      this.authState = null;
      this.saveCreds = null;
    }
    this.pendingPairing = { ...(method === 'code' ? { phoneNumber } : {}), method, deviceProfile, code: null, qrDataUrl: null, requesting: false, versionRefreshedOn405: false, expiresAt: new Date(Date.now() + 120_000).toISOString(), mode: 'baileys' };
    if (this.socketFactory === makeWASocket && this.versionFetcher && process.env.EMMA_WA_UPDATE_ON_BOOT !== '0') {
      await this.refreshWaVersion({ force: !this.waVersion });
    }
    await this.connect();
    const deadline = Date.now() + 30_000;
    while (this.pendingPairing && !(method === 'qr' ? this.pendingPairing.qrDataUrl : this.pendingPairing.code) && !this.stopped && !['failed', 'logged_out'].includes(this.status) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    if (!(method === 'qr' ? this.pendingPairing?.qrDataUrl : this.pendingPairing?.code)) {
      const code = this.lastErrorCode || (this.status === 'failed' || this.status === 'logged_out' ? (method === 'qr' ? 'QR_PAIRING_FAILED' : 'PAIRING_CODE_REQUEST_FAILED') : (method === 'qr' ? 'QR_PAIRING_TIMEOUT' : 'PAIRING_CODE_TIMEOUT'));
      const retryable = this.status !== 'logged_out';
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
      this.pendingPairing = null;
      const socket = this.sock;
      this.sock = null;
      if (socket) { try { socket.end?.(); } catch {} }
      if (this.status === 'pairing' || this.status === 'reconnecting') {
        this.status = 'failed';
        this.lastErrorCode = code;
        this.emitState();
      }
      throw Object.assign(new Error(code === 'PAIRING_CODE_TIMEOUT' ? 'Baileys did not provide a pairing code in time.' : code === 'QR_PAIRING_TIMEOUT' ? 'Baileys did not provide a QR code in time.' : `WhatsApp pairing failed (${code}).`), { code, retryable });
    }
    return { ...(method === 'qr' ? { qrDataUrl: this.pendingPairing.qrDataUrl } : { code: this.pendingPairing.code }), expiresAt: this.pendingPairing.expiresAt, mode: 'baileys', method, deviceProfile };
  }

  pendingPairingState() { return this.pendingPairing && Date.parse(this.pendingPairing.expiresAt) > Date.now() ? { ...(this.pendingPairing.method === 'qr' ? { qrDataUrl: this.pendingPairing.qrDataUrl } : { code: this.pendingPairing.code }), method: this.pendingPairing.method, deviceProfile: this.pendingPairing.deviceProfile, expiresAt: this.pendingPairing.expiresAt, mode: this.kind } : null; }
  async completePairing() { return { sessionHint: 'Waiting for the phone to confirm the Baileys pairing code.' }; }
  async reconnect() {
    if (!this.authState?.creds?.registered) {
      await mkdir(this.authDir, { recursive: true, mode: 0o700 });
      const auth = await this.authStateLoader(this.authDir);
      this.authState = auth.state;
      this.saveCreds = auth.saveCreds;
    }
    if (!this.authState?.creds?.registered) throw Object.assign(new Error('No registered WhatsApp session exists to reconnect.'), { code: 'SESSION_NOT_PAIRED' });
    this.stopped = false;
    this.reconnectAttempt = 0;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    await this.connect();
    await this.waitForConnection();
    return { sessionHint: 'WhatsApp session reconnected.' };
  }
  async sendTyping(jid, state) { if (!this.sock || this.status !== 'paired') throw Object.assign(new Error('Baileys session is not connected.'), { code: 'SESSION_NOT_PAIRED' }); if (!['composing', 'paused'].includes(state)) throw Object.assign(new Error('Unsupported typing state.'), { code: 'PRESENCE_STATE_INVALID' }); if (typeof jid === 'string' && (jid.endsWith('@newsletter') || jid.endsWith('@broadcast'))) return; await this.sock.sendPresenceUpdate(state, jid); }
  antiBanStatus() {
    return {
      ...this.antiBan.status(),
      cachedGroupMetadataCount: this.groupMetadataCache.size
    };
  }
  /**
   * Sends text with a genuine native "Follow channel" presentation when, and
   * only when, every precondition for that is actually met:
   *   1. The channel invite/jid resolves to a real newsletter.
   *   2. This account is confirmed as its owner/admin (can post to it).
   *   3. Baileys on this install exposes a way to post to a newsletter.
   * If any of those fail, it falls back to a normal sendText — it never
   * invents a forwardedNewsletterMessageInfo pointing at a post that doesn't
   * exist, since WhatsApp (and item 4's own spec) treats that as forged
   * system metadata, not a presentation choice.
   */
  async sendChannelAttributedText(jid, text, { inviteCode = null, quotedMessageId = null, mentions = [] } = {}) {
    const plainFallback = reason => this.sendText(jid, text, { quotedMessageId, mentions })
      .then(result => ({ ...result, channelAttribution: { attached: false, reason } }));

    if (!this.sock || this.status !== 'paired') return plainFallback('socket_unavailable');
    const cleanInvite = parseInviteCode(inviteCode);
    if (!cleanInvite) return plainFallback('no_invite_code');

    let channelJid = null;
    let channelName = null;
    try {
      const info = typeof this.sock.newsletterGetInviteInfo === 'function'
        ? await this.sock.newsletterGetInviteInfo(cleanInvite)
        : (typeof this.sock.newsletterMetadata === 'function' ? await this.sock.newsletterMetadata('invite', cleanInvite) : null);
      channelJid = info?.id || null;
      channelName = info?.name || info?.subject || null;
      // Only a confirmed owner/admin role means posting-and-forwarding is real,
      // not a fabrication.
      const role = String(info?.viewer_metadata?.role || info?.role || '').toLowerCase();
      if (!channelJid || !['owner', 'admin'].includes(role)) return plainFallback('not_channel_admin');
    } catch {
      return plainFallback('channel_lookup_failed');
    }

    if (typeof this.sock.newsletterSendMessage !== 'function') {
      // This Baileys build doesn't expose a documented way to post as the
      // channel, so there is no real post to forward — fall back rather than
      // guess at an undocumented API.
      return plainFallback('newsletter_post_unsupported');
    }

    try {
      const posted = await this.sock.newsletterSendMessage(channelJid, { text: formatCleanWhatsAppText(text) });
      const serverId = posted?.server_id || posted?.serverId || posted?.id;
      if (!serverId) return plainFallback('newsletter_post_no_id');
      const sent = await this.sock.sendMessage(jid, {
        text: formatCleanWhatsAppText(text),
        contextInfo: {
          forwardingScore: 1,
          isForwarded: true,
          forwardedNewsletterMessageInfo: {
            newsletterJid: channelJid,
            newsletterName: channelName || undefined,
            serverMessageId: Number(serverId)
          }
        }
      }, quotedMessageId ? { quoted: { key: { id: quotedMessageId } } } : {});
      this.emitOutboundEvent({ event: 'outbound.message', socketEvent: 'messages.upsert', protocolType: 'sendMessage.channel_attributed', operation: 'send_text_channel_attributed', chatId: jid, summary: 'Sent text with native channel attribution' });
      return { ok: true, channelAttribution: { attached: true, channelJid }, raw: sanitizeSocketResult(sent) };
    } catch (err) {
      return plainFallback(`newsletter_post_error:${err?.code || 'unknown'}`);
    }
  }

  async sendText(jid, text, {
    mentions = [],
    hidetag = false,
    mentionAll = false,
    allowNoMention = false,
    allowMassIndividualFallback = false,
    quotedMessageId = null,
    fromMe = false,
    participant = undefined,
    typing = true
  } = {}) {
    if (!this.sock || this.status !== 'paired') throw Object.assign(new Error('Baileys session is not connected.'), { code: 'SESSION_NOT_PAIRED' });
    const guarded = guardOutboundText(scrubRawWhatsAppIds(String(text || '')), { preserveParagraphs: true });
    if (!guarded.ok) {
      throw Object.assign(new Error(`Blocked outbound internal/leaked content (${guarded.reason}).`), { code: 'OUTBOUND_LEAK_BLOCKED', details: { reason: guarded.reason } });
    }
    const formattedText = formatCleanWhatsAppText(guarded.text);
    if (!formattedText) {
      throw Object.assign(new Error('Blocked empty outbound text after formatting.'), { code: 'OUTBOUND_LEAK_BLOCKED', details: { reason: 'empty_after_format' } });
    }
    guarded.text = formattedText;
    const normalizedMentions = allowNoMention ? [] : (Array.isArray(mentions) ? mentions : (typeof mentions === 'string' && mentions.trim() ? [mentions] : []));
    const requestMentionAll = !allowNoMention && (Boolean(mentionAll) || normalizedMentions.some(isMentionAllSentinel));
    const hasMentionsInput = normalizedMentions.length > 0 || requestMentionAll;
    const isGroup = typeof jid === 'string' && jid.endsWith('@g.us');
    const needsGroupFetch = isGroup && (
      !this.groupParticipants.has(jid)
      || ((requestMentionAll || normalizedMentions.some(m => ['@admins', 'admins', '@admin', 'admin'].includes(String(m || '').trim().toLowerCase()))) && !this.getCachedGroupMetadata(jid))
    );
    if (needsGroupFetch && (hasMentionsInput || (!allowNoMention && /@\S/.test(guarded.text)))) {
      await this.fetchGroupParticipants(jid);
    }
    const support = requestMentionAll ? await this.getNativeMentionAllSupport() : { supported: true };
    const resolved = allowNoMention
      ? { wireText: guarded.text, mentions: [], mentionAll: false, outcome: MENTION_OUTCOMES.NONE, ambiguous: [], unresolved: [], excludedNonMembers: [], eligibility: null, warning: null }
      : this.resolveMentions(jid, guarded.text, normalizedMentions, {
          hidetag: Boolean(hidetag),
          mentionAll: requestMentionAll,
          allowMassIndividualFallback: Boolean(allowMassIndividualFallback),
          nativeMentionAllSupported: support.supported
        });
    if (requestMentionAll && resolved.outcome === MENTION_OUTCOMES.UNSUPPORTED) {
      const err = new Error(resolved.warning || 'Native @all is not available for this group or WhatsApp session.');
      err.code = 'MENTION_ALL_UNSUPPORTED';
      err.details = { outcome: MENTION_OUTCOMES.UNSUPPORTED, eligibility: resolved.eligibility, fallbackBlocked: true };
      throw err;
    }
    if (resolved.outcome === MENTION_OUTCOMES.CLARIFY && resolved.ambiguous.length > 0) {
      const err = new Error(`Ambiguous mention target(s): ${resolved.ambiguous.map(a => a.query).join(', ')}. Specify exact participant before tagging.`);
      err.code = 'MENTION_AMBIGUOUS';
      err.details = { outcome: MENTION_OUTCOMES.CLARIFY, ambiguous: resolved.ambiguous, unresolved: resolved.unresolved };
      throw err;
    }
    const hasUrl = /https?:\/\/[^\s]+/i.test(resolved.wireText);
    const content = (resolved.mentions.length || resolved.mentionAll || hasUrl)
      ? {
          text: resolved.wireText,
          ...(resolved.mentions.length ? { mentions: resolved.mentions } : {}),
          ...(resolved.mentionAll ? { mentionAll: true } : {}),
          ...(hasUrl ? { richPreview: true } : {})
        }
      : { text: resolved.wireText };
    const options = {};
    if (quotedMessageId) {
      const quotedRecord = this.resolveMessageRecord({ jid, messageId: quotedMessageId, fromMe, participant });
      options.quoted = quotedRecord.message ? quotedRecord.message : { key: quotedRecord.key };
    }
    const supportsTypingPresence = !(typeof jid === 'string' && (jid.endsWith('@newsletter') || jid.endsWith('@broadcast')));
    const result = await this.antiBan.schedule(
      {
        chatId: jid,
        kind: 'message',
        text: resolved.wireText,
        typing: typing !== false && supportsTypingPresence,
        sendPresence: (state, targetJid) => this.sendTyping(targetJid, state)
      },
      async () => withOperationTimeout(() => (Object.keys(options).length
        ? this.sock.sendMessage(jid, content, options)
        : this.sock.sendMessage(jid, content)))
    );
    if (result?.key?.id) this.rememberMessageKey({ ...result.key, fromMe: true }, result, jid);
    this.emitOutboundEvent({
      event: 'outbound.message',
      socketEvent: 'messages.upsert',
      protocolType: (resolved.mentions.length || resolved.mentionAll || quotedMessageId) ? 'extendedTextMessage' : 'conversation',
      operation: 'send_text',
      action: 'send_text',
      chatId: jid,
      messageId: result?.key?.id || null,
      quotedMessageId: quotedMessageId || null,
      participants: resolved.mentions.map(m => ({ jid: m, name: this.lookupName(m) || undefined })),
      summary: `Sent text (${resolved.mentionAll ? 'native @all' : (resolved.mentions.length ? 'with @mentions' : 'message')})`,
      data: {
        mentionsCount: resolved.mentions.length,
        mentionAll: Boolean(resolved.mentionAll),
        mentionOutcome: resolved.outcome,
        hasQuote: Boolean(quotedMessageId),
        typing: typing !== false
      }
    });
    this.appLogger?.waOut?.('Sent WhatsApp text', {
      chat: jid,
      quoted: quotedMessageId || undefined,
      mentions: resolved.mentions.length || undefined,
      mentionAll: resolved.mentionAll || undefined,
      mentionOutcome: resolved.outcome,
      messageId: result?.key?.id || undefined
    }, resolved.wireText);
    const hasMentionMetadata = hasMentionsInput || allowNoMention || resolved.mentions.length > 0 || resolved.mentionAll || Boolean(resolved.warning);
    return hasMentionMetadata
      ? {
          messageId: result?.key?.id || null,
          accepted: true,
          mentionOutcome: resolved.outcome,
          mentionAllUsed: Boolean(resolved.mentionAll),
          mentionedJids: resolved.mentions,
          ...(resolved.warning ? { warning: resolved.warning } : {})
        }
      : { messageId: result?.key?.id || null, accepted: true };
  }
  capabilities() {
    const liveSocketMethods = new Set();
    const seenObjects = new WeakSet();
    const collectFrom = (obj, prefix = '', depth = 0) => {
      if (!obj || (typeof obj !== 'object' && typeof obj !== 'function') || seenObjects.has(obj)) return;
      seenObjects.add(obj);
      for (let current = obj; current && current !== Object.prototype && current !== Function.prototype; current = Object.getPrototypeOf(current)) {
        if (current === EventEmitter.prototype || (current !== obj && current?.constructor?.name === 'EventEmitter')) break;
        for (const name of Object.getOwnPropertyNames(current)) {
          if (name === 'constructor' || isPairingConnectionSocketMethodBlocked(name)) continue;
          const fullPath = prefix ? `${prefix}.${name}` : name;
          let value;
          try { value = obj[name]; } catch { continue; }
          if (typeof value === 'function') {
            liveSocketMethods.add(fullPath);
          } else if (
            depth < 3
            && value
            && typeof value === 'object'
            && !Array.isArray(value)
            && !Buffer.isBuffer(value)
            && !(value instanceof Uint8Array)
            && !(value instanceof Map)
            && !(value instanceof Set)
            && !['user', 'wamBuffer', 'REGISTRATION_MEX_IDS'].includes(name)
            && value?.constructor?.name !== 'EventEmitter'
          ) {
            collectFrom(value, fullPath, depth + 1);
          }
        }
      }
    };
    if (this.sock && typeof this.sock === 'object') {
      collectFrom(this.sock);
    }
    return [...new Set([
      ...STORE_WHATSAPP_OPERATIONS,
      ...GATEWAY_CONVENIENCE_OPERATIONS,
      ...liveSocketMethods
    ])].sort();
  }

  socketInfo() {
    const allCaps = this.capabilities();
    const rawMethods = allCaps.filter(m => !STORE_WHATSAPP_OPERATIONS.has(m) && !GATEWAY_CONVENIENCE_OPERATIONS.has(m));
    const readOnlyMethods = rawMethods.filter(m => isReadOnlySocketMethod(m));
    const mutatingMethods = rawMethods.filter(m => !isReadOnlySocketMethod(m));
    const rawJid = this.sock?.user?.id || this.authState?.creds?.me?.id || '';
    const pkg = inspectInstalledBaileysPackage(process.cwd());
    return {
      state: this.status,
      adapter: this.kind,
      registered: Boolean(this.authState?.creds?.registered),
      socketReady: Boolean(this.sock),
      ownJid: rawJid ? identityJid(rawJid) : null,
      ownName: this.sock?.user?.name || this.authState?.creds?.me?.name || null,
      browserProfile: this.browserProfile,
      singleSocketOwner: ACTIVE_AUTH_DIR_OWNERS.get(this.authDir) === this,
      package: pkg,
      methods: {
        totalCount: allCaps.length,
        storeCount: STORE_WHATSAPP_OPERATIONS.size,
        gatewayConvenienceCount: GATEWAY_CONVENIENCE_OPERATIONS.size,
        rawSocketCount: rawMethods.length,
        readOnlyMethods,
        mutatingMethods
      },
      blockedPairingLifecycleMethods: [...PAIRING_CONNECTION_BLOCKED_SOCKET_METHODS].sort(),
      codeFormat: {
        supported: true,
        operation: 'baileys_exec',
        parameter: 'code',
        bindings: [
          'sock', 'baileys', 'proto', 'jidNormalizedUser', 'jidDecode', 'areJidsSameUser',
          'isJidGroup', 'isJidBroadcast', 'isJidNewsletter', 'getContentType',
          'extractMessageContent', 'generateWAMessageFromContent', 'generateWAMessageContent',
          'prepareWAMessageMedia', 'downloadMediaMessage', 'delay',
          'Button', 'Carousel', 'AIRich', 'A2UI', 'MetaA2UI', 'CFC',
          'helpers', 'ctx', 'console', 'Buffer'
        ],
        libraryDocs: pkg.installed ? { name: pkg.name, version: pkg.version, root: pkg.packageRoot, types: pkg.types } : null
      },
      eventBoundary: 'All inbound Baileys events stream through the universal event runtime (manage_whatsapp_modules). Create executable JS/MJS modules with ctx.on(eventName, handler) and direct ctx.sock access; pairing/auth lifecycle stays owned by BaileysAdapter.'
    };
  }

  async executeBaileysCode(rawCode, { timeoutMs, bypassAntiBan = false, bypassGuard = false, context = {} } = {}) {
    const stripMarkdownFences = (text) => {
      const trimmed = String(text || '').trim();
      const fence = trimmed.match(/^```(?:js|javascript|mjs|cjs|ts|node)?\s*\r?\n([\s\S]*?)\r?\n?```$/i);
      return fence ? fence[1].trim() : trimmed;
    };
    const stripCommentsKeepingStrings = (code) => {
      let out = '';
      let i = 0;
      let quote = null;
      while (i < code.length) {
        const ch = code[i];
        const next = code[i + 1];
        if (quote) {
          out += ch;
          if (ch === '\\' && i + 1 < code.length) {
            out += next;
            i += 2;
            continue;
          }
          if (ch === quote) quote = null;
          i += 1;
          continue;
        }
        if (ch === '"' || ch === "'" || ch === '`') {
          quote = ch;
          out += ch;
          i += 1;
          continue;
        }
        if (ch === '/' && next === '/') {
          while (i < code.length && code[i] !== '\n') i += 1;
          continue;
        }
        if (ch === '/' && next === '*') {
          i += 2;
          while (i < code.length && !(code[i] === '*' && code[i + 1] === '/')) i += 1;
          i += 2;
          out += ' ';
          continue;
        }
        out += ch;
        i += 1;
      }
      return out;
    };
    const source = stripMarkdownFences(rawCode);
    if (!source) {
      throw Object.assign(new Error('baileys_exec code must be a non-empty JavaScript snippet.'), { code: 'INPUT_INVALID' });
    }
    if (source.length > 32_000) {
      throw Object.assign(new Error('baileys_exec code exceeds the 32,000 character limit.'), { code: 'INPUT_INVALID' });
    }
    const scanSource = stripCommentsKeepingStrings(source);
    if (/^\s*(?:import\s+[\s\S]*?\s+from\s+|import\s+['"]|export\s+(?:default|const|let|var|function|async\s+function|class|\{))/m.test(scanSource)) {
      throw Object.assign(
        new Error('BAILEYS_CODE_SYNTAX_ERROR: ES import/export statements are not supported inside baileys_exec. Use pre-bound sock, baileys, proto, helpers, and ctx directly.'),
        {
          code: 'BAILEYS_CODE_SYNTAX_ERROR',
          details: {
            logs: [],
            durationMs: 0,
            hint: 'Remove import/export lines and call pre-bound symbols directly (sock, baileys, proto, jidNormalizedUser, helpers, ctx, console, Buffer).'
          }
        }
      );
    }
    // Static safety checks before compiling code so auth/pairing lifecycle and host internals remain protected.
    const BLOCKED_CODE_PATTERNS = [
      { re: /\b(?:requestPairingCode|fetchQRCode|useMultiFileAuthState|makeWASocket|makeCacheableSignalKeyStore|clearAuthState|deleteSession|saveCreds|refreshWaVersion|pendingPairing|pairingRetries)\b/, code: 'PAIRING_LIFECYCLE_BLOCKED', msg: 'Pairing/connection lifecycle APIs cannot be called from baileys_exec code.' },
      { re: /\bsock\s*(?:\?\.)?\s*\.\s*(?:ev|ws|authState|creds|keys|logout|end|connect|reconnect|disconnect|shutdown)\b/, code: 'PAIRING_LIFECYCLE_BLOCKED', msg: 'Direct access to sock.ev/ws/auth/lifecycle is blocked. Use manage_whatsapp_modules for event listeners.' },
      { re: /\bsock\s*(?:\?\.)?\s*\[\s*['"`](?:ev|ws|authState|creds|keys|logout|end|connect|reconnect|disconnect|shutdown|requestPairingCode|fetchQRCode)['"`]\s*\]/, code: 'PAIRING_LIFECYCLE_BLOCKED', msg: 'Direct bracket access to sock.ev/ws/auth/lifecycle is blocked. Use manage_whatsapp_modules for event listeners.' },
      { re: /(?:creds\.json|auth\/baileys|\.emma\/auth|\/etc\/shadow|id_rsa)/i, code: 'AUTH_PATH_PROTECTED', msg: 'Accessing protected WhatsApp authentication files is blocked.' },
      { re: /\b(?:child_process|worker_threads|node:fs|node:child_process|node:os|node:net|node:http|node:https|process\.env|process\.exit|process\.kill)\b/, code: 'SAFETY_CODE_BLOCKED', msg: 'Host process/filesystem modules are blocked inside baileys_exec. Use raw shell (intent:"shell") for local OS tasks.' },
      { re: /\b(?:eval\s*\(|new\s+Function\b)/, code: 'SAFETY_CODE_BLOCKED', msg: 'Dynamic eval/Function is blocked inside baileys_exec.' }
    ];
    for (const rule of BLOCKED_CODE_PATTERNS) {
      if (rule.re.test(scanSource)) {
        throw Object.assign(new Error(`${rule.code}: ${rule.msg}`), { code: rule.code, details: { logs: [], durationMs: 0, hint: rule.msg } });
      }
    }

    const handle = this.getRuntimeHandle();
    const adapterRef = this;
    const isValidRawJid = raw => typeof raw === 'string' && /^[^\s@]+@(?:[a-z0-9-]+(?:\.[a-z0-9-]+)+|lid|broadcast|newsletter|hosted|bot|interop|call)$/i.test(raw.trim());
    const guardMessageObj = (contentObj) => {
      if (bypassGuard || !contentObj || typeof contentObj !== 'object') return contentObj;
      const cloned = { ...contentObj };
      for (const field of ['text', 'caption']) {
        if (typeof cloned[field] === 'string' && cloned[field]) {
          const guarded = guardOutboundText(cloned[field]);
          if (!guarded.ok) {
            throw Object.assign(new Error(`Blocked outbound internal/leaked content (${guarded.reason}).`), { code: 'OUTBOUND_LEAK_BLOCKED', details: { reason: guarded.reason } });
          }
          cloned[field] = guarded.text;
        }
      }
      return cloned;
    };
    const ensureConnected = (methodName) => {
      if (!adapterRef.sock) {
        throw Object.assign(
          new Error(`WHATSAPP_NOT_PAIRED: Live WhatsApp socket is disconnected while calling sock.${methodName}.`),
          { code: 'WHATSAPP_NOT_PAIRED' }
        );
      }
    };
    const listLiveCallableMethods = (filter = '') => {
      const sock = adapterRef.sock;
      if (!sock || (typeof sock !== 'object' && typeof sock !== 'function')) return [];
      const seenNames = new Set();
      let cur = sock;
      while (cur && cur !== Object.prototype) {
        for (const name of Reflect.ownKeys(cur)) {
          if (typeof name !== 'string' || name === 'constructor' || name.startsWith('_')) continue;
          if (isPairingConnectionSocketMethodBlocked(name)) continue;
          try {
            if (typeof sock[name] === 'function') seenNames.add(name);
          } catch {}
        }
        cur = Object.getPrototypeOf(cur);
      }
      const needle = String(filter || '').trim().toLowerCase();
      return [...seenNames]
        .filter(name => !needle || name.toLowerCase().includes(needle))
        .sort();
    };
    const suggestSocketMethods = (missingName) => {
      const targetLower = String(missingName || '').trim().toLowerCase();
      if (!targetLower) return [];
      const methods = listLiveCallableMethods();
      const scoreMethod = (candidate) => {
        const c = candidate.toLowerCase();
        if (c === targetLower) return 100;
        if (c.includes(targetLower) || targetLower.includes(c)) return 80 - Math.abs(c.length - targetLower.length);
        let sharedPrefix = 0;
        while (sharedPrefix < Math.min(c.length, targetLower.length) && c[sharedPrefix] === targetLower[sharedPrefix]) sharedPrefix += 1;
        // Simple token overlap on camelCase words
        const tokensA = targetLower.replace(/([a-z])([A-Z])/g, '$1 $2').split(/[^a-z0-9]+/).filter(Boolean);
        const tokensB = candidate.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
        const overlap = tokensA.filter(t => tokensB.includes(t)).length;
        return sharedPrefix * 4 + overlap * 12;
      };
      return methods
        .map(name => ({ name, score: scoreMethod(name) }))
        .filter(entry => entry.score >= 8)
        .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
        .slice(0, 5)
        .map(entry => entry.name);
    };
    const buildRuntimeHint = (err) => {
      const msg = String(err?.message || '');
      const code = String(err?.code || '').toUpperCase();
      const missingFn = msg.match(/sock\.([a-zA-Z0-9_$]+)\s+is not a function/i) || msg.match(/([a-zA-Z0-9_$]+)\s+is not a function/i);
      if (missingFn) {
        const suggestions = suggestSocketMethods(missingFn[1]);
        const sugText = suggestions.length ? ` Closest live sock methods: ${suggestions.join(', ')}.` : '';
        return {
          suggestions,
          hint: `Method "${missingFn[1]}" is not a function on the live socket.${sugText} Call helpers.listCallableMethods('${missingFn[1].slice(0, 6)}') or read node_modules/gitplog/lib/index.d.ts and lib/Socket/* via raw shell.`
        };
      }
      if (code === 'WHATSAPP_JID_INVALID') {
        return {
          suggestions: [],
          hint: 'Use a full JID ending in @s.whatsapp.net, @g.us, @newsletter, @lid, or status@broadcast — format digits as `<digits>@s.whatsapp.net` or call jidNormalizedUser(jid).'
        };
      }
      if (code === 'OUTBOUND_LEAK_BLOCKED') {
        return {
          suggestions: [],
          hint: 'Outbound guard blocked internal/sensitive text or caption. Remove internal tokens/secrets/stack traces before sending.'
        };
      }
      if (code === 'WHATSAPP_OPERATION_TIMEOUT' || /timed? out/i.test(msg)) {
        return {
          suggestions: [],
          hint: 'Operation timed out. Project sock.groupFetchAllParticipating() to compact fields (id/subject/size) or inspect node_modules/gitplog/lib/Socket/ for smaller raw calls.'
        };
      }
      if (code === 'WHATSAPP_NOT_PAIRED') {
        return {
          suggestions: [],
          hint: 'WhatsApp socket is not connected right now. Report the disconnected state instead of retrying socket calls.'
        };
      }
      if (/not-authorized|forbidden|\b403\b/i.test(msg)) {
        return {
          suggestions: [],
          hint: 'WhatsApp rejected this action as not authorized (e.g., admin rights required or privacy settings block it).'
        };
      }
      if (/item-not-found|\b404\b/i.test(msg)) {
        return {
          suggestions: [],
          hint: 'WhatsApp returned item-not-found — verify the JID, invite code, or message ID exists.'
        };
      }
      if (/rate-overlimit|\b429\b/i.test(msg)) {
        return {
          suggestions: [],
          hint: 'WhatsApp rate-limited this request. Reuse helpers.getCachedGroupMetadata() or pause briefly before calling raw sock methods again.'
        };
      }
      const notDef = msg.match(/([a-zA-Z0-9_$]+)\s+is not defined/i);
      if (notDef) {
        return {
          suggestions: [],
          hint: `"${notDef[1]}" is not available inside baileys_exec. Pre-bound names: sock, baileys, proto, jidNormalizedUser, jidDecode, areJidsSameUser, isJidGroup, isJidBroadcast, isJidNewsletter, getContentType, extractMessageContent, generateWAMessageFromContent, generateWAMessageContent, prepareWAMessageMedia, downloadMediaMessage, delay, Button, Carousel, AIRich, A2UI, MetaA2UI, CFC, helpers, ctx, console, Buffer.`
        };
      }
      if (/Cannot read properties of (?:undefined|null)/i.test(msg)) {
        return {
          suggestions: [],
          hint: 'A lookup returned null/undefined. Use optional chaining (?.) and inspect intermediate values with console.log() or return them directly.'
        };
      }
      return { suggestions: [], hint: '' };
    };

    // Wrap the safe runtime socket proxy so send/relay/query/node keep anti-ban, JID normalization, and outbound leak guards.
    const safeSock = new Proxy(handle.sock, {
      get(target, prop, receiver) {
        if (prop === 'sendMessage') {
          return async (jidArg, contentArg, optionsArg) => {
            ensureConnected('sendMessage');
            const rawTarget = String(jidArg || '').trim();
            if (!isValidRawJid(rawTarget)) {
              throw Object.assign(new Error('sock.sendMessage requires a valid WhatsApp JID.'), { code: 'WHATSAPP_JID_INVALID' });
            }
            const targetChat = canonicalPhoneJid(rawTarget) || rawTarget;
            const guardedContent = guardMessageObj(contentArg);
            const invoke = () => (optionsArg !== undefined
              ? adapterRef.sock.sendMessage(targetChat, guardedContent, optionsArg)
              : adapterRef.sock.sendMessage(targetChat, guardedContent));
            const sent = bypassAntiBan
              ? await invoke()
              : await adapterRef.antiBan.schedule({ chatId: targetChat, kind: 'message', text: typeof guardedContent?.text === 'string' ? guardedContent.text : '' }, invoke);
            if (sent?.key?.id) adapterRef.rememberMessageKey({ ...sent.key, fromMe: true }, sent, targetChat);
            adapterRef.emitOutboundEvent({
              event: 'outbound.baileys_exec',
              socketEvent: 'messages.upsert',
              protocolType: 'baileys_exec.sendMessage',
              operation: 'baileys_exec',
              action: 'sendMessage',
              chatId: targetChat,
              messageId: sent?.key?.id || null,
              summary: `Executed baileys_exec sendMessage to ${targetChat}`
            });
            return sent;
          };
        }
        if (prop === 'relayMessage') {
          return async (jidArg, messageArg, optionsArg) => {
            ensureConnected('relayMessage');
            const rawTarget = String(jidArg || '').trim();
            if (!isValidRawJid(rawTarget)) {
              throw Object.assign(new Error('sock.relayMessage requires a valid WhatsApp JID.'), { code: 'WHATSAPP_JID_INVALID' });
            }
            const targetChat = canonicalPhoneJid(rawTarget) || rawTarget;
            const invoke = () => (optionsArg !== undefined
              ? adapterRef.sock.relayMessage(targetChat, messageArg, optionsArg)
              : adapterRef.sock.relayMessage(targetChat, messageArg));
            const relayed = bypassAntiBan
              ? await invoke()
              : await adapterRef.antiBan.schedule({ chatId: targetChat, kind: 'message', text: '' }, invoke);
            adapterRef.emitOutboundEvent({
              event: 'outbound.baileys_exec',
              socketEvent: 'messages.upsert',
              protocolType: 'baileys_exec.relayMessage',
              operation: 'baileys_exec',
              action: 'relayMessage',
              chatId: targetChat,
              messageId: typeof relayed === 'string' ? relayed : (relayed?.key?.id || null),
              summary: `Executed baileys_exec relayMessage to ${targetChat}`
            });
            return relayed;
          };
        }
        if (prop === 'query' || prop === 'sendNode') {
          return async (...args) => {
            ensureConnected(String(prop));
            if (typeof adapterRef.sock?.[prop] !== 'function') {
              throw Object.assign(new Error(`Socket method "${String(prop)}" is not available.`), { code: 'WHATSAPP_OPERATION_UNSUPPORTED' });
            }
            const invoke = () => adapterRef.sock[prop](...args);
            const res = bypassAntiBan
              ? await invoke()
              : await adapterRef.antiBan.schedule({ chatId: '_global', kind: 'control' }, invoke);
            adapterRef.emitOutboundEvent({
              event: 'outbound.baileys_exec',
              socketEvent: prop === 'query' ? 'iq.query' : 'node.send',
              protocolType: `baileys_exec.${String(prop)}`,
              operation: 'baileys_exec',
              action: String(prop),
              summary: `Executed baileys_exec ${String(prop)}`
            });
            return res;
          };
        }
        if (prop === 'groupMetadata') {
          return async (jidArg) => {
            ensureConnected('groupMetadata');
            const rawTarget = String(jidArg || '').trim();
            if (!isValidRawJid(rawTarget)) {
              throw Object.assign(new Error('sock.groupMetadata requires a valid group JID (@g.us).'), { code: 'WHATSAPP_JID_INVALID' });
            }
            const meta = await adapterRef.sock.groupMetadata(rawTarget);
            if (meta && meta.id) adapterRef.rememberGroupMetadata?.(meta);
            return meta;
          };
        }
        return Reflect.get(target, prop, receiver);
      }
    });

    const logs = [];
    const pushLog = (level, items) => {
      if (logs.length >= 60) return;
      const line = items.map(item => {
        if (typeof item === 'string') return item;
        try { return JSON.stringify(sanitizeSocketResult(item)); } catch { return String(item); }
      }).join(' ').slice(0, 800);
      logs.push({ level, message: line });
    };
    const sandboxConsole = {
      log: (...a) => pushLog('log', a),
      info: (...a) => pushLog('info', a),
      warn: (...a) => pushLog('warn', a),
      error: (...a) => pushLog('error', a),
      debug: (...a) => pushLog('debug', a)
    };

    const baileysHelpers = {
      proto: gitplogLib.proto,
      jidNormalizedUser: gitplogLib.jidNormalizedUser,
      jidDecode: gitplogLib.jidDecode,
      areJidsSameUser: gitplogLib.areJidsSameUser,
      isJidGroup: gitplogLib.isJidGroup,
      isJidBroadcast: gitplogLib.isJidBroadcast,
      isJidNewsletter: gitplogLib.isJidNewsletter,
      getContentType: gitplogLib.getContentType,
      extractMessageContent: gitplogLib.extractMessageContent,
      generateWAMessageFromContent: gitplogLib.generateWAMessageFromContent,
      generateWAMessageContent: gitplogLib.generateWAMessageContent,
      prepareWAMessageMedia: gitplogLib.prepareWAMessageMedia,
      downloadMediaMessage: gitplogLib.downloadMediaMessage,
      delay: gitplogLib.delay,
      Button: gitplogLib.Button,
      Carousel: gitplogLib.Carousel,
      AIRich: gitplogLib.AIRich,
      A2UI: gitplogLib.A2UI,
      MetaA2UI: gitplogLib.MetaA2UI,
      CFC: gitplogLib.CFC,
      WAMessageStubType: gitplogLib.WAMessageStubType
    };

    const resolveJidHelper = (input) => {
      const raw = String(input || '').trim();
      if (!raw) return null;
      if (isValidRawJid(raw)) return canonicalPhoneJid(raw) || raw;
      const digits = raw.replace(/[^\d]/g, '');
      if (digits.length >= 7 && digits.length <= 15) return `${digits}@s.whatsapp.net`;
      return handle.normalizeJid?.(raw) || null;
    };

    const helpers = {
      getOwnJid: handle.getOwnJid,
      getOwnNumber: handle.getOwnNumber,
      getOwnIdentity: handle.getOwnIdentity,
      refreshSelfProfile: handle.refreshSelfProfile,
      normalizeJid: handle.normalizeJid,
      resolveJid: resolveJidHelper,
      isGroupJid: jid => typeof jid === 'string' && jid.trim().endsWith('@g.us'),
      phoneFromJid: jid => jidUser(jid) || '',
      extractMessageText: msg => messageText(msg) || '',
      getCachedGroupMetadata: handle.getCachedGroupMetadata,
      getStoredMessageContent: handle.getStoredMessageContent,
      availableEvents: handle.availableEvents,
      socketInfo: handle.socketInfo,
      listCallableMethods: (filter = '') => listLiveCallableMethods(filter),
      listGroupsCompact: async ({ fresh = false } = {}) => {
        ensureConnected('groupFetchAllParticipating');
        return adapterRef.fetchGroups({ fresh: Boolean(fresh) });
      },
      findGroup: async (query, { fresh = false } = {}) => {
        ensureConnected('groupFetchAllParticipating');
        const q = String(query || '').trim();
        if (!q) return [];
        const groups = await adapterRef.fetchGroups({ fresh: Boolean(fresh) });
        if (q.endsWith('@g.us')) return groups.filter(g => g.id === q);
        const normQ = adapterRef.normalizeName(q);
        const exact = groups.filter(g => adapterRef.normalizeName(g.subject) === normQ);
        if (exact.length) return exact;
        return groups.filter(g => adapterRef.normalizeName(g.subject).includes(normQ));
      },
      getGroupSummary: async (jidArg) => {
        ensureConnected('groupMetadata');
        const rawTarget = String(jidArg || '').trim();
        if (!isValidRawJid(rawTarget)) {
          throw Object.assign(new Error('helpers.getGroupSummary requires a valid group JID (@g.us).'), { code: 'WHATSAPP_JID_INVALID' });
        }
        const meta = await adapterRef.sock.groupMetadata(rawTarget);
        if (meta && meta.id) adapterRef.rememberGroupMetadata?.(meta);
        const participants = Array.isArray(meta?.participants) ? meta.participants : [];
        const admins = participants.filter(p => p?.admin === 'admin' || p?.admin === 'superadmin').map(p => p.id);
        return {
          id: meta?.id || rawTarget,
          subject: meta?.subject || '',
          desc: meta?.desc || '',
          owner: meta?.owner || null,
          size: participants.length || Number(meta?.size) || 0,
          announce: Boolean(meta?.announce),
          restrict: Boolean(meta?.restrict),
          ephemeralDuration: meta?.ephemeralDuration || 0,
          admins
        };
      },
      sendText: (jidArg, text, opts = {}) => safeSock.sendMessage(jidArg, { text: String(text ?? '') }, opts),
      sendReply: (jidArg, text, quoted, opts = {}) => safeSock.sendMessage(
        jidArg,
        { text: String(text ?? '') },
        { ...(opts && typeof opts === 'object' ? opts : {}), ...(quoted ? { quoted } : {}) }
      ),
      react: (jidArg, key, emoji) => safeSock.sendMessage(jidArg, { react: { text: String(emoji ?? ''), key } })
    };

    const selfIdentity = handle.getOwnIdentity();
    const safeCtx = context && typeof context === 'object' ? {
      chatJid: context.chatJid || null,
      senderJid: context.senderJid || null,
      messageId: context.messageId || null,
      quotedMessageId: context.quotedMessageId || null,
      isOwner: typeof context.isOwner === 'boolean' ? context.isOwner : false,
      isGroup: typeof context.isGroup === 'boolean' ? context.isGroup : Boolean(typeof context.chatJid === 'string' && context.chatJid.endsWith('@g.us')),
      actorRole: context.actorRole ? String(context.actorRole) : null,
      self: selfIdentity
    } : { chatJid: null, senderJid: null, messageId: null, quotedMessageId: null, isOwner: false, isGroup: false, actorRole: null, self: selfIdentity };

    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    const paramNames = [
      'sock', 'baileys', 'proto', 'jidNormalizedUser', 'jidDecode', 'areJidsSameUser',
      'isJidGroup', 'isJidBroadcast', 'isJidNewsletter', 'getContentType',
      'extractMessageContent', 'generateWAMessageFromContent', 'generateWAMessageContent',
      'prepareWAMessageMedia', 'downloadMediaMessage', 'delay',
      'Button', 'Carousel', 'AIRich', 'A2UI', 'MetaA2UI', 'CFC',
      'helpers', 'ctx', 'console', 'Buffer',
      // Shadow dangerous host globals inside the bot code snippet (eval is blocked statically for strict mode).
      'process', 'require', 'global', 'globalThis', 'Function'
    ];
    const hasExplicitReturn = /\breturn\b/.test(scanSource);
    const trimmedNoSemi = source.replace(/;\s*$/, '').trim();
    const looksLikeSingleExpression = !hasExplicitReturn
      && !trimmedNoSemi.includes(';')
      && !/^(?:const|let|var|if|for|while|do|switch|try|throw|function|class|async\s+function)\b/.test(trimmedNoSemi);
    let fn;
    let compiledBody = `"use strict";\n${source}\n`;
    if (looksLikeSingleExpression) {
      try {
        fn = new AsyncFunction(...paramNames, `"use strict";\nreturn (\n${trimmedNoSemi}\n);\n`);
        compiledBody = `"use strict";\nreturn (\n${trimmedNoSemi}\n);\n`;
      } catch {
        fn = null;
      }
    }
    if (!fn) {
      try {
        fn = new AsyncFunction(...paramNames, compiledBody);
      } catch (syntaxErr) {
        throw Object.assign(
          new Error(`BAILEYS_CODE_SYNTAX_ERROR: ${syntaxErr.message}. Write valid async JS body using sock, baileys, helpers, ctx (use "return ..." to return data).`),
          {
            code: 'BAILEYS_CODE_SYNTAX_ERROR',
            details: {
              logs: [],
              durationMs: 0,
              hint: `Syntax error: ${syntaxErr.message}. Provide an async JS function body (no import/export, no markdown fences). Example: const meta = await sock.groupMetadata(ctx.chatJid); return { subject: meta.subject };`
            }
          }
        );
      }
    }

    const effectiveTimeout = Math.max(1000, Math.min(60_000, Number(timeoutMs) || 30_000));
    const startedAt = Date.now();
    try {
      const result = await withOperationTimeout(
        () => fn(
          safeSock, baileysHelpers, baileysHelpers.proto, baileysHelpers.jidNormalizedUser,
          baileysHelpers.jidDecode, baileysHelpers.areJidsSameUser, baileysHelpers.isJidGroup,
          baileysHelpers.isJidBroadcast, baileysHelpers.isJidNewsletter, baileysHelpers.getContentType,
          baileysHelpers.extractMessageContent, baileysHelpers.generateWAMessageFromContent,
          baileysHelpers.generateWAMessageContent, baileysHelpers.prepareWAMessageMedia,
          baileysHelpers.downloadMediaMessage, baileysHelpers.delay, baileysHelpers.Button,
          baileysHelpers.Carousel, baileysHelpers.AIRich, baileysHelpers.A2UI,
          baileysHelpers.MetaA2UI, baileysHelpers.CFC, helpers, safeCtx, sandboxConsole, Buffer,
          undefined, undefined, undefined, undefined, undefined
        ),
        effectiveTimeout
      );
      const durationMs = Date.now() - startedAt;
      const note = (result === undefined && !hasExplicitReturn && !logs.length)
        ? 'Snippet returned undefined because there was no "return" statement or console.log output. Use "return <value>;" to return data.'
        : undefined;
      return {
        ok: true,
        mode: 'baileys_code',
        durationMs,
        result: sanitizeSocketResult(result),
        ...(logs.length ? { logs } : {}),
        ...(note ? { note } : {})
      };
    } catch (execErr) {
      const durationMs = Date.now() - startedAt;
      const { hint, suggestions } = buildRuntimeHint(execErr);
      const extraDetails = {
        logs,
        durationMs,
        ...(hint ? { hint } : {}),
        ...(suggestions?.length ? { suggestions } : {})
      };
      if (execErr?.code && /^(?:PAIRING_LIFECYCLE_BLOCKED|AUTH_PATH_PROTECTED|SAFETY_CODE_BLOCKED|OUTBOUND_LEAK_BLOCKED|WHATSAPP_JID_INVALID|WHATSAPP_OPERATION_TIMEOUT|WHATSAPP_NOT_PAIRED|SOCKET_MUTATION_BLOCKED)$/i.test(execErr.code)) {
        execErr.details = { ...(execErr.details && typeof execErr.details === 'object' ? execErr.details : {}), ...extraDetails };
        throw execErr;
      }
      throw Object.assign(
        new Error(`BAILEYS_CODE_RUNTIME_ERROR: ${execErr?.message || String(execErr)}`),
        { code: execErr?.code || 'BAILEYS_CODE_ERROR', details: extraDetails }
      );
    }
  }

  resolveSocketCallable(op) {
    if (!this.sock || typeof op !== 'string') return null;
    const trimmed = op.trim();
    if (!isValidSocketMethodPath(trimmed) || isPairingConnectionSocketMethodBlocked(trimmed)) return null;
    const segments = trimmed.split('.');
    let parent = null;
    let target = this.sock;
    for (const seg of segments) {
      if (!target || (typeof target !== 'object' && typeof target !== 'function')) return null;
      if (isPairingConnectionSocketMethodBlocked(seg)) return null;
      if (!hasOwnOrCustomProtoProperty(target, seg)) return null;
      parent = target;
      try {
        target = target[seg];
      } catch {
        return null;
      }
    }
    if (typeof target !== 'function') return null;
    return { fn: target, thisArg: parent, path: trimmed };
  }

  normalizeName(value) { return String(value || '').toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, ' ').trim(); }

  // One cached, retried fetch of every group: WhatsApp rate-limits this call, and the agent used to repeat it for each question.
  async fetchGroups({ fresh = false } = {}) {
    if (!fresh && this.groupCache && Date.now() - this.groupCache.at < 60_000) return this.groupCache.groups;
    let groups;
    try { groups = await this.sock.groupFetchAllParticipating(); }
    catch (error) {
      if (!/rate-overlimit|too many/i.test(String(error?.message))) throw error;
      await new Promise(resolve => setTimeout(resolve, 1500 + Math.round(Math.random() * 500)));
      try {
        groups = await this.sock.groupFetchAllParticipating();
      } catch (retryError) {
        this.antiBan.recordSocketError(retryError);
        throw retryError;
      }
    }
    for (const group of Object.values(groups || {})) this.rememberGroupMetadata(group);
    const list = Object.values(groups || {}).map(group => ({ id: group.id, subject: group.subject || '', size: group.participants?.length || 0 }));
    this.groupCache = { at: Date.now(), groups: list };
    return list;
  }

  async buildInlineAttachmentFromPath(savedPath, meta = {}) {
    const info = await stat(savedPath).catch(() => null);
    if (!info?.isFile()) return null;
    const rawBase = basename(savedPath);
    const strippedName = rawBase.replace(/^\d{10,}-[a-f0-9]{6,}-/i, '') || rawBase;
    const descriptor = inferMediaDescriptor(savedPath, meta.kind || meta.mediaType);
    const attachment = {
      kind: meta.kind || descriptor.mediaType,
      mimetype: meta.mimetype || descriptor.mimetype,
      fileName: meta.fileName || strippedName,
      bytes: info.size,
      path: savedPath,
      downloaded: true,
      isViewOnce: Boolean(meta.isViewOnce),
      createdAt: meta.createdAt || new Date(info.mtimeMs).toISOString()
    };
    const buf = info.size <= MAX_MODEL_INLINE_BYTES ? await readFile(savedPath).catch(() => null) : null;
    if (buf) {
      if (isTextLikeAttachment(attachment.mimetype, attachment.fileName)) {
        attachment.textPreview = buf.toString('utf8').slice(0, MAX_TEXT_PREVIEW_CHARS);
      } else if (['image', 'sticker', 'audio', 'document', 'video'].includes(attachment.kind)) {
        attachment.base64 = buf.toString('base64');
      }
    }
    return attachment;
  }

  async listInboundMedia({ jid = null, kind = null, mediaType = null, query = '', limit = 20 } = {}) {
    await mkdir(this.mediaDir, { recursive: true, mode: 0o700 }).catch(() => {});
    const entries = await readdir(this.mediaDir, { withFileTypes: true }).catch(() => []);
    const cap = Math.max(1, Math.min(50, Number.isInteger(limit) ? limit : 20));
    const kindFilter = String(kind || mediaType || '').trim().toLowerCase();
    const needle = String(query || '').trim().toLowerCase();
    const items = (await Promise.all(entries.map(async entry => {
      if (!entry.isFile()) return null;
      const fullPath = join(this.mediaDir, entry.name);
      const cleanName = entry.name.replace(/^\d{10,}-[a-f0-9]{6,}-/i, '') || entry.name;
      const descriptor = inferMediaDescriptor(fullPath);
      if (kindFilter && descriptor.mediaType !== kindFilter) return null;
      if (needle && !cleanName.toLowerCase().includes(needle) && !entry.name.toLowerCase().includes(needle) && !descriptor.mimetype.toLowerCase().includes(needle)) return null;
      const info = await stat(fullPath).catch(() => null);
      if (!info?.isFile()) return null;
      return {
        fileName: cleanName,
        storedName: entry.name,
        kind: descriptor.mediaType,
        mimetype: descriptor.mimetype,
        bytes: info.size,
        path: fullPath,
        downloaded: true,
        mtimeMs: info.mtimeMs,
        createdAt: new Date(info.mtimeMs).toISOString()
      };
    }))).filter(Boolean);
    items.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const sliced = items.slice(0, cap).map(({ mtimeMs, ...rest }) => rest);
    return {
      directory: this.mediaDir,
      jid: jid || null,
      total: items.length,
      count: sliced.length,
      items: sliced
    };
  }

  async pullInboundMedia({ jid = null, messageId = null, quotedMessageId = null, kind = null, mediaType = null, query = '' } = {}) {
    const targetMsgId = String(quotedMessageId || messageId || '').trim();
    if (targetMsgId && !['latest', 'recent', 'last', 'quoted', 'current'].includes(targetMsgId.toLowerCase())) {
      const cached = (jid && this.recentMessages.get(`${jid}:${targetMsgId}`))
        || this.recentMessages.get(`id:${targetMsgId}`)
        || null;
      if (cached?.message) {
        const unwrapped = unwrapMessage(cached.message);
        const mediaKind = extractMediaKind(unwrapped);
        const mediaInfo = extractMediaInfo(unwrapped);
        if (mediaInfo) {
          const att = await this.extractInboundAttachment(cached.message, unwrapped, mediaKind, {
            isViewOnce: isViewOnceMessage(cached.message, unwrapped),
            mediaMessageKey: mediaInfo.key
          });
          if (att?.downloaded && att?.path) {
            return {
              ok: true,
              source: 'gateway_message',
              messageId: targetMsgId,
              conversationId: cached.key?.remoteJid || jid || null,
              ...att
            };
          }
        }
      }
    }
    const listed = await this.listInboundMedia({ jid, kind: kind || mediaType, query: query || (targetMsgId && !['latest', 'recent', 'last', 'quoted', 'current'].includes(targetMsgId.toLowerCase()) ? targetMsgId : ''), limit: 1 });
    const match = listed.items[0];
    if (!match) {
      return { ok: false, error: 'MEDIA_NOT_FOUND', message: 'No matching inbound media file was found in gateway cache or inbound media directory.', directory: this.mediaDir };
    }
    const hydrated = await this.buildInlineAttachmentFromPath(match.path, match);
    if (!hydrated) {
      return { ok: false, error: 'MEDIA_NOT_FOUND', message: 'Matched media file no longer exists on disk.', directory: this.mediaDir };
    }
    return {
      ok: true,
      source: 'media_dir',
      conversationId: jid || null,
      ...hydrated
    };
  }

  async executeOperation(rawOpArgs = {}) {
    const {
      operation, jid, text, mediaType, kind, path, mediaPath, caption = '', filename, fileName, mimetype,
      ptt = false, gifPlayback = false, asDocument = false, viewOnce = false, hidetag = false,
      mentionAll = false, allowNoMention = false, allowMassIndividualFallback = false,
      mentions = [], numbers, participants: participantList, participantAction, socketArgs = [],
      query, limit, messageId, messageIds, quotedMessageId, emoji, fromMe = false, participant,
      groupAction, subject, description, setting, duration, question, options, values, selectableCount,
      latitude, longitude, name, address, state, download = false, hd = false,
      unpin = false, star, chatAction, action, feature, value, inviteCode, code, link,
      groupJid, backgroundColor, font, jids, privateName, privateEmoji, reason, status, bio, label, enabled,
      target, targetJid, forwardTo, toJid, sourceJid, url, title, email, org, asIcs = false, exportGroup = false,
      startDate, endDate, callType, isScheduleCall, extraGuestsAllowed, isCancelled,
      hideVoter, canAddOption, toAnnouncementGroup, pollType, correctAnswer,
      selectedOptions, votes, option, buttons, nativeFlow, sections, buttonText, footer, cards, album, rows, media,
      publish = false, updates, after, before, newOwnerJid, userJid, pollEncKey,
      theme, bubble, dimLevel, mode, count, stickerPayload, phoneNumber,
      botUser, username, fullName, notify, websites, hours, orderId, token,
      productId, price, currency, labelId, shortcut, collections,
      chatBlocking, allow, allowNonContacts, noticeId, noticeVersion, callId, deviceJid,
      speechText, durationMs,
      content, payload, message: rawMessagePayload, options: rawSendOptions, node, stanza,
      timeoutMs, bypassAntiBan = false, bypassGuard = false, typing
    } = rawOpArgs || {};
    if (!this.sock || this.status !== 'paired') throw Object.assign(new Error('Baileys session is not connected.'), { code: 'SESSION_NOT_PAIRED' });
    const op = typeof operation === 'string' ? operation.trim() : '';
    if (!op || isPairingConnectionSocketMethodBlocked(op)) {
      throw Object.assign(
        new Error(op
          ? `WhatsApp pairing/connection operation is restricted: ${op}`
          : 'Unsupported WhatsApp operation: (missing)'),
        { code: 'WHATSAPP_OPERATION_UNSUPPORTED' }
      );
    }
    const requireJid = () => { if (typeof jid !== 'string' || !jid.includes('@')) throw Object.assign(new Error('A WhatsApp JID is required.'), { code: 'WHATSAPP_JID_INVALID' }); return jid; };
    const ownJid = () => identityJid(this.sock?.user?.id || this.authState?.creds?.me?.id || '');
    const parseInviteCode = raw => {
      const s = String(raw || '').trim();
      if (!s) return '';
      const chatMatch = s.match(/(?:chat\.whatsapp\.com|wa\.me)\/([A-Za-z0-9_-]+)/i);
      if (chatMatch) return chatMatch[1];
      const channelMatch = s.match(/whatsapp\.com\/channel\/([A-Za-z0-9_-]+)/i);
      if (channelMatch) return channelMatch[1];
      return s.split('?')[0].split('/').pop() || '';
    };
    const parseDurationSeconds = (val, defaultSec = 2592000) => {
      if (typeof val === 'number' && Number.isFinite(val) && val >= 0) return val;
      const raw = String(val || '').trim().toLowerCase();
      if (!raw) return defaultSec;
      const map = { '1h': 3600, '24h': 86400, '1d': 86400, '7d': 604800, '30d': 2592000, '90d': 7776000, 'off': 0, '0': 0 };
      if (raw in map) return map[raw];
      const num = Number(raw);
      return Number.isFinite(num) && num >= 0 ? num : defaultSec;
    };
    const resolveUserList = async (items, groupContextJid = null) => {
      const splitMulti = val => {
        const raw = String(val || '').trim();
        if (!raw) return [];
        if (raw.includes(',')) return raw.split(',').map(x => x.trim()).filter(Boolean);
        const spaceParts = raw.split(/\s+/).filter(Boolean);
        if (spaceParts.length > 1 && spaceParts.every(part => part.includes('@') || /^@?\+?\d[\d().-]{5,}$/.test(part))) {
          return spaceParts;
        }
        return [raw];
      };
      const list = Array.isArray(items)
        ? items.flatMap(splitMulti)
        : (typeof items === 'string' && items.trim() ? splitMulti(items) : []);
      const resolved = [];
      for (const item of list) {
        const s = String(item || '').trim();
        if (!s) continue;
        if (s.includes('@')) {
          resolved.push(identityJid(s));
        } else {
          const digits = s.replace(/\D/g, '');
          if (digits.length >= 6 && /^@?\+?\d[\d\s().-]*$/.test(s)) {
            resolved.push(digits);
          } else {
            const num = await this.resolvePhoneNumber(s, { groupJid: groupContextJid });
            if (num) resolved.push(num);
          }
        }
      }
      return resolved;
    };
    const parseBoolFlag = (val, fallback = false) => {
      if (val === undefined || val === null || val === '') return fallback;
      if (typeof val === 'boolean') return val;
      if (typeof val === 'number') return val !== 0;
      const norm = String(val).trim().toLowerCase();
      if (['false', '0', 'no', 'off', 'disable', 'disabled'].includes(norm)) return false;
      if (['true', '1', 'yes', 'on', 'enable', 'enabled', 'hd', 'pin', 'star', 'hidetag', 'vv', 'viewonce'].includes(norm)) return true;
      return fallback;
    };
    const isHidetag = parseBoolFlag(hidetag, false);
    const isMentionAll = parseBoolFlag(mentionAll, false);
    const isAllowNoMention = parseBoolFlag(allowNoMention, false);
    const isAllowMassFallback = parseBoolFlag(allowMassIndividualFallback, false);
    const isPtt = parseBoolFlag(ptt, false);
    const isGifPlayback = parseBoolFlag(gifPlayback, false);
    const isAsDocument = parseBoolFlag(asDocument, false);
    const isViewOnceFlag = parseBoolFlag(viewOnce, false);
    const isDownload = parseBoolFlag(download, false);
    const isHd = parseBoolFlag(hd, false);
    const isUnpinFlag = parseBoolFlag(unpin, false);
    if (op === 'discover') return this.capabilities();
    if (op === 'socket_info') return this.socketInfo();
    if (op === 'mention_capabilities') return this.getGroupMentionCapabilities(requireJid(), { refresh: true });
    if (op === 'list_media') return this.listInboundMedia({ jid, kind: kind || mediaType, query, limit });
    if (op === 'pull_media') return this.pullInboundMedia({ jid, messageId, quotedMessageId, kind: kind || mediaType, query });
    if (op === 'send_text') return this.sendText(requireJid(), String(text || ''), { mentions, hidetag: isHidetag, mentionAll: isMentionAll, allowNoMention: isAllowNoMention, allowMassIndividualFallback: isAllowMassFallback, quotedMessageId, fromMe: parseBoolFlag(fromMe, false), participant });
    if (op === 'send_text_channel_attributed') {
      // Native WhatsApp "Follow channel" presentation (item 4). This only ever
      // attaches forwardedNewsletterMessageInfo that points at a message EMMA
      // genuinely just posted to a real, owned channel — never fabricated
      // metadata. If any precondition fails, it sends a plain message instead.
      return this.sendChannelAttributedText(requireJid(), String(text || ''), {
        inviteCode: inviteCode || code || link,
        quotedMessageId,
        mentions
      });
    }
    if (op === 'send_media' || op === 'send_file') {
      requireJid();
      if (typeof path !== 'string' || !path.trim()) throw Object.assign(new Error('A media or file path is required.'), { code: 'WHATSAPP_MEDIA_PATH_INVALID' });
      let resolvedPath = path;
      if (/^https:\/\//i.test(path)) {
        resolvedPath = await cacheWhatsAppImage(path, this.mediaDir);
      } else {
        const info = await stat(path).catch(() => null);
        if (!info?.isFile()) throw Object.assign(new Error(`File not found at path: ${path}`), { code: 'WHATSAPP_MEDIA_PATH_INVALID' });
      }
      const info = await stat(resolvedPath).catch(() => null);
      if (!info?.isFile()) throw Object.assign(new Error(`File not found at path: ${resolvedPath}`), { code: 'WHATSAPP_MEDIA_PATH_INVALID' });
      const descriptor = inferMediaDescriptor(resolvedPath, mediaType, isAsDocument || operation === 'send_file' && !mediaType && !IMAGE_EXTENSIONS.has(extname(resolvedPath).toLowerCase()) && !VIDEO_EXTENSIONS.has(extname(resolvedPath).toLowerCase()) && !AUDIO_EXTENSIONS.has(extname(resolvedPath).toLowerCase()));
      const effectiveType = descriptor.mediaType;
      const effectiveName = filename || fileName || descriptor.fileName;
      const effectiveMime = mimetype || descriptor.mimetype;
      const data = await readFile(resolvedPath);
      const content = { [effectiveType]: data };
      const hasMediaMentions = isMentionAll || (Array.isArray(mentions) && mentions.length > 0) || (typeof mentions === 'string' && mentions.trim().length > 0);
      if (jid.endsWith('@g.us') && (hasMediaMentions || /@\S/.test(String(caption || ''))) && (!this.groupParticipants.has(jid) || !this.getCachedGroupMetadata(jid))) {
        await this.fetchGroupParticipants(jid);
      }
      if (caption) {
        const guardedCaption = guardOutboundText(scrubRawWhatsAppIds(String(caption)));
        if (!guardedCaption.ok) {
          throw Object.assign(new Error(`Blocked outbound internal/leaked caption (${guardedCaption.reason}).`), { code: 'OUTBOUND_LEAK_BLOCKED', details: { reason: guardedCaption.reason } });
        }
        const mediaSupport = isMentionAll ? await this.getNativeMentionAllSupport() : { supported: true };
        const resolved = this.resolveMentions(jid, guardedCaption.text, mentions, { hidetag: isHidetag, mentionAll: isMentionAll, allowMassIndividualFallback: isAllowMassFallback, nativeMentionAllSupported: mediaSupport.supported });
        if ((isMentionAll || (Array.isArray(mentions) && mentions.some(isMentionAllSentinel))) && resolved.outcome === MENTION_OUTCOMES.UNSUPPORTED) {
          throw Object.assign(new Error(resolved.warning || 'Native @all is not available for this group or WhatsApp session.'), { code: 'MENTION_ALL_UNSUPPORTED', details: { eligibility: resolved.eligibility } });
        }
        content.caption = resolved.wireText;
        if (resolved.mentions.length) content.mentions = resolved.mentions;
        if (resolved.mentionAll) content.mentionAll = true;
      } else if (hasMediaMentions || isMentionAll) {
        const mediaSupport = isMentionAll ? await this.getNativeMentionAllSupport() : { supported: true };
        const resolved = this.resolveMentions(jid, '', mentions, { hidetag: isHidetag, mentionAll: isMentionAll, allowMassIndividualFallback: isAllowMassFallback, nativeMentionAllSupported: mediaSupport.supported });
        if ((isMentionAll || (Array.isArray(mentions) && mentions.some(isMentionAllSentinel))) && resolved.outcome === MENTION_OUTCOMES.UNSUPPORTED) {
          throw Object.assign(new Error(resolved.warning || 'Native @all is not available for this group or WhatsApp session.'), { code: 'MENTION_ALL_UNSUPPORTED', details: { eligibility: resolved.eligibility } });
        }
        if (resolved.mentions.length) content.mentions = resolved.mentions;
        if (resolved.mentionAll) content.mentionAll = true;
      }
      if (effectiveType === 'document') {
        content.fileName = effectiveName;
        content.mimetype = effectiveMime;
      } else if (mimetype || descriptor.mimetype) {
        content.mimetype = effectiveMime;
      }
      if (effectiveType === 'audio') content.ptt = isPtt;
      if (effectiveType === 'video' && (isGifPlayback || descriptor.isGif)) content.gifPlayback = true;
      if (isViewOnceFlag) content.viewOnce = true;
      const sendOptions = {};
      if (quotedMessageId) {
        const quotedRecord = this.resolveMessageRecord({ jid, messageId: quotedMessageId, fromMe, participant });
        sendOptions.quoted = quotedRecord.message ? quotedRecord.message : { key: quotedRecord.key };
      }
      const isVoiceNoteOut = effectiveType === 'audio' && Boolean(content.ptt);
      const sent = await this.antiBan.schedule(
        isVoiceNoteOut
          ? {
              chatId: jid,
              kind: 'message',
              text: speechText || content.caption || '',
              typing: true,
              presenceState: 'recording',
              presenceDurationMs: computeNaturalRecordingDurationMs({
                durationMs: Number.isFinite(Number(durationMs)) && Number(durationMs) > 0 ? Number(durationMs) : null,
                audio: data,
                audioBytes: data.length,
                text: speechText || content.caption || ''
              }),
              sendPresence: (state, targetJid) => this.sendTyping(targetJid, state)
            }
          : { chatId: jid, kind: 'message', text: content.caption || '', typing: false },
        async () => withOperationTimeout(() => (Object.keys(sendOptions).length
          ? this.sock.sendMessage(jid, content, sendOptions)
          : this.sock.sendMessage(jid, content)))
      );
      if (sent?.key?.id) this.rememberMessageKey({ ...sent.key, fromMe: true }, sent, jid);
      this.emitOutboundEvent({
        event: isVoiceNoteOut ? 'outbound.voice_note' : 'outbound.media',
        socketEvent: 'messages.upsert',
        protocolType: isVoiceNoteOut ? 'audioMessage (ptt)' : `${effectiveType}Message`,
        operation: op,
        action: isVoiceNoteOut ? 'ptt' : effectiveType,
        chatId: jid,
        messageId: sent?.key?.id || null,
        quotedMessageId: quotedMessageId || null,
        summary: `Sent ${isVoiceNoteOut ? 'voice note (audioMessage ptt)' : `${effectiveType}Message`}${effectiveName ? `: ${effectiveName}` : ''}`,
        data: { mediaType: effectiveType, mimetype: effectiveMime, fileName: effectiveName, ptt: Boolean(content.ptt), gifPlayback: Boolean(content.gifPlayback), viewOnce: Boolean(content.viewOnce) }
      });
      this.appLogger?.waOut?.('Sent WhatsApp media/file', {
        chat: jid,
        mediaType: effectiveType,
        fileName: effectiveName,
        quoted: quotedMessageId || undefined,
        messageId: sent?.key?.id || undefined
      }, content.caption || `[${effectiveType}: ${effectiveName}]`);
      return { messageId: sent?.key?.id || null, accepted: true, mediaType: effectiveType };
    }
    if (op === 'react') {
      requireJid();
      const reactionText = String(emoji ?? '');
      if (jid.endsWith('@newsletter') && typeof this.sock.newsletterReactMessage === 'function') {
        const record = (() => {
          try { return this.resolveMessageRecord({ jid, messageId: messageId || quotedMessageId || 'latest', fromMe, participant }); } catch { return null; }
        })();
        const serverId = String(record?.key?.server_id || record?.key?.serverId || messageId || quotedMessageId || '');
        if (!serverId) throw Object.assign(new Error('Provide a channel messageId or server_id to react.'), { code: 'WHATSAPP_MESSAGE_ID_REQUIRED' });
        await this.antiBan.schedule(
          { chatId: jid, kind: 'control' },
          async () => this.sock.newsletterReactMessage(jid, serverId, reactionText)
        );
        this.emitOutboundEvent({
          event: 'outbound.reaction',
          socketEvent: 'newsletter.reaction',
          protocolType: 'newsletterReactMessage',
          operation: 'react',
          action: reactionText ? 'react' : 'unreact',
          chatId: jid,
          targetMessageId: record?.key?.id || messageId || null,
          summary: reactionText ? `Reacted ${reactionText} to channel post` : 'Removed reaction from channel post',
          data: { emoji: reactionText, serverId, targetMessageId: record?.key?.id || messageId || null }
        });
        return { messageId: null, targetMessageId: record?.key?.id || messageId || null, serverId, emoji: reactionText, accepted: true };
      }
      const record = this.resolveMessageRecord({ jid, messageId, fromMe, participant });
      const sent = await this.antiBan.schedule(
        { chatId: jid, kind: 'control' },
        async () => this.sock.sendMessage(jid, { react: { text: reactionText, key: record.key } })
      );
      this.emitOutboundEvent({
        event: 'outbound.reaction',
        socketEvent: 'messages.reaction',
        protocolType: 'reactionMessage',
        operation: 'react',
        action: reactionText ? 'react' : 'unreact',
        chatId: jid,
        messageId: sent?.key?.id || null,
        targetMessageId: record.key.id,
        summary: reactionText ? `Reacted ${reactionText} to message` : 'Removed reaction from message',
        data: { emoji: reactionText, targetMessageId: record.key.id }
      });
      return { messageId: sent?.key?.id || null, targetMessageId: record.key.id, emoji: reactionText, accepted: true };
    }
    if (op === 'edit_message') {
      requireJid();
      const guarded = guardOutboundText(String(text || ''));
      if (!guarded.ok) {
        throw Object.assign(new Error(`Blocked outbound internal/leaked edit (${guarded.reason}).`), { code: 'OUTBOUND_LEAK_BLOCKED', details: { reason: guarded.reason } });
      }
      const record = this.resolveMessageRecord({ jid, messageId, fromMe: true, participant });
      const resolved = this.resolveMentions(jid, guarded.text, mentions);
      const editContent = {
        text: resolved.wireText,
        edit: record.key,
        ...(resolved.mentions.length ? { mentions: resolved.mentions } : {})
      };
      const sent = await this.antiBan.schedule(
        { chatId: jid, kind: 'control' },
        async () => this.sock.sendMessage(jid, editContent)
      );
      if (sent?.key?.id) this.rememberMessageKey({ ...sent.key, fromMe: true }, sent, jid);
      this.emitOutboundEvent({
        event: 'outbound.edit',
        socketEvent: 'messages.update',
        protocolType: 'protocolMessage.MESSAGE_EDIT',
        operation: 'edit_message',
        action: 'edit',
        chatId: jid,
        messageId: sent?.key?.id || record.key.id,
        targetMessageId: record.key.id,
        summary: `Edited message ${record.key.id}`,
        data: { editedMessageId: record.key.id }
      });
      return { messageId: sent?.key?.id || record.key.id, editedMessageId: record.key.id, accepted: true };
    }
    if (op === 'delete_message') {
      requireJid();
      const record = this.resolveMessageRecord({ jid, messageId, fromMe, participant });
      const sent = await this.antiBan.schedule(
        { chatId: jid, kind: 'control' },
        async () => this.sock.sendMessage(jid, { delete: record.key })
      );
      this.emitOutboundEvent({
        event: 'outbound.delete',
        socketEvent: 'messages.delete',
        protocolType: 'protocolMessage.REVOKE',
        operation: 'delete_message',
        action: 'delete',
        chatId: jid,
        messageId: sent?.key?.id || record.key.id,
        targetMessageId: record.key.id,
        summary: `Deleted message ${record.key.id}`,
        data: { deletedMessageId: record.key.id }
      });
      return { messageId: sent?.key?.id || record.key.id, deletedMessageId: record.key.id, accepted: true };
    }
    if (op === 'mark_read') {
      requireJid();
      const ids = Array.isArray(messageIds) && messageIds.length ? messageIds : (messageId ? [messageId] : []);
      if (!ids.length) throw Object.assign(new Error('Provide messageId or messageIds to mark as read.'), { code: 'WHATSAPP_MESSAGE_ID_REQUIRED' });
      const unseenIds = [];
      for (const rawId of ids) {
        const idStr = String(rawId);
        const dedupeKey = `${jid}:${idStr}`;
        if (!this.readMessageIds.has(dedupeKey)) {
          unseenIds.push(idStr);
        }
      }
      if (!unseenIds.length) {
        return { jid, count: 0, messageIds: [], skippedDuplicates: true, accepted: true };
      }
      const keys = unseenIds.map(id => this.resolveMessageRecord({ jid, messageId: id, fromMe: false, participant }).key);
      await this.antiBan.schedule(
        { chatId: jid, kind: 'control' },
        async () => this.sock.readMessages(keys)
      );
      for (const k of keys) {
        const dedupeKey = `${jid}:${k.id}`;
        this.readMessageIds.add(dedupeKey);
        if (this.readMessageIds.size > 2000) {
          const oldest = this.readMessageIds.values().next().value;
          if (oldest !== undefined) this.readMessageIds.delete(oldest);
        }
      }
      this.emitOutboundEvent({
        event: 'outbound.read_receipt',
        socketEvent: 'message-receipt.update',
        protocolType: 'receipt.read',
        operation: 'mark_read',
        action: 'read',
        chatId: jid,
        messageId: keys[0]?.id || null,
        summary: `Sent read receipt for ${keys.length} message(s)`,
        data: { messageIds: keys.map(k => k.id) }
      });
      return { jid, count: keys.length, messageIds: keys.map(k => k.id), accepted: true };
    }
    if (op === 'send_poll') {
      requireJid();
      const pollTitle = String(question || name || text || '').trim();
      const guardedTitle = guardOutboundText(pollTitle);
      if (!guardedTitle.ok) {
        throw Object.assign(new Error(`Blocked outbound internal/leaked poll (${guardedTitle.reason}).`), { code: 'OUTBOUND_LEAK_BLOCKED', details: { reason: guardedTitle.reason } });
      }
      const rawOptions = Array.isArray(options)
        ? options
        : (Array.isArray(values)
          ? values
          : (typeof options === 'string' && options.trim()
            ? (options.includes('|') ? options.split('|') : options.split(','))
            : []));
      const isImagePoll = rawOptions.some(item => item && typeof item === 'object' && (item.image || item.path || item.url));
      if (rawOptions.length < 2) {
        throw Object.assign(new Error('Provide at least two poll options.'), { code: 'WHATSAPP_POLL_OPTIONS_INVALID' });
      }
      const parsedSelectable = Number(selectableCount);
      const selCount = Number.isInteger(parsedSelectable) && parsedSelectable >= 1
        ? Math.min(parsedSelectable, rawOptions.length)
        : 1;
      const normalizedPollType = String(pollType || '').trim().toLowerCase() === 'quiz' || Number(pollType) === 1
        ? 'quiz'
        : 'standard';
      let sent = null;
      let pollValues = [];
      let resolvedCorrectAnswer = null;
      const pollQuotedRecord = quotedMessageId ? this.resolveMessageRecord({ jid, messageId: quotedMessageId, fromMe, participant }) : null;
      const pollSendOpts = pollQuotedRecord ? { quoted: pollQuotedRecord.message || { key: pollQuotedRecord.key } } : {};
      let pollEndDate = null;
      if (endDate !== undefined && endDate !== null && endDate !== '') {
        const parsedEnd = endDate instanceof Date ? endDate : new Date(endDate);
        if (!Number.isNaN(parsedEnd.getTime())) pollEndDate = parsedEnd;
      } else if (duration !== undefined && duration !== null && duration !== '') {
        const sec = parseDurationSeconds(duration, 0);
        if (sec > 0) pollEndDate = new Date(Date.now() + sec * 1000);
      }
      if (isImagePoll && typeof this.sock.sendImagePoll === 'function') {
        const imgOptions = [];
        for (const item of rawOptions) {
          const optName = String(item?.name ?? item?.optionName ?? item?.text ?? '').trim();
          const imgSrc = item?.image || item?.path || item?.url;
          if (!optName) continue;
          let imgBuf = null;
          if (Buffer.isBuffer(imgSrc)) imgBuf = imgSrc;
          else if (typeof imgSrc === 'string' && imgSrc.trim()) {
            const p = /^https:\/\//i.test(imgSrc) ? await cacheWhatsAppImage(imgSrc, this.mediaDir) : imgSrc;
            imgBuf = await readFile(p);
          }
          pollValues.push(optName);
          imgOptions.push({ name: optName, image: imgBuf });
        }
        if (pollValues.length < 2) {
          throw Object.assign(new Error('Provide at least two valid image poll options.'), { code: 'WHATSAPP_POLL_OPTIONS_INVALID' });
        }
        const pollMessageSecret = randomBytes(32);
        const imagePollPayload = {
          name: guardedTitle.text,
          values: imgOptions,
          selectableCount: selCount,
          messageSecret: pollMessageSecret,
          ...(pollEndDate ? { endDate: pollEndDate } : {}),
          ...(hideVoter !== undefined && hideVoter !== '' ? { hideVoter: parseBoolFlag(hideVoter, false) } : {}),
          ...(canAddOption !== undefined && canAddOption !== '' ? { canAddOption: parseBoolFlag(canAddOption, false) } : {})
        };
        sent = await this.antiBan.schedule(
          { chatId: jid, kind: 'message', typing: false },
          async () => this.sock.sendImagePoll(jid, imagePollPayload, pollSendOpts)
        );
        if (sent) sent._emmaMessageSecret = pollMessageSecret;
      } else {
        pollValues = rawOptions
          .map(item => (typeof item === 'object' && item !== null ? String(item.name ?? item.optionName ?? item.text ?? '') : String(item || '')).trim())
          .filter(Boolean);
        if (pollValues.length < 2) {
          throw Object.assign(new Error('Provide at least two poll options.'), { code: 'WHATSAPP_POLL_OPTIONS_INVALID' });
        }
        const pollMessageSecret = randomBytes(32);
        const pollPayload = { name: guardedTitle.text, values: pollValues, selectableCount: selCount, messageSecret: pollMessageSecret };
        if (pollEndDate) pollPayload.endDate = pollEndDate;
        if (hideVoter !== undefined && hideVoter !== '') pollPayload.hideVoter = parseBoolFlag(hideVoter, false);
        if (canAddOption !== undefined && canAddOption !== '') pollPayload.canAddOption = parseBoolFlag(canAddOption, false);
        if (toAnnouncementGroup !== undefined && toAnnouncementGroup !== '') pollPayload.toAnnouncementGroup = parseBoolFlag(toAnnouncementGroup, false);
        const numericPollType = normalizedPollType === 'quiz'
          ? 1
          : (pollType !== undefined && pollType !== '' && Number.isFinite(Number(pollType)) ? Number(pollType) : 0);
        if (pollType !== undefined && pollType !== '' || numericPollType === 1) pollPayload.pollType = numericPollType;
        if (correctAnswer !== undefined && correctAnswer !== null && String(correctAnswer).trim() !== '') {
          const trimmedAnswer = String(correctAnswer).trim();
          const ansIdx = Number(trimmedAnswer);
          resolvedCorrectAnswer = Number.isInteger(ansIdx) && ansIdx >= 1 && ansIdx <= pollValues.length
            ? pollValues[ansIdx - 1]
            : trimmedAnswer;
          pollPayload.correctAnswer = resolvedCorrectAnswer;
        }
        if (numericPollType === 1 && !resolvedCorrectAnswer) {
          throw Object.assign(new Error('Quiz polls (pollType=quiz/1) require a correctAnswer.'), { code: 'WHATSAPP_POLL_OPTIONS_INVALID' });
        }
        sent = await this.antiBan.schedule(
          { chatId: jid, kind: 'message', typing: false },
          async () => (Object.keys(pollSendOpts).length
            ? this.sock.sendMessage(jid, { poll: pollPayload }, pollSendOpts)
            : this.sock.sendMessage(jid, { poll: pollPayload }))
        );
        if (sent) sent._emmaMessageSecret = pollMessageSecret;
      }
      const createdId = sent?.key?.id || null;
      if (createdId) {
        this.rememberMessageKey({ ...sent.key, fromMe: true }, sent, jid);
        const extracted = extractPollCreationData(sent?.message || sent);
        const encKey = extracted?.encKey || sent?._emmaMessageSecret || randomBytes(32);
        const mePn = ownJid();
        const meLid = identityJid(this.sock?.user?.lid || this.authState?.creds?.me?.lid || (mePn ? this.phoneToLid.get(mePn) : '') || '');
        const groupMeta = jid.endsWith('@g.us') ? this.getCachedGroupMetadata(jid) : null;
        const useLidCreator = Boolean(meLid) && (jid.endsWith('@lid') || (jid.endsWith('@g.us') && (groupMeta?.addressingMode || 'lid') === 'lid'));
        this.recordPollCreation({
          messageId: createdId,
          jid,
          rawRemoteJid: sent?.key?.remoteJid || jid,
          question: guardedTitle.text,
          options: pollValues,
          selectableCount: selCount,
          encKey,
          pollType: normalizedPollType,
          correctAnswer: resolvedCorrectAnswer,
          isImagePoll,
          hideVoter: parseBoolFlag(hideVoter, false),
          canAddOption: parseBoolFlag(canAddOption, false),
          creatorJid: useLidCreator ? meLid : (mePn || jid),
          serverId: sent?.key?.server_id || sent?.key?.serverId || null
        });
      }
      this.emitOutboundEvent({
        event: 'outbound.poll',
        socketEvent: 'messages.upsert',
        protocolType: isImagePoll ? 'imagePollCreationMessage' : 'pollCreationMessage',
        operation: 'send_poll',
        action: 'poll',
        chatId: jid,
        messageId: createdId,
        summary: `Sent ${isImagePoll ? 'image ' : ''}${normalizedPollType === 'quiz' ? 'quiz ' : ''}poll "${guardedTitle.text}" (${pollValues.length} options)`,
        data: { question: guardedTitle.text, optionsCount: pollValues.length, selectableCount: selCount, pollType: normalizedPollType, isImagePoll }
      });
      return {
        jid,
        messageId: createdId,
        pollType: normalizedPollType,
        isImagePoll,
        options: pollValues,
        accepted: true
      };
    }
    if (op === 'send_location') {
      requireJid();
      const lat = Number(latitude);
      const lng = Number(longitude);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
        throw Object.assign(new Error('Provide finite latitude and longitude numbers.'), { code: 'WHATSAPP_LOCATION_INVALID' });
      }
      const location = { degreesLatitude: lat, degreesLongitude: lng };
      if (typeof name === 'string' && name.trim()) location.name = name.trim();
      if (typeof address === 'string' && address.trim()) location.address = address.trim();
      const sent = await this.antiBan.schedule(
        { chatId: jid, kind: 'message', typing: false },
        async () => this.sock.sendMessage(jid, { location })
      );
      if (sent?.key?.id) this.rememberMessageKey({ ...sent.key, fromMe: true }, sent, jid);
      this.emitOutboundEvent({
        event: 'outbound.location',
        socketEvent: 'messages.upsert',
        protocolType: 'locationMessage',
        operation: 'send_location',
        action: 'location',
        chatId: jid,
        messageId: sent?.key?.id || null,
        summary: `Sent location${location.name ? ` (${location.name})` : ''}`,
        data: { latitude: lat, longitude: lng, name: location.name || undefined }
      });
      return { messageId: sent?.key?.id || null, accepted: true };
    }
    if (op === 'send_presence') {
      const targetJid = typeof jid === 'string' && jid.includes('@') ? jid : undefined;
      const presenceState = String(state || 'composing').trim().toLowerCase();
      if (!['available', 'unavailable', 'composing', 'recording', 'paused'].includes(presenceState)) {
        throw Object.assign(new Error('Unsupported presence state.'), { code: 'PRESENCE_STATE_INVALID' });
      }
      await this.sock.sendPresenceUpdate(presenceState, targetJid);
      this.emitOutboundEvent({
        event: 'outbound.presence',
        socketEvent: 'presence.update',
        protocolType: `presence.${presenceState}`,
        operation: 'send_presence',
        action: presenceState,
        chatId: targetJid || null,
        summary: `Updated WhatsApp presence to ${presenceState}`,
        data: { state: presenceState }
      });
      return { jid: targetJid || null, state: presenceState, accepted: true };
    }
    if (op === 'group_metadata') {
      const targetGroupJid = requireJid();
      const cached = this.getCachedGroupMetadata(targetGroupJid);
      const meta = cached || await this.sock.groupMetadata(targetGroupJid);
      if (meta && !cached) this.rememberGroupMetadata(meta);
      const participants = (meta?.participants || []).map(p => ({
        id: p.id,
        name: p.notify || p.name || this.lookupName(p.id) || null,
        admin: p.admin || null
      }));
      return { id: meta?.id, subject: meta?.subject, description: meta?.desc || null, owner: meta?.owner || null, size: participants.length, announceOnly: Boolean(meta?.announce), participants: participants.slice(0, 50), participantsTruncated: participants.length > 50 };
    }
    if (op === 'list_groups') {
      const all = await this.fetchGroups();
      const needle = this.normalizeName(query);
      const filtered = needle ? all.filter(group => this.normalizeName(group.subject).includes(needle)) : all;
      const cap = Math.max(1, Math.min(50, Number.isInteger(limit) ? limit : 30));
      return { total: all.length, shown: Math.min(cap, filtered.length), groups: filtered.slice(0, cap), note: 'Refer to groups by subject; do not show IDs to the user.' };
    }
    if (op === 'find_group') {
      const needle = this.normalizeName(query);
      if (!needle) throw Object.assign(new Error('Provide the group name to look for in query.'), { code: 'WHATSAPP_QUERY_REQUIRED' });
      const words = needle.split(' ').filter(Boolean);
      const scored = (await this.fetchGroups()).map(group => {
        const groupName = this.normalizeName(group.subject);
        const overlap = words.filter(word => groupName.includes(word)).length / words.length;
        const score = groupName === needle ? 100 : groupName.startsWith(needle) ? 90 : groupName.includes(needle) ? 80 : overlap >= 0.5 ? Math.round(overlap * 60) : 0;
        return { ...group, score };
      }).filter(group => group.score > 0).sort((a, b) => b.score - a.score).slice(0, Math.max(1, Math.min(10, Number.isInteger(limit) ? limit : 5)));
      return { query, matches: scored, note: scored.length ? 'Use the matching group\'s id as jid for later operations; do not show IDs to the user.' : 'No group name matched. The account may not be a member, or the name differs; try list_groups with a shorter query.' };
    }
    if (op === 'contact_lookup') {
      const values = Array.isArray(numbers) ? numbers : typeof numbers === 'string' ? [numbers] : [];
      if (!values.length) throw Object.assign(new Error('Provide one or more phone numbers.'), { code: 'WHATSAPP_CONTACTS_REQUIRED' });
      return this.sock.onWhatsApp(...values.map(value => String(value).replace(/\D/g, '')));
    }
    if (op === 'profile_picture') {
      const url = await this.sock.profilePictureUrl(requireJid(), 'image').catch(() => null);
      return { url, ...(url && isDownload ? { path: await cacheWhatsAppImage(url, this.mediaDir) } : {}) };
    }
    if (op === 'group_participants') {
      const effectiveGroupJid = typeof jid === 'string' && jid.includes('@') ? jid : groupJid;
      if (typeof effectiveGroupJid !== 'string' || !effectiveGroupJid.includes('@')) {
        throw Object.assign(new Error('A WhatsApp JID is required.'), { code: 'WHATSAPP_JID_INVALID' });
      }
      const rawInputs = Array.isArray(numbers) && numbers.length ? numbers
        : (Array.isArray(participantList) && participantList.length ? participantList
          : (Array.isArray(jids) && jids.length ? jids
            : (typeof numbers === 'string' && numbers.trim() ? [numbers]
              : (typeof participantList === 'string' && participantList.trim() ? [participantList]
                : (typeof participant === 'string' && participant.trim() ? [participant] : [])))));
      if (!rawInputs.length) throw Object.assign(new Error('Provide participant phone numbers or JIDs.'), { code: 'WHATSAPP_CONTACTS_REQUIRED' });
      if (!['add', 'remove', 'promote', 'demote'].includes(participantAction)) throw Object.assign(new Error('Unsupported participant action.'), { code: 'WHATSAPP_GROUP_ACTION_INVALID' });
      const cleanNumbers = await resolveUserList(rawInputs, effectiveGroupJid);
      if (!cleanNumbers.length) throw Object.assign(new Error('Could not resolve valid WhatsApp participant phone numbers or JIDs.'), { code: 'WHATSAPP_CONTACTS_REQUIRED' });
      const gpResult = await this.antiBan.schedule(
        { chatId: effectiveGroupJid, kind: 'control' },
        async () => this.sock.groupParticipantsUpdate(effectiveGroupJid, cleanNumbers, participantAction)
      );
      this.emitOutboundEvent({
        event: 'outbound.group_participants',
        socketEvent: 'group-participants.update',
        protocolType: `group-participants.${participantAction}`,
        operation: 'group_participants',
        action: participantAction,
        chatId: effectiveGroupJid,
        participants: cleanNumbers.map(n => ({ phoneNumber: n.replace(/\D/g, ''), name: this.lookupName(n.includes('@') ? n : `${n}@s.whatsapp.net`) || `+${n.replace(/\D/g, '')}` })),
        summary: `Updated group participants (${participantAction}) for ${cleanNumbers.length} member(s)`,
        data: { participantAction, count: cleanNumbers.length }
      });
      return gpResult;
    }
    if (op === 'group_update') {
      requireJid();
      const act = String(groupAction || '').trim().toLowerCase();
      if (act === 'subject') {
        await this.antiBan.schedule({ chatId: jid, kind: 'control' }, async () => this.sock.groupUpdateSubject(jid, String(subject ?? text ?? '')));
        this.emitOutboundEvent({ event: 'outbound.group_update', socketEvent: 'groups.update', protocolType: 'groups.update.subject', operation: 'group_update', action: 'subject', chatId: jid, subject: String(subject ?? text ?? ''), summary: `Updated group subject to "${String(subject ?? text ?? '')}"` });
        return { jid, action: 'subject', accepted: true };
      }
      if (act === 'description') {
        await this.antiBan.schedule({ chatId: jid, kind: 'control' }, async () => this.sock.groupUpdateDescription(jid, String(description ?? text ?? '')));
        this.emitOutboundEvent({ event: 'outbound.group_update', socketEvent: 'groups.update', protocolType: 'groups.update.description', operation: 'group_update', action: 'description', chatId: jid, summary: 'Updated group description' });
        return { jid, action: 'description', accepted: true };
      }
      if (act === 'setting') {
        if (!['announcement', 'not_announcement', 'locked', 'unlocked'].includes(setting)) {
          throw Object.assign(new Error('Unsupported group setting.'), { code: 'WHATSAPP_GROUP_ACTION_INVALID' });
        }
        await this.antiBan.schedule({ chatId: jid, kind: 'control' }, async () => this.sock.groupSettingUpdate(jid, setting));
        this.emitOutboundEvent({ event: 'outbound.group_update', socketEvent: 'groups.update', protocolType: `groups.update.${setting}`, operation: 'group_update', action: 'setting', chatId: jid, summary: `Updated group setting to ${setting}`, data: { setting } });
        return { jid, action: 'setting', setting, accepted: true };
      }
      if (act === 'lock_all') {
        await this.antiBan.schedule({ chatId: jid, kind: 'control' }, async () => {
          await this.sock.groupSettingUpdate(jid, 'announcement');
          await this.sock.groupSettingUpdate(jid, 'locked');
        });
        this.emitOutboundEvent({ event: 'outbound.group_update', socketEvent: 'groups.update', protocolType: 'groups.update.lock_all', operation: 'group_update', action: 'lock_all', chatId: jid, summary: 'Locked group messages and info edits to admins only' });
        return { jid, action: 'lock_all', announcement: true, locked: true, accepted: true };
      }
      if (act === 'unlock_all') {
        await this.antiBan.schedule({ chatId: jid, kind: 'control' }, async () => {
          await this.sock.groupSettingUpdate(jid, 'not_announcement');
          await this.sock.groupSettingUpdate(jid, 'unlocked');
        });
        this.emitOutboundEvent({ event: 'outbound.group_update', socketEvent: 'groups.update', protocolType: 'groups.update.unlock_all', operation: 'group_update', action: 'unlock_all', chatId: jid, summary: 'Unlocked group messages and info edits for members' });
        return { jid, action: 'unlock_all', announcement: false, locked: false, accepted: true };
      }
      if (act === 'invite_code') {
        const invite = await this.sock.groupInviteCode(jid);
        return { jid, action: 'invite_code', code: invite, inviteLink: invite ? `https://chat.whatsapp.com/${invite}` : null };
      }
      if (act === 'revoke_invite' || act === 'revoke') {
        const nextCode = await this.antiBan.schedule({ chatId: jid, kind: 'control' }, async () => this.sock.groupRevokeInvite(jid));
        this.emitOutboundEvent({ event: 'outbound.group_update', socketEvent: 'groups.update', protocolType: 'groups.update.revoke_invite', operation: 'group_update', action: 'revoke_invite', chatId: jid, summary: 'Revoked and regenerated group invite link' });
        return { jid, action: 'revoke_invite', code: nextCode, inviteLink: nextCode ? `https://chat.whatsapp.com/${nextCode}` : null };
      }
      if (act === 'leave') {
        await this.antiBan.schedule({ chatId: jid, kind: 'control' }, async () => this.sock.groupLeave(jid));
        this.emitOutboundEvent({ event: 'outbound.group_update', socketEvent: 'group-participants.update', protocolType: 'group-participants.leave', operation: 'group_update', action: 'leave', chatId: jid, summary: 'Left WhatsApp group' });
        return { jid, action: 'leave', accepted: true };
      }
      if (act === 'ephemeral') {
        const seconds = parseDurationSeconds(duration ?? setting, 0);
        await this.antiBan.schedule({ chatId: jid, kind: 'control' }, async () => this.sock.groupToggleEphemeral(jid, seconds));
        this.emitOutboundEvent({ event: 'outbound.group_update', socketEvent: 'groups.update', protocolType: 'groups.update.ephemeral', operation: 'group_update', action: 'ephemeral', chatId: jid, summary: `Updated disappearing messages duration to ${seconds}s`, data: { duration: seconds } });
        return { jid, action: 'ephemeral', duration: seconds, accepted: true };
      }
      if (act === 'approval_mode') {
        const mode = ['on', 'true', 'enable', 'enabled', '1'].includes(String(setting ?? enabled ?? value ?? '').trim().toLowerCase()) ? 'on' : 'off';
        await this.antiBan.schedule({ chatId: jid, kind: 'control' }, async () => this.sock.groupJoinApprovalMode(jid, mode));
        this.emitOutboundEvent({ event: 'outbound.group_update', socketEvent: 'groups.update', protocolType: 'groups.update.join_approval', operation: 'group_update', action: 'approval_mode', chatId: jid, summary: `Set group join approval mode to ${mode}`, data: { mode } });
        return { jid, action: 'approval_mode', mode, accepted: true };
      }
      if (act === 'member_add_mode') {
        const rawMode = String(setting ?? value ?? '').trim().toLowerCase();
        const mode = ['all', 'all_member_add', 'members', 'anyone'].includes(rawMode) ? 'all_member_add' : 'admin_add';
        await this.antiBan.schedule({ chatId: jid, kind: 'control' }, async () => this.sock.groupMemberAddMode(jid, mode));
        this.emitOutboundEvent({ event: 'outbound.group_update', socketEvent: 'groups.update', protocolType: 'groups.update.member_add', operation: 'group_update', action: 'member_add_mode', chatId: jid, summary: `Set group member-add mode to ${mode}`, data: { mode } });
        return { jid, action: 'member_add_mode', mode, accepted: true };
      }
      if (act === 'history') {
        const enableHistory = enabled !== undefined && enabled !== ''
          ? parseBoolFlag(enabled, true)
          : !['off', 'false', 'disable', 'disabled', 'admins', '0'].includes(String(setting ?? value ?? 'on').trim().toLowerCase());
        await this.antiBan.schedule({ chatId: jid, kind: 'control' }, async () => this.sock.toggleGroupHistory(jid, enableHistory));
        this.emitOutboundEvent({ event: 'outbound.group_update', socketEvent: 'groups.update', protocolType: 'groups.update.history', operation: 'group_update', action: 'history', chatId: jid, summary: `Set group history sharing to ${enableHistory ? 'all_members' : 'admins_only'}`, data: { enabled: enableHistory } });
        return { jid, action: 'history', enabled: enableHistory, accepted: true };
      }
      if (act === 'member_label') {
        const memberLabel = String(label ?? text ?? value ?? '').trim().slice(0, 30);
        await this.antiBan.schedule({ chatId: jid, kind: 'control' }, async () => this.sock.updateMemberLabel(jid, memberLabel));
        this.emitOutboundEvent({ event: 'outbound.group_update', socketEvent: 'group.member-tag.update', protocolType: 'group.member_label', operation: 'group_update', action: 'member_label', chatId: jid, summary: memberLabel ? `Updated own member tag to "${memberLabel}"` : 'Cleared own member tag', data: { label: memberLabel } });
        return { jid, action: 'member_label', label: memberLabel, accepted: true };
      }
      throw Object.assign(new Error('Unsupported group_update action.'), { code: 'WHATSAPP_GROUP_ACTION_INVALID' });
    }
    if (op === 'group_create') {
      const groupSubject = String(subject ?? name ?? text ?? '').trim();
      if (!groupSubject) throw Object.assign(new Error('Provide a group subject/name.'), { code: 'WHATSAPP_GROUP_SUBJECT_REQUIRED' });
      const rawMembers = Array.isArray(numbers) ? numbers : (Array.isArray(participantList) ? participantList : (typeof numbers === 'string' && numbers.trim() ? [numbers] : []));
      const memberJids = (await resolveUserList(rawMembers)).map(entry => (entry.includes('@') ? entry : `${entry}@s.whatsapp.net`));
      const created = await this.antiBan.schedule({ chatId: '_global', kind: 'control' }, async () => this.sock.groupCreate(groupSubject, memberJids));
      if (created?.id) this.rememberGroupMetadata(created);
      this.emitOutboundEvent({ event: 'outbound.group_create', socketEvent: 'groups.upsert', protocolType: 'groupCreate', operation: 'group_create', action: 'create', chatId: created?.id || null, subject: groupSubject, summary: `Created WhatsApp group "${groupSubject}"` });
      return sanitizeSocketResult(created);
    }
    if (op === 'group_join') {
      const cleanCode = parseInviteCode(inviteCode ?? code ?? link ?? query ?? text);
      if (!cleanCode) throw Object.assign(new Error('Provide a valid WhatsApp group invite code or link.'), { code: 'WHATSAPP_INVITE_CODE_REQUIRED' });
      let joinedJid;
      try {
        joinedJid = await this.antiBan.schedule({ chatId: '_global', kind: 'control' }, async () => this.sock.groupAcceptInvite(cleanCode));
      } catch (err) {
        const msg = String(err?.message || err || '');
        if (/not[- ]?authorized/i.test(msg)) {
          throw Object.assign(
            new Error(`WhatsApp returned not-authorized when trying to accept invite "${cleanCode}". Emma does support joining groups, so this usually means the invite link was reset/revoked, the group restricts joins, this account was previously removed, or it requires admin approval.`),
            { code: 'WHATSAPP_GROUP_JOIN_NOT_AUTHORIZED', cause: err }
          );
        }
        throw err;
      }
      this.emitOutboundEvent({ event: 'outbound.group_update', socketEvent: 'groups.upsert', protocolType: 'groupAcceptInvite', operation: 'group_join', action: 'join', chatId: typeof joinedJid === 'string' ? joinedJid : null, summary: `Joined group via invite code ${cleanCode}` });
      return { joined: true, jid: joinedJid, code: cleanCode };
    }
    if (op === 'group_invite_info') {
      const cleanCode = parseInviteCode(inviteCode ?? code ?? link ?? query ?? text);
      if (!cleanCode) throw Object.assign(new Error('Provide a valid WhatsApp group invite code or link.'), { code: 'WHATSAPP_INVITE_CODE_REQUIRED' });
      const info = await this.sock.groupGetInviteInfo(cleanCode);
      if (info?.id) this.rememberGroupMetadata(info);
      return sanitizeSocketResult(info);
    }
    if (op === 'group_requests') {
      requireJid();
      const reqAction = String(action || groupAction || 'list').trim().toLowerCase();
      if (reqAction === 'list') {
        const list = await this.sock.groupRequestParticipantsList(jid);
        return { jid, count: Array.isArray(list) ? list.length : 0, requests: sanitizeSocketResult(list || []) };
      }
      if (reqAction === 'approve' || reqAction === 'reject') {
        const rawInputs = Array.isArray(numbers) && numbers.length ? numbers : (Array.isArray(participantList) && participantList.length ? participantList : (typeof numbers === 'string' && numbers.trim() ? numbers : []));
        let targetJids = (await resolveUserList(rawInputs, jid)).map(x => (x.includes('@') ? x : `${x}@s.whatsapp.net`));
        if (!targetJids.length) {
          const pending = await this.sock.groupRequestParticipantsList(jid);
          targetJids = (Array.isArray(pending) ? pending : []).map(r => r?.jid || r?.id).filter(Boolean);
        }
        if (!targetJids.length) {
          return { jid, action: reqAction, count: 0, participants: [], accepted: true, message: 'No pending group join requests.' };
        }
        const res = await this.antiBan.schedule({ chatId: jid, kind: 'control' }, async () => this.sock.groupRequestParticipantsUpdate(jid, targetJids, reqAction));
        this.emitOutboundEvent({ event: 'outbound.group_join_request', socketEvent: 'group.join-request', protocolType: `group.join-request.${reqAction}`, operation: 'group_requests', action: reqAction, chatId: jid, summary: `${reqAction === 'approve' ? 'Approved' : 'Rejected'} ${targetJids.length} join request(s)` });
        return { jid, action: reqAction, count: targetJids.length, participants: targetJids, result: sanitizeSocketResult(res), accepted: true };
      }
      throw Object.assign(new Error('Unsupported group_requests action. Use list, approve, or reject.'), { code: 'WHATSAPP_GROUP_ACTION_INVALID' });
    }
    if (op === 'set_profile_picture') {
      const targetJid = (!jid || ['self', 'me'].includes(String(jid).trim().toLowerCase())) ? ownJid() : requireJid();
      if (!targetJid) throw Object.assign(new Error('Own WhatsApp JID is unavailable.'), { code: 'WHATSAPP_JID_INVALID' });
      if (typeof path !== 'string' || !path.trim()) throw Object.assign(new Error('An image file path is required.'), { code: 'WHATSAPP_MEDIA_PATH_INVALID' });
      let resolvedPath = path;
      if (/^https:\/\//i.test(path)) resolvedPath = await cacheWhatsAppImage(path, this.mediaDir);
      const info = await stat(resolvedPath).catch(() => null);
      if (!info?.isFile()) throw Object.assign(new Error(`Image file not found at path: ${path}`), { code: 'WHATSAPP_MEDIA_PATH_INVALID' });
      const buf = await readFile(resolvedPath);
      const dims = isHd ? { hd: true } : undefined;
      await this.antiBan.schedule({ chatId: targetJid, kind: 'control' }, async () => (dims ? this.sock.updateProfilePicture(targetJid, buf, dims) : this.sock.updateProfilePicture(targetJid, buf)));
      this.emitOutboundEvent({ event: 'outbound.profile_update', socketEvent: targetJid.endsWith('@g.us') ? 'groups.update' : 'contacts.update', protocolType: 'updateProfilePicture', operation: 'set_profile_picture', action: 'update_picture', chatId: targetJid, summary: `Updated profile picture (${isHd ? 'HD' : 'standard'})` });
      return { jid: targetJid, updated: true, hd: isHd };
    }
    if (op === 'remove_profile_picture') {
      const targetJid = (!jid || ['self', 'me'].includes(String(jid).trim().toLowerCase())) ? ownJid() : requireJid();
      if (!targetJid) throw Object.assign(new Error('Own WhatsApp JID is unavailable.'), { code: 'WHATSAPP_JID_INVALID' });
      await this.antiBan.schedule({ chatId: targetJid, kind: 'control' }, async () => this.sock.removeProfilePicture(targetJid));
      this.emitOutboundEvent({ event: 'outbound.profile_update', socketEvent: targetJid.endsWith('@g.us') ? 'groups.update' : 'contacts.update', protocolType: 'removeProfilePicture', operation: 'remove_profile_picture', action: 'remove_picture', chatId: targetJid, summary: 'Removed profile picture' });
      return { jid: targetJid, removed: true };
    }
    if (op === 'update_profile') {
      const nextName = typeof name === 'string' && name.trim() ? name.trim() : null;
      const nextBio = typeof (status ?? bio ?? text) === 'string' && String(status ?? bio ?? text).trim() ? String(status ?? bio ?? text).trim() : null;
      if (!nextName && !nextBio) throw Object.assign(new Error('Provide name and/or status/bio text to update.'), { code: 'INPUT_INVALID' });
      if (nextName) await this.antiBan.schedule({ chatId: '_global', kind: 'control' }, async () => this.sock.updateProfileName(nextName));
      if (nextBio) await this.antiBan.schedule({ chatId: '_global', kind: 'control' }, async () => this.sock.updateProfileStatus(nextBio));
      this.emitOutboundEvent({ event: 'outbound.profile_update', socketEvent: 'contacts.update', protocolType: 'updateProfile', operation: 'update_profile', action: 'update', summary: `Updated WhatsApp profile${nextName ? ` name="${nextName}"` : ''}${nextBio ? ' bio' : ''}` });
      return { updated: true, ...(nextName ? { name: nextName } : {}), ...(nextBio ? { status: nextBio } : {}) };
    }
    if (op === 'resolve_jid') {
      const rawTarget = String(query ?? jid ?? text ?? '').trim();
      if (!rawTarget) return { jid: null, note: 'Provide a phone number, LID, group/channel invite link, or run inside a chat.' };
      if (/whatsapp\.com\/channel\//i.test(rawTarget)) {
        const invite = parseInviteCode(rawTarget);
        const info = typeof this.sock.newsletterMetadata === 'function'
          ? await this.sock.newsletterMetadata('invite', invite)
          : (typeof this.sock.newsletterGetInviteInfo === 'function' ? await this.sock.newsletterGetInviteInfo(invite) : null);
        return { kind: 'newsletter', jid: info?.id || null, name: info?.name || null, inviteCode: invite };
      }
      if (rawTarget.endsWith('@newsletter')) {
        return { kind: 'newsletter', jid: rawTarget };
      }
      if (rawTarget.includes('chat.whatsapp.com')) {
        const invite = parseInviteCode(rawTarget);
        const info = await this.sock.groupGetInviteInfo(invite);
        return { kind: 'group', jid: info?.id || null, subject: info?.subject || null, inviteCode: invite };
      }
      if (rawTarget.includes('@g.us')) {
        return { kind: 'group', jid: rawTarget, subject: this.getCachedGroupMetadata(rawTarget)?.subject || null };
      }
      const cleanToken = rawTarget.replace(/^@/, '').replace(/^https?:\/\/(?:www\.)?wa\.me\//i, '').split('?')[0];
      const candidateJid = cleanToken.includes('@') ? identityJid(cleanToken) : (cleanToken.replace(/\D/g, '') ? `${cleanToken.replace(/\D/g, '')}@s.whatsapp.net` : '');
      if (!candidateJid) throw Object.assign(new Error('Could not parse a phone number, JID, LID, or invite link.'), { code: 'WHATSAPP_JID_INVALID' });
      let lid = candidateJid.endsWith('@lid') ? candidateJid : (this.phoneToLid.get(candidateJid) || null);
      let phoneJid = canonicalPhoneJid(candidateJid) || this.lidToPhone.get(candidateJid) || null;
      if (typeof this.sock.findUserId === 'function') {
        const mapped = await this.sock.findUserId(candidateJid).catch(() => null);
        if (mapped?.lid) lid = mapped.lid;
        if (mapped?.phoneNumber) phoneJid = canonicalPhoneJid(mapped.phoneNumber) || mapped.phoneNumber;
        if (lid && phoneJid) this.rememberLidPhoneMapping(lid, phoneJid);
      }
      const checkDigit = phoneJid ? jidUser(phoneJid) : (candidateJid.endsWith('@s.whatsapp.net') ? jidUser(candidateJid) : null);
      const waCheck = checkDigit && typeof this.sock.onWhatsApp === 'function' ? await this.sock.onWhatsApp(checkDigit).catch(() => []) : [];
      return {
        kind: 'user',
        jid: phoneJid || candidateJid,
        ...(phoneJid ? { phoneJid, phoneNumber: jidUser(phoneJid) } : {}),
        ...(lid ? { lid } : {}),
        ...(Array.isArray(waCheck) && waCheck[0] ? { exists: Boolean(waCheck[0].exists), onWhatsAppJid: waCheck[0].jid } : {})
      };
    }
    if (op === 'fetch_status') {
      const hasNumbers = (Array.isArray(numbers) && numbers.length > 0) || (typeof numbers === 'string' && numbers.trim().length > 0);
      const list = hasNumbers ? await resolveUserList(numbers, jid) : (jid ? [jid] : []);
      const targets = list.map(item => (item.includes('@') ? item : `${item}@s.whatsapp.net`));
      if (!targets.length) throw Object.assign(new Error('Provide jid or numbers to fetch About/status info.'), { code: 'WHATSAPP_JID_INVALID' });
      const res = await this.sock.fetchStatus(...targets);
      return { targets, statuses: sanitizeSocketResult(res) };
    }
    if (op === 'privacy_settings') {
      const pAction = String(action || (feature ? 'set' : 'get')).trim().toLowerCase();
      if (pAction === 'get' || (!feature && pAction !== 'set')) {
        const settings = await this.sock.fetchPrivacySettings(true);
        return { settings: sanitizeSocketResult(settings) };
      }
      const feat = String(feature || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
      const rawVal = String(value ?? setting ?? '').trim().toLowerCase();
      if (!feat || !rawVal) throw Object.assign(new Error('Provide privacy feature and value.'), { code: 'INPUT_INVALID' });
      const map = {
        last_seen: 'updateLastSeenPrivacy',
        lastseen: 'updateLastSeenPrivacy',
        online: 'updateOnlinePrivacy',
        profile_picture: 'updateProfilePicturePrivacy',
        pfp: 'updateProfilePicturePrivacy',
        profile: 'updateProfilePicturePrivacy',
        status: 'updateStatusPrivacy',
        bio: 'updateBioPrivacy',
        about: 'updateBioPrivacy',
        groups_add: 'updateGroupsAddPrivacy',
        groups: 'updateGroupsAddPrivacy',
        groupadd: 'updateGroupsAddPrivacy',
        read_receipts: 'updateReadReceiptsPrivacy',
        readreceipts: 'updateReadReceiptsPrivacy',
        calls: 'updateCallPrivacy',
        call: 'updateCallPrivacy',
        messages: 'updateMessagesPrivacy',
        message: 'updateMessagesPrivacy',
        link_previews: 'updateDisableLinkPreviewsPrivacy',
        linkpreview: 'updateDisableLinkPreviewsPrivacy',
        disappearing: 'updateDefaultDisappearingMode',
        ephemeral: 'updateDefaultDisappearingMode'
      };
      const method = map[feat];
      if (!method || typeof this.sock[method] !== 'function') {
        throw Object.assign(new Error(`Unsupported or unavailable privacy feature "${feature}".`), { code: 'WHATSAPP_OPERATION_UNSUPPORTED' });
      }
      let argVal = rawVal;
      if (method === 'updateDisableLinkPreviewsPrivacy') {
        argVal = ['disable', 'disabled', 'true', 'on', '1', 'yes'].includes(rawVal);
      } else if (method === 'updateDefaultDisappearingMode') {
        argVal = parseDurationSeconds(rawVal, 0);
      }
      await this.antiBan.schedule({ chatId: '_global', kind: 'control' }, async () => this.sock[method](argVal));
      this.emitOutboundEvent({ event: 'outbound.privacy_update', socketEvent: 'settings.update', protocolType: method, operation: 'privacy_settings', action: feat, summary: `Updated WhatsApp privacy ${feat} to ${argVal}` });
      return { updated: true, feature: feat, method, value: argVal };
    }
    if (op === 'block_contact' || op === 'unblock_contact') {
      requireJid();
      const act = op === 'block_contact' ? 'block' : 'unblock';
      await this.antiBan.schedule({ chatId: jid, kind: 'control' }, async () => this.sock.updateBlockStatus(jid, act));
      this.emitOutboundEvent({
        event: 'outbound.blocklist',
        socketEvent: 'blocklist.update',
        protocolType: `blocklist.${act}`,
        operation: op,
        action: act,
        chatId: jid,
        summary: `${act === 'block' ? 'Blocked' : 'Unblocked'} WhatsApp contact`
      });
      return { jid, status: act === 'block' ? 'blocked' : 'unblocked', accepted: true };
    }
    if (op === 'blocklist') {
      const blocked = await this.sock.fetchBlocklist();
      const items = (Array.isArray(blocked) ? blocked : []).map(bJid => ({
        jid: bJid,
        name: this.lookupName(bJid) || null
      }));
      return { count: items.length, blocked: items };
    }
    if (op === 'favorites') {
      const favAct = String(action || 'add').trim().toLowerCase();
      const hasNumbers = (Array.isArray(numbers) && numbers.length > 0) || (typeof numbers === 'string' && numbers.trim().length > 0);
      const hasJids = (Array.isArray(jids) && jids.length > 0) || (typeof jids === 'string' && jids.trim().length > 0);
      const targets = (hasJids ? (Array.isArray(jids) ? jids : jids.split(/[,\s]+/).filter(Boolean)) : (hasNumbers ? await resolveUserList(numbers, jid) : (jid ? [jid] : [])))
        .map(item => (item.includes('@') ? item : `${item}@s.whatsapp.net`));
      if (!targets.length) throw Object.assign(new Error('Provide jids or numbers for favorites.'), { code: 'WHATSAPP_JID_INVALID' });
      const res = favAct === 'remove' ? await this.sock.removeFromFavorites(targets) : await this.sock.addToFavorites(targets);
      return { action: favAct === 'remove' ? 'remove' : 'add', jids: targets, result: sanitizeSocketResult(res), accepted: true };
    }
    if (op === 'pin_message') {
      requireJid();
      const record = this.resolveMessageRecord({ jid, messageId, fromMe: parseBoolFlag(fromMe, false), participant });
      const shouldUnpin = isUnpinFlag || String(action || '').trim().toLowerCase() === 'unpin';
      const timeSec = shouldUnpin ? undefined : parseDurationSeconds(duration, 2592000);
      const pinPayload = shouldUnpin ? { pin: record.key, type: 0 } : { pin: record.key, type: 1, time: timeSec };
      const sent = await this.antiBan.schedule({ chatId: jid, kind: 'control' }, async () => this.sock.sendMessage(jid, pinPayload));
      this.emitOutboundEvent({ event: 'outbound.pin_message', socketEvent: 'messages.update', protocolType: 'pinInChatMessage', operation: 'pin_message', action: shouldUnpin ? 'unpin' : 'pin', chatId: jid, targetMessageId: record.key.id, summary: shouldUnpin ? `Unpinned message ${record.key.id}` : `Pinned message ${record.key.id} for ${timeSec}s` });
      return { jid, targetMessageId: record.key.id, pinned: !shouldUnpin, unpinned: shouldUnpin, ...(shouldUnpin ? {} : { duration: timeSec }), messageId: sent?.key?.id || null, accepted: true };
    }
    if (op === 'star_message') {
      requireJid();
      const record = this.resolveMessageRecord({ jid, messageId, fromMe: parseBoolFlag(fromMe, false), participant });
      const shouldStar = star !== undefined && star !== '' ? parseBoolFlag(star, true) : String(action || '').trim().toLowerCase() !== 'unstar';
      await this.antiBan.schedule({ chatId: jid, kind: 'control' }, async () => this.sock.star(jid, [{ id: record.key.id, fromMe: Boolean(record.key.fromMe) }], shouldStar));
      this.emitOutboundEvent({ event: 'outbound.star', socketEvent: 'messages.update', protocolType: 'star', operation: 'star_message', action: shouldStar ? 'star' : 'unstar', chatId: jid, targetMessageId: record.key.id, summary: `${shouldStar ? 'Starred' : 'Unstarred'} message ${record.key.id}` });
      return { jid, targetMessageId: record.key.id, starred: shouldStar, accepted: true };
    }
    if (op === 'chat_modify') {
      requireJid();
      const act = String(chatAction || action || '').trim().toLowerCase();
      const latest = messageId ? this.resolveMessageRecord({ jid, messageId, fromMe, participant }) : (this.getLatestMessageRecord(jid) || { key: { remoteJid: jid, id: 'latest', fromMe: false }, message: null });
      const ts = Number(latest?.message?.messageTimestamp || Math.floor(Date.now() / 1000));
      const lastMessages = [{ key: latest.key, messageTimestamp: Number.isFinite(ts) ? ts : Math.floor(Date.now() / 1000) }];
      let mod;
      if (act === 'clear' || act === 'wipe') mod = { clear: true, lastMessages };
      else if (act === 'pin') mod = { pin: true };
      else if (act === 'unpin') mod = { pin: false };
      else if (act === 'archive') mod = { archive: true, lastMessages };
      else if (act === 'unarchive') mod = { archive: false, lastMessages };
      else if (act === 'mute') mod = ['off', 'unmute', '0', 'false'].includes(String(duration ?? '').trim().toLowerCase()) ? { mute: null } : { mute: Date.now() + parseDurationSeconds(duration, 8 * 3600) * 1000 };
      else if (act === 'unmute') mod = { mute: null };
      else if (act === 'mark_read') mod = { markRead: true, lastMessages };
      else if (act === 'mark_unread') mod = { markRead: false, lastMessages };
      else throw Object.assign(new Error(`Unsupported chat_modify action "${act}". Use clear, pin, unpin, archive, unarchive, mute, unmute, mark_read, or mark_unread.`), { code: 'WHATSAPP_OPERATION_UNSUPPORTED' });
      await this.antiBan.schedule({ chatId: jid, kind: 'control' }, async () => this.sock.chatModify(mod, jid));
      this.emitOutboundEvent({ event: 'outbound.chat_modify', socketEvent: 'chats.update', protocolType: `chatModify.${act}`, operation: 'chat_modify', action: act, chatId: jid, summary: `Modified chat (${act})` });
      return { jid, action: act, accepted: true };
    }
    if (op === 'group_status') {
      let targetGroupJid = typeof jid === 'string' && jid.includes('@') ? jid : null;
      if (!targetGroupJid && (inviteCode || code || link)) {
        const cleanInvite = parseInviteCode(inviteCode || code || link);
        if (cleanInvite && typeof this.sock.groupGetInviteInfo === 'function') {
          const info = await this.sock.groupGetInviteInfo(cleanInvite);
          if (info?.id) {
            this.rememberGroupMetadata(info);
            targetGroupJid = info.id;
          }
        }
      }
      if (!targetGroupJid || !targetGroupJid.includes('@')) {
        targetGroupJid = requireJid();
      }
      const statusAct = String(action || 'send').trim().toLowerCase();
      if (statusAct === 'delete' || statusAct === 'revoke') {
        if (!targetGroupJid.endsWith('@g.us')) {
          throw Object.assign(new Error('group_status delete requires a valid @g.us group JID.'), { code: 'WHATSAPP_JID_INVALID' });
        }
        const record = this.resolveMessageRecord({ jid: targetGroupJid, messageId: messageId || quotedMessageId || 'latest', fromMe: parseBoolFlag(fromMe, true), participant });
        if (typeof this.sock.deleteGroupStatus !== 'function') {
          throw Object.assign(new Error('deleteGroupStatus is not supported on this socket.'), { code: 'WHATSAPP_OPERATION_UNSUPPORTED' });
        }
        await this.antiBan.schedule({ chatId: targetGroupJid, kind: 'control' }, async () => this.sock.deleteGroupStatus(targetGroupJid, record.key));
        this.emitOutboundEvent({ event: 'outbound.group_status', socketEvent: 'messages.delete', protocolType: 'groupStatusRevokeMessage', operation: 'group_status', action: 'delete', chatId: targetGroupJid, targetMessageId: record.key.id, summary: 'Deleted WhatsApp group status' });
        return { jid: targetGroupJid, action: 'delete', targetMessageId: record.key.id, accepted: true };
      }
      const content = {};
      if (path && typeof path === 'string' && path.trim()) {
        let resolvedPath = path;
        if (/^https:\/\//i.test(path)) resolvedPath = await cacheWhatsAppImage(path, this.mediaDir);
        const info = await stat(resolvedPath).catch(() => null);
        if (!info?.isFile()) throw Object.assign(new Error(`Media file not found at path: ${path}`), { code: 'WHATSAPP_MEDIA_PATH_INVALID' });
        const desc = inferMediaDescriptor(resolvedPath, mediaType);
        const buf = await readFile(resolvedPath);
        content[desc.mediaType] = buf;
        if (desc.mediaType === 'audio') { content.mimetype = mimetype || desc.mimetype; content.ptt = Boolean(ptt); }
        if (desc.mediaType === 'video' && (gifPlayback || desc.isGif)) content.gifPlayback = true;
        if (desc.mediaType === 'document') { content.fileName = fileName || desc.fileName; content.mimetype = mimetype || desc.mimetype; }
        if (caption || text) {
          const guarded = guardOutboundText(scrubRawWhatsAppIds(String(caption || text)));
          if (!guarded.ok) throw Object.assign(new Error(`Blocked outbound leaked caption (${guarded.reason}).`), { code: 'OUTBOUND_LEAK_BLOCKED' });
          content.caption = guarded.text;
        }
      } else {
        const guarded = guardOutboundText(scrubRawWhatsAppIds(String(text || caption || '')));
        if (!guarded.ok) throw Object.assign(new Error(`Provide text or a media path for group status (${guarded.reason}).`), { code: 'OUTBOUND_LEAK_BLOCKED' });
        content.text = guarded.text;
      }
      if (privateName || privateEmoji) {
        content.private = { ...(privateName ? { name: String(privateName) } : {}), ...(privateEmoji ? { emoji: String(privateEmoji) } : {}) };
      }
      if (!targetGroupJid.endsWith('@g.us')) {
        throw Object.assign(new Error('group_status requires a valid @g.us group JID.'), { code: 'WHATSAPP_JID_INVALID' });
      }
      const { private: privateAudience, ...statusBody } = content;
      const sent = await this.antiBan.schedule({ chatId: targetGroupJid, kind: 'message', typing: false }, async () => (
        typeof this.sock.sendGroupStatus === 'function'
          ? this.sock.sendGroupStatus(targetGroupJid, content)
          : this.sock.sendMessage(targetGroupJid, { ...statusBody, groupStatus: true, ...(privateAudience !== undefined ? { private: privateAudience } : {}) })
      ));
      if (sent?.key?.id) this.rememberMessageKey({ ...sent.key, fromMe: true }, sent, targetGroupJid);
      this.emitOutboundEvent({ event: 'outbound.group_status', socketEvent: 'messages.upsert', protocolType: 'groupStatusMessage', operation: 'group_status', action: 'send', chatId: targetGroupJid, messageId: sent?.key?.id || null, summary: 'Posted WhatsApp group status' });
      return { jid: targetGroupJid, messageId: sent?.key?.id || null, accepted: true };
    }
    if (op === 'status_post') {
      const audience = new Set();
      for (const rawJ of Array.isArray(jids) ? jids : []) {
        const norm = canonicalPhoneJid(rawJ) || (String(rawJ).includes('@') ? identityJid(rawJ) : null);
        if (norm) audience.add(norm);
      }
      for (const known of this.jidNames.keys()) {
        const pn = canonicalPhoneJid(known);
        if (pn) audience.add(pn);
      }
      for (const pn of this.lidToPhone.values()) {
        const norm = canonicalPhoneJid(pn);
        if (norm) audience.add(norm);
      }
      const me = ownJid();
      if (me) audience.add(me);
      const statusJidList = [...audience];
      const content = {};
      if (path && typeof path === 'string' && path.trim()) {
        let resolvedPath = path;
        if (/^https:\/\//i.test(path)) resolvedPath = await cacheWhatsAppImage(path, this.mediaDir);
        const info = await stat(resolvedPath).catch(() => null);
        if (!info?.isFile()) throw Object.assign(new Error(`Media file not found at path: ${path}`), { code: 'WHATSAPP_MEDIA_PATH_INVALID' });
        const desc = inferMediaDescriptor(resolvedPath, mediaType);
        content[desc.mediaType] = await readFile(resolvedPath);
        if (desc.mediaType === 'audio') { content.mimetype = mimetype || desc.mimetype; content.ptt = Boolean(ptt); }
        if (desc.mediaType === 'video' && (gifPlayback || desc.isGif)) content.gifPlayback = true;
        if (caption || text) {
          const guarded = guardOutboundText(scrubRawWhatsAppIds(String(caption || text)));
          if (!guarded.ok) throw Object.assign(new Error(`Blocked outbound leaked caption (${guarded.reason}).`), { code: 'OUTBOUND_LEAK_BLOCKED' });
          content.caption = guarded.text;
        }
      } else {
        const guarded = guardOutboundText(scrubRawWhatsAppIds(String(text || caption || '')));
        if (!guarded.ok) throw Object.assign(new Error(`Provide text or a media path for status (${guarded.reason}).`), { code: 'OUTBOUND_LEAK_BLOCKED' });
        content.text = guarded.text;
      }
      const sendOpts = {
        ...(statusJidList.length ? { statusJidList } : {}),
        ...(backgroundColor ? { backgroundColor: String(backgroundColor) } : {}),
        ...(Number.isInteger(font) ? { font } : {})
      };
      const sent = await this.antiBan.schedule({ chatId: 'status@broadcast', kind: 'message', typing: false }, async () => (
        typeof this.sock.sendStatus === 'function'
          ? this.sock.sendStatus(content, sendOpts)
          : this.sock.sendMessage('status@broadcast', content, sendOpts)
      ));
      this.emitOutboundEvent({ event: 'outbound.status_post', socketEvent: 'messages.upsert', protocolType: 'status@broadcast', operation: 'status_post', action: 'post', chatId: 'status@broadcast', messageId: sent?.key?.id || null, summary: 'Posted WhatsApp story/status update', data: { audienceCount: statusJidList.length } });
      return { messageId: sent?.key?.id || null, audienceCount: statusJidList.length, accepted: true };
    }
    if (op === 'status_action') {
      const act = String(action || 'view').trim().toLowerCase();
      const targetJid = jid || 'status@broadcast';
      const record = this.resolveMessageRecord({ jid: targetJid, messageId, fromMe, participant });
      const statusTarget = record.message || { key: record.key };
      if (act === 'like') {
        const r = await this.sock.likeStatus(statusTarget, String(emoji || '❤️'));
        return { action: 'like', messageId: record.key.id, result: sanitizeSocketResult(r), accepted: true };
      }
      if (act === 'view') {
        const r = await this.sock.viewStatus(statusTarget);
        return { action: 'view', messageId: record.key.id, result: sanitizeSocketResult(r), accepted: true };
      }
      if (act === 'comment') {
        const r = await this.sock.commentStatus(statusTarget, String(text || caption || ''));
        return { action: 'comment', messageId: record.key.id, result: sanitizeSocketResult(r), accepted: true };
      }
      if (act === 'like_group') {
        const r = await this.sock.likeGroupStatus(statusTarget, String(emoji || '🔥'));
        return { action: 'like_group', messageId: record.key.id, result: sanitizeSocketResult(r), accepted: true };
      }
      if (act === 'view_group') {
        const r = await this.sock.viewGroupStatus(statusTarget);
        return { action: 'view_group', messageId: record.key.id, result: sanitizeSocketResult(r), accepted: true };
      }
      throw Object.assign(new Error('Unsupported status_action. Use view, like, comment, view_group, or like_group.'), { code: 'WHATSAPP_OPERATION_UNSUPPORTED' });
    }
    if (op === 'call_link') {
      const media = String(mediaType || kind || 'video').trim().toLowerCase() === 'audio' ? 'audio' : 'video';
      const token = await this.sock.createCallLink(media, undefined);
      const url = token ? `https://call.whatsapp.com/${media === 'audio' ? 'voice' : 'video'}/${token}` : null;
      this.emitOutboundEvent({ event: 'outbound.call_link', socketEvent: 'call', protocolType: 'call.link_create', operation: 'call_link', action: media, summary: `Created WhatsApp ${media} call link` });
      return { type: media, token: token || null, url, accepted: Boolean(token) };
    }
    if (op === 'newsletter_action') {
      const act = String(action || 'info').trim().toLowerCase();
      if (act === 'create') {
        const chName = String(name || subject || text || '').trim();
        if (!chName) throw Object.assign(new Error('Provide a channel/newsletter name.'), { code: 'INPUT_INVALID' });
        const created = await this.sock.newsletterCreate(chName, typeof description === 'string' ? description : '');
        this.emitOutboundEvent({ event: 'outbound.newsletter', socketEvent: 'newsletter-settings.update', protocolType: 'newsletterCreate', operation: 'newsletter_action', action: 'create', chatId: created?.id || null, summary: `Created WhatsApp channel "${chName}"` });
        return sanitizeSocketResult(created);
      }
      if (act === 'subscribed' || act === 'list') {
        return { channels: sanitizeSocketResult(await this.sock.newsletterSubscribed()) };
      }
      const resolveChannelJid = async () => {
        if (typeof jid === 'string' && jid.endsWith('@newsletter')) return jid;
        const rawInviteSource = inviteCode || code || link || (/whatsapp\.com\/channel\//i.test(String(jid || '')) ? jid : '') || (/whatsapp\.com\/channel\//i.test(String(query || '')) ? query : '');
        const cleanInvite = parseInviteCode(rawInviteSource);
        if (cleanInvite) {
          const info = typeof this.sock.newsletterGetInviteInfo === 'function'
            ? await this.sock.newsletterGetInviteInfo(cleanInvite)
            : await this.sock.newsletterMetadata('invite', cleanInvite);
          if (info?.id) return info.id;
        }
        return requireJid();
      };
      if (act === 'info') {
        const cleanInvite = parseInviteCode(inviteCode || code || link || (/whatsapp\.com\/channel\//i.test(String(query || '')) ? query : ''));
        if (cleanInvite && (!jid || !jid.endsWith('@newsletter'))) {
          return sanitizeSocketResult(await this.sock.newsletterMetadata('invite', cleanInvite));
        }
        return sanitizeSocketResult(await this.sock.newsletterMetadata('jid', await resolveChannelJid()));
      }
      const chJid = await resolveChannelJid();
      if (act === 'follow') { await this.sock.newsletterFollow(chJid); return { jid: chJid, action: 'follow', accepted: true }; }
      if (act === 'unfollow') { await this.sock.newsletterUnfollow(chJid); return { jid: chJid, action: 'unfollow', accepted: true }; }
      if (act === 'leave') {
        if (typeof this.sock.newsletterLeave === 'function') await this.sock.newsletterLeave(chJid);
        else await this.sock.newsletterUnfollow(chJid);
        return { jid: chJid, action: 'leave', accepted: true };
      }
      if (act === 'mute') { await this.sock.newsletterMute(chJid); return { jid: chJid, action: 'mute', accepted: true }; }
      if (act === 'unmute') { await this.sock.newsletterUnmute(chJid); return { jid: chJid, action: 'unmute', accepted: true }; }
      if (act === 'update') {
        if (updates && typeof updates === 'object' && typeof this.sock.newsletterUpdate === 'function') {
          await this.sock.newsletterUpdate(chJid, updates);
        } else {
          if (name || subject) await this.sock.newsletterUpdateName(chJid, String(name || subject));
          if (typeof description === 'string') await this.sock.newsletterUpdateDescription(chJid, description);
        }
        return { jid: chJid, action: 'update', accepted: true };
      }
      if (act === 'update_picture') {
        if (typeof path !== 'string' || !path.trim()) throw Object.assign(new Error('An image path is required.'), { code: 'WHATSAPP_MEDIA_PATH_INVALID' });
        const buf = await readFile(path);
        const dims = isHd ? { hd: true } : undefined;
        await (dims ? this.sock.newsletterUpdatePicture(chJid, buf, dims) : this.sock.newsletterUpdatePicture(chJid, buf));
        return { jid: chJid, action: 'update_picture', hd: isHd, accepted: true };
      }
      if (act === 'remove_picture') {
        await this.sock.newsletterRemovePicture(chJid);
        return { jid: chJid, action: 'remove_picture', accepted: true };
      }
      if (act === 'fetch_messages' || act === 'messages' || act === 'history') {
        const cap = Math.max(1, Math.min(50, Number.isInteger(Number(limit)) ? Number(limit) : 10));
        const afterTs = after !== undefined && after !== null && Number.isFinite(Number(after)) ? Number(after) : undefined;
        const beforeTs = before !== undefined && before !== null && Number.isFinite(Number(before)) ? Number(before) : undefined;
        const messages = await this.sock.newsletterFetchMessages('jid', chJid, cap, afterTs, beforeTs);
        const list = Array.isArray(messages) ? messages : [];
        for (const msg of list) {
          if (msg?.key?.id) this.rememberMessageKey({ ...msg.key, remoteJid: chJid }, msg, chJid);
        }
        return { jid: chJid, action: 'fetch_messages', count: list.length, messages: sanitizeSocketResult(list) };
      }
      if (act === 'subscribers') {
        return { jid: chJid, action: 'subscribers', ...(sanitizeSocketResult(await this.sock.newsletterSubscribers(chJid))) };
      }
      if (act === 'admin_count') {
        const cnt = await this.sock.newsletterAdminCount(chJid);
        return { jid: chJid, action: 'admin_count', count: Number(cnt?.count ?? cnt ?? 0) };
      }
      if (act === 'admin_capabilities' || act === 'capabilities') {
        const caps = await this.sock.newsletterAdminCapabilities(chJid);
        return { jid: chJid, action: 'admin_capabilities', capabilities: sanitizeSocketResult(caps) };
      }
      if (act === 'can_post_status') {
        const res = await this.sock.newsletterCanPostStatus(chJid);
        return { jid: chJid, action: 'can_post_status', ...(sanitizeSocketResult(res)) };
      }
      if (act === 'subscribe_updates' || act === 'live_updates') {
        const res = await this.sock.subscribeNewsletterUpdates(chJid);
        return { jid: chJid, action: 'subscribe_updates', result: sanitizeSocketResult(res), accepted: true };
      }
      if (act === 'change_owner') {
        const ownerTarget = newOwnerJid || targetJid || target || jid;
        if (!ownerTarget || !String(ownerTarget).includes('@')) throw Object.assign(new Error('Provide newOwnerJid for change_owner.'), { code: 'WHATSAPP_JID_INVALID' });
        await this.sock.newsletterChangeOwner(chJid, String(ownerTarget));
        return { jid: chJid, action: 'change_owner', newOwnerJid: String(ownerTarget), accepted: true };
      }
      if (act === 'demote') {
        const targetUser = userJid || targetJid || target;
        if (!targetUser || !String(targetUser).includes('@')) throw Object.assign(new Error('Provide userJid for demote.'), { code: 'WHATSAPP_JID_INVALID' });
        await this.sock.newsletterDemote(chJid, String(targetUser));
        return { jid: chJid, action: 'demote', userJid: String(targetUser), accepted: true };
      }
      if (act === 'delete') {
        await this.sock.newsletterDelete(chJid);
        return { jid: chJid, action: 'delete', accepted: true };
      }
      if (act === 'react') {
        const rec = messageId ? (() => { try { return this.resolveMessageRecord({ jid: chJid, messageId, fromMe, participant }); } catch { return null; } })() : null;
        const serverId = String(rec?.key?.server_id || rec?.key?.serverId || messageId || '');
        await this.sock.newsletterReactMessage(chJid, serverId, String(emoji ?? ''));
        return { jid: chJid, action: 'react', messageId, serverId, emoji: emoji || '', accepted: true };
      }
      if (act === 'send_poll' || act === 'poll') {
        return this.executeOperation({ ...rawOpArgs, operation: 'send_poll', jid: chJid });
      }
      if (act === 'status') {
        const statusContent = {};
        if (path && typeof path === 'string' && path.trim()) {
          const desc = inferMediaDescriptor(path, mediaType);
          statusContent[desc.mediaType] = await readFile(path);
          if (caption || text) {
            const guarded = guardOutboundText(scrubRawWhatsAppIds(String(caption || text)));
            if (!guarded.ok) throw Object.assign(new Error(`Blocked outbound leaked caption (${guarded.reason}).`), { code: 'OUTBOUND_LEAK_BLOCKED' });
            statusContent.caption = guarded.text;
          }
        } else {
          const guarded = guardOutboundText(scrubRawWhatsAppIds(String(text || caption || '')));
          if (!guarded.ok) throw Object.assign(new Error(`Provide text or media path for channel status (${guarded.reason}).`), { code: 'OUTBOUND_LEAK_BLOCKED' });
          statusContent.text = guarded.text;
        }
        if (backgroundColor) statusContent.backgroundColor = String(backgroundColor);
        const sent = typeof this.sock.sendNewsletterStatus === 'function'
          ? await this.sock.sendNewsletterStatus(chJid, statusContent)
          : await this.sock.sendMessage(chJid, statusContent);
        return { jid: chJid, action: 'status', messageId: sent?.key?.id || null, accepted: true };
      }
      if (act === 'post') {
        let content;
        if (path && typeof path === 'string' && path.trim()) {
          const desc = inferMediaDescriptor(path, mediaType);
          content = { [desc.mediaType]: await readFile(path) };
          if (desc.mediaType === 'document') { content.fileName = fileName || desc.fileName; content.mimetype = mimetype || desc.mimetype; }
          if (desc.mediaType === 'audio') { content.mimetype = mimetype || desc.mimetype; content.ptt = isPtt; }
          if (desc.mediaType === 'video' && (isGifPlayback || desc.isGif)) content.gifPlayback = true;
          if (caption || text) {
            const guarded = guardOutboundText(scrubRawWhatsAppIds(String(caption || text)));
            if (!guarded.ok) throw Object.assign(new Error(`Blocked outbound leaked caption (${guarded.reason}).`), { code: 'OUTBOUND_LEAK_BLOCKED' });
            content.caption = guarded.text;
          }
        } else {
          const guarded = guardOutboundText(scrubRawWhatsAppIds(String(text || caption || '')));
          if (!guarded.ok) throw Object.assign(new Error(`Provide text or media path to post (${guarded.reason}).`), { code: 'OUTBOUND_LEAK_BLOCKED' });
          content = { text: guarded.text };
        }
        const sent = await this.sock.sendMessage(chJid, content);
        return { jid: chJid, action: 'post', messageId: sent?.key?.id || null, accepted: true };
      }
      throw Object.assign(new Error(`Unsupported newsletter_action "${act}".`), { code: 'WHATSAPP_OPERATION_UNSUPPORTED' });
    }
    if (op === 'community_action') {
      const act = String(action || 'list').trim().toLowerCase();
      if (act === 'list') {
        return { communities: sanitizeSocketResult(await this.sock.communityFetchAllParticipating()) };
      }
      if (act === 'create') {
        const commTitle = String(subject || name || text || '').trim();
        if (!commTitle) throw Object.assign(new Error('Provide a community name/subject.'), { code: 'INPUT_INVALID' });
        const created = await this.sock.communityCreate(commTitle, String(description || ''));
        return sanitizeSocketResult(created);
      }
      const cJid = requireJid();
      if (act === 'info') return sanitizeSocketResult(await this.sock.communityMetadata(cJid));
      if (act === 'linked_groups') return { jid: cJid, groups: sanitizeSocketResult(await this.sock.communityFetchLinkedGroups(cJid)) };
      if (act === 'invite_code') return { jid: cJid, code: await this.sock.communityInviteCode(cJid) };
      if (act === 'leave') { await this.sock.communityLeave(cJid); return { jid: cJid, action: 'leave', accepted: true }; }
      if (act === 'update_subject') { await this.sock.communityUpdateSubject(cJid, String(subject || text || '')); return { jid: cJid, action: 'update_subject', accepted: true }; }
      if (act === 'update_description') { await this.sock.communityUpdateDescription(cJid, String(description || text || '')); return { jid: cJid, action: 'update_description', accepted: true }; }
      if (act === 'link_group') {
        const targetGroup = groupJid || query;
        if (!targetGroup || !String(targetGroup).includes('@g.us')) throw Object.assign(new Error('Provide groupJid to link.'), { code: 'WHATSAPP_JID_INVALID' });
        await this.sock.communityLinkGroup(targetGroup, cJid);
        return { jid: cJid, groupJid: targetGroup, action: 'link_group', accepted: true };
      }
      if (act === 'unlink_group') {
        const targetGroup = groupJid || query;
        if (!targetGroup || !String(targetGroup).includes('@g.us')) throw Object.assign(new Error('Provide groupJid to unlink.'), { code: 'WHATSAPP_JID_INVALID' });
        await this.sock.communityUnlinkGroup(targetGroup, cJid);
        return { jid: cJid, groupJid: targetGroup, action: 'unlink_group', accepted: true };
      }
      if (act === 'create_group') {
        const commGroupTitle = String(subject || name || '').trim();
        const memberJids = (await resolveUserList(numbers || participantList || [])).map(x => (x.includes('@') ? x : `${x}@s.whatsapp.net`));
        return sanitizeSocketResult(await this.sock.communityCreateGroup(commGroupTitle, memberJids, cJid));
      }
      if (act === 'participants') {
        const memberJids = (await resolveUserList(numbers || participantList || [], cJid)).map(x => (x.includes('@') ? x : `${x}@s.whatsapp.net`));
        const pAct = participantAction || 'add';
        return sanitizeSocketResult(await this.sock.communityParticipantsUpdate(cJid, memberJids, pAct));
      }
      throw Object.assign(new Error(`Unsupported community_action "${act}".`), { code: 'WHATSAPP_OPERATION_UNSUPPORTED' });
    }
    if (op === 'report_whatsapp') {
      requireJid();
      const repReason = String(reason || 'spam').trim().toLowerCase();
      if (messageId) {
        const r = await this.sock.reportMessage(jid, messageId, repReason, participant || jid);
        return { reported: true, kind: 'message', jid, messageId, reason: repReason, result: sanitizeSocketResult(r) };
      }
      if (jid.endsWith('@g.us')) {
        const r = await this.sock.reportGroup(jid, []);
        return { reported: true, kind: 'group', jid, reason: repReason, result: sanitizeSocketResult(r) };
      }
      const r = await this.sock.reportUser(jid, repReason);
      return { reported: true, kind: 'user', jid, reason: repReason, result: sanitizeSocketResult(r) };
    }
    if (op === 'forward_message') {
      const srcJid = sourceJid || jid;
      const rawDest = target || targetJid || inviteCode || code || link || jid;
      if (!rawDest || typeof rawDest !== 'string') {
        throw Object.assign(new Error('Provide a destination target JID, phone number, or invite link.'), { code: 'WHATSAPP_JID_INVALID' });
      }
      let destJid = null;
      const destStr = String(rawDest).trim();
      if (/chat\.whatsapp\.com/i.test(destStr)) {
        const inv = parseInviteCode(destStr);
        const info = await this.sock.groupGetInviteInfo(inv);
        if (info?.id) {
          this.rememberGroupMetadata(info);
          destJid = info.id;
        }
      } else if (/whatsapp\.com\/channel\//i.test(destStr)) {
        const chCode = parseInviteCode(destStr);
        const info = await this.sock.newsletterMetadata('invite', chCode);
        if (info?.id) destJid = info.id;
      } else if (destStr.includes('@')) {
        destJid = canonicalPhoneJid(destStr) || identityJid(destStr);
      } else {
        const resolvedList = await resolveUserList([destStr], srcJid);
        if (resolvedList[0]) destJid = resolvedList[0].includes('@') ? resolvedList[0] : `${resolvedList[0]}@s.whatsapp.net`;
      }
      if (!destJid || !destJid.includes('@')) {
        throw Object.assign(new Error('Could not resolve destination WhatsApp JID for forward_message.'), { code: 'WHATSAPP_JID_INVALID' });
      }
      const srcId = quotedMessageId || messageId || 'latest';
      const record = this.resolveMessageRecord({ jid: srcJid || destJid, messageId: srcId, fromMe: parseBoolFlag(fromMe, false), participant });
      let forwarded = null;
      if (record.message?.message || record.message) {
        forwarded = await this.antiBan.schedule(
          { chatId: destJid, kind: 'message', typing: false },
          async () => this.sock.sendMessage(destJid, { forward: record.message?.message ? record.message : { key: record.key, message: record.message }, force: true })
        );
      } else if (text || caption) {
        const guarded = guardOutboundText(scrubRawWhatsAppIds(String(text || caption)));
        if (!guarded.ok) throw Object.assign(new Error(`Blocked outbound leaked forward (${guarded.reason}).`), { code: 'OUTBOUND_LEAK_BLOCKED' });
        forwarded = await this.antiBan.schedule(
          { chatId: destJid, kind: 'message', text: guarded.text, typing: false },
          async () => this.sock.sendMessage(destJid, { text: guarded.text, contextInfo: { forwardingScore: 1, isForwarded: true } })
        );
      } else {
        throw Object.assign(new Error('No cached message content was found to forward. Provide messageId/quotedMessageId or text.'), { code: 'WHATSAPP_MESSAGE_ID_REQUIRED' });
      }
      if (forwarded?.key?.id) this.rememberMessageKey({ ...forwarded.key, fromMe: true }, forwarded, destJid);
      this.emitOutboundEvent({
        event: 'outbound.forward',
        socketEvent: 'messages.upsert',
        protocolType: 'forwardedMessage',
        operation: 'forward_message',
        action: 'forward',
        chatId: destJid,
        messageId: forwarded?.key?.id || null,
        targetMessageId: record.key?.id || null,
        summary: `Forwarded message ${record.key?.id || ''} to ${destJid}`
      });
      return { sourceJid: srcJid || null, targetJid: destJid, sourceMessageId: record.key?.id || null, messageId: forwarded?.key?.id || null, forwarded: true, accepted: true };
    }
    if (op === 'detect_device') {
      let targetMsgId = String(quotedMessageId || messageId || '').trim();
      if (!targetMsgId || ['latest', 'recent', 'last', 'quoted', 'current'].includes(targetMsgId.toLowerCase())) {
        const record = jid ? this.resolveMessageRecord({ jid, messageId: targetMsgId || 'latest', fromMe: parseBoolFlag(fromMe, false), participant }) : null;
        targetMsgId = record?.key?.id || '';
      }
      if (!targetMsgId) {
        throw Object.assign(new Error('Provide a messageId (or reply to a message) to detect its WhatsApp client device.'), { code: 'WHATSAPP_MESSAGE_ID_REQUIRED' });
      }
      let device = 'unknown';
      let platform = 'Unknown device';
      if (targetMsgId.startsWith('3EB0')) {
        device = 'web';
        platform = 'WhatsApp Web';
      } else if (targetMsgId.startsWith('3A')) {
        device = 'ios';
        platform = 'iPhone (iOS)';
      } else if (targetMsgId.startsWith('3F') || targetMsgId.startsWith('BAE5')) {
        device = 'desktop';
        platform = 'WhatsApp Desktop';
      } else if (/^[0-9A-F]{16,40}$/.test(targetMsgId)) {
        device = 'android';
        platform = 'Android';
      }
      return { jid: jid || null, messageId: targetMsgId, device, platform };
    }
    if (op === 'group_online') {
      const targetGroupJid = requireJid();
      await this.sock.presenceSubscribe?.(targetGroupJid).catch(() => {});
      const meta = this.getCachedGroupMetadata(targetGroupJid) || await this.sock.groupMetadata(targetGroupJid);
      if (meta) this.rememberGroupMetadata(meta);
      const participants = Array.isArray(meta?.participants) ? meta.participants : [];
      const storeGroupPresences = this.sock?.store?.presences?.[targetGroupJid] || {};
      const storeAllPresences = this.sock?.store?.presences || {};
      const online = [];
      const away = [];
      const hidden = [];
      for (const p of participants) {
        const candidates = [p?.id, p?.jid, p?.lid, p?.phoneNumber, p?.pn].filter(Boolean);
        let pData = null;
        for (const c of candidates) {
          pData = storeGroupPresences[c]
            || storeAllPresences[c]
            || this.presences.get(`${targetGroupJid}:${c}`)
            || this.presences.get(c)
            || null;
          if (pData) break;
        }
        const entry = {
          jid: canonicalPhoneJid(p?.phoneNumber || p?.pn) || p?.id,
          name: p?.notify || p?.name || this.lookupName(p?.id) || null,
          presence: pData?.lastKnownPresence || 'unknown'
        };
        if (['available', 'composing', 'recording'].includes(entry.presence)) online.push(entry);
        else if (entry.presence && entry.presence !== 'unknown') away.push(entry);
        else hidden.push(entry);
      }
      return {
        jid: targetGroupJid,
        subject: meta?.subject || '',
        total: participants.length,
        onlineCount: online.length,
        awayCount: away.length,
        hiddenCount: hidden.length,
        online: online.slice(0, 50),
        away: away.slice(0, 50)
      };
    }
    if (op === 'send_vcard') {
      requireJid();
      const shouldExportGroup = parseBoolFlag(exportGroup, false) || String(action || '').trim().toLowerCase() === 'export_group';
      if (shouldExportGroup) {
        if (!jid.endsWith('@g.us')) throw Object.assign(new Error('exportGroup requires a group JID.'), { code: 'WHATSAPP_JID_INVALID' });
        const meta = this.getCachedGroupMetadata(jid) || await this.sock.groupMetadata(jid);
        if (meta) this.rememberGroupMetadata(meta);
        const cards = [];
        let idx = 0;
        for (const p of meta?.participants || []) {
          idx += 1;
          const rawPhone = canonicalPhoneJid(p?.phoneNumber || p?.pn || p?.id) || (p?.lid ? this.lidToPhone.get(p.lid) : null) || await this.resolvePhoneJid(p?.id, { groupJid: jid }).catch(() => null);
          const phoneDigits = jidUser(rawPhone || '');
          if (!phoneDigits || !/^\d{7,15}$/.test(phoneDigits)) continue;
          const displayName = (p?.notify || p?.name || this.lookupName(p?.id) || `+${phoneDigits}`).replace(/[\r\n;]+/g, ' ').trim();
          cards.push(`BEGIN:VCARD\nVERSION:3.0\nFN:${displayName}\nN:${displayName};;;\nTEL;TYPE=CELL:+${phoneDigits}\nEND:VCARD`);
        }
        if (!cards.length) throw Object.assign(new Error('No participant phone numbers could be resolved for vCard export.'), { code: 'WHATSAPP_CONTACTS_REQUIRED' });
        const vcfText = cards.join('\n');
        const safeSubject = String(meta?.subject || 'group').replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 40) || 'group';
        const outName = filename || fileName || `${safeSubject}_contacts.vcf`;
        await mkdir(this.mediaDir, { recursive: true, mode: 0o700 });
        const outPath = join(this.mediaDir, `${Date.now()}-${outName}`);
        const buf = Buffer.from(vcfText, 'utf8');
        await writeFile(outPath, buf, { mode: 0o600 });
        const cap = caption ? guardOutboundText(scrubRawWhatsAppIds(String(caption))).text : `Exported ${cards.length} contacts from ${meta?.subject || 'group'}`;
        const sent = await this.antiBan.schedule(
          { chatId: jid, kind: 'message', typing: false },
          async () => this.sock.sendMessage(jid, { document: buf, fileName: outName, mimetype: 'text/vcard', caption: cap })
        );
        if (sent?.key?.id) this.rememberMessageKey({ ...sent.key, fromMe: true }, sent, jid);
        this.emitOutboundEvent({ event: 'outbound.vcard', socketEvent: 'messages.upsert', protocolType: 'documentMessage', operation: 'send_vcard', action: 'export_group', chatId: jid, messageId: sent?.key?.id || null, summary: `Exported ${cards.length} group contacts as ${outName}` });
        return { jid, action: 'export_group', count: cards.length, fileName: outName, path: outPath, messageId: sent?.key?.id || null, accepted: true };
      }
      const rawPhoneInput = String(phoneNumber || (Array.isArray(numbers) ? numbers[0] : numbers) || '').trim();
      const cleanPhone = rawPhoneInput.replace(/[^\d+]/g, '');
      const digitsOnly = cleanPhone.replace(/\D/g, '');
      if (digitsOnly.length < 7) throw Object.assign(new Error('Provide phoneNumber for the vCard contact.'), { code: 'WHATSAPP_CONTACTS_REQUIRED' });
      const displayName = String(name || fullName || title || `+${digitsOnly}`).replace(/[\r\n;]+/g, ' ').trim();
      const vcardLines = [
        'BEGIN:VCARD',
        'VERSION:3.0',
        `FN:${displayName}`,
        `N:${displayName};;;`,
        `TEL;TYPE=CELL;waid=${digitsOnly}:+${digitsOnly}`,
        ...(org ? [`ORG:${String(org).replace(/[\r\n;]+/g, ' ').trim()}`] : []),
        ...(email ? [`EMAIL:${String(email).replace(/[\r\n;]+/g, ' ').trim()}`] : []),
        'END:VCARD'
      ];
      const vcard = vcardLines.join('\n');
      if (isAsDocument) {
        const outName = filename || fileName || `${displayName.replace(/[^a-zA-Z0-9._-]+/g, '_') || 'contact'}.vcf`;
        const buf = Buffer.from(vcard, 'utf8');
        const sent = await this.antiBan.schedule(
          { chatId: jid, kind: 'message', typing: false },
          async () => this.sock.sendMessage(jid, { document: buf, fileName: outName, mimetype: 'text/vcard', ...(caption ? { caption: String(caption) } : {}) })
        );
        if (sent?.key?.id) this.rememberMessageKey({ ...sent.key, fromMe: true }, sent, jid);
        return { jid, displayName, phoneNumber: digitsOnly, asDocument: true, messageId: sent?.key?.id || null, accepted: true };
      }
      const sent = await this.antiBan.schedule(
        { chatId: jid, kind: 'message', typing: false },
        async () => this.sock.sendMessage(jid, { contacts: { displayName, contacts: [{ vcard }] } })
      );
      if (sent?.key?.id) this.rememberMessageKey({ ...sent.key, fromMe: true }, sent, jid);
      this.emitOutboundEvent({ event: 'outbound.vcard', socketEvent: 'messages.upsert', protocolType: 'contactMessage', operation: 'send_vcard', action: 'send', chatId: jid, messageId: sent?.key?.id || null, summary: `Sent contact card for ${displayName}` });
      return { jid, displayName, phoneNumber: digitsOnly, messageId: sent?.key?.id || null, accepted: true };
    }
    if (op === 'send_event') {
      requireJid();
      const rawTitle = String(name || title || subject || text || '').trim();
      const guardedTitle = guardOutboundText(scrubRawWhatsAppIds(rawTitle));
      if (!guardedTitle.ok) throw Object.assign(new Error(`Provide a valid event name/title (${guardedTitle.reason}).`), { code: 'INPUT_INVALID' });
      const rawDesc = description ? guardOutboundText(scrubRawWhatsAppIds(String(description))).text : '';
      const startParsed = startDate ? new Date(startDate) : new Date(Date.now() + 3600_000);
      if (Number.isNaN(startParsed.getTime())) throw Object.assign(new Error('Invalid event startDate.'), { code: 'INPUT_INVALID' });
      let endParsed = endDate ? new Date(endDate) : null;
      if (endParsed && Number.isNaN(endParsed.getTime())) throw Object.assign(new Error('Invalid event endDate.'), { code: 'INPUT_INVALID' });
      if (!endParsed) {
        const durSec = parseDurationSeconds(duration, 3600) || 3600;
        endParsed = new Date(startParsed.getTime() + durSec * 1000);
      }
      if (parseBoolFlag(asIcs, false)) {
        const fmtIcs = d => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
        const icsLines = [
          'BEGIN:VCALENDAR',
          'VERSION:2.0',
          'PRODID:-//EMMA//Calendar Event//EN',
          'BEGIN:VEVENT',
          `UID:${randomUUID()}@emma`,
          `DTSTAMP:${fmtIcs(new Date())}`,
          `DTSTART:${fmtIcs(startParsed)}`,
          `DTEND:${fmtIcs(endParsed)}`,
          `SUMMARY:${guardedTitle.text.replace(/[\r\n]+/g, ' ')}`,
          ...(rawDesc ? [`DESCRIPTION:${rawDesc.replace(/[\r\n]+/g, '\\n')}`] : []),
          ...(address ? [`LOCATION:${String(address).replace(/[\r\n]+/g, ' ')}`] : []),
          'END:VEVENT',
          'END:VCALENDAR'
        ].join('\r\n');
        const outName = filename || fileName || `${guardedTitle.text.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 40) || 'event'}.ics`;
        const buf = Buffer.from(icsLines, 'utf8');
        const sent = await this.antiBan.schedule(
          { chatId: jid, kind: 'message', typing: false },
          async () => this.sock.sendMessage(jid, { document: buf, fileName: outName, mimetype: 'text/calendar', caption: caption ? String(caption) : `${guardedTitle.text} (${startParsed.toISOString()})` })
        );
        if (sent?.key?.id) this.rememberMessageKey({ ...sent.key, fromMe: true }, sent, jid);
        this.emitOutboundEvent({ event: 'outbound.event', socketEvent: 'messages.upsert', protocolType: 'documentMessage', operation: 'send_event', action: 'ics', chatId: jid, messageId: sent?.key?.id || null, summary: `Sent calendar invite (.ics): ${guardedTitle.text}` });
        return { jid, format: 'ics', fileName: outName, name: guardedTitle.text, startDate: startParsed.toISOString(), endDate: endParsed.toISOString(), messageId: sent?.key?.id || null, accepted: true };
      }
      const eventPayload = {
        name: guardedTitle.text,
        description: rawDesc,
        startDate: startParsed,
        endDate: endParsed,
        ...(extraGuestsAllowed !== undefined && extraGuestsAllowed !== '' ? { extraGuestsAllowed: parseBoolFlag(extraGuestsAllowed, true) } : {}),
        ...(isCancelled !== undefined && isCancelled !== '' ? { isCancelled: parseBoolFlag(isCancelled, false) } : {})
      };
      if (address || (latitude !== undefined && longitude !== undefined)) {
        eventPayload.location = {
          name: String(address || 'Location').trim(),
          degreesLatitude: Number.isFinite(Number(latitude)) ? Number(latitude) : 0,
          degreesLongitude: Number.isFinite(Number(longitude)) ? Number(longitude) : 0
        };
      }
      if (callType || parseBoolFlag(isScheduleCall, false)) {
        eventPayload.isScheduleCall = true;
        eventPayload.call = String(callType || 'video').trim().toLowerCase() === 'audio' ? 'audio' : 'video';
      }
      const sent = await this.antiBan.schedule(
        { chatId: jid, kind: 'message', typing: false },
        async () => this.sock.sendMessage(jid, { event: eventPayload })
      );
      if (sent?.key?.id) this.rememberMessageKey({ ...sent.key, fromMe: true }, sent, jid);
      this.emitOutboundEvent({ event: 'outbound.event', socketEvent: 'messages.upsert', protocolType: 'eventMessage', operation: 'send_event', action: 'native', chatId: jid, messageId: sent?.key?.id || null, summary: `Sent WhatsApp event: ${guardedTitle.text}` });
      return { jid, format: 'native', name: guardedTitle.text, startDate: startParsed.toISOString(), endDate: endParsed.toISOString(), messageId: sent?.key?.id || null, accepted: true };
    }
    if (op === 'send_link_preview') {
      requireJid();
      const targetUrl = String(url || '').trim();
      if (!/^https?:\/\/\S+/i.test(targetUrl)) throw Object.assign(new Error('Provide a valid http:// or https:// url.'), { code: 'INPUT_INVALID' });
      const bodyRaw = String(text || caption || targetUrl).trim();
      const guardedBody = guardOutboundText(scrubRawWhatsAppIds(bodyRaw.includes(targetUrl) ? bodyRaw : `${bodyRaw}\n${targetUrl}`));
      if (!guardedBody.ok) throw Object.assign(new Error(`Blocked outbound leaked link preview (${guardedBody.reason}).`), { code: 'OUTBOUND_LEAK_BLOCKED' });
      const previewTitle = title ? guardOutboundText(scrubRawWhatsAppIds(String(title))).text : targetUrl;
      const previewDesc = description ? guardOutboundText(scrubRawWhatsAppIds(String(description))).text : '';
      let jpegThumbnail;
      if (path && typeof path === 'string' && path.trim()) {
        const info = await stat(path).catch(() => null);
        if (info?.isFile()) jpegThumbnail = await readFile(path);
      }
      const linkPreview = {
        'matched-text': targetUrl,
        canonicalUrl: targetUrl,
        title: previewTitle,
        ...(previewDesc ? { description: previewDesc } : {}),
        previewType: 0,
        ...(jpegThumbnail ? { jpegThumbnail } : {})
      };
      const sent = await this.antiBan.schedule(
        { chatId: jid, kind: 'message', text: guardedBody.text, typing: false },
        async () => this.sock.sendMessage(jid, { text: guardedBody.text, linkPreview })
      );
      if (sent?.key?.id) this.rememberMessageKey({ ...sent.key, fromMe: true }, sent, jid);
      this.emitOutboundEvent({ event: 'outbound.link_preview', socketEvent: 'messages.upsert', protocolType: 'extendedTextMessage', operation: 'send_link_preview', action: 'send', chatId: jid, messageId: sent?.key?.id || null, summary: `Sent rich link preview for ${previewTitle}` });
      return { jid, url: targetUrl, title: previewTitle, messageId: sent?.key?.id || null, accepted: true };
    }
    if (op === 'send_call_button') {
      requireJid();
      const cleanNumber = String(phoneNumber || (Array.isArray(numbers) ? numbers[0] : numbers) || '').replace(/[^\d]/g, '');
      if (!/^\d{8,15}$/.test(cleanNumber)) throw Object.assign(new Error('Provide an 8-15 digit phoneNumber with country code.'), { code: 'PHONE_NUMBER_INVALID' });
      const displayText = guardOutboundText(scrubRawWhatsAppIds(String(label || title || name || `Call +${cleanNumber}`))).text;
      const bodyGuarded = guardOutboundText(scrubRawWhatsAppIds(String(text || caption || `Tap below to call +${cleanNumber}`)));
      if (!bodyGuarded.ok) throw Object.assign(new Error(`Blocked outbound leaked call button (${bodyGuarded.reason}).`), { code: 'OUTBOUND_LEAK_BLOCKED' });
      const sent = await this.antiBan.schedule(
        { chatId: jid, kind: 'message', text: bodyGuarded.text, typing: false },
        async () => this.sock.sendMessage(jid, { text: bodyGuarded.text, nativeFlow: [{ text: displayText, call: cleanNumber }] })
      );
      if (sent?.key?.id) this.rememberMessageKey({ ...sent.key, fromMe: true }, sent, jid);
      this.emitOutboundEvent({ event: 'outbound.call_button', socketEvent: 'messages.upsert', protocolType: 'interactiveMessage.cta_call', operation: 'send_call_button', action: 'send', chatId: jid, messageId: sent?.key?.id || null, summary: `Sent CTA call button (+${cleanNumber})` });
      return { jid, phoneNumber: cleanNumber, label: displayText, messageId: sent?.key?.id || null, accepted: true };
    }
    if (op === 'chat_customize') {
      const act = String(action || (bubble || backgroundColor ? 'bubble' : (theme ? 'theme' : (path || url ? 'wallpaper' : 'list')))).trim().toLowerCase();
      const THEME_MAP = {
        default: 'Default-Blue@Minimal',
        blue: 'Default-Blue@Minimal',
        'blue-tonal': 'Default-Blue@Tonal@Minimal',
        emerald: 'Emerald@Minimal',
        'emerald-tonal': 'Emerald@Tonal@Minimal',
        pink: 'Pink@Minimal',
        'pink-tonal': 'Pink@Tonal@Minimal',
        red: 'Red@Minimal',
        'red-tonal': 'Red@Tonal@Minimal',
        'royal-blue': 'Royal-Blue@Minimal',
        purple: 'Tyrian-Purple@Minimal',
        'tyrian-purple': 'Tyrian-Purple@Minimal',
        green: 'WhatsApp-Green@Minimal',
        whatsapp: 'WhatsApp-Green@Minimal'
      };
      if (act === 'list' || (act === 'theme' && String(theme || value || setting || name || '').trim().toLowerCase() === 'list')) {
        return { themes: Object.keys(THEME_MAP), themeIds: THEME_MAP };
      }
      requireJid();
      const isGroupChat = jid.endsWith('@g.us');
      if (act === 'bubble') {
        const rawColor = String(bubble || backgroundColor || value || setting || '').trim();
        if (!rawColor) throw Object.assign(new Error('Provide bubble solidColor or hex code (e.g. #1a73e8 or 0xFF1A73E8).'), { code: 'INPUT_INVALID' });
        const normalizedColor = rawColor.startsWith('#') ? `0xFF${rawColor.slice(1).toUpperCase()}` : rawColor;
        const sent = await this.antiBan.schedule(
          { chatId: jid, kind: 'control' },
          async () => this.sock.sendMessage(jid, { chatTheme: { solidColor: normalizedColor } })
        );
        return { jid, action: 'bubble', solidColor: normalizedColor, messageId: sent?.key?.id || null, accepted: true };
      }
      if (act === 'theme') {
        const rawTheme = String(theme || value || setting || name || '').trim();
        const themeId = THEME_MAP[rawTheme.toLowerCase()] || (rawTheme.includes('@') ? rawTheme : '');
        if (!themeId) throw Object.assign(new Error(`Unknown theme "${rawTheme}". Available: ${Object.keys(THEME_MAP).join(', ')}`), { code: 'INPUT_INVALID' });
        const opts = { scope: 'everyone', allowUnverifiedPartialUpdate: true };
        const res = await this.antiBan.schedule({ chatId: jid, kind: 'control' }, async () => {
          const method = isGroupChat ? this.sock.setGroupColorScheme : this.sock.setDirectChatColorScheme;
          if (typeof method !== 'function') {
            throw Object.assign(new Error('Chat color scheme customization is not supported by this gitplog socket.'), { code: 'WHATSAPP_OPERATION_UNSUPPORTED' });
          }
          return method.call(this.sock, jid, themeId, opts);
        });
        this.emitOutboundEvent({ event: 'outbound.chat_customize', socketEvent: 'chats.update', protocolType: 'chatTheme', operation: 'chat_customize', action: 'theme', chatId: jid, summary: `Applied chat theme ${themeId}` });
        return { jid, action: 'theme', themeId, result: sanitizeSocketResult(res), accepted: true };
      }
      if (act === 'wallpaper_reset' || act === 'reset' || (act === 'wallpaper' && String(url || path || '').trim().toLowerCase() === 'reset')) {
        const opts = { scope: 'everyone' };
        const res = await this.antiBan.schedule({ chatId: jid, kind: 'control' }, async () => {
          const method = isGroupChat ? this.sock.resetGroupWallpaper : this.sock.resetDirectChatWallpaper;
          if (typeof method !== 'function') {
            throw Object.assign(new Error('Chat wallpaper reset is not supported by this gitplog socket.'), { code: 'WHATSAPP_OPERATION_UNSUPPORTED' });
          }
          return method.call(this.sock, jid, opts);
        });
        this.emitOutboundEvent({ event: 'outbound.chat_customize', socketEvent: 'chats.update', protocolType: 'chatWallpaper.reset', operation: 'chat_customize', action: 'wallpaper_reset', chatId: jid, summary: 'Reset chat wallpaper' });
        return { jid, action: 'wallpaper_reset', result: sanitizeSocketResult(res), accepted: true };
      }
      if (act === 'wallpaper') {
        let imageInput = null;
        if (path && typeof path === 'string' && path.trim()) {
          imageInput = /^https?:\/\//i.test(path) ? { url: path.trim() } : await readFile(path);
        } else if (url && typeof url === 'string' && url.trim()) {
          imageInput = /^https?:\/\//i.test(url) ? { url: url.trim() } : await readFile(url.trim());
        }
        if (!imageInput) throw Object.assign(new Error('Provide an image path or url for wallpaper.'), { code: 'WHATSAPP_MEDIA_PATH_INVALID' });
        const parsedDim = Number(dimLevel);
        const opts = { scope: 'everyone', ...(Number.isFinite(parsedDim) ? { dimLevel: parsedDim } : {}) };
        const res = await this.antiBan.schedule({ chatId: jid, kind: 'control' }, async () => {
          const method = isGroupChat ? this.sock.setGroupWallpaper : this.sock.setDirectChatWallpaper;
          if (typeof method !== 'function') {
            throw Object.assign(new Error('Chat wallpaper customization is not supported by this gitplog socket.'), { code: 'WHATSAPP_OPERATION_UNSUPPORTED' });
          }
          return method.call(this.sock, jid, imageInput, opts);
        });
        this.emitOutboundEvent({ event: 'outbound.chat_customize', socketEvent: 'chats.update', protocolType: 'chatWallpaper', operation: 'chat_customize', action: 'wallpaper', chatId: jid, summary: 'Updated chat wallpaper' });
        return { jid, action: 'wallpaper', result: sanitizeSocketResult(res), accepted: true };
      }
      throw Object.assign(new Error(`Unsupported chat_customize action "${act}". Use list, theme, bubble, wallpaper, or wallpaper_reset.`), { code: 'WHATSAPP_OPERATION_UNSUPPORTED' });
    }
    if (op === 'sticker_react') {
      requireJid();
      const act = String(action || 'send').trim().toLowerCase();
      const record = this.resolveMessageRecord({ jid, messageId: messageId || quotedMessageId || 'latest', fromMe: parseBoolFlag(fromMe, false), participant });
      const unwrapped = unwrapMessage(record.message) || record.message?.message || {};
      const serializeMeta = (val, depth = 0) => {
        if (depth > 6 || val === null || val === undefined) return val;
        if (Buffer.isBuffer(val) || val instanceof Uint8Array) return Buffer.from(val).toString('base64');
        if (typeof val === 'bigint') return val.toString();
        if (Array.isArray(val)) return val.map(v => serializeMeta(v, depth + 1));
        if (typeof val === 'object') {
          if (typeof val.toNumber === 'function' && 'low' in val && 'high' in val) return val.toString();
          return Object.fromEntries(Object.entries(val).map(([k, v]) => [k, serializeMeta(v, depth + 1)]));
        }
        return val;
      };
      if (act === 'metadata') {
        const stickerKey = unwrapped?.lottieStickerMessage ? 'lottieStickerMessage' : (unwrapped?.stickerMessage ? 'stickerMessage' : null);
        if (!stickerKey) {
          return { jid, messageId: record.key.id, found: false, message: 'Target message does not contain sticker metadata.' };
        }
        const meta = serializeMeta(unwrapped[stickerKey]);
        return {
          jid,
          messageId: record.key.id,
          found: true,
          stickerType: stickerKey,
          isLottie: Boolean(stickerKey === 'lottieStickerMessage' || meta?.isLottie),
          mimetype: meta?.mimetype || 'image/webp',
          stickerMeta: meta
        };
      }
      const rawStickerObj = stickerPayload && typeof stickerPayload === 'object'
        ? stickerPayload
        : (unwrapped?.lottieStickerMessage || unwrapped?.stickerMessage || null);
      if (!rawStickerObj) {
        throw Object.assign(new Error('Target message or stickerPayload does not contain a sticker to react with.'), { code: 'WHATSAPP_MEDIA_PATH_INVALID' });
      }
      const isLottie = Boolean(unwrapped?.lottieStickerMessage || rawStickerObj.isLottie);
      const stickerType = isLottie ? 'lottieStickerMessage' : 'stickerMessage';
      const cleanedSticker = { ...rawStickerObj };
      delete cleanedSticker.contextInfo;
      if (isLottie || cleanedSticker.isAiSticker || Number(cleanedSticker.premium) > 0) cleanedSticker.premium = 1;
      const repeatCount = Math.max(1, Math.min(10, Number.isInteger(Number(count)) ? Number(count) : 1));
      const relayPayload = {
        messageContextInfo: {
          messageAssociation: {
            associationType: 11,
            parentMessageKey: record.key
          }
        },
        [stickerType]: cleanedSticker
      };
      const ids = [];
      for (let i = 0; i < repeatCount; i += 1) {
        const relayed = await this.antiBan.schedule({ chatId: jid, kind: 'control' }, async () => this.sock.relayMessage(jid, relayPayload, {}));
        if (typeof relayed === 'string') ids.push(relayed);
        else if (relayed?.key?.id) ids.push(relayed.key.id);
      }
      this.emitOutboundEvent({ event: 'outbound.sticker_react', socketEvent: 'messages.reaction', protocolType: 'messageAssociation.STICKER_REACTION', operation: 'sticker_react', action: 'send', chatId: jid, targetMessageId: record.key.id, summary: `Sent ${repeatCount} sticker reaction(s)` });
      return { jid, targetMessageId: record.key.id, stickerType, count: repeatCount, relayedIds: ids, accepted: true };
    }
    if (op === 'contact_action') {
      const act = String(action || 'add').trim().toLowerCase();
      const targetUser = (jid && jid.includes('@')) ? jid : ((Array.isArray(numbers) ? numbers[0] : numbers) ? `${String(Array.isArray(numbers) ? numbers[0] : numbers).replace(/\D/g, '')}@s.whatsapp.net` : requireJid());
      if (act === 'add' || act === 'edit') {
        const contactPayload = {
          ...(notify || name || fullName ? { notify: String(notify || name || fullName) } : {}),
          ...(fullName || name ? { fullName: String(fullName || name) } : {})
        };
        const res = await this.antiBan.schedule({ chatId: targetUser, kind: 'control' }, async () => this.sock.addOrEditContact(targetUser, contactPayload));
        return { jid: targetUser, action: 'add', result: sanitizeSocketResult(res), accepted: true };
      }
      if (act === 'remove' || act === 'delete') {
        const res = await this.antiBan.schedule({ chatId: targetUser, kind: 'control' }, async () => this.sock.removeContact(targetUser));
        return { jid: targetUser, action: 'remove', result: sanitizeSocketResult(res), accepted: true };
      }
      if (act === 'disappearing') {
        const res = await this.sock.fetchDisappearingDuration(targetUser);
        return { jid: targetUser, action: 'disappearing', duration: sanitizeSocketResult(res) };
      }
      if (act === 'birthday' || act === 'set_birthday') {
        const bday = rawOpArgs.birthday !== undefined ? rawOpArgs.birthday : (value !== undefined && value !== '' ? value : null);
        if (typeof this.sock.setContactBirthday !== 'function') {
          throw Object.assign(new Error('setContactBirthday is not supported on this socket.'), { code: 'WHATSAPP_OPERATION_UNSUPPORTED' });
        }
        const contactMeta = {
          ...(fullName || name ? { fullName: String(fullName || name) } : {}),
          ...(rawOpArgs.firstName ? { firstName: String(rawOpArgs.firstName) } : {}),
          ...(rawOpArgs.username ? { username: String(rawOpArgs.username) } : {})
        };
        const res = await this.antiBan.schedule({ chatId: targetUser, kind: 'control' }, async () => this.sock.setContactBirthday(targetUser, bday === null ? null : String(bday), contactMeta));
        return { jid: targetUser, action: 'birthday', birthday: bday, result: sanitizeSocketResult(res), accepted: true };
      }
      throw Object.assign(new Error(`Unsupported contact_action "${act}". Use add, remove, disappearing, or birthday.`), { code: 'WHATSAPP_OPERATION_UNSUPPORTED' });
    }
    if (op === 'ai_group') {
      const act = String(action || 'bots_list').trim().toLowerCase();
      if (act === 'bots_list') return { bots: sanitizeSocketResult(await this.sock.getBotListV2()) };
      if (act === 'bot_profile') {
        const targetBot = botUser || jid || query;
        if (!targetBot) throw Object.assign(new Error('Provide botUser/jid.'), { code: 'WHATSAPP_JID_INVALID' });
        return sanitizeSocketResult(await this.sock.getBotProfile(targetBot));
      }
      if (act === 'block_bot') {
        const targetBot = botUser || jid || query;
        return { botUser: targetBot, action: 'block_bot', result: sanitizeSocketResult(await this.sock.blockBot(targetBot)), accepted: true };
      }
      if (act === 'unblock_bot') {
        const targetBot = botUser || jid || query;
        return { botUser: targetBot, action: 'unblock_bot', result: sanitizeSocketResult(await this.sock.unblockBot(targetBot)), accepted: true };
      }
      if (act === 'create') {
        const grpSubject = String(subject || name || text || 'AI Group').trim();
        const bots = (Array.isArray(jids) && jids.length ? jids : (botUser ? [botUser] : [])).filter(Boolean);
        return sanitizeSocketResult(await this.sock.aiGroupCreate(grpSubject, bots));
      }
      const gJid = requireJid();
      if (act === 'metadata' || act === 'info') return sanitizeSocketResult(await this.sock.aiGroupMetadata(gJid));
      if (act === 'add_bot') {
        const targetBot = botUser || query;
        if (!targetBot) throw Object.assign(new Error('Provide botUser JID to add.'), { code: 'WHATSAPP_JID_INVALID' });
        return sanitizeSocketResult(await this.sock.aiGroupAddBot(gJid, targetBot));
      }
      if (act === 'leave') { await this.sock.aiGroupLeave(gJid); return { jid: gJid, action: 'leave', accepted: true }; }
      if (act === 'prompt') {
        const promptText = String(text || query || '').trim();
        if (!promptText) throw Object.assign(new Error('Provide prompt text.'), { code: 'INPUT_INVALID' });
        return sanitizeSocketResult(await this.sock.aiPrompt(gJid, promptText));
      }
      throw Object.assign(new Error(`Unsupported ai_group action "${act}".`), { code: 'WHATSAPP_OPERATION_UNSUPPORTED' });
    }
    if (op === 'business_action') {
      const act = String(action || 'profile_get').trim().toLowerCase();
      if (act === 'profile_get') {
        const target = jid || ownJid();
        return sanitizeSocketResult(await this.sock.getBusinessProfile(target));
      }
      if (act === 'profile_update') {
        const payload = {
          ...(description ? { description: String(description) } : {}),
          ...(email ? { email: String(email) } : {}),
          ...(address ? { address: String(address) } : {}),
          ...(websites ? { websites: Array.isArray(websites) ? websites : [String(websites)] } : {})
        };
        const res = await this.antiBan.schedule({ chatId: '_global', kind: 'control' }, async () => this.sock.updateBusinessProfile(payload));
        return { action: 'profile_update', result: sanitizeSocketResult(res), accepted: true };
      }
      if (act === 'cover_set') {
        const imgPath = (path && typeof path === 'string' && path.trim()) ? path : ((url && typeof url === 'string' && url.trim()) ? url : '');
        if (!imgPath) throw Object.assign(new Error('Provide image path for cover_set.'), { code: 'WHATSAPP_MEDIA_PATH_INVALID' });
        const res = await this.sock.updateCoverPhoto(await readFile(imgPath));
        return { action: 'cover_set', result: sanitizeSocketResult(res), accepted: true };
      }
      if (act === 'cover_remove') {
        const coverId = String(rawOpArgs.id ?? rawOpArgs.coverId ?? rawOpArgs.photoId ?? value ?? query ?? '').trim();
        if (!coverId) throw Object.assign(new Error('Provide cover photo id for cover_remove.'), { code: 'INPUT_INVALID' });
        return { action: 'cover_remove', id: coverId, result: sanitizeSocketResult(await this.sock.removeCoverPhoto(coverId)), accepted: true };
      }
      if (act === 'catalog') {
        return sanitizeSocketResult(await this.sock.getCatalog({ jid: jid || ownJid(), limit: Number(limit) || 10 }));
      }
      if (act === 'collections') {
        return sanitizeSocketResult(await this.sock.getCollections(jid || ownJid(), Number(limit) || 10));
      }
      if (act === 'order_details') {
        if (!orderId || !token) throw Object.assign(new Error('Provide orderId and token.'), { code: 'INPUT_INVALID' });
        return sanitizeSocketResult(await this.sock.getOrderDetails(String(orderId), String(token)));
      }
      if (act === 'product_create') {
        const res = await this.sock.productCreate({
          name: String(name || title || 'Product'),
          description: String(description || ''),
          price: Number(price) || 0,
          currency: String(currency || 'USD'),
          ...(path ? { images: [{ url: path }] } : {})
        });
        return sanitizeSocketResult(res);
      }
      if (act === 'product_update') {
        if (!productId) throw Object.assign(new Error('Provide productId.'), { code: 'INPUT_INVALID' });
        return sanitizeSocketResult(await this.sock.productUpdate(String(productId), {
          ...(name || title ? { name: String(name || title) } : {}),
          ...(description ? { description: String(description) } : {}),
          ...(price !== undefined ? { price: Number(price) } : {}),
          ...(currency ? { currency: String(currency) } : {})
        }));
      }
      if (act === 'product_delete') {
        const ids = productId ? [String(productId)] : (Array.isArray(jids) ? jids : []);
        return { action: 'product_delete', deleted: await this.sock.productDelete(ids), accepted: true };
      }
      if (act === 'label_add' || act === 'create_label') {
        const lblId = String(labelId ?? rawOpArgs.id ?? '').trim();
        const lblName = String(name ?? label ?? title ?? '').trim();
        if (!lblId || !lblName) throw Object.assign(new Error('Provide labelId/id and name/label for label_add.'), { code: 'INPUT_INVALID' });
        if (typeof this.sock.addLabel !== 'function') {
          throw Object.assign(new Error('addLabel is not supported on this socket.'), { code: 'WHATSAPP_OPERATION_UNSUPPORTED' });
        }
        const labelPayload = {
          id: lblId,
          name: lblName,
          ...(rawOpArgs.color !== undefined ? { color: Number(rawOpArgs.color) } : {}),
          ...(rawOpArgs.predefinedId !== undefined ? { predefinedId: Number(rawOpArgs.predefinedId) } : {}),
          ...(rawOpArgs.deleted !== undefined ? { deleted: parseBoolFlag(rawOpArgs.deleted, false) } : {})
        };
        const target = jid || ownJid();
        return { jid: target, label: labelPayload, result: await this.sock.addLabel(target, labelPayload), accepted: true };
      }
      if (act === 'chat_label_add') {
        return { jid: requireJid(), labelId: String(labelId || label || ''), result: await this.sock.addChatLabel(jid, String(labelId || label || '')), accepted: true };
      }
      if (act === 'chat_label_remove') {
        return { jid: requireJid(), labelId: String(labelId || label || ''), result: await this.sock.removeChatLabel(jid, String(labelId || label || '')), accepted: true };
      }
      if (act === 'message_label_add') {
        return { jid: requireJid(), messageId, labelId: String(labelId || label || ''), result: await this.sock.addMessageLabel(jid, String(messageId), String(labelId || label || '')), accepted: true };
      }
      if (act === 'message_label_remove') {
        return { jid: requireJid(), messageId, labelId: String(labelId || label || ''), result: await this.sock.removeMessageLabel(jid, String(messageId), String(labelId || label || '')), accepted: true };
      }
      if (act === 'quick_reply_add') {
        const qrTimestamp = rawOpArgs.timestamp !== undefined && rawOpArgs.timestamp !== '' ? String(rawOpArgs.timestamp) : undefined;
        const qr = await this.sock.addOrEditQuickReply({
          shortcut: String(shortcut || query || ''),
          message: String(text || description || ''),
          ...(qrTimestamp ? { timestamp: qrTimestamp } : {}),
          ...(label ? { keywords: [String(label)] } : {})
        });
        return { action: 'quick_reply_add', result: sanitizeSocketResult(qr), accepted: true };
      }
      if (act === 'quick_reply_remove') {
        const qrTimestamp = String(rawOpArgs.timestamp ?? value ?? shortcut ?? query ?? '').trim();
        if (!qrTimestamp) throw Object.assign(new Error('Provide the quick reply timestamp for quick_reply_remove.'), { code: 'INPUT_INVALID' });
        return { action: 'quick_reply_remove', timestamp: qrTimestamp, result: sanitizeSocketResult(await this.sock.removeQuickReply(qrTimestamp)), accepted: true };
      }
      throw Object.assign(new Error(`Unsupported business_action "${act}".`), { code: 'WHATSAPP_OPERATION_UNSUPPORTED' });
    }
    if (op === 'account_action') {
      const act = String(action || 'username_get').trim().toLowerCase();
      if (act === 'username_get') return sanitizeSocketResult(await this.sock.getMyUsername());
      if (act === 'username_check') return sanitizeSocketResult(await this.sock.checkUsername(String(username || query || '')));
      if (act === 'username_set') return sanitizeSocketResult(await this.sock.setUsername(String(username || query || '')));
      if (act === 'username_delete') return sanitizeSocketResult(await this.sock.deleteUsername());
      if (act === 'username_find') return sanitizeSocketResult(await this.sock.findUserByUsername(String(username || query || '')));
      if (act === 'username_recommendations') return sanitizeSocketResult(await this.sock.getUsernameRecommendations());
      if (act === 'ban_check') {
        const targetPhone = String(phoneNumber || (Array.isArray(numbers) ? numbers[0] : numbers) || query || '').replace(/[^\d]/g, '');
        return { phoneNumber: targetPhone, result: sanitizeSocketResult(await this.sock.checkStatusWA(targetPhone)) };
      }
      if (act === 'check_number') {
        const targetPhone = String(phoneNumber || (Array.isArray(numbers) ? numbers[0] : numbers) || query || '').replace(/[^\d]/g, '');
        if (!targetPhone) throw Object.assign(new Error('Provide a phoneNumber for check_number.'), { code: 'PHONE_NUMBER_INVALID' });
        const result = typeof this.sock.checkNumberAvailable === 'function'
          ? await this.sock.checkNumberAvailable(targetPhone)
          : await this.sock.onWhatsApp(targetPhone);
        return { phoneNumber: targetPhone, result: sanitizeSocketResult(result) };
      }
      if (act === 'resync') {
        const cols = Array.isArray(collections) && collections.length ? collections : ['regular', 'critical_block', 'critical_unblock_low'];
        await this.sock.resyncAppState(cols, false);
        return { action: 'resync', collections: cols, accepted: true };
      }
      if (act === 'fetch_history') {
        requireJid();
        const countNum = Math.max(1, Math.min(50, Number(count || limit) || 20));
        const oldest = messageId ? { id: messageId, fromMe: parseBoolFlag(fromMe, false), remoteJid: jid } : (this.getLatestMessageRecord(jid)?.key || { id: 'latest', fromMe: false, remoteJid: jid });
        const hist = await this.sock.fetchMessageHistory(countNum, oldest, Date.now());
        return { jid, action: 'fetch_history', count: countNum, result: sanitizeSocketResult(hist) };
      }
      if (act === 'placeholder_resend') {
        requireJid();
        const record = this.resolveMessageRecord({ jid, messageId: messageId || 'latest', fromMe: parseBoolFlag(fromMe, false), participant });
        return { jid, action: 'placeholder_resend', result: sanitizeSocketResult(await this.sock.requestPlaceholderResend(record.key)), accepted: true };
      }
      if (act === 'status_privacy_get') return sanitizeSocketResult(await this.sock.getStatusPrivacy());
      if (act === 'status_privacy_set') {
        const m = String(mode || setting || value || 'contacts').trim();
        return sanitizeSocketResult(await this.sock.setStatusPrivacy(m, Array.isArray(jids) ? jids : []));
      }
      if (act === 'reachability_get') return sanitizeSocketResult(await this.sock.getReachabilitySettings());
      if (act === 'reachability_set') {
        const usersList = Array.isArray(rawOpArgs.users) && rawOpArgs.users.length
          ? rawOpArgs.users
          : (rawOpArgs.externalId && rawOpArgs.integratorId !== undefined
            ? [{ externalId: String(rawOpArgs.externalId), integratorId: rawOpArgs.integratorId }]
            : null);
        if (!usersList) {
          throw Object.assign(new Error('Provide users array ([{ externalId, integratorId }]) for reachability_set.'), { code: 'INPUT_INVALID' });
        }
        const enabledFlag = parseBoolFlag(rawOpArgs.enabled ?? allowNonContacts ?? allow, true) ? 'true' : 'false';
        return sanitizeSocketResult(await this.sock.setReachabilitySettings(usersList, enabledFlag));
      }
      if (act === 'push_config_get') return sanitizeSocketResult(await this.sock.getPushConfig());
      if (act === 'push_config_set') {
        return sanitizeSocketResult(await this.sock.setPushConfig({ ...(value !== undefined ? { value } : {}), ...(enabled !== undefined ? { enabled: parseBoolFlag(enabled, true) } : {}) }));
      }
      if (act === 'disclosures') return sanitizeSocketResult(await this.sock.getUserDisclosures());
      if (act === 'accept_tos') return sanitizeSocketResult(await this.sock.acceptTosNotice(String(noticeId || query || ''), String(noticeVersion || value || '105')));
      if (act === 'chat_blocking_get') return sanitizeSocketResult(await this.sock.getChatBlockingStatus());
      if (act === 'chat_blocking_set') {
        const rawAction = String(action === 'chat_blocking_set' ? (value ?? setting ?? '') : '').trim().toLowerCase();
        const blockAction = rawAction === 'block' || rawAction === 'unblock'
          ? rawAction
          : (parseBoolFlag(chatBlocking ?? enabled, true) ? 'block' : 'unblock');
        return sanitizeSocketResult(await this.sock.updateChatBlockingStatus(blockAction));
      }
      if (act === 'group_call') {
        requireJid();
        const isVideoCall = String(mediaType || '').toLowerCase() === 'video' || parseBoolFlag(rawOpArgs.isVideo ?? rawOpArgs.video, false);
        return sanitizeSocketResult(await this.sock.groupCall(jid, Array.isArray(jids) ? jids : [], isVideoCall));
      }
      if (act === 'group_call_cancel') {
        return { action: 'group_call_cancel', result: sanitizeSocketResult(await this.sock.cancelGroupCall(requireJid(), String(callId || messageId || ''))), accepted: true };
      }
      if (act === 'reject_call') {
        return { action: 'reject_call', result: sanitizeSocketResult(await this.sock.rejectCall(String(callId || messageId || ''), requireJid())), accepted: true };
      }
      if (act === 'companion_remove') {
        const dJid = String(deviceJid || jid || query || '').trim();
        if (!dJid) throw Object.assign(new Error('Provide deviceJid to remove.'), { code: 'WHATSAPP_JID_INVALID' });
        return { action: 'companion_remove', deviceJid: dJid, result: sanitizeSocketResult(await this.sock.removeCompanionDevice(dJid)), accepted: true };
      }
      throw Object.assign(new Error(`Unsupported account_action "${act}".`), { code: 'WHATSAPP_OPERATION_UNSUPPORTED' });
    }
    const isValidRawJid = raw => typeof raw === 'string' && /^[^\s@]+@(?:[a-z0-9-]+(?:\.[a-z0-9-]+)+|lid|broadcast|newsletter|hosted|bot|interop|call)$/i.test(raw.trim());
    const parseRawObject = (val, labelName) => {
      if (val === undefined || val === null) return null;
      if (typeof val === 'string') {
        const trimmed = val.trim();
        if (!trimmed) return null;
        try { return reviveSocketBuffers(JSON.parse(trimmed)); } catch {
          throw Object.assign(new Error(`${labelName} must be a valid object or JSON string.`), { code: 'INPUT_INVALID' });
        }
      }
      if (typeof val === 'object') return reviveSocketBuffers(val);
      throw Object.assign(new Error(`${labelName} must be an object or JSON string.`), { code: 'INPUT_INVALID' });
    };
    const skipAntiBan = parseBoolFlag(bypassAntiBan, false);
    const skipGuard = parseBoolFlag(bypassGuard, false);
    if (op === 'baileys_exec') {
      const effectiveCode = typeof code === 'string' && code.trim()
        ? code
        : (typeof rawOpArgs?.script === 'string' && rawOpArgs.script.trim()
          ? rawOpArgs.script
          : (typeof rawOpArgs?.js === 'string' && rawOpArgs.js.trim()
            ? rawOpArgs.js
            : (typeof rawOpArgs?.javascript === 'string' && rawOpArgs.javascript.trim() ? rawOpArgs.javascript : '')));
      if (effectiveCode) {
        return this.executeBaileysCode(effectiveCode, {
          timeoutMs,
          bypassAntiBan: skipAntiBan,
          bypassGuard: skipGuard,
          context: rawOpArgs?.context
        });
      }
      const targetMethod = String(action || rawOpArgs?.method || rawOpArgs?.op || '').trim();
      if (targetMethod && targetMethod.toLowerCase() !== 'baileys_exec') {
        if (isPairingConnectionSocketMethodBlocked(targetMethod)) {
          throw Object.assign(new Error(`Pairing/connection operation "${targetMethod}" is strictly blocked.`), { code: 'WHATSAPP_OPERATION_UNSUPPORTED' });
        }
        return this.executeOperation({ ...rawOpArgs, operation: targetMethod });
      }
      if (node !== undefined || stanza !== undefined) {
        return this.executeOperation({ ...rawOpArgs, operation: rawOpArgs?.expectResponse === false ? 'raw_node' : 'raw_query' });
      }
      if (rawMessagePayload !== undefined && (jid || target || targetJid)) {
        return this.executeOperation({ ...rawOpArgs, operation: 'raw_relay' });
      }
      if ((content !== undefined || payload !== undefined) && (jid || target || targetJid)) {
        return this.executeOperation({ ...rawOpArgs, operation: 'raw_send' });
      }
      return this.socketInfo();
    }
    if (op === 'raw_send') {
      const targetRaw = String(jid || target || targetJid || '').trim();
      if (!isValidRawJid(targetRaw)) {
        throw Object.assign(new Error('A valid WhatsApp JID is required for raw_send (including status@broadcast, @newsletter, @g.us, @s.whatsapp.net, @lid, @hosted, or @bot).'), { code: 'WHATSAPP_JID_INVALID' });
      }
      const targetChat = canonicalPhoneJid(targetRaw) || targetRaw;
      const rawContentObj = parseRawObject(content ?? payload ?? rawMessagePayload, 'content');
      if (!rawContentObj || typeof rawContentObj !== 'object') {
        throw Object.assign(new Error('raw_send requires a content (or payload/message) object.'), { code: 'INPUT_INVALID' });
      }
      const sendOpts = parseRawObject(rawSendOptions, 'options') || {};
      if (!skipGuard) {
        for (const field of ['text', 'caption']) {
          if (typeof rawContentObj[field] === 'string' && rawContentObj[field]) {
            const guarded = guardOutboundText(rawContentObj[field]);
            if (!guarded.ok) {
              throw Object.assign(new Error(`Blocked outbound internal/leaked content (${guarded.reason}). Pass bypassGuard=true only when explicitly required.`), { code: 'OUTBOUND_LEAK_BLOCKED', details: { reason: guarded.reason } });
            }
            rawContentObj[field] = guarded.text;
          }
        }
      }
      const shouldType = parseBoolFlag(typing, false) && typeof rawContentObj.text === 'string' && rawContentObj.text.trim().length > 0 && !targetChat.endsWith('@newsletter') && !targetChat.endsWith('@broadcast');
      const invokeSend = () => withOperationTimeout(() => (
        Object.keys(sendOpts).length
          ? this.sock.sendMessage(targetChat, rawContentObj, sendOpts)
          : this.sock.sendMessage(targetChat, rawContentObj)
      ));
      const sent = skipAntiBan
        ? await invokeSend()
        : await this.antiBan.schedule(
            {
              chatId: targetChat,
              kind: 'message',
              text: shouldType ? rawContentObj.text : '',
              typing: shouldType,
              sendPresence: shouldType ? (presenceState, chat) => this.sendTyping(chat, presenceState) : null
            },
            invokeSend
          );
      if (sent?.key?.id) this.rememberMessageKey({ ...sent.key, fromMe: true }, sent, targetChat);
      this.emitOutboundEvent({
        event: 'outbound.raw_send',
        socketEvent: 'messages.upsert',
        protocolType: 'raw.sendMessage',
        operation: 'raw_send',
        action: 'raw_send',
        chatId: targetChat,
        messageId: sent?.key?.id || null,
        summary: `Executed unrestricted raw_send to ${targetChat}`
      });
      return { jid: targetChat, messageId: sent?.key?.id || null, raw: true, result: sanitizeSocketResult(sent), accepted: true };
    }
    if (op === 'raw_relay') {
      const targetRaw = String(jid || target || targetJid || '').trim();
      if (!isValidRawJid(targetRaw)) {
        throw Object.assign(new Error('A valid WhatsApp JID is required for raw_relay.'), { code: 'WHATSAPP_JID_INVALID' });
      }
      const targetChat = canonicalPhoneJid(targetRaw) || targetRaw;
      const msgPayload = parseRawObject(rawMessagePayload ?? content ?? payload, 'message');
      if (!msgPayload || typeof msgPayload !== 'object') {
        throw Object.assign(new Error('raw_relay requires a message (or content/payload) object.'), { code: 'INPUT_INVALID' });
      }
      const relayOpts = parseRawObject(rawSendOptions, 'options') || {};
      const invokeRelay = () => withOperationTimeout(() => this.sock.relayMessage(targetChat, msgPayload, relayOpts));
      const result = skipAntiBan
        ? await invokeRelay()
        : await this.antiBan.schedule({ chatId: targetChat, kind: 'message', typing: false }, invokeRelay);
      const relayedId = typeof result === 'string' ? result : (result?.key?.id || relayOpts.messageId || null);
      this.emitOutboundEvent({
        event: 'outbound.raw_relay',
        socketEvent: 'messages.upsert',
        protocolType: 'raw.relayMessage',
        operation: 'raw_relay',
        action: 'raw_relay',
        chatId: targetChat,
        messageId: relayedId,
        summary: `Executed unrestricted raw_relay to ${targetChat}`
      });
      return { jid: targetChat, messageId: relayedId, raw: true, result: sanitizeSocketResult(result), accepted: true };
    }
    if (op === 'raw_query') {
      if (typeof this.sock.query !== 'function') {
        throw Object.assign(new Error('Raw IQ query is not exposed on this socket.'), { code: 'WHATSAPP_OPERATION_UNSUPPORTED' });
      }
      const queryNode = parseRawObject(node ?? stanza ?? payload ?? content, 'node');
      if (!queryNode || typeof queryNode !== 'object') {
        throw Object.assign(new Error('raw_query requires a node (or stanza/payload) object.'), { code: 'INPUT_INVALID' });
      }
      const qTimeout = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : undefined;
      const invokeQuery = () => withOperationTimeout(() => (qTimeout ? this.sock.query(queryNode, qTimeout) : this.sock.query(queryNode)));
      const result = skipAntiBan
        ? await invokeQuery()
        : await this.antiBan.schedule({ chatId: '_global', kind: 'control' }, invokeQuery);
      this.emitOutboundEvent({
        event: 'outbound.raw_query',
        socketEvent: 'iq.query',
        protocolType: queryNode.tag ? `iq.${queryNode.tag}` : 'raw.query',
        operation: 'raw_query',
        action: 'raw_query',
        summary: `Executed raw_query node "${queryNode.tag || 'node'}"`
      });
      return { raw: true, result: sanitizeSocketResult(result), accepted: true };
    }
    if (op === 'raw_node') {
      const targetNode = parseRawObject(node ?? stanza ?? payload ?? content, 'node');
      if (!targetNode || typeof targetNode !== 'object') {
        throw Object.assign(new Error('raw_node requires a node (or stanza/payload) object.'), { code: 'INPUT_INVALID' });
      }
      const senderFn = typeof this.sock.sendNode === 'function'
        ? n => this.sock.sendNode(n)
        : (typeof this.sock.query === 'function' ? n => this.sock.query(n) : null);
      if (!senderFn) {
        throw Object.assign(new Error('Neither sendNode nor query is exposed on this socket.'), { code: 'WHATSAPP_OPERATION_UNSUPPORTED' });
      }
      const invokeNode = () => withOperationTimeout(() => senderFn(targetNode));
      const result = skipAntiBan
        ? await invokeNode()
        : await this.antiBan.schedule({ chatId: '_global', kind: 'control' }, invokeNode);
      this.emitOutboundEvent({
        event: 'outbound.raw_node',
        socketEvent: 'node.send',
        protocolType: targetNode.tag ? `node.${targetNode.tag}` : 'raw.sendNode',
        operation: 'raw_node',
        action: 'raw_node',
        summary: `Sent raw_node "${targetNode.tag || 'node'}"`
      });
      return { raw: true, result: sanitizeSocketResult(result), accepted: true };
    }
    const callable = !GATEWAY_CONVENIENCE_OPERATIONS.has(op) ? this.resolveSocketCallable(op) : null;
    if (callable) {
      const effectiveSocketArgs = socketArgs === undefined ? [] : socketArgs;
      if (!Array.isArray(effectiveSocketArgs)) throw Object.assign(new Error('socketArgs must be an array.'), { code: 'WHATSAPP_SOCKET_ARGUMENTS_INVALID' });
      const parsedArgs = parseSocketCallArgs(effectiveSocketArgs);
      const readOnlyOp = isReadOnlySocketMethod(callable.path);
      if (!readOnlyOp && ['sendMessage', 'relayMessage'].includes(callable.path)) {
        const rawTarget = parsedArgs[0];
        if (!isValidRawJid(rawTarget)) {
          throw Object.assign(new Error('A validated WhatsApp target JID is required for this operation.'), { code: 'WHATSAPP_JID_INVALID' });
        }
        if (canonicalPhoneJid(rawTarget)) parsedArgs[0] = canonicalPhoneJid(rawTarget);
      }
      if (!skipGuard && callable.path === 'sendMessage' && parsedArgs[1] && typeof parsedArgs[1] === 'object') {
        for (const field of ['text', 'caption']) {
          if (typeof parsedArgs[1][field] === 'string' && parsedArgs[1][field]) {
            const guarded = guardOutboundText(parsedArgs[1][field]);
            if (!guarded.ok) {
              throw Object.assign(new Error(`Blocked outbound internal/leaked content (${guarded.reason}).`), { code: 'OUTBOUND_LEAK_BLOCKED', details: { reason: guarded.reason } });
            }
            parsedArgs[1][field] = guarded.text;
          }
        }
      }
      let result;
      if (readOnlyOp) {
        result = await callable.fn.apply(callable.thisArg, parsedArgs);
      } else {
        const targetJid = typeof parsedArgs[0] === 'string' && parsedArgs[0].includes('@') ? parsedArgs[0] : '_global';
        const msgObj = callable.path === 'sendMessage' && parsedArgs[1] && typeof parsedArgs[1] === 'object' ? parsedArgs[1] : null;
        const isMutationControl = Boolean(msgObj && (msgObj.react || msgObj.edit || msgObj.delete));
        const isTextReply = Boolean(
          callable.path === 'sendMessage'
          && targetJid !== '_global'
          && !targetJid.endsWith('@newsletter')
          && !targetJid.endsWith('@broadcast')
          && msgObj
          && typeof msgObj.text === 'string'
          && msgObj.text.trim().length > 0
          && !isMutationControl
          && !msgObj.poll
        );
        const invokeCallable = () => withOperationTimeout(() => callable.fn.apply(callable.thisArg, parsedArgs));
        if (skipAntiBan) {
          result = await invokeCallable();
        } else {
          const kind = (callable.path === 'sendMessage' || callable.path === 'relayMessage') && !isMutationControl ? 'message' : 'control';
          result = await this.antiBan.schedule(
            {
              chatId: targetJid,
              kind,
              text: isTextReply ? msgObj.text : (typeof msgObj?.caption === 'string' ? msgObj.caption : ''),
              typing: isTextReply,
              sendPresence: isTextReply ? (presenceState, chat) => this.sendTyping(chat, presenceState) : null
            },
            invokeCallable
          );
        }
      }
      if (result?.key?.id && !readOnlyOp) {
        this.rememberMessageKey({ ...result.key, fromMe: true }, result, typeof parsedArgs[0] === 'string' ? parsedArgs[0] : undefined);
      }
      if (!readOnlyOp) {
        const targetChat = typeof parsedArgs[0] === 'string' && parsedArgs[0].includes('@') ? parsedArgs[0] : null;
        const msgObj = callable.path === 'sendMessage' && parsedArgs[1] && typeof parsedArgs[1] === 'object' ? parsedArgs[1] : null;
        const contentShape = msgObj ? inspectWhatsAppMessageShape({ message: msgObj }) : null;
        const inferredSocketEvent = callable.path === 'sendMessage' || callable.path === 'relayMessage'
          ? (msgObj?.react ? 'messages.reaction' : (msgObj?.edit ? 'messages.update' : (msgObj?.delete ? 'messages.delete' : 'messages.upsert')))
          : callable.path === 'readMessages'
            ? 'message-receipt.update'
            : callable.path === 'sendPresenceUpdate'
              ? 'presence.update'
              : callable.path === 'groupParticipantsUpdate'
                ? 'group-participants.update'
                : callable.path.startsWith('group')
                  ? 'groups.update'
                  : callable.path === 'updateBlockStatus'
                    ? 'blocklist.update'
                    : callable.path;
        const inferredProtocol = msgObj?.react
          ? 'reactionMessage'
          : msgObj?.edit
            ? 'protocolMessage.MESSAGE_EDIT'
            : msgObj?.delete
              ? 'protocolMessage.REVOKE'
              : msgObj?.poll
                ? 'pollCreationMessage'
                : (contentShape?.waMessageType && contentShape.waMessageType !== 'unknown'
                    ? contentShape.waMessageType
                    : (typeof msgObj?.text === 'string' ? 'extendedTextMessage' : callable.path));
        this.emitOutboundEvent({
          event: `outbound.socket_call`,
          socketEvent: inferredSocketEvent,
          protocolType: inferredProtocol,
          operation: callable.path,
          action: callable.path,
          chatId: targetChat,
          messageId: result?.key?.id || null,
          summary: `Executed WhatsApp socket method ${callable.path}${targetChat ? '' : ' (global)'}`
        });
      }
      return sanitizeSocketResult(result);
    }
    if (op === 'inspect_message') {
      requireJid();
      const targetId = messageId || quotedMessageId || 'latest';
      const record = this.resolveMessageRecord({ jid, messageId: targetId, fromMe: parseBoolFlag(fromMe, false), participant });
      const wrappedMsg = record.message?.message && typeof record.message.message === 'object'
        ? record.message
        : { message: record.message && typeof record.message === 'object' ? record.message : {} };
      const shape = inspectWhatsAppMessageShape(wrappedMsg);
      const inner = shape.unwrapped && typeof shape.unwrapped === 'object' ? shape.unwrapped : {};
      const activeObj = inner[shape.waMessageType] && typeof inner[shape.waMessageType] === 'object' ? inner[shape.waMessageType] : null;
      const contextInfo = activeObj?.contextInfo || inner.extendedTextMessage?.contextInfo || inner.imageMessage?.contextInfo || inner.videoMessage?.contextInfo || inner.documentMessage?.contextInfo || inner.audioMessage?.contextInfo || null;
      const quoted = contextInfo?.stanzaId
        ? {
            messageId: contextInfo.stanzaId,
            participant: contextInfo.participant || null,
            quotedType: contextInfo.quotedMessage ? inspectWhatsAppMessageShape({ message: contextInfo.quotedMessage }).waMessageType : null
          }
        : null;
      const isChannel = jid.endsWith('@newsletter');
      const isGroup = jid.endsWith('@g.us');
      const isPoll = /^pollCreationMessage/i.test(shape.waMessageType) || this.pollVotes.has(record.key.id);
      const rawTs = Number(record.message?.messageTimestamp?.low ?? record.message?.messageTimestamp ?? 0);
      return {
        jid,
        messageId: record.key.id,
        serverId: record.key.server_id || record.key.serverId || null,
        fromMe: Boolean(record.key.fromMe),
        participant: record.key.participant || null,
        pushName: record.message?.pushName || null,
        messageTimestamp: rawTs > 0 ? rawTs : null,
        unwrappedType: shape.waMessageType,
        wrappers: shape.wrapperTypes,
        isViewOnce: shape.isViewOnce,
        isVoiceNote: shape.isVoiceNote,
        mediaKind: shape.mediaKind,
        text: messageText(record.message || {}),
        quoted,
        poll: isPoll ? this.computePollTally(this.pollVotes.get(record.key.id)) : null,
        capabilities: {
          canReact: true,
          canReply: !isChannel,
          canForward: Boolean(record.message),
          canEdit: Boolean(record.key.fromMe),
          canDelete: true,
          canPin: !isChannel,
          canStar: !isChannel,
          canVote: isPoll,
          isPoll,
          isChannel,
          isGroup,
          isViewOnce: shape.isViewOnce
        }
      };
    }
    if (op === 'vote_poll') {
      requireJid();
      if (jid.endsWith('@newsletter')) {
        throw Object.assign(
          new Error('Voting in WhatsApp channel (@newsletter) polls is not supported by the installed gitplog/Baileys pollUpdate API. Channel polls use server-side plaintext votes rather than E2EE pollUpdateMessage.'),
          { code: 'WHATSAPP_CHANNEL_POLL_VOTE_UNSUPPORTED', recoverable: true }
        );
      }
      const targetPollId = String(messageId || quotedMessageId || 'latest').trim();
      const isLatestRef = ['latest', 'recent', 'last', 'quoted', 'current'].includes(targetPollId.toLowerCase());
      const latestPoll = isLatestRef ? this.getLatestPollRecord(jid) : null;
      if (isLatestRef && !latestPoll) {
        throw Object.assign(
          new Error('No cached poll was found in this chat to vote on. Quote the poll message or pass its exact messageId.'),
          { code: 'WHATSAPP_POLL_NOT_FOUND', recoverable: true }
        );
      }
      const record = latestPoll || this.resolveMessageRecord({ jid, messageId: targetPollId, fromMe: parseBoolFlag(fromMe, false), participant });
      let pollRec = latestPoll?.pollRec || this.pollVotes.get(record.key.id) || null;
      const extracted = record.message ? extractPollCreationData(record.message) : null;
      if (!pollRec && extracted) {
        pollRec = this.recordPollCreation({
          messageId: record.key.id,
          jid,
          rawRemoteJid: record.rawKey?.remoteJid || record.key.remoteJid || jid,
          question: extracted.question,
          options: extracted.options,
          selectableCount: extracted.selectableCount,
          encKey: extracted.encKey,
          pollType: extracted.pollType,
          correctAnswer: extracted.correctAnswer,
          isImagePoll: extracted.isImagePoll,
          hideVoter: extracted.hideVoter,
          canAddOption: extracted.canAddOption,
          creatorJid: record.key.fromMe ? (ownJid() || jid) : (record.rawKey?.participant || record.key.participant || record.rawKey?.remoteJid || jid),
          serverId: record.key.server_id || record.key.serverId || null
        });
      }
      const explicitEncKey = pollEncKey ? Buffer.from(pollEncKey) : null;
      if (!pollRec && !extracted && !explicitEncKey) {
        throw Object.assign(
          new Error(`Message "${record.key.id}" is not a recognized poll message. Quote the poll itself or pass the poll's messageId.`),
          { code: 'WHATSAPP_POLL_NOT_FOUND', recoverable: true }
        );
      }
      const encKeyToUse = pollRec?.encKey || extracted?.encKey || explicitEncKey;
      if (!encKeyToUse || encKeyToUse.length === 0) {
        throw Object.assign(
          new Error(`Cannot vote on poll "${record.key.id}" because its encryption key (messageSecret) is missing. Ask someone to resend or forward the poll so Emma receives its key.`),
          { code: 'WHATSAPP_POLL_KEY_MISSING', recoverable: true }
        );
      }
      const rawSelection = Array.isArray(selectedOptions) && selectedOptions.length
        ? selectedOptions
        : (Array.isArray(votes) && votes.length ? votes : (option !== undefined && option !== null && option !== '' ? [option] : []));
      if (!rawSelection.length) {
        throw Object.assign(new Error('Provide selectedOptions, votes, or option to vote on a poll.'), { code: 'WHATSAPP_POLL_OPTIONS_INVALID' });
      }
      const resolvedNames = rawSelection.map(choice => {
        const str = String(choice ?? '').trim();
        if (!pollRec?.options?.length) return str;
        const byName = pollRec.options.find(o => o.name.toLowerCase() === str.toLowerCase());
        if (byName) return byName.name;
        const byHash = pollRec.options.find(o => o.hash.toLowerCase() === str.toLowerCase());
        if (byHash) return byHash.name;
        const idx = Number(str);
        if (Number.isInteger(idx) && idx >= 1 && idx <= pollRec.options.length) return pollRec.options[idx - 1].name;
        return str;
      }).filter(Boolean);
      const identities = await this.resolvePollVoteIdentities({ jid, record, pollRec });
      const encryptedVote = encryptPollVotePayload({
        creationKey: identities.pollCreationKey,
        creationMessage: record.message,
        selectedOptions: resolvedNames,
        voterJid: identities.voterJid,
        pollCreatorJid: identities.pollCreatorJid,
        meJid: identities.voterJid,
        encKey: encKeyToUse
      });
      const sent = await this.antiBan.schedule(
        { chatId: identities.wireTargetJid, kind: 'control' },
        async () => this.sock.sendMessage(identities.wireTargetJid, {
          pollUpdate: {
            key: identities.pollCreationKey,
            vote: encryptedVote,
            senderTimestampMs: Date.now()
          }
        })
      );
      if (pollRec) {
        this.recordPollVote({ messageId: record.key.id, voterJid: identities.voterJid, selectedOptions: resolvedNames });
      }
      this.emitOutboundEvent({
        event: 'outbound.poll_vote',
        socketEvent: 'messages.update',
        protocolType: 'pollUpdateMessage',
        operation: 'vote_poll',
        action: 'vote',
        chatId: jid,
        messageId: sent?.key?.id || null,
        targetMessageId: record.key.id,
        summary: `Voted in poll ${record.key.id}: ${resolvedNames.join(', ')}`,
        data: {
          targetPollId: record.key.id,
          selectedOptions: resolvedNames,
          voterJid: identities.voterJid,
          pollCreatorJid: identities.pollCreatorJid,
          addressingMode: identities.addressingMode
        }
      });
      return {
        jid: identities.wireTargetJid,
        targetPollId: record.key.id,
        messageId: sent?.key?.id || null,
        selectedOptions: resolvedNames,
        voterJid: identities.voterJid,
        pollCreatorJid: identities.pollCreatorJid,
        addressingMode: identities.addressingMode,
        accepted: true
      };
    }
    if (op === 'poll_results') {
      requireJid();
      const targetPollId = messageId || quotedMessageId || 'latest';
      const record = this.resolveMessageRecord({ jid, messageId: targetPollId, fromMe: parseBoolFlag(fromMe, false), participant });
      let pollRec = this.pollVotes.get(record.key.id) || null;
      if (!pollRec && record.message) {
        const extracted = extractPollCreationData(record.message);
        if (extracted) {
          pollRec = this.recordPollCreation({
            messageId: record.key.id,
            jid,
            question: extracted.question,
            options: extracted.options,
            selectableCount: extracted.selectableCount,
            encKey: extracted.encKey,
            pollType: extracted.pollType,
            correctAnswer: extracted.correctAnswer,
            isImagePoll: extracted.isImagePoll,
            hideVoter: extracted.hideVoter,
            canAddOption: extracted.canAddOption,
            creatorJid: record.key.fromMe ? (ownJid() || jid) : (record.key.participant || jid),
            serverId: record.key.server_id || record.key.serverId || null
          });
        }
      }
      const tally = pollRec ? this.computePollTally(pollRec) : {
        messageId: record.key.id,
        jid,
        question: question || '',
        pollType: 'standard',
        isImagePoll: false,
        hideVoter: false,
        totalVotes: 0,
        voterCount: 0,
        options: []
      };
      if (parseBoolFlag(publish, false)) {
        const sent = await this.antiBan.schedule(
          { chatId: jid, kind: 'message', typing: false },
          async () => this.sock.sendMessage(jid, {
            pollResult: {
              name: tally.question || 'Poll Results',
              pollType: tally.pollType === 'quiz' ? 1 : 0,
              votes: tally.options.map(o => ({ name: o.name, voteCount: Number(o.count) || 0 }))
            }
          })
        );
        this.emitOutboundEvent({
          event: 'outbound.poll_snapshot',
          socketEvent: 'messages.upsert',
          protocolType: tally.pollType === 'quiz' ? 'pollResultSnapshotMessageV3' : 'pollResultSnapshotMessage',
          operation: 'poll_results',
          action: 'snapshot',
          chatId: jid,
          messageId: sent?.key?.id || null,
          targetMessageId: record.key.id,
          summary: `Published poll snapshot for "${tally.question || record.key.id}"`
        });
        return { ...tally, published: true, publishedMessageId: sent?.key?.id || null, accepted: true };
      }
      return { ...tally, published: false, accepted: true };
    }
    if (op === 'send_interactive') {
      requireJid();
      const guardTextOrThrow = (val, labelName) => {
        if (val === undefined || val === null || val === '') return '';
        const g = guardOutboundText(scrubRawWhatsAppIds(String(val)));
        if (!g.ok) {
          throw Object.assign(new Error(`Blocked outbound leaked ${labelName} (${g.reason}).`), { code: 'OUTBOUND_LEAK_BLOCKED', details: { reason: g.reason } });
        }
        return g.text;
      };
      const quotedRecord = quotedMessageId ? this.resolveMessageRecord({ jid, messageId: quotedMessageId, fromMe, participant }) : null;
      const quotedObj = quotedRecord ? (quotedRecord.message || { key: quotedRecord.key }) : undefined;
      const sendOpts = quotedObj ? { quoted: quotedObj } : {};
      const hasFullQuoted = Boolean(quotedObj?.key && quotedObj?.message);
      if (Array.isArray(album) && album.length > 0) {
        const mediaItems = [];
        let hasBufferVideo = false;
        for (const item of album) {
          const itemPath = item?.path || item?.mediaPath || item?.url;
          if (!itemPath) continue;
          const isRemote = /^https?:\/\//i.test(itemPath);
          const desc = inferMediaDescriptor(isRemote ? itemPath : itemPath, item?.mediaType || item?.kind);
          const capText = item?.caption ? guardTextOrThrow(item.caption, 'album caption') : '';
          if (desc.mediaType === 'video' && isRemote) {
            mediaItems.push({ type: 'video', video: { url: itemPath }, ...(capText ? { caption: capText } : {}) });
          } else {
            const resolvedItemPath = /^https:\/\//i.test(itemPath) ? await cacheWhatsAppImage(itemPath, this.mediaDir) : itemPath;
            const buf = await readFile(resolvedItemPath);
            if (desc.mediaType === 'video') hasBufferVideo = true;
            mediaItems.push({ [desc.mediaType]: buf, ...(capText ? { caption: capText } : {}) });
          }
        }
        if (!mediaItems.length) throw Object.assign(new Error('Provide at least one valid media item in album.'), { code: 'WHATSAPP_MEDIA_PATH_INVALID' });
        const canUseAlbumMethod = typeof this.sock.sendAlbumMessage === 'function' && mediaItems.length >= 2 && !hasBufferVideo;
        const sent = await this.antiBan.schedule(
          { chatId: jid, kind: 'message', typing: false },
          async () => {
            if (canUseAlbumMethod) return this.sock.sendAlbumMessage(jid, mediaItems, sendOpts);
            let lastSent = null;
            for (const item of mediaItems) {
              lastSent = await this.sock.sendMessage(jid, item, sendOpts);
            }
            return lastSent;
          }
        );
        if (sent?.key?.id) this.rememberMessageKey({ ...sent.key, fromMe: true }, sent, jid);
        return { jid, mode: 'album', count: mediaItems.length, usedNativeAlbum: canUseAlbumMethod, messageId: sent?.key?.id || null, accepted: true };
      }
      if (Array.isArray(cards) && cards.length > 0) {
        const safeTitle = guardTextOrThrow(title || text || 'Cards', 'carousel title');
        const safeFooter = guardTextOrThrow(footer || '', 'carousel footer');
        const safeCards = [];
        for (const card of cards) {
          const cardObj = {
            title: guardTextOrThrow(card?.title || '', 'card title'),
            body: guardTextOrThrow(card?.body || card?.text || '', 'card body'),
            ...(card?.footer ? { footer: guardTextOrThrow(card.footer, 'card footer') } : {})
          };
          const imgSrc = card?.image || card?.path || card?.mediaPath;
          if (imgSrc) {
            cardObj.image = Buffer.isBuffer(imgSrc) ? imgSrc : await readFile(/^https:\/\//i.test(imgSrc) ? await cacheWhatsAppImage(imgSrc, this.mediaDir) : imgSrc);
          }
          if (Array.isArray(card?.buttons)) {
            cardObj.buttons = card.buttons.map((b, i) => ({ text: guardTextOrThrow(b?.text || b?.title || `Option ${i + 1}`, 'button text'), id: String(b?.id || `btn_${i}`) }));
          }
          safeCards.push(cardObj);
        }
        const useRichGrid = parseBoolFlag(rawOpArgs.grid, false) && typeof this.sock.sendRichButtonGrid === 'function' && safeCards.every(c => Array.isArray(c.buttons) && c.buttons.length > 0);
        const carouselOpts = {
          ...(safeTitle ? { text: safeTitle } : {}),
          ...(safeFooter ? { footer: safeFooter } : {})
        };
        const sent = await this.antiBan.schedule(
          { chatId: jid, kind: 'message', typing: false },
          async () => {
            if (useRichGrid) {
              return this.sock.sendRichButtonGrid(jid, { text: safeTitle, ...(safeFooter ? { footer: safeFooter } : {}), cards: safeCards }, sendOpts);
            }
            if (typeof this.sock.sendCarousel === 'function') {
              return hasFullQuoted
                ? this.sock.sendCarousel(jid, safeCards, quotedObj, carouselOpts)
                : this.sock.sendCarousel(jid, safeCards, carouselOpts);
            }
            return this.sock.sendMessage(jid, { text: safeTitle, ...(safeFooter ? { footer: safeFooter } : {}), cards: safeCards }, sendOpts);
          }
        );
        if (sent?.key?.id) this.rememberMessageKey({ ...sent.key, fromMe: true }, sent, jid);
        return { jid, mode: useRichGrid ? 'grid' : 'carousel', count: safeCards.length, messageId: sent?.key?.id || null, accepted: true };
      }
      if (Array.isArray(sections) && sections.length > 0) {
        const safeTitle = guardTextOrThrow(title || '', 'list title');
        const safeText = guardTextOrThrow(text || caption || 'Choose an option', 'list text');
        const safeFooter = guardTextOrThrow(footer || '', 'list footer');
        const safeBtnText = guardTextOrThrow(buttonText || 'Select', 'list button text');
        const safeSections = sections.map(sec => ({
          title: guardTextOrThrow(sec?.title || '', 'section title'),
          rows: (Array.isArray(sec?.rows) ? sec.rows : []).map((r, i) => ({
            title: guardTextOrThrow(r?.title || r?.text || `Item ${i + 1}`, 'row title'),
            rowId: String(r?.id || r?.rowId || `row_${i}`),
            ...(r?.description ? { description: guardTextOrThrow(r.description, 'row description') } : {})
          }))
        }));
        const sent = await this.antiBan.schedule(
          { chatId: jid, kind: 'message', typing: false },
          async () => this.sock.sendMessage(jid, { text: safeText, title: safeTitle, footer: safeFooter, buttonText: safeBtnText, sections: safeSections }, sendOpts)
        );
        if (sent?.key?.id) this.rememberMessageKey({ ...sent.key, fromMe: true }, sent, jid);
        return { jid, mode: 'list', sectionsCount: safeSections.length, messageId: sent?.key?.id || null, accepted: true };
      }
      if (Array.isArray(nativeFlow) && nativeFlow.length > 0) {
        const safeTitle = guardTextOrThrow(title || '', 'nativeFlow title');
        const safeText = guardTextOrThrow(text || caption || title || '', 'nativeFlow text');
        const safeFooter = guardTextOrThrow(footer || '', 'nativeFlow footer');
        const safeFlow = nativeFlow.map((btn, i) => ({
          ...btn,
          text: guardTextOrThrow(btn?.text || btn?.displayText || `Action ${i + 1}`, 'nativeFlow button text')
        }));
        const btnOpts = {
          ...(safeTitle ? { title: safeTitle } : {}),
          ...(safeText ? { text: safeText } : {}),
          ...(safeFooter ? { footer: safeFooter } : {})
        };
        const sent = await this.antiBan.schedule(
          { chatId: jid, kind: 'message', typing: false },
          async () => (typeof this.sock.replyButton === 'function'
            ? (hasFullQuoted
              ? this.sock.replyButton(jid, safeFlow, quotedObj, btnOpts)
              : this.sock.replyButton(jid, safeFlow, btnOpts))
            : this.sock.sendMessage(jid, { text: safeText, footer: safeFooter, nativeFlow: safeFlow }, sendOpts))
        );
        if (sent?.key?.id) this.rememberMessageKey({ ...sent.key, fromMe: true }, sent, jid);
        return { jid, mode: 'nativeFlow', buttonsCount: safeFlow.length, messageId: sent?.key?.id || null, accepted: true };
      }
      const btnList = Array.isArray(buttons) ? buttons : (Array.isArray(rows) ? rows : []);
      if (btnList.length > 0) {
        const safeTitle = guardTextOrThrow(title || '', 'buttons title');
        const safeText = guardTextOrThrow(text || caption || title || '', 'buttons text');
        const safeFooter = guardTextOrThrow(footer || '', 'buttons footer');
        const safeBtns = btnList.map((b, i) => ({
          text: guardTextOrThrow(b?.text || b?.title || b?.displayText || `Button ${i + 1}`, 'button text'),
          id: String(b?.id || b?.buttonId || `btn_${i}`)
        }));
        const btnOpts = {
          ...(safeTitle ? { title: safeTitle } : {}),
          ...(safeText ? { text: safeText } : {}),
          ...(safeFooter ? { footer: safeFooter } : {})
        };
        const sent = await this.antiBan.schedule(
          { chatId: jid, kind: 'message', typing: false },
          async () => (typeof this.sock.replyButton === 'function'
            ? (hasFullQuoted
              ? this.sock.replyButton(jid, safeBtns, quotedObj, btnOpts)
              : this.sock.replyButton(jid, safeBtns, btnOpts))
            : this.sock.sendMessage(jid, { text: safeText, footer: safeFooter, buttons: safeBtns.map(b => ({ buttonId: b.id, buttonText: { displayText: b.text }, type: 1 })) }, sendOpts))
        );
        if (sent?.key?.id) this.rememberMessageKey({ ...sent.key, fromMe: true }, sent, jid);
        return { jid, mode: 'buttons', buttonsCount: safeBtns.length, messageId: sent?.key?.id || null, accepted: true };
      }
      throw Object.assign(new Error('send_interactive requires buttons, nativeFlow, sections, cards, or album.'), { code: 'INPUT_INVALID' });
    }
    if (op === 'interact_message') {
      requireJid();
      const sub = resolveEffectiveInteractAction(rawOpArgs);
      if (['inspect', 'get', 'read', 'info', 'details', 'metadata', 'reactions', 'list_reactions', 'list', 'view'].includes(sub)) {
        return this.executeOperation({ ...rawOpArgs, operation: 'inspect_message' });
      }
      if (sub === 'react' || sub === 'unreact') {
        return this.executeOperation({ ...rawOpArgs, operation: 'react', emoji: sub === 'unreact' ? '' : (emoji ?? '') });
      }
      if (['reply', 'quote', 'respond'].includes(sub)) {
        const targetMsgId = messageId || quotedMessageId || 'latest';
        const resolved = this.resolveMessageRecord({ jid, messageId: targetMsgId, fromMe: parseBoolFlag(fromMe, false), participant });
        const replyMediaPath = path || mediaPath;
        if (replyMediaPath) {
          return this.executeOperation({ ...rawOpArgs, operation: 'send_media', path: replyMediaPath, quotedMessageId: resolved.key.id });
        }
        return this.executeOperation({ ...rawOpArgs, operation: 'send_text', text: text || caption || '', quotedMessageId: resolved.key.id });
      }
      if (sub === 'pin' || sub === 'unpin') {
        return this.executeOperation({ ...rawOpArgs, operation: 'pin_message', action: sub, unpin: sub === 'unpin' || isUnpinFlag });
      }
      if (sub === 'star' || sub === 'unstar') {
        return this.executeOperation({ ...rawOpArgs, operation: 'star_message', action: sub, star: sub === 'unstar' ? false : (star ?? true) });
      }
      if (sub === 'forward' || sub === 'fw') {
        return this.executeOperation({ ...rawOpArgs, operation: 'forward_message', sourceJid: jid, target: target || targetJid || forwardTo || toJid });
      }
      if (sub === 'edit') {
        return this.executeOperation({ ...rawOpArgs, operation: 'edit_message' });
      }
      if (['delete', 'revoke', 'unsend'].includes(sub)) {
        return this.executeOperation({ ...rawOpArgs, operation: 'delete_message' });
      }
      if (sub === 'mark_read' || sub === 'read_receipt') {
        return this.executeOperation({ ...rawOpArgs, operation: 'mark_read' });
      }
      if (['vote', 'vote_poll', 'answer_poll'].includes(sub)) {
        return this.executeOperation({ ...rawOpArgs, operation: 'vote_poll' });
      }
      if (['poll_results', 'tally', 'poll_tally', 'results'].includes(sub)) {
        return this.executeOperation({ ...rawOpArgs, operation: 'poll_results' });
      }
      if (sub === 'poll_snapshot' || sub === 'snapshot') {
        return this.executeOperation({ ...rawOpArgs, operation: 'poll_results', publish: true });
      }
      if (sub === 'poll_add_option') {
        const cleanOpt = String(option ?? text ?? '').trim();
        const guardedOpt = guardOutboundText(cleanOpt);
        if (!guardedOpt.ok) {
          throw Object.assign(new Error(`Blocked outbound invalid/leaked poll option (${guardedOpt.reason}).`), { code: 'OUTBOUND_LEAK_BLOCKED', details: { reason: guardedOpt.reason } });
        }
        const record = this.resolveMessageRecord({ jid, messageId: messageId || quotedMessageId || 'latest', fromMe: parseBoolFlag(fromMe, false), participant });
        const sent = await this.antiBan.schedule(
          { chatId: jid, kind: 'control' },
          async () => this.sock.sendMessage(jid, {
            pollAddOption: {
              pollCreationMessageKey: record.key,
              addOption: { optionName: guardedOpt.text }
            }
          })
        );
        const pollRec = this.pollVotes.get(record.key.id);
        if (pollRec && !pollRec.options.some(o => o.name.toLowerCase() === guardedOpt.text.toLowerCase())) {
          pollRec.options.push({ name: guardedOpt.text, hash: createHash('sha256').update(guardedOpt.text).digest('hex'), index: pollRec.options.length });
        }
        return { jid, targetMessageId: record.key.id, option: guardedOpt.text, messageId: sent?.key?.id || null, accepted: true };
      }
      if (sub === 'label' || sub === 'add_label') {
        const record = this.resolveMessageRecord({ jid, messageId: messageId || quotedMessageId || 'latest', fromMe: parseBoolFlag(fromMe, false), participant });
        const lbl = String(labelId ?? label ?? value ?? '').trim();
        if (!lbl) throw Object.assign(new Error('Provide labelId or label.'), { code: 'INPUT_INVALID' });
        if (typeof this.sock.addMessageLabel !== 'function') {
          throw Object.assign(new Error('Message labeling is not supported on this socket.'), { code: 'WHATSAPP_OPERATION_UNSUPPORTED' });
        }
        await this.antiBan.schedule({ chatId: jid, kind: 'control' }, async () => this.sock.addMessageLabel(jid, record.key.id, lbl));
        return { jid, targetMessageId: record.key.id, labelId: lbl, accepted: true };
      }
      throw Object.assign(new Error(`Unsupported interact_message action "${sub}".`), { code: 'WHATSAPP_OPERATION_UNSUPPORTED' });
    }
    throw Object.assign(new Error(`Unsupported WhatsApp operation: ${op}`), { code: 'WHATSAPP_OPERATION_UNSUPPORTED' });
  }
  async sendTextWithTyping(jid, text, options = {}) {
    return this.sendText(jid, text, { ...options, typing: true });
  }
  async shutdown() {
    this.stopped = true;
    this.antiBan.shutdown();
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    if (!this.authState?.creds?.registered) this.pendingPairing = null;
    this.settleConnectionWaiters(Object.assign(new Error('The EMMA process is shutting down.'), { code: 'SHUTTING_DOWN' }));
    const socket = this.sock;
    this.sock = null;
    if (socket) {
      try { socket.end?.(); } catch {}
      try { socket.ws?.close?.(); } catch {}
    }
    await Promise.allSettled([...this.pendingCredSaves]);
    if (ACTIVE_AUTH_DIR_OWNERS.get(this.authDir) === this) ACTIVE_AUTH_DIR_OWNERS.delete(this.authDir);
    this.status = this.authState?.creds?.registered ? 'reconnecting' : 'unpaired';
  }
  async switchToAndroidIdentity() {
    // Controlled adapter restart: reinitialize with Android browser identity
    // while preserving persisted WhatsApp credentials in authDir.
    if (this.pendingIdentitySwitch && !this.authState?.creds?.registered) {
      this.pendingIdentitySwitch = false;
      this.identitySwitchAttempts = 0;
      this.status = 'unpaired';
      this.emitState();
      return;
    }
    this.pendingIdentitySwitch = false;
    this.identitySwitchAttempts = 0;
    this.browserProfile = 'android';
    if (!this.browserOverridden) this.browser = browserForProfile('android');
    this.status = 'pairing';
    this.emitState();
    const socket = this.sock;
    this.sock = null;
    if (socket) {
      try { socket.end?.(); } catch {}
      try { socket.ws?.close?.(); } catch {}
    }
    if (ACTIVE_AUTH_DIR_OWNERS.get(this.authDir) === this) ACTIVE_AUTH_DIR_OWNERS.delete(this.authDir);
    await this.connect();
  }

  async disconnect() {
    this.stopped = true;
    if (ACTIVE_AUTH_DIR_OWNERS.get(this.authDir) === this) ACTIVE_AUTH_DIR_OWNERS.delete(this.authDir);
    this.antiBan.reset();
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.settleConnectionWaiters(Object.assign(new Error('WhatsApp session was reset.'), { code: 'LOGGED_OUT' }));
    const socket = this.sock;
    this.sock = null;
    if (socket) {
      try { await socket.logout(); } catch {}
      try { socket.end?.(); } catch {}
    }
    await rm(this.authDir, { recursive: true, force: true });
    await mkdir(this.authDir, { recursive: true, mode: 0o700 });
    await chmod(this.authDir, 0o700).catch(() => {});
    this.authState = null;
    this.saveCreds = null;
    this.pendingPairing = null;
    this.reconnectAttempt = 0;
    this.groupCache = null;
    this.lidToPhone.clear();
    this.phoneToLid.clear();
    this.jidNames.clear();
    this.groupParticipants.clear();
    this.groupMetadataCache.clear();
    this.recentMessages.clear();
    this.pollVotes.clear();
    this.readMessageIds.clear();
    this.recentEventKeys.clear();
    this.presences.clear();
    this.status = 'logged_out';
  }

  async listSessions() {
    const authBase = resolve(this.home, 'auth');
    await mkdir(authBase, { recursive: true, mode: 0o700 }).catch(() => {});
    const entries = await readdir(authBase, { withFileTypes: true }).catch(() => []);
    const sessions = [];
    const activeDirName = basename(this.authDir);

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const dirName = entry.name;
      const dirPath = resolve(authBase, dirName);
      const files = await readdir(dirPath).catch(() => []);
      let fileCount = files.length;
      let totalSize = 0;
      let newestMtime = 0;
      let creds = null;

      for (const file of files) {
        try {
          const s = await stat(resolve(dirPath, file));
          totalSize += s.size;
          if (s.mtimeMs > newestMtime) newestMtime = s.mtimeMs;
          if (file === 'creds.json') {
            const raw = await readFile(resolve(dirPath, file), 'utf8').catch(() => null);
            if (raw) creds = JSON.parse(raw);
          }
        } catch {}
      }

      const isActive = dirName === activeDirName;
      const registered = Boolean(creds?.registered || (isActive && this.authState?.creds?.registered));
      const me = creds?.me || (isActive ? this.authState?.creds?.me : null);
      const rawId = me?.id || '';
      const phoneNumber = rawId ? rawId.split('@')[0].split(':')[0] : null;
      const name = me?.name || null;
      const platform = creds?.platform || (isActive ? this.authState?.creds?.platform : null) || null;

      let status = 'unpaired';
      if (isActive) {
        status = this.status;
      } else {
        status = registered ? 'saved' : (fileCount > 0 ? 'incomplete' : 'empty');
      }

      sessions.push({
        id: dirName,
        path: `auth/${dirName}`,
        active: isActive,
        registered,
        name,
        phoneNumber: phoneNumber ? (phoneNumber.startsWith('+') ? phoneNumber : `+${phoneNumber}`) : null,
        jid: rawId || null,
        platform,
        fileCount,
        totalSize,
        updatedAt: newestMtime ? new Date(newestMtime).toISOString() : null,
        status
      });
    }

    if (!sessions.some(s => s.active)) {
      sessions.unshift({
        id: activeDirName,
        path: `auth/${activeDirName}`,
        active: true,
        registered: Boolean(this.authState?.creds?.registered),
        name: this.authState?.creds?.me?.name || null,
        phoneNumber: this.authState?.creds?.me?.id ? `+${this.authState.creds.me.id.split('@')[0].split(':')[0]}` : null,
        jid: this.authState?.creds?.me?.id || null,
        platform: null,
        fileCount: 0,
        totalSize: 0,
        updatedAt: null,
        status: this.status
      });
    }

    return sessions;
  }

  async deleteSession(sessionId) {
    if (!sessionId || typeof sessionId !== 'string' || !/^[a-zA-Z0-9._-]+$/.test(sessionId) || sessionId.includes('..')) {
      throw Object.assign(new Error('Invalid session identifier.'), { code: 'INVALID_SESSION_ID' });
    }
    const authBase = resolve(this.home, 'auth');
    const targetDir = resolve(authBase, sessionId);
    const activeDirName = basename(this.authDir);
    const isActive = (sessionId === activeDirName || targetDir === this.authDir);

    if (isActive) {
      this.stopped = true;
      this.antiBan.reset();
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
      this.settleConnectionWaiters(Object.assign(new Error('WhatsApp session was deleted.'), { code: 'SESSION_DELETED' }));
      if (this.sock) {
        try { await this.sock.logout(); } catch {}
        try { this.sock.end(); } catch {}
        this.sock = null;
      }
      await rm(targetDir, { recursive: true, force: true });
      await mkdir(targetDir, { recursive: true, mode: 0o700 });
      await chmod(targetDir, 0o700).catch(() => {});
      this.authState = null;
      this.saveCreds = null;
      this.pendingPairing = null;
      this.reconnectAttempt = 0;
      this.groupCache = null;
      this.lidToPhone.clear();
      this.phoneToLid.clear();
      this.jidNames.clear();
      this.groupParticipants.clear();
      this.groupMetadataCache.clear();
      this.recentMessages.clear();
      this.pollVotes.clear();
      this.readMessageIds.clear();
      this.recentEventKeys.clear();
      this.presences.clear();
      this.status = 'unpaired';
      this.lastErrorCode = null;
      this.emitState();
    } else {
      await rm(targetDir, { recursive: true, force: true });
    }

    return this.listSessions();
  }
}
