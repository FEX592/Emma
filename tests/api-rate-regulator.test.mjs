import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../apps/server/lib/store.mjs';
import {
  ApiTrafficRegulator,
  LIMIT_SOURCE,
  REGULATION_MODES,
  extractProviderRateLimitMetadata,
  hashAccountFingerprint,
  parseResetValue,
  parseRetryAfterHeader,
  registerRateLimitExtractor,
  resolvePoolKey
} from '../apps/server/lib/api-rate-regulator.mjs';
import { runDiagnostics } from '../apps/server/lib/diagnostics.mjs';
import { AgentRuntime, OpenAIProvider, runtimeTriageSystemPrompt, toolsFor } from '../apps/agent/engine.mjs';

function makeClock(startMs = 1_750_000_000_000) {
  let current = startMs;
  const sleeps = [];
  return {
    now: () => current,
    advance: (ms) => { current += ms; },
    sleeps,
    sleep: async (ms) => {
      sleeps.push(ms);
      current += Math.max(0, ms);
    }
  };
}

function makeResponse(status, body, headers = {}) {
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

async function makeTempStore(t) {
  const dir = await mkdtemp(join(tmpdir(), 'emma-rate-reg-'));
  const store = await new Store(join(dir, 'emma.sqlite')).open();
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, store };
}

test('1. RPM-only confirmed limits regulate without stalling when capacity is available', async () => {
  const clock = makeClock();
  const reg = new ApiTrafficRegulator({ now: clock.now, sleep: clock.sleep, config: { safetyHeadroomPct: 0 } });
  const r1 = await reg.execute({
    provider: 'openai',
    endpoint: 'https://api.openai.com/v1/chat/completions',
    model: 'gpt-4o-mini',
    run: async () => ({
      __regulatedEnvelope: true,
      result: 'ok1',
      status: 200,
      headers: {
        'x-ratelimit-limit-requests': '2',
        'x-ratelimit-remaining-requests': '0',
        'x-ratelimit-reset-requests': '3s'
      }
    })
  });
  assert.equal(r1, 'ok1');
  const snap = reg.diagnostics().pools[0];
  assert.equal(snap.mode, REGULATION_MODES.PROVIDER_INFORMED);
  assert.equal(snap.confirmedLimits.rpm.limit, 2);
  assert.equal(snap.confirmedLimits.rpm.remaining, 0);
  assert.equal(snap.confirmedLimits.rpm.source, LIMIT_SOURCE.CONFIRMED);
  assert.equal(snap.unknownDimensions.includes('tpm'), true);
  reg.close();
});

test('2. TPM-only confirmed limits track token usage and block overflow until reset', async () => {
  const clock = makeClock();
  const reg = new ApiTrafficRegulator({ now: clock.now, sleep: clock.sleep, config: { safetyHeadroomPct: 0 } });
  await reg.execute({
    provider: 'openai',
    endpoint: 'https://api.openai.com/v1/chat/completions',
    model: 'gpt-4o',
    estimatedInputTokens: 500,
    estimatedOutputTokens: 200,
    run: async () => ({
      __regulatedEnvelope: true,
      result: 'ok',
      status: 200,
      headers: {
        'x-ratelimit-limit-tokens': '1000',
        'x-ratelimit-remaining-tokens': '100',
        'x-ratelimit-reset-tokens': '150ms'
      },
      usage: { inputTokens: 600, outputTokens: 300, totalTokens: 900 }
    })
  });
  const decision = reg._evaluateAdmission(
    reg.getOrCreatePool({ provider: 'openai', endpoint: 'https://api.openai.com/v1/chat/completions', model: 'gpt-4o' }),
    { estInputTokens: 200, estOutputTokens: 100 },
    clock.now()
  );
  assert.equal(decision.allowed, false);
  assert.equal(decision.reason, 'confirmed_tpm_exhausted');
  assert.ok(decision.waitMs >= 100);
  reg.close();
});

test('3. Combined RPM + TPM limits enforce whichever restriction binds first', async () => {
  const clock = makeClock();
  const reg = new ApiTrafficRegulator({ now: clock.now, sleep: clock.sleep, config: { safetyHeadroomPct: 0 } });
  await reg.execute({
    provider: 'groq',
    endpoint: 'https://api.groq.com/openai/v1/chat/completions',
    model: 'llama-3.3-70b-versatile',
    run: async () => ({
      __regulatedEnvelope: true,
      result: 'ok',
      status: 200,
      headers: {
        'x-ratelimit-limit-requests': '100',
        'x-ratelimit-remaining-requests': '99',
        'x-ratelimit-reset-requests': '1s',
        'x-ratelimit-limit-tokens': '6000',
        'x-ratelimit-remaining-tokens': '50',
        'x-ratelimit-reset-tokens': '5s'
      }
    })
  });
  const pool = reg.getOrCreatePool({ provider: 'groq', endpoint: 'https://api.groq.com/openai/v1/chat/completions', model: 'llama-3.3-70b-versatile' });
  const decision = reg._evaluateAdmission(pool, { estInputTokens: 400, estOutputTokens: 200 }, clock.now());
  assert.equal(decision.allowed, false);
  assert.equal(decision.reason, 'confirmed_tpm_exhausted');
  reg.close();
});

