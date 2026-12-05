# Live pairing adapter review

## Decision

The documented dependency is admitted as `plogme@2.2.20` from the JavaScript package registry, pinned in `pnpm-lock.yaml` by the integrity shown below. pnpm is the only supported package manager. EMMA loads the dependency only through `apps/gateway/baileys.mjs`; the live adapter is required at runtime. Tests inject mocked adapters and do not establish account-side connectivity.

The package is a maintained Baileys fork, not the official WhiskeySockets package. Its exported surface was checked from the exact tarball: `makeWASocket`, `useMultiFileAuthState`, `DisconnectReason`, `Browsers`, `downloadMediaMessage`, credential events, connection updates, message upserts, pairing-code requests, and `sendMessage` are present. EMMA selects `Browsers.android('13')` by default so WhatsApp can deliver view-once media to a phone-class companion; `EMMA_WA_BROWSER=ubuntu` remains available for web-class compatibility. The package's bundled lifecycle script only checks the Node engine. The production gateway does not expose the raw socket to the agent or browser.

The dependency audit for the installed tree reported zero known advisories at review time. Static inspection also found fork-specific optional network helpers, including `fetchLatestBaileysVersion` targeting `pair.crysnovax.link`; EMMA does not call that helper. Live WhatsApp traffic still necessarily reaches WhatsApp endpoints through the protocol client. A changed package version requires this review again.

## Runtime controls

- Auth state is stored under `$EMMA_HOME/auth/baileys` with restrictive directory permissions and is never put in SQLite, the dashboard, prompts, model context, logs, or Git.
- `creds.update` is persisted immediately through the package auth-state callback.
- `connection.update` drives paired, reconnecting, logged-out, and failed states. Logged-out and account-replaced sessions do not reconnect automatically.
- `messages.upsert` accepts only `notify` events and normalizes text messages at the gateway boundary. History/backfill events are ignored by the inbound path.
- Delivered `viewOnceMessage`, `viewOnceMessageV2`, and `viewOnceMessageV2Extension` media are unwrapped and downloaded through the normal private inbound-media path. Empty view-once stubs are surfaced as unavailable; no automatic cache deletion is added.
- Outbound text is restricted to the adapter's validated `sendText(jid, text)` method. The raw JavaScript socket is not serialized or returned.
- Pairing codes are returned only to the same-origin local dashboard response. They must be treated as secrets and never copied into chat, prompts, logs, screenshots, or issues.

## Exact package evidence

- Package: `plogme`
- Version: `2.2.20`
- Registry integrity (recorded in `pnpm-lock.yaml`): `sha512-JD0VbrRIyQ0iIdLaLBZbsQteU2fipGhDjRsC9Tq6uw55CJ+UuVbJ7EcwNLD0EVjRuJnkkwJOGYF9d0VQzo/ubQ==`
- Node requirement: `>=20.0.0`; EMMA requires Node `>=22.13.0`.
- Package repository declared by registry metadata: `https://github.com/crysnovax/bailey`
- Static dependency audit: `pnpm audit --prod` reported zero advisories for the installed tree at review time.

## Source notes

- [plogme registry package](https://www.npmjs.com/package/plogme) — package identity, version, installation, and exported usage.
- [plogme source tarball](https://registry.npmjs.org/plogme/-/plogme-2.2.20.tgz) — exact source artifact reviewed for exports, scripts, and network helpers.
- [Baileys QR authentication guide](https://baileys.wiki/authentication/qr-code) — connection update and QR lifecycle concepts shared by the fork.
- [Baileys pairing-code guide](https://baileys.wiki/authentication/pairing-code) — phone format and pairing-code flow reference.
- [Baileys session-management guide](https://baileys.wiki/authentication/session-management) — credential persistence and private auth-state guidance.
- [Baileys events guide](https://baileys.wiki/concepts/events) — connection, credential, and message event concepts.
- [plogme advisory history](https://github.com/advisories/GHSA-q276-hmjg-47qw) — historical concern affecting old `1.0.x` releases; the exact v2.2.20 package remains a fork with its own review obligations.
