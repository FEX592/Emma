# EMMA socket documentation

This directory is EMMA's reference library for socket integrations. It contains documentation only; it is not a live socket, capability registry, authorization system, or executable adapter. The Node gateway remains the sole owner of any live JavaScript socket.

## Current status

Baileys is documented under `sockets/bailey/`. This checkout installs and pins `plogme@2.2.17`, the fork selected by the supplied EMMA material. The references below are a compatibility baseline assembled from upstream Baileys documentation, the plogme npm tarball, and installed exports/types. The live adapter is required at runtime. Deterministic test cases may inject mocks; these mocks are not runtime functionality.

Read `bailey/version-compatibility.md` first. Then read only the operation-specific document needed for a task. Documentation never authorizes an operation by itself.
