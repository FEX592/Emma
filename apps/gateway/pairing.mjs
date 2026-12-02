import { randomBytes, randomUUID } from 'node:crypto';

const ALLOWED = {
  unpaired: new Set(['pairing']),
  pairing: new Set(['paired', 'failed', 'unpaired']),
  paired: new Set(['reconnecting', 'logged_out', 'unpaired', 'failed']),
  reconnecting: new Set(['paired', 'logged_out', 'failed', 'unpaired']),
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

export class SimulatorAdapter {
  constructor() { this.kind = 'simulator'; this.liveIntegration = false; this.code = null; }
  state() { return { state: null, adapter: this.kind, liveIntegration: false }; }
  async startFreshPairing() { this.code = `DEMO-${randomBytes(3).toString('hex').toUpperCase()}`; return { code: this.code, expiresAt: new Date(Date.now() + 60_000).toISOString(), mode: 'simulator' }; }
  async completePairing(code) { if (!this.code || code !== this.code) throw new PairingError('PAIRING_CODE_INVALID', 'Demo pairing code is invalid or expired.'); this.code = null; return { sessionHint: 'Simulated session only; no WhatsApp account is connected.' }; }
  async reconnect() { return { sessionHint: 'Simulated session reconnected; no WhatsApp account is connected.' }; }
  async disconnect() { this.code = null; }
}

export class PairingCoordinator {
  constructor({ store, adapter = new SimulatorAdapter() }) {
    this.store = store; this.adapter = adapter; this.mutex = Promise.resolve(); this.pendingPairing = null; this.demoPairing = null;
    const previous = this.store.getPairing().state;
    if (previous === 'pairing' || previous === 'reconnecting') this.transition('failed', { hint: 'The previous gateway operation was interrupted. Review session state before retrying.', error: 'INTERRUPTED_OPERATION' });
  }
  runExclusive(fn) { const next = this.mutex.then(fn, fn); this.mutex = next.catch(() => {}); return next; }
  state() { return { ...this.store.getPairing(), liveIntegration: Boolean(this.adapter.liveIntegration), adapter: this.adapter.kind }; }
  pendingPairingState() { return this.adapter.pendingPairingState?.() || (this.pendingPairing && Date.parse(this.pendingPairing.expiresAt) > Date.now() ? { ...this.pendingPairing } : null); }
  pendingDemoPairing() { return this.adapter.kind === 'simulator' ? this.pendingPairingState() : null; }
  transition(state, { hint = null, error = null, correlationId = randomUUID() } = {}) { const current = this.store.getPairing().state; if (!ALLOWED[current]?.has(state)) throw new PairingError('INVALID_STATE_TRANSITION', `Cannot transition from ${current} to ${state}.`); this.store.setPairing({ state, mode: this.adapter.kind, sessionHint: hint, lastErrorCode: error }); this.store.diagnostic({ level: error ? 'error' : 'info', code: error || `PAIRING_${state.toUpperCase()}`, summary: hint || `Pairing lifecycle changed to ${state}.`, correlationId }); return this.state(); }

  startFresh({ phoneNumber = '' } = {}) {
    return this.runExclusive(async () => {
      if (!['unpaired', 'logged_out', 'failed'].includes(this.store.getPairing().state)) throw new PairingError('PAIRING_STATE_CONFLICT', 'A session is already active. Reconnect or reset it explicitly first.');
      this.transition('pairing', { hint: this.adapter.liveIntegration ? 'Live WhatsApp pairing is starting. The code is a secret; display it only on this local dashboard.' : 'Demo pairing only. The displayed code is not a WhatsApp pairing code.' });
      try { const pairing = await this.adapter.startFreshPairing({ phoneNumber }); this.pendingPairing = pairing; this.demoPairing = this.adapter.kind === 'simulator' ? pairing : null; return { ...this.state(), pairing: { ...pairing, mode: this.adapter.kind } }; }
      catch (error) { this.transition('failed', { hint: 'Pairing could not start.', error: error.code || 'PAIRING_START_FAILED' }); throw error; }
    });
  }

  completeDemo(code) {
    return this.runExclusive(async () => {
      if (this.adapter.kind !== 'simulator') throw new PairingError('UNSUPPORTED_OPERATION', 'Demo completion is unavailable in live mode. Confirm the code on the phone instead.');
      if (this.store.getPairing().state !== 'pairing' || !this.pendingPairing || Date.parse(this.pendingPairing.expiresAt) <= Date.now()) { this.pendingPairing = null; throw new PairingError('PAIRING_EXPIRED', 'The demo pairing code expired. Start a fresh demo pairing.', true); }
      const result = await this.adapter.completePairing(code); this.pendingPairing = null; this.demoPairing = null; return this.transition('paired', { hint: result.sessionHint });
    });
  }

  reconnect() {
    return this.runExclusive(async () => {
      if (this.store.getPairing().state !== 'paired') throw new PairingError('SESSION_NOT_PAIRED', 'There is no paired session to reconnect.');
      this.transition('reconnecting', { hint: this.adapter.liveIntegration ? 'Reconnecting the saved WhatsApp session without replacing credentials.' : 'Reconnection is simulated. No WhatsApp account is connected.' });
      try { const result = await withTransientRetry(() => this.adapter.reconnect(), { maxAttempts: 3, baseDelayMs: 200, maxDelayMs: 1000 }); return this.transition('paired', { hint: result.sessionHint }); }
      catch (error) { this.transition('failed', { hint: 'Reconnection failed.', error: error.code || 'RECONNECT_FAILED' }); throw error; }
    });
  }

  simulateDisconnect(kind = 'temporary') {
    return this.runExclusive(async () => {
      if (this.adapter.kind !== 'simulator') throw new PairingError('UNSUPPORTED_OPERATION', 'Simulated disconnect is unavailable in live mode.');
      if (this.store.getPairing().state !== 'paired') throw new PairingError('SESSION_NOT_PAIRED', 'No paired demo session is available.');
      if (kind === 'logout') return this.transition('logged_out', { hint: 'The simulated session is logged out. Start a fresh pairing.' });
      this.transition('reconnecting', { hint: 'Temporary simulated disconnect; retry is available.' }); return this.transition('paired', { hint: 'Simulated reconnect succeeded; no WhatsApp account is connected.' });
    });
  }

  reset() {
    return this.runExclusive(async () => {
      await this.adapter.disconnect(); this.pendingPairing = null; this.demoPairing = null; const current = this.store.getPairing().state;
      if (current === 'unpaired') return this.state();
      return this.transition('unpaired', { hint: this.adapter.liveIntegration ? 'WhatsApp session reset. Auth files were removed by the adapter logout operation.' : 'Demo pairing state reset. No WhatsApp auth credentials were present.' });
    });
  }
}