test('4. Anthropic native headers parsed accurately with provenance and org scope', async () => {
  const nowMs = 1_750_000_000_000;
  const resetIso = new Date(nowMs + 45_000).toISOString();
  const meta = extractProviderRateLimitMetadata({
    provider: 'anthropic',
    endpoint: 'https://api.anthropic.com/v1/messages',
    nowMs,
    headers: {
      'anthropic-ratelimit-requests-limit': '50',
      'anthropic-ratelimit-requests-remaining': '42',
      'anthropic-ratelimit-requests-reset': resetIso,
      'anthropic-ratelimit-tokens-limit': '40000',
      'anthropic-ratelimit-tokens-remaining': '31000',
      'anthropic-ratelimit-tokens-reset': resetIso,
      'anthropic-ratelimit-input-tokens-limit': '30000',
      'anthropic-ratelimit-input-tokens-remaining': '22000',
      'anthropic-ratelimit-input-tokens-reset': resetIso,
      'anthropic-ratelimit-output-tokens-limit': '10000',
      'anthropic-ratelimit-output-tokens-remaining': '9000',
      'anthropic-ratelimit-output-tokens-reset': resetIso,
      'anthropic-organization-id': 'org_secret_123',
      'x-should-retry': 'true'
    }
  });
  assert.equal(meta.providerFamily, 'anthropic');
  assert.equal(meta.hasConfirmedHeaders, true);
  assert.equal(meta.dimensions.rpm.limit, 50);
  assert.equal(meta.dimensions.rpm.remaining, 42);
  assert.equal(meta.dimensions.rpm.source, LIMIT_SOURCE.CONFIRMED);
  assert.equal(meta.dimensions.tpm.limit, 40000);
  assert.equal(meta.dimensions.inputTpm.remaining, 22000);
  assert.equal(meta.dimensions.outputTpm.remaining, 9000);
  assert.equal(meta.shouldRetryHint, true);
  assert.ok(meta.accountScopeHint?.startsWith('org:'));
  assert.ok(!meta.accountScopeHint.includes('org_secret_123'));
});

test('5. NVIDIA NIM RPM-only / headerless 429 learns adaptive rolling ceiling', async () => {
  const clock = makeClock();
  const reg = new ApiTrafficRegulator({ now: clock.now, sleep: clock.sleep, config: { baseBackoffMs: 50, maxRetryWaitMs: 5000 } });
  const endpoint = 'https://integrate.api.nvidia.com/v1/chat/completions';
  for (let i = 0; i < 3; i += 1) {
    await reg.execute({
      provider: 'custom',
      endpoint,
      model: 'meta/llama-3.1-70b-instruct',
      run: async () => ({ __regulatedEnvelope: true, result: `ok-${i}`, status: 200, headers: {} })
    });
  }
  await assert.rejects(() => reg.execute({
    provider: 'custom',
    endpoint,
    model: 'meta/llama-3.1-70b-instruct',
    maxRetries: 0,
    run: async () => {
      const err = new Error('Too Many Requests');
      err.status = 429;
      err.retryable = true;
      throw err;
    }
  }));
  const snap = reg.diagnostics().pools[0];
  assert.equal(snap.provider, 'nvidia');
  assert.equal(snap.mode, REGULATION_MODES.ADAPTIVE);
  assert.equal(snap.estimatedCapacity.source, LIMIT_SOURCE.ESTIMATED);
  assert.ok(Number.isFinite(snap.estimatedCapacity.estimatedRpm));
  assert.ok(snap.estimatedCapacity.minSpacingMs > 0);
  assert.equal(snap.stats.throttleEvents, 1);
  reg.close();
});

test('6. Groq daily + minute limits extracted cleanly including Go durations', () => {
  const nowMs = 1_750_000_000_000;
  const meta = extractProviderRateLimitMetadata({
    provider: 'custom',
    endpoint: 'https://api.groq.com/openai/v1/chat/completions',
    nowMs,
    headers: {
      'x-ratelimit-limit-requests': '14400',
      'x-ratelimit-remaining-requests': '14399',
      'x-ratelimit-reset-requests': '6s',
      'x-ratelimit-limit-tokens': '6000',
      'x-ratelimit-remaining-tokens': '5100',
      'x-ratelimit-reset-tokens': '1m2.5s',
      'x-ratelimit-limit-requests-day': '14400',
      'x-ratelimit-remaining-requests-day': '12000',
      'x-ratelimit-reset-requests-day': '2h10m'
    }
  });
  assert.equal(meta.providerFamily, 'groq');
  assert.equal(meta.dimensions.rpm.limit, 14400);
  assert.equal(meta.dimensions.rpd.limit, 14400);
  assert.equal(meta.dimensions.rpd.remaining, 12000);
  assert.equal(meta.dimensions.tpm.resetAt, nowMs + 62_500);
  assert.equal(meta.dimensions.rpd.resetAt, nowMs + ((2 * 60 + 10) * 60 * 1000));
});

test('7. OpenAI-compatible custom endpoint & IETF draft ratelimit headers + custom extractor registry', () => {
  registerRateLimitExtractor('my_custom_llm', ({ headers, nowMs }) => ({
    providerFamily: 'my_custom_llm',
    hasConfirmedHeaders: Boolean(headers['x-my-cap']),
    dimensions: headers['x-my-cap'] ? { rpm: { limit: Number(headers['x-my-cap']), remaining: 1, resetAt: nowMs + 1000, source: LIMIT_SOURCE.CONFIRMED } } : {},
    retryAfterMs: null,
    resetAt: null,
    shouldRetryHint: null,
    accountScopeHint: null,
    usage: null,
    hints: {}
  }));
  const custom = extractProviderRateLimitMetadata({ provider: 'my_custom_llm', headers: { 'x-my-cap': '25' } });
  assert.equal(custom.dimensions.rpm.limit, 25);

  const ietf = extractProviderRateLimitMetadata({
    provider: 'custom',
    endpoint: 'https://api.together.xyz/v1/chat/completions',
    headers: { 'ratelimit-limit': '60', 'ratelimit-remaining': '59', 'ratelimit-reset': '10' }
  });
  assert.equal(ietf.providerFamily, 'together');
  assert.equal(ietf.dimensions.rpm.limit, 60);
  assert.equal(ietf.dimensions.rpm.remaining, 59);
});

