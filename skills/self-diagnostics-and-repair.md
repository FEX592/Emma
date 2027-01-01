# Skill: self-diagnostics and repair

Use when a task failed, a tool returned an error, WhatsApp seems disconnected, or someone asks “why did that fail?”.

## 1. Find the real cause
1. Check “Recent conversation in this chat” for the failed task, its `errorCode` and `failureMessage`.
2. Call `diagnose` with `scope: "task"` and the 8-character Reference (`ref`) to inspect full traces, checkpoint, subtasks, inbound queue state, task messages, related logs, and task review outcomes.
3. If there is no Reference, call `diagnose` with `scope: "recent_failures"` or `scope: "logs"` (`level: "warn"` / `"error"`, optional `tag` such as `WA_IN`, `WA_OUT`, `GATEWAY`, `TTS`, `MODEL`, `TOOL`, `TASK`, `ROUTE`, and optional `query`).
4. For subsystem isolation, inspect:
   - `scope: "system"` — full overview, runtime memory/uptime, detected issues, and suggested repairs
   - `scope: "whatsapp"` — gateway socket readiness, caches, triggers, chat access, inbound queue locks & recent events
   - `scope: "provider"` — LLM & TTS provider/model/key readiness (`probe: true` tests endpoint reachability safely)
   - `scope: "automation"` — triggers, schedules (including failing runs), quick-action file validation, and capabilities
   - `scope: "database"` — SQLite integrity check, WAL stats, and table row counts
   - `scope: "self_test"` — fast read-only check of critical files, Node module syntax, quick actions, and SQLite health

## 2. Classify and act
| Signal | Meaning | Action |
|---|---|---|
| `WHATSAPP_RATE_LIMITED` | WhatsApp throttled the account | Wait, use a narrower call (`find_group` instead of listing everything), retry once |
| `WHATSAPP_CONNECTION_CLOSED`, `SESSION_NOT_PAIRED` | Socket down | `repair` → `reconnect_whatsapp`, then verify with `diagnose(scope="whatsapp")` |
| `WEDGED_INBOUND_MESSAGES` | Stale inbound processing lock | `repair` → `recover_inbound_queue` or `close_stuck_tasks` |
| `QUICK_ACTION_INDEX_FAILED` / invalid index | Quick action index out of sync | Fix invalid `.md` if flagged, then `repair` → `rebuild_indexes` |
| Stale group metadata / dedup state | Transient gateway cache stale | `repair` → `clear_gateway_caches` |
| `WHATSAPP_JID_INVALID`, `WHATSAPP_NOT_FOUND` | Wrong or unknown chat | Resolve the name with `find_group` / `contact_lookup`; do not guess IDs |
| `WHATSAPP_NOT_AUTHORIZED` | Account lacks permission (not admin, not a member) | Say so plainly; do not retry |
| `PROVIDER_*` / `TTS_*` | Model or speech provider problem | Inspect `diagnose(scope="provider", probe=true)` and report exact missing key/endpoint cleanly |
| `TASK_INTERRUPTED` | Process restarted mid-task | `repair` → `close_stuck_tasks` / `recover_inbound_queue` and offer to redo cleanly |
| `AGENT_LOOP_STUCK` | Same call repeated | Change approach; ask for the missing detail only if it truly cannot be looked up |
| `INTERNAL_*` / `TOOL_ERROR` / `MODULE_SYNTAX_ERROR` | Internal runtime bug | Go to step 3 |

## 3. Repair code or configuration
1. Reproduce with the smallest command that shows the error (`diagnose(scope="logs")` / `diagnose(scope="self_test")`).
2. Read the relevant file under `apps/` and its test under `tests/`.
3. Make the smallest change; add or update a test that fails before the fix.
4. Run `pnpm test` and `diagnose(scope="self_test")`. Only keep the change if everything passes.
5. Re-run the original failing action and confirm with real output before replying.
6. Save a `lesson` memory describing the cause and fix in one or two sentences.

## 4. Reporting
Tell the person what failed, why, what you changed or tried, and whether it is verified. Never claim a fix without tool evidence. Never answer “what failed?” by asking them what failed.

## 5. Self-update and clean restart on command
When an **owner** asks you to check for updates, pull updates, or restart yourself:
1. Call `manage_system_update(action="check")` or `manage_system_update(action="update")` (or run `/update-restart` via `quick_action`).
2. `manage_system_update` validates the repository, runs `git pull --ff-only` and `pnpm install` while you stay online (so any error is reported cleanly without dropping offline), saves a pending-restart notice in SQLite, and spawns a detached supervisor that waits for the old process PID to exit before running `pnpm install && ./run.sh`.
3. Send a concise reply confirming the update/restart is underway; the runtime will automatically log completion and notify the requesting WhatsApp chat once back online.

