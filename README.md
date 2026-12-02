# EMMA Control Plane

A local-first operations dashboard and pairing lifecycle prototype for EMMA, based on the supplied pre-development documents. It provides durable pairing-state simulation, runtime/provider settings, local secret management, redacted diagnostics, and a loopback-only web interface.

## Current capability boundary

The WhatsApp adapter is **simulator-only**. It cannot link, message, or control a WhatsApp account, and a green paired status means only that the simulator state machine completed. The dashboard labels the fake pairing code and all demo actions accordingly. The included settings configure metadata only; no provider request, agent loop, Rust core, or TTS operation is implemented in this pairing-focused slice.

Live integration is intentionally disabled. The uploaded docs select `plogme`. The GitHub Advisory Database lists `plogme` 1.0.0–1.0.3 as malicious and says there are no patched versions; it describes forced channel follows and a machine fingerprint POST on connect ([GHSA-q276-hmjg-47qw](https://github.com/advisories/GHSA-q276-hmjg-47qw)). A later v2.0.0 clean-up was claimed by its maintainer in an open review request, but that is not an independent code audit ([review request](https://github.com/github/advisory-database/issues/9600)). EMMA therefore does not install or import the package. Do not enable a live account until an owner-approved exact package/version has been independently inspected, pinned with an integrity hash, and its network/operation behavior reviewed.

## Requirements and start

Node.js 22.13 or later is required. The project uses Node's built-in SQLite module and no production npm dependencies. In this Node release line, `node:sqlite` still emits an experimental-feature warning; pin the Node version and back up `$EMMA_HOME/data/emma.sqlite` before upgrades. Install pnpm 11.25.0 via Corepack, then run:

```sh
corepack prepare pnpm@11.25.0 --activate
./scripts/install.sh
pnpm start
```

Open `http://127.0.0.1:3000`. The first launch creates `~/.emma` with restrictive permissions. Override its location with `EMMA_HOME=/path/to/private/state`. The app defaults to `127.0.0.1`; it refuses non-loopback binding unless `EMMA_ALLOW_REMOTE=1` is explicitly set. A remote bind is not safe for public access without proper authentication and TLS.

Run the automated suite with `pnpm test` and check the HTTP readiness endpoint with `pnpm health`.

## Pairing state and recovery

The simulator exercises `unpaired → pairing → paired`, temporary disconnect/reconnect, logout, failed attempts, and explicit reset. Pair-start calls are serialized, invalid concurrent starts are rejected, and reset requires the exact confirmation phrase. Reconnect retries are capped at three attempts with exponential backoff and jitter, and only transient network/rate-limit codes are retryable; authentication errors are terminal. A real gateway adapter must preserve these state boundaries and treat logout as requiring fresh enrollment. Never clear or replace existing credentials automatically. An interrupted pairing/reconnect is marked failed at startup for operator review; for corrupt auth state, stop the gateway, preserve a redacted diagnostic, and require an explicit owner-directed re-pair decision.

The demo code is generated only in memory, expires after one minute, is not an actual QR or WhatsApp code, and is not persisted. The active demo code can be restored by the session-protected local pairing endpoint after a page refresh. The simulator status is persisted in SQLite under `$EMMA_HOME/data/emma.sqlite`; no WhatsApp auth state is created by this project.

## Settings and secrets

Non-secret settings and redacted audit/diagnostic records are stored in SQLite. The dashboard shows only whether each allowlisted provider key is set. Secret values are written to `$EMMA_HOME/.env` with mode `0600`; the containing home directory is `0700`. Quoted values are JSON-decoded on startup so quotes and backslashes round-trip correctly. The API does not return the saved value. Keys can also be supplied by process environment. Do not place real credentials in this repository, `.env.example`, screenshots, or logs.

The UI uses a same-origin, HttpOnly, SameSite=Strict local cookie and rejects cross-origin writes. It is designed for a local operator, not internet exposure. Do not publish this control plane or bind it to a public interface as-is.

## Architecture and limitations

Node owns WhatsApp socket/session state in the source architecture. Rust is intended to own durable task state behind authenticated local IPC, and a separate supervisor owns process lifecycle. Those components, real provider adapters, memory/privacy workflows, worker isolation, voice, and controlled repair remain later roadmap phases and are not represented as complete here. See [the implementation plan](plan.md) and [the deliverables checklist](TODO.md).
