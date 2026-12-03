# EMMA socket documentation

This directory is EMMA's reference library for socket integrations. The live Baileys connection is owned by the Node gateway; the model does not receive the socket object. The gateway exposes a limited set of registered operations to agent tasks through the active authorized connection, currently normalized inbound text handling, text replies, typing updates, and owner-only WhatsApp access management. These operations are agent capabilities; the socket documentation itself is not an executable adapter or permission grant. Only tools actually offered by the runtime are callable.

## Current status

Baileys is documented under `sockets/bailey/`. This checkout installs and pins `plogme@2.2.17`, the fork selected by the supplied EMMA material. The references below are a compatibility baseline assembled from upstream Baileys documentation, the plogme npm tarball, and installed exports/types. The live adapter is required at runtime. Deterministic test cases may inject mocks; these mocks are not runtime functionality.

Before claiming support for any additional Baileys operation, inspect the corresponding gateway implementation and verify the current tool registry and authorization checks. Do not imply access to the broader Baileys API (such as chat history, media, calls, broadcasts, deletion, or group administration) when no registered tool implements it.

Read `bailey/version-compatibility.md` first. Then read only the operation-specific document needed for a task. Documentation never authorizes an operation by itself.
