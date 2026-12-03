# EMMA Tool Index (`index_tools.md`)

This file is the authoritative inventory of EMMA's current tools available for tool calling. The runtime preloads `index_tools.md` into every model system prompt and keeps it readable on disk so any edits to tools, arguments, or capabilities are immediately reflected.

When adding, modifying, or removing a tool in `apps/agent/engine.mjs` (or gateway operations in `apps/gateway/baileys.mjs`), update this file to match.

## CRITICAL: Exact Top-Level Tool Names Only

Always check `Allowed tool names ONLY` in the task prompt before calling a tool:
- Only the 12 tool names listed below (`list_files`, `read_file`, `write_file`, `run_command`, `save_memory`, `search_memory`, `delete_memory`, `search_episodes`, `diagnose`, `repair`, `whatsapp_operation`, `manage_chat_access`) exist as top-level tools—and non-owners with default settings only receive the 4 memory tools.
- Never call WhatsApp operation names (`find_group`, `list_groups`, `send_text`, `send_media`, `sendMessage`, etc.) or Baileys method names as top-level tools; pass them via `whatsapp_operation` with `{"operation":"..."}`.
- Never call skill names or Markdown filenames (`skills/...`, `sockets/...`, `index_tools.md`) as tool names; read them via `read_file` if needed, or read them directly from the preloaded system prompt.

## Tool Access by Actor Role

| Actor Role | Policy (`nonOwnerTools`) | Available Tools |
|---|---|---|
| `owner` / `local-owner` | any | All 12 tools (`STANDARD_AGENT_TOOLS` + `manage_chat_access`) |
| `participant` / non-owner | `full` | 11 tools (`STANDARD_AGENT_TOOLS`, excluding `manage_chat_access`) |
| `participant` / non-owner | `chat` (default) | 4 memory tools (`save_memory`, `search_memory`, `delete_memory`, `search_episodes`) |

## Current Tools Available for Tool Calling

### 1. Filesystem & Environment Execution
- **`list_files`** — List files and directories under the configured agent root (`/` by default).
  - Arguments: `{ path?: string, recursive?: boolean, maxEntries?: integer (1-500) }`
  - Tip: Pass `recursive: true` to map subdirectories quickly in a single call (automatically skips `.git` and `node_modules`).
- **`read_file`** — Read a UTF-8 text file under the configured agent root.
  - Arguments: `{ path: string (required), startLine?: integer (>=1), endLine?: integer (>=1) }`
  - Tip: For large files, pass 1-indexed `startLine` and `endLine` to inspect exact sections cleanly without truncation.
- **`write_file`** — Create or atomically replace a UTF-8 text file inside the configured agent root.
  - Arguments: `{ path: string (required), content: string (required) }`
- **`run_command`** — Run any shell command directly as EMMA inside its Linux/proot environment (no nested sandbox or command allowlist).
  - Arguments: `{ command: string (required), timeoutMs?: integer (>=1) }`
  - Tip: Omit `timeoutMs` for long-running commands, or set it to bound hanging commands.

### 2. Durable Memory & Episodic History
- **`save_memory`** — Persist a durable, non-secret fact, preference, standing rule, person, project, or lesson across restarts.
  - Arguments: `{ key: string (required), content: string (required), scope?: "actor"|"chat"|"global", kind?: "preference"|"rule"|"fact"|"person"|"project"|"lesson", importance?: integer (1-5), pinned?: boolean }`
  - Notes: `scope: "global"` is owner-only. Reuse the same `key` to update existing memory. Never store secrets or credentials.
- **`search_memory`** — Retrieve saved memories across accessible scopes (`actor`, `chat`, `global`).
  - Arguments: `{ query?: string, kind?: string, scope?: "actor"|"chat"|"global" }`
- **`delete_memory`** — Forget a saved memory by exact key and scope (defaults to `actor`; `global` is owner-only).
  - Arguments: `{ key: string (required), scope?: "actor"|"chat"|"global" }`
- **`search_episodes`** — Search durable episodic records of prior completed and failed tasks for the actor or shared chat.
  - Arguments: `{ query?: string }`

