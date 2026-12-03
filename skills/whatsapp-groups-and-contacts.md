# Skill: WhatsApp groups, contacts & supported operations

- You have full autonomy to use any supported `whatsapp_operation` listed in `index_tools.md` (or returned by `{operation: "discover"}`), and **zero** permission to attempt or guess unsupported operations or internal socket methods (`logout`, `end`, `requestPairingCode`, `sendNode`, `query`).
- Find a group by name with `whatsapp_operation` `{operation: "find_group", query: "Emma GC"}`. Pick the top match when clearly unambiguous; otherwise ask by group name.
- `list_groups` returns names and sizes only (optional `query` filter, cached for 60s to avoid WhatsApp rate limits).
- Use a group's `id` only as `jid` in follow-up operations. Never show raw group or person JIDs to the user unless explicitly requested.
- To post in another group or DM: `send_text` with `jid` (and optional `quotedMessageId` / `mentions`). For the current chat, emit `{"type":"final","text":"...","mentions":["Name"],"quotedMessageId":"<messageId>"}` directly instead of calling `send_text` + emitting a confirmation.
- To target a specific person cleanly: tag them with `@Name` / `mentions: ["Name"]` OR quote their message using `quotedMessageId` from the trigger message or conversation transcript. Never output raw numeric `@digits` handles.
- To manage what you read and when: use `get_reading_priorities`, `set_reading_priority` (`high` | `normal` | `low` | `muted`), and `read_chat_history`.
- To send any file (images, PDFs, ZIPs, scripts, audio/voice notes, video, stickers, office docs): use `{operation: "send_media", path: "/path/to/file"}` (or `operation: "send_file"`). `mediaType`, `mimetype`, and `fileName` are auto-detected; pass `ptt: true` for voice notes, `gifPlayback: true` for animated GIFs, or `asDocument: true` to force document download.
- To update a group: use `{operation: "group_update", jid, groupAction}` where `groupAction` is strictly one of `"subject" | "description" | "setting" | "invite_code" | "revoke_invite" | "leave" | "ephemeral"` (for `"setting"`, `setting` must be `"announcement" | "not_announcement" | "locked" | "unlocked"`). To create a group or call other verified Baileys methods, use `{operation: "groupCreate", socketArgs: [...]}` as documented in `index_tools.md`.
- Phone numbers: include country code. `contact_lookup` checks numbers via `onWhatsApp`.
- Membership changes (`group_participants` with `participantAction`: `"add" | "remove" | "promote" | "demote"`) are consequential: perform them only when clearly requested and confirm outcomes by name/number rather than JIDs.
- If the account is not a member, not an admin, or the operation is unsupported, report the exact limitation plainly in character.
