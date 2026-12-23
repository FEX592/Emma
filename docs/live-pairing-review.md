# Live pairing adapter review

## Decision

The documented dependency is admitted as `gitplog@1.1.0` from the JavaScript package registry, with the integrity shown below. EMMA loads the dependency only through `apps/gateway/baileys.mjs`; the live adapter is required at runtime. Tests inject mocked adapters and do not establish account-side connectivity.

The package is a maintained Baileys fork, not the official WhiskeySockets package. Its exported surface was checked from the installed package: `makeWASocket`, `useMultiFileAuthState`, `DisconnectReason`, `Browsers`, `downloadMediaMessage`, credential events, connection updates, message upserts, pairing-code requests, and `sendMessage` are present. EMMA selects `Browsers.android('13')` by default so WhatsApp can deliver view-once media to an Android phone-class companion; `EMMA_WA_BROWSER=ubuntu` remains available for web-class compatibility. The production gateway does not expose the raw socket to the agent or browser.

## Runtime controls

- Auth state is stored under `$EMMA_HOME/auth/baileys` with restrictive directory permissions and is never put in SQLite, the dashboard, prompts, model context, logs, or Git.
- `creds.update` is persisted immediately through the package auth-state callback.
- `connection.update` drives paired, reconnecting, logged-out, and failed states. Logged-out and account-replaced sessions do not reconnect automatically.
- `messages.upsert` accepts only `notify` events and normalizes text messages at the gateway boundary. History/backfill events are ignored by the inbound path.
- Delivered `viewOnceMessage`, `viewOnceMessageV2`, and `viewOnceMessageV2Extension` media are unwrapped and downloaded through the normal private inbound-media path. Empty view-once stubs are surfaced as unavailable; no automatic cache deletion is added.
- Outbound text is restricted to the adapter's validated `sendText(jid, text)` method. The raw JavaScript socket is not serialized or returned.
- Pairing codes are returned only to the same-origin local dashboard response. They must be treated as secrets and never copied into chat, prompts, logs, screenshots, or issues.

## Exact package evidence

- Package: `gitplog`
- Version: `1.1.0`
- Registry integrity: `sha512-FcijfAEsjpuVE0Sv49MLLFDWWteK/5S1YmJPdrKzjqN/kuH94Bp7hnLLevhg8UwCFuCeLvPa24WGpboq5iVqRA==`
- Node requirement: `>=20.0.0`; EMMA requires Node `>=22.13.0`.
- Package repository declared by registry metadata: `https://github.com/gitplog/GO`

## Source notes

- [gitplog registry package](https://www.npmjs.com/package/gitplog) — package identity, version, installation, and exported usage.
- [gitplog source tarball](https://registry.npmjs.org/gitplog/-/gitplog-1.1.0.tgz) — exact source artifact reviewed for exports and companion registration behavior.
- [Baileys QR authentication guide](https://baileys.wiki/authentication/qr-code) — connection update and QR lifecycle concepts shared by the fork.
- [Baileys pairing-code guide](https://baileys.wiki/authentication/pairing-code) — phone format and pairing-code flow reference.
- [Baileys session-management guide](https://baileys.wiki/authentication/session-management) — credential persistence and private auth-state guidance.
- [Baileys events guide](https://baileys.wiki/concepts/events) — connection, credential, and message event concepts.
