# EMMA socket references

`sockets/` contains technical integration interfaces and documentation. It is separate from `skills/`, which contains reusable workflows. The live Baileys-compatible connection is owned by the Node gateway; the model never receives the socket object.

This checkout pins `plogme@2.2.20`. The agent interacts exclusively through `whatsapp_operation`, handled in `apps/agent/outbound-guard.mjs`, `apps/agent/engine.mjs`, and `apps/gateway/baileys.mjs`:
- **6 store operations** (`read_chat_history`, `set_reading_priority`, `get_reading_priorities`, `list_events`, `list_media`, `pull_media`)
- **20 gateway convenience operations** (`discover`, `send_text`, `send_media`, `send_file`, `react`, `edit_message`, `delete_message`, `mark_read`, `send_poll`, `send_location`, `send_presence`, `find_group`, `list_groups`, `group_metadata`, `group_participants`, `group_update`, `contact_lookup`, `profile_picture`, `block_contact`, `unblock_contact`)
- **Unrestricted raw `plogme@2.2.20` socket methods**: Any live callable socket method (including `sendNode`, `query`, `sendRawMessage`, `assertSessions`, `uploadPreKeys`, `resyncAppState`, `checkStatusWA`, `rejectCall`, `checkUsername`, and nested helpers like `signalRepository.*`) is exposed by `discover` and callable via `socketArgs`.
- **Pairing & connection lifecycle ONLY are blocked**: `requestPairingCode`, `fetchQRCode`, `pairingCode`, `requestRegistrationCode`, `register`, `startFreshPairing`, `completePairing`, `waitForPairing`, `logout`, `end`, `connect`, `reconnect`, `disconnect`, `shutdown`, `ws`, `ev`, `authState`, `auth`, and `saveCreds` (plus JS prototype keys) remain owned by the gateway and are **hard-blocked** with `WHATSAPP_OPERATION_UNSUPPORTED` / `CAPABILITY_UNSUPPORTED`.

Use `operation: "discover"` to inspect all live operations exposed on the paired socket, and check `sockets/bailey/version-compatibility.md` for installed-library context. Tests use mocks and do not prove account-side live operation.