test('8. Unknown provider runs moderate adaptive regulation with zero unnecessary delay when healthy', async () => {
  const reg = new ApiTrafficRegulator({ config: { adaptiveStartConcurrency: 4 } });
  const t0 = Date.now();
  const results = await Promise.all([1, 2, 3, 4].map(i => reg.execute({
    provider: 'mystery-provider',
    endpoint: 'https://llm.example.test/v1/chat',
    model: 'mystery-1',
    run: async () => `r${i}`
  })));
  const elapsed = Date.now() - t0;
  assert.deepEqual(results, ['r1', 'r2', 'r3', 'r4']);
  assert.ok(elapsed < 200, `Expected immediate parallel admission, took ${elapsed}ms`);
  const snap = reg.diagnostics().pools[0];
  assert.equal(snap.mode, REGULATION_MODES.ADAPTIVE);
  assert.equal(snap.estimatedCapacity.concurrencyLimit, 4);
  reg.close();
});

test('9. Simultaneous multi-task coordination respects concurrency cap & priority anti-starvation', async () => {
  const reg = new ApiTrafficRegulator({ config: { adaptiveStartConcurrency: 1, agingMs: 50 } });
  const order = [];
  let active = 0;
  let maxActive = 0;
  const runJob = (label, priority) => reg.execute({
    provider: 'openai',
    endpoint: 'https://api.openai.com/v1/chat/completions',
    model: 'gpt-4o-mini',
    priority,
    run: async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      order.push(label);
      await new Promise(r => setTimeout(r, 15));
      active -= 1;
      return label;
    }
  });
  const jobs = [
    runJob('first', 'normal'),
    runJob('low-1', 'low'),
    runJob('interactive-1', 'interactive'),
    runJob('critical-1', 'critical')
  ];
  await Promise.all(jobs);
  assert.equal(maxActive, 1);
  assert.equal(order[0], 'first');
  assert.equal(order[1], 'critical-1');
  assert.equal(order[2], 'interactive-1');
  assert.equal(order[3], 'low-1');
  reg.close();
});

test('10. Shared account pool coordinates different models on same endpoint/account by default', () => {
  const keyA = resolvePoolKey({ provider: 'openai', endpoint: 'https://api.openai.com/v1/chat/completions', accountScope: 'k_abc', model: 'gpt-4o' });
  const keyB = resolvePoolKey({ provider: 'openai', endpoint: 'https://api.openai.com/v1/chat/completions', accountScope: 'k_abc', model: 'gpt-4o-mini' });
  const keySeparate = resolvePoolKey({ provider: 'openai', endpoint: 'https://api.openai.com/v1/chat/completions', accountScope: 'k_abc', model: 'gpt-4o-mini', sharePoolAcrossModels: false });
  assert.equal(keyA, keyB);
  assert.notEqual(keyA, keySeparate);
  const hashed = hashAccountFingerprint('sk-super-secret-value');
  assert.ok(!hashed.includes('secret'));
});

test('11. HTTP 429 recovery retries cleanly via OpenAIProvider + honours Retry-After > 5s', async () => {
  const clock = makeClock();
  const reg = new ApiTrafficRegulator({ now: clock.now, sleep: clock.sleep, config: { maxRetryWaitMs: 30_000 } });
  let calls = 0;
  const provider = new OpenAIProvider({
    settings: { provider: 'openai', model: 'gpt-4o-mini', requestTimeoutMs: 5000, maxRetries: 2 },
    env: { OPENAI_API_KEY: 'sk-test-never-leaked' },
    rateRegulator: reg,
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) {
        return makeResponse(429, { error: { message: 'Rate limit exceeded' } }, { 'retry-after': '8' });
      }
      return makeResponse(200, {
        choices: [{ message: { role: 'assistant', content: 'Recovered!' } }],
        usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 }
      }, {
        'x-ratelimit-limit-requests': '60',
        'x-ratelimit-remaining-requests': '59',
        'x-ratelimit-reset-requests': '1s'
      });
    }
  });
  const res = await provider.complete([{ role: 'user', content: 'hi' }], []);
  assert.equal(calls, 2);
  assert.equal(res.type, 'final');
  assert.equal(res.text, 'Recovered!');
  assert.equal(clock.sleeps[0], 8000, 'Should honor full 8s Retry-After instead of clamping at 5s');
  assert.equal(reg.diagnostics().pools[0].stats.retryCount, 1);
  assert.ok(!JSON.stringify(reg.diagnostics()).includes('sk-test-never-leaked'));
  reg.close();
});

test('12. Retry-After HTTP-date & retry-after-ms headers parsed accurately', () => {
  const nowMs = 1_750_000_000_000;
  const httpDate = new Date(nowMs + 12_000).toUTCString();
  const parsedDate = parseRetryAfterHeader({ 'retry-after': httpDate }, nowMs);
  assert.equal(parsedDate.waitMs, 12_000);
  const parsedMs = parseRetryAfterHeader({ 'retry-after-ms': '2500' }, nowMs);
  assert.equal(parsedMs.waitMs, 2500);
  const parsedGo = parseResetValue('1m15s', nowMs);
  assert.equal(parsedGo.waitMs, 75_000);
});