### 3. Self-Diagnostics & Repair
- **`diagnose`** — Inspect EMMA's internal health and failure records without guessing.
  - Arguments: `{ scope: "recent_failures"|"task"|"system" (required), ref?: string, limit?: integer (1-20) }`
  - Notes: Use `scope: "task"` with the 8-character `Reference` from an error reply, or `scope: "system"` for WhatsApp/provider/DB health.
- **`repair`** — Execute safe runtime self-repairs.
  - Arguments: `{ action: "reconnect_whatsapp"|"dedupe_memory"|"close_stuck_tasks" (required) }`

### 4. WhatsApp Gateway & Access Control
- **`whatsapp_operation`** — Interact with the live WhatsApp gateway (`apps/gateway/baileys.mjs`) without exposing the raw socket.
  - Arguments: `{ operation: string (required), query?: string, limit?: integer (1-50), jid?: string, text?: string, mediaType?: "image"|"video"|"audio"|"document"|"sticker", path?: string, caption?: string, filename?: string, mimetype?: string, ptt?: boolean, gifPlayback?: boolean, asDocument?: boolean, mentions?: string[], messageId?: string, messageIds?: string[], quotedMessageId?: string, priority?: "high"|"normal"|"low"|"muted", reason?: string, emoji?: string, fromMe?: boolean, participant?: string, groupAction?: "subject"|"description"|"setting"|"invite_code"|"revoke_invite"|"leave"|"ephemeral", subject?: string, description?: string, setting?: "announcement"|"not_announcement"|"locked"|"unlocked", duration?: integer, question?: string, options?: string[], selectableCount?: integer, latitude?: number, longitude?: number, name?: string, address?: string, state?: "available"|"unavailable"|"composing"|"recording"|"paused", socketArgs?: string[], numbers?: string[], participantAction?: "add"|"remove"|"promote"|"demote" }`
  - Convenience operations:
    - Messaging & targeted replies: `discover`, `send_text` (supports `quotedMessageId` & `mentions`), `send_media`, `send_file`, `react`, `edit_message`, `delete_message`, `mark_read`, `send_poll`, `send_location`, `send_presence`
    - Reading & priorities: `read_chat_history` (inspect recent/unread messages in a chat and mark read), `set_reading_priority` (`high` | `normal` | `low` | `muted` + `reason`), `get_reading_priorities` (list tracked chats by priority and unread count)
    - Groups & contacts: `find_group`, `list_groups`, `group_metadata`, `group_participants`, `group_update`, `contact_lookup`, `profile_picture`, `block_contact`, `unblock_contact`
    - Generic fallback: any live `plogme` socket method name discovered via `discover`, passing arguments in `socketArgs` (objects/arrays can be passed as JSON strings).
  - Tip: To reply in the current chat, emit `{"type":"final","text":"...","mentions":["Name"],"quotedMessageId":"..."}` directly instead of `whatsapp_operation(send_text)`. Use `discover` to see live callable socket methods.
- **`manage_chat_access`** *(Owner-only)* — Inspect or update DM/group access policies, group reading mode (`adaptive` | `random` | `tagged_only` | `continuous`), contact allow/block rules, and group mute/allow lists directly from WhatsApp.
  - Arguments: `{ action: "get"|"set_policy"|"allow_contact"|"block_contact"|"unblock_contact"|"allow_group"|"mute_group"|"unmute_group" (required), dmPolicy?: "all"|"allowlist"|"owners_only", groupPolicy?: "all"|"allowlist"|"disabled", groupReadMode?: "adaptive"|"random"|"tagged_only"|"continuous", nonOwnerTools?: "chat"|"full", phoneNumber?: string, groupJid?: string }`

## Editing & Usage Rules
- Always rely on observed tool outputs before claiming results.
- Never paste raw tool-call JSON (such as `{"write_file":{...}}`), `<think>` tags, `<tool_call>` blocks, or internal scratchpad reasoning into user-facing text. Use native tool calling or `{"type":"tool_call","tool":"...","arguments":{...}}`.
- Never emit a `final` reply promising to check or run something later when a tool above can run right now.
- Record tool additions or parameter changes here so EMMA's system prompt stays synchronized with runtime capabilities.

