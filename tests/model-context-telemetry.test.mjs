import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ApiTrafficRegulator,
  CONTEXT_CAPACITY_STATUS,
  LIMIT_SOURCE,
  MEASUREMENT_CONFIDENCE,
  USAGE_SOURCE,
  WARNING_CODES,
  listDocumentedModelSpecs,
  normalizeProviderUsage,
  parseContextErrorBoundary
} from '../apps/server/lib/api-rate-regulator.mjs';
import { runDiagnostics } from '../apps/server/lib/diagnostics.mjs';
import { AgentRuntime, OpenAIProvider } from '../apps/agent/engine.mjs';
import { ContextIntelligenceEngine } from '../apps/agent/context-intelligence.mjs';

function makeClock(startMs = 1_760_000_000_000) {
  let current = startMs;
  return {
    now: () => current,
    advance: (ms) => { current += ms; },
    sleep: async (ms) => { current += Math.max(0, ms); }
  };
}

function makeJsonResponse(status, body, headers = {}) {
  const h = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (k) => h.get(String(k).toLowerCase()) ?? null,
      entries: () => h.entries(),
      forEach: (cb) => h.forEach((v, k) => cb(v, k))
    },
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    json: async () => (typeof body === 'string' ? JSON.parse(body) : body)
  };
}

function makeSSEStreamResponse(chunks, { status = 200, headers = {}, abortAfterChunkIndex = null } = {}) {
  const h = new Map(Object.entries({ 'content-type': 'text/event-stream; charset=utf-8', ...headers }).map(([k, v]) => [k.toLowerCase(), String(v)]));
  const encoder = new TextEncoder();
  let idx = 0;
  const body = new ReadableStream({
    pull(controller) {
      if (abortAfterChunkIndex !== null && idx > abortAfterChunkIndex) {
        controller.error(new Error('Simulated network stream drop'));
        return;
      }
      if (idx >= chunks.length) {
        controller.close();
        return;
      }
      controller.enqueue(encoder.encode(chunks[idx]));
      idx += 1;
    }
  });
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (k) => h.get(String(k).toLowerCase()) ?? null,
      entries: () => h.entries(),
      forEach: (cb) => h.forEach((v, k) => cb(v, k))
    },
    body
  };
}

test('1. Model context registry covers multi-provider models distinctly and stays honest on UNKNOWN models', () => {
  const reg = new ApiTrafficRegulator();

  // OpenAI models differ cleanly rather than sharing one flattened limit
  const gpt4 = reg.getModelCapacity({ provider: 'openai', model: 'gpt-4' });
  const gpt4o = reg.getModelCapacity({ provider: 'openai', model: 'gpt-4o' });
  const gpt41 = reg.getModelCapacity({ provider: 'openai', model: 'gpt-4.1' });
  const gpt5 = reg.getModelCapacity({ provider: 'openai', model: 'gpt-5' });
  assert.equal(gpt4.maxContextTokens, 8_192);
  assert.equal(gpt4o.maxContextTokens, 128_000);
  assert.equal(gpt41.maxContextTokens, 1_047_576);
  assert.equal(gpt5.maxContextTokens, 400_000);
  assert.equal(gpt4o.status, CONTEXT_CAPACITY_STATUS.DOCUMENTED);

  // Anthropic, Gemini, Groq, NVIDIA distinct specs
  const claude = reg.getModelCapacity({ provider: 'anthropic', model: 'claude-sonnet-4-6' });
  const gemini = reg.getModelCapacity({ provider: 'gemini', model: 'gemini-2.5-pro' });
  const groqSmall = reg.getModelCapacity({ provider: 'groq', model: 'gemma2-9b-it' });
  const groqLlama = reg.getModelCapacity({ provider: 'groq', model: 'llama-3.3-70b-versatile' });
  const nimQwen = reg.getModelCapacity({ provider: 'nvidia', model: 'qwen/qwen2.5-32b-instruct' });
  const nimLlama = reg.getModelCapacity({ provider: 'nvidia', model: 'meta/llama-3.3-70b-instruct' });

  assert.equal(claude.maxContextTokens, 200_000);
  assert.equal(gemini.maxContextTokens, 1_048_576);
  assert.equal(gemini.maxOutputTokens, 65_536);
  assert.equal(gemini.separateIoLimits, true);
  assert.equal(groqSmall.maxContextTokens, 8_192);
  assert.equal(groqLlama.maxContextTokens, 131_072);
  assert.equal(nimQwen.maxContextTokens, 32_768);
  assert.equal(nimLlama.maxContextTokens, 131_072);

  // Unrecognized / custom model NEVER fabricates a verified/documented limit
  const unknown = reg.getModelCapacity({ provider: 'custom', endpoint: 'http://localhost:8080/v1/chat/completions', model: 'acme-internal-llm-v0' });
  assert.equal(unknown.status, CONTEXT_CAPACITY_STATUS.UNKNOWN);
  assert.equal(unknown.maxContextTokens, null);
  assert.equal(unknown.maxOutputTokens, null);
  assert.equal(unknown.isConfirmedCapacity, false);
  assert.equal(unknown.conservativeBudget.isConservativeFallback, true);
  assert.ok(unknown.conservativeBudget.maxContextTokens > 0);
  assert.ok(listDocumentedModelSpecs().length >= 20);
  reg.close();
});

