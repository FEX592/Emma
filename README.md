# EMMA Local Control Plane

EMMA is a local-first control plane with a working bounded autonomous-agent slice. It provides a loopback web dashboard for settings, local API-key management, safe workspace tasks, and a simulator for exercising fresh-pairing and paired-session recovery flows.

> **Important:** Real WhatsApp pairing is not implemented. The simulator cannot link, message, or control a WhatsApp account. The agent runtime does call the configured provider when a supported key is present, but it is currently a Node.js local runtime rather than the planned Rust core/IPC deployment and it only exposes safe workspace tools.

## Quick start

The supported first targets are Linux, WSL 2 with an Ubuntu/Debian distribution, and Ubuntu/Debian inside Termux `proot-distro`. You need Node.js 22.x (at least 22.13.0), Git, and Corepack or pnpm 11.25.0. The `.nvmrc` pins the Node major line; Node 22.23.4 and pnpm 11.25.0 were used for the current checks. Node's built-in SQLite module may print an experimental-feature warning.

Clone the repository into a directory you own, enter it, and run the launcher:

```sh
git clone <repository-url> emma
cd emma
./run.sh
```

`run.sh` verifies Node, prepares the pinned pnpm version through Corepack when pnpm is missing or mismatched, installs the locked dependencies, creates the private runtime directory, and starts EMMA in the foreground. If Corepack is not installed, install pnpm 11.25.0 once with `npm install --global pnpm@11.25.0`, then rerun `./run.sh`.

When the terminal says the control plane is listening, open **http://127.0.0.1:3000** in a browser on the same machine. The launcher does not open a browser automatically. Keep the terminal running while using the dashboard; stop EMMA with `Ctrl+C`. Start it again with `./run.sh`.

For a manual install/start instead:

```sh
corepack prepare pnpm@11.25.0 --activate
./scripts/install.sh
pnpm start
```

The automated checks are:

```sh
pnpm test
pnpm health  # requires EMMA to be listening on the default port
```

## Platform setup

### Linux

On Debian or Ubuntu, install the basic tools:

```sh
sudo apt update
sudo apt install -y ca-certificates curl git
```

