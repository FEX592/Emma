# EMMA Portable Sandbox Subsystem (`apps/sandbox/`)

A modular, autonomous, self-configurable execution sandbox that **expands** EMMA's execution capabilities across Linux environments without replacing `run_command` / `run_python` or pretending every isolation backend offers identical guarantees.

## Architecture

| Module | Responsibility |
| :--- | :--- |
| `apps/sandbox/constants.mjs` | Honest isolation levels (`strong`, `container`, `namespace`, `userspace-emulation`, `process-limited`), backend priority, config validation helpers, redaction, path guards |
| `apps/sandbox/store.mjs` | Atomic JSON state (`0o600`/`0o700`) under `$EMMA_HOME/sandbox` (`config.json`, `environments.json`, `runtime/processes.json`, rotating `audit.jsonl`, `workspaces/<id>/`) |
| `apps/sandbox/detect.mjs` | Live non-destructive capability probes (never guessing from distro name alone) for `unshare` namespaces, `prlimit`, `bwrap`, `proot`, `docker`, `podman`, `qemu-system-*` + `/dev/kvm`, cgroups, package managers, and runtimes |
| `apps/sandbox/adapters/base.mjs` | Mount policy validation (blocks `/`, `/proc`, `/sys`, `/dev`, `/boot`, `docker.sock`, `podman.sock`, `.emma/auth`), `prlimit` builder, sanitized env, timeout/process-group killer, background process runner |
| `apps/sandbox/adapters/index.mjs` | Built-in adapters: `vm`, `podman`, `docker`, `bwrap`, `namespaces`, `proot`, `host-limited` |
| `apps/sandbox/manager.mjs` | Lifecycle orchestration, concurrent workspaces, confined file ops (symlink escape guard), validated package installs, self-diagnostics, workspace-preserving repair, custom adapter registration |
| `apps/sandbox/server.mjs` | Standalone loopback-only HTTP server (`127.0.0.1:3099`, Bearer token via `EMMA_SANDBOX_TOKEN` or `0o600` `sandbox-token` file, Host validation) |
| `apps/sandbox/cli.mjs` | Independent CLI (`init`, `status`, `discover`, `backends`, `config`, `env`, `exec`, `script`, `bg`, `ps`, `logs`, `stop`, `file`, `install`, `diagnose`, `repair`, `audit`, `serve`) |

## Honest Isolation Matrix

| Backend | Level | Verification Note |
| :--- | :--- | :--- |
| `vm` (`qemu-system-*` + `/dev/kvm`) | `strong` | Hardware-assisted VM boundary. Not installed on the test host; command builder unit-tested only. |
| `podman` / `docker` | `container` | Container root is **not** equivalent to host-level VM isolation. Not installed on the test host; flag builders unit-tested only. |
| `bwrap` | `namespace` | Lightweight unprivileged mount/PID/network/UTS/IPC sandbox. Not installed on the test host; flag builder unit-tested only. |
| `namespaces` (`unshare` + `prlimit`) | `namespace` | **Live-verified** on Debian 12 gVisor (non-root UID 1000): user/mount/PID/net/uts/ipc namespaces, bind mounts, and `prlimit` memory caps. |
| `proot` | `userspace-emulation` | Filesystem emulation only (`ptrace` syscall interception) — **not** a kernel security boundary. Not installed on the test host. |
| `host-limited` | `process-limited` | Process limits and sanitized env only (disabled unless `allowWeakFallback: true`). |

## Environment Notes

- **Ubuntu / Debian / Fedora / Arch / Alpine / WSL 2**: Prefers `vm` -> `podman` -> `docker` -> `bwrap` -> `namespaces` -> `proot` based on live probes.
- **Android Termux & `proot-distro`**: Unprivileged namespaces are typically restricted; automatically detects `proot` / `proot-distro` and clearly labels isolation as `userspace-emulation`.
- **gVisor / Cloud Containers**: Probes actual `unshare` and `mount --bind` support rather than assuming kernel features from `/etc/os-release`.

## Standalone CLI

```sh
npm run sandbox -- status
npm run sandbox -- discover
npm run sandbox -- env create dev-node --backend auto
npm run sandbox -- exec dev-node -- "node -v"
npm run sandbox -- serve --port 3099
```

## REST API (Protected by EMMA Dashboard Auth)

- `GET /api/sandbox` — status, detected host, backend capability matrix, workspaces
- `POST /api/sandbox/discover` — refresh live host capability probes
- `GET/PUT /api/sandbox/config` — inspect or update persistent sandbox config
- `GET /api/sandbox/audit` — redacted audit entries
- `GET/POST /api/sandbox/environments` — list or create concurrent workspaces
- `GET/PUT/DELETE /api/sandbox/environments/:id` — inspect, update, or remove (preserves workspace by default)
- `POST /api/sandbox/environments/:id/exec` — execute command/script or start background process
- `GET/POST /api/sandbox/environments/:id/files` — confined workspace file operations
- `GET /api/sandbox/environments/:id/processes` — list background processes
- `GET/DELETE /api/sandbox/environments/:id/processes/:pid` — tail logs or stop process
- `POST /api/sandbox/environments/:id/diagnose` — diagnose environment health
- `POST /api/sandbox/environments/:id/repair` — repair environment while preserving workspace data

## Agent Integration

EMMA exposes an owner-only `manage_sandbox` tool (never exposed to non-owners), plus `diagnose(scope="sandbox")` and `repair(action="repair_sandbox")`.

## Custom Adapters

Use `sandbox.registerAdapter(adapter)` to add new execution engines without rewriting core runtime logic.
