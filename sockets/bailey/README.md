# Baileys reference index

Baileys is a TypeScript/JavaScript WebSocket library for interacting with WhatsApp Web. EMMA must treat it as an external, versioned dependency. The installed runtime package is **gitplog@1.1.1**. The live adapter is required at runtime; mocks may be used only in tests and do not establish live connectivity.

## Reference map

- Setup and socket lifecycle: `getting-started.md`, `socket-configuration.md`, `connection-management.md`
- Auth: `authentication.md`
- Events and messages: `event-handling.md`, `messaging.md`, `message-replies.md`, `mentions.md`, `reactions.md`
- Groups and media: `groups.md`, `participants.md`, `media.md`
- Presence and message state: `presence.md`, `message-management.md`
- Surface area and safety: `utilities.md`, `types-and-interfaces.md`, `version-compatibility.md`, `limitations.md`

- **Comprehensive reference:** `gitplog-reference.md` — socket composition chain, 730 live-confirmed public methods, event inventory, internal-only capabilities, unsupported/partial features, source paths and line numbers, known defects.
The gateway can enumerate callable public methods on the installed socket and invoke them by operation name with JSON arguments. The tool also has convenience wrappers for text/media and common group/contact actions. The raw socket object remains private to the gateway; generic operations can still trigger consequential WhatsApp actions.
