# EMMA control-plane architecture

## Implemented now

`apps/server` serves the local control dashboard and validates same-origin API requests. It exposes pairing, runtime settings, secret-status, diagnostics, and WhatsApp authorized-number management, but no browser agent-task submission, inspection, or approval routes. `apps/gateway/baileys.mjs` owns the live `plogme@2.2.17` socket, private auth files, pairing-code flow, connection lifecycle, inbound normalization, and outbound text boundary; `apps/gateway/pairing.mjs` owns the adapter-independent lifecycle state machine; mocked adapters are limited to tests. Inbound tasks require a direct phone-number chat whose sender exactly matches a saved number in `whatsapp.allowedNumbers`; the empty list denies all messages, and the sender is checked again before a reply is sent. Actor roles do not change the available file tools. `apps/agent/engine.mjs` provides an iterative bounded agent loop with provider routing, typed proposal validation, optional progress callbacks, and list/read/write tools confined to one configured root (`~/emma` by default). There is no per-actor workspace or approval gate for in-root writes. SQLite stores non-secret settings, durable task state, task traces, and redacted diagnostics/audit data. Environment secrets are outside SQLite and the repository. The dashboard is static and only receives values intended for display; secret endpoints return configured status, never values.

The pairing coordinator serializes state-changing operations. Valid transitions are `unpaired → pairing`, `pairing → paired|failed|unpaired`, `paired → reconnecting|logged_out|unpaired|failed`, `reconnecting → paired|logged_out|failed|unpaired`, and recovery from `failed` or `logged_out` via fresh pairing. Illegal transitions fail with a stable code. The admitted plogme adapter is required at runtime. Tests may inject mocked adapters for deterministic lifecycle and contract checks; these test doubles are not runtime functionality.

The current agent runtime is intentionally a Node.js vertical slice. It does not yet claim the planned Rust core, authenticated Node/Rust IPC, OS-level worker isolation, or full identity enrollment. WhatsApp notify text events are handled by the live Node adapter; broader message capabilities are not implemented. Phone-number authorization supports direct chats only; group chats and unsupported identity formats are ignored. The allowlist decides who may start a task; runtime tools are limited to the declared file operations and confined to the configured project root.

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
