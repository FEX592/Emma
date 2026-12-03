import { mkdir, chmod, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import makeWASocket, { DisconnectReason, useMultiFileAuthState } from 'plogme';

const TRANSIENT_CODES = new Set([DisconnectReason.connectionClosed, DisconnectReason.connectionLost, DisconnectReason.timedOut, DisconnectReason.restartRequired, DisconnectReason.unavailableService]);

function statusCode(error) { return Number(error?.output?.statusCode || error?.statusCode || error?.data?.statusCode || 0); }
function unwrapMessage(message) {
  let content = message?.message;
  for (let depth = 0; depth < 3; depth += 1) {
    const wrapped = content?.ephemeralMessage || content?.viewOnceMessage || content?.viewOnceMessageV2 || content?.documentWithCaptionMessage;
    if (!wrapped?.message) break;
    content = wrapped.message;
  }
  return content;
}
function messageText(message) {
  const content = unwrapMessage(message);
  return content?.conversation || content?.extendedTextMessage?.text || content?.imageMessage?.caption || content?.videoMessage?.caption || '';
}
export function typingDelayMs(text) { return Math.min(5000, Math.max(600, [...String(text || '')].length * 18)); }

export class BaileysAdapter {
  constructor({ home, onMessage = null, onState = null, logger = undefined, socketFactory = makeWASocket, authStateLoader = useMultiFileAuthState } = {}) {
    this.kind = 'baileys'; this.liveIntegration = true; this.home = resolve(home); this.authDir = resolve(this.home, 'auth', 'baileys'); this.onMessage = onMessage; this.onState = onState; this.logger = logger; this.socketFactory = socketFactory; this.authStateLoader = authStateLoader; this.sock = null; this.authState = null; this.saveCreds = null; this.status = 'unpaired'; this.lastErrorCode = null; this.pendingPairing = null; this.connecting = null; this.reconnectTimer = null; this.connectionWaiters = new Set(); this.stopped = false;
  }

  async initialize() {
    await mkdir(this.authDir, { recursive: true, mode: 0o700 }); await chmod(this.authDir, 0o700).catch(() => {});
    const auth = await this.authStateLoader(this.authDir); this.authState = auth.state; this.saveCreds = auth.saveCreds;
    if (this.authState.creds.registered) await this.connect(); else this.status = 'unpaired'; this.onState?.(this.state());
    return this.state();
  }

  state() { return { state: this.status, adapter: this.kind, liveIntegration: true, registered: Boolean(this.authState?.creds?.registered), lastErrorCode: this.lastErrorCode }; }
  emitState() { this.onState?.(this.state()); }

  async connect() {
    if (this.stopped) return this.state(); if (this.connecting) return this.connecting;
    this.connecting = (async () => {
      this.sock = this.socketFactory({ auth: this.authState, markOnlineOnConnect: false, syncFullHistory: false, printQRInTerminal: false, ...(this.logger ? { logger: this.logger } : {}) });
      this.sock.ev.on('creds.update', this.saveCreds);
      this.sock.ev.on('connection.update', update => this.handleConnection(update));
      this.sock.ev.on('messages.upsert', event => this.handleMessages(event));
      this.status = 'reconnecting';
      return this.state();
    })().finally(() => { this.connecting = null; });
    return this.connecting;
  }

  async handleConnection({ connection, lastDisconnect, qr }) {
    if (qr && this.pendingPairing && !this.pendingPairing.code && this.pendingPairing.phoneNumber) {
      try { this.pendingPairing.code = await this.sock.requestPairingCode(this.pendingPairing.phoneNumber); this.pendingPairing.expiresAt = new Date(Date.now() + 120_000).toISOString(); } catch (error) { this.lastErrorCode = 'PAIRING_CODE_REQUEST_FAILED'; this.status = 'failed'; }
    }
    if (connection === 'open') { this.status = 'paired'; this.lastErrorCode = null; if (this.pendingPairing) this.pendingPairing = null; this.settleConnectionWaiters(null, this.state()); }
    if (connection === 'close') {
      if (this.stopped) { this.status = this.authState?.creds?.registered ? 'reconnecting' : 'unpaired'; this.emitState(); return; }
      const code = statusCode(lastDisconnect?.error); this.lastErrorCode = code === DisconnectReason.loggedOut ? 'LOGGED_OUT' : `BAILEYS_${code || 'CONNECTION_CLOSED'}`;
      if (code === DisconnectReason.loggedOut || code === DisconnectReason.connectionReplaced || code === DisconnectReason.forbidden) this.status = 'logged_out';
      else { this.status = 'reconnecting'; if (!this.stopped && TRANSIENT_CODES.has(code)) this.scheduleReconnect(); else this.status = 'failed'; }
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

  scheduleReconnect() { clearTimeout(this.reconnectTimer); this.reconnectTimer = setTimeout(() => { this.reconnectTimer = null; this.connect().catch(() => {}); }, 1000); }

  async handleMessages({ messages, type }) {
    if (type !== 'notify') return;
    for (const message of messages || []) {
      const text = messageText(message);
      const rawJid = message?.key?.remoteJid;
      const alternateJid = message?.key?.remoteJidAlt;
      const jid = rawJid?.endsWith('@lid') && alternateJid ? alternateJid : rawJid;
      const senderJid = message?.key?.participantPn || message?.key?.participant || alternateJid || jid;
      if (!text || !jid || message?.key?.fromMe) continue;
      await this.onMessage?.({ messageId: message.key.id || randomUUID(), chatId: jid, senderJid, text, timestamp: message.messageTimestamp || Math.floor(Date.now() / 1000), rawType: type });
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
  async sendTextWithTyping(jid, text) { try { await this.sendTyping(jid, 'composing'); } catch {} await new Promise(resolve => setTimeout(resolve, typingDelayMs(text))); try { await this.sendTyping(jid, 'paused'); } catch {} return this.sendText(jid, text); }
  async shutdown() { this.stopped = true; clearTimeout(this.reconnectTimer); this.reconnectTimer = null; this.settleConnectionWaiters(Object.assign(new Error('The EMMA process is shutting down.'), { code: 'SHUTTING_DOWN' })); const socket = this.sock; this.sock = null; if (socket) { try { socket.end(); } catch {} } this.status = this.authState?.creds?.registered ? 'reconnecting' : 'unpaired'; }
  async disconnect() { this.stopped = true; clearTimeout(this.reconnectTimer); this.reconnectTimer = null; this.settleConnectionWaiters(Object.assign(new Error('WhatsApp session was reset.'), { code: 'LOGGED_OUT' })); if (this.sock) { try { await this.sock.logout(); } catch {} } this.sock = null; await rm(this.authDir, { recursive: true, force: true }); await mkdir(this.authDir, { recursive: true, mode: 0o700 }); await chmod(this.authDir, 0o700).catch(() => {}); this.authState = null; this.saveCreds = null; this.pendingPairing = null; this.status = 'logged_out'; }
}
