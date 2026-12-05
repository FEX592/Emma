import dns from 'node:dns';
import net from 'node:net';
import https from 'node:https';
import { mkdir, chmod, rm, readFile, writeFile, stat, readdir } from 'node:fs/promises';
import { basename, extname, resolve, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import makeWASocket, { Browsers, DisconnectReason, WAMessageStubType, useMultiFileAuthState, downloadMediaMessage, fetchLatestBaileysVersion } from 'plogme';
import {
  GATEWAY_CONVENIENCE_OPERATIONS,
  SAFE_BAILEYS_SOCKET_METHODS,
  STORE_WHATSAPP_OPERATIONS,
  guardOutboundText
} from '../agent/outbound-guard.mjs';
import { typingDelayMs, WhatsAppAntiBanRegulator } from './anti-ban.mjs';

dns.setDefaultResultOrder?.('ipv4first');
net.setDefaultAutoSelectFamilyAttemptTimeout?.(5000);

const TERMINAL_CODES = new Set([DisconnectReason.loggedOut, DisconnectReason.connectionReplaced, DisconnectReason.forbidden, DisconnectReason.multideviceMismatch]);
const NETWORK_ERROR_CODES = new Set(['ETIMEDOUT', 'ENETUNREACH', 'ECONNREFUSED', 'EHOSTUNREACH', 'EAI_AGAIN', 'ENOTFOUND', 'ECONNRESET']);
const GROUP_METADATA_CACHE_TTL_MS = 5 * 60_000;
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
  'newsletter.view'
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
  'fetchStatus',
  'getBusinessProfile',
  'newsletterMetadata',
  'newsletterSubscribers',
  'newsletterAdminCount',
  'newsletterFetchMessages',
  'newsletterFetchUpdates',
  'communityMetadata',
  'communityFetchAllParticipating'
]);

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
  '.apk': 'application/vnd.android.package-archive'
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

function isTextLikeAttachment(mime, fileName = '') {
  const cleanMime = String(mime || '').split(';')[0].trim().toLowerCase();
  if (cleanMime.startsWith('text/') || TEXT_LIKE_MIMES.has(cleanMime)) return true;
  const ext = extname(String(fileName || '')).toLowerCase();
  return ['.txt', '.md', '.csv', '.json', '.xml', '.js', '.mjs', '.ts', '.py', '.sh', '.yml', '.yaml', '.log'].includes(ext);
}

function statusCode(error) { return Number(error?.output?.statusCode || error?.statusCode || error?.data?.statusCode || 0); }
function unwrapMessage(message) {
  let content = message?.message;
  for (let depth = 0; depth < 4; depth += 1) {
    const wrapped = content?.ephemeralMessage || content?.viewOnceMessage || content?.viewOnceMessageV2 || content?.viewOnceMessageV2Extension || content?.documentWithCaptionMessage || content?.editedMessage || content?.botInvokeMessage;
    if (!wrapped?.message) break;
    content = wrapped.message;
  }
  return content;
}
function isViewOnceMessage(message, unwrapped = null) {
  const content = message?.message;
  return Boolean(
    message?.key?.isViewOnce
    || content?.viewOnceMessage
    || content?.viewOnceMessageV2
    || content?.viewOnceMessageV2Extension
    || unwrapped?.imageMessage?.viewOnce
    || unwrapped?.videoMessage?.viewOnce
    || unwrapped?.audioMessage?.viewOnce
  );
}
function extractContextInfo(content) {
  return content?.extendedTextMessage?.contextInfo
    || content?.imageMessage?.contextInfo
    || content?.videoMessage?.contextInfo
    || content?.documentMessage?.contextInfo
    || content?.audioMessage?.contextInfo
    || content?.stickerMessage?.contextInfo
    || null;
}
function extractMediaKind(content) {
  if (!content || typeof content !== 'object') return null;
  if (content.imageMessage) return 'image';
  if (content.stickerMessage) return 'sticker';
  if (content.videoMessage) return 'video';
  if (content.audioMessage) return 'audio';
  if (content.documentMessage) return 'document';
  if (content.locationMessage || content.liveLocationMessage) return 'location';
  if (content.contactMessage || content.contactsArrayMessage) return 'contact';
  if (content.reactionMessage) return 'reaction';
  if (content.pollCreationMessage || content.pollUpdateMessage) return 'poll';
  return null;
}
function messageText(message) {
  const content = unwrapMessage(message);
  return content?.conversation
    || content?.extendedTextMessage?.text
    || content?.imageMessage?.caption
    || content?.videoMessage?.caption
    || content?.documentMessage?.caption
    || content?.contactMessage?.displayName
    || content?.contactsArrayMessage?.contacts?.map(item => item?.displayName || item?.vcard).filter(Boolean).join(', ')
    || content?.reactionMessage?.text
    || content?.pollCreationMessage?.name
    || (content?.locationMessage ? `[location: ${content.locationMessage.degreesLatitude}, ${content.locationMessage.degreesLongitude}]` : '')
    || content?.buttonsResponseMessage?.selectedDisplayText
    || content?.listResponseMessage?.title
    || content?.templateButtonReplyMessage?.selectedDisplayText
    || '';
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
  const match = trimmed.match(/^([1-9]\d{7,14})(?::\d+)?@(?:s\.whatsapp\.net|c\.us)$/i);
  return match ? `${match[1]}@s.whatsapp.net` : null;
}
function identityJid(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const trimmed = value.trim();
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

function sanitizeSocketResult(value, seen = new WeakSet()) {
  if (value === null || value === undefined || ['string','number','boolean'].includes(typeof value)) return value;
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return { type: 'binary', bytes: value.byteLength };
  if (typeof value === 'function') return '[function]';
  if (typeof value !== 'object') return String(value);
  if (seen.has(value)) return '[circular]';
  seen.add(value);
  if (Array.isArray(value)) return value.map(item => sanitizeSocketResult(item, seen));
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, sanitizeSocketResult(item, seen)]));
}

