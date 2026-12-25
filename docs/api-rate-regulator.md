# Universal API Traffic & Rate Regulation + Context Optimization

EMMA routes every LLM request through a single centralized, provider-agnostic service: `ApiTrafficRegulator` (`apps/server/lib/api-rate-regulator.mjs`).

## Architecture Overview

- **Single central choke point**:
  - `OpenAIProvider` (`apps/agent/engine.mjs`) executes every HTTP attempt through `this.rateRegulator.execute(...)`, preserving raw response headers and error payloads on both success and failure.
  - `AgentRuntime` (`apps/agent/engine.mjs`) instantiates or accepts a shared `ApiTrafficRegulator` and routes every LLM call site (`inbound_screening`, `response_review`, `pre_action_rethink`, `failure_explanation`, `system_notification`, `task_acknowledgement`, main task step, `proposal_repair`, `stuck_wrapup`, and `loop_warning`) through `completeWithRecoveryRetry(...)` → `rateRegulator`.
  - `server.mjs` creates one shared `ApiTrafficRegulator` backed by SQLite (`store.mjs`) and exposes live snapshots at `/api/diagnostics` and via `diagnose(scope="provider"|"system"|"rate_limits")`.

## Provenance Tiers

Every tracked limit uses explicit provenance (`LIMIT_SOURCE`):

| Tier | Meaning |
| --- | --- |
| `confirmed` | Directly reported by provider headers or explicit 429 body limits. |
| `local` | Counted locally by EMMA inside rolling 1-minute / 24-hour windows. |
| `estimated` | Adaptive ceiling inferred from sustained traffic or throttling without provider headers. |
| `unknown` | Not yet observed. Never reported as confirmed capacity. |

## Provider Adapter Interface & Extending Providers

Adapters optionally expose:
- `getRateLimitInfo()` → `{ provider, endpoint, model, accountScope, supportsHeaders, supportsStreaming, sharePoolAcrossModels }`
- `extractRateLimitMetadata({ headers, payload, status, error, endpoint, model })`

Built-in extractors (`EXTRACTOR_REGISTRY`):
- **Anthropic native**: `anthropic-ratelimit-requests-{limit,remaining,reset}`, `anthropic-ratelimit-tokens-*`, `anthropic-ratelimit-input-tokens-*`, `anthropic-ratelimit-output-tokens-*`, `anthropic-organization-id`, `x-should-retry`, `retry-after`.
- **OpenAI-compatible** (OpenAI, Groq, Together, Fireworks, NVIDIA NIM, Gemini OpenAI-compat, custom): `x-ratelimit-{limit,remaining,reset}-{requests,tokens}`, daily `rpd`/`tpd` variants, IETF draft `ratelimit-*`, `retry-after`, `retry-after-ms`, Go durations (`1m2.5s`, `6ms`, `2h10m`), concurrency & monthly quota headers, and 429 body numeric hints.
- **Generic fallback**: For any new/unknown provider, uses moderate adaptive mode (safe starting concurrency of 4, zero artificial wait when healthy, gradual ramp-up on sustained success, multiplicative decrease + burst smoothing on 429).

To add a new provider extractor without changing the regulator core:
```js
import { registerRateLimitExtractor } from './api-rate-regulator.mjs';
registerRateLimitExtractor('my_provider', ({ headers, payload, status, error, nowMs }) => ({ /* metadata */ }));
```

## Pool Resolution & Cross-Process Coordination

- Pool keys (`resolvePoolKey`) combine `providerFamily:host:accountScope:modelScope`. Raw API keys are **never** stored or logged; account separation uses a truncated SHA-256 hash (`hashAccountFingerprint`).
- By default, models sharing the same provider endpoint and account share a pool (`sharePoolAcrossModels: true`) to avoid underestimating org/account limits. Pass `sharePoolAcrossModels: false` when independent per-model limits are confirmed.
- SQLite tables in `apps/server/lib/store.mjs`:
  - `api_rate_profiles`: persisted confirmed limits, adaptive ceilings, cooldowns, health, last throttle.
  - `api_rate_reservations`: atomic active reservations keyed by PID and TTL expiry (`recoverStaleApiReservations()` cleans up expired locks on startup).
  - `api_rate_events`: bounded ring (500 rows) of throttle, cooldown, retry, quota, and limit-change events.

## Recovery, Retries & Streaming

- Honours `Retry-After` (delta seconds, HTTP-date, `retry-after-ms`, Go durations) and reset timestamps up to `maxRetryWaitMs` (default 60s), replacing the previous 5-second hard cap.
- Falls back to exponential backoff with jitter when no provider hint is returned.
- Refuses blind replay for non-retryable codes (`400`, `401`, `402`, `403`, `404`, `422`), explicit `x-should-retry: false`, ambiguous non-idempotent timeouts, and streaming failures after tokens started flowing.
- Streaming calls retain their concurrency slot via `holdStream()` until the stream finishes, errors, or aborts—never interrupting active streams.
- Supports `AbortSignal` task cancellation and `deadlineAt` enforcement both in-queue and during retry waits.
- Priority lanes (`critical`, `interactive`, `normal`, `background`, `low`) include anti-starvation aging.

## Context Reduction Changes

Measured against the repo baseline before optimization:

| Component | Before | After | Reduction |
| --- | --- | --- | --- |
| `config/emma-system-prompt.md` | 38,861 bytes | 10,155 bytes | -73.9% |
| Owner `TOOL_DEFINITIONS` schemas | 33,338 bytes | 19,849 bytes | -40.5% |
| `runtimeTriageSystemPrompt` | 7,317 bytes | 1,913 bytes | -73.9% |
| Static task prompt footprint (incl. deduped `promptForTask` + voice suffix) | ~79,699 bytes | ~30,704 bytes | -61.5% |

Additional savings:
- Removed duplicate rule blocks from `promptForTask` that already live in `runtimeSystemPrompt`.
- Stripped `toolCallHistory` / `toolCallArchivedCounts` from `taskManagerPayload.currentTask.checkpoint` (already shown in the compact `Previous tool calls` ledger).
- Omitted empty arrays and default boilerplate fields from `promptForTask`.
- Lowered `PROMPT_RESULT_LIMIT` (`6000` → `3000`) and `PROMPT_RESULT_KEEP` (`12` → `8`) with tiered compaction (older 4 capped at 700 chars).
- Added Anthropic ephemeral prompt caching (`cache_control: { type: 'ephemeral' }`) on large static system prompts.

## Diagnostics

- `diagnose(scope="provider")`: includes `rateRegulation` snapshot and `recentRateEvents`.
- `diagnose(scope="rate_limits")`: full live pools + persisted profiles + recent events.
- `diagnose(scope="system")`: includes `provider.rateRegulation`.
- `GET /api/diagnostics`: includes `rateRegulator` snapshot.

## Known Limitations

- `TTSProvider` (`apps/agent/tts.mjs`) is a separate audio-synthesis HTTP client and is not yet routed through `ApiTrafficRegulator` (LLM traffic only).
- Cross-process token accounting uses SQLite reservation snapshots rather than a shared distributed Redis/memory store; very short sub-millisecond bursts across separate OS hosts are not coordinated.
- Default `maxRetryWaitMs` caps single-retry sleeps at 60s so interactive tasks do not hang indefinitely on long daily quota resets.
