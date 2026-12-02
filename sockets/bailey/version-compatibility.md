# Baileys version compatibility

## Current project state

`@whiskeysockets/baileys` is not installed or pinned in this repository. The live adapter is therefore unavailable and the gateway remains a simulator.

## Reference snapshot

The official GitHub README currently warns of breaking changes in 7.x and directs users to the Baileys wiki and migration guide. The official installation documentation requires Node.js 20 or later. EMMA itself requires Node.js 22.13 or later, which satisfies that baseline, but this does not establish adapter compatibility.

When admitting a version, record:

- exact npm version and integrity hash;
- lockfile and transitive dependency review;
- exported module format and type declarations;
- auth-state persistence and reconnect tests;
- event and message schema tests;
- outbound-host and account-operation audit;
- OSV/npm audit result;
- adapter capability allowlist and review date.

Sources: <https://baileys.wiki/installation>, <https://github.com/WhiskeySockets/Baileys/blob/master/README.md>, <https://migrate-latest.whiskey.so/>.
