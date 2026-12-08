# EMMA Quick Actions Index (`quick-actions/index.md`)

This directory contains **reusable 1-shot launch commands** (`/command`) for EMMA, parallel to `skills/` (`skills/index.md`) and `sockets/` (`sockets/index.md`). All Markdown files in `quick-actions/` are preloaded into model calls (with this index first), but a registered slash command sent in WhatsApp is parsed and executed directly without model screening, planning, or narration.

Quick actions turn repeated multi-step tasks (combining `skills/`, `sockets/`, `whatsapp_operation`, inbound media pulling, memory, and shell/Python steps) into **single-shot parameterized launch codes**. The owner controls action definitions; anyone admitted by the current chat-access policy can invoke them, subject to each step's normal role permissions and safety guards. Never hardcode fixed WhatsApp JIDs, secrets, or literal `media/inbound/` paths inside a quick action—parameterize them so every saved quick action remains reusable across chats and tasks.

## Available Quick Actions

| Launch Code | File | Summary | Parameters | Combines |
|---|---|---|---|---|
| `/chat-catchup` | `quick-actions/chat-catchup.md` | Read recent messages, list recent inbound media, and check shared chat memory in a single call. | `query`, `chatId` | `skills/memory-protocol.md`, `skills/whatsapp-groups-and-contacts.md`, `sockets/bailey/message-management.md`, `sockets/bailey/media.md`, `whatsapp_operation:read_chat_history`, `whatsapp_operation:list_media` |
| `/forward-media` | `quick-actions/forward-media.md` | Pull a recent or quoted inbound media file and forward it to a named WhatsApp group in one shot. | `group*`, `target`, `kind`, `caption` | `skills/whatsapp-groups-and-contacts.md`, `sockets/bailey/media.md`, `sockets/bailey/groups.md`, `whatsapp_operation:pull_media`, `whatsapp_operation:find_group`, `whatsapp_operation:send_media` |
| `/getpp` | `quick-actions/getpp.md` | Fetch a WhatsApp profile picture for any phone number (with country code) and send it to the current chat. | `number*`, `caption` | `skills/whatsapp-groups-and-contacts.md`, `sockets/bailey/utilities.md`, `sockets/bailey/media.md`, `whatsapp_operation:profile_picture`, `whatsapp_operation:send_media` |
| `/group-tag-announce` | `quick-actions/group-tag-announce.md` | Look up a WhatsApp group by name, hydrate participant names, and send a natively tagged message in one shot. | `group*`, `text*`, `mention` | `skills/whatsapp-groups-and-contacts.md`, `sockets/bailey/groups.md`, `sockets/bailey/mentions.md`, `whatsapp_operation:find_group`, `whatsapp_operation:group_metadata`, `whatsapp_operation:send_text` |
| `/pull-media` | `quick-actions/pull-media.md` | Instantly pull the latest, quoted, or matching inbound media file into context without scanning folders. | `target`, `kind`, `query`, `chatId` | `skills/whatsapp-groups-and-contacts.md`, `sockets/bailey/media.md`, `whatsapp_operation:pull_media` |
| `/sticker` | `quick-actions/sticker.md` | Choose a fitting saved sticker or audio-sticker item and send it into the current chat. | `pack`, `kind`, `caption` | `manage_sticker_packs` |
| `/unlock-viewonce` | `quick-actions/unlock-viewonce.md` | Pull a view-once image/video from a quoted or recent message and resend it as a regular file in the same chat. | `target`, `kind`, `caption` | `skills/whatsapp-groups-and-contacts.md`, `sockets/bailey/media.md`, `sockets/bailey/message-replies.md`, `whatsapp_operation:pull_media`, `whatsapp_operation:send_media` |
| `/update-restart` | `quick-actions/update-restart.md` | Owner-only 1-shot self-update that runs git pull, performs a complete shutdown, and starts ./run.sh. | `mode`, `allowDirty`, `remote`, `branch` | `skills/self-diagnostics-and-repair.md`, `manage_system_update` |

## Maintaining Quick Actions
1. Successful multi-step tasks are automatically recorded as exact, pending workflow candidates from the real tool trace. Review and parameterize a candidate before promoting it; never promote one-off paths, fixed JIDs, or secrets.
2. When you intentionally create a reusable action, generalize it with `{{param}}` placeholders and `{{steps.alias.field}}` chaining, then save it via `quick_action(action="save", ...)`.
3. This `quick-actions/index.md` table updates automatically whenever quick actions are saved or deleted via the `quick_action` tool.
4. Run any quick action in one shot via `quick_action(action="run", name="...", params={...})` or `quick_action(action="run", command="/slug key=val ...")`, or directly from CLI with `pnpm run qa -- /slug ...`.
