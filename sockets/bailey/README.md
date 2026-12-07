# Wolf Sockets reference index

`wolfsocket` is WOLF TECH's Baileys-compatible TypeScript/JavaScript WebSocket fork for WhatsApp Web. EMMA follows npm's `latest` dist-tag; it currently resolves to `1.1.0`, which the pnpm lockfile records as the reproducible artifact. Its documented standard Baileys APIs are used through the single live adapter in `apps/gateway/baileys.mjs`; mocked adapters are limited to tests and do not establish live connectivity.

Wolf Sockets documents these additional APIs: `sendGroupStatus()` for group status updates, `sendArticleCard()` for external-ad reply cards, `markdownTable` message content and Markdown table helpers, and enhanced sticker fields. These are package-provided capabilities, not proof of WhatsApp account-side support; inspect the connected socket and test live behavior before relying on them.

## Reference map

- Setup and socket lifecycle: `getting-started.md`, `socket-configuration.md`, `connection-management.md`
- Auth: `authentication.md`
- Events and messages: `event-handling.md`, `messaging.md`, `message-replies.md`, `mentions.md`, `reactions.md`
- Groups and media: `groups.md`, `participants.md`, `media.md`
- Presence and message state: `presence.md`, `message-management.md`
- Surface area and safety: `utilities.md`, `types-and-interfaces.md`, `version-compatibility.md`, `limitations.md`
