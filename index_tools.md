# EMMA Tool Index (`index_tools.md`)

This file is the authoritative inventory of EMMA's supported tools and WhatsApp/Baileys (`gitplog@1.1.0`) operations. The runtime preloads `index_tools.md` into every model system prompt and enforces these exact tool and pairing/connection boundaries in code (`apps/agent/outbound-guard.mjs`, `apps/agent/engine.mjs`, `apps/gateway/baileys.mjs`).

## Free Will Within Clear Supported Boundaries

- You have **full autonomy** to choose, combine, and chain **any supported tool** in `Allowed tool names ONLY`, **any store/gateway convenience operation**, and **any live raw Baileys/`gitplog` socket method** on the paired connection (discoverable via `operation: "discover"`), except pairing and connection-lifecycle internals.
- You are **guarded against unsupported tools and pairing/connection restrictions**: **never** try, guess, or retry any unlisted top-level tool, invalid enum action, or pairing/connection-lifecycle method/property.
- Pass all WhatsApp operations through `whatsapp_operation` with `{"operation":"..."}`—never as top-level tool names.
- Never call skill names or Markdown filenames (`skills/...`, `sockets/...`, `index_tools.md`) as tool names.

## Tool Access by Actor Role

| Actor Role | Policy (`nonOwnerTools`) | Available Tools |
|---|---|---|
| `owner` / `local-owner` | any | All built-in tools (`STANDARD_AGENT_TOOLS` + owner-only management tools, plus any staged capability tools) |
| `participant` / non-owner | `owners_only` (default) | 0 tools (chatting and tools default to owner-only unless an owner explicitly permits DMs/groups and `nonOwnerTools: "chat"`) |
| `participant` / non-owner | `chat` | Safe chat-only tools (`save_memory`, `search_memory`, `delete_memory`, `search_episodes`, `load_skill` in agent tasks; memory tools only in standalone mode; never file, shell, Python, or WhatsApp tools) |

Voice delivery is native to EMMA's final reply (`delivery: "voice"`), never a tool call: pure voice-note requests disable tools and respond directly just like spontaneous speech, while source-reading voice requests keep role-authorized tools solely for inspecting source material or completing non-voice actions (never for synthesizing or sending EMMA's own voice note).

---

## Supported Top-Level Tools (Exact Names Only)

### 1. Filesystem & Environment Execution
- **`list_files`** — List files and directories under the configured agent workspace root. Available to all actor roles; it does not grant write, shell, or WhatsApp access.
  - Arguments: `{ path?: string, recursive?: boolean, maxEntries?: integer (1–500) }`
- **`read_file`** — Read a UTF-8 text file under the configured agent workspace root. Available to all actor roles; paths must stay inside the workspace and symlink paths are rejected.
  - Arguments: `{ path: string (required), startLine?: integer (>=1), endLine?: integer (>=1) }`
- **`write_file`** — Create or atomically replace a UTF-8 text file inside the configured agent workspace root.
  - Arguments: `{ path: string (required), content: string (required) }`
- **`run_command`** — Direct shell execution as EMMA inside her authorized workspace/environment (prefer `argv` array execution when passing dynamic arguments to avoid shell interpolation; no restrictive command allowlist). Large stdout/stderr (>128 KB) spills cleanly to private `0o600` temp files (`stdoutPath`/`stderrPath`).
  - Arguments: `{ command?: string, argv?: string[], cwd?: string (inside workspace), env?: object, stdin?: string, background?: boolean, processAction?: "run"|"ps"|"logs"|"stop", procId?: string, tailBytes?: integer, timeoutMs?: integer (>=1) }`
  - Hard boundaries: `cwd` must stay inside the authorized workspace (symlinks rejected), dangerous loader/secret env overrides are stripped (`blockedEnvKeys`), and pairing/auth directories and credential files (`auth/baileys`, `.emma/auth`, `creds.json`, Signal keys) cannot be touched.