export class BaileysAdapter {
  constructor({ home, onMessage = null, onEvent = null, onState = null, logger = undefined, appLogger = null, socketFactory = makeWASocket, authStateLoader = useMultiFileAuthState, mediaDownloader = undefined, versionFetcher = fetchLatestBaileysVersion, antiBan = undefined, browser = undefined } = {}) {
    this.kind = 'baileys'; this.liveIntegration = true; this.home = resolve(home); this.authDir = resolve(this.home, 'auth', 'baileys'); this.mediaDir = resolve(this.home, 'media', 'inbound'); this.onMessage = onMessage; this.onEvent = onEvent; this.onState = onState; this.appLogger = appLogger; this.logger = createSafeLogger(logger || appLogger?.asBaileysLogger?.()); this.socketFactory = socketFactory; this.versionFetcher = versionFetcher; this.waVersion = null; this.browser = browser || (String(process.env.EMMA_WA_BROWSER || 'android').trim().toLowerCase() === 'ubuntu' ? Browsers.ubuntu('Chrome') : Browsers.android('13')); this.authStateLoader = authStateLoader; this.customMediaDownloader = typeof mediaDownloader === 'function' ? mediaDownloader : null; this.mediaDownloader = this.customMediaDownloader || downloadMediaMessage; this.sock = null; this.authState = null; this.saveCreds = null; this.pendingCredSaves = new Set(); this.status = 'unpaired'; this.lastErrorCode = null; this.pendingPairing = null; this.connecting = null; this.reconnectTimer = null; this.reconnectAttempt = 0; this.pairingRetries = 0; this.preferIPv4 = process.env.EMMA_WA_FORCE_IPV4 === '1' || process.env.EMMA_WA_FORCE_IPV4 === 'true'; this.lidToPhone = new Map(); this.phoneToLid = new Map(); this.jidNames = new Map(); this.groupParticipants = new Map(); this.groupMetadataCache = new Map(); this.recentMessages = new Map(); this.sentMessageIds = new Set(); this.readMessageIds = new Set(); this.recentEventKeys = new Map(); this.connectionWaiters = new Set(); this.stopped = false;
    this.antiBan = antiBan instanceof WhatsAppAntiBanRegulator
      ? antiBan
      : new WhatsAppAntiBanRegulator({ logger: appLogger, ...(antiBan && typeof antiBan === 'object' ? antiBan : {}) });
    this.pendingContactHydrations = new Set();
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
    const stored = { key: { ...key, ...(remoteJid ? { remoteJid } : {}) }, message: message || null };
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

  resolveMessageRecord({ jid, messageId, fromMe = false, participant = undefined }) {
    if (!messageId || typeof messageId !== 'string') {
      throw Object.assign(new Error('A WhatsApp messageId is required.'), { code: 'WHATSAPP_MESSAGE_ID_REQUIRED' });
    }
    const found = (jid && this.recentMessages.get(`${jid}:${messageId}`)) || this.recentMessages.get(`id:${messageId}`);
    if (found) {
      return {
        key: {
          ...found.key,
          remoteJid: found.key?.remoteJid || jid,
          id: messageId,
          ...(participant && !found.key?.participant ? { participant } : {})
        },
        message: found.message || null
      };
    }
    return {
      key: {
        remoteJid: jid,
        id: messageId,
        fromMe: Boolean(fromMe),
        ...(participant ? { participant } : {})
      },
      message: null
    };
  }

  async initialize() {
    await mkdir(this.authDir, { recursive: true, mode: 0o700 }); await chmod(this.authDir, 0o700).catch(() => {});
    const auth = await this.authStateLoader(this.authDir); this.authState = auth.state; this.saveCreds = auth.saveCreds;
    if (this.socketFactory === makeWASocket && this.versionFetcher && process.env.EMMA_WA_UPDATE_ON_BOOT !== '0') {
      try {
        const latest = await Promise.race([
          Promise.resolve().then(() => this.versionFetcher()),
          new Promise((_, reject) => setTimeout(() => reject(Object.assign(new Error('Baileys version check timed out.'), { code: 'BAILEYS_VERSION_CHECK_TIMEOUT' })), 8_000))
        ]);
        if (Array.isArray(latest?.version) && latest.version.length >= 3) {
          this.waVersion = latest.version;
          this.appLogger?.gateway?.('Baileys protocol version refreshed on boot', { version: latest.version.join('.') });
        }
      } catch (error) {
        this.logger?.warn?.({ errorCode: error?.code || 'BAILEYS_VERSION_CHECK_FAILED' }, 'Baileys latest-version check failed; using the pinned compatibility default');
      }
    }
    if (this.authState.creds.registered) await this.connect(); else this.status = 'unpaired'; this.onState?.(this.state());
    return this.state();
  }

  state() { return { state: this.status, adapter: this.kind, liveIntegration: true, registered: Boolean(this.authState?.creds?.registered), lastErrorCode: this.lastErrorCode }; }
  emitState() { this.onState?.(this.state()); }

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
    for (let i = 0; i < pending.length; i += 20) {
      await Promise.all(pending.slice(i, i + 20).map(resolve => resolve()));
    }
  }

  rememberLidPhoneMapping(lid, phoneJid) {
    if (typeof lid !== 'string' || !lid.endsWith('@lid')) return false;
    const phone = canonicalPhoneJid(phoneJid);
    if (!phone) return false;
    this.lidToPhone.set(lid, phone);
    this.phoneToLid.set(phone, lid);
    return true;
  }

