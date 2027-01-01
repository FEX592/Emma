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

const REASONING_MODEL_RE = /(?:^|\/|-)(?:o1|o3|o4|gpt-5|gpt-oss|nemotron|r1)(?:$|-|\.|_)|deepseek-r1|qwq|reasoner|thinking|kimi-k2|glm-[45]\.|gemini-(?:2\.5|3)|qwen3|grok-3-mini/i;
const STRICT_OPENAI_REASONING_RE = /(?:^|\/)(?:o1|o3|o4|gpt-5)(?:$|-|\.)/i;

function stripThinkingForRetryCheck(text = '') {
  return String(text || '')
    .replace(/<(?:think|thinking|thought|reasoning|analysis|scratchpad|reflection|inner_monologue)\b[^>]*>[\s\S]*?<\/(?:think|thinking|thought|reasoning|analysis|scratchpad|reflection|inner_monologue)>/gi, '')
    .replace(/<(?:think|thinking|thought|reasoning|analysis|scratchpad|reflection|inner_monologue)\b[^>]*>[\s\S]*$/gi, '')
    .replace(/^[\s\S]*<\/(?:think|thinking|thought|reasoning|analysis|scratchpad|reflection|inner_monologue)\s*>/i, '')
    .trim();
}

export function isReasoningModel(model = '', learnedModels = null) {
  const m = String(model || '').trim();
  if (!m) return false;
  if (learnedModels && learnedModels.has(m.toLowerCase())) return true;
  return REASONING_MODEL_RE.test(m);
}

export function buildRequestProfile({ purpose = 'task', model = '', requestOptions = {}, learnedReasoningModels = null } = {}) {
  const opts = requestOptions && typeof requestOptions === 'object' ? requestOptions : {};
  const p = String(purpose || 'task').toLowerCase();
  const reasoning = isReasoningModel(model, learnedReasoningModels);
  const strictReasoning = STRICT_OPENAI_REASONING_RE.test(String(model || '').trim());

  let maxTokens = reasoning ? 8192 : 4096;
  let temperature = 0.7;
  let jsonMode = false;

  if (p === 'screening' || p === 'triage' || p === 'classify') {
    maxTokens = reasoning ? 4096 : 1024;
    temperature = 0.1;
    jsonMode = true;
  } else if (p === 'notification' || p === 'summary' || p === 'review' || p === 'comm') {
    maxTokens = reasoning ? 2560 : 1024;
    temperature = 0.3;
    jsonMode = p === 'notification' || p === 'comm';
  }

  if (Number.isFinite(Number(opts.maxTokens)) && Number(opts.maxTokens) > 0) {
    maxTokens = Math.min(32768, Math.max(64, Math.round(Number(opts.maxTokens))));
  }
  if (Number.isFinite(Number(opts.temperature))) {
    temperature = Math.min(2, Math.max(0, Number(opts.temperature)));
  }
  if (typeof opts.jsonMode === 'boolean') {
    jsonMode = opts.jsonMode;
  }

  return {
    purpose: p,
    maxTokens,
    temperature: strictReasoning ? null : temperature,
    jsonMode,
    useMaxCompletionTokens: strictReasoning,
    reasoning
  };
}

