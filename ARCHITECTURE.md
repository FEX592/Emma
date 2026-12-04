# EMMA architecture

## Implemented runtime

`apps/server` serves the local dashboard, persists task and memory data in SQLite, and screens new inbound WhatsApp text with the configured model. If screening chooses engagement, the sender receives a full agent task regardless of owner/contact/group settings. Those legacy settings are not authorization controls. The dashboard does not expose task submission, inspection, or approval endpoints.

`apps/gateway/baileys.mjs` owns the live `plogme@2.2.17` socket and auth files, pairing and connection lifecycle, inbound normalization, and outbound operations. The raw socket object remains in the gateway. The agent can ask it to enumerate callable public socket methods and invoke a method with JSON arguments, or use convenience operations for text/media, group, and contact tasks. The installed package and live connection determine what works. The generic interface can also invoke consequential methods exposed by the connected socket.

`apps/agent/engine.mjs` loads the operating prompt plus Markdown references in `skills/` and `sockets/` for model calls. These directories remain separate: skills are reusable task instructions; sockets document integrations and gateway capabilities. It provides filesystem tools, direct shell command execution, memory operations, task traces, and an iterative model/tool loop without a fixed step ceiling. Completed tasks are recorded as actor-scoped episodes. Memory and episode search use relevance ranking.

Production configures the agent root as `/` within the Linux/proot environment. Commands execute directly through `/bin/sh -c`, inherit the Node process environment, use a 120-second default timeout capped at 10 minutes, and capture at most 128 KiB per output stream. File operations can traverse symlinks. The agent's effective access is what the operating system and enclosing proot/container provide; this does not confer Android-host root or escape the enclosing environment. There is no replacement application approval/permission layer.

## Material security warning

This configuration is intentionally unrestricted at the application level. Any WhatsApp sender whose inbound text is selected for engagement by the model can use filesystem, command, memory, and available gateway tools. Screening is a routing decision, not authentication, authorization, or a reliable security boundary. Commands inherit process environment and may use available networking. Dashboard protections for secret display and same-origin requests do not constrain the agent runtime. Run only in a disposable, isolated Linux/proot environment and do not make valuable secrets or personal data available to it unless their potential disclosure or modification is acceptable. Proot does not isolate data that the host explicitly exposes into it.

## Reliability, memory and self-diagnosis

Tool errors are returned to the model as observations (with a normalized code such as `WHATSAPP_RATE_LIMITED`) and only a run of four consecutive failures, or six identical calls, fails a task. Every failure keeps its real code and message, is recorded as a failed episode, and appears in the next task's "Recent conversation in this chat" block. An unexpected exception can no longer leave a task `running`; tasks interrupted by a restart are closed at startup. The `diagnose` tool (recent failures, one task by Reference, system health) and the `repair` tool (reconnect WhatsApp, dedupe memory, close stuck tasks) let EMMA inspect and fix itself; code fixes go through the shell and `pnpm test` per `skills/self-diagnostics-and-repair.md`. Raw WhatsApp IDs are replaced by group names or `+number` in replies unless an ID was requested. Group lookup is by name (`find_group`), with a one-minute cache and one retry on rate limits.

Inbound and outbound WhatsApp records are durable SQLite state machines. Access checks happen before an inbound message is atomically claimed; duplicate events therefore do not create duplicate tasks, while retryable interrupted work can be claimed again. Outbound acknowledgements, progress, final, follow-up, and failure messages use dedupe keys and are marked sent only after the adapter accepts them. Delivery failures remain retryable without replaying sent or in-flight messages. Automatic server progress is limited to one update per inbound task; this is reliability control, not a restriction on autonomous model/tool continuation.

## Persistence and identity

SQLite stores settings, tasks, traces, durable actor-scoped memories, and completed-task episodes. Memories have a kind (preference, rule, fact, person, project, lesson), importance 1-5, a pinned flag, usage counters and timestamps. Pinned/preference/rule memories are injected into every task; the rest are ranked by word match (light stemming), importance and recency. Near-duplicates merge on save. Existing databases are migrated in place. WhatsApp actor identifiers scope persisted memory. Completed tasks contribute goal/outcome episodes for later retrieval. This is useful persistent context, not guaranteed human-like recall or a shared cross-platform identity system.

## Pairing and testing

The pairing coordinator serializes connection lifecycle changes. The admitted `plogme@2.2.17` package and review are recorded in `config/accepted-library-behaviors.json` and `docs/live-pairing-review.md`. Mock adapters are used in tests; they do not verify a live WhatsApp account, real pairing, or production connectivity.

## Intended future process ownership

A future hybrid design may move orchestration and durable task ownership into Rust while retaining Node ownership of WhatsApp authentication and the live socket. Authenticated IPC, a supervisor, and isolated workers are not implemented. No current documentation should imply those boundaries already exist.