test('13. Streaming request holds concurrency slot until stream completes & refuses mid-stream replay', async () => {
  const reg = new ApiTrafficRegulator({ config: { adaptiveStartConcurrency: 2 } });
  let releaseStreamFn = null;
  const streamPromise = reg.execute({
    provider: 'openai',
    endpoint: 'https://api.openai.com/v1/chat/completions',
    model: 'gpt-4o',
    isStream: true,
    run: async (ctx) => {
      releaseStreamFn = ctx.holdStream();
      ctx.markStreamStarted();
      return 'stream-open';
    }
  });
  await streamPromise;
  assert.equal(reg.diagnostics().pools[0].activeConcurrency, 1);
  assert.equal(reg.diagnostics().pools[0].activeStreams, 1);
  releaseStreamFn();
  assert.equal(reg.diagnostics().pools[0].activeConcurrency, 0);
  assert.equal(reg.diagnostics().pools[0].activeStreams, 0);

  let streamErrorAttempts = 0;
  await assert.rejects(() => reg.execute({
    provider: 'openai',
    endpoint: 'https://api.openai.com/v1/chat/completions',
    model: 'gpt-4o',
    isStream: true,
    maxRetries: 3,
    run: async (ctx) => {
      streamErrorAttempts += 1;
      ctx.markStreamStarted();
      const err = new Error('connection dropped mid-stream');
      err.status = 503;
      err.retryable = true;
      throw err;
    }
  }));
  assert.equal(streamErrorAttempts, 1, 'Never blindly replay a stream once tokens started');
  reg.close();
});

test('14. Task cancellation (AbortSignal) cancels queued request immediately', async () => {
  const reg = new ApiTrafficRegulator({ config: { adaptiveStartConcurrency: 1 } });
  const blocker = await reg.acquire({ provider: 'openai', endpoint: 'https://api.openai.com/v1/chat/completions', model: 'gpt-4o' });
  const ac = new AbortController();
  const queued = reg.execute({
    provider: 'openai',
    endpoint: 'https://api.openai.com/v1/chat/completions',
    model: 'gpt-4o',
    signal: ac.signal,
    run: async () => 'should-not-run'
  });
  setTimeout(() => ac.abort(new Error('task cancelled')), 15);
  await assert.rejects(() => queued, /cancelled/i);
  blocker.release();
  assert.equal(reg.diagnostics().pools[0].queuedRequests, 0);
  reg.close();
});

test('15. Ambiguous non-idempotent timeout is NOT blindly replayed', async () => {
  const reg = new ApiTrafficRegulator({ config: { defaultMaxRetries: 3 } });
  let attempts = 0;
  await assert.rejects(() => reg.execute({
    provider: 'openai',
    endpoint: 'https://api.openai.com/v1/chat/completions',
    model: 'gpt-4o',
    idempotent: false,
    retryOnAmbiguousTimeout: false,
    run: async () => {
      attempts += 1;
      const err = new Error('timed out');
      err.code = 'PROVIDER_TIMEOUT';
      err.retryable = true;
      throw err;
    }
  }));
  assert.equal(attempts, 1);
  reg.close();
});

test('16. Persistent profiles & stale reservation recovery work across restarts via SQLite', async (t) => {
  const { store } = await makeTempStore(t);
  const nowMs = Date.now();
  // Seed a stale reservation (expired) and a fresh cross-process reservation
  store.createApiReservation({
    id: 'stale-res',
    poolKey: 'openai:api.openai.com:acct_1:*',
    ownerPid: 99999,
    expiresAtMs: nowMs - 10_000
  });
  store.createApiReservation({
    id: 'active-other-pid',
    poolKey: 'openai:api.openai.com:acct_1:*',
    ownerPid: process.pid + 1,
    estInputTokens: 300,
    estOutputTokens: 100,
    expiresAtMs: nowMs + 60_000
  });
  const recovered = store.recoverStaleApiReservations(nowMs);
  assert.equal(recovered, 1);

  const reg1 = new ApiTrafficRegulator({ store });
  await reg1.execute({
    provider: 'openai',
    endpoint: 'https://api.openai.com/v1/chat/completions',
    accountScope: 'acct_1',
    model: 'gpt-4o',
    run: async () => ({
      __regulatedEnvelope: true,
      result: 'saved',
      status: 200,
      headers: { 'x-ratelimit-limit-requests': '90', 'x-ratelimit-remaining-requests': '88' }
    })
  });
  reg1.close();

  // Simulate restart with a new regulator instance attached to the same SQLite DB
  const reg2 = new ApiTrafficRegulator({ store });
  const snap = reg2.diagnostics().pools.find(p => p.poolKey === 'openai:api.openai.com:acct_1:*');
  assert.ok(snap);
  assert.equal(snap.confirmedLimits.rpm.limit, 90);
  const cross = reg2._readCrossProcessActive(reg2.getOrCreatePool({ provider: 'openai', endpoint: 'https://api.openai.com/v1/chat/completions', accountScope: 'acct_1' }), Date.now());
  assert.equal(cross.otherActive, 1);
  assert.equal(cross.otherInputTokens, 300);
  reg2.close();
});