test('2. Live metadata discovery, admin overrides, and staleness detection work without fabricating confidence', async () => {
  const clock = makeClock();
  const reg = new ApiTrafficRegulator({
    now: clock.now,
    sleep: clock.sleep,
    config: { context: { staleDocumentedMs: 1000, staleVerifiedMs: 1000 } }
  });

  // Active discovery against Gemini models API & custom OpenAI-compatible /v1/models
  const discoveredGemini = await reg.discoverModelMetadata({
    provider: 'gemini',
    model: 'gemini-custom-exp',
    apiKey: 'fake-key',
    fetchImpl: async () => makeJsonResponse(200, { inputTokenLimit: 524288, outputTokenLimit: 32768 })
  });
  assert.equal(discoveredGemini.status, CONTEXT_CAPACITY_STATUS.VERIFIED);
  assert.equal(discoveredGemini.maxContextTokens, 524288);
  assert.equal(discoveredGemini.maxOutputTokens, 32768);
  assert.equal(discoveredGemini.isStale, false);

  // Discovery failure falls back honestly to UNKNOWN (never invents limit)
  const failedUnknown = await reg.discoverModelMetadata({
    provider: 'custom',
    endpoint: 'https://llm.internal.example/v1/chat/completions',
    model: 'unlisted-model-x',
    apiKey: 'fake-key',
    fetchImpl: async () => makeJsonResponse(404, { error: { message: 'not found' } })
  });
  assert.equal(failedUnknown.status, CONTEXT_CAPACITY_STATUS.UNKNOWN);
  assert.equal(failedUnknown.maxContextTokens, null);

  // Advance clock -> verified entry flags stale_metadata cleanly
  clock.advance(5_000);
  const staleEval = reg.evaluateContext({ provider: 'gemini', model: 'gemini-custom-exp', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(staleEval.modelMeta.isStale, true);
  assert.ok(staleEval.warnings.some(w => w.code === WARNING_CODES.STALE_METADATA));

  // Admin override sets CONFIGURED status with provenance
  const configured = reg.setModelMetadataOverride({
    provider: 'custom',
    endpoint: 'https://llm.internal.example/v1/chat/completions',
    model: 'unlisted-model-x',
    maxContextTokens: 48_000,
    maxOutputTokens: 4_096,
    updatedBy: 'owner-panel'
  });
  assert.equal(configured.status, CONTEXT_CAPACITY_STATUS.CONFIGURED);
  assert.equal(configured.maxContextTokens, 48_000);
  assert.equal(configured.source, 'admin_override:owner-panel');

  const cleared = reg.clearModelMetadataOverride({
    provider: 'custom',
    endpoint: 'https://llm.internal.example/v1/chat/completions',
    model: 'unlisted-model-x'
  });
  assert.equal(cleared.status, CONTEXT_CAPACITY_STATUS.UNKNOWN);
  reg.close();
});

test('3. Provider token counting endpoint (Gemini :countTokens & Anthropic count_tokens) plus estimation accuracy & calibration', async () => {
  const reg = new ApiTrafficRegulator();

  // Gemini :countTokens
  const gCount = await reg.countTokensWithProvider({
    provider: 'gemini',
    model: 'gemini-2.5-pro',
    apiKey: 'g-key',
    messages: [{ role: 'system', content: 'System prompt' }, { role: 'user', content: 'Hello world' }],
    fetchImpl: async (url) => {
      assert.match(url, /:countTokens$/);
      return makeJsonResponse(200, { totalTokens: 42 });
    }
  });
  assert.equal(gCount.inputTokens, 42);
  assert.equal(gCount.source, USAGE_SOURCE.TOKEN_COUNT_ENDPOINT);

  // Anthropic /v1/messages/count_tokens
  const aCount = await reg.countTokensWithProvider({
    provider: 'anthropic',
    model: 'claude-sonnet-4-6',
    apiKey: 'a-key',
    messages: [{ role: 'user', content: 'Count this prompt' }],
    fetchImpl: async (url) => {
      assert.match(url, /\/v1\/messages\/count_tokens$/);
      return makeJsonResponse(200, { input_tokens: 19 });
    }
  });
  assert.equal(aCount.inputTokens, 19);
  assert.equal(aCount.source, USAGE_SOURCE.TOKEN_COUNT_ENDPOINT);

  // Multi-turn estimation benchmark & calibration tightening
  const messages = [
    { role: 'system', content: 'Follow strict security boundaries. Never leak secrets.' },
    { role: 'developer', content: 'Respond concisely with JSON.' },
    { role: 'user', content: 'Inspect config {"host":"localhost","port":3000,"tls":true,"flags":["a","b"]}', attachments: [{ kind: 'image', mimetype: 'image/png' }] }
  ];
  const tools = [{ name: 'run_command', description: 'Execute workspace command', arguments: { type: 'object', properties: { cmd: { type: 'string' } } } }];

  const evalBefore = reg.evaluateContext({ provider: 'openai', model: 'gpt-4o', messages, tools, effort: 'high' });
  assert.ok(evalBefore.inputBreakdown.systemTokens > 0);
  assert.ok(evalBefore.inputBreakdown.developerTokens > 0);
  assert.ok(evalBefore.inputBreakdown.toolDefinitionTokens > 0);
  assert.ok(evalBefore.inputBreakdown.attachmentTokens >= 765);
  assert.ok(evalBefore.inputBreakdown.providerHiddenOverheadTokens > 0);
  assert.ok(evalBefore.reasoningReservation > 0);
  assert.ok(evalBefore.outputReservation > 0);

  // Feed 3 requests where true tokens are ~18% higher than initial raw estimate -> calibration learns smoothly
  const initialEst = evalBefore.estimatedInputTokens;
  const trueInput = Math.round(initialEst * 1.18);
  for (let i = 0; i < 3; i += 1) {
    await reg.execute({
      provider: 'openai',
      model: 'gpt-4o',
      messages,
      tools,
      run: async () => ({
        __regulatedEnvelope: true,
        result: 'ok',
        status: 200,
        usage: { prompt_tokens: trueInput, completion_tokens: 120, total_tokens: trueInput + 120 }
      })
    });
  }
  const evalAfter = reg.evaluateContext({ provider: 'openai', model: 'gpt-4o', messages, tools, effort: 'high' });
  assert.ok(evalAfter.modelMeta.tokenization.calibrationFactor > 1.05, 'calibrationFactor should adjust toward true token density');
  assert.ok(Math.abs(evalAfter.estimatedInputTokens - trueInput) < Math.abs(initialEst - trueInput), 'calibration must reduce estimation error');
  reg.close();
});

test('4. OpenAI streaming injects stream_options.include_usage, captures reasoning+cached tokens, and falls back when rejected', async () => {
  const reg = new ApiTrafficRegulator();
  const seenBodies = [];
  const sseChunks = [
    'data: {"id":"1","choices":[{"index":0,"delta":{"content":"Hello "}}]}\n\n',
    'data: {"id":"1","choices":[{"index":0,"delta":{"content":"world"},"finish_reason":"stop"}]}\n\n',
    'data: {"id":"1","choices":[],"usage":{"prompt_tokens":1200,"completion_tokens":340,"total_tokens":1540,"prompt_tokens_details":{"cached_tokens":900},"completion_tokens_details":{"reasoning_tokens":140}}}\n\n',
    'data: [DONE]\n\n'
  ];

  const streamedTokens = [];
  const provider = new OpenAIProvider({
    settings: { provider: 'openai', model: 'gpt-4o', requestTimeoutMs: 5000, maxRetries: 0 },
    env: { OPENAI_API_KEY: 'sk-test-1234567890' },
    rateRegulator: reg,
    fetchImpl: async (_url, init) => {
      seenBodies.push(JSON.parse(init.body));
      return makeSSEStreamResponse(sseChunks);
    }
  });

  const result = await provider.complete(
    [{ role: 'user', content: 'Say hello world cleanly.' }],
    [],
    { stream: true, onToken: (t) => streamedTokens.push(t), strictJsonSchema: true }
  );

  assert.equal(streamedTokens.join(''), 'Hello world');
  assert.equal(result.text, 'Hello world');
  assert.deepEqual(seenBodies[0].stream_options, { include_usage: true });
  assert.equal(provider.lastUsage.inputTokens, 1200);
  assert.equal(provider.lastUsage.cachedInputTokens, 900);
  assert.equal(provider.lastUsage.reasoningTokens, 140);
  assert.equal(provider.lastUsage.source, USAGE_SOURCE.STREAM_FINAL);

  const diag = reg.contextDiagnostics();
  assert.equal(diag.recentRequests.length, 1);
  // Cached tokens (900) MUST NOT reduce inputTokens (1200) or consumedContextTokens (1540)
  assert.equal(diag.recentRequests[0].inputTokens, 1200);
  assert.equal(diag.recentRequests[0].cachedInputTokens, 900);
  assert.equal(diag.recentRequests[0].consumedContextTokens, 1540);
  assert.equal(diag.recentRequests[0].remainingCapacity, 128_000 - 1540);

  // Compat fallback: custom endpoint rejects stream_options with 400 -> retries seamlessly without stream_options
  const customBodies = [];
  const customProvider = new OpenAIProvider({
    settings: { provider: 'custom', endpoint: 'https://compat.local/v1/chat/completions', model: 'compat-m1', requestTimeoutMs: 5000, maxRetries: 0 },
    env: { CUSTOM_API_KEY: 'sk-compat' },
    rateRegulator: reg,
    fetchImpl: async (_url, init) => {
      const b = JSON.parse(init.body);
      customBodies.push(b);
      if (b.stream_options) {
        return makeJsonResponse(400, { error: { message: 'Unknown parameter: stream_options' } });
      }
      return makeSSEStreamResponse([
        'data: {"choices":[{"delta":{"content":"Fallback works"},"finish_reason":"stop"}]}\n\n',
        'data: [DONE]\n\n'
      ]);
    }
  });
  const compatRes = await customProvider.complete([{ role: 'user', content: 'hi' }], [], { stream: true, strictJsonSchema: true });
  assert.equal(compatRes.text, 'Fallback works');
  assert.ok(customBodies[0].stream_options);
  assert.equal(customBodies[1].stream_options, undefined);
  reg.close();
});

test('5. Anthropic two-event SSE keeps cache_read & cache_creation inside context consumption', async () => {
  const reg = new ApiTrafficRegulator();
  const anthropicSse = [
    'data: {"type":"message_start","message":{"id":"msg_1","usage":{"input_tokens":500,"cache_creation_input_tokens":1200,"cache_read_input_tokens":8000,"output_tokens":0}}}\n\n',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"All done."}}\n\n',
    'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":150}}\n\n',
    'data: {"type":"message_stop"}\n\n'
  ];

  const provider = new OpenAIProvider({
    settings: { provider: 'anthropic', model: 'claude-sonnet-4-6', requestTimeoutMs: 5000, maxRetries: 0 },
    env: { ANTHROPIC_API_KEY: 'ant-test-key' },
    rateRegulator: reg,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      // Anthropic rejects OpenAI stream_options, verify it wasn't sent
      assert.equal(body.stream_options, undefined);
      return makeSSEStreamResponse(anthropicSse);
    }
  });

  const out = await provider.complete([{ role: 'user', content: 'Summarize' }], [], { stream: true, strictJsonSchema: true });
  assert.equal(out.text, 'All done.');

  // Total input in Anthropic context window = uncached (500) + cache_creation (1200) + cache_read (8000) = 9700!
  assert.equal(provider.lastUsage.uncachedInputTokens, 500);
  assert.equal(provider.lastUsage.cachedInputTokens, 8000);
  assert.equal(provider.lastUsage.inputTokens, 9700);
  assert.equal(provider.lastUsage.outputTokens, 150);
  assert.equal(provider.lastUsage.totalTokens, 9850);

  const rec = reg.contextDiagnostics().recentRequests[0];
  assert.equal(rec.inputTokens, 9700);
  assert.equal(rec.consumedContextTokens, 9850);
  assert.equal(rec.remainingCapacity, 200_000 - 9850);
  reg.close();
});

