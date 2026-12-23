# Baileys getting started

## Official baseline

The supplied EMMA material selects the registry package `gitplog@1.1.0`, which is a Baileys fork with an ESM `makeWASocket` import and Node.js 20 or later requirement. Read the exact installed types and README before using fork-specific features.

## EMMA admission procedure

1. Use the exact pinned version selected by the project; do not install an unpinned edge build.
2. Install with lifecycle scripts disabled for review, inspect the lockfile and dependency tree, and run the project supply-chain checks.
3. Inspect the installed package exports and TypeScript declarations.
4. Create one adapter module that imports Baileys; do not scatter imports across EMMA.
5. Run connect-time tests for outbound hosts, account operations, auth persistence, and event shapes.
6. Register only capabilities that pass the tests.

Sources: <https://www.npmjs.com/package/gitplog>, <https://baileys.wiki/installation>, <https://github.com/WhiskeySockets/Baileys/blob/master/README.md>.
