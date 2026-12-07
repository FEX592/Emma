# Live pairing adapter review

## Decision

EMMA follows npm's `latest` dist-tag in `package.json`. The current tag resolves to `wolfsocket@1.1.0`; `pnpm-lock.yaml` records its exact artifact for reproducible installs, without fixing the manifest to that version. The package is ESM, declares Node.js `>=20.0.0`, and is loaded only by `apps/gateway/baileys.mjs`. EMMA requires Node.js `>=22.13.0`. The live adapter remains required at runtime; mocked adapter tests do not establish account-side connectivity.

The published entry point exports the functions used by EMMA: `makeWASocket`, `useMultiFileAuthState`, `DisconnectReason`, `Browsers`, `WAMessageStubType`, `downloadMediaMessage`, and `fetchLatestBaileysVersion`. The socket API is Baileys-compatible. The adapter uses Wolf Sockets' standard `signalRepository.lidMapping.getPNForLID()` for LID-to-phone resolution instead of Plogme's fork-specific `findUserId()` method. It continues to use `Browsers.android('13')` by default; `EMMA_WA_BROWSER=ubuntu` remains available for web-class compatibility.

The exact npm tarball was inspected without executing its build scripts. Its `preinstall` script only checks the Node.js major version. pnpm approval for `wolfsocket` is recorded in `pnpm-workspace.yaml`. `pnpm audit --prod` reports no known vulnerabilities. This is a third-party fork with a smaller independent review history than upstream Baileys; the audit and static checks are not a security guarantee. Live WhatsApp protocol behavior still needs account-side testing.

## Runtime controls

- Auth state stays under `$EMMA_HOME/auth/baileys` with restrictive directory permissions and is never put in SQLite, the dashboard, prompts, model context, logs, or Git.
- `creds.update` is persisted immediately through the package auth-state callback.
- `connection.update` drives paired, reconnecting, logged-out, and failed states. Logged-out and account-replaced sessions do not reconnect automatically.
- `messages.upsert` accepts only `notify` events and normalizes text messages at the gateway boundary. History/backfill events are ignored by the inbound path.
- Delivered view-once media is unwrapped and downloaded through the normal private inbound-media path. Empty view-once stubs are surfaced as unavailable; no automatic cache deletion is added.
- Outbound text is restricted to the adapter's validated `sendText(jid, text)` method. The raw JavaScript socket is not serialized or returned.
- Pairing codes are returned only to the same-origin local dashboard response. They remain secrets.

## Current resolution evidence

- Package: `wolfsocket`
- Current npm `latest` resolution: `1.1.0` at review time, 2026-12-07.
- Registry integrity from `pnpm-lock.yaml`: `sha512-LPjDozbcobx5wCNJBOjghnWmLMsHL6wvyjzb9CfvpZlft7kLlze8ZKuh9Fo1TmX8u5Zt3CNwLZJny4Mnmvhg+A==`
- Node requirement: `>=20.0.0`; EMMA requires Node `>=22.13.0`.
- Repository declared in registry metadata: `https://github.com/wolvarex-254/wolfsocket`.
- Lifecycle: `preinstall` checks the Node.js engine requirement.
- `pnpm audit --prod`: no known vulnerabilities at review time, 2026-12-07.

## Sources

- [Wolf Sockets npm package](https://www.npmjs.com/package/wolfsocket) — package identity, version, README, and documented additions.
- [Wolf Sockets 1.1.0 tarball](https://registry.npmjs.org/wolfsocket/-/wolfsocket-1.1.0.tgz) — current `latest` artifact reviewed for exports, engine check, and auth-state implementation.
- [Wolf Sockets source repository](https://github.com/wolvarex-254/wolfsocket) — declared project source.
- [Socket.dev package alerts](https://socket.dev/npm/package/wolfsocket/alerts/1.1.0) — independent package alert page.
- [Baileys authentication guide](https://baileys.wiki/authentication/session-management) — upstream-compatible auth-state reference.