export class ModelProvider {
  constructor({ settings, logger } = {}) {
    this.settings = settings || {};
    this.logger = logger;
    this.requiresEnvCredentials = true;
    this._aborted = new Map();
    this._reasoningModels = new Set();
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

    const profile = buildRequestProfile({ purpose, model, requestOptions, learnedReasoningModels: this._reasoningModels });

    try {
      // Admission control via ApiTrafficRegulator
      if (rateRegulator && typeof rateRegulator.acquire === 'function') {
          // Native execution rate regulation
          estTokens = estimateRequestTokens(messages, tools, {
              provider, model, endpoint,
              defaultOutputTokens: profile.maxTokens,
              effort: precisionSensitive ? 'high' : (profile.purpose === 'screening' ? 'low' : 'medium'),
              purpose
            });
            reservation = await rateRegulator.acquire({
              provider,
              endpoint,
              model,
              estimatedInputTokens: estTokens.inputTokens,
              estimatedOutputTokens: estTokens.outputTokens,
              taskId,
              priority: (precisionSensitive || profile.purpose === 'screening') ? 'interactive' : 'normal',
              timeoutMs: requestTimeoutMs
            });
      }

      if (provider === 'anthropic') {
        result = await this._completeAnthropic({ systemPrompt, userMessages, tools, model, endpoint, requestTimeoutMs, logger, abortSignal, profile, rateRegulator, poolMetadata });
      } else if (provider === 'custom') {
        result = await this._completeOpenAICompatible({ systemPrompt, userMessages, tools, model, endpoint, requestTimeoutMs, logger, abortSignal, isCustom: true, profile, rateRegulator, poolMetadata });
      } else {
        result = await this._completeOpenAICompatible({ systemPrompt, userMessages, tools, model, endpoint, requestTimeoutMs, logger, abortSignal, profile, rateRegulator, poolMetadata });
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

    return {
      text: result.text || '',
      toolCalls: result.toolCalls,
      ...(result.finishReason ? { finishReason: result.finishReason } : {}),
      ...(result.hasReasoning ? { hasReasoning: true } : {}),
      ...(result.refusal ? { refusal: result.refusal } : {})
    };
  }

  // -------------------------------------------------------------------------
  // OpenAI-compatible (includes OpenAI official + any custom base URL)
  // -------------------------------------------------------------------------
  async _completeOpenAICompatible({ systemPrompt, userMessages, tools = [], model, endpoint, requestTimeoutMs, logger, abortSignal, isCustom = false, profile = null, rateRegulator, poolMetadata }) {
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

    const activeProfile = profile || buildRequestProfile({ model });
    const hasTools = Array.isArray(tools) && tools.length > 0;
    const payload = {
      model,
      messages,
      stream: false,
      ...(activeProfile.useMaxCompletionTokens
        ? { max_completion_tokens: activeProfile.maxTokens }
        : { max_tokens: activeProfile.maxTokens }),
      ...(activeProfile.temperature !== null ? { temperature: activeProfile.temperature } : {}),
      ...(activeProfile.jsonMode && !hasTools ? { response_format: { type: 'json_object' } } : {}),
      ...(hasTools ? { tools: tools.map(t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.arguments || { type: 'object', properties: {} } } })), tool_choice: 'auto' } : {})
    };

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

