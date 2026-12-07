# EMMA socket references

`sockets/` contains technical integration interfaces and documentation. It is separate from `skills/`, which contains reusable workflows. The live WhatsApp connection is owned by the Node gateway; the model never receives the socket object.

This checkout follows npm's `latest` dist-tag for `wolfsocket`, WOLF TECH's Baileys-compatible WebSocket fork. The current tag resolves to `1.1.0`; the pnpm lockfile snapshots that artifact. The agent interacts exclusively through `whatsapp_operation`, handled in `apps/agent/outbound-guard.mjs`, `apps/agent/engine.mjs`, and `apps/gateway/baileys.mjs`:
- **6 store operations** (`read_chat_history`, `set_reading_priority`, `get_reading_priorities`, `list_events`, `list_media`, `pull_media`)
- **20 gateway convenience operations** (`discover`, `send_text`, `send_media`, `send_file`, `react`, `edit_message`, `delete_message`, `mark_read`, `send_poll`, `send_location`, `send_presence`, `find_group`, `list_groups`, `group_metadata`, `group_participants`, `group_update`, `contact_lookup`, `profile_picture`, `block_contact`, `unblock_contact`)
- **All live raw Wolf Sockets socket methods** are discoverable through `discover` and callable via `socketArgs`.
- **Pairing and connection lifecycle remain gateway-owned**: `requestPairingCode`, `fetchQRCode`, `logout`, `end`, `ws`, `ev`, `authState`, `saveCreds`, and related internals are hard-blocked from agent calls.

Use `operation: "discover"` to inspect the exact public methods exposed by the connected socket. Check `sockets/bailey/version-compatibility.md` for package and compatibility details. Tests use mocks and do not prove account-side live connectivity.
