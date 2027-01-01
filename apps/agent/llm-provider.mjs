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
    this.requiresEnvCredentials = true;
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
    let estTokens = { inputTokens: 0, outputTokens: 4096, totalTokens: 4096 };

    try {
      // Admission control via ApiTrafficRegulator
      if (rateRegulator && typeof rateRegulator.acquire === 'function') {
          // Native execution rate regulation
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
              estimatedInputTokens: estTokens.inputTokens,
              estimatedOutputTokens: estTokens.outputTokens,
              taskId,
              priority: precisionSensitive ? 'interactive' : 'normal',
              timeoutMs: requestTimeoutMs
            });
      }

      if (provider === 'anthropic') {
        result = await this._completeAnthropic({ systemPrompt, userMessages, tools, model, endpoint, requestTimeoutMs, logger, abortSignal, rateRegulator, poolMetadata });
      } else if (provider === 'custom') {
        result = await this._completeOpenAICompatible({ systemPrompt, userMessages, tools, model, endpoint, requestTimeoutMs, logger, abortSignal, isCustom: true, rateRegulator, poolMetadata });
      } else {
        result = await this._completeOpenAICompatible({ systemPrompt, userMessages, tools, model, endpoint, requestTimeoutMs, logger, abortSignal, rateRegulator, poolMetadata });
      }

      // Reconcile actual token usage with the regulator
      if (reservation && typeof reservation.reconcileUsage === 'function') {
        const usage = result && result.usage ? result.usage : estTokens;
        reservation.reconcileUsage(usage);
      }
    } catch (error) {
      error.taskId = taskId;
      error.step = step;
      error.purpose = purpose;
      throw error;
    } finally {
      if (reservation && typeof reservation.release === 'function') {
        try { reservation.release(); } catch {}
      }
    }

    if (isStopping && isStopping()) {
      const err = new Error('TASK_INTERRUPTED');
      err.code = 'TASK_INTERRUPTED';
      throw err;
    }

    return { text: result.text || '', toolCalls: result.toolCalls };
  }

  // -------------------------------------------------------------------------
  // OpenAI-compatible (includes OpenAI official + any custom base URL)
  // -------------------------------------------------------------------------
  async _completeOpenAICompatible({ systemPrompt, userMessages, tools = [], model, endpoint, requestTimeoutMs, logger, abortSignal, isCustom = false, rateRegulator, poolMetadata }) {
    const apiKey = isCustom ? process.env.CUSTOM_API_KEY : process.env.OPENAI_API_KEY;
    if (!apiKey) {
      const err = new Error(`API key not configured for ${isCustom ? 'custom' : 'openai'} provider`);
      err.code = 'PROVIDER_API_KEY_MISSING';
      throw err;
    }

    const baseUrl = (endpoint || (isCustom ? '' : 'https://api.openai.com/v1')).replace(/\/$/, '');
    if (!baseUrl) {
      const err = new Error('Endpoint URL is required for the custom provider');
      err.code = 'PROVIDER_ENDPOINT_MISSING';
      throw err;
    }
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
      stream: false,
      ...(tools && tools.length > 0 ? { tools: tools.map(t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.arguments || { type: 'object', properties: {} } } })), tool_choice: 'required'} : {})
    });

    const controller = new AbortController();
    let timedOut = false;
    const onCallerAbort = () => controller.abort(abortSignal?.reason);
    if (abortSignal) {
      if (abortSignal.aborted) controller.abort(abortSignal.reason);
      else abortSignal.addEventListener('abort', onCallerAbort, { once: true });
    }
    const timeoutId = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error('Request timed out'));
    }, requestTimeoutMs);

    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`
        },
        body,
        signal: controller.signal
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
      const toolCalls = Array.isArray(choice?.message?.tool_calls) ? choice.message.tool_calls : null;
      const rawUsage = data.usage;
      const usage = rawUsage && typeof rawUsage === 'object'
        ? {
            inputTokens: Number(rawUsage.prompt_tokens) || 0,
            outputTokens: Number(rawUsage.completion_tokens) || 0,
            totalTokens: Number(rawUsage.total_tokens) || ((Number(rawUsage.prompt_tokens) || 0) + (Number(rawUsage.completion_tokens) || 0))
          }
        : null;
      return { text, toolCalls, ...(usage ? { usage } : {}) };
    } catch (err) {
      if (err?.code) throw err;
      if (timedOut) {
        const e = new Error(`Provider request timed out after ${requestTimeoutMs}ms`);
        e.code = 'PROVIDER_TIMEOUT';
        throw e;
      }
      if (abortSignal?.aborted || err?.name === 'AbortError') {
        const e = new Error('Provider request was aborted');
        e.code = 'TASK_INTERRUPTED';
        throw e;
      }
      const e = new Error(`Provider request failed: ${err?.message || String(err)}`);
      e.code = 'PROVIDER_UNREACHABLE';
      throw e;
    } finally {
      clearTimeout(timeoutId);
      if (abortSignal) abortSignal.removeEventListener('abort', onCallerAbort);
    }
  }

  // -------------------------------------------------------------------------
  // Anthropic
  // -------------------------------------------------------------------------
  async _completeAnthropic({ systemPrompt, userMessages, tools = [], model, endpoint, requestTimeoutMs, logger, abortSignal }) {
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
      temperature: 0.7,
      ...(tools && tools.length > 0 ? { tools: tools.map(t => ({ name: t.name, description: t.description, input_schema: t.arguments || { type: 'object', properties: {} } }))} : {})
    });

    const controller = new AbortController();
    let timedOut = false;
    const onCallerAbort = () => controller.abort(abortSignal?.reason);
    if (abortSignal) {
      if (abortSignal.aborted) controller.abort(abortSignal.reason);
      else abortSignal.addEventListener('abort', onCallerAbort, { once: true });
    }
    const timeoutId = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error('Request timed out'));
    }, requestTimeoutMs);

    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01'
        },
        body,
        signal: controller.signal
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
      const anthropicToolCalls = Array.isArray(data.content)
        ? data.content.filter(c => c.type === 'tool_use').map(c => ({
            id: c.id,
            function: { name: c.name, arguments: JSON.stringify(c.input || {}) },
            type: 'function'
          }))
        : null;
      const rawUsage = data.usage;
      const usage = rawUsage && typeof rawUsage === 'object'
        ? {
            inputTokens: Number(rawUsage.input_tokens) || 0,
            outputTokens: Number(rawUsage.output_tokens) || 0,
            totalTokens: (Number(rawUsage.input_tokens) || 0) + (Number(rawUsage.output_tokens) || 0)
          }
        : null;
      return { text, toolCalls: anthropicToolCalls, ...(usage ? { usage } : {}) };
    } catch (err) {
      if (err?.code) throw err;
      if (timedOut) {
        const e = new Error(`Provider request timed out after ${requestTimeoutMs}ms`);
        e.code = 'PROVIDER_TIMEOUT';
        throw e;
      }
      if (abortSignal?.aborted || err?.name === 'AbortError') {
        const e = new Error('Provider request was aborted');
        e.code = 'TASK_INTERRUPTED';
        throw e;
      }
      const e = new Error(`Provider request failed: ${err?.message || String(err)}`);
      e.code = 'PROVIDER_UNREACHABLE';
      throw e;
    } finally {
      clearTimeout(timeoutId);
      if (abortSignal) abortSignal.removeEventListener('abort', onCallerAbort);
    }
  }
}

export function createModelProvider({ settings, logger } = {}) {
  return new ModelProvider({ settings, logger });
}