- **`run_python`** — Execute Python 3 code in the same process-visible environment, working directory, timeout, and output bounds as `run_command`.
  - Arguments: `{ code: string (required; max 100,000 characters), timeoutMs?: integer (>=1) }`
  - Python runs with EMMA's process permissions and is strictly owner-only.

### 2. Durable Memory & Episodic History
- **`save_memory`** — Persist a durable, non-secret fact, preference, rule, person, project, or lesson across restarts.
  - Arguments: `{ key: string (required), content: string (required), scope?: "actor"|"chat"|"global", kind?: "preference"|"rule"|"fact"|"person"|"project"|"lesson", importance?: integer (1–5), pinned?: boolean }`
  - Notes: `scope: "global"` is owner-only. Never store secrets or credentials.
- **`search_memory`** — Fast keyword recall across memories, and with `scope="all"` (or `scope="chats"`) across **memories, messages, prior episodes, and triggers**—all chats for owners, and all chats/memories related to that specific user for non-owners. Default searches actor, global, and current-chat memories.
  - Arguments: `{ query?: string, keywords?: string[], kind?: "preference"|"rule"|"fact"|"person"|"project"|"lesson", scope?: "actor"|"chat"|"global"|"all"|"chats", includeMessages?: boolean, includeEpisodes?: boolean, includeTriggers?: boolean, limit?: integer (1–50), about?: exact linked-person label }`
- **`delete_memory`** — Forget a saved memory by exact key and scope (`actor` default; `global` owner-only).
  - Arguments: `{ key: string (required), scope?: "actor"|"chat"|"global" }`
- **`search_episodes`** — Search durable episodic records of prior completed and failed tasks (`scope="all"` searches across all authorized chats—all for owners, user-related for non-owners).
  - Arguments: `{ query?: string, keywords?: string[], scope?: "actor"|"chat"|"all"|"chats", limit?: integer (1–25) }`

### 2b. Persistent Task Manager & Online Adaptation
- **`manage_tasks`** — Full SQLite-backed task lifecycle, step-first execution plan, multi-outbound ledger & organization tool available to all actor roles (non-owners are automatically scoped to their own tasks and blocked from `scope: "all"`).
  - Arguments: `{ action: "list"|"get"|"summary"|"create"|"update"|"checkpoint"|"pause"|"resume"|"retry"|"cancel"|"steer"|"pause_all"|"cancel_all"|"complete"|"add_note"|"todo_list"|"todo_add"|"todo_update"|"todo_complete"|"todo_remove"|"todo_clear"|"plan_get"|"plan_set"|"plan_update"|"plan_step_start"|"plan_step_complete"|"plan_step_fail"|"plan_step_skip"|"plan_advance"|"outbound_list" (required), taskId?: string, parentTaskId?: string, stepId?: string, order?: integer, steps?: object[], title?: string, goal?: string, target?: string, expectedOutcome?: string, allowParallel?: boolean, outboundRef?: string, error?: string, priority?: "urgent"|"high"|"normal"|"low", status?: string, progressPct?: integer (0–100), note?: string, dueAt?: ISO-8601 string, tags?: string[], checkpoint?: object, scope?: "current_chat"|"actor"|"all", query?: string, includeCompleted?: boolean, force?: boolean, cascade?: boolean, runNow?: boolean, limit?: integer (1–50) }`
  - Rules: For multi-step work, define ordered execution steps with `plan_set` and advance through them sequentially (`plan_step_start` -> tool -> `plan_step_complete` / `plan_advance`, `plan_step_fail`, `plan_step_skip`) so work stays consistent and traceable; plans automatically project to `todoList` for compatibility. Use `outbound_list` to verify multi-outbound deliveries (status, target, step linkage, failures) before confirming completion. `checkpoint` / `update` / `add_note` persist progress across restarts and pauses; `pause` and `cancel` signal cooperative stops cleanly (and immediately abort idle model waits without cutting off active outbound sends), cascade to child subtasks by default, and support `force: true` for orphaned/stuck running tasks; `steer` injects live mid-task guidance without cancelling; `pause_all` / `cancel_all` act across the scoped chat/actor (or `all` for owners). `create` with `parentTaskId` supports subtasks up to depth 3; `runNow: true` launches queued/resumed/retried tasks when depth allows without self-reentering the current running task.