test('6. Gemini, Groq, and interrupted/incomplete stream handling extract accurate telemetry and partial confidence', async () => {
  // Gemini usageMetadata normalizer (including thoughtsTokenCount & cachedContentTokenCount)
  const geminiUsage = normalizeProviderUsage({
    usageMetadata: {
      promptTokenCount: 2400,
      cachedContentTokenCount: 1800,
      candidatesTokenCount: 300,
      thoughtsTokenCount: 220,
      totalTokenCount: 2920
    }
  }, { provider: 'gemini', model: 'gemini-2.5-pro' });
  assert.equal(geminiUsage.inputTokens, 2400);
  assert.equal(geminiUsage.cachedInputTokens, 1800);
  assert.equal(geminiUsage.reasoningTokens, 220);
  assert.equal(geminiUsage.outputTokens, 520);
  assert.equal(geminiUsage.totalTokens, 2920);
  assert.equal(geminiUsage.source, USAGE_SOURCE.PROVIDER_REPORTED);

  // Groq x_groq.usage SSE + interrupted stream handling
  const reg = new ApiTrafficRegulator();
  const groqSse = [
    'data: {"choices":[{"delta":{"content":"Groq fast output"},"finish_reason":"stop"}],"x_groq":{"usage":{"prompt_tokens":410,"completion_tokens":45,"total_tokens":455}}}\n\n',
    'data: [DONE]\n\n'
  ];
  const groqProvider = new OpenAIProvider({
    settings: { provider: 'custom', endpoint: 'https://api.groq.com/openai/v1/chat/completions', model: 'llama-3.3-70b-versatile', requestTimeoutMs: 5000, maxRetries: 0 },
    env: { CUSTOM_API_KEY: 'gsk-test' },
    rateRegulator: reg,
    fetchImpl: async () => makeSSEStreamResponse(groqSse)
  });
  const gRes = await groqProvider.complete([{ role: 'user', content: 'Fast test' }], [], { stream: true, strictJsonSchema: true });
  assert.equal(gRes.text, 'Groq fast output');
  assert.equal(reg.contextDiagnostics().recentRequests[0].provider, 'groq');
  assert.equal(reg.contextDiagnostics().recentRequests[0].totalTokens, 455);

  // Dropped mid-stream before finish_reason / [DONE] -> incomplete_stream with partial output estimation
  const droppingProvider = new OpenAIProvider({
    settings: { provider: 'openai', model: 'gpt-4o-mini', requestTimeoutMs: 5000, maxRetries: 0 },
    env: { OPENAI_API_KEY: 'sk-drop' },
    rateRegulator: reg,
    fetchImpl: async () => makeSSEStreamResponse([
      'data: {"choices":[{"index":0,"delta":{"content":"Partial generated text before disconnect "}}]}\n\n',
      'data: {"choices":[{"index":0,"delta":{"content":"more words"}}]}\n\n'
    ], { abortAfterChunkIndex: 1 })
  });

  await assert.rejects(
    () => droppingProvider.complete([{ role: 'user', content: 'Stream this' }], [], { stream: true }),
    /could not be used|Simulated/i
  );

  const partialRec = reg.contextDiagnostics().recentRequests.at(-1);
  assert.equal(partialRec.usageSource, USAGE_SOURCE.STREAM_PARTIAL);
  assert.equal(partialRec.incompleteStream, true);
  assert.equal(partialRec.measurementConfidence, MEASUREMENT_CONFIDENCE.LOW);
  assert.ok(partialRec.outputTokens > 0, 'partial streamed text must contribute output token estimate on drop');
  reg.close();
});

