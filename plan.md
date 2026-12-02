# EMMA — implementation plan

## Scope and approach

Deliver the requested self-managed EMMA project as a secure local-first control plane. The first complete vertical slice is the WhatsApp gateway pairing lifecycle and paired-session recovery, with visible health/error states and a browser dashboard for runtime settings and environment-variable presence. Do not imply the UI is a security boundary or that pairing succeeded unless the gateway confirms it.

The Node.js gateway owns the WhatsApp socket, QR/pairing credentials, reconnect lifecycle, and normalized connection health. A loopback-only HTTP service serves the dashboard and local API. SQLite (Node 22 `node:sqlite`) stores versioned non-secret settings, pairing metadata, redacted diagnostics, and append-only audit events; WhatsApp auth state is separate under `EMMA_HOME` with restrictive permissions and is never served to the browser. Environment values are read by the server; the dashboard lists only configured variable names and set/unset status. Secret set/remove operations use masked input, never echo stored values, update an owner-controlled local env file with `0600` permissions, and are recorded in the audit log.

Fresh pairing uses an explicit finite-state machine (`unpaired → pairing → paired`, plus `reconnecting`, `logged_out`, and `failed`) with serialized lifecycle operations, timeouts, bounded exponential reconnect, redacted stable error codes, and reset/re-pair guidance. Existing auth state is detected and surfaced as a paired/recoverable session, not silently overwritten. Reset is explicit and audited. Live WhatsApp support remains disabled unless its library can be independently reviewed and verified: the supplied docs identify `plogme`, while the GitHub Advisory Database confirms malware in 1.0.0–1.0.3 with no patched versions, and a maintainer's proposed v2 removal was still an open review request at research time. Accordingly, the working app uses an explicit simulator and never loads `plogme`; code cannot claim real WhatsApp pairing.

A small single-process modular monolith is appropriate for this deliverable: Node owns gateway and dashboard concerns; the Rust core/supervisor boundary is represented by documented IPC contracts and health/status seams where full task-engine implementation is outside the pairing slice. Include a README, `.env.example`, install/run scripts, dependency/toolchain pins, migrations/bootstrap logic, and automated unit/API tests.

## Project structure

- `apps/server/`: loopback HTTP server, API routes, local origin/session checks, configuration validation, pairing coordinator, environment-file handling, SQLite persistence, redaction, and startup checks.
- `apps/gateway/`: WhatsApp adapter contract and simulator; live adapter intentionally disabled pending independent package review.
- `public/`: responsive dashboard for pairing, status, settings, environment-variable presence, and diagnostics.
- `tests/`: pairing-state, redaction, configuration, persistence, API, and recovery tests.
- `config/`: non-secret defaults and accepted-library-behavior policy.
- `scripts/`: install and local start/health-check helpers.
- Root: pinned Node/pnpm versions, `.env.example`, architecture/IPC notes, README, `plan.md`, and `TODO.md`.

## Design

Three candidate directions: terminal-inspired observability panel (<0.10); warm editorial control room (<0.10); glossy consumer chat companion (<0.10). Choose **terminal-inspired observability panel**: an instrument-like, calm operations console with high information density but restrained color.

- **Design movement:** Modern Swiss grid and mission-control instrument panels, with deliberate asymmetry and clear typographic hierarchy.
- **Core principles:** Operational clarity; secrets never displayed; state changes are explicit; degraded modes are honest.
- **Color philosophy:** Ink-black and graphite surfaces signal a private local tool; cool mint indicates healthy/paired; amber marks attention; restrained red is reserved for actionable failure.
- **Layout paradigm:** A left rail for system domains and a broad status canvas; pairing is the primary work surface, with diagnostics as a subordinate timeline rather than a central generic card grid.
- **Signature elements:** A compact live state beacon with textual state; a crisp pairing frame with a clear expiry countdown; structured event rows with correlation IDs and severity marks.
- **Interaction philosophy:** Every sensitive action is reversible where possible, explicitly labeled, and confirmed in context. Loading, empty, stale, and error states are distinct.
- **Animation:** Short 140–200 ms opacity/position transitions; a subtle beacon pulse only when connected; pair-code refresh uses a crossfade; no looping motion for errors or unrelated decoration; honor reduced-motion.
- **Typography system:** Inter for interface copy and IBM Plex Mono for state labels, identifiers, time values, and diagnostics. Use tabular numerals for status telemetry.
- **Brand essence:** A private, inspectable control plane for the EMMA assistant runtime; precise, candid, dependable.
- **Brand voice:** Direct operational language. Example: “Session saved. Reconnecting without replacing credentials.” “Key is configured; its value stays on this machine.”
- **Wordmark & logo:** An original compact EMMA wordmark paired with a three-node linked-identity glyph suggesting a verified pairing handshake, not a speech bubble.
- **Signature brand color:** Signal mint, used sparingly for healthy/verified states.

## Runtime and local security

Default to `127.0.0.1`; require explicit opt-in and a warning to bind beyond loopback. Validate same-origin browser mutations and use a short-lived HttpOnly, SameSite=Strict local session cookie; do not expose its value to JavaScript or dashboard content. Reject cross-origin requests, validate request sizes/types/state transitions, and avoid CORS. No cloud account login is required. State and auth files live under `EMMA_HOME` with restrictive permissions; secrets and raw QR/auth data are excluded from SQLite diagnostics, API responses, and logs. A remote bind is not suitable for public deployment without adding proper authentication and TLS.

## Constraints and boundaries

The uploaded roadmap defines many phases beyond pairing (Rust agent loop, provider adapters, memory, dynamic isolated execution, voice, and controlled repair). This project will make the pairing/dashboard vertical slice runnable and provide honest extension points rather than falsely asserting those entire future phases are production-complete. Real WhatsApp pairing, provider credentials, VPS/proot behavior, and security posture need external integration testing on the owner's target host; the simulator is for reproducible local development only.