- *Automatic adaptive lessons*: EMMA automatically extracts persistent error-recovery, guardrail-feedback, workflow, and failure lessons into SQLite (`agent_lessons`), reinforces or decays their confidence from subsequent task outcomes, and shares them live across inbound triage, task prompts, tool error hints, `rethink`, and `reviewResponse`.

### 3. Self-Diagnostics & Repair
- **`diagnose`** — Deep self-debugging and live environment/capability discovery across EMMA's runtime, logs, database, gateway, providers, and automation.
  - Arguments: `{ scope: "recent_failures"|"task"|"system"|"capabilities"|"logs"|"whatsapp"|"provider"|"automation"|"database"|"self_test" (required), ref?: string, level?: "debug"|"info"|"warn"|"error", tag?: string, query?: string, probe?: boolean, limit?: integer (1–50) }`
- **`repair`** — Execute safe runtime self-repairs.
  - Arguments: `{ action: "reconnect_whatsapp"|"dedupe_memory"|"close_stuck_tasks"|"recover_inbound_queue"|"rebuild_indexes"|"clear_gateway_caches" (required) }`

### 4. Access Control *(Owner-Only)*
- **`manage_chat_access`** — Inspect or update DM/group access policies, group reading mode, contact allow/block rules, and group allow/mute rules.
  - Arguments: `{ action: "get"|"set_policy"|"set_chat_policy"|"clear_chat_policy"|"set_custom_policy"|"clear_custom_policy"|"allow_contact"|"block_contact"|"unblock_contact"|"allow_group"|"mute_group"|"unmute_group" (required), dmPolicy?: "all"|"allowlist"|"owners_only", groupPolicy?: "all"|"allowlist"|"disabled", groupReadMode?: "adaptive"|"random"|"tagged_only"|"continuous", groupTaggerMode?: "anyone"|"owners_only"|"allowlist", groupTaggerNumbers?: string[], nonOwnerTools?: "owners_only"|"chat", scope?: "global"|"chat", text?: string, chatJid?: phone JID|group JID, phoneNumber?: string, groupJid?: string }`
  - `set_chat_policy` / `clear_chat_policy` manage per-group reading and tagger overrides. `set_custom_policy` / `clear_custom_policy` save or remove owner-written rules globally or for one chat: filtering rules (`tagged_only`, `owners_only`, `mute`, `questions_only`, required prefixes/keywords/links/length/regex, blocked keywords/media/links/numbers/events) are enforced deterministically in code before messages ever reach the model, while style/tone instructions pass through to guide replies. These policy-management actions are owner-only.
- **`manage_memory_links`** — Link/unlink/list another person's memories in the current chat; only the owner can create or remove links.
  - Arguments: `{ action: "list"|"link"|"unlink" (required), personActorId?: "whatsapp:<phone>", label?: exact person label }`

### 5. Durable Scheduling *(Owner-Only)*
- **`manage_scheduled_task`** — Create, list, pause, resume, or cancel persistent schedules. One-time runs require an ISO-8601 `runAt` with explicit Z/UTC offset; recurring tasks use standard five-field cron and an IANA timezone. Schedules default to the current chat and can explicitly target a WhatsApp number/JID or `local-dashboard`. Direct `actionType` values (`send_text`, `quick_action`, `operation`, `tool`, or `auto` when `goal` starts with a registered `/command`) run fast without invoking the LLM agent loop; `agent` runs due jobs through the full EMMA agent loop as their owner. Restart recovery avoids replaying an interrupted occurrence to prevent duplicate actions.
  - Arguments: `{ action: "create"|"list"|"pause"|"resume"|"cancel" (required), id?: string, goal?: string (max 4,000 chars), actionType?: "auto"|"send_text"|"quick_action"|"operation"|"tool"|"agent", actionPayload?: object, runAt?: ISO-8601 string, cronExpression?: five-field cron string, timezone?: IANA zone, destination?: current chat|WhatsApp number/JID|"local-dashboard" }`

