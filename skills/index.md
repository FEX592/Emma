# EMMA Skills Index (`skills/index.md`)

This directory contains reusable task workflows and operational protocols for EMMA, kept separate from technical integration docs in `sockets/`. All Markdown files in `skills/` are preloaded into every model system prompt (with this index first) and can also be read directly from disk.

Whenever a skill is created, updated, or removed in `skills/`, update the summary below so changes are clearly reflected in the system prompt.

## Available Skills

| Skill File | Purpose & When to Use |
|---|---|
| `skills/memory-protocol.md` | How to classify (`preference`, `rule`, `fact`, `person`, `project`, `lesson`), scope (`actor`, `chat`, `global`), save, update, query, dedupe, and delete durable memories without storing secrets. |
| `skills/self-diagnostics-and-repair.md` | How to investigate task/tool failures using `diagnose`, perform safe repairs using `repair`, and execute minimal test-verified code/config fixes (`npm test` / `pnpm test`). |
| `skills/whatsapp-groups-and-contacts.md` | How to look up groups (`find_group`, `list_groups`), resolve contacts, tag members natively (`@Name` + `mentions`) without leaking raw JIDs, send any media/file type, and safely manage group participants. |
| `skills/README.md` | Directory policy explaining runtime preloading and the separation between `skills/` and `sockets/`. |

## Maintaining Skills
1. Create or edit `skills/<skill-name>.md` when establishing a repeatable workflow or operational rule.
2. Add or update its entry in this `skills/index.md` summary table.
3. Changes take effect automatically on the next model call via preloading.
