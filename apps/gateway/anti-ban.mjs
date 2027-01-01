const DEFAULT_TYPING_REFRESH_MS = 8500;
const RATE_LIMIT_MESSAGE_RE = /rate[-_\s]?overlimit|too\s+many|temporar(?:ily|y)|reachout|spam|restricted|blocked/i;
const RATE_LIMIT_STATUS_CODES = new Set([429, 463, 503]);

function clampRandom(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0.5;
  return Math.max(0, Math.min(1, n));
}

export function defaultSleep(ms, signal = null) {
  const delay = Math.max(0, Math.round(Number(ms) || 0));
  if (delay <= 0) return Promise.resolve();
  if (signal?.aborted) {
    return Promise.reject(Object.assign(new Error('Operation aborted during shutdown.'), { code: 'ABORT_ERR' }));
  }
  return new Promise((resolve, reject) => {
    let onAbort = null;
    const timer = setTimeout(() => {
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      resolve();
    }, delay);
    if (signal) {
      onAbort = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        reject(Object.assign(new Error('Operation aborted during shutdown.'), { code: 'ABORT_ERR' }));
      };
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

/**
 * Backwards-compatible deterministic length-based typing delay (ms).
 * Used as a monotonic baseline and exposed by gateway tests.
 */
export function typingDelayMs(text) {
  return Math.min(5000, Math.max(600, [...String(text || '')].length * 18));
}

/**
 * Computes a human-paced typing duration with gentle jitter based on text length.
 */
export function computeNaturalTypingDurationMs(
  text,
  {
    minMs = 650,
    maxMs = 6500,
    msPerChar = 22,
    jitterRatio = 0.15,
    random = Math.random
  } = {}
) {
  const chars = [...String(text || '')].length;
  const safeMin = Math.max(0, Number(minMs) || 0);
  const safeMax = Math.max(safeMin, Number(maxMs) || safeMin);
  if (chars === 0) return safeMin;
  const base = Math.min(safeMax, Math.max(safeMin, Math.round(320 + chars * msPerChar)));
  const ratio = Math.max(0, Math.min(0.5, Number(jitterRatio) || 0));
  const jitter = 1 + (clampRandom(random()) * 2 - 1) * ratio;
  return Math.max(safeMin, Math.min(safeMax + 500, Math.round(base * jitter)));
}

/**
 * Extracts exact duration in milliseconds from an OGG/Opus audio buffer by reading
 * the final page's 48 kHz granule position. Returns null if not valid OGG/Opus.
 */
export function extractOggOpusDurationMs(buffer) {
  if (!buffer || (!Buffer.isBuffer(buffer) && !(buffer instanceof Uint8Array)) || buffer.length < 28) {
    return null;
  }
  const view = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  if (view.toString('ascii', 0, 4) !== 'OggS') return null;
  // OpusHead pre-skip sits in the first packet (48 kHz clock).
  let preSkip = 0;
  const opusHeadIdx = view.indexOf(Buffer.from('OpusHead', 'ascii'), 0);
  if (opusHeadIdx >= 0 && opusHeadIdx + 12 <= view.length) {
    preSkip = view.readUInt16LE(opusHeadIdx + 10);
  } else {
    return null;
  }
  // Scan backward from end for the last OggS capture pattern.
  let lastGranule = null;
  for (let i = view.length - 27; i >= 0; i -= 1) {
    if (view[i] === 0x4f && view[i + 1] === 0x67 && view[i + 2] === 0x67 && view[i + 3] === 0x53) {
      try {
        const g = view.readBigInt64LE(i + 6);
        if (g >= 0n) {
          lastGranule = g;
          break;
        }
      } catch {}
    }
  }
  if (lastGranule === null) return null;
  const samples = Number(lastGranule) - preSkip;
  if (!Number.isFinite(samples) || samples <= 0) return null;
  return Math.max(100, Math.round((samples / 48_000) * 1000));
}

/**
 * Computes a natural recording indicator duration matching the length of a voice note.
 * Prefers explicit durationMs, then exact OGG/Opus duration, then audio byte length,
 * and finally spoken text length as fallback.
 */
export function computeNaturalRecordingDurationMs({
  durationMs = null,
  audio = null,
  audioBytes = 0,
  text = '',
  minMs = 1200,
  maxMs = 25_000,
  bytesPerSec = 4000,
  msPerChar = 65,
  jitterRatio = 0.08,
  random = Math.random
} = {}) {
  const safeMin = Math.max(0, Number(minMs) || 0);
  const safeMax = Math.max(safeMin, Number(maxMs) || safeMin);
  let baseMs = null;

  if (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0) {
    baseMs = durationMs;
  } else {
    const oggMs = extractOggOpusDurationMs(audio);
    if (oggMs !== null && oggMs > 0) {
      baseMs = oggMs;
    } else if (Number.isFinite(Number(audioBytes)) && Number(audioBytes) > 0) {
      baseMs = (Number(audioBytes) / Math.max(500, Number(bytesPerSec) || 4000)) * 1000;
    } else if (audio && typeof audio.length === 'number' && audio.length > 0) {
      baseMs = (audio.length / Math.max(500, Number(bytesPerSec) || 4000)) * 1000;
    } else {
      const chars = [...String(text || '').trim()].length;
      if (chars > 0) {
        baseMs = 450 + chars * Math.max(20, Number(msPerChar) || 65);
      }
    }
  }

  if (baseMs === null || !Number.isFinite(baseMs) || baseMs <= 0) return safeMin;
  const clamped = Math.min(safeMax, Math.max(safeMin, Math.round(baseMs)));
  const ratio = Math.max(0, Math.min(0.3, Number(jitterRatio) || 0));
  const jitter = 1 + (clampRandom(random()) * 2 - 1) * ratio;
  return Math.max(safeMin, Math.min(safeMax + 500, Math.round(clamped * jitter)));
}

/**
 * Emits a presence indicator (`composing` or `recording`), waits for the full natural
 * duration (refreshing periodically before WhatsApp's ~10s window expires), then emits `paused`.
 * Presence failures are tolerated so replies still deliver reliably.
 */
export async function runWithNaturalTyping({
  jid,
  text,
  sendPresence,
  presenceState = 'composing',
  durationMs = null,
  typingOptions = {},
  refreshIntervalMs = DEFAULT_TYPING_REFRESH_MS,
  sleep = defaultSleep,
  signal = null
} = {}) {
  if (!jid || typeof sendPresence !== 'function') return { durationMs: 0, pulses: 0, presenceState };
  const activeState = presenceState === 'recording' ? 'recording' : 'composing';
  const totalMs = Math.max(
    0,
    Math.round(
      typeof durationMs === 'number' && Number.isFinite(durationMs)
        ? durationMs
        : computeNaturalTypingDurationMs(text, typingOptions)
    )
  );
  const safeRefresh = Math.max(1000, Number(refreshIntervalMs) || DEFAULT_TYPING_REFRESH_MS);
  let pulses = 0;

  const tryPresence = async state => {
    try {
      await sendPresence(state, jid);
      if (state === activeState) pulses += 1;
    } catch {
      // Presence unavailability must never block an outbound message.
    }
  };

  await tryPresence(activeState);
  let remaining = totalMs;
  while (remaining > 0) {
    const chunk = Math.min(remaining, safeRefresh);
    await sleep(chunk, signal);
    remaining -= chunk;
    if (remaining > 0) {
      await tryPresence(activeState);
    }
  }
  await tryPresence('paused');
  return { durationMs: totalMs, pulses, presenceState: activeState };
}

/**
 * Emits `recording`, waits for a natural duration proportional to the voice note length
 * (refreshing before WhatsApp's ~10s presence timeout), then emits `paused`.
 */
export async function runWithNaturalRecording({
  jid,
  audio = null,
  audioBytes = 0,
  text = '',
  sendPresence,
  durationMs = null,
  recordingOptions = {},
  refreshIntervalMs = DEFAULT_TYPING_REFRESH_MS,
  sleep = defaultSleep,
  signal = null
} = {}) {
  const totalMs = computeNaturalRecordingDurationMs({
    durationMs,
    audio,
    audioBytes,
    text,
    ...recordingOptions
  });
  return runWithNaturalTyping({
    jid,
    text,
    sendPresence,
    presenceState: 'recording',
    durationMs: totalMs,
    refreshIntervalMs,
    sleep,
    signal
  });
}

export function extractRateLimitSignal(error) {
  if (!error) return { rateLimited: false, statusCode: 0, reason: '' };
  const code = Number(error?.output?.statusCode || error?.statusCode || error?.data?.statusCode || 0);
  const message = String(error?.message || error?.data?.message || '');
  const rateLimited = RATE_LIMIT_STATUS_CODES.has(code) || RATE_LIMIT_MESSAGE_RE.test(message);
  return {
    rateLimited,
    statusCode: code,
    reason: rateLimited ? (code ? `HTTP_${code}` : 'RATE_OVERLIMIT') : ''
  };
}

export class WhatsAppAntiBanRegulator {
  constructor({
    now = () => Date.now(),
    sleep = defaultSleep,
    random = Math.random,
    logger = null,
    typingMinMs = 650,
    typingMaxMs = 6500,
    typingMsPerChar = 22,
    typingJitterRatio = 0.15,
    typingRefreshIntervalMs = DEFAULT_TYPING_REFRESH_MS,
    globalMinMessageGapMs = 650,
    perChatMinMessageGapMs = 1000,
    preTypingBreathMinMs = 220,
    preTypingBreathJitterMs = 280,
    controlMinGapMs = 120,
    minInboundDwellMs = 750,
    coldContactExtraGapMs = 450,
    jitterMaxMs = 400,
    globalWindowMs = 60_000,
    maxGlobalPerWindow = 20,
    perChatWindowMs = 60_000,
    maxPerChatPerWindow = 8,
    duplicateWindowMs = 12_000,
    duplicatePenaltyMs = 1000,
    baseCooldownMs = 5_000,
    maxCooldownMs = 120_000,
    maxRateLimitRetries = 3
  } = {}) {
    this.now = now;
    this.sleep = sleep;
    this.random = random;
    this.logger = logger;
    this.config = {
      typingMinMs,
      typingMaxMs,
      typingMsPerChar,
      typingJitterRatio,
      typingRefreshIntervalMs,
      globalMinMessageGapMs,
      perChatMinMessageGapMs,
      preTypingBreathMinMs,
      preTypingBreathJitterMs,
      controlMinGapMs,
      minInboundDwellMs,
      coldContactExtraGapMs,
      jitterMaxMs,
      globalWindowMs,
      maxGlobalPerWindow,
      perChatWindowMs,
      maxPerChatPerWindow,
      duplicateWindowMs,
      duplicatePenaltyMs,
      baseCooldownMs,
      maxCooldownMs,
      maxRateLimitRetries
    };
    this.chatQueues = new Map();
    this.queuedCounts = new Map();
    this.pendingItems = new Map();
    this.nextQueueSeq = 0;
    this.globalChain = Promise.resolve();
    this.globalSendTimestamps = [];
    this.chatSendTimestamps = new Map();
    this.lastGlobalSendAt = 0;
    this.lastChatSendAt = new Map();
    this.lastInboundByChat = new Map();
    this.engagedChats = new Set();
    this.recentTextFingerprints = new Map();
    this.rateLimitStrikes = 0;
    this.cooldownUntil = 0;
    this.requeuedRetries = 0;
    this.abortController = new AbortController();
  }

  jitter(maxMs = this.config.jitterMaxMs) {
    const cap = Math.max(0, Number(maxMs) || 0);
    if (cap <= 0) return 0;
    return Math.round(clampRandom(this.random()) * cap);
  }

  recordInbound(chatId) {
    if (typeof chatId !== 'string' || !chatId) return;
    this.lastInboundByChat.set(chatId, this.now());
    this.engagedChats.add(chatId);
  }

  computeTypingMs(text) {
    return computeNaturalTypingDurationMs(text, {
      minMs: this.config.typingMinMs,
      maxMs: this.config.typingMaxMs,
      msPerChar: this.config.typingMsPerChar,
      jitterRatio: this.config.typingJitterRatio,
      random: this.random
    });
  }

  pruneWindows(current) {
    const gCutoff = current - this.config.globalWindowMs;
    while (this.globalSendTimestamps.length > 0 && this.globalSendTimestamps[0] <= gCutoff) {
      this.globalSendTimestamps.shift();
    }
    const cCutoff = current - this.config.perChatWindowMs;
    for (const [jid, list] of this.chatSendTimestamps.entries()) {
      while (list.length > 0 && list[0] <= cCutoff) list.shift();
      if (list.length === 0) this.chatSendTimestamps.delete(jid);
    }
    const dupCutoff = current - this.config.duplicateWindowMs;
    for (const [key, at] of this.recentTextFingerprints.entries()) {
      if (at <= dupCutoff) this.recentTextFingerprints.delete(key);
    }
  }

  recordSocketError(error, chatId = null) {
    const signal = extractRateLimitSignal(error);
    if (!signal.rateLimited) return signal;
    this.rateLimitStrikes = Math.min(10, this.rateLimitStrikes + 1);
    const exponent = Math.min(4, this.rateLimitStrikes - 1);
    const base = this.config.baseCooldownMs * (2 ** exponent);
    const backoffMs = Math.min(this.config.maxCooldownMs, base + this.jitter(Math.min(2500, Math.round(base * 0.25))));
    const nextUntil = this.now() + backoffMs;
    if (nextUntil > this.cooldownUntil) {
      this.cooldownUntil = nextUntil;
    }
    this.logger?.warn?.('GATEWAY', 'WhatsApp rate-limit signal detected — queuing outbound messages through cooldown', {
      chat: chatId || undefined,
      code: signal.reason,
      strikes: this.rateLimitStrikes,
      cooldownMs: backoffMs,
      queuedTotal: this.pendingItems.size
    });
    return { ...signal, strikes: this.rateLimitStrikes, cooldownMs: backoffMs };
  }

  recordSocketSuccess(chatId = null, { isMessage = true, textFingerprint = '' } = {}) {
    const current = this.now();
    this.rateLimitStrikes = Math.max(0, this.rateLimitStrikes - 1);
    if (this.rateLimitStrikes === 0 && this.cooldownUntil <= current) {
      this.cooldownUntil = 0;
    }
    this.lastGlobalSendAt = current;
    if (chatId) {
      this.lastChatSendAt.set(chatId, current);
      this.engagedChats.add(chatId);
    }
    if (isMessage) {
      this.globalSendTimestamps.push(current);
      if (chatId) {
        const list = this.chatSendTimestamps.get(chatId) || [];
        list.push(current);
        this.chatSendTimestamps.set(chatId, list);
      }
      if (chatId && textFingerprint) {
        this.recentTextFingerprints.set(`${chatId}:${textFingerprint}`, current);
      }
    }
    this.pruneWindows(current);
  }

  status() {
    const current = this.now();
    this.pruneWindows(current);
    const queuedByChat = {};
    for (const [jid, count] of this.queuedCounts.entries()) {
      queuedByChat[jid] = count;
    }
    return {
      cooldownRemainingMs: Math.max(0, this.cooldownUntil - current),
      rateLimitStrikes: this.rateLimitStrikes,
      requeuedRetries: this.requeuedRetries,
      globalWindowCount: this.globalSendTimestamps.length,
      maxGlobalPerWindow: this.config.maxGlobalPerWindow,
      maxPerChatPerWindow: this.config.maxPerChatPerWindow,
      activeChats: this.chatSendTimestamps.size,
      queuedTotal: [...this.queuedCounts.values()].reduce((sum, count) => sum + count, 0),
      queuedByChat
    };
  }

  reset() {
    this.abortController.abort();
    this.abortController = new AbortController();
    this.chatQueues.clear();
    this.queuedCounts.clear();
    this.pendingItems.clear();
    this.globalChain = Promise.resolve();
    this.globalSendTimestamps.length = 0;
    this.chatSendTimestamps.clear();
    this.lastGlobalSendAt = 0;
    this.lastChatSendAt.clear();
    this.lastInboundByChat.clear();
    this.engagedChats.clear();
    this.recentTextFingerprints.clear();
    this.rateLimitStrikes = 0;
    this.cooldownUntil = 0;
    this.requeuedRetries = 0;
  }

  shutdown() {
    this.abortController.abort();
  }

  async waitCooldown() {
    while (true) {
      const remaining = this.cooldownUntil - this.now();
      if (remaining <= 0) return;
      await this.sleep(remaining + this.jitter(250), this.abortController.signal);
    }
  }

  async waitSlidingWindow(chatId) {
    while (true) {
      const current = this.now();
      this.pruneWindows(current);
      let waitMs = 0;
      if (this.globalSendTimestamps.length >= this.config.maxGlobalPerWindow) {
        const oldest = this.globalSendTimestamps[0];
        waitMs = Math.max(waitMs, oldest + this.config.globalWindowMs - current);
      }
      if (chatId) {
        const chatList = this.chatSendTimestamps.get(chatId) || [];
        if (chatList.length >= this.config.maxPerChatPerWindow) {
          const oldestChat = chatList[0];
          waitMs = Math.max(waitMs, oldestChat + this.config.perChatWindowMs - current);
        }
      }
      if (waitMs <= 0) break;
      await this.sleep(waitMs + 100 + this.jitter(250), this.abortController.signal);
    }
  }

  async waitPreSendPacing({
    chatId,
    kind,
    text,
    typing,
    presenceState = 'composing',
    presenceDurationMs = null,
    sendPresence,
    normalizedText
  }) {
    const isMessage = kind === 'message';
    const willType = Boolean(isMessage && typing && typeof sendPresence === 'function' && chatId && chatId !== '_global');
    const nowBefore = this.now();
    this.pruneWindows(nowBefore);

    let typingMs = willType
      ? (typeof presenceDurationMs === 'number' && Number.isFinite(presenceDurationMs) && presenceDurationMs >= 0
          ? Math.round(presenceDurationMs)
          : this.computeTypingMs(text))
      : 0;

    // Enforce inbound dwell floor so responses never fire unnaturally instantaneously.
    if (isMessage && chatId && this.lastInboundByChat.has(chatId)) {
      const sinceInbound = nowBefore - this.lastInboundByChat.get(chatId);
      const neededDwell = Math.max(0, this.config.minInboundDwellMs - sinceInbound);
      if (!willType && neededDwell > 0) {
        await this.sleep(neededDwell, this.abortController.signal);
      } else if (willType && typingMs < neededDwell) {
        typingMs = neededDwell;
      }
    }

    // Enforce cold DM extra caution if initiating a brand-new DM without prior inbound context.
    if (
      isMessage
      && typeof chatId === 'string'
      && !chatId.endsWith('@g.us')
      && !chatId.endsWith('@newsletter')
      && !chatId.endsWith('@broadcast')
      && chatId.includes('@')
      && !this.engagedChats.has(chatId)
      && this.config.coldContactExtraGapMs > 0
    ) {
      await this.sleep(
        this.config.coldContactExtraGapMs + this.jitter(Math.round(this.config.jitterMaxMs * 0.75)),
        this.abortController.signal
      );
    }

    // Duplicate identical text burst dampener.
    if (isMessage && chatId && normalizedText) {
      const prevDup = this.recentTextFingerprints.get(`${chatId}:${normalizedText}`);
      if (prevDup && nowBefore - prevDup < this.config.duplicateWindowMs && this.config.duplicatePenaltyMs > 0) {
        this.logger?.warn?.('GATEWAY', 'Pacing repeated identical WhatsApp text to prevent spam pattern', { chat: chatId });
        await this.sleep(this.config.duplicatePenaltyMs + this.jitter(250), this.abortController.signal);
      }
    }

    const afterChecks = this.now();
    const sinceGlobal = this.lastGlobalSendAt > 0 ? afterChecks - this.lastGlobalSendAt : Number.POSITIVE_INFINITY;
    const lastChatAt = chatId ? (this.lastChatSendAt.get(chatId) || 0) : 0;
    const sinceChat = lastChatAt > 0 ? afterChecks - lastChatAt : Number.POSITIVE_INFINITY;

    if (willType) {
      // Brief natural breath before turning on composing when consecutive messages happen.
      const breathNeeded = lastChatAt > 0 && sinceChat < 2500
        ? this.config.preTypingBreathMinMs + this.jitter(this.config.preTypingBreathJitterMs)
        : 0;
      if (breathNeeded > 0) {
        await this.sleep(breathNeeded, this.abortController.signal);
      }
      // Ensure total time across breath + typing satisfies global & per-chat gaps.
      const elapsedWithTyping = this.now() - Math.max(this.lastGlobalSendAt, lastChatAt);
      const minRequiredGap = Math.max(
        this.lastGlobalSendAt > 0 ? this.config.globalMinMessageGapMs : 0,
        lastChatAt > 0 ? this.config.perChatMinMessageGapMs : 0
      );
      if (lastChatAt > 0 || this.lastGlobalSendAt > 0) {
        const deficit = minRequiredGap - (elapsedWithTyping + typingMs);
        if (deficit > 0) typingMs += deficit + this.jitter(180);
      }
      await runWithNaturalTyping({
        jid: chatId,
        text,
        sendPresence,
        presenceState,
        durationMs: typingMs,
        refreshIntervalMs: this.config.typingRefreshIntervalMs,
        sleep: this.sleep,
        signal: this.abortController.signal
      });
    } else {
      const requiredGlobal = isMessage ? this.config.globalMinMessageGapMs : this.config.controlMinGapMs;
      const requiredChat = isMessage ? this.config.perChatMinMessageGapMs : this.config.controlMinGapMs;
      const waitGlobal = Math.max(0, requiredGlobal - sinceGlobal);
      const waitChat = Math.max(0, requiredChat - sinceChat);
      const preWait = Math.max(waitGlobal, waitChat);
      if (preWait > 0) {
        await this.sleep(
          preWait + this.jitter(isMessage ? this.config.jitterMaxMs : Math.round(this.config.controlMinGapMs * 0.5)),
          this.abortController.signal
        );
      }
    }
  }

  /**
   * Queues every outbound message/operation into a serialized per-chat + global
   * pending queue. Rate limits and cooldowns delay and retry delivery cleanly
   * instead of dropping or rejecting queued messages.
   */
  async schedule({
    chatId = '_global',
    kind = 'message',
    text = '',
    typing = false,
    presenceState = 'composing',
    presenceDurationMs = null,
    sendPresence = null
  } = {}, taskFn) {
    const queueKey = String(chatId || '_global');
    const itemId = ++this.nextQueueSeq;
    const pendingCount = this.queuedCounts.get(queueKey) || 0;
    this.queuedCounts.set(queueKey, pendingCount + 1);
    this.pendingItems.set(itemId, {
      id: itemId,
      chatId: queueKey,
      kind,
      enqueuedAt: this.now(),
      attempts: 0
    });

    const isMessage = kind === 'message';
    const normalizedText = typeof text === 'string'
      ? text.trim().replace(/\s+/g, ' ').slice(0, 240).toLowerCase()
      : '';

    const prevChat = this.chatQueues.get(queueKey) || Promise.resolve();
    const runPerChat = prevChat.catch(() => {}).then(async () => {
      const prevGlobal = this.globalChain;
      let releaseGlobal;
      this.globalChain = new Promise(resolve => { releaseGlobal = resolve; });
      await prevGlobal.catch(() => {});

      try {
        let attempt = 0;
        const maxRetries = Math.max(0, Number(this.config.maxRateLimitRetries) || 0);
        while (true) {
          attempt += 1;
          const meta = this.pendingItems.get(itemId);
          if (meta) meta.attempts = attempt;

          await this.waitCooldown();
          if (isMessage) {
            await this.waitSlidingWindow(chatId);
          }

          await this.waitPreSendPacing({
            chatId,
            kind,
            text,
            typing,
            presenceState,
            presenceDurationMs,
            sendPresence,
            normalizedText
          });

          try {
            const result = await taskFn();
            this.recordSocketSuccess(chatId === '_global' ? null : chatId, {
              isMessage,
              textFingerprint: normalizedText
            });
            return result;
          } catch (error) {
            const rateSignal = this.recordSocketError(error, chatId === '_global' ? null : chatId);
            if (rateSignal.rateLimited && attempt <= maxRetries && !this.abortController.signal.aborted) {
              this.requeuedRetries += 1;
              this.logger?.info?.('GATEWAY', 'Holding rate-limited outbound item in pending queue for cooldown retry', {
                chat: chatId === '_global' ? undefined : chatId,
                attempt,
                maxRetries,
                cooldownMs: rateSignal.cooldownMs
              });
              continue;
            }
            throw error;
          }
        }
      } finally {
        releaseGlobal();
      }
    });

    const settledChain = runPerChat.finally(() => {
      this.pendingItems.delete(itemId);
      const currentCount = this.queuedCounts.get(queueKey) || 1;
      if (currentCount <= 1) this.queuedCounts.delete(queueKey);
      else this.queuedCounts.set(queueKey, currentCount - 1);
      if (this.chatQueues.get(queueKey) === settledChain) {
        this.chatQueues.delete(queueKey);
      }
    });
    settledChain.catch(() => {});
    this.chatQueues.set(queueKey, settledChain);

    return runPerChat;
  }
}