test('17. Dynamic limit updates override previous confirmed values and record limit_change decision', async () => {
  const reg = new ApiTrafficRegulator();
  await reg.execute({
    provider: 'openai',
    endpoint: 'https://api.openai.com/v1/chat/completions',
    model: 'gpt-4o',
    run: async () => ({ __regulatedEnvelope: true, result: 1, status: 200, headers: { 'x-ratelimit-limit-requests': '60', 'x-ratelimit-remaining-requests': '59' } })
  });
  await reg.execute({
    provider: 'openai',
    endpoint: 'https://api.openai.com/v1/chat/completions',
    model: 'gpt-4o',
    run: async () => ({ __regulatedEnvelope: true, result: 2, status: 200, headers: { 'x-ratelimit-limit-requests': '120', 'x-ratelimit-remaining-requests': '119' } })
  });
  const snap = reg.diagnostics().pools[0];
  assert.equal(snap.confirmedLimits.rpm.limit, 120);
  assert.ok(snap.recentDecisions.some(d => d.action === 'limit_change'));
  reg.close();
});

test('18. Independent pools never block one another', async () => {
  const reg = new ApiTrafficRegulator({ config: { adaptiveStartConcurrency: 4 } });
  const poolA = reg.getOrCreatePool({ provider: 'openai', endpoint: 'https://api.openai.com/v1/chat/completions', model: 'gpt-4o' });
  poolA.cooldownUntil = Date.now() + 60_000;
  const out = await reg.execute({
    provider: 'anthropic',
    endpoint: 'https://api.anthropic.com/v1/messages',
    model: 'claude-sonnet-4-5',
    run: async () => 'anthropic-unaffected'
  });
  assert.equal(out, 'anthropic-unaffected');
  reg.close();
});

test('19. Diagnostics scope=provider, scope=system, and scope=rate_limits expose safe regulator state', async (t) => {
  const { store } = await makeTempStore(t);
  const reg = new ApiTrafficRegulator({ store });
  await reg.execute({
    provider: 'anthropic',
    endpoint: 'https://api.anthropic.com/v1/messages',
    model: 'claude-sonnet-4-5',
    run: async () => ({ __regulatedEnvelope: true, result: 'ok', status: 200, headers: { 'anthropic-ratelimit-requests-limit': '50', 'anthropic-ratelimit-requests-remaining': '49' } })
  });
  const provDiag = await runDiagnostics({ scope: 'provider' }, { store, settings: { provider: 'anthropic', model: 'claude-sonnet-4-5' }, env: { ANTHROPIC_API_KEY: 'sk-ant-secret' }, rateRegulator: reg });
  assert.equal(provDiag.rateRegulation.poolCount, 1);
  assert.ok(!JSON.stringify(provDiag).includes('sk-ant-secret'));

  const rateDiag = await runDiagnostics({ scope: 'rate_limits' }, { store, rateRegulator: reg });
  assert.equal(rateDiag.poolCount, 1);
  assert.equal(rateDiag.pools[0].confirmedLimits.rpm.limit, 50);

  const sysDiag = await runDiagnostics({ scope: 'system' }, { store, settings: { provider: 'anthropic', model: 'claude-sonnet-4-5' }, rateRegulator: reg });
  assert.equal(sysDiag.provider.rateRegulation.poolCount, 1);
  reg.close();
});

