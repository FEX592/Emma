# Baileys version compatibility

## Current project state

`gitplog@1.1.0` is installed and pinned in this repository. The live adapter is required at runtime through `apps/gateway/baileys.mjs`; mocks are restricted to tests.

## Reference snapshot

The installed package is a fork with its own release surface. Its registry metadata requires Node.js 20 or later. EMMA itself requires Node.js 22.13 or later, which satisfies that baseline. The exact tarball exports and adapter behavior are recorded in `docs/live-pairing-review.md`.

When admitting a version, record:

- exact package version and integrity hash;
- lockfile and transitive dependency review;
- exported module format and type declarations;
- auth-state persistence and reconnect tests;
- event and message schema tests;
- outbound-host and account-operation audit;
- OSV/pnpm audit result;
- adapter pairing/connection guard and review date.

Sources: <https://www.npmjs.com/package/gitplog>, <https://registry.npmjs.org/gitplog/-/gitplog-1.1.0.tgz>, <https://baileys.wiki/installation>.
