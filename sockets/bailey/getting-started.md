# Baileys getting started

## Official baseline

The official installation guide says the package is published as `@whiskeysockets/baileys` and requires Node.js 20 or later. The repository README shows an ESM import using `makeWASocket` and warns that the 7.x line contains breaking changes.

## EMMA admission procedure

1. Choose an exact owner-approved version; do not install an unpinned edge build.
2. Install with lifecycle scripts disabled for review, inspect the lockfile and dependency tree, and run the project supply-chain checks.
3. Inspect the installed package exports and TypeScript declarations.
4. Create one adapter module that imports Baileys; do not scatter imports across EMMA.
5. Run connect-time tests for outbound hosts, account operations, auth persistence, and event shapes.
6. Register only capabilities that pass the tests.

Sources: <https://baileys.wiki/installation>, <https://github.com/WhiskeySockets/Baileys/blob/master/README.md>.