test('20. AgentRuntime routes all model calls through centralized rateRegulator and context stays compact', async (t) => {
  const { dir, store } = await makeTempStore(t);
  const reg = new ApiTrafficRegulator({ store });
  const calls = [];
  const runtime = new AgentRuntime({
    store,
    settings: { provider: 'openai', model: 'gpt-4o-mini', requestTimeoutMs: 5000, maxRetries: 0 },
    workspace: dir,
    rateRegulator: reg,
    provider: {
      async complete(messages) {
        calls.push(messages);
        return { type: 'final', text: 'Done!' };
      }
    }
  });
  const task = await runtime.createTask({ goal: 'Say hi', conversationId: '120363025246125486@g.us' });
  await runtime.running.get(task.id);
  assert.ok(calls.length >= 1);
  assert.ok(reg.diagnostics().poolCount >= 1);
  assert.ok(reg.diagnostics().pools[0].stats.totalRequests >= 1);

  // Verify context optimizations hold strong without losing required rules
  const promptMd = await readFile(new URL('../config/emma-system-prompt.md', import.meta.url), 'utf8');
  assert.ok(promptMd.length < 15_000, `emma-system-prompt.md should stay compact, got ${promptMd.length}`);
  assert.match(promptMd, /## Voice, native identity, and limits/);
  assert.match(promptMd, /## Pre-action rethink and chat boundaries/);
  assert.match(promptMd, /NEVER cold-DM group members/);
  assert.match(promptMd, /queen/);
  assert.match(promptMd, /ragebait/);
  const ownerToolsBytes = JSON.stringify(toolsFor('owner')).length;
  assert.ok(ownerToolsBytes < 24_000, `owner tools schema should stay compact, got ${ownerToolsBytes}`);
  const triageBytes = runtimeTriageSystemPrompt(dir).length;
  assert.ok(triageBytes < 3_500, `triage system prompt should stay compact, got ${triageBytes}`);
  reg.close();
});

test('21. Hierarchical limits enforce org, account, and model-scoped constraints simultaneously', async () => {
  const { resolveHierarchicalPoolKeys } = await import('../apps/server/lib/api-rate-regulator.mjs');
  const keys = resolveHierarchicalPoolKeys({
    provider: 'openai',
    endpoint: 'https://api.openai.com/v1/chat/completions',
    accountScope: 'k_key1',
    orgScope: 'org:abc123',
    model: 'gpt-4o',
    enforceModelScope: true
  });
  assert.equal(keys.length, 3);
  assert.deepEqual(keys.map(k => k.scopeLevel).sort(), ['account', 'model', 'org']);

  const clock = makeClock();
  const reg = new ApiTrafficRegulator({ now: clock.now, sleep: clock.sleep, config: { adaptiveStartConcurrency: 4 } });
  // Request on key1 learns org:shared_org from header.
  await reg.execute({
    provider: 'openai',
    endpoint: 'https://api.openai.com/v1/chat/completions',
    accountScope: 'k_key1',
    model: 'gpt-4o',
    orgScope: 'org:shared_org',
    run: async () => ({
      __regulatedEnvelope: true,
      result: 'k1-ok',
      status: 200,
      headers: {
        'openai-organization': 'org_real_secret_xyz',
        'x-ratelimit-limit-requests': '10',
        'x-ratelimit-remaining-requests': '0',
        'x-ratelimit-reset-requests': '5s'
      }
    })
  });
  // key2 in the same org MUST respect the org-wide exhausted limit immediately.
  const orgPool = reg.resolveApplicablePools({
    provider: 'openai',
    endpoint: 'https://api.openai.com/v1/chat/completions',
    accountScope: 'k_key2',
    orgScope: 'org:shared_org',
    model: 'gpt-4o-mini'
  });
  const dec = reg._evaluateHierarchicalAdmission(orgPool.pools, { estInputTokens: 50, estOutputTokens: 50 }, clock.now());
  assert.equal(dec.allowed, false);
  assert.equal(dec.reason, 'confirmed_rpm_exhausted');
  assert.equal(dec.scopeLevel, 'org');

  // Verify model-specific 429 adds a scoped model child pool WITHOUT blocking another model on the shared account pool.
  const reg2 = new ApiTrafficRegulator({ now: clock.now, sleep: clock.sleep });
  await assert.rejects(() => reg2.execute({
    provider: 'openai',
    endpoint: 'https://api.openai.com/v1/chat/completions',
    accountScope: 'k_acct',
    model: 'gpt-4o',
    maxRetries: 0,
    run: async () => {
      const err = new Error('Model gpt-4o rate limit exceeded');
      err.status = 429;
      err.retryable = true;
      err.rateLimitHeaders = { 'retry-after': '30' };
      throw err;
    }
  }));
  const acctPool = reg2.getOrCreatePool({ provider: 'openai', endpoint: 'https://api.openai.com/v1/chat/completions', accountScope: 'k_acct', model: 'gpt-4o' });
  assert.equal(acctPool.scopedModels.has('gpt-4o'), true);
  reg.close();
  reg2.close();
});

test('22. Long provider-confirmed Retry-After (> maxRetryWaitMs) is never truncated and persists across restarts', async (t) => {
  const { store } = await makeTempStore(t);
  const clock = makeClock();
  const reg = new ApiTrafficRegulator({
    store,
    now: clock.now,
    sleep: clock.sleep,
    config: { maxRetryWaitMs: 60_000, defaultMaxRetries: 2 }
  });
  let calls = 0;
  const out = await reg.execute({
    provider: 'openai',
    endpoint: 'https://api.openai.com/v1/chat/completions',
    model: 'gpt-4o',
    run: async () => {
      calls += 1;
      if (calls === 1) {
        const err = new Error('Too many requests');
        err.status = 429;
        err.retryable = true;
        err.rateLimitHeaders = { 'retry-after': '180' }; // 3 minutes > 60s maxRetryWaitMs
        throw err;
      }
      return 'recovered-after-full-wait';
    }
  });
  assert.equal(out, 'recovered-after-full-wait');
  assert.equal(clock.sleeps[0], 180_000, 'Must NEVER shorten a 180s provider-confirmed Retry-After to 60s');

  // Verify caller deadline fails fast cleanly while KEEPING full 180s cooldown persisted.
  await assert.rejects(() => reg.execute({
    provider: 'anthropic',
    endpoint: 'https://api.anthropic.com/v1/messages',
    model: 'claude-sonnet-4-5',
    deadlineAt: clock.now() + 30_000,
    run: async () => {
      const err = new Error('Rate limited');
      err.status = 429;
      err.retryable = true;
      err.rateLimitHeaders = { 'retry-after': '180' };
      throw err;
    }
  }), err => err?.details?.retrySkipped === 'deadline_exceeded' && err?.details?.retryAfterMs === 180_000 && err?.details?.cooldownSource === LIMIT_SOURCE.CONFIRMED);

  const anthSnap = reg.diagnostics().pools.find(p => p.provider === 'anthropic');
  assert.equal(anthSnap.cooldownSource, LIMIT_SOURCE.CONFIRMED);
  assert.equal(anthSnap.cooldownRemainingMs, 180_000);
  reg.close();

  // New regulator instance reading SQLite preserves full 180s confirmed cooldown.
  const regRestarted = new ApiTrafficRegulator({ store, now: clock.now });
  const persistedSnap = regRestarted.diagnostics().pools.find(p => p.provider === 'anthropic');
  assert.ok(persistedSnap);
  assert.equal(persistedSnap.cooldownSource, LIMIT_SOURCE.CONFIRMED);
  assert.equal(persistedSnap.cooldownRemainingMs, 180_000);
  regRestarted.close();
});

test('23. Conservative default adaptive concurrency (2) adapts independently per provider and ramps smoothly', async () => {
  const clock = makeClock();
  const reg = new ApiTrafficRegulator({ now: clock.now, sleep: clock.sleep, config: { rampUpSuccessThreshold: 3, rampUpMinIntervalMs: 100 } });
  const epA = 'https://provider-a.example.test/v1/chat';
  const epB = 'https://provider-b.example.test/v1/chat';

  const poolA = reg.getOrCreatePool({ provider: 'custom', endpoint: epA, model: 'm1' });
  const poolB = reg.getOrCreatePool({ provider: 'custom', endpoint: epB, model: 'm2' });
  assert.equal(poolA.adaptive.concurrencyLimit, 2, 'Unknown providers must start conservatively at 2, not 4');
  assert.equal(poolB.adaptive.concurrencyLimit, 2);

  // Sustained successes on B ramp B up.
  for (let i = 0; i < 3; i += 1) {
    clock.advance(200);
    await reg.execute({ provider: 'custom', endpoint: epB, model: 'm2', run: async () => 'ok' });
  }
  assert.equal(poolB.adaptive.concurrencyLimit, 3);

  // Throttling A reduces A to 1 without slowing or modifying B at all.
  await assert.rejects(() => reg.execute({
    provider: 'custom',
    endpoint: epA,
    model: 'm1',
    maxRetries: 0,
    run: async () => {
      const err = new Error('429');
      err.status = 429;
      err.retryable = true;
      throw err;
    }
  }));
  assert.equal(poolA.adaptive.concurrencyLimit, 1);
  assert.equal(poolB.adaptive.concurrencyLimit, 3);
  reg.close();
});

test('24. Concurrent SQLite reservations from multiple OS processes cannot exceed capacity of 1', async (t) => {
  const { spawn } = await import('node:child_process');
  const { dir } = await makeTempStore(t);
  const dbPath = join(dir, 'emma.sqlite');
  // Pre-open schema
  const s = await new Store(dbPath).open();
  s.close();

  const workerCode = `
    import { Store } from './apps/server/lib/store.mjs';
    import { randomUUID } from 'node:crypto';
    const store = await new Store(process.env.TEST_DB).open();
    const res = store.tryAcquireApiReservationsAtomically({
      checks: [{ id: randomUUID(), poolKey: 'openai:api.openai.com:shared:*', effectiveConcurrency: 1, estInputTokens: 100, estOutputTokens: 50 }],
      ownerPid: process.pid,
      ownerInstance: 'proc-' + process.pid,
      nowMs: Date.now(),
      expiresAtMs: Date.now() + 60_000
    });
    console.log(JSON.stringify(res.acquired));
    store.close();
  `;
  const runWorker = () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', workerCode], {
      cwd: process.cwd(),
      env: { ...process.env, TEST_DB: dbPath },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let out = '';
    child.stdout.on('data', d => { out += d; });
    child.on('error', reject);
    child.on('close', code => {
      if (code !== 0) return reject(new Error(`worker exit ${code}`));
      resolve(JSON.parse(out.trim()));
    });
  });

  const results = await Promise.all([runWorker(), runWorker(), runWorker(), runWorker()]);
  const winners = results.filter(Boolean).length;
  assert.equal(winners, 1, `Expected exactly 1 winning process out of 4 racing on limit=1, got ${winners}`);

  // Verify same-process multi-instance isolation as well
  const store2 = await new Store(dbPath).open();
  const r2 = store2.tryAcquireApiReservationsAtomically({
    checks: [{ id: 'inst-b-1', poolKey: 'openai:api.openai.com:shared:*', effectiveConcurrency: 1, estInputTokens: 100, estOutputTokens: 50 }],
    ownerPid: process.pid,
    ownerInstance: 'inst-b',
    nowMs: Date.now(),
    expiresAtMs: Date.now() + 60_000
  });
  assert.equal(r2.acquired, false);
  store2.close();
});

