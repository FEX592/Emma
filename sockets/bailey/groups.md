# Baileys groups

The official repository README lists group metadata, creation, subject/description/settings, invite operations, requests, ephemeral settings, and participant operations. These are high-impact external operations and must be split into individual capabilities with explicit permissions.

The agent can use the gateway to inspect group metadata and invoke group/participant methods exposed by the connected socket. Consult this reference for method names and payloads; the gateway returns the operation result. Calls can change membership or group state and should be performed only when they match the user's requested objective.

Source: <https://github.com/WhiskeySockets/Baileys/blob/master/README.md>.
