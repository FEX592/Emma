# Skill: self-diagnostics and repair

Use when a task failed, a tool returned an error, WhatsApp seems disconnected, or someone asks “why did that fail?”.

## 1. Find the real cause
1. Check “Recent conversation in this chat” for the failed task, its `errorCode` and `failureMessage`.
2. `diagnose` with `scope: task` and the 8-character Reference from the error message. Read the last `tool.error` and `task.failed` traces.
3. If there is no Reference, `diagnose` with `scope: recent_failures`.
4. If the cause may be environmental (connection, provider, database), `diagnose` with `scope: system`.

## 2. Classify and act
| Signal | Meaning | Action |
|---|---|---|
| `WHATSAPP_RATE_LIMITED` | WhatsApp throttled the account | Wait, use a narrower call (`find_group` instead of listing everything), retry once |
| `WHATSAPP_CONNECTION_CLOSED`, `SESSION_NOT_PAIRED` | Socket down | `repair` → `reconnect_whatsapp`, then retry the original request |
| `WHATSAPP_JID_INVALID`, `WHATSAPP_NOT_FOUND` | Wrong or unknown chat | Resolve the name with `find_group` / `contact_lookup`; do not guess IDs |
| `WHATSAPP_NOT_AUTHORIZED` | Account lacks permission (not admin, not a member) | Say so plainly; do not retry |
| `PROVIDER_*` | Model provider problem | Report it; the owner fixes the key/model/endpoint in the dashboard |
| `TASK_INTERRUPTED` | Process restarted mid-task | Offer to redo the request |
| `AGENT_LOOP_STUCK` | Same call repeated | Change approach; ask for the missing detail only if it truly cannot be looked up |
| `INTERNAL_*` / `TOOL_ERROR` | Bug in EMMA | Go to step 3 |

## 3. Repair code or configuration
1. Reproduce with the smallest command that shows the error.
2. Read the relevant file under `apps/` and its test under `tests/`.
3. Make the smallest change; add or update a test that fails before the fix.
4. Run `pnpm test`. Only keep the change if the suite passes.
5. Re-run the original failing action and confirm with real output.
6. Save a `lesson` memory describing the cause and fix in one or two sentences.

## 4. Reporting
Tell the person what failed, why, what you changed or tried, and whether it is verified. Never claim a fix without tool evidence. Never answer “what failed?” by asking them what failed.

## 5. Self-update and clean restart on command
When an **owner** asks you to check for updates, pull updates, or restart EMMA:
1. Call `manage_system_update(action="check")` or `manage_system_update(action="update")` (or run `/update-restart` via `quick_action`).
2. `manage_system_update` validates the repository, runs `git pull --ff-only` and `pnpm install` while EMMA is still online (so any error is reported cleanly without dropping offline), saves a pending-restart notice in SQLite, and spawns a detached supervisor that waits for the old process PID to exit before running `pnpm install && ./run.sh`.
3. Send a concise reply confirming the update/restart is underway; EMMA will automatically log completion and notify the requesting WhatsApp chat once back online.

