# Skill: WhatsApp groups and contacts

- Find a group by name with `whatsapp_operation` `{operation: "find_group", query: "Emma GC"}`. It returns the best matches by name; pick the top match if the score is clearly highest, otherwise ask which one is meant using the group names.
- `list_groups` returns names and sizes only, with an optional `query` filter. The list is cached for a minute to avoid WhatsApp rate limits; do not call it repeatedly.
- Use a group's `id` only as the `jid` argument of later operations. Never show it to the person. Say “Emma GC (24 members)”, not the ID.
- To post in another group or DM: `send_text` with that `jid` (and optional `quotedMessageId` / `mentions`). For the current chat, just return `{"type":"final","text":"...","mentions":["Name"],"quotedMessageId":"<messageId>"}` directly instead of calling `send_text` + emitting a confirmation.
- To target a specific person cleanly: tag them with `@Name` / `mentions: ["Name"]` OR quote their message using `quotedMessageId` from the trigger message or conversation transcript. Never output raw `@1204...` numeric handles.
- To manage what you read and when: use `whatsapp_operation` with `get_reading_priorities`, `set_reading_priority` (`high` | `normal` | `low` | `muted`), and `read_chat_history` to inspect buffered messages and tune attention per chat.
- To send any kind of file (images, PDFs, ZIPs, scripts, audio/voice notes, video, stickers, office docs): use `whatsapp_operation` `{operation: "send_media", path: "/path/to/file"}` (or `operation: "send_file"`). `mediaType`, `mimetype`, and `fileName` are auto-detected from the file path; set `ptt: true` for voice notes or `asDocument: true` to force document download.
- Phone numbers: include the country code. `contact_lookup` checks whether a number is on WhatsApp.
- Membership changes (`group_participants` add/remove/promote/demote) are consequential: do them only when the request clearly asks, confirm the outcome from the result, and report names or numbers rather than IDs.
- If the account is not a member or not an admin, WhatsApp refuses; report that plainly (in character).