test('25. Reservation cleanup works cleanly on cancellation, failure, and regulator close()', async (t) => {
  const { store } = await makeTempStore(t);
  const reg = new ApiTrafficRegulator({ store, config: { adaptiveStartConcurrency: 1 } });
  const blocker = await reg.acquire({ provider: 'openai', endpoint: 'https://api.openai.com/v1/chat/completions', model: 'gpt-4o' });
  assert.equal(store.countActiveApiReservations('openai:api.openai.com:default:*').activeCount, 1);

  const ac = new AbortController();
  const cancelledWait = reg.acquire({ provider: 'openai', endpoint: 'https://api.openai.com/v1/chat/completions', model: 'gpt-4o', signal: ac.signal });
  const shutdownWait = reg.acquire({ provider: 'openai', endpoint: 'https://api.openai.com/v1/chat/completions', model: 'gpt-4o' });
  ac.abort(new Error('task cancelled'));
  await assert.rejects(() => cancelledWait, /cancelled/i);

  blocker.release();
  // Waiter should acquire immediately after release OR reject cleanly on close
  const acquiredNext = await shutdownWait;
  acquiredNext.release();
  assert.equal(store.countActiveApiReservations('openai:api.openai.com:default:*').activeCount, 0);

  // Failed execute releases reservation cleanly
  await assert.rejects(() => reg.execute({
    provider: 'openai',
    endpoint: 'https://api.openai.com/v1/chat/completions',
    model: 'gpt-4o',
    maxRetries: 0,
    run: async () => { throw new Error('boom'); }
  }), /boom/);
  assert.equal(store.countActiveApiReservations('openai:api.openai.com:default:*').activeCount, 0);

  // close() rejects queued waiters safely with REGULATOR_CLOSED
  const hold = await reg.acquire({ provider: 'openai', endpoint: 'https://api.openai.com/v1/chat/completions', model: 'gpt-4o' });
  const pendingOnShutdown = reg.acquire({ provider: 'openai', endpoint: 'https://api.openai.com/v1/chat/completions', model: 'gpt-4o' });
  reg.close();
  await assert.rejects(() => pendingOnShutdown, err => err?.code === 'REGULATOR_CLOSED');
  hold.release();
  assert.equal(store.countActiveApiReservations('openai:api.openai.com:default:*').activeCount, 0);
});

