# EMMA Self-Programmable WhatsApp Event Runtime

EMMA's legacy declarative trigger system (`whatsapp-triggers.mjs` / `trigger-engine.mjs` / `manage_whatsapp_triggers`) has been replaced by a single authoritative, self-programmable JavaScript/ESM event runtime (`apps/server/lib/wa-event-runtime.mjs`) exposed via the owner-only tool `manage_whatsapp_modules` and REST endpoints under `/api/whatsapp/modules`.

Instead of selecting from predefined trigger schemas or JSON condition/action arrays, EMMA writes, organizes, tests, hot-reloads, diagnoses, and maintains real executable `.mjs` / `.js` modules that run directly against the authenticated Baileys runtime.

## Architecture Overview

1. **Universal Baileys Event Ingress (`apps/gateway/baileys.mjs`)**
   - Wraps `sock.ev.emit` with a non-destructive tap (`__emmaUniversalTap`) that forwards **every** Baileys event—including future or previously unseen event names not listed in `ALL_WHATSAPP_INBOUND_EVENTS`—to registered raw event listeners with original payloads preserved verbatim.
   - `creds.update` is strictly excluded from module ingress so authentication material never enters user/EMMA-authored modules.
   - Existing normalized `onEvent` pipelines for chat intake, policy screening, memory, and task routing continue to run unchanged.

2. **Authenticated Live Socket Proxy (`gateway.getRuntimeHandle()`)**
   - Modules receive `ctx.sock`, a live Proxy over the active `BaileysAdapter.sock`.
   - The proxy dynamically resolves `adapter.sock` on every property access, so modules survive reconnects automatically without recreating sockets or managing auth files.
   - Direct property mutations are blocked (`SOCKET_MUTATION_BLOCKED`), and pairing/auth lifecycle methods and credential objects (`requestPairingCode`, `fetchQRCode`, `logout`, `end`, `connect`, `reconnect`, `disconnect`, `shutdown`, `ws`, `ev`, `authState`, `auth`, `creds`, `keys`, `saveCreds`, etc.) are blocked via the shared `isPairingConnectionSocketMethodBlocked` guard.
   - Every other real Baileys method and property passes straight through (`sendMessage`, `relayMessage`, `groupMetadata`, `groupParticipantsUpdate`, `sendPresenceUpdate`, `readMessages`, `query`, `sendNode`, `profilePictureUrl`, `onWhatsApp`, etc.).

3. **EMMA-Owned Module Directory**
   - Modules live on disk under `<EMMA_HOME>/whatsapp-modules/` (single-file `<id>.mjs` or multi-file `<id>/index.mjs` + supporting modules).
   - Registry metadata, per-module key-value state (`ctx.kv`), and recent structured logs persist in SQLite (`wa_modules`, `wa_module_state`, `wa_module_logs`), with a `.registry.json` fallback when SQLite is absent.
   - Path-traversal protection (`resolveSafeInside`) blocks any read/write outside the module root directory.

4. **Module Contract**
   A module may export any of:
   - `export async function setup(ctx) { ... }` (and optional `export async function teardown(ctx) { ... }` or return a cleanup function from `setup`)
   - `export const events = ['messages.upsert', 'group-participants.update']; export async function handle(evt, ctx) { ... }` (or `onEvent`)
   - `export default async function (ctxOrEvent, maybeCtx) { ... }`

5. **Context API (`ctx`)**
   - `ctx.meta` — `{ id, name, entry, dir, version, enabled, bypassReadMode, timeoutMs, maxConsecutiveErrors }`
   - `ctx.sock` — live authenticated Baileys socket Proxy (during `test` without `liveSocket: true`, a recording mock Proxy)
   - `ctx.baileys` — `{ isConnected, state, getOwnJid, getOwnNumber, normalizeJid, getCachedGroupMetadata, getStoredMessageContent, executeOperation, discover, socketInfo, availableEvents }`
   - `ctx.on(pattern, handler, opts?)` / `ctx.once(...)` / `ctx.off(...)`
     - `pattern`: exact event name (`'messages.upsert'`, `'group-participants.update'`), prefix wildcard (`'group-*'`), or `'*'`
     - `opts`: `{ raw: boolean, includeSelf: boolean, bypassReadMode: boolean, dedupe: boolean, dedupeKey: fn|string, priority: number }`
   - `ctx.emit(eventName, payload, opts?)` — emit custom internal events across cooperating modules (depth-capped at `MAX_EVENT_DEPTH = 8`)
   - `ctx.sendText(jid, text, opts?)` / `ctx.reply(evt, text, opts?)` — guarded, WhatsApp-formatted helpers
   - `ctx.kv` — SQLite-backed `{ get(k), set(k, v), delete(k), all() }` scoped to the module
   - `ctx.policy` — `{ isOwner(jidOrNumber), evaluateInbound(...), checkDestination(...), getChatAccess(), getOwnerNumbers() }`
   - `ctx.modules` — `{ list(), get(id), call(id, fnName, ...args), emit(eventName, payload) }`
   - `ctx.export(name, fn)` — expose helper methods for other modules to call via `ctx.modules.call`
   - `ctx.setTimeout` / `ctx.setInterval` / `ctx.clearTimer` — tracked timers automatically cleared on stop/hot-reload/shutdown
   - `ctx.log(level, message, data?)` / `ctx.signal` (`AbortSignal`) / `ctx.settings`

   Handlers returning `{ bypassAgent: true }` (or `{ handled: true, bypassAgent: true }`) skip chat screening and avoid waking the LLM agent loop for that event.

6. **Reliability & Isolation**
   - Every handler invocation runs with a per-module timeout (`DEFAULT_MODULE_TIMEOUT_MS = 15_000`, configurable 250ms–120s).
   - Errors are caught, logged to `wa_module_logs`, and counted; modules auto-stop after `maxConsecutiveErrors` (default `10`) without affecting Baileys or unrelated modules.
   - Dedupe cache prevents duplicate deliveries on retried events.
   - Recursive custom-event loops are bounded by `MAX_EVENT_DEPTH = 8`.
   - Hot reload (`reload` / `update`) imports modules with a unique cache-busting query string and atomically tears down prior listeners, timers, and `AbortSignal`.
   - On server startup, `waEventRuntime.startEnabled()` attaches raw ingress and automatically reloads all enabled modules with their persisted `ctx.kv` state intact.

7. **REST API (Dashboard / Local Control)**
   - `GET /api/whatsapp/modules` — runtime status + module list
   - `POST /api/whatsapp/modules` — create a module (up to 256KB body)
   - `GET /api/whatsapp/modules/:id` — inspect metadata, files, and health
   - `PUT /api/whatsapp/modules/:id` — update code/files/settings and hot-reload
   - `DELETE /api/whatsapp/modules/:id` — stop and delete module
   - `POST /api/whatsapp/modules/:id/{start|stop|reload|enable|disable|test}`
   - `GET /api/whatsapp/modules/:id/logs?limit=80`

8. **Security Boundaries**
   - Creating, modifying, reloading, testing, and deleting modules via `manage_whatsapp_modules` is **owner-only**.
   - Modules never receive `creds.update`, Signal keys, or pairing/auth lifecycle socket methods.
   - File access is jailed strictly to `<EMMA_HOME>/whatsapp-modules/`.
