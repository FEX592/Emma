import { randomUUID } from 'node:crypto';
import { redact } from '../../server/lib/security.mjs';
import { detectLeakedInternalOutput } from '../outbound-guard.mjs';

export const DEFAULT_WHATSAPP_MAX_CHARS = 3500;
const BASE_RETRY_DELAY_MS = 2_000;
const MAX_RETRY_DELAY_MS = 60_000;

/**
 * Intelligently splits long messages for WhatsApp without breaking paragraphs,
 * sentences, words, or Markdown fenced code blocks unnecessarily.
 */
export function splitMessageForWhatsApp(text, maxLen = DEFAULT_WHATSAPP_MAX_CHARS) {
  const limit = Math.max(120, Math.floor(Number(maxLen) || DEFAULT_WHATSAPP_MAX_CHARS));
  const raw = String(text || '').replace(/\r\n?/g, '\n').trim();
  if (!raw) return [];
  if (raw.length <= limit) return [raw];

  const chunks = [];
  let remaining = raw;

  while (remaining.length > limit) {
    const window = remaining.slice(0, limit);
    let cut = -1;

    // Prefer paragraph boundary, then newline, then sentence boundary, then space.
    const paraIdx = window.lastIndexOf('\n\n');
    if (paraIdx >= Math.floor(limit * 0.4)) {
      cut = paraIdx;
    }
    if (cut < 0) {
      const nlIdx = window.lastIndexOf('\n');
      if (nlIdx >= Math.floor(limit * 0.4)) cut = nlIdx;
    }
    if (cut < 0) {
      const sentMatch = [...window.matchAll(/[.!?]\s+/g)].pop();
      if (sentMatch && sentMatch.index >= Math.floor(limit * 0.4)) {
        cut = sentMatch.index + 1;
      }
    }
    if (cut < 0) {
      const spaceIdx = window.lastIndexOf(' ');
      if (spaceIdx >= Math.floor(limit * 0.4)) cut = spaceIdx;
    }
    if (cut <= 0) cut = limit;

    let chunk = remaining.slice(0, cut).trimEnd();
    let tail = remaining.slice(cut).trimStart();

    // Balance fenced code blocks across split boundaries.
    const fenceMatches = chunk.match(/```/g);
    if (fenceMatches && fenceMatches.length % 2 === 1) {
      const lastOpen = chunk.lastIndexOf('```');
      const langLineMatch = chunk.slice(lastOpen).match(/^```([A-Za-z0-9_+-]*)/);
      const lang = langLineMatch ? langLineMatch[1] : '';
      chunk = `${chunk}\n\`\`\``;
      tail = `\`\`\`${lang}\n${tail}`;
    }

    if (chunk) chunks.push(chunk);
    remaining = tail;
  }

  if (remaining.trim()) chunks.push(remaining.trim());
  return chunks;
}

/**
 * Durable delivery queue for model-mediated task communication updates.
 * Guarantees deduplication, WhatsApp-safe splitting, persistence across restarts,
 * and safe exponential-backoff retries when channel delivery fails.
 */
export class TaskCommDeliveryQueue {
  constructor({
    store = null,
    deliverFn = null,
    maxChars = DEFAULT_WHATSAPP_MAX_CHARS,
    maxAttempts = 4,
    baseDelayMs = BASE_RETRY_DELAY_MS,
    logger = null
  } = {}) {
    this.store = store;
    this.deliverFn = deliverFn;
    this.maxChars = maxChars;
    this.maxAttempts = Math.max(1, Number(maxAttempts) || 4);
    this.baseDelayMs = Math.max(50, Number(baseDelayMs) || BASE_RETRY_DELAY_MS);
    this.logger = logger;
    this.memoryQueue = new Map();
    this.flushing = false;
  }

  _hasStoreQueue() {
    return Boolean(
      this.store
      && typeof this.store.enqueueTaskComm === 'function'
      && typeof this.store.listPendingTaskComms === 'function'
      && typeof this.store.updateTaskCommDelivery === 'function'
    );
  }

  enqueue({
    taskId,
    conversationId,
    eventType = 'progress',
    eventId = null,
    text,
    channel = 'whatsapp',
    quoteMessageId = null,
    fromMe = false,
    dedupeKey = null,
    metadata = null
  }) {
    if (!taskId || !conversationId || !String(text || '').trim()) {
      return [];
    }
    const leakCheck = detectLeakedInternalOutput(text);
    if (leakCheck.leaked) {
      this.logger?.warn?.('TASK_COMM', 'Blocked leaked internal output before delivery enqueue', {
        taskId: String(taskId).slice(0, 8),
        eventType,
        reason: leakCheck.reason
      });
      return [];
    }
    const baseKey = dedupeKey || `taskcomm:${taskId}:${eventType}:${eventId || randomUUID().slice(0, 10)}`;
    const chunks = splitMessageForWhatsApp(text, this.maxChars);
    const nowIso = new Date().toISOString();
    const created = [];

    for (let idx = 0; idx < chunks.length; idx += 1) {
      const chunkKey = chunks.length > 1 ? `${baseKey}:part:${idx + 1}` : baseKey;
      const item = {
        dedupeKey: chunkKey,
        taskId: String(taskId),
        conversationId: String(conversationId),
        channel: String(channel || 'whatsapp'),
        eventType: String(eventType || 'progress'),
        text: chunks[idx],
        quoteMessageId: idx === 0 ? (quoteMessageId || null) : null,
        fromMe: idx === 0 ? Boolean(fromMe) : false,
        status: 'pending',
        attempts: 0,
        maxAttempts: this.maxAttempts,
        nextAttemptAt: nowIso,
        sentMessageId: null,
        lastError: null,
        metadata: metadata && typeof metadata === 'object' ? { ...metadata, chunkIndex: idx + 1, chunkTotal: chunks.length } : { chunkIndex: idx + 1, chunkTotal: chunks.length },
        createdAt: nowIso,
        updatedAt: nowIso
      };

      if (this._hasStoreQueue()) {
        const saved = this.store.enqueueTaskComm(item);
        if (saved && saved.inserted !== false) created.push(saved);
      } else {
        if (!this.memoryQueue.has(chunkKey)) {
          this.memoryQueue.set(chunkKey, item);
          created.push(item);
        }
      }
    }

    return created;
  }

  _saveUpdate(item) {
    if (this._hasStoreQueue()) {
      this.store.updateTaskCommDelivery(item);
      return;
    }
    if (this.memoryQueue.has(item.dedupeKey)) {
      this.memoryQueue.set(item.dedupeKey, { ...item });
    }
  }

  _listDue(nowIso, limit = 25) {
    if (this._hasStoreQueue()) {
      return this.store.listPendingTaskComms({ nowIso, limit });
    }
    return [...this.memoryQueue.values()]
      .filter(item => (item.status === 'pending' || item.status === 'retrying') && item.nextAttemptAt <= nowIso)
      .slice(0, limit);
  }

  async _attemptItem(item, nowMs = Date.now()) {
    if (typeof this.deliverFn !== 'function') {
      return { ok: false, deferred: true, error: 'no_delivery_channel' };
    }
    if (item.status === 'sent') {
      return { ok: true, duplicate: true, messageId: item.sentMessageId || null };
    }

    const attempts = Number(item.attempts || 0) + 1;
    try {
      const res = await this.deliverFn({
        channel: item.channel,
        conversationId: item.conversationId,
        text: item.text,
        quoteMessageId: item.quoteMessageId,
        fromMe: item.fromMe,
        dedupeKey: item.dedupeKey,
        taskId: item.taskId,
        eventType: item.eventType,
        metadata: item.metadata
      });

      if (res?.ok || res?.duplicate) {
        const updated = {
          ...item,
          status: 'sent',
          attempts,
          sentMessageId: res.messageId || item.sentMessageId || null,
          lastError: null,
          updatedAt: new Date(nowMs).toISOString()
        };
        this._saveUpdate(updated);
        return { ok: true, messageId: updated.sentMessageId, duplicate: Boolean(res?.duplicate), item: updated };
      }

      if (res?.withheld) {
        const updated = {
          ...item,
          status: 'failed',
          attempts,
          lastError: redact(String(res.reason || 'withheld_by_policy')).slice(0, 300),
          updatedAt: new Date(nowMs).toISOString()
        };
        this._saveUpdate(updated);
        return { ok: false, permanent: true, error: updated.lastError, item: updated };
      }

      const errMsg = redact(String(res?.error || 'delivery_failed')).slice(0, 300);
      const exhausted = attempts >= Number(item.maxAttempts || this.maxAttempts);
      const delayMs = Math.min(MAX_RETRY_DELAY_MS, this.baseDelayMs * (2 ** Math.max(0, attempts - 1)));
      const updated = {
        ...item,
        status: exhausted ? 'failed' : 'retrying',
        attempts,
        nextAttemptAt: new Date(nowMs + delayMs).toISOString(),
        lastError: errMsg,
        updatedAt: new Date(nowMs).toISOString()
      };
      this._saveUpdate(updated);
      return { ok: false, retrying: !exhausted, error: errMsg, item: updated };
    } catch (error) {
      const errMsg = redact(String(error?.message || error || 'delivery_exception')).slice(0, 300);
      const exhausted = attempts >= Number(item.maxAttempts || this.maxAttempts);
      const delayMs = Math.min(MAX_RETRY_DELAY_MS, this.baseDelayMs * (2 ** Math.max(0, attempts - 1)));
      const updated = {
        ...item,
        status: exhausted ? 'failed' : 'retrying',
        attempts,
        nextAttemptAt: new Date(nowMs + delayMs).toISOString(),
        lastError: errMsg,
        updatedAt: new Date(nowMs).toISOString()
      };
      this._saveUpdate(updated);
      this.logger?.warn?.('TASK_COMM', 'Task update delivery failed; retained for retry', {
        taskId: String(item.taskId).slice(0, 8),
        attempts,
        retrying: !exhausted,
        error: errMsg
      });
      return { ok: false, retrying: !exhausted, error: errMsg, item: updated };
    }
  }

  async deliver(payload) {
    const items = this.enqueue(payload);
    if (items.length === 0) {
      return { ok: false, duplicate: true, delivered: 0, retained: 0, messageIds: [] };
    }
    const results = [];
    let delivered = 0;
    let retained = 0;
    const messageIds = [];
    for (const item of items) {
      const res = await this._attemptItem(item);
      results.push(res);
      if (res.ok) {
        delivered += 1;
        if (res.messageId) messageIds.push(res.messageId);
      } else if (res.retrying || res.deferred) {
        retained += 1;
      }
    }
    return {
      ok: delivered === items.length,
      partial: delivered > 0 && delivered < items.length,
      delivered,
      retained,
      messageIds,
      results
    };
  }

  async flushPending({ limit = 25, nowMs = Date.now() } = {}) {
    if (this.flushing) return { flushed: 0, sent: 0, retrying: 0, failed: 0 };
    this.flushing = true;
    try {
      const due = this._listDue(new Date(nowMs).toISOString(), limit);
      let sent = 0;
      let retrying = 0;
      let failed = 0;
      for (const item of due) {
        const res = await this._attemptItem(item, nowMs);
        if (res.ok) sent += 1;
        else if (res.retrying) retrying += 1;
        else failed += 1;
      }
      return { flushed: due.length, sent, retrying, failed };
    } finally {
      this.flushing = false;
    }
  }

  getPendingForTask(taskId) {
    if (this._hasStoreQueue() && typeof this.store.listPendingTaskComms === 'function') {
      return this.store.listPendingTaskComms({ taskId: String(taskId), limit: 50 });
    }
    return [...this.memoryQueue.values()].filter(i => i.taskId === String(taskId) && i.status !== 'sent');
  }
}