    const postOnce = async (reqPayload) => fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`
      },
      body: JSON.stringify(reqPayload),
      signal: controller.signal
    });

    try {
      let res = await postOnce(payload);

      // Compatibility fallback: some OpenAI-compatible endpoints reject response_format, temperature, or max_completion_tokens
      if (!res.ok && res.status === 400) {
        const errText = await res.text().catch(() => '');
        const fallbackPayload = { ...payload };
        let modified = false;
        if (/response_format|json_object/i.test(errText) && fallbackPayload.response_format) {
          delete fallbackPayload.response_format;
          modified = true;
        }
        if (/temperature/i.test(errText) && 'temperature' in fallbackPayload) {
          delete fallbackPayload.temperature;
          modified = true;
        }
        if (/max_completion_tokens/i.test(errText) && 'max_completion_tokens' in fallbackPayload) {
          fallbackPayload.max_tokens = fallbackPayload.max_completion_tokens;
          delete fallbackPayload.max_completion_tokens;
          modified = true;
        } else if (/max_tokens/i.test(errText) && /max_completion_tokens|unsupported/i.test(errText) && 'max_tokens' in fallbackPayload) {
          fallbackPayload.max_completion_tokens = fallbackPayload.max_tokens;
          delete fallbackPayload.max_tokens;
          modified = true;
        }
        if (modified) {
          logger?.warn?.('MODEL', 'Retrying provider request after removing unsupported parameter', { model, purpose: activeProfile.purpose });
          res = await postOnce(fallbackPayload);
        } else {
          const err = new Error(`Provider returned ${res.status}: ${errText.slice(0, 200)}`);
          err.code = 'PROVIDER_BAD_REQUEST';
          err.status = res.status;
          throw err;
        }
      }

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

      const extractChoice = (data) => {
        const choice = data?.choices?.[0];
        const msg = choice?.message;
        const rawContent = msg?.content;
        let text = typeof rawContent === 'string'
          ? rawContent
          : Array.isArray(rawContent)
            ? rawContent.map(part => {
                if (typeof part === 'string') return part;
                if (part && typeof part.text === 'string' && part.type !== 'thinking' && part.type !== 'reasoning') return part.text;
                return '';
              }).join('')
            : '';
        if (!text.trim()) {
          if (typeof choice?.text === 'string' && choice.text.trim()) text = choice.text;
          else if (typeof data?.output_text === 'string' && data.output_text.trim()) text = data.output_text;
          else if (typeof data?.text === 'string' && data.text.trim()) text = data.text;
        }
        const toolCalls = Array.isArray(msg?.tool_calls) ? msg.tool_calls : null;
        const finishReason = typeof choice?.finish_reason === 'string' ? choice.finish_reason : null;
        const hasReasoning = Boolean(
          (typeof msg?.reasoning_content === 'string' && msg.reasoning_content.trim())
          || (typeof msg?.reasoning === 'string' && msg.reasoning.trim())
          || /<(?:think|thinking|reasoning)\b/i.test(text)
        );
        const refusal = typeof msg?.refusal === 'string' && msg.refusal.trim() ? msg.refusal.trim().slice(0, 240) : null;
        const rawUsage = data?.usage;
        const usage = rawUsage && typeof rawUsage === 'object'
          ? {
              inputTokens: Number(rawUsage.prompt_tokens) || 0,
              outputTokens: Number(rawUsage.completion_tokens) || 0,
              totalTokens: Number(rawUsage.total_tokens) || ((Number(rawUsage.prompt_tokens) || 0) + (Number(rawUsage.completion_tokens) || 0))
            }
          : null;
        return { text, toolCalls, finishReason, hasReasoning, refusal, usage };
      };

      let parsed = extractChoice(await res.json());
      if (parsed.hasReasoning && model) {
        this._reasoningModels?.add(String(model).trim().toLowerCase());
      }

      // If a reasoning/unknown model hit length OR returned empty/thinking-only output on a short JSON call, retry once with a larger budget
      const isShortStructuredPurpose = ['screening', 'triage', 'classify', 'notification', 'comm'].includes(activeProfile.purpose);
      const visibleText = stripThinkingForRetryCheck(parsed.text);
      if (
        isShortStructuredPurpose
        && (!parsed.toolCalls || parsed.toolCalls.length === 0)
        && (parsed.finishReason === 'length' || (!visibleText && (parsed.hasReasoning || parsed.finishReason !== 'content_filter')))
      ) {
        const nextMaxTokens = Math.min(8192, Math.max(2048, activeProfile.maxTokens * 2));
        const retryMessages = [
          ...messages,
          { role: 'system', content: 'Keep internal reasoning minimal and output ONLY a single compact valid JSON object immediately. No markdown fences, no commentary.' }
        ];
        const retryPayload = {
          ...payload,
          messages: retryMessages,
          ...(activeProfile.useMaxCompletionTokens
            ? { max_completion_tokens: nextMaxTokens }
            : { max_tokens: nextMaxTokens })
        };
        logger?.warn?.('MODEL', 'Retrying empty or truncated structured response with larger token budget', {
          model,
          purpose: activeProfile.purpose,
          finishReason: parsed.finishReason || 'unknown',
          previousMaxTokens: activeProfile.maxTokens,
          nextMaxTokens
        });
        const retryRes = await postOnce(retryPayload);
        if (retryRes.ok) {
          const retryParsed = extractChoice(await retryRes.json());
          if (stripThinkingForRetryCheck(retryParsed.text) || (retryParsed.toolCalls && retryParsed.toolCalls.length > 0)) {
            parsed = retryParsed;
          }
        }
      }

      const { text, toolCalls, finishReason, hasReasoning, refusal, usage } = parsed;
      if (!text.trim() && (!toolCalls || toolCalls.length === 0)) {
        logger?.warn?.('MODEL', 'Provider returned empty content', {
          model,
          purpose: activeProfile.purpose,
          finishReason: finishReason || 'unknown',
          hasReasoning,
          ...(refusal ? { refusal } : {}),
          ...(usage ? { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens } : {})
        });
      }
      return { text, toolCalls, finishReason, hasReasoning, refusal, ...(usage ? { usage } : {}) };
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
  async _completeAnthropic({ systemPrompt, userMessages, tools = [], model, endpoint, requestTimeoutMs, logger, abortSignal, profile = null }) {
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

    const activeProfile = profile || buildRequestProfile({ model });
    const body = JSON.stringify({
      model,
      system: systemPrompt || undefined,
      messages,
      max_tokens: activeProfile.maxTokens,
      ...(activeProfile.temperature !== null ? { temperature: activeProfile.temperature } : {}),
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

    const postAnthropicOnce = async (reqObj) => fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify(reqObj),
      signal: controller.signal
    });

    try {
      const payloadObj = JSON.parse(body);
      let res = await postAnthropicOnce(payloadObj);

      if (!res.ok && res.status === 400) {
        const errText = await res.text().catch(() => '');
        if (/temperature/i.test(errText) && 'temperature' in payloadObj) {
          delete payloadObj.temperature;
          logger?.warn?.('MODEL', 'Retrying Anthropic request without temperature', { model, purpose: activeProfile.purpose });
          res = await postAnthropicOnce(payloadObj);
        } else {
          const err = new Error(`Provider returned ${res.status}: ${errText.slice(0, 200)}`);
          err.code = 'PROVIDER_BAD_REQUEST';
          err.status = res.status;
          throw err;
        }
      }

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

      const extractAnthropic = (data) => {
        const text = Array.isArray(data?.content)
          ? data.content.map(c => (c?.type === 'text' ? (c.text || '') : '')).join('')
          : (typeof data?.content === 'string' ? data.content : '');
        const anthropicToolCalls = Array.isArray(data?.content)
          ? data.content.filter(c => c?.type === 'tool_use').map(c => ({
              id: c.id,
              function: { name: c.name, arguments: JSON.stringify(c.input || {}) },
              type: 'function'
            }))
          : null;
        const finishReason = typeof data?.stop_reason === 'string' ? data.stop_reason : null;
        const hasReasoning = Array.isArray(data?.content) && data.content.some(c => c?.type === 'thinking');
        const rawUsage = data?.usage;
        const usage = rawUsage && typeof rawUsage === 'object'
          ? {
              inputTokens: Number(rawUsage.input_tokens) || 0,
              outputTokens: Number(rawUsage.output_tokens) || 0,
              totalTokens: (Number(rawUsage.input_tokens) || 0) + (Number(rawUsage.output_tokens) || 0)
            }
          : null;
        return { text, toolCalls: anthropicToolCalls, finishReason, hasReasoning, usage };
      };

      let parsed = extractAnthropic(await res.json());
      const isShortStructuredPurpose = ['screening', 'triage', 'classify', 'notification', 'comm'].includes(activeProfile.purpose);
      if (
        isShortStructuredPurpose
        && (!parsed.toolCalls || parsed.toolCalls.length === 0)
        && (parsed.finishReason === 'max_tokens' || !stripThinkingForRetryCheck(parsed.text))
      ) {
        const nextMaxTokens = Math.min(8192, Math.max(2048, activeProfile.maxTokens * 2));
        const retryObj = {
          ...payloadObj,
          max_tokens: nextMaxTokens,
          system: `${payloadObj.system || ''}\nOutput ONLY a single compact valid JSON object immediately. No markdown fences, no commentary.`.trim()
        };
        logger?.warn?.('MODEL', 'Retrying empty or truncated Anthropic structured response', {
          model,
          purpose: activeProfile.purpose,
          finishReason: parsed.finishReason || 'unknown',
          nextMaxTokens
        });
        const retryRes = await postAnthropicOnce(retryObj);
        if (retryRes.ok) {
          const retryParsed = extractAnthropic(await retryRes.json());
          if (stripThinkingForRetryCheck(retryParsed.text) || (retryParsed.toolCalls && retryParsed.toolCalls.length > 0)) {
            parsed = retryParsed;
          }
        }
      }
      const { text, toolCalls: anthropicToolCalls, finishReason, hasReasoning, usage } = parsed;
      if (!text.trim() && (!anthropicToolCalls || anthropicToolCalls.length === 0)) {
        logger?.warn?.('MODEL', 'Anthropic provider returned empty content', {
          model,
          finishReason: finishReason || 'unknown',
          hasReasoning,
          ...(usage ? { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens } : {})
        });
      }
      return { text, toolCalls: anthropicToolCalls, finishReason, hasReasoning, ...(usage ? { usage } : {}) };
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
