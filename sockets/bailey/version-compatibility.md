# Baileys version compatibility

## Current project state

`plogme@2.2.17` is installed and pinned in this repository. The live adapter is available through `apps/gateway/baileys.mjs` when `EMMA_WHATSAPP_MODE=live`; simulator mode remains the default when unset.

## Reference snapshot

The installed package is a fork with its own release surface. Its npm metadata requires Node.js 20 or later. EMMA itself requires Node.js 22.13 or later, which satisfies that baseline. The exact tarball exports and adapter behavior are recorded in `docs/live-pairing-review.md`.

When admitting a version, record:

- exact npm version and integrity hash;
- lockfile and transitive dependency review;
- exported module format and type declarations;
- auth-state persistence and reconnect tests;
- event and message schema tests;
- outbound-host and account-operation audit;
- OSV/npm audit result;
- adapter capability allowlist and review date.

Sources: <https://www.npmjs.com/package/plogme>, <https://registry.npmjs.org/plogme/-/plogme-2.2.17.tgz>, <https://baileys.wiki/installation>.
