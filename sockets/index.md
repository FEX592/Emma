# EMMA Sockets Index (`sockets/index.md`)

This directory contains technical integration references for external transports and socket APIs used by EMMA (distinct from workflow guides in `skills/`). All Markdown files under `sockets/` are preloaded into every model system prompt (with this index first) and can be read directly on disk.

Whenever socket adapters, pinned library versions, gateway operations, or socket documentation are edited, update this `sockets/index.md` summary and the corresponding Markdown files under `sockets/`.

## Available Socket Integrations

| Socket / Area | Implementation & Library | Summary |
|---|---|---|
| WhatsApp (`sockets/bailey/`) | `apps/gateway/baileys.mjs` (`plogme@2.2.17`) | Live WhatsApp Web socket kept private inside the Node gateway. Exposed to EMMA strictly through the `whatsapp_operation` tool (`discover` for live socket methods, plus convenience operations for messaging, media/files, groups, contacts, presence, and participants). |

## Reference Files Summary

- **`sockets/README.md`** — Gateway ownership model, implemented `whatsapp_operation` capabilities, and runtime `discover` rule.
- **`sockets/bailey/README.md`** — Quick map of all Baileys/`plogme@2.2.17` reference topics.
- **Connection & Auth (`sockets/bailey/`)**: `getting-started.md`, `socket-configuration.md`, `connection-management.md`, `authentication.md` — Socket initialization, QR/pairing code lifecycle, reconnects, and credential persistence.
- **Messaging & Media (`sockets/bailey/`)**: `event-handling.md`, `messaging.md`, `message-replies.md`, `mentions.md`, `reactions.md`, `media.md`, `message-management.md` — Receiving events, sending text/media/PTT audio/stickers/documents, quoted replies, native `@mention` tags, reactions, edits, and deletions.
- **Groups, Contacts & State (`sockets/bailey/`)**: `groups.md`, `participants.md`, `presence.md`, `newsletters.md` — Group metadata, participant management (`add`/`remove`/`promote`/`demote`), typing presence, and channels.
- **API Surface & Constraints (`sockets/bailey/`)**: `utilities.md`, `types-and-interfaces.md`, `version-compatibility.md`, `limitations.md`, `examples.md` — Helper utilities, TypeScript/JS interfaces, `plogme@2.2.17` differences, and rate-limit/safety limitations.