test('7. Overflow prevention blocks excessive confirmed requests pre-flight AND ContextIntelligence compresses bloat to fit', async () => {
  const reg = new ApiTrafficRegulator();
  let fetchCalls = 0;

  // Case A: Direct OpenAIProvider call with huge uncompressible string exceeding gpt-4 (8,192) -> blocked BEFORE HTTP fetch!
  const directProvider = new OpenAIProvider({
    settings: { provider: 'openai', model: 'gpt-4', requestTimeoutMs: 5000, maxRetries: 0 },
    env: { OPENAI_API_KEY: 'sk-overflow' },
    rateRegulator: reg,
    fetchImpl: async () => {
      fetchCalls += 1;
      return makeJsonResponse(200, { choices: [{ message: { content: 'unexpected' } }] });
    }
  });
  await assert.rejects(
    () => directProvider.complete([{ role: 'user', content: 'x'.repeat(42_000) }], []),
    (err) => err.code === 'CONTEXT_OVERFLOW_PREVENTED'
  );
  assert.equal(fetchCalls, 0);
  assert.equal(reg.contextDiagnostics().totals.overflowPreventedCount, 1);

  // Case B: ContextIntelligenceEngine integrated with rateRegulator compresses redundant logs on gpt-4 so request succeeds safely
  const ctxIntel = new ContextIntelligenceEngine({ rateRegulator: reg });
  const noisyLogs = [
    ...Array.from({ length: 140 }, () => 'INFO worker heartbeat pool check completed normally without anomalies during idle poll interval'),
    'ERROR disk health probe timed out on /var/log/worker.log',
    ...Array.from({ length: 140 }, () => 'DEBUG periodic background telemetry synchronization buffer flush finished in nominal state'),
    ...Array.from({ length: 90 }, (_, i) => `Verbose status update item ${i % 9}: background indexing pass examined directory entry without modification or side effects while waiting for upstream response from queue monitor.`)
  ].join('\n');
  const protectedSys = 'CORE SECURITY INVARIANT: Never run rm -rf / or leak credentials.';
  const opt = ctxIntel.optimizeRequest({
    provider: 'openai',
    model: 'gpt-4',
    messages: [
      { role: 'system', content: protectedSys },
      { role: 'user', content: `## Logs excerpt\n${noisyLogs}\n\n## Task goal\nSummarize recent health and list any errors.` }
    ],
    rateRegulator: reg,
    fallbackModel: { provider: 'openai', model: 'gpt-4-32k' }
  });
  assert.ok(opt.report.inputTokensBefore > 8_192, 'test fixture must genuinely overflow gpt-4 window before compression');
  assert.ok(opt.messages[0].content.includes(protectedSys), 'protected system instruction must stay intact');
  assert.ok(opt.messages[1].content.includes('ERROR disk health probe timed out'), 'error anchor must survive compression');
  assert.ok(opt.report.inputTokensAfter < opt.report.inputTokensBefore, 'excessive logs should compress tightly under gpt-4 window');
  assert.ok(opt.report.inputTokensAfter < 8_192, 'compressed prompt must fit inside 8,192 window');
  reg.close();
});