test('26. Streaming tool_calls SSE event triggers markStreamStarted and refuses mid-stream replay', async () => {
  const { readProviderPayload } = await import('../apps/agent/engine.mjs');
  const reg = new ApiTrafficRegulator({ config: { adaptiveStartConcurrency: 2, defaultMaxRetries: 3 } });
  let attempts = 0;
  await assert.rejects(() => reg.execute({
    provider: 'openai',
    endpoint: 'https://api.openai.com/v1/chat/completions',
    model: 'gpt-4o',
    isStream: true,
    run: async (ctx) => {
      attempts += 1;
      const enc = new TextEncoder();
      let pulled = 0;
      const body = new ReadableStream({
        pull(controller) {
          pulled += 1;
          if (pulled === 1) {
            controller.enqueue(enc.encode('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"read_file","arguments":"{\\"p"}}]}}]}\n\n'));
            return;
          }
          controller.error(Object.assign(new Error('stream dropped mid-tool-call'), { status: 503, retryable: true }));
        }
      });
      const fakeRes = {
        ok: true,
        status: 200,
        headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? 'text/event-stream' : null) },
        body
      };
      await readProviderPayload(fakeRes, { onStreamEvent: () => ctx.markStreamStarted() });
    }
  }));
  assert.equal(attempts, 1, 'Dropped tool_calls SSE stream must NEVER be replayed');
  assert.equal(reg.diagnostics().pools[0].activeStreams, 0);
  reg.close();
});

test('27. All LLM execution paths route through rateRegulator (no bypasses)', async (t) => {
  const { dir, store } = await makeTempStore(t);
  const reg = new ApiTrafficRegulator({ store });
  const purposes = new Set();
  const origExec = reg.execute.bind(reg);
  reg.execute = (opts) => {
    purposes.add(opts.purpose);
    return origExec(opts);
  };
  const runtime = new AgentRuntime({
    store,
    settings: { provider: 'openai', model: 'gpt-4o-mini', requestTimeoutMs: 5000, maxRetries: 0 },
    workspace: dir,
    rateRegulator: reg,
    rethinkActions: true,
    reviewResponses: true,
    provider: {
      async complete(messages) {
        const sys = messages[0].content || '';
        if (sys.includes('## Inbound WhatsApp message screening')) return { shouldReply: true, decision: 'engage', isTask: false };
        if (sys.includes('## Pre-action rethink check')) return { action: 'proceed', reason: 'ok' };
        if (sys.includes('## Pre-send response review guardrail')) return { action: 'send', text: 'Reviewed!' };
        return { type: 'final', text: 'Hello!' };
      }
    }
  });
  await runtime.screenInboundMessage({ chatId: '15551234567@s.whatsapp.net', senderId: '15551234567', text: 'hi' });
  const task = await runtime.createTask({ goal: 'Say hi', conversationId: '15551234567@s.whatsapp.net' });
  await runtime.running.get(task.id);
  assert.ok(purposes.has('inbound_screening'), `missing inbound_screening in ${[...purposes]}`);
  assert.ok([...purposes].some(p => p.startsWith('task') || p === 'step' || p.includes('model')), `missing task execution purpose in ${[...purposes]}`);
  assert.ok(purposes.has('response_review'), `missing response_review in ${[...purposes]}`);
  reg.close();
});

test('28. Secrets are redacted from 429 error snippets, SQLite profiles/events, and diagnostics', async (t) => {
  const { store } = await makeTempStore(t);
  const reg = new ApiTrafficRegulator({ store });
  const leakedKey = 'sk-proj-SUPERSECRETKEY9876543210ABCDEF';
  await assert.rejects(() => reg.execute({
    provider: 'openai',
    endpoint: 'https://api.openai.com/v1/chat/completions',
    accountScope: hashAccountFingerprint(leakedKey),
    model: 'gpt-4o',
    maxRetries: 0,
    run: async () => {
      const err = new Error(`Rate limit hit for Bearer ${leakedKey} on org`);
      err.status = 429;
      err.retryable = true;
      err.rateLimitHeaders = { 'retry-after': '10' };
      throw err;
    }
  }));
  const rateDiag = await runDiagnostics({ scope: 'rate_limits' }, { store, rateRegulator: reg });
  const provDiag = await runDiagnostics({ scope: 'provider' }, { store, settings: { provider: 'openai', model: 'gpt-4o' }, env: { OPENAI_API_KEY: leakedKey }, rateRegulator: reg });
  const blob = JSON.stringify({ rateDiag, provDiag, profiles: store.listApiRateProfiles(), events: store.listApiRateEvents() });
  assert.ok(!blob.includes(leakedKey), 'Raw API key must never appear in diagnostics, profiles, or events');
  assert.ok(rateDiag.provenanceLegend?.confirmed && rateDiag.provenanceLegend?.local && rateDiag.provenanceLegend?.estimated && rateDiag.provenanceLegend?.unknown);
  assert.equal(rateDiag.pools[0].localWindowUsage.source, LIMIT_SOURCE.LOCAL);
  assert.equal(rateDiag.pools[0].estimatedCapacity.source, LIMIT_SOURCE.ESTIMATED);
  reg.close();
});

