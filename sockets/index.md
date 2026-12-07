# EMMA Sockets Index (`sockets/index.md`)

This directory contains technical integration references for external transports and socket APIs used by EMMA (distinct from workflow guides in `skills/`). All Markdown files under `sockets/` are preloaded into every model system prompt (with this index first) and can be read directly on disk.

Whenever socket adapters, pinned library versions, gateway operations, or socket documentation are edited, update this `sockets/index.md` summary and the corresponding Markdown files under `sockets/`.

## Available Socket Integrations

| Socket / Area | Implementation & Library | Summary |
|---|---|---|
| WhatsApp (`sockets/bailey/`) | `apps/gateway/baileys.mjs` (`wolfsocket@1.1.0`) | Live WhatsApp Web socket kept inside the Node gateway with an outbound leak firewall and pairing/connection guard. Exposed through `whatsapp_operation`: 6 store operations (`read_chat_history`, `set_reading_priority`, `get_reading_priorities`, `list_events`, `list_media`, `pull_media`), 20 gateway convenience operations (`discover`, `send_text`, `send_media`, `send_file`, `react`, `edit_message`, `delete_message`, `mark_read`, `send_poll`, `send_location`, `send_presence`, `find_group`, `list_groups`, `group_metadata`, `group_participants`, `group_update`, `contact_lookup`, `profile_picture`, `block_contact`, `unblock_contact`), and **all live raw Wolf Sockets/Baileys-compatible socket methods** via `socketArgs`. Only pairing and connection-lifecycle internals (`requestPairingCode`, `fetchQRCode`, `logout`, `end`, `ws`, `ev`, `authState`, `saveCreds`, etc.) are blocked. |

## Reference Files Summary

- **`sockets/README.md`** — Gateway ownership model, pairing/connection restriction policy, and runtime `discover` rule.
- **`sockets/bailey/README.md`** — Wolf Sockets package identity, documented extensions, and Baileys-compatible API reference topics.
- **Connection & Auth (`sockets/bailey/`)**: `getting-started.md`, `socket-configuration.md`, `connection-management.md`, `authentication.md` — Socket initialization, pairing code lifecycle, reconnects, and credential persistence (gateway-managed; blocked from direct tool calls).
- **Messaging & Media (`sockets/bailey/`)**: `event-handling.md`, `messaging.md`, `message-replies.md`, `mentions.md`, `reactions.md`, `media.md`, `message-management.md` — Receiving events, sending text/media/PTT audio/stickers/documents, quoted replies, native `@mention` tags, reactions, edits, and deletions.
- **Groups, Contacts & State (`sockets/bailey/`)**: `groups.md`, `participants.md`, `presence.md`, `newsletters.md` — Group metadata, participant management (`add`/`remove`/`promote`/`demote`), `group_update` (`subject`/`description`/`setting`/`invite_code`/`revoke_invite`/`leave`/`ephemeral`), typing presence, communities, and newsletters.
- **API Surface & Constraints (`sockets/bailey/`)**: `utilities.md`, `types-and-interfaces.md`, `version-compatibility.md`, `limitations.md`, `examples.md` — Baileys-compatible helpers and interfaces, Wolf Sockets 1.1.0 compatibility, and rate-limit/safety guardrails.
