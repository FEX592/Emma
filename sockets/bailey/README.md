# Baileys reference index

Baileys is a TypeScript/JavaScript WebSocket library for interacting with WhatsApp Web. EMMA must treat it as an external, versioned dependency. The installed runtime package is **plogme@2.2.17**. The live adapter is selected explicitly with `EMMA_WHATSAPP_MODE=live`; simulator mode remains the default when unset.

## Reference map

- Setup and socket lifecycle: `getting-started.md`, `socket-configuration.md`, `connection-management.md`
- Auth: `authentication.md`
- Events and messages: `event-handling.md`, `messaging.md`, `message-replies.md`, `mentions.md`, `reactions.md`
- Groups and media: `groups.md`, `participants.md`, `media.md`
- Presence and message state: `presence.md`, `message-management.md`
- Surface area and safety: `utilities.md`, `types-and-interfaces.md`, `version-compatibility.md`, `limitations.md`

Every executable operation must be exposed through a validated gateway capability with a schema, permission, risk class, adapter version, and verification result.