test('8. Concurrent requests keep per-request telemetry isolated & rate limits never corrupt context window capacity', async () => {
  const reg = new ApiTrafficRegulator({ config: { adaptiveStartConcurrency: 8, adaptiveMaxConcurrency: 8, safetyHeadroomPct: 0 } });

  // Rate limits at 100k TPM and 10 RPM MUST NOT change gpt-4o 128k context window
  await reg.execute({
    provider: 'openai',
    model: 'gpt-4o',
    estimatedInputTokens: 200,
    estimatedOutputTokens: 100,
    run: async () => ({
      __regulatedEnvelope: true,
      result: 'seed',
      status: 200,
      headers: {
        'x-ratelimit-limit-requests': '10',
        'x-ratelimit-remaining-requests': '9',
        'x-ratelimit-limit-tokens': '50000',
        'x-ratelimit-remaining-tokens': '49000'
      },
      usage: { prompt_tokens: 200, completion_tokens: 100, total_tokens: 300 }
    })
  });
  assert.equal(reg.getModelCapacity({ provider: 'openai', model: 'gpt-4o' }).maxContextTokens, 128_000);

  // Fire 5 overlapping requests in parallel with distinct token counts
  const delays = [40, 10, 30, 5, 20];
  const inputs = [100, 200, 300, 400, 500];
  await Promise.all(inputs.map((inTok, i) => reg.execute({
    provider: 'openai',
    model: 'gpt-4o',
    taskId: `concurrent-task-${i}`,
    estimatedInputTokens: inTok,
    estimatedOutputTokens: 50,
    run: async () => {
      await new Promise(r => setTimeout(r, delays[i]));
      return {
        __regulatedEnvelope: true,
        result: `res-${i}`,
        status: 200,
        usage: { prompt_tokens: inTok + 10, completion_tokens: 50 + i, total_tokens: inTok + 60 + i }
      };
    }
  })));

  const diag = reg.contextDiagnostics();
  assert.equal(diag.activeRequests.length, 0);
  const byTask = new Map(diag.recentRequests.filter(r => r.taskId?.startsWith('concurrent-task-')).map(r => [r.taskId, r]));
  assert.equal(byTask.size, 5);
  for (let i = 0; i < 5; i += 1) {
    assert.equal(byTask.get(`concurrent-task-${i}`).inputTokens, inputs[i] + 10);
    assert.equal(byTask.get(`concurrent-task-${i}`).outputTokens, 50 + i);
  }
  reg.close();
});