  async resolvePhoneNumber(value, { groupJid = null } = {}) {
    if (typeof value !== 'string' || !value.trim()) return null;
    const raw = value.trim();
    const phoneJid = canonicalPhoneJid(raw);
    if (phoneJid) return jidUser(phoneJid);
    const barePhone = raw.replace(/^\+/, '').replace(/[\s().-]/g, '');
    if (/^[1-9]\d{7,14}$/.test(barePhone)) return barePhone;

    const directJid = raw.replace(/^@/, '');
    if (directJid.endsWith('@lid')) {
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
    const phoneJid = canonicalPhoneJid(jid);
    if (phoneJid) return phoneJid;
    if (!jid.endsWith('@lid')) return jid;
    let cached = canonicalPhoneJid(this.lidToPhone.get(jid));
    if (cached) return cached;

    // Group metadata can carry the trusted PN↔LID pair even when an inbound
    // message key omits participantAlt/participantPn and the signal cache is cold.
    if (typeof groupJid === 'string' && groupJid.endsWith('@g.us') && this.sock?.groupMetadata) {
      try {
        const metadata = this.getCachedGroupMetadata(groupJid) || await this.sock.groupMetadata(groupJid);
        if (metadata) this.rememberGroupMetadata(metadata);
      } catch {}
      cached = canonicalPhoneJid(this.lidToPhone.get(jid));
      if (cached) return cached;
    }

    try {
      const userId = await this.sock?.findUserId?.(jid);
      const resolvedPhone = canonicalPhoneJid(userId?.phoneNumber);
      if (resolvedPhone) {
        this.rememberLidPhoneMapping(jid, resolvedPhone);
        return resolvedPhone;
      }
    } catch {}
    return jid;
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
      const lid = aliases.find(value => value.endsWith('@lid')) || this.phoneToLid.get(id) || null;
      const rawPn = participant?.phoneNumber || participant?.pn || aliases.find(value => value.endsWith('@s.whatsapp.net'));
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
      const lid = aliases.find(value => value.endsWith('@lid')) || this.phoneToLid.get(pId) || null;
      const rawPn = obj.phoneNumber || obj.pn || aliases.find(value => value.endsWith('@s.whatsapp.net'));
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
    const botLid = jidUser(this.sock?.user?.lid || this.authState?.creds?.me?.lid || '');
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

  resolveMentions(jid, text, explicitMentions = []) {
    const botUser = jidUser(this.sock?.user?.id || this.authState?.creds?.me?.id || '');
    const botLid = jidUser(this.sock?.user?.lid || this.authState?.creds?.me?.lid || '');
    const isSelfJid = candidate => {
      const u = jidUser(candidate);
      return Boolean(u && ((botUser && u === botUser) || (botLid && u === botLid)));
    };

    const candidates = new Map();
    const addCandidate = (candidateJid, name = '') => {
      if (typeof candidateJid !== 'string' || !candidateJid.includes('@') || isSelfJid(candidateJid)) return;
      const existing = candidates.get(candidateJid) || { jid: candidateJid, user: jidUser(candidateJid), names: new Set() };
      const resolvedName = name || this.lookupName(candidateJid);
      if (resolvedName) existing.names.add(resolvedName);
      const pn = this.lidToPhone.get(candidateJid);
      if (pn) existing.names.add(`+${jidUser(pn)}`);
      candidates.set(candidateJid, existing);
    };

    for (const p of this.groupParticipants.get(jid)?.values() || []) {
      addCandidate(p.id, p.name);
      if (p.lid && p.lid !== p.id && !candidates.has(p.id)) addCandidate(p.lid, p.name);
    }
    for (const [knownJid, knownName] of this.jidNames.entries()) {
      if (knownJid.includes('@') && !knownJid.endsWith('@g.us')) {
        // Prefer participant JID in this group when known
        const groupMap = this.groupParticipants.get(jid);
        const mappedLid = this.phoneToLid.get(knownJid);
        if (groupMap?.has(knownJid)) addCandidate(knownJid, knownName);
        else if (mappedLid && groupMap?.has(mappedLid)) addCandidate(mappedLid, knownName);
        else addCandidate(knownJid, knownName);
      }
    }

    const resolvedJids = new Set();
    let wireText = String(text || '');

    const resolveTarget = raw => {
      if (typeof raw !== 'string' || !raw.trim()) return null;
      const needle = raw.trim().replace(/^@/, '');
      const asPhone = canonicalPhoneJid(needle);
      if (needle.includes('@')) {
        if (isSelfJid(needle)) return null;
        const groupMap = this.groupParticipants.get(jid);
        if (groupMap && !groupMap.has(needle)) {
          const alt = this.phoneToLid.get(needle) || this.lidToPhone.get(needle);
          if (alt && groupMap.has(alt)) return alt;
        }
        return needle;
      }
      if (asPhone) {
        if (isSelfJid(asPhone)) return null;
        const groupMap = this.groupParticipants.get(jid);
        const lid = this.phoneToLid.get(asPhone);
        return (lid && groupMap?.has(lid)) ? lid : asPhone;
      }
      const normalizedNeedle = this.normalizeName(needle);
      for (const entry of candidates.values()) {
        if (entry.user === needle) return entry.jid;
        for (const name of entry.names) {
          if (this.normalizeName(name) === normalizedNeedle) return entry.jid;
        }
      }
      return null;
    };

    const explicitlyResolved = new Set();
    for (const item of Array.isArray(explicitMentions) ? explicitMentions : []) {
      const target = resolveTarget(item);
      if (target) {
        resolvedJids.add(target);
        explicitlyResolved.add(target);
      }
    }

    // Match @DisplayName tokens (longest names first) and rewrite to WhatsApp's native @userId handle when resolved.
    const namePairs = [];
    for (const entry of candidates.values()) {
      for (const name of entry.names) {
        if (name && name.length >= 2) namePairs.push({ name, jid: entry.jid, user: entry.user });
      }
    }
    namePairs.sort((a, b) => b.name.length - a.name.length);
    for (const pair of namePairs) {
      const pattern = new RegExp(`(^|[\\s([{"'])@${escapeRegex(pair.name)}(?=$|[\\s.,!?;:)"'\\]])`, 'gi');
      if (pattern.test(wireText)) {
        resolvedJids.add(pair.jid);
        wireText = wireText.replace(pattern, `$1@${pair.user}`);
      }
    }

    // Match explicit @<digits> handles that correspond to a known participant or contact user ID.
    for (const match of wireText.matchAll(/(?:^|[\s([{"'])@(\d{6,20})(?=$|[\s.,!?;:)"'\]])/g)) {
      const digits = match[1];
      for (const entry of candidates.values()) {
        if (entry.user === digits || jidUser(this.lidToPhone.get(entry.jid) || '') === digits) {
          resolvedJids.add(entry.jid);
        }
      }
    }

    // If caller supplied explicit mentions without @tags in the message body, prepend native @user handles so WhatsApp highlights the tag.
    if (explicitlyResolved.size > 0 && wireText.trim()) {
      const missingTags = [];
      for (const targetJid of explicitlyResolved) {
        const user = jidUser(targetJid);
        if (user && !new RegExp(`@${escapeRegex(user)}\\b`).test(wireText)) {
          missingTags.push(`@${user}`);
        }
      }
      if (missingTags.length > 0) {
        wireText = `${missingTags.join(' ')} ${wireText}`;
      }
    }

    return { wireText, mentions: [...resolvedJids] };
  }

  async connect() {
    if (this.stopped) return this.state(); if (this.connecting) return this.connecting;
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
      const socketConfig = {
        auth: this.authState,
        ...(this.waVersion ? { version: this.waVersion } : {}),
        markOnlineOnConnect: false,
        syncFullHistory: false,
        printQRInTerminal: false,
        browser: this.browser,
        connectTimeoutMs: 30_000,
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
        for (const item of items) {
          if (item?.lid && item?.pn) this.rememberLidPhoneMapping(item.lid, item.pn);
        }
      });
      sock.ev.on('messaging-history.set', history => { if (sock === this.sock) return this.trackContactHydration(history?.contacts || []); });
      sock.ev.on('groups.upsert', groups => { if (sock === this.sock && Array.isArray(groups)) groups.forEach(group => this.rememberGroupMetadata(group)); });
      sock.ev.on('groups.update', groups => { if (sock === this.sock && Array.isArray(groups)) groups.forEach(group => this.rememberGroupMetadata(group)); });
      sock.ev.on('group-participants.update', event => { if (sock === this.sock) this.applyGroupParticipantsUpdate(event); });
      sock.ev.on('connection.update', update => { if (sock === this.sock) this.handleConnection(update); });
      sock.ev.on('messages.upsert', event => { if (sock === this.sock) this.handleMessages(event); });
      for (const eventName of ALL_WHATSAPP_INBOUND_EVENTS) {
        sock.ev.on(eventName, payload => {
          if (sock === this.sock) return this.handleInboundSocketEvent(eventName, payload);
        });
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
    const aliases = participantIdentityJids(obj);
    const primary = identityJid(obj.id || obj.jid || obj.phoneNumber || obj.pn || obj.lid) || aliases[0];
    if (!primary) return null;
    const lid = aliases.find(v => v.endsWith('@lid')) || this.phoneToLid.get(primary) || null;
    const explicitPn = canonicalPhoneJid(obj.phoneNumber || obj.pn || aliases.find(v => v.endsWith('@s.whatsapp.net')));
    const resolvedJid = explicitPn
      || (primary.endsWith('@lid') ? await this.resolvePhoneJid(primary, { groupJid }) : null)
      || primary;
    if (lid && canonicalPhoneJid(resolvedJid)) this.rememberLidPhoneMapping(lid, resolvedJid);
    const pn = canonicalPhoneJid(resolvedJid) || canonicalPhoneJid(this.lidToPhone.get(lid || '') || '');
    const phoneNumber = pn ? jidUser(pn) : null;
    const name = obj.notify || obj.name || obj.verifiedName || obj.pushName
      || [primary, lid, pn, ...aliases].map(a => this.lookupName(a)).find(Boolean)
      || (phoneNumber ? `+${phoneNumber}` : '');
    if (name && name !== `+${phoneNumber}`) {
      for (const a of [primary, lid, pn, ...aliases].filter(Boolean)) this.recordContactName(a, name);
    }
    const isSelf = this.isSelfUser(primary) || (lid ? this.isSelfUser(lid) : false) || (pn ? this.isSelfUser(pn) : false);
    return {
      jid: pn || primary,
      ...(lid ? { lid } : {}),
      ...(phoneNumber ? { phoneNumber } : {}),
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

  async normalizeSocketEvent(eventName, rawPayload) {
    const timestamp = new Date().toISOString();
    const safeEventId = `${eventName}:${Date.now()}:${randomUUID().slice(0, 8)}`;

    if (eventName === 'creds.update') {
      const keys = rawPayload && typeof rawPayload === 'object' ? Object.keys(rawPayload).filter(k => !/key|secret|noise|identity|signed/i.test(k)) : [];
      return {
        eventId: safeEventId,
        event: eventName,
        chatId: null,
        isGroup: false,
        actorJid: null,
        actorNumber: null,
        actorName: '',
        senderJid: null,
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
      return {
        eventId: safeEventId,
        event: eventName,
        chatId: null,
        isGroup: false,
        actorJid: null,
        actorNumber: null,
        actorName: '',
        senderJid: null,
        participants: [],
        action: rawPayload?.connection || (rawPayload?.qr ? 'qr' : 'update'),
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
        event: eventName,
        chatId: null,
        isGroup: false,
        actorJid: null,
        actorNumber: null,
        actorName: '',
        senderJid: null,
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
      const actorResolved = rawAuthor ? await this.resolveEventParticipant(
        { id: rawPayload?.author || rawAuthor, phoneNumber: rawPayload?.authorPn },
        { groupJid: chatId }
      ) : null;
      const participants = [];
      for (const rawItem of Array.isArray(rawPayload?.participants) ? rawPayload.participants : []) {
        const resolved = await this.resolveEventParticipant(rawItem, { groupJid: chatId });
        if (resolved) participants.push(resolved);
      }
      const subject = await this.resolveGroupSubject(chatId);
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
        event: eventName,
        chatId,
        isGroup: Boolean(chatId?.endsWith('@g.us')),
        actorJid: actorResolved?.jid || rawAuthor || null,
        actorNumber: actorResolved?.phoneNumber || null,
        actorName: actorResolved?.name || '',
        senderJid: actorResolved?.jid || participants[0]?.jid || null,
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
        event: eventName,
        chatId,
        isGroup: Boolean(chatId?.endsWith('@g.us')),
        actorJid: author?.jid || requester?.jid || null,
        actorNumber: author?.phoneNumber || requester?.phoneNumber || null,
        actorName: author?.name || requester?.name || '',
        senderJid: requester?.jid || author?.jid || null,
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
      const summary = eventName === 'groups.upsert'
        ? `Joined or discovered group "${subject || chatId || 'group'}" (${first.participants?.length || 0} members)`
        : `Group "${subject || chatId || 'group'}" updated (${changedKeys.join(', ') || 'metadata'})`;
      return {
        eventId: `${eventName}:${chatId || 'multi'}:${changedKeys.join(',') || 'meta'}:${Math.floor(Date.now() / 5000)}`,
        event: eventName,
        chatId,
        isGroup: Boolean(chatId?.endsWith('@g.us')),
        actorJid: actor?.jid || null,
        actorNumber: actor?.phoneNumber || null,
        actorName: actor?.name || '',
        senderJid: actor?.jid || null,
        participants: [],
        action: eventName === 'groups.upsert' ? 'upsert' : (changedKeys[0] || 'update'),
        subject,
        summary,
        timestamp,
        actionable: !fromSelf && Boolean(chatId) && (eventName === 'groups.upsert' || changedKeys.some(k => ['subject', 'desc', 'announce', 'restrict', 'memberAddMode', 'joinApprovalMode'].includes(k))),
        fromSelf,
        data: sanitizeSocketResult(list.length <= 5 ? list : { count: list.length, ids: list.map(g => g?.id).filter(Boolean) })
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
        event: eventName,
        chatId,
        isGroup: Boolean(first.isGroup || chatId?.endsWith('@g.us')),
        actorJid: caller?.jid || null,
        actorNumber: caller?.phoneNumber || null,
        actorName: caller?.name || '',
        senderJid: caller?.jid || null,
        participants: caller ? [caller] : [],
        action: status,
        subject: first.groupJid ? await this.resolveGroupSubject(first.groupJid) : '',
        summary,
        timestamp,
        actionable: !fromSelf && Boolean(chatId) && ['offer', 'timeout'].includes(status),
        fromSelf,
        data: sanitizeSocketResult(calls)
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
        event: eventName,
        chatId,
        isGroup: Boolean(chatId?.endsWith('@g.us')),
        actorJid: reactor?.jid || null,
        actorNumber: reactor?.phoneNumber || null,
        actorName: reactor?.name || '',
        senderJid: reactor?.jid || null,
        participants: reactor ? [reactor] : [],
        action: emoji ? 'react' : 'unreact',
        subject: await this.resolveGroupSubject(chatId),
        summary,
        timestamp,
        actionable: !fromSelf && Boolean(chatId) && Boolean(emoji),
        fromSelf,
        data: sanitizeSocketResult(items)
      };
    }

    if (eventName === 'poll.vote') {
      const items = Array.isArray(rawPayload) ? rawPayload : (rawPayload ? [rawPayload] : []);
      const first = items[0] || {};
      const key = first.pollCreationMessageKey || {};
      const chatId = key.remoteJid || null;
      const voterRaw = first.voter || first.participant || chatId;
      const voter = voterRaw ? await this.resolveEventParticipant({ id: voterRaw }, { groupJid: chatId?.endsWith('@g.us') ? chatId : null }) : null;
      const fromSelf = Boolean(voter?.isSelf);
      return {
        eventId: `poll:${chatId || 'unknown'}:${key.id || 'poll'}:${jidUser(voter?.jid || '') || randomUUID().slice(0, 6)}:${Math.floor(Date.now() / 2000)}`,
        event: eventName,
        chatId,
        isGroup: Boolean(chatId?.endsWith('@g.us')),
        actorJid: voter?.jid || null,
        actorNumber: voter?.phoneNumber || null,
        actorName: voter?.name || '',
        senderJid: voter?.jid || null,
        participants: voter ? [voter] : [],
        action: 'vote',
        subject: await this.resolveGroupSubject(chatId),
        summary: `${voter?.name || 'Someone'} voted on a poll (${Array.isArray(first.selectedOptions) ? first.selectedOptions.length : 0} option(s))`,
        timestamp,
        actionable: !fromSelf && Boolean(chatId),
        fromSelf,
        data: sanitizeSocketResult(items)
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
        const actorRaw = first.participantPn || first.participant || key.participantPn || key.participant || null;
        const actor = actorRaw ? await this.resolveEventParticipant(
          { id: actorRaw, phoneNumber: first.participantPn || key.participantPn },
          { groupJid: chatId?.endsWith('@g.us') ? chatId : null }
        ) : null;
        const participants = [];
        for (const param of parsedParams) {
          if (typeof param === 'string' && !param.includes('@') && !/^\+?\d{7,15}$/.test(param)) continue;
          const resolved = await this.resolveEventParticipant(param, { groupJid: chatId?.endsWith('@g.us') ? chatId : null });
          if (resolved) participants.push(resolved);
        }
        const subject = await this.resolveGroupSubject(chatId);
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
          event: eventName,
          chatId,
          isGroup: Boolean(chatId?.endsWith('@g.us')),
          actorJid: actor?.jid || null,
          actorNumber: actor?.phoneNumber || null,
          actorName: actor?.name || first.pushName || '',
          senderJid: actor?.jid || participants[0]?.jid || null,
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
      return {
        eventId: key.id ? `msg:${chatId || 'chat'}:${key.id}:${type}` : safeEventId,
        event: eventName,
        chatId,
        isGroup: Boolean(chatId?.endsWith('@g.us')),
        actorJid: key.participant || chatId || null,
        actorNumber: null,
        actorName: first.pushName || '',
        senderJid: key.participant || chatId || null,
        participants: [],
        action: type,
        subject: chatId?.endsWith('@g.us') ? await this.resolveGroupSubject(chatId) : '',
        summary: `${type} message batch (${msgs.length} item${msgs.length === 1 ? '' : 's'})`,
        timestamp,
        actionable: false,
        fromSelf: Boolean(key.fromMe),
        data: {
          type,
          count: msgs.length,
          messageIds: msgs.slice(0, 10).map(m => m?.key?.id).filter(Boolean)
        }
      };
    }

    // Generic observational normalization for remaining events (presence.update, message-receipt.update,
    // messages.update, messages.delete, chats.*, contacts.*, lid-mapping.update, blocklist.*, labels.*, settings.update, newsletter.*)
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
    return {
      eventId: safeEventId,
      event: eventName,
      chatId,
      isGroup: Boolean(chatId?.endsWith('@g.us')),
      actorJid: actor?.jid || null,
      actorNumber: actor?.phoneNumber || null,
      actorName: actor?.name || '',
      senderJid: actor?.jid || null,
      participants: actor ? [actor] : [],
      action: String(firstItem?.type || firstItem?.status || eventName.split('.').pop() || 'update'),
      subject: chatId?.endsWith('@g.us') ? await this.resolveGroupSubject(chatId) : '',
      summary: `${eventName}${chatId ? ` (${chatId.endsWith('@g.us') ? 'group' : 'chat'})` : ''}`,
      timestamp,
      actionable: false,
      fromSelf: Boolean(firstItem?.key?.fromMe || actor?.isSelf),
      data: sanitizeSocketResult(Array.isArray(rawPayload) ? rawPayload.slice(0, 10) : rawPayload)
    };
  }

  async handleInboundSocketEvent(eventName, rawPayload) {
    if (!this.onEvent || typeof this.onEvent !== 'function') return null;
    try {
      const normalized = await this.normalizeSocketEvent(eventName, rawPayload);
      if (!normalized) return null;
      await Promise.resolve(this.onEvent(normalized));
      return normalized;
    } catch (error) {
      this.logger?.error?.({ errorCode: error?.code || 'INBOUND_EVENT_HANDLER_FAILED', event: eventName }, 'Inbound socket event handling failed');
      return null;
    }
  }

  async handleConnection({ connection, lastDisconnect, qr }) {
    if (qr && this.pendingPairing && !this.pendingPairing.code && !this.pendingPairing.requesting && this.pendingPairing.phoneNumber) {
      this.pendingPairing.requesting = true;
      try {
        this.pendingPairing.code = await this.sock.requestPairingCode(this.pendingPairing.phoneNumber);
        this.pendingPairing.expiresAt = new Date(Date.now() + 120_000).toISOString();
      } catch (error) {
        this.lastErrorCode = error?.code || 'PAIRING_CODE_REQUEST_FAILED';
        this.status = 'failed';
        this.emitState();
      } finally {
        if (this.pendingPairing) this.pendingPairing.requesting = false;
      }
    }
    if (connection === 'open') {
      this.status = 'paired';
      this.lastErrorCode = null;
      this.reconnectAttempt = 0;
      this.pairingRetries = 0;
      if (this.pendingPairing) this.pendingPairing = null;
      this.appLogger?.gateway?.('WhatsApp gateway connected', { adapter: this.kind, state: 'paired' });
      this.settleConnectionWaiters(null, this.state());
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
      } else {
        this.lastErrorCode = code === DisconnectReason.loggedOut
          ? 'LOGGED_OUT'
          : (netCode && (!code || code === 500 || code === 408) ? `BAILEYS_${netCode}` : `BAILEYS_${code || 'CONNECTION_CLOSED'}`);
      }

      if (this.pendingPairing && !this.authState?.creds?.registered) {
        const fatalForPairing = TERMINAL_CODES.has(code) || code === DisconnectReason.badSession || code === 401 || code === 405;
        if (!this.pendingPairing.code && !fatalForPairing && this.pairingRetries < 2) {
          this.pairingRetries += 1;
          this.status = 'pairing';
          this.scheduleReconnect(isRestartRequired ? 150 : 500);
          this.emitState();
          return;
        }
        this.pendingPairing = null;
        this.status = TERMINAL_CODES.has(code) && code !== DisconnectReason.multideviceMismatch ? 'logged_out' : 'failed';
        this.appLogger?.warn?.('GATEWAY', 'WhatsApp pairing closed before completion', { state: this.status, code: this.lastErrorCode });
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
    this.reconnectTimer = setTimeout(() => { this.reconnectTimer = null; this.connect().catch(() => {}); }, delayMs);
    this.reconnectTimer.unref?.();
  }

  async extractInboundAttachment(rawMessage, unwrapped, mediaKind, { isViewOnce = false } = {}) {
    if (!mediaKind || !unwrapped) return null;
    const mediaObj = unwrapped[`${mediaKind}Message`];
    if (!mediaObj || typeof mediaObj !== 'object') return null;
    const mimetype = String(mediaObj.mimetype || (mediaKind === 'image' ? 'image/jpeg' : mediaKind === 'sticker' ? 'image/webp' : mediaKind === 'audio' ? 'audio/ogg' : mediaKind === 'video' ? 'video/mp4' : 'application/octet-stream'));
    const rawFileName = mediaObj.fileName || `${mediaKind}${extensionForMime(mimetype, '')}`;
    const safeFileName = basename(String(rawFileName)).replace(/[^A-Za-z0-9._-]/g, '_') || `${mediaKind}.bin`;
    const declaredBytes = Number(mediaObj.fileLength || 0);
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
      const buf = await this.mediaDownloader(rawMessage, 'buffer', {}, ctx);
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

  async handleMessages({ messages, type }) {
    if (type !== 'notify') return;
    if (this.pendingContactHydrations.size) await Promise.allSettled([...this.pendingContactHydrations]);
    const botUser = jidUser(this.sock?.user?.id || this.authState?.creds?.me?.id || '');
    const botLid = jidUser(this.sock?.user?.lid || this.authState?.creds?.me?.lid || '');
    for (const message of messages || []) {
      const unwrapped = unwrapMessage(message);
      const isViewOnce = isViewOnceMessage(message, unwrapped);
      const mediaKind = extractMediaKind(unwrapped);
      let text = messageText(message);
      const key = message?.key || {};
      const rawJid = key.remoteJid;
      const alternateJid = key.remoteJidAlt;
      const rawParticipant = key.participant || key.participantLid || null;
      const participantAliases = [key.participantAlt, key.participantPn, key.senderPn, key.senderLid].filter(Boolean);
      const alternateParticipantJid = participantAliases.find(value => canonicalPhoneJid(value)) || participantAliases[0] || null;
      if (rawJid?.endsWith('@lid')) this.rememberLidPhoneMapping(rawJid, alternateJid);
      if (rawParticipant?.endsWith('@lid')) this.rememberLidPhoneMapping(rawParticipant, alternateParticipantJid || key.senderPn || key.participantPn);
      if (key.senderLid?.endsWith('@lid')) this.rememberLidPhoneMapping(key.senderLid, key.senderPn || alternateParticipantJid);
      if (key.participantLid?.endsWith('@lid')) this.rememberLidPhoneMapping(key.participantLid, key.participantPn || alternateParticipantJid);
      const jid = rawJid?.endsWith('@lid')
        ? (canonicalPhoneJid(alternateJid) || await this.resolvePhoneJid(rawJid))
        : rawJid;
      if (message?.key?.id) {
        this.rememberMessageKey(message.key, message, jid || undefined);
      }
      const rawSender = alternateParticipantJid || rawParticipant || alternateJid || jid;
      const senderJid = rawSender?.endsWith('@lid')
        ? await this.resolvePhoneJid(rawSender, { groupJid: jid?.endsWith('@g.us') ? jid : null })
        : (canonicalPhoneJid(rawSender) || rawSender);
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
        message?.key?.fromMe
        || (senderUser && ((botUser && senderUser === botUser) || (botLid && senderUser === botLid)))
        || (participantUser && ((botUser && participantUser === botUser) || (botLid && participantUser === botLid)))
        || (message?.key?.id && this.isSelfMessageId(message.key.id))
      );
      if (!text && !mediaKind && isViewOnce && message?.key?.isViewOnce) {
        text = 'A view-once message arrived, but WhatsApp did not provide its content to this linked device. Ask the sender to resend it normally or pair EMMA as an Android companion.';
      }
      if ((!text && !mediaKind) || !jid || isSelfSender) continue;
      this.antiBan.recordInbound(jid);
      const contextInfo = extractContextInfo(unwrapped);
      const mentionedJids = Array.isArray(contextInfo?.mentionedJid) ? contextInfo.mentionedJid : [];
      const isSelfMention = item => {
        const u = jidUser(item);
        return Boolean(u && ((botUser && u === botUser) || (botLid && u === botLid)));
      };
      const mentionedSelf = mentionedJids.some(isSelfMention);
      const mentionedOther = mentionedJids.some(item => !isSelfMention(item));

      // Translate opaque WhatsApp @<lid/digits> mentions into readable @<Name> tokens for EMMA.
      if (text && mentionedJids.length) {
        if (jid.endsWith('@g.us')) await this.fetchGroupParticipants(jid);
        for (const mJid of mentionedJids) {
          const u = jidUser(mJid);
          if (!u) continue;
          const label = isSelfMention(mJid) ? 'EMMA' : this.lookupName(mJid);
          if (label) {
            text = text.replace(new RegExp(`@${escapeRegex(u)}\\b`, 'g'), `@${label}`);
          }
        }
      }

      const mentionedContacts = [];
      for (const mentionedJid of mentionedJids.slice(0, 30)) {
        if (isSelfMention(mentionedJid)) continue;
        const phoneNumber = await this.resolvePhoneNumber(mentionedJid, { groupJid: jid.endsWith('@g.us') ? jid : null });
        if (!phoneNumber) continue;
        mentionedContacts.push({
          name: this.lookupName(mentionedJid) || this.lookupName(`${phoneNumber}@s.whatsapp.net`) || '',
          phoneNumber,
          user: jidUser(mentionedJid) || ''
        });
      }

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
      const downloadedAttachment = ['image', 'sticker', 'video', 'audio', 'document'].includes(mediaKind)
        ? await this.extractInboundAttachment(message, unwrapped, mediaKind, { isViewOnce })
        : null;
      const attachments = downloadedAttachment ? [downloadedAttachment] : [];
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
        const quotedMediaKind = extractMediaKind(quotedUnwrapped);
        if (['image', 'sticker', 'video', 'audio', 'document'].includes(quotedMediaKind)) {
          const quotedAttachment = await this.extractInboundAttachment(
            quotedMsgContainer,
            quotedUnwrapped,
            quotedMediaKind,
            { isViewOnce: isViewOnceMessage(quotedMsgContainer, quotedUnwrapped) }
          );
          if (quotedAttachment) {
            quotedAttachment.fromQuotedMessage = true;
            if (quotedMessageId) quotedAttachment.sourceMessageId = quotedMessageId;
            attachments.push(quotedAttachment);
          }
        }
      }
      const payload = { messageId: message.key.id || randomUUID(), chatId: jid, senderJid, text, timestamp: message.messageTimestamp || Math.floor(Date.now() / 1000), rawType: type };
      Object.defineProperty(payload, 'meta', {
        value: {
          pushName,
          senderLid: rawParticipant?.endsWith('@lid') ? rawParticipant : (rawJid?.endsWith('@lid') ? rawJid : null),
          quotedMessageId,
          quotedText: quotedText ? String(quotedText).slice(0, 500) : '',
          quotedSenderName,
          mentionedSelf,
          mentionedOther,
          mentionedJids,
          mentionedContacts,
          repliedToSelf,
          mediaKind,
          isViewOnce,
          fileName: fileName || attachments[0]?.fileName || '',
          attachments,
          isMediaOnly: Boolean(!text && mediaKind),
          fromSelf: false,
          botNumber: botUser || null,
          botLid: botLid || null
        },
        enumerable: false
      });
      Promise.resolve(this.onMessage?.(payload)).catch(error => this.logger?.error?.({ errorCode: error?.code || 'INBOUND_HANDLER_FAILED' }, 'Inbound message handling failed'));
    }
  }

  async startFreshPairing({ phoneNumber = '' } = {}) {
    if (!phoneNumber || !/^\d{8,15}$/.test(phoneNumber)) throw Object.assign(new Error('Enter a phone number with country code and digits only.'), { code: 'PHONE_NUMBER_INVALID' });
    if (this.status === 'paired' || this.authState?.creds?.registered) throw Object.assign(new Error('A registered session already exists.'), { code: 'PAIRING_STATE_CONFLICT' });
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
    this.pendingPairing = { phoneNumber, code: null, requesting: false, expiresAt: new Date(Date.now() + 120_000).toISOString(), mode: 'baileys' };
    await this.connect();
    const deadline = Date.now() + 30_000;
    while (this.pendingPairing && !this.pendingPairing.code && !this.stopped && !['failed', 'logged_out'].includes(this.status) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    if (!this.pendingPairing?.code) {
      const code = this.lastErrorCode || (this.status === 'failed' || this.status === 'logged_out' ? 'PAIRING_CODE_REQUEST_FAILED' : 'PAIRING_CODE_TIMEOUT');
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
      throw Object.assign(new Error(code === 'PAIRING_CODE_TIMEOUT' ? 'Baileys did not provide a pairing code in time.' : `WhatsApp pairing failed (${code}).`), { code, retryable });
    }
    return { code: this.pendingPairing.code, expiresAt: this.pendingPairing.expiresAt, mode: 'baileys' };
  }

  pendingPairingState() { return this.pendingPairing && Date.parse(this.pendingPairing.expiresAt) > Date.now() ? { code: this.pendingPairing.code, expiresAt: this.pendingPairing.expiresAt, mode: this.kind } : null; }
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
  async sendTyping(jid, state) { if (!this.sock || this.status !== 'paired') throw Object.assign(new Error('Baileys session is not connected.'), { code: 'SESSION_NOT_PAIRED' }); if (!['composing', 'paused'].includes(state)) throw Object.assign(new Error('Unsupported typing state.'), { code: 'PRESENCE_STATE_INVALID' }); await this.sock.sendPresenceUpdate(state, jid); }
  antiBanStatus() {
    return {
      ...this.antiBan.status(),
      cachedGroupMetadataCount: this.groupMetadataCache.size
    };
  }
  async sendText(jid, text, { mentions = [], quotedMessageId = null, fromMe = false, participant = undefined, typing = true } = {}) {
    if (!this.sock || this.status !== 'paired') throw Object.assign(new Error('Baileys session is not connected.'), { code: 'SESSION_NOT_PAIRED' });
    const guarded = guardOutboundText(scrubRawWhatsAppIds(String(text || '')));
    if (!guarded.ok) {
      throw Object.assign(new Error(`Blocked outbound internal/leaked content (${guarded.reason}).`), { code: 'OUTBOUND_LEAK_BLOCKED', details: { reason: guarded.reason } });
    }
    if (typeof jid === 'string' && jid.endsWith('@g.us') && !this.groupParticipants.has(jid) && ((Array.isArray(mentions) && mentions.length) || /@\S/.test(guarded.text))) {
      await this.fetchGroupParticipants(jid);
    }
    const resolved = this.resolveMentions(jid, guarded.text, mentions);
    const content = resolved.mentions.length ? { text: resolved.wireText, mentions: resolved.mentions } : { text: resolved.wireText };
    const options = {};
    if (quotedMessageId) {
      const quotedRecord = this.resolveMessageRecord({ jid, messageId: quotedMessageId, fromMe, participant });
      options.quoted = quotedRecord.message ? quotedRecord.message : { key: quotedRecord.key };
    }
    const result = await this.antiBan.schedule(
      {
        chatId: jid,
        kind: 'message',
        text: resolved.wireText,
        typing: typing !== false,
        sendPresence: (state, targetJid) => this.sendTyping(targetJid, state)
      },
      async () => withOperationTimeout(() => (Object.keys(options).length
        ? this.sock.sendMessage(jid, content, options)
        : this.sock.sendMessage(jid, content)))
    );
    if (result?.key?.id) this.rememberMessageKey({ ...result.key, fromMe: true }, result, jid);
    this.appLogger?.waOut?.('Sent WhatsApp text', {
      chat: jid,
      quoted: quotedMessageId || undefined,
      mentions: resolved.mentions.length || undefined,
      messageId: result?.key?.id || undefined
    }, resolved.wireText);
    return { messageId: result?.key?.id || null, accepted: true };
  }
  capabilities() {
    const safeLiveMethods = new Set();
    for (let current = this.sock; current && current !== Object.prototype; current = Object.getPrototypeOf(current)) {
      for (const name of Object.getOwnPropertyNames(current)) {
        if (!SAFE_BAILEYS_SOCKET_METHODS.has(name)) continue;
        try { if (typeof this.sock[name] === 'function') safeLiveMethods.add(name); } catch {}
      }
    }
    return [...new Set([
      ...STORE_WHATSAPP_OPERATIONS,
      ...GATEWAY_CONVENIENCE_OPERATIONS,
      ...safeLiveMethods
    ])].sort();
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
    const items = [];
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const fullPath = join(this.mediaDir, entry.name);
      const info = await stat(fullPath).catch(() => null);
      if (!info?.isFile()) continue;
      const cleanName = entry.name.replace(/^\d{10,}-[a-f0-9]{6,}-/i, '') || entry.name;
      const descriptor = inferMediaDescriptor(fullPath);
      if (kindFilter && descriptor.mediaType !== kindFilter) continue;
      if (needle && !cleanName.toLowerCase().includes(needle) && !entry.name.toLowerCase().includes(needle) && !descriptor.mimetype.toLowerCase().includes(needle)) continue;
      items.push({
        fileName: cleanName,
        storedName: entry.name,
        kind: descriptor.mediaType,
        mimetype: descriptor.mimetype,
        bytes: info.size,
        path: fullPath,
        downloaded: true,
        mtimeMs: info.mtimeMs,
        createdAt: new Date(info.mtimeMs).toISOString()
      });
    }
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
        if (['image', 'sticker', 'video', 'audio', 'document'].includes(mediaKind)) {
          const att = await this.extractInboundAttachment(cached.message, unwrapped, mediaKind, {
            isViewOnce: isViewOnceMessage(cached.message, unwrapped)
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

  async executeOperation({ operation, jid, text, mediaType, kind, path, caption = '', filename, fileName, mimetype, ptt = false, gifPlayback = false, asDocument = false, mentions = [], numbers, participantAction, socketArgs = [], query, limit, messageId, messageIds, quotedMessageId, emoji, fromMe = false, participant, groupAction, subject, description, setting, duration, question, options, values, selectableCount, latitude, longitude, name, address, state } = {}) {
    if (!this.sock || this.status !== 'paired') throw Object.assign(new Error('Baileys session is not connected.'), { code: 'SESSION_NOT_PAIRED' });
    const op = typeof operation === 'string' ? operation.trim() : '';
    const requireJid = () => { if (typeof jid !== 'string' || !jid.includes('@')) throw Object.assign(new Error('A WhatsApp JID is required.'), { code: 'WHATSAPP_JID_INVALID' }); return jid; };
    if (op === 'discover') return this.capabilities();
    if (op === 'list_media') return this.listInboundMedia({ jid, kind: kind || mediaType, query, limit });
    if (op === 'pull_media') return this.pullInboundMedia({ jid, messageId, quotedMessageId, kind: kind || mediaType, query });
    if (op === 'send_text') return this.sendText(requireJid(), String(text || ''), { mentions, quotedMessageId, fromMe, participant });
    if (op === 'send_media' || op === 'send_file') {
      requireJid();
      if (typeof path !== 'string' || !path.trim()) throw Object.assign(new Error('A media or file path is required.'), { code: 'WHATSAPP_MEDIA_PATH_INVALID' });
      const info = await stat(path).catch(() => null);
      if (!info?.isFile()) throw Object.assign(new Error(`File not found at path: ${path}`), { code: 'WHATSAPP_MEDIA_PATH_INVALID' });
      const descriptor = inferMediaDescriptor(path, mediaType, Boolean(asDocument) || operation === 'send_file' && !mediaType && !IMAGE_EXTENSIONS.has(extname(path).toLowerCase()) && !VIDEO_EXTENSIONS.has(extname(path).toLowerCase()) && !AUDIO_EXTENSIONS.has(extname(path).toLowerCase()));
      const effectiveType = descriptor.mediaType;
      const effectiveName = filename || fileName || descriptor.fileName;
      const effectiveMime = mimetype || descriptor.mimetype;
      const data = await readFile(path);
      const content = { [effectiveType]: data };
      if (caption) {
        const guardedCaption = guardOutboundText(scrubRawWhatsAppIds(String(caption)));
        if (!guardedCaption.ok) {
          throw Object.assign(new Error(`Blocked outbound internal/leaked caption (${guardedCaption.reason}).`), { code: 'OUTBOUND_LEAK_BLOCKED', details: { reason: guardedCaption.reason } });
        }
        if (jid.endsWith('@g.us') && !this.groupParticipants.has(jid) && ((Array.isArray(mentions) && mentions.length) || /@\S/.test(guardedCaption.text))) {
          await this.fetchGroupParticipants(jid);
        }
        const resolved = this.resolveMentions(jid, guardedCaption.text, mentions);
        content.caption = resolved.wireText;
        if (resolved.mentions.length) content.mentions = resolved.mentions;
      } else if (Array.isArray(mentions) && mentions.length) {
        const resolved = this.resolveMentions(jid, '', mentions);
        if (resolved.mentions.length) content.mentions = resolved.mentions;
      }
      if (effectiveType === 'document') {
        content.fileName = effectiveName;
        content.mimetype = effectiveMime;
      } else if (mimetype || descriptor.mimetype) {
        content.mimetype = effectiveMime;
      }
      if (effectiveType === 'audio') content.ptt = Boolean(ptt);
      if (effectiveType === 'video' && (gifPlayback || descriptor.isGif)) content.gifPlayback = true;
      const sendOptions = {};
      if (quotedMessageId) {
        const quotedRecord = this.resolveMessageRecord({ jid, messageId: quotedMessageId, fromMe, participant });
        sendOptions.quoted = quotedRecord.message ? quotedRecord.message : { key: quotedRecord.key };
      }
      const sent = await this.antiBan.schedule(
        { chatId: jid, kind: 'message', text: content.caption || '', typing: false },
        async () => withOperationTimeout(() => (Object.keys(sendOptions).length
          ? this.sock.sendMessage(jid, content, sendOptions)
          : this.sock.sendMessage(jid, content)))
      );
      if (sent?.key?.id) this.rememberMessageKey({ ...sent.key, fromMe: true }, sent, jid);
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
      const record = this.resolveMessageRecord({ jid, messageId, fromMe, participant });
      const reactionText = String(emoji ?? '');
      const sent = await this.antiBan.schedule(
        { chatId: jid, kind: 'control' },
        async () => this.sock.sendMessage(jid, { react: { text: reactionText, key: record.key } })
      );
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
      return { messageId: sent?.key?.id || record.key.id, editedMessageId: record.key.id, accepted: true };
    }
    if (op === 'delete_message') {
      requireJid();
      const record = this.resolveMessageRecord({ jid, messageId, fromMe, participant });
      const sent = await this.antiBan.schedule(
        { chatId: jid, kind: 'control' },
        async () => this.sock.sendMessage(jid, { delete: record.key })
      );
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
      return { jid, count: keys.length, messageIds: keys.map(k => k.id), accepted: true };
    }
    if (op === 'send_poll') {
      requireJid();
      const pollTitle = String(question || name || text || '').trim();
      const guardedTitle = guardOutboundText(pollTitle);
      if (!guardedTitle.ok) {
        throw Object.assign(new Error(`Blocked outbound internal/leaked poll (${guardedTitle.reason}).`), { code: 'OUTBOUND_LEAK_BLOCKED', details: { reason: guardedTitle.reason } });
      }
      const pollValues = (Array.isArray(options) ? options : (Array.isArray(values) ? values : []))
        .map(item => String(item || '').trim())
        .filter(Boolean);
      if (pollValues.length < 2) {
        throw Object.assign(new Error('Provide at least two poll options.'), { code: 'WHATSAPP_POLL_OPTIONS_INVALID' });
      }
      const count = Number.isInteger(selectableCount) && selectableCount >= 1
        ? Math.min(selectableCount, pollValues.length)
        : 1;
      const sent = await this.antiBan.schedule(
        { chatId: jid, kind: 'message', typing: false },
        async () => this.sock.sendMessage(jid, { poll: { name: guardedTitle.text, values: pollValues, selectableCount: count } })
      );
      if (sent?.key?.id) this.rememberMessageKey({ ...sent.key, fromMe: true }, sent, jid);
      return { messageId: sent?.key?.id || null, accepted: true };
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
      return { messageId: sent?.key?.id || null, accepted: true };
    }
    if (op === 'send_presence') {
      const targetJid = typeof jid === 'string' && jid.includes('@') ? jid : undefined;
      const presenceState = String(state || 'composing').trim().toLowerCase();
      if (!['available', 'unavailable', 'composing', 'recording', 'paused'].includes(presenceState)) {
        throw Object.assign(new Error('Unsupported presence state.'), { code: 'PRESENCE_STATE_INVALID' });
      }
      await this.sock.sendPresenceUpdate(presenceState, targetJid);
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
    if (op === 'profile_picture') return { url: await this.sock.profilePictureUrl(requireJid(), 'image').catch(() => null) };
    if (op === 'group_participants') {
      requireJid();
      if (!Array.isArray(numbers) || !numbers.length) throw Object.assign(new Error('Provide participant phone numbers.'), { code: 'WHATSAPP_CONTACTS_REQUIRED' });
      if (!['add', 'remove', 'promote', 'demote'].includes(participantAction)) throw Object.assign(new Error('Unsupported participant action.'), { code: 'WHATSAPP_GROUP_ACTION_INVALID' });
      return this.antiBan.schedule(
        { chatId: jid, kind: 'control' },
        async () => this.sock.groupParticipantsUpdate(jid, numbers.map(value => String(value).replace(/\D/g, '')), participantAction)
      );
    }
    if (op === 'group_update') {
      requireJid();
      const act = String(groupAction || '').trim().toLowerCase();
      if (act === 'subject') {
        await this.antiBan.schedule({ chatId: jid, kind: 'control' }, async () => this.sock.groupUpdateSubject(jid, String(subject ?? text ?? '')));
        return { jid, action: 'subject', accepted: true };
      }
      if (act === 'description') {
        await this.antiBan.schedule({ chatId: jid, kind: 'control' }, async () => this.sock.groupUpdateDescription(jid, String(description ?? text ?? '')));
        return { jid, action: 'description', accepted: true };
      }
      if (act === 'setting') {
        if (!['announcement', 'not_announcement', 'locked', 'unlocked'].includes(setting)) {
          throw Object.assign(new Error('Unsupported group setting.'), { code: 'WHATSAPP_GROUP_ACTION_INVALID' });
        }
        await this.antiBan.schedule({ chatId: jid, kind: 'control' }, async () => this.sock.groupSettingUpdate(jid, setting));
        return { jid, action: 'setting', setting, accepted: true };
      }
      if (act === 'invite_code') {
        return { jid, action: 'invite_code', code: await this.sock.groupInviteCode(jid) };
      }
      if (act === 'revoke_invite') {
        return { jid, action: 'revoke_invite', code: await this.antiBan.schedule({ chatId: jid, kind: 'control' }, async () => this.sock.groupRevokeInvite(jid)) };
      }
      if (act === 'leave') {
        await this.antiBan.schedule({ chatId: jid, kind: 'control' }, async () => this.sock.groupLeave(jid));
        return { jid, action: 'leave', accepted: true };
      }
      if (act === 'ephemeral') {
        const seconds = Number.isFinite(Number(duration)) ? Number(duration) : 0;
        await this.antiBan.schedule({ chatId: jid, kind: 'control' }, async () => this.sock.groupToggleEphemeral(jid, seconds));
        return { jid, action: 'ephemeral', duration: seconds, accepted: true };
      }
      throw Object.assign(new Error('Unsupported group_update action.'), { code: 'WHATSAPP_GROUP_ACTION_INVALID' });
    }
    if (op === 'block_contact' || op === 'unblock_contact') {
      requireJid();
      const action = op === 'block_contact' ? 'block' : 'unblock';
      await this.antiBan.schedule({ chatId: jid, kind: 'control' }, async () => this.sock.updateBlockStatus(jid, action));
      return { jid, status: action === 'block' ? 'blocked' : 'unblocked', accepted: true };
    }
    if (op && SAFE_BAILEYS_SOCKET_METHODS.has(op) && typeof this.sock[op] === 'function') {
      if (!Array.isArray(socketArgs)) throw Object.assign(new Error('socketArgs must be an array.'), { code: 'WHATSAPP_SOCKET_ARGUMENTS_INVALID' });
      const parsedArgs = socketArgs.map(arg => {
        if (typeof arg !== 'string') return arg;
        const trimmed = arg.trim();
        if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
          try { return JSON.parse(trimmed); } catch {}
        }
        return arg;
      });
      const mutatingSocketOp = !READ_ONLY_SAFE_SOCKET_METHODS.has(op);
      if (mutatingSocketOp && ['sendMessage', 'relayMessage'].includes(op)) {
        const rawTarget = parsedArgs[0];
        const validTarget = typeof rawTarget === 'string' && (
          canonicalPhoneJid(rawTarget)
          || /^[0-9]+(?:-[0-9]+)?@g\.us$/i.test(rawTarget.trim())
          || /^[0-9]+@(?:lid|broadcast|newsletter)$/i.test(rawTarget.trim())
        );
        if (!validTarget) throw Object.assign(new Error('A validated WhatsApp target JID is required for this operation.'), { code: 'WHATSAPP_JID_INVALID' });
        if (canonicalPhoneJid(rawTarget)) parsedArgs[0] = canonicalPhoneJid(rawTarget);
      }
      if (op === 'sendMessage' && parsedArgs[1] && typeof parsedArgs[1] === 'object') {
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
      if (READ_ONLY_SAFE_SOCKET_METHODS.has(op)) {
        result = await this.sock[op](...parsedArgs);
      } else {
        const targetJid = typeof parsedArgs[0] === 'string' && parsedArgs[0].includes('@') ? parsedArgs[0] : '_global';
        const msgObj = op === 'sendMessage' && parsedArgs[1] && typeof parsedArgs[1] === 'object' ? parsedArgs[1] : null;
        const isMutationControl = Boolean(msgObj && (msgObj.react || msgObj.edit || msgObj.delete));
        const isTextReply = Boolean(
          op === 'sendMessage'
          && targetJid !== '_global'
          && msgObj
          && typeof msgObj.text === 'string'
          && msgObj.text.trim().length > 0
          && !isMutationControl
          && !msgObj.poll
        );
        const kind = (op === 'sendMessage' || op === 'relayMessage') && !isMutationControl ? 'message' : 'control';
        result = await this.antiBan.schedule(
          {
            chatId: targetJid,
            kind,
            text: isTextReply ? msgObj.text : (typeof msgObj?.caption === 'string' ? msgObj.caption : ''),
            typing: isTextReply,
            sendPresence: isTextReply ? (presenceState, chat) => this.sendTyping(chat, presenceState) : null
          },
          async () => withOperationTimeout(() => this.sock[op](...parsedArgs))
        );
      }
      if (result?.key?.id && !READ_ONLY_SAFE_SOCKET_METHODS.has(op)) {
        this.rememberMessageKey({ ...result.key, fromMe: true }, result, typeof parsedArgs[0] === 'string' ? parsedArgs[0] : undefined);
      }
      return sanitizeSocketResult(result);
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
    this.status = this.authState?.creds?.registered ? 'reconnecting' : 'unpaired';
  }
  async disconnect() {
    this.stopped = true;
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
    this.readMessageIds.clear();
    this.recentEventKeys.clear();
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
      this.readMessageIds.clear();
      this.recentEventKeys.clear();
      this.status = 'unpaired';
      this.lastErrorCode = null;
      this.emitState();
    } else {
      await rm(targetDir, { recursive: true, force: true });
    }

    return this.listSessions();
  }
}