### 5a. Self-Programmable WhatsApp Event Modules *(Owner-Only)*
- **`manage_whatsapp_modules`** — Authoritative self-programmable WhatsApp event runtime (see `skills/whatsapp-event-runtime.md` and `docs/whatsapp-event-runtime.md`). Create, read, update, organize multi-file ESM modules on disk (`<EMMA_HOME>/whatsapp-modules/`), start/stop/hot-reload without restarting EMMA, test against synthetic events (mock recording `ctx.sock` by default; `liveSocket: true` opt-in), inspect logs, and delete modules. Modules get universal Baileys event ingress (exact, `prefix*`, `*`, `raw: true`, including unknown/future event names; `creds.update` excluded), live reconnect-safe `ctx.sock` Proxy (pairing/auth lifecycle & direct mutation strictly blocked), SQLite `ctx.kv`, `ctx.emit`/`ctx.modules` cooperation (loop depth capped at 8), `ctx.policy`, tracked timers, timeout isolation, auto-stop on repeated crashes, and restart recovery.
  - Arguments: `{ action: "status"|"list"|"get"|"create"|"update"|"write_file"|"read_file"|"delete_file"|"start"|"stop"|"reload"|"enable"|"disable"|"delete"|"test"|"logs" (required), id?: string, name?: string, code?: string, entry?: string, path?: string, content?: string, files?: object, description?: string, enabled?: boolean, bypassReadMode?: boolean, timeoutMs?: integer, maxConsecutiveErrors?: integer, eventName?: string, payload?: object, message?: object, event?: object, raw?: boolean, liveSocket?: boolean, limit?: integer, start?: boolean }`

### 5b. Self-Update & Detached Restart *(Owner-Only)*
- **`manage_system_update`** — Check git repository status/updates, run `git pull --ff-only`, perform a proper complete shutdown, and start `./run.sh`. Aborts safely before stopping if `git pull` fails, and notifies the requesting chat once back online.
  - Arguments: `{ action: "status"|"check"|"update"|"restart" (required), remote?: string, branch?: string, allowDirty?: boolean, restart?: boolean (default true) }`

