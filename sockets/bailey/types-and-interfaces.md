# Baileys types and interfaces

Use the exact exported declarations from the admitted package version. Important areas include `AuthenticationState`, `SignalKeyStore`, socket configuration, event maps, connection state, message keys, message content, JIDs, group metadata, and media results.

Do not copy method signatures from a different major version into an adapter. At startup, record the package version and adapter compatibility result. Normalize external types at the gateway boundary so agent and server code do not depend on live library objects.

Source: <https://github.com/WhiskeySockets/Baileys>.
