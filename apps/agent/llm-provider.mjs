/**
 * EMMA Model Provider.
 *
 * Implements the LLM completion interface used by AgentRuntime.completeModelRequest:
 *   provider.complete(messages, tools, options) -> { text }
 *
 * Supports OpenAI, Anthropic, and any OpenAI-compatible endpoint (custom provider).
 * Reads API keys from process.env (OPENAI_API_KEY, ANTHROPIC_API_KEY, CUSTOM_API_KEY).
 */

import { createHmac } from 'node:crypto';
import {
  estimateRequestTokens,
  REQUEST_PRIORITY
} from '../server/lib/api-rate-regulator.mjs';

const DEFAULT_TIMEOUT_MS = 60_000;

function maskKey(key) {
  if (!key) return undefined;
  return key.slice(0, 4) + '•'.repeat(Math.max(0, key.length - 8)) + key.slice(-4);
}

export class ModelProvider {
  constructor({ settings, logger } = {}) {
    this.settings = settings || {};
    this.logger = logger;
    this._aborted = new Map();
  }

  setSettings(settings) {
    this.settings = settings || {};
  }

  /**
   * Complete a chat request. Returns { text } (no tool calling — plain text response).
   * On provider error, throws an Error with a .code for client-side handling.
   */
  async complete(messages, tools = [], options = {}) {
    const {
      logger = this.logger,
      settings: optSettings = this.settings,
      taskId, step, purpose = 'task',
      isStopping, abortSignal, requestOptions = {},
      rateRegulator, contextIntelligence, taskGoal, precisionSensitive, reasoningContext
    } = options;

    const settings = optSettings || {};
    const provider = String(settings.provider || 'openai').toLowerCase();
    const model = String(settings.model || 'gpt-4o-mini').trim();
    const endpoint = String(settings.endpoint || '').trim();
    const requestTimeoutMs = Number.isFinite(Number(settings.requestTimeoutMs))
      ? Number(settings.requestTimeoutMs)
      : DEFAULT_TIMEOUT_MS;

    if (isStopping && isStopping()) {
      const err = new Error('TASK_INTERRUPTED');
      err.code = 'TASK_INTERRUPTED';
      throw err;
    }

    const systemPrompt = messages.find(m => m.role === 'system')?.content || '';
    const userMessages = messages.filter(m => m.role !== 'system');
    const lastUser = userMessages[userMessages.length - 1]?.content || '';

    let result;
    let reservation = null;
    const poolMetadata = {};

    try {
      // Admission control via ApiTrafficRegulator
      if (rateRegulator && typeof rateRegulator.acquire === 'function') {
          // Native execution rate regulation
          let estTokens = { inputTokens: 0, outputTokens: 4096, totalTokens: 4096 };
          if (rateRegulator && typeof rateRegulator.acquire === 'function') {
            estTokens = estimateRequestTokens(messages, tools, {
              provider, model, endpoint,
              defaultOutputTokens: 4096,
              effort: precisionSensitive ? 'high' : 'medium',
              purpose
            });
            reservation = await rateRegulator.acquire({
              provider,
              endpoint,
              model,
              estInputTokens: estTokens.inputTokens,
              estOutputTokens: estTokens.outputTokens,
              taskId,
              priority: precisionSensitive ? REQUEST_PRIORITY.interactive : REQUEST_PRIORITY.normal,
              timeoutMs: requestTimeoutMs
            });
          }
      }

      if (provider === 'anthropic') {
        result = await this._completeAnthropic({ systemPrompt, userMessages, model, endpoint, requestTimeoutMs, logger, abortSignal, rateRegulator, poolMetadata });
      } else if (provider === 'custom') {
        result = await this._completeOpenAICompatible({ systemPrompt, userMessages, model, endpoint, requestTimeoutMs, logger, abortSignal, isCustom: true, rateRegulator, poolMetadata });
      } else {
        result = await this._completeOpenAICompatible({ systemPrompt, userMessages, model, endpoint, requestTimeoutMs, logger, abortSignal, rateRegulator, poolMetadata });
      }

      // Reconcile actual token usage with the regulator
      if (reservation && typeof reservation.reconcileUsage === 'function') {
        const usage = result && result.usage ? result.usage : estTokens;
        reservation.reconcileUsage(usage);
      }
    } catch (error) {
      // Release reservation on error
      if (reservation && typeof reservation.release === 'function') {
        try { reservation.release(); } catch {}
      }
      error.taskId = taskId;
      error.step = step;
      error.purpose = purpose;
      throw error;
    }

    if (isStopping && isStopping()) {
      const err = new Error('TASK_INTERRUPTED');
      err.code = 'TASK_INTERRUPTED';
      throw err;
    }

    return { text: result.text || '' };
  }

