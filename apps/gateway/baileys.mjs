import { mkdir, chmod, rm, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import makeWASocket, { DisconnectReason, useMultiFileAuthState } from 'plogme';

const TERMINAL_CODES = new Set([DisconnectReason.loggedOut, DisconnectReason.connectionReplaced, DisconnectReason.forbidden, DisconnectReason.multideviceMismatch]);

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
function extractContextInfo(content) {
  return content?.extendedTextMessage?.contextInfo
    || content?.imageMessage?.contextInfo
    || content?.videoMessage?.contextInfo
    || content?.documentMessage?.contextInfo
    || null;
}
function messageText(message) {
  const content = unwrapMessage(message);
  return content?.conversation
    || content?.extendedTextMessage?.text
    || content?.imageMessage?.caption
    || content?.videoMessage?.caption
    || content?.documentMessage?.caption
    || content?.buttonsResponseMessage?.selectedDisplayText
    || content?.listResponseMessage?.title
    || content?.templateButtonReplyMessage?.selectedDisplayText
    || '';
}
function jidUser(jid) {
  if (typeof jid !== 'string') return '';
  return jid.split('@')[0].split(':')[0];
}
export function typingDelayMs(text) { return Math.min(5000, Math.max(600, [...String(text || '')].length * 18)); }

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
  constructor({ home, onMessage = null, onState = null, logger = undefined, socketFactory = makeWASocket, authStateLoader = useMultiFileAuthState } = {}) {
    this.kind = 'baileys'; this.liveIntegration = true; this.home = resolve(home); this.authDir = resolve(this.home, 'auth', 'baileys'); this.onMessage = onMessage; this.onState = onState; this.logger = logger; this.socketFactory = socketFactory; this.authStateLoader = authStateLoader; this.sock = null; this.authState = null; this.saveCreds = null; this.status = 'unpaired'; this.lastErrorCode = null; this.pendingPairing = null; this.connecting = null; this.reconnectTimer = null; this.reconnectAttempt = 0; this.lidToPhone = new Map(); this.connectionWaiters = new Set(); this.stopped = false;
  }

  async initialize() {
    await mkdir(this.authDir, { recursive: true, mode: 0o700 }); await chmod(this.authDir, 0o700).catch(() => {});
    const auth = await this.authStateLoader(this.authDir); this.authState = auth.state; this.saveCreds = auth.saveCreds;
    if (this.authState.creds.registered) await this.connect(); else this.status = 'unpaired'; this.onState?.(this.state());
    return this.state();
  }

  state() { return { state: this.status, adapter: this.kind, liveIntegration: true, registered: Boolean(this.authState?.creds?.registered), lastErrorCode: this.lastErrorCode }; }
  emitState() { this.onState?.(this.state()); }

  rememberContacts(contacts = []) {
    for (const contact of contacts || []) {
      const lid = typeof contact?.lid === 'string' && contact.lid.endsWith('@lid') ? contact.lid : (typeof contact?.id === 'string' && contact.id.endsWith('@lid') ? contact.id : null);
      const pn = typeof contact?.phoneNumber === 'string' ? contact.phoneNumber : (typeof contact?.id === 'string' && contact.id.endsWith('@s.whatsapp.net') ? contact.id : null);
      if (lid && pn) this.lidToPhone.set(lid, pn.includes('@') ? pn : `${pn}@s.whatsapp.net`);
    }
  }

  async connect() {
    if (this.stopped) return this.state(); if (this.connecting) return this.connecting;
    this.connecting = (async () => {
      const previous = this.sock;
      const sock = this.socketFactory({ auth: this.authState, markOnlineOnConnect: false, syncFullHistory: false, printQRInTerminal: false, ...(this.logger ? { logger: this.logger } : {}) });
      this.sock = sock;
      if (previous && previous !== sock) { try { previous.end?.(); } catch {} }
      sock.ev.on('creds.update', (...args) => { if (sock === this.sock) this.saveCreds?.(...args); });
      sock.ev.on('contacts.upsert', contacts => { if (sock === this.sock) this.rememberContacts(contacts); });
      sock.ev.on('contacts.update', contacts => { if (sock === this.sock) this.rememberContacts(contacts); });
      sock.ev.on('connection.update', update => { if (sock === this.sock) this.handleConnection(update); });
      sock.ev.on('messages.upsert', event => { if (sock === this.sock) this.handleMessages(event); });
      this.status = 'reconnecting';
      return this.state();
    })().finally(() => { this.connecting = null; });
    return this.connecting;
  }

  async handleConnection({ connection, lastDisconnect, qr }) {
    if (qr && this.pendingPairing && !this.pendingPairing.code && this.pendingPairing.phoneNumber) {
      try { this.pendingPairing.code = await this.sock.requestPairingCode(this.pendingPairing.phoneNumber); this.pendingPairing.expiresAt = new Date(Date.now() + 120_000).toISOString(); } catch (error) { this.lastErrorCode = 'PAIRING_CODE_REQUEST_FAILED'; this.status = 'failed'; }
    }
    if (connection === 'open') { this.status = 'paired'; this.lastErrorCode = null; this.reconnectAttempt = 0; if (this.pendingPairing) this.pendingPairing = null; this.settleConnectionWaiters(null, this.state()); }
    if (connection === 'close') {
      if (this.stopped) { this.status = this.authState?.creds?.registered ? 'reconnecting' : 'unpaired'; this.emitState(); return; }
      const code = statusCode(lastDisconnect?.error);
      this.lastErrorCode = code === DisconnectReason.loggedOut ? 'LOGGED_OUT' : `BAILEYS_${code || 'CONNECTION_CLOSED'}`;
      if (TERMINAL_CODES.has(code)) {
        this.status = code === DisconnectReason.multideviceMismatch ? 'failed' : 'logged_out';
      } else {
        this.status = 'reconnecting';
        if (!this.stopped) this.scheduleReconnect();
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

  scheduleReconnect() {
    clearTimeout(this.reconnectTimer);
    const delayMs = Math.min(15_000, 1000 * (2 ** Math.min(4, this.reconnectAttempt)));
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => { this.reconnectTimer = null; this.connect().catch(() => {}); }, delayMs);
    this.reconnectTimer.unref?.();
  }

  async handleMessages({ messages, type }) {
    if (type !== 'notify') return;
    const botUser = jidUser(this.sock?.user?.id || this.authState?.creds?.me?.id || '');
    const botLid = jidUser(this.sock?.user?.lid || this.authState?.creds?.me?.lid || '');
    for (const message of messages || []) {
      const text = messageText(message);
      const rawJid = message?.key?.remoteJid;
      const alternateJid = message?.key?.remoteJidAlt;
      if (rawJid?.endsWith('@lid') && alternateJid) this.lidToPhone.set(rawJid, alternateJid);
      if (message?.key?.participant?.endsWith('@lid') && message?.key?.participantPn) this.lidToPhone.set(message.key.participant, message.key.participantPn);
      const jid = rawJid?.endsWith('@lid') ? (alternateJid || this.lidToPhone.get(rawJid) || rawJid) : rawJid;
      const rawSender = message?.key?.participantPn || message?.key?.participant || alternateJid || jid;
      const senderJid = rawSender?.endsWith('@lid') ? (this.lidToPhone.get(rawSender) || rawSender) : rawSender;
      if (!text || !jid || message?.key?.fromMe) continue;
      const unwrapped = unwrapMessage(message);
      const contextInfo = extractContextInfo(unwrapped);
      const mentionedJids = Array.isArray(contextInfo?.mentionedJid) ? contextInfo.mentionedJid : [];
      const mentionedSelf = Boolean((botUser || botLid) && mentionedJids.some(item => { const u = jidUser(item); return (botUser && u === botUser) || (botLid && u === botLid); }));
      const quotedParticipant = jidUser(contextInfo?.participant || '');
      const repliedToSelf = Boolean(quotedParticipant && ((botUser && quotedParticipant === botUser) || (botLid && quotedParticipant === botLid)));
      const quotedText = contextInfo?.quotedMessage ? messageText({ message: contextInfo.quotedMessage }) : '';
      const payload = { messageId: message.key.id || randomUUID(), chatId: jid, senderJid, text, timestamp: message.messageTimestamp || Math.floor(Date.now() / 1000), rawType: type };
      Object.defineProperty(payload, 'meta', {
        value: {
          pushName: typeof message?.pushName === 'string' ? message.pushName.trim() : '',
          senderLid: message?.key?.participant?.endsWith('@lid') ? message.key.participant : (rawJid?.endsWith('@lid') ? rawJid : null),
          quotedText: quotedText ? String(quotedText).slice(0, 500) : '',
          mentionedSelf,
          repliedToSelf,
          botNumber: botUser || null
        },
        enumerable: false
      });
      Promise.resolve(this.onMessage?.(payload)).catch(error => this.logger?.error?.({ errorCode: error?.code || 'INBOUND_HANDLER_FAILED' }, 'Inbound message handling failed'));
    }
  }

  async startFreshPairing({ phoneNumber = '' } = {}) {
    if (!phoneNumber || !/^\d{8,15}$/.test(phoneNumber)) throw Object.assign(new Error('Enter a phone number with country code and digits only.'), { code: 'PHONE_NUMBER_INVALID' });
    if (this.status === 'paired' || this.authState?.creds?.registered) throw Object.assign(new Error('A registered session already exists.'), { code: 'PAIRING_STATE_CONFLICT' });
    this.stopped = false; this.pendingPairing = { phoneNumber, code: null, expiresAt: new Date(Date.now() + 120_000).toISOString(), mode: 'baileys' }; await this.connect();
    const deadline = Date.now() + 30_000; while (!this.pendingPairing.code && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 100));
    if (!this.pendingPairing.code) throw Object.assign(new Error('Baileys did not provide a pairing code in time.'), { code: 'PAIRING_CODE_TIMEOUT', retryable: true });
    return { code: this.pendingPairing.code, expiresAt: this.pendingPairing.expiresAt, mode: 'baileys' };
  }

  pendingPairingState() { return this.pendingPairing && Date.parse(this.pendingPairing.expiresAt) > Date.now() ? { code: this.pendingPairing.code, expiresAt: this.pendingPairing.expiresAt, mode: this.kind } : null; }
  async completePairing() { return { sessionHint: 'Waiting for the phone to confirm the Baileys pairing code.' }; }
  async reconnect() { this.stopped = false; await this.connect(); await this.waitForConnection(); return { sessionHint: 'WhatsApp session reconnected.' }; }
  async sendTyping(jid, state) { if (!this.sock || this.status !== 'paired') throw Object.assign(new Error('Baileys session is not connected.'), { code: 'SESSION_NOT_PAIRED' }); if (!['composing', 'paused'].includes(state)) throw Object.assign(new Error('Unsupported typing state.'), { code: 'PRESENCE_STATE_INVALID' }); await this.sock.sendPresenceUpdate(state, jid); }
  async sendText(jid, text) { if (!this.sock || this.status !== 'paired') throw Object.assign(new Error('Baileys session is not connected.'), { code: 'SESSION_NOT_PAIRED' }); const result = await this.sock.sendMessage(jid, { text }); return { messageId: result?.key?.id || null, accepted: true }; }
  capabilities() {
    const names = new Set();
    for (let current = this.sock; current && current !== Object.prototype; current = Object.getPrototypeOf(current)) {
      for (const name of Object.getOwnPropertyNames(current)) {
        if (name === 'constructor') continue;
        try { if (typeof this.sock[name] === 'function') names.add(name); } catch {}
      }
    }
    return [...new Set(['discover', 'send_text', 'send_media', ...names])].sort();
  }

  normalizeName(value) { return String(value || '').toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, ' ').trim(); }

  // One cached, retried fetch of every group: WhatsApp rate-limits this call, and the agent used to repeat it for each question.
  async fetchGroups({ fresh = false } = {}) {
    if (!fresh && this.groupCache && Date.now() - this.groupCache.at < 60_000) return this.groupCache.groups;
    let groups;
    try { groups = await this.sock.groupFetchAllParticipating(); }
    catch (error) {
      if (!/rate-overlimit|too many/i.test(String(error?.message))) throw error;
      await new Promise(resolve => setTimeout(resolve, 1500));
      groups = await this.sock.groupFetchAllParticipating();
    }
    const list = Object.values(groups || {}).map(group => ({ id: group.id, subject: group.subject || '', size: group.participants?.length || 0 }));
    this.groupCache = { at: Date.now(), groups: list };
    return list;
  }

  async executeOperation({ operation, jid, text, mediaType, path, caption = '', filename, mimetype, numbers, participantAction, socketArgs = [], query, limit } = {}) {
    if (!this.sock || this.status !== 'paired') throw Object.assign(new Error('Baileys session is not connected.'), { code: 'SESSION_NOT_PAIRED' });
    const requireJid = () => { if (typeof jid !== 'string' || !jid.includes('@')) throw Object.assign(new Error('A WhatsApp JID is required.'), { code: 'WHATSAPP_JID_INVALID' }); return jid; };
    if (operation === 'discover') return this.capabilities();
    if (operation === 'send_text') return this.sendText(requireJid(), String(text || ''));
    if (operation === 'send_media') {
      requireJid();
      if (!['image', 'video', 'audio', 'document', 'sticker'].includes(mediaType)) throw Object.assign(new Error('Unsupported media type.'), { code: 'WHATSAPP_MEDIA_TYPE_INVALID' });
      if (typeof path !== 'string' || !path) throw Object.assign(new Error('A media file path is required.'), { code: 'WHATSAPP_MEDIA_PATH_INVALID' });
      const content = { [mediaType]: await readFile(path) };
      if (caption) content.caption = caption;
      if (filename) content.fileName = filename;
      if (mimetype) content.mimetype = mimetype;
      if (mediaType === 'audio') content.ptt = false;
      const sent = await this.sock.sendMessage(jid, content);
      return { messageId: sent?.key?.id || null, accepted: true, mediaType };
    }
    if (operation === 'group_metadata') {
      const meta = await this.sock.groupMetadata(requireJid());
      const participants = (meta?.participants || []).map(participant => ({ id: participant.id, admin: participant.admin || null }));
      return { id: meta?.id, subject: meta?.subject, description: meta?.desc || null, owner: meta?.owner || null, size: participants.length, announceOnly: Boolean(meta?.announce), participants: participants.slice(0, 50), participantsTruncated: participants.length > 50 };
    }
    if (operation === 'list_groups') {
      const all = await this.fetchGroups();
      const needle = this.normalizeName(query);
      const filtered = needle ? all.filter(group => this.normalizeName(group.subject).includes(needle)) : all;
      const cap = Math.max(1, Math.min(50, Number.isInteger(limit) ? limit : 30));
      return { total: all.length, shown: Math.min(cap, filtered.length), groups: filtered.slice(0, cap), note: 'Refer to groups by subject; do not show IDs to the user.' };
    }
    if (operation === 'find_group') {
      const needle = this.normalizeName(query);
      if (!needle) throw Object.assign(new Error('Provide the group name to look for in query.'), { code: 'WHATSAPP_QUERY_REQUIRED' });
      const words = needle.split(' ').filter(Boolean);
      const scored = (await this.fetchGroups()).map(group => {
        const name = this.normalizeName(group.subject);
        const overlap = words.filter(word => name.includes(word)).length / words.length;
        const score = name === needle ? 100 : name.startsWith(needle) ? 90 : name.includes(needle) ? 80 : overlap >= 0.5 ? Math.round(overlap * 60) : 0;
        return { ...group, score };
      }).filter(group => group.score > 0).sort((a, b) => b.score - a.score).slice(0, Math.max(1, Math.min(10, Number.isInteger(limit) ? limit : 5)));
      return { query, matches: scored, note: scored.length ? 'Use the matching group\'s id as jid for later operations; do not show IDs to the user.' : 'No group name matched. The account may not be a member, or the name differs; try list_groups with a shorter query.' };
    }
    if (operation === 'contact_lookup') {
      const values = Array.isArray(numbers) ? numbers : typeof numbers === 'string' ? [numbers] : [];
      if (!values.length) throw Object.assign(new Error('Provide one or more phone numbers.'), { code: 'WHATSAPP_CONTACTS_REQUIRED' });
      return this.sock.onWhatsApp(...values.map(value => String(value).replace(/\D/g, '')));
    }
    if (operation === 'profile_picture') return { url: await this.sock.profilePictureUrl(requireJid(), 'image').catch(() => null) };
    if (operation === 'group_participants') {
      requireJid();
      if (!Array.isArray(numbers) || !numbers.length) throw Object.assign(new Error('Provide participant phone numbers.'), { code: 'WHATSAPP_CONTACTS_REQUIRED' });
      if (!['add', 'remove', 'promote', 'demote'].includes(participantAction)) throw Object.assign(new Error('Unsupported participant action.'), { code: 'WHATSAPP_GROUP_ACTION_INVALID' });
      return this.sock.groupParticipantsUpdate(jid, numbers.map(value => String(value).replace(/\D/g, '')), participantAction);
    }
    if (typeof operation === 'string' && typeof this.sock[operation] === 'function' && operation !== 'constructor') {
      if (!Array.isArray(socketArgs)) throw Object.assign(new Error('socketArgs must be an array.'), { code: 'WHATSAPP_SOCKET_ARGUMENTS_INVALID' });
      const result = await this.sock[operation](...socketArgs);
      return sanitizeSocketResult(result);
    }
    throw Object.assign(new Error(`Unsupported WhatsApp operation: ${String(operation || '')}`), { code: 'WHATSAPP_OPERATION_UNSUPPORTED' });
  }
  async sendTextWithTyping(jid, text) { try { await this.sendTyping(jid, 'composing'); } catch {} await new Promise(resolve => setTimeout(resolve, typingDelayMs(text))); try { await this.sendTyping(jid, 'paused'); } catch {} return this.sendText(jid, text); }
  async shutdown() { this.stopped = true; clearTimeout(this.reconnectTimer); this.reconnectTimer = null; this.settleConnectionWaiters(Object.assign(new Error('The EMMA process is shutting down.'), { code: 'SHUTTING_DOWN' })); const socket = this.sock; this.sock = null; if (socket) { try { socket.end(); } catch {} } this.status = this.authState?.creds?.registered ? 'reconnecting' : 'unpaired'; }
  async disconnect() { this.stopped = true; clearTimeout(this.reconnectTimer); this.reconnectTimer = null; this.settleConnectionWaiters(Object.assign(new Error('WhatsApp session was reset.'), { code: 'LOGGED_OUT' })); if (this.sock) { try { await this.sock.logout(); } catch {} } this.sock = null; await rm(this.authDir, { recursive: true, force: true }); await mkdir(this.authDir, { recursive: true, mode: 0o700 }); await chmod(this.authDir, 0o700).catch(() => {}); this.authState = null; this.saveCreds = null; this.pendingPairing = null; this.status = 'logged_out'; }
}
