# Wolf Sockets version compatibility

## Current project state

The manifest follows npm's `latest` dist-tag for `wolfsocket`; it currently resolves to `1.1.0`, recorded in `pnpm-lock.yaml` for reproducible installs. The live adapter imports it through `apps/gateway/baileys.mjs`; mocks are restricted to tests. The package is ESM and declares Node.js `>=20.0.0`, while EMMA requires Node.js `>=22.13.0`.

The installed package exports all functions currently required by the adapter: `makeWASocket`, `Browsers`, `DisconnectReason`, `WAMessageStubType`, `useMultiFileAuthState`, `downloadMediaMessage`, and `fetchLatestBaileysVersion`. The adapter resolves LIDs using `signalRepository.lidMapping.getPNForLID()` and does not use Plogme-specific `findUserId()`.

## Admission and upgrade review

For any package version change, record and verify:

- exact version and registry integrity hash;
- lockfile and transitive dependency review;
- exported module format and declarations;
- lifecycle scripts and build approvals;
- auth persistence, reconnect, event, and message-schema tests;
- outbound-host and consequential-operation review;
- `pnpm audit --prod` result;
- gateway pairing/connection guard behavior and review date.

The current `pnpm audit --prod` reports no known vulnerabilities. The current resolved package's `preinstall` script checks that Node.js 20 or later is being used. These package checks and automated mocked adapter tests do not prove real-account behavior or guarantee the third-party fork's security.

Sources: <https://www.npmjs.com/package/wolfsocket>, <https://registry.npmjs.org/wolfsocket/-/wolfsocket-1.1.0.tgz>, <https://github.com/wolvarex-254/wolfsocket>, <https://socket.dev/npm/package/wolfsocket/alerts/1.1.0>, <https://baileys.wiki/installation>.
