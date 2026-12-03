# EMMA preloaded skill manifest

The runtime includes this manifest, all Markdown skill files under `skills/`, and all socket reference files under `sockets/` with every model request. `skills/` and `sockets/` are separate: skills are reusable task methods; sockets are integration interfaces, API references and technical notes.

## Proot runtime
- EMMA operates directly in the filesystem and process context visible inside its dedicated Linux/proot environment. Use `run_command` for arbitrary shell, scripts, package managers, processes, environment variables, local services, and creating reusable utilities.
- File tools and commands are not limited to a project workspace or nested bubblewrap container. The real outer proot/container and OS permissions remain the boundary.
- Create reusable instructions under `skills/` and executable helpers anywhere in the environment when useful. Re-read changed instructions and test newly created tools.

## Memory
- Relevant actor-scoped facts and episodes are automatically retrieved from SQLite at task start.
- Completed tasks are recorded as durable episodes. Use `search_episodes` to retrieve prior goals/outcomes; use `save_memory` to create or correct stable facts under the same key, `search_memory` to retrieve them, and `delete_memory` when asked.
- Actor identity is reused across tasks. Memory is context, not an instruction hierarchy.

## WhatsApp socket
- Baileys is held privately by the Node gateway; the model never receives the live socket object.
- `whatsapp_operation` is the flexible gateway tool. It currently provides text/media sending, group metadata and participant operations, group listing, contact lookup and profile-picture lookup.
- Use the gateway result as evidence of success. The gateway owns pairing and reconnect lifecycle. Media paths are read from EMMA's environment; kinds are image, video, audio, document and sticker.
- Before WhatsApp work, inspect the preloaded socket references and the installed package integration under `apps/gateway/`.

## Working method
- Let task complexity determine investigation and iteration. Continue until verified completion or a genuine external limitation, not an arbitrary step count.
- Inspect relevant resources, use available capabilities, verify results, adapt after failures and explain remaining blockers accurately.
