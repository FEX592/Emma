# EMMA socket references

`sockets/` contains technical integration interfaces and documentation. It is separate from `skills/`, which contains reusable workflows. The live Baileys-compatible connection is owned by the Node gateway; the model never receives the socket object.

This checkout pins `plogme@2.2.17`. The agent can call the flexible `whatsapp_operation` tool, dispatched by `apps/gateway/baileys.mjs`. Implemented operations are text send, media send (image/video/audio/document/sticker), group metadata, participating-group listing, contact lookup, profile-picture lookup, and participant add/remove/promote/demote. The gateway also discovers callable public methods from the connected socket and forwards generic method calls with JSON arguments; convenience operations handle file-based media. Pairing and reconnection remain gateway lifecycle operations. Invoking arbitrary exposed socket methods can have consequential effects. Tests use mocks and do not prove account-side live operation.

Read `bailey/version-compatibility.md` for installed-library context. The exact callable surface depends on the installed package and live socket; request `discover` at runtime rather than relying on a static capability list.
