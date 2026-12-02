# EMMA socket documentation

This directory is EMMA's reference library for socket integrations. It contains documentation only; it is not a live socket, capability registry, authorization system, or executable adapter. The Node gateway remains the sole owner of any live JavaScript socket.

## Current status

Baileys is documented under `sockets/bailey/`. This checkout does **not** currently install or pin `@whiskeysockets/baileys`, so no live Baileys operation is advertised as available. The references below are a compatibility baseline sourced from the official Baileys documentation and repository, checked 2026-12-02. Before enabling an adapter, pin an exact package version, inspect its lockfile and dependency lifecycle, compare the installed exports/types with these references, and run the gateway admission tests.

Read `bailey/version-compatibility.md` first. Then read only the operation-specific document needed for a task. Documentation never authorizes an operation by itself.