Install `nvm` using the instructions in the [official nvm project](https://github.com/nvm-sh/nvm#installing-and-updating). If you choose its versioned installer, review it before running it. Then open a new shell (or source your shell profile), clone EMMA, and install Node 22:

```sh
nvm install 22
nvm use 22
node --version
```

Check that the result is `v22.13.0` or newer, then use the [Quick start](#quick-start). Other Linux distributions are supported if they provide a compatible Node.js 22.x build with `node:sqlite`.

### WSL 2

Install an Ubuntu or Debian WSL distribution, then install Node **inside WSL** using the Linux instructions above. Keep the checkout in the WSL filesystem, for example `~/src/emma`, rather than under `/mnt/c`; this avoids cross-filesystem permission and file-watching issues. Run `./run.sh` in the WSL shell. Open `http://127.0.0.1:3000` in a Windows browser; WSL 2 localhost forwarding normally makes the WSL service reachable there.

Do not install Node only in Windows and then try to run the Linux checkout with that Windows Node executable.

### Termux with `proot-distro`

Install Termux from a trusted distribution source, then create an Ubuntu userland from the Termux shell. The [official proot-distro project](https://github.com/termux/proot-distro#quick-start) documents these commands:

```sh
pkg update
pkg install proot-distro
proot-distro install ubuntu:24.04
proot-distro login ubuntu
```

Inside the Ubuntu proot, install `curl`, certificates, and Git, then install Node 22 with the official nvm instructions:

```sh
apt update
apt install -y ca-certificates curl git
# Install nvm using the linked official instructions, then load it:
source ~/.bashrc
nvm install 22
nvm use 22
```

Clone the repository inside the proot and use `./run.sh`. Open `http://127.0.0.1:3000` in the browser on the Android device. Keep the proot session active while EMMA runs; Android may suspend or terminate background processes. This project does not install a system service or configure Android to keep the process alive. Device-specific Termux/proot behavior has not yet been tested on physical hardware.

## Dashboard setup

The **Overview and diagnostics** area shows service health and recent redacted lifecycle/configuration events. The **WhatsApp gateway** exercises the simulator's pairing lifecycle, with every action visibly labeled as a demo. **Agent workspace** accepts natural-language goals and runs the bounded proposal/tool loop against `$EMMA_HOME/workspace`; listing and reading are automatic, while writes pause at a plan-review checkpoint and require explicit approval. **Runtime settings** configure the active provider adapter, model ID, optional API endpoint, request timeout, retry limit, and voice-output toggle. **Provider keys** let you set, replace, and remove the allowlisted `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GOOGLE_API_KEY`, `NVIDIA_API_KEY`, and `CUSTOM_API_KEY`. The dashboard shows only whether each key is configured and never displays a saved value.

Keys set through the dashboard are saved in `$EMMA_HOME/.env` (default: `~/.emma/.env`) with mode `0600`; the containing directory is mode `0700`. Removing a key deletes it from this file and the running EMMA process. If the same variable is supplied by the shell or service environment, it can reappear on the next restart; remove it from that external environment as well. Never put real keys in Git, screenshots, issue reports, or logs.

Other runtime variables are not editable in the dashboard. Set them in the shell before starting EMMA:

```sh
EMMA_HOME="$HOME/.emma" EMMA_PORT=3001 ./run.sh
```

`EMMA_HOME` changes the private storage directory. `EMMA_PORT` selects a port from 1024 through 65535. `EMMA_HOST` defaults to `127.0.0.1`. Non-loopback binding is refused unless `EMMA_ALLOW_REMOTE=1` is set; do not enable it on an untrusted network. This dashboard has no authentication suitable for public exposure and must not be published or placed behind an untrusted network interface.

## Pairing and session recovery

The current adapter is a **simulator**, not a WhatsApp client. Use the following steps to exercise its state machine:

1. On a fresh launch, the session state is `UNPAIRED`. Select **Start demo pairing**. EMMA creates a `DEMO-...` code that exists only in the local app process and expires after 60 seconds.
2. Select **Complete demo pairing** to mark the simulated session as `PAIRED · DEMO`. No code is sent to WhatsApp, and the code cannot be entered in WhatsApp.
3. Select **Reconnect demo session** to exercise the paired-session reconnect path. **Simulate transient disconnect** exercises a transient reconnect; **Simulate logout** moves the simulator to `LOGGED OUT`, where a new demo flow can be started.
4. **Reset demo state** asks for confirmation and returns the simulator to `UNPAIRED`. It clears no provider keys or settings.

The simulator stores its lifecycle state in `$EMMA_HOME/data/emma.sqlite`. A paired demo state survives an EMMA restart. An active demo code can be restored after a browser refresh while the same server process is still running, but a process restart interrupts that in-progress operation; EMMA marks it `FAILED` for review, and a new demo pairing must be started. A displayed demo `PAIRED` state is never evidence of a linked WhatsApp account.

Retries are bounded to three attempts with exponential backoff and jitter, and only classified transient errors are retried. Authentication-like and other non-transient failures are not retried. Reset is an explicit operator action; the simulator never overwrites real credentials because it creates none.

### Running an agent task

Configure a supported provider and model, save the matching key, then use **Agent workspace**. Tasks are persisted in SQLite with status, approval checkpoint, result, and redacted trace records. The runtime accepts typed model proposals only (`final`, `clarification`, `tool_call`, or `plan_review`), enforces an eight-step limit, canonicalizes workspace paths, rejects traversal/symlink access, caps file sizes, and never gives model output authorization to write. A task with no configured provider key fails clearly with `PROVIDER_NOT_CONFIGURED`; no key is printed in responses or diagnostics.

The runtime loads the versioned EMMA operating prompt from [`config/emma-system-prompt.md`](config/emma-system-prompt.md). It requires objective-oriented behavior, selective discovery, verified outcomes, separate identity/authority, exact approvals, and strict separation between socket documentation and executable gateway capabilities. Baileys reference material lives under [`sockets/bailey/`](sockets/bailey/); the package is not installed or pinned in this build, so those files do not enable live WhatsApp operations.

The prompt-compatible project boundaries are: `apps/gateway/` owns the future live socket; `apps/agent/` owns the current Node agent loop; `sockets/` contains reference material only; `config/` contains non-secret policy and the runtime prompt; `$EMMA_HOME/workspace` is the controlled project workspace; and SQLite stores task state and redacted traces. A model cannot directly access the socket, grant itself permissions, bypass approval, or turn documentation into an executable capability.

The agent API is available to the local dashboard and same-origin clients through `POST /api/agent/tasks`, `GET /api/agent/tasks`, `GET /api/agent/tasks/:id`, and `POST /api/agent/tasks/:id/approve`. New tasks remain independent, persist their status, and pause at `waiting_for_approval` when the validated proposal contains a workspace write. The currently implemented provider adapters are OpenAI, Anthropic, and custom OpenAI-compatible endpoints; Google and NVIDIA remain visible as configuration options but fail closed as unsupported until native adapters are added.

### Why real WhatsApp pairing remains disabled

The supplied pre-development docs selected `plogme`. The GitHub Advisory Database reports malicious behavior in `plogme` 1.0.0–1.0.3 and says there are no patched versions; a later v2 cleanup claim was still under open review in the sources already recorded in the project ([advisory](https://github.com/advisories/GHSA-q276-hmjg-47qw), [review request](https://github.com/github/advisory-database/issues/9600)). EMMA does not install or load that package.

The official [Baileys QR guide](https://baileys.wiki/authentication/qr-code) and [pairing-code guide](https://baileys.wiki/authentication/pairing-code) describe how an adapter could expose a QR code or an eight-digit phone-number code. However, the official [session-management guide](https://baileys.wiki/authentication/session-management) says its built-in multi-file auth store is not recommended for production, and the npm package page currently labels its 7.0.0 release candidate as a breaking-change release ([package page](https://www.npmjs.com/package/@whiskeysockets/baileys)). This project has not independently audited and tested an exact alternative package version, its complete dependency tree, session storage, reconnect behavior, and account-side effects. Therefore it does not enable real pairing or silently substitute a different package.

## Data, recovery, and troubleshooting

The runtime directory contains the SQLite database, local environment file, and reserved private `auth` and `logs` directories. Back up `$EMMA_HOME` before upgrades or manual repair. Do not commit the runtime directory. Non-secret settings, pairing metadata, redacted diagnostics, and audit events are stored in SQLite; real WhatsApp auth state is not created in this simulator-only build.

If port 3000 is already in use, choose another local port with `EMMA_PORT=3001 ./run.sh`, then open the matching URL. If Node is too old, update to Node 22.x at least 22.13.0. If pnpm is missing and Corepack is unavailable, install the pinned pnpm version once as described in [Quick start](#quick-start). If a demo code expires, start a new demo flow. If an active demo pairing is interrupted by a server restart, review the diagnostic and start again; do not treat the old code as valid.

Run `pnpm test` after changing the code. `pnpm health` checks the default local port; use it only when EMMA is running on port 3000. No user credentials are needed for these checks.

## Project status

The pairing-focused control plane now includes a first runnable local agent slice, but it is not the full pre-development roadmap. Real WhatsApp transport, Rust core and IPC, full memory/privacy workflows, worker isolation, voice, and controlled repair remain unimplemented. See [the architecture notes](ARCHITECTURE.md), [the implementation plan](plan.md), and [the outcomes checklist](TODO.md).
