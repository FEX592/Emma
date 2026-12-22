# EMMA Roadmap & Follow-up Items

Completed in the December 2026 audit hardening pass:
- Removed shell, file, and Python tools from non-owner roles and removed `nonOwnerTools: "full"`.
- Stripped API keys and secret tokens from child process environments for all roles (including owners).
- Added token-based dashboard login (`EMMA_DASHBOARD_TOKEN` or `~/.emma/dashboard-token`), Host header allowlist validation, and explicit `EMMA_ALLOW_REMOTE` opt-in.
- Prevented provider adapters from silently dropping tools on unrelated 400 errors; added per-model capability caching and lower default reasoning effort.
- Added on-demand `load_skill(name)` tool, compacted `quick-actions/index.md` and triage system prompt, and narrowed model pre-action rethinks to high-impact actions.
- Enforced one active turn per chat (`inboundPerChat = 1`), removed the `Update: ` prefix on progress updates, matched reply tone to errors/serious moments, and centralized raw WhatsApp ID scrubbing in `guardOutboundText`.
- Removed WhatsApp screenshots from `public/assets/aistudio/`, tightened `run.sh`, resolved shell dynamically, and added `npm run doctor`.

## Phased Architectural Follow-ups
- [ ] Split monolith files into focused modules: `apps/agent/engine.mjs` (`providers/`, `tools/`, `core/`), `apps/gateway/baileys.mjs`, and `apps/server/lib/store.mjs`.
- [ ] Add a supervisor with pre-update health check and automatic rollback to the previous commit on crash.
- [ ] Add optional SQLite FTS5 indexing for faster memory and episode search on large histories.
- [ ] Add a configurable heartbeat/proactive check-in loop (disabled by default).
- [ ] Document/regenerate `pnpm-lock.yaml` in your local git repo after reviewing dependencies.
- [ ] Locally purge the deleted WhatsApp screenshots from git history (`git filter-repo` or BFG) if already pushed to a public remote, and rotate any API keys that were present while open DMs/groups were enabled.
