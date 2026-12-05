# EMMA socket references

`sockets/` contains technical integration interfaces and documentation. It is separate from `skills/`, which contains reusable workflows. The live Baileys-compatible connection is owned by the Node gateway; the model never receives the socket object.

This checkout pins `plogme@2.2.20`. The agent interacts exclusively through `whatsapp_operation`, which is protected by a **strict capability allowlist** in `apps/agent/outbound-guard.mjs`, `apps/agent/engine.mjs`, and `apps/gateway/baileys.mjs`:
- **3 store operations** (`read_chat_history`, `set_reading_priority`, `get_reading_priorities`)
- **20 gateway convenience operations** (`discover`, `send_text`, `send_media`, `send_file`, `react`, `edit_message`, `delete_message`, `mark_read`, `send_poll`, `send_location`, `send_presence`, `find_group`, `list_groups`, `group_metadata`, `group_participants`, `group_update`, `contact_lookup`, `profile_picture`, `block_contact`, `unblock_contact`)
- **Allowlisted safe `plogme@2.2.20` socket methods** (`SAFE_BAILEYS_SOCKET_METHODS` in `apps/agent/outbound-guard.mjs` / `index_tools.md`) callable via `socketArgs`.
- **Internal transport/auth/lifecycle/payment/experimental socket methods** (`logout`, `end`, `requestPairingCode`, `fetchQRCode`, `sendNode`, `sendRawMessage`, `query`, `assertSessions`, `uploadPreKeys`, `resyncAppState`, `removeCompanionDevice`, `setPassword`, `payments*`, `upi*`, `metaAi*`, etc.) are **never** exposed by `discover` and are **hard-blocked** with `WHATSAPP_OPERATION_UNSUPPORTED` / `CAPABILITY_UNSUPPORTED`.

Use `operation: "discover"` to see the exact verified operations live on the connected socket, and check `sockets/bailey/version-compatibility.md` for installed-library context. Tests use mocks and do not prove account-side live operation.