### 6. Live WhatsApp Gateway (`whatsapp_operation`)
- **`whatsapp_operation`** — Dispatched through EMMA's gateway guard (`apps/agent/engine.mjs` + `apps/gateway/baileys.mjs`). Supports all store/convenience operations plus **any live raw Baileys/`gitplog@1.1.0` socket method** (including nested sub-object paths such as `signalRepository.encryptMessage`) except pairing and connection-lifecycle methods.
  - Core arguments: `{ operation: string (required — store/convenience op OR any live raw Baileys socket method except pairing/connection lifecycle), jid?: string, target?: string, targetJid?: string, sourceJid?: string, event?: string, direction?: "inbound"|"outbound", actionableOnly?: boolean, query?: string, limit?: integer (1–50), text?: string, mediaId?: string, kind?: "image"|"video"|"audio"|"document"|"sticker", messageId?: string, messageIds?: string[], quotedMessageId?: string, priority?: "high"|"normal"|"low"|"muted", reason?: string, emoji?: string, fromMe?: boolean, participant?: string, mediaType?: "image"|"video"|"audio"|"document"|"sticker", path?: string, url?: string, title?: string, caption?: string, filename?: string, mimetype?: string, ptt?: boolean, gifPlayback?: boolean, asDocument?: boolean, asIcs?: boolean, exportGroup?: boolean, viewOnce?: boolean, hidetag?: boolean, hd?: boolean, download?: boolean, unpin?: boolean, star?: boolean, enabled?: boolean, action?: string, interactionAction?: string, chatAction?: string, feature?: string, value?: string, values?: string[], inviteCode?: string, code?: string, link?: string, groupJid?: string, serverId?: string, publish?: boolean, newOwnerJid?: string, userJid?: string, after?: number, before?: number, updates?: object, backgroundColor?: string, bubble?: string, theme?: string, dimLevel?: number, mode?: string, count?: integer, privateName?: string, privateEmoji?: string, status?: string, bio?: string, label?: string, labelId?: string, shortcut?: string, phoneNumber?: string, email?: string, org?: string, username?: string, fullName?: string, notify?: string, botUser?: string, websites?: string[], collections?: string[], orderId?: string, token?: string, productId?: string, price?: number, currency?: string, chatBlocking?: boolean, allow?: boolean, allowNonContacts?: boolean, noticeId?: string, noticeVersion?: string, callId?: string, deviceJid?: string, startDate?: string, endDate?: string, callType?: string, isScheduleCall?: boolean, extraGuestsAllowed?: boolean, isCancelled?: boolean, hideVoter?: boolean, canAddOption?: boolean, toAnnouncementGroup?: boolean, pollType?: string, correctAnswer?: string, selectedOptions?: string[], option?: string, buttons?: object[], nativeFlow?: object[], cards?: object[], sections?: object[], album?: object[], buttonText?: string, footer?: string, subtitle?: string, mentions?: string[], jids?: string[], numbers?: string[], participants?: string[], participantAction?: "add"|"remove"|"promote"|"demote", groupAction?: "subject"|"description"|"setting"|"lock_all"|"unlock_all"|"invite_code"|"revoke_invite"|"leave"|"ephemeral"|"approval_mode"|"member_add_mode"|"history"|"member_label", subject?: string, description?: string, setting?: string, duration?: string, question?: string, options?: (string|{name:string,image?:string|object})[], selectableCount?: integer (>=1), latitude?: number, longitude?: number, name?: string, address?: string, state?: "available"|"unavailable"|"composing"|"recording"|"paused", socketArgs?: string[] }`
  - `socketArgs` accepts stringified positional arguments: JSON objects/arrays (`"{...}"`, `"[...]"`), booleans (`"true"`, `"false"`), `"null"`, serialized Node Buffers (`{"type":"Buffer","data":[...]}`), or plain strings.

#### Verified Store & Gateway Convenience Operations
- **Capability inspection**:
  - `discover` — Lists all currently supported & live-callable operations for the paired socket.
  - `socket_info` — Inspects non-secret live socket state, single-owner lock status, installed `gitplog` package metadata/docs/types, read-only vs mutating method split, and the active pairing/auth blocklist.
