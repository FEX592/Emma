import { randomUUID } from 'node:crypto';

const ALLOWED = {
  unpaired: new Set(['pairing']),
  pairing: new Set(['paired', 'failed', 'unpaired']),
  paired: new Set(['reconnecting', 'logged_out', 'unpaired', 'failed']),
  reconnecting: new Set(['paired', 'reconnecting', 'logged_out', 'failed', 'unpaired']),
  logged_out: new Set(['pairing', 'unpaired']),
  failed: new Set(['pairing', 'reconnecting', 'unpaired'])
};
const TRANSIENT_CODES = new Set(['NETWORK_TIMEOUT', 'NETWORK_UNAVAILABLE', 'RATE_LIMITED', 'TEMPORARY_UNAVAILABLE']);

export class PairingError extends Error {
  constructor(code, message, retryable = false) { super(message); this.name = 'PairingError'; this.code = code; this.retryable = retryable; }
}

export async function withTransientRetry(operation, { maxAttempts = 3, baseDelayMs = 200, maxDelayMs = 4000, jitter = Math.random, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  const attempts = Math.max(1, Math.min(5, Math.trunc(maxAttempts)));
  for (let attempt = 1; ; attempt += 1) {
    try { return await operation(attempt); }
    catch (error) {
      if (!TRANSIENT_CODES.has(error?.code) || attempt >= attempts) throw error;
      const ceiling = Math.min(maxDelayMs, baseDelayMs * (2 ** (attempt - 1)));
      await sleep(Math.floor(ceiling * Math.max(0, Math.min(1, Number(jitter()) || 0))));
    }
  }
}

export class PairingCoordinator {
  constructor({ store, adapter }) {
    if (!store || !adapter?.liveIntegration) throw new TypeError('A configured live WhatsApp adapter is required.');
    this.store = store; this.adapter = adapter; this.mutex = Promise.resolve(); this.pendingPairing = null;
    const previous = this.store.getPairing().state;
    if (previous === 'pairing' || previous === 'reconnecting') this.transition('failed', { hint: 'The previous gateway operation was interrupted. Review session state before retrying.', error: 'INTERRUPTED_OPERATION' });
  }
  runExclusive(fn) { const next = this.mutex.then(fn, fn); this.mutex = next.catch(() => {}); return next; }
  state() { return { ...this.store.getPairing(), liveIntegration: true, adapter: this.adapter.kind }; }
  pendingPairingState() { return this.adapter.pendingPairingState?.() || (this.pendingPairing && Date.parse(this.pendingPairing.expiresAt) > Date.now() ? { ...this.pendingPairing } : null); }
  transition(state, { hint = null, error = null, correlationId = randomUUID() } = {}) {
    const current = this.store.getPairing().state;
    if (!ALLOWED[current]?.has(state)) throw new PairingError('INVALID_STATE_TRANSITION', `Cannot transition from ${current} to ${state}.`);
    this.store.setPairing({ state, mode: this.adapter.kind, sessionHint: hint, lastErrorCode: error });
    this.store.diagnostic({ level: error ? 'error' : 'info', code: error || `PAIRING_${state.toUpperCase()}`, summary: hint || `Pairing lifecycle changed to ${state}.`, correlationId });
    return this.state();
  }

  startFresh({ phoneNumber = '', method = 'code', deviceProfile = 'android' } = {}) {
    return this.runExclusive(async () => {
      if (!['unpaired', 'logged_out', 'failed'].includes(this.store.getPairing().state)) throw new PairingError('PAIRING_STATE_CONFLICT', 'A session is already active. Reconnect or reset it explicitly first.');
      this.transition('pairing', { hint: 'WhatsApp pairing is starting. The code is private; display it only on this local dashboard.' });
      try {
        const pairing = await this.adapter.startFreshPairing({ phoneNumber, method, deviceProfile });
        this.pendingPairing = pairing;
        return { ...this.state(), pairing: { ...pairing, mode: this.adapter.kind } };
      } catch (error) {
        this.pendingPairing = null;
        const current = this.store.getPairing().state;
        if (current !== 'failed') {
          if (ALLOWED[current]?.has('failed')) this.transition('failed', { hint: 'WhatsApp pairing could not start.', error: error.code || 'PAIRING_START_FAILED' });
          else this.store.setPairing({ state: 'failed', mode: this.adapter.kind, sessionHint: 'WhatsApp pairing could not start.', lastErrorCode: error.code || 'PAIRING_START_FAILED' });
        }
        throw error;
      }
    });
  }

  reconnect() {
    return this.runExclusive(async () => {
      const current = this.store.getPairing().state;
      const adapterRegistered = this.adapter.state?.()?.registered;
      const canReconnect = current === 'paired' || current === 'reconnecting' || (current === 'failed' && adapterRegistered !== false);
      if (!canReconnect) throw new PairingError('SESSION_NOT_PAIRED', 'There is no connected WhatsApp session to reconnect.');
      this.transition('reconnecting', { hint: 'Reconnecting the saved WhatsApp session without replacing credentials.' });
      try {
        const result = await withTransientRetry(() => this.adapter.reconnect(), { maxAttempts: 3, baseDelayMs: 200, maxDelayMs: 1000 });
        if (this.store.getPairing().state === 'paired') return this.state();
        return this.transition('paired', { hint: result.sessionHint });
      } catch (error) {
        const after = this.store.getPairing().state;
        if (after !== 'failed') {
          if (ALLOWED[after]?.has('failed')) this.transition('failed', { hint: 'WhatsApp reconnection failed.', error: error.code || 'RECONNECT_FAILED' });
          else this.store.setPairing({ state: 'failed', mode: this.adapter.kind, sessionHint: 'WhatsApp reconnection failed.', lastErrorCode: error.code || 'RECONNECT_FAILED' });
        }
        throw error;
      }
    });
  }

  reset() {
    return this.runExclusive(async () => {
      await this.adapter.disconnect(); this.pendingPairing = null;
      const current = this.store.getPairing().state;
      if (current === 'unpaired') return this.state();
      return this.transition('unpaired', { hint: 'WhatsApp session reset. Auth files were removed by the adapter logout operation.' });
    });
  }

  async listSessions() {
    if (typeof this.adapter.listSessions === 'function') {
      return await this.adapter.listSessions();
    }
    const state = this.state();
    return [{
      id: this.adapter.kind || 'baileys',
      path: `auth/${this.adapter.kind || 'baileys'}`,
      active: true,
      registered: Boolean(state.registered),
      name: null,
      phoneNumber: null,
      jid: null,
      platform: null,
      fileCount: 0,
      totalSize: 0,
      updatedAt: state.updatedAt || null,
      status: state.state
    }];
  }

  deleteSession(sessionId) {
    return this.runExclusive(async () => {
      let sessions = [];
      if (typeof this.adapter.deleteSession === 'function') {
        sessions = await this.adapter.deleteSession(sessionId);
      } else {
        await this.adapter.disconnect?.();
      }
      this.pendingPairing = null;
      const current = this.store.getPairing().state;
      if (current !== 'unpaired') {
        try {
          this.transition('unpaired', { hint: `Session "${sessionId}" deleted. Auth files removed.` });
        } catch {
          this.store.setPairing({ state: 'unpaired', mode: this.adapter.kind, sessionHint: `Session "${sessionId}" deleted. Auth files removed.`, lastErrorCode: null });
        }
      } else {
        this.store.setPairing({ state: 'unpaired', mode: this.adapter.kind, sessionHint: `Session "${sessionId}" deleted. Auth files removed.`, lastErrorCode: null });
      }
      return { ok: true, deleted: sessionId, sessions, state: this.state() };
    });
  }
}
