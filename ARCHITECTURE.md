# EMMA control-plane architecture

## Implemented now

`apps/server` serves the local control dashboard and validates same-origin API requests. It exposes pairing, runtime settings, secret-status, diagnostics, and WhatsApp owner-number management, but no browser agent-task submission, inspection, or approval routes. `apps/gateway/baileys.mjs` owns the live `plogme@2.2.17` socket, private auth files, pairing-code flow, connection lifecycle, inbound normalization, and outbound text boundary; `apps/gateway/pairing.mjs` owns the adapter-independent lifecycle state machine; mocked adapters are limited to tests. Every new inbound text notification is sent to the configured model for screening, including unapproved contacts and groups. The model can ignore a message or send a same-chat, text-only conversational reply without tools. The persisted `whatsapp.allowedNumbers` setting remains the compatible owner-number list, and owner/contact/exact-group rules determine which chats may start full tool-using tasks. Owners may configure other direct contacts or enable/remove only the exact group where they make the request. The sender/chat policy is checked again before task progress, final, failure, and timeout replies. `apps/agent/engine.mjs` provides an iterative bounded agent loop with provider routing, typed proposal validation, optional progress callbacks, file tools, and `run_command` confined by bubblewrap to one configured writable root (`/` by default, the whole filesystem visible inside the surrounding sandbox). `EMMA_AGENT_ROOT` can narrow that scope. It preloads the operating prompt, built-in skill manifest, socket capability indexes, and durable memories scoped to the current actor; memory tools save/search/delete non-secret facts in SQLite. Memory is context, not authority. There is no per-actor workspace or approval gate for in-root writes. SQLite also stores non-secret settings, durable task state, task traces, and redacted diagnostics/audit data. Environment secrets are outside SQLite and the repository. The dashboard is static and only receives values intended for display; secret endpoints return configured status, never values.

The pairing coordinator serializes state-changing operations. Valid transitions are `unpaired → pairing`, `pairing → paired|failed|unpaired`, `paired → reconnecting|logged_out|unpaired|failed`, `reconnecting → paired|logged_out|failed|unpaired`, and recovery from `failed` or `logged_out` via fresh pairing. Illegal transitions fail with a stable code. The admitted plogme adapter is required at runtime. Tests may inject mocked adapters for deterministic lifecycle and contract checks; these test doubles are not runtime functionality.

The current agent runtime is intentionally a Node.js vertical slice. It does not yet claim the planned Rust core, authenticated Node/Rust IPC, OS-level worker isolation, or full identity enrollment. WhatsApp notify text events are handled by the live Node adapter and screened by the model; history backfill and media-only messages are excluded. Owner/direct-chat and explicitly enabled exact-group authorization still gates full tool-using tasks. Unsupported identity formats may be screened but cannot receive a reply unless the gateway can validate the same-chat destination. `run_command` uses bubblewrap where available; with the default `/` root only, it can use the already-existing outer sandbox as fallback. Narrower roots require bubblewrap and cannot silently fall back. Command time, output, and inherited environment remain bounded.

## Intended process ownership

A production implementation retains the supplied project's hybrid boundary: Node owns the WhatsApp client, authentication files, and connection lifecycle; Rust owns identity/auth policy, model/agent work, task state, and orchestration; the supervisor independently monitors both. No live socket object crosses IPC. Use a Unix domain socket with restrictive permissions and an authenticated local fallback only where sockets are impractical.

Illustrative envelope:

```json
{
  "protocol_version": 1,
  "request_id": "uuid",
  "correlation_id": "uuid",
  "source": "emma-core",
  "destination": "whatsapp-gateway",
  "kind": "gateway.health",
  "created_at": "ISO-8601",
  "payload": {}
}
```

Validate protocol version, framing/size, schema, peer identity, request timeout, and idempotency key before dispatch. Error responses contain a stable code, safe summary, retryability, and redacted details. Do not return stack traces or credential material.

## Live-library admission

The supplied docs identify `plogme`, and this build admits exact npm package `plogme@2.2.17` with lockfile integrity recorded in `config/accepted-library-behaviors.json` and `docs/live-pairing-review.md`. The review covered the tarball exports, lifecycle script, dependency tree, static outbound helpers, auth persistence, message/connection events, pairing code, and `sendMessage` boundary. EMMA excludes the fork's optional version-fetch helpers and never returns the raw socket. A changed version requires renewed review. Never treat library-provided pairing/status strings as trusted authorization identities.
