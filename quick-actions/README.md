# EMMA Quick Actions (`quick-actions/`)

Quick actions are **reusable 1-shot launch commands** (`/command`) stored as Markdown files with an embedded `quick-action` JSON recipe block. Every file in this folder is preloaded into EMMA's system prompt (with `quick-actions/index.md` first), just like `skills/` and `sockets/`.

## Design Rules
1. **Non-fixed, parameterized templates only**: Never hardcode personal/group JIDs (`...@g.us`, `...@s.whatsapp.net`), literal `media/inbound/<timestamp>-...` file paths, or secrets/API keys. Always use runtime parameters (`{{param}}`, `{{param|default}}`, `{{chatId}}`) and chained step outputs (`{{steps.alias.field}}`).
2. **Combine skills, sockets & media pulling**: A single quick action can chain `whatsapp_operation` (including `pull_media`, `find_group`, `send_media`, `send_text`, `read_chat_history`, `group_metadata`), durable `memory`, file tools, and shell/Python steps (`run_command`, `run_python`) in one tool call.
3. **Self-learning workflow**: Whenever EMMA figures out a multi-step task that she can reuse for future requests, generalize it and save it with `quick_action(action="save", ...)` (owner-only). `quick-actions/index.md` refreshes automatically.