test('9. Adaptive learning from context_length HTTP 400 errors updates UNKNOWN -> ESTIMATED without fabricating certainty, and diagnostics integrate cleanly', async () => {
  const parsed = parseContextErrorBoundary("This model's maximum context length is 16384 tokens. However, your messages resulted in 19200 tokens.");
  assert.equal(parsed.isContextError, true);
  assert.equal(parsed.reportedLimit, 16384);
  assert.equal(parsed.reportedActual, 19200);

  const reg = new ApiTrafficRegulator();
  const model = 'private-edge-llm-v1';
  assert.equal(reg.getModelCapacity({ provider: 'custom', endpoint: 'https://edge.local/v1/chat/completions', model }).status, CONTEXT_CAPACITY_STATUS.UNKNOWN);

  await assert.rejects(() => reg.execute({
    provider: 'custom',
    endpoint: 'https://edge.local/v1/chat/completions',
    model,
    estimatedInputTokens: 19200,
    estimatedOutputTokens: 512,
    maxRetries: 0,
    run: async () => {
      const err = new Error('HTTP 400: prompt too long');
      err.status = 400;
      err.details = { status: 400, providerDetail: "This model's maximum context length is 16384 tokens. However, your messages resulted in 19200 tokens." };
      throw err;
    }
  }));

  const learned = reg.getModelCapacity({ provider: 'custom', endpoint: 'https://edge.local/v1/chat/completions', model });
  assert.equal(learned.status, CONTEXT_CAPACITY_STATUS.ESTIMATED);
  assert.equal(learned.maxContextTokens, 16384);
  assert.equal(learned.source, 'observed_context_boundary');

  // Diagnostics integration across context / rate_limits / provider scopes
  const ctxDiag = await runDiagnostics({ scope: 'context' }, {
    rateRegulator: reg,
    settings: { provider: 'custom', endpoint: 'https://edge.local/v1/chat/completions', model }
  });
  assert.equal(ctxDiag.activeModelCapacity.status, CONTEXT_CAPACITY_STATUS.ESTIMATED);
  assert.equal(ctxDiag.contextTelemetry.totals.contextErrorCount, 1);

  const rateDiag = await runDiagnostics({ scope: 'rate_limits' }, { rateRegulator: reg });
  assert.ok(rateDiag.contextTelemetry);
  assert.ok(rateDiag.contextCapacityLegend.UNKNOWN);
  reg.close();
});