- **Messaging & targeted replies**:
  - `interact_message` (aliases `interact`, `message_action`, `reply_message`, `quote_message`) — Unified interaction interface for any message type across DMs, groups, and `@newsletter` channels using smart refs (`"quoted"`, `"current"`, `"latest"`, `"recent"`, `"<id>"`) and `action`: `"inspect"`, `"react"`, `"unreact"`, `"sticker_react"`, `"sticker_metadata"`, `"reply"`, `"quote"`, `"edit"`, `"delete"`, `"forward"`, `"pin"`, `"unpin"`, `"star"`, `"unstar"`, `"read"`, `"vote"`, `"poll_add_option"`, `"poll_results"`, `"poll_snapshot"`, `"detect_device"`, `"pull_media"`, `"report"`, `"label_add"`, `"label_remove"`, `"placeholder_resend"`.
  - `inspect_message` — Deeply unwrap and inspect a cached message's normalized type, wrappers (`viewOnce`, `ephemeralMessage`, `editedMessage`), media metadata, poll options/counts, channel `serverId`, sender device hint, quoted parent ref, and allowed interaction capabilities.
  - `send_text` — Send text to `jid` (supports `mentions` including `@all`/`@admins`, `hidetag`, and `quotedMessageId`). *Do not use on the current chat when emitting a `final` reply—return `final` directly.*
  - `send_media` / `send_file` — Send an existing image, video, audio file (`ptt: true` strictly when forwarding an existing inbound/workspace audio file—**never** for EMMA's own spoken replies), sticker, or document from `path` (supports `caption`, `mentions`, `hidetag`, `viewOnce`, `quotedMessageId`, `gifPlayback`, `asDocument`).
  - `forward_message` — Forward a cached/quoted message (`messageId`, `quotedMessageId`) or forwarded text to `target`/`targetJid`/group invite link/phone/JID.
  - `detect_device` — Inspect a WhatsApp message ID prefix to identify sender client platform (`android`, `ios`, `web`, `desktop`).
  - `react` / `sticker_react` — React to `messageId` with `emoji` (`""` removes reaction; automatically routes `@newsletter` JIDs to `newsletterReactMessage` with cached/provided `serverId`), send animated/sticker reaction associations (`sticker_react` `action: "send"`), or inspect quoted sticker metadata (`sticker_react` `action: "metadata"`).
  - `edit_message` — Edit EMMA's own prior text message (`messageId`, `text`).
  - `delete_message` — Delete/revoke a message (`messageId`).
  - `pin_message` — Pin or unpin (`unpin: true`) a message in chat (`messageId`, `duration`).
  - `star_message` — Star or unstar (`star: false` / `action: "unstar"`) a message (`messageId`).
  - `chat_modify` / `chat_customize` — Apply chat state changes (`clear`..`mark_unread`) or customize themes/bubbles/wallpapers (`action`: `"list"|"theme"|"bubble"|"wallpaper"|"wallpaper_reset"`).
  - `mark_read` — Mark `messageId` or `messageIds` as read.
  - `send_poll` — Send a standard, multi-select, quiz, or image-option poll (`question`, `options` strings or `{ name, image }` items, `selectableCount`, `endDate`/`duration`, `hideVoter`, `canAddOption`, `toAnnouncementGroup`, `pollType`, `correctAnswer`).
  - `vote_poll` / `poll_results` — Vote on any active/cached poll using option names, 1-based/0-based indices, or option hashes (`selectedOptions`/`option`), compute live tallies (`poll_results`), or publish a `pollResultSnapshotMessage` (`publish: true` or `action: "snapshot"`).
  - `send_interactive` — Send rich interactive messages: quick-reply `buttons`, `nativeFlow` CTA buttons (`url`, `call`, `copy`, `single_select`), expandable list `sections`, multi-card `cards` carousels, or multi-media `album`s.
  - `send_location` / `send_event` — Send GPS coordinates or native WhatsApp calendar events / `.ics` calendar files (`name`, `startDate`, `endDate`, `address`, `callType`, `asIcs`).
  - `send_vcard` — Send a native WhatsApp contact card (`name`, `phoneNumber`, `email`, `org`, `asDocument`) or export all group members into a `.vcf` file (`exportGroup: true`).
  - `send_link_preview` / `send_call_button` — Send custom rich link previews (`url`, `title`, `description`, `path` thumbnail) or interactive click-to-call CTA buttons (`phoneNumber`, `label`, `text`).
  - `send_presence` — Update presence (`state`: `"available"|"unavailable"|"composing"|"recording"|"paused"`).
  - `status_post` / `group_status` / `status_action` — Post personal stories (`status@broadcast`), post group status updates (by JID or group invite link), or view/like/comment on status updates.
- **Inbound media pulling (SQLite media index & gateway cache)**:
  - `list_media` — List recently received inbound attachments (`jid`, `kind`, `query`, `limit`).
  - `pull_media` — Pull a specific or latest inbound attachment by `mediaId`, `messageId` (`"quoted"`, `"quoted_only"`, `"current"`, `"latest"`), `kind`, `query`, or `jid`.
- **Inbound/outbound events, reading priorities & chat history (SQLite store)**:
  - `list_events` — Inspect persisted inbound AND outbound WhatsApp events (`event`, `direction`, `jid`, `actionableOnly`, `limit`).
  - `read_chat_history` — Read buffered messages from `jid` (or current chat) and mark them read.
  - `set_reading_priority` / `get_reading_priorities` — Set or inspect tracked chat priorities and unread counts.
- **Groups, channels, communities, identity, privacy, AI, business & contacts**:
  - `find_group` / `list_groups` / `group_metadata` / `group_online` — Search, list, inspect group metadata, or check which members are online/away in a group.
  - `group_create` / `group_join` / `group_invite_info` — Create a group, join via invite link/code, or inspect invite link metadata.
  - `group_participants` — Update members (`numbers`, `participantAction`: `"add"|"remove"|"promote"|"demote"`).
  - `group_requests` — Manage join approval requests (`action`: `"list"|"approve"|"reject"`, optional `numbers`).
  - `group_update` — Update group (`groupAction`: `"subject"|"description"|"setting"|"lock_all"|"unlock_all"|"invite_code"|"revoke_invite"|"leave"|"ephemeral"|"approval_mode"|"member_add_mode"|"history"|"member_label"`).
  - `contact_lookup` / `contact_action` / `resolve_jid` / `fetch_status` — Verify WhatsApp numbers, add/edit/remove contacts or fetch disappearing duration (`contact_action`), resolve JID ↔ PN ↔ LID ↔ invite links, or fetch About/status text.
  - `profile_picture` / `set_profile_picture` / `remove_profile_picture` / `update_profile` — Fetch, set (`hd` optional), or remove user/group profile pictures, or update own display name/status bio.
  - `privacy_settings` / `block_contact` / `unblock_contact` / `blocklist` / `favorites` / `call_link` / `report_whatsapp` — Read/update WhatsApp privacy settings, manage blocklist/favorites, create call links, or send reports.
  - `newsletter_action` / `community_action` / `ai_group` — Manage WhatsApp channels/newsletters (`create|subscribed|list|info|follow|unfollow|leave|mute|unmute|update|update_picture|remove_picture|delete|fetch_messages|subscribers|admin_count|admin_capabilities|can_post_status|change_owner|demote|subscribe_updates|react|unreact|edit|delete_message|pin|unpin|send_poll|quiz|status|post`, resolving channel invite links & caching `server_id` for post reactions), communities, and AI groups/bots.
  - `business_action` / `account_action` — Manage Business profiles, catalogs, collections, orders, products, chat/message labels, quick replies, usernames, ban checks, app-state resync, reachability, push config, call cancellation/rejection, and companion device removal.

### 7. Quick Actions & Self-Learning 1-Shot Launch Codes (`quick_action`)
- **`quick_action`** — Find, list, inspect, run, create, edit, or delete reusable parameterized slash commands (`quick-actions/*.md`, indexed in `quick-actions/index.md`) that combine `skills/`, `sockets/`, `whatsapp_operation`, inbound media, memory, and shell/Python steps.
  - Arguments: `{ action: "list"|"find"|"inspect"|"run"|"create"|"edit"|"save"|"delete" (required), query?: string, target?: slug, name?: string, slug?: string, newSlug?: string, command?: string (e.g. "/pull-media target=quoted"), params?: object, title?: string, description?: string, parameters?: [{ name, description?, required?, default? }], steps?: [{ alias?, tool, arguments, optional? }], combines?: { skills?: string[], sockets?: string[], tools?: string[] }, definition?: object }`
  - Rules:
    - `find` searches names, descriptions, parameters, and steps; `inspect` returns the full definition; run with `name` + `params` or a `/command key=value ...` launch string.
    - `create` rejects an existing command, `edit` merges changed fields (or accepts a replacement `definition`), and legacy `save` remains an upsert. `create`, `edit`, `save`, and `delete` are **owner-only** (`owner` / `local-owner`) and automatically regenerate `quick-actions/index.md`.
    - Saved quick actions must **never hardcode** secrets, fixed WhatsApp JIDs, or fixed `media/inbound/` file paths—use `{{param}}`, `{{param|default}}`, runtime tokens (`{{chatId}}`, `{{quotedMessageId}}`), and `{{steps.alias.field}}` step chaining (plus `QA_*` / `EMMA_QA_PARAMS_JSON` inside `run_command`/`run_python`).

#### Raw Baileys (`gitplog@1.1.0`) Socket Access (Unrestricted Except Pairing/Connection)
Use `operation: "<exactMethodName>"` (or dotted sub-path such as `"signalRepository.encryptMessage"`) with positional `socketArgs`. **All live socket methods on the paired connection are callable** without a static allowlist—call `operation: "discover"` to see every method currently exposed on the live socket. Common methods include:
- **Messaging, transport & sessions**: `sendMessage`, `readMessages`, `sendPresenceUpdate`, `presenceSubscribe`, `chatModify`, `star`, `fetchMessageHistory`, `updateMediaMessage`, `relayMessage`, `sendNode`, `query`, `sendRawMessage`, `appPatch`, `assertSessions`, `uploadPreKeys`, `resyncAppState`, `signalRepository.*`
- **Profile, contacts, calls & privacy**: `onWhatsApp`, `profilePictureUrl`, `updateProfilePicture`, `removeProfilePicture`, `updateProfileName`, `updateProfileStatus`, `fetchStatus`, `fetchBlocklist`, `updateBlockStatus`, `fetchPrivacySettings`, `fetchDisappearingDuration`, `rejectCall`, `checkStatusWA`, `checkUsername`
- **Groups**: `groupFetchAllParticipating`, `groupMetadata`, `groupCreate`, `groupParticipantsUpdate`, `groupUpdateSubject`, `groupUpdateDescription`, `groupSettingUpdate`, `groupInviteCode`, `groupRevokeInvite`, `groupAcceptInvite`, `groupGetInviteInfo`, `groupLeave`, `groupToggleEphemeral`, `groupRequestParticipantsList`, `groupRequestParticipantsUpdate`, `groupJoinApprovalMode`, `groupMemberAddMode`, `getGroupProfilePictures`
- **Communities & newsletters**: `communityMetadata`, `communityCreate`, `communityFetchAllParticipating`, `communityFetchLinkedGroups`, `communityInviteCode`, `communityGetInviteInfo`, `newsletterMetadata`, `newsletterFollow`, `newsletterUnfollow`, `newsletterMute`, `newsletterUnmute`, `newsletterFetchMessages`, `newsletterReactMessage`, `newsletterCreate`, `newsletterSubscribed`

### Strictly Unsupported & Blocked (Never Attempt)
- **Pairing, auth & connection lifecycle ONLY (hard-blocked)**: `requestPairingCode`, `fetchQRCode`, `pairingCode`, `requestRegistrationCode`, `register`, `startFreshPairing`, `completePairing`, `waitForPairing`, `logout`, `end`, `connect`, `reconnect`, `disconnect`, `shutdown`, `ws`, `ev`, `authState`, `auth`, `authDir`, `creds`, `keys`, `saveCreds`, `useMultiFileAuthState`, `makeWASocket`, `makeCacheableSignalKeyStore`, `pendingPairing`, `pairingRetries`, `refreshWaVersion`, `clearAuthState`, `deleteSession`, `reset` (plus `__proto__`, `constructor`, `prototype`, case variants, and dotted paths inside them). Direct access to pairing/auth files (`auth/baileys`, `.emma/auth`, `creds.json`, Signal key files) is also blocked. These remain strictly owned by the gateway pairing/reconnect manager.
- **Invented non-existent convenience aliases**: Do **not** invent unimplemented snake_case convenience names not listed above (e.g., `get_messages`, `ban_user`, `send_voice`—never call tools to speak or send EMMA's own voice notes; return `{"type":"final","delivery":"voice",...}` directly). Calling any method not actually present on the live paired socket will fail cleanly with `CAPABILITY_UNSUPPORTED` / `WHATSAPP_OPERATION_UNSUPPORTED`.

## Usage & Safety Rules
- Always rely on observed tool outputs before claiming results.
- Never paste raw tool-call JSON, `<think>` tags, `<tool_call>` blocks, or internal scratchpad reasoning into user-facing text.
- Never emit a `final` reply promising to check or run something later when a supported tool can run right now.