  // -------------------------------------------------------------------------
  // OpenAI-compatible (includes OpenAI official + any custom base URL)
  // -------------------------------------------------------------------------
  async _completeOpenAICompatible({ systemPrompt, userMessages, model, endpoint, requestTimeoutMs, logger, abortSignal, isCustom = false, rateRegulator, poolMetadata }) {
    const apiKey = isCustom ? process.env.CUSTOM_API_KEY : process.env.OPENAI_API_KEY;
    if (!apiKey) {
      const err = new Error(`API key not configured for ${isCustom ? 'custom' : 'openai'} provider`);
      err.code = isCustom ? 'PROVIDER_API_KEY_MISSING' : 'PROVIDER_API_KEY_MISSING';
      throw err;
    }

    const baseUrl = (endpoint || (isCustom ? '' : 'https://api.openai.com/v1')).replace(/\/$/, '');
    const url = `${baseUrl}/chat/completions`;

    const messages = [];
    if (systemPrompt) messages.push({ role: 'system', content: systemPrompt });
    for (const m of userMessages) {
      if (m.role === 'user' && typeof m.content === 'string') messages.push({ role: 'user', content: m.content });
      else if (m.role === 'assistant' && typeof m.content === 'string') messages.push({ role: 'assistant', content: m.content });
    }

    const body = JSON.stringify({
      model,
      messages,
      temperature: 0.7,
      max_tokens: 4096,
      stream: false
    });

    const controller = new AbortController();
    const signal = abortSignal || controller.signal;
    const timeoutId = setTimeout(() => controller.abort(), requestTimeoutMs).unref?.();

    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`
        },
        body,
        signal
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        const err = new Error(`Provider returned ${res.status}: ${errText.slice(0, 200)}`);
        err.code = res.status === 401 ? 'PROVIDER_AUTH_FAILED'
          : res.status === 429 ? 'PROVIDER_RATE_LIMITED'
          : res.status >= 500 ? 'PROVIDER_UNREACHABLE'
          : 'PROVIDER_BAD_REQUEST';
        err.status = res.status;
        throw err;
      }

      const data = await res.json();
      const choice = data.choices?.[0];
      const text = choice?.message?.content || '';
      return { text };
    } finally {
      clearTimeout(timeoutId);
    }
  }

  // -------------------------------------------------------------------------
  // Anthropic
  // -------------------------------------------------------------------------
  async _completeAnthropic({ systemPrompt, userMessages, model, endpoint, requestTimeoutMs, logger, abortSignal }) {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) {
      const err = new Error('API key not configured for anthropic provider');
      err.code = 'PROVIDER_API_KEY_MISSING';
      throw err;
    }

    const baseUrl = (endpoint || 'https://api.anthropic.com/v1').replace(/\/$/, '');
    const url = `${baseUrl}/messages`;

    const messages = userMessages.filter(m => m.role === 'user' || m.role === 'assistant')
      .map(m => ({ role: m.role, content: m.content }));

    const body = JSON.stringify({
      model,
      system: systemPrompt || undefined,
      messages,
      max_tokens: 4096,
      temperature: 0.7
    });

    const controller = new AbortController();
    const signal = abortSignal || controller.signal;
    const timeoutId = setTimeout(() => controller.abort(), requestTimeoutMs).unref?.();

    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01'
        },
        body,
        signal
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        const err = new Error(`Provider returned ${res.status}: ${errText.slice(0, 200)}`);
        err.code = res.status === 401 ? 'PROVIDER_AUTH_FAILED'
          : res.status === 429 ? 'PROVIDER_RATE_LIMITED'
          : res.status >= 500 ? 'PROVIDER_UNREACHABLE'
          : 'PROVIDER_BAD_REQUEST';
        err.status = res.status;
        throw err;
      }

      const data = await res.json();
      const text = Array.isArray(data.content)
        ? data.content.map(c => c.type === 'text' ? (c.text || '') : '').join('')
        : (data.content || '');
      return { text };
    } finally {
      clearTimeout(timeoutId);
    }
  }
}

export function createModelProvider({ settings, logger } = {}) {
  return new ModelProvider({ settings, logger });
}
