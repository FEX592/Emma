# EMMA

EMMA is a local-first autonomous WhatsApp agent with a private web dashboard, SQLite memory/task persistence, standalone WhatsApp triggers and `/commands`, cron scheduling, and a live Baileys WhatsApp gateway.

```text
WhatsApp / Local Dashboard (http://127.0.0.1:3000)
          │
          ▼
   Node.js Server ──► Standalone Triggers & Cron Scheduler ──► SQLite State
          │                                                         │
   Baileys Gateway                                    Agent Runtime, Memory & Tools
```

---

## Quick Install (Copy & Paste)

Pick your environment below, paste the block into your terminal, and open **`http://127.0.0.1:3000`** once it starts.

> **Important:**
> - **Never run `./run.sh` with `sudo`.** Run as your normal user (omit `sudo` if you are already `root` inside Docker or `proot-distro`).
> - Requires **Node.js `>= 22.13.0`** (for built-in `node:sqlite`) and `pnpm >= 11.25.0` or `npm`.

### Ubuntu / Debian / Linux Mint / Pop!_OS / Windows WSL 2

*On Windows, open PowerShell as Administrator once if you don't have WSL yet: `wsl --install -d Ubuntu`, then open **Ubuntu** and paste:*

```sh
sudo apt update && sudo apt install -y bash git curl ca-certificates openssl build-essential libatomic1 python3 ffmpeg
curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.42.0/install.sh | bash
source "$HOME/.nvm/nvm.sh" && nvm install 22 && nvm alias default 22
curl -fsSL https://get.pnpm.io/install.sh | sh -
export PNPM_HOME="$HOME/.local/share/pnpm"; export PATH="$PNPM_HOME:$PATH"
cd ~ && git clone https://github.com/FEX592/Emma.git emma && cd emma && ./run.sh
```

*(On WSL 2, always keep EMMA in `~/emma`, **not** under `/mnt/c/...`.)*

### Android Termux

Pick **one** of these two Termux options:

#### Option A — Native Termux (Fastest)

*Do not run `nvm` or `get.pnpm.io/install.sh` directly in outer Termux — `./run.sh` automatically uses `npm`, and Termux packages `openssl` as `openssl-tool`.*

```sh
pkg update && pkg upgrade -y && pkg install -y bash git curl openssl-tool nodejs python ffmpeg
cd ~ && git clone https://github.com/FEX592/Emma.git emma && cd emma && ./run.sh
```

#### Option B — Termux `proot-distro` Ubuntu (Best native addon compatibility)

1. In Termux:
```sh
pkg update && pkg upgrade -y && pkg install -y proot-distro
proot-distro install ubuntu && proot-distro login ubuntu
```

2. Inside Ubuntu:
```sh
apt update && apt install -y bash git curl ca-certificates openssl build-essential libatomic1 python3 ffmpeg
curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.42.0/install.sh | bash
source "$HOME/.nvm/nvm.sh" && nvm install 22 && nvm alias default 22
curl -fsSL https://get.pnpm.io/install.sh | sh -
export PNPM_HOME="$HOME/.local/share/pnpm"; export PATH="$PNPM_HOME:$PATH"
cd ~ && git clone https://github.com/FEX592/Emma.git emma && cd emma && ./run.sh
```

### Fedora / RHEL / Rocky / AlmaLinux / CentOS Stream

```sh
sudo dnf install -y bash git curl ca-certificates openssl make gcc gcc-c++ bzip2 libatomic python3
curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.42.0/install.sh | bash
source "$HOME/.nvm/nvm.sh" && nvm install 22 && nvm alias default 22
curl -fsSL https://get.pnpm.io/install.sh | sh -
export PNPM_HOME="$HOME/.local/share/pnpm"; export PATH="$PNPM_HOME:$PATH"
cd ~ && git clone https://github.com/FEX592/Emma.git emma && cd emma && ./run.sh
```

*(Install `ffmpeg` from RPM Fusion if you need voice/TTS Opus conversion.)*

### Arch Linux / Manjaro / EndeavourOS

```sh
sudo pacman -Syu --needed --noconfirm bash git curl ca-certificates openssl base-devel python ffmpeg
curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.42.0/install.sh | bash
source "$HOME/.nvm/nvm.sh" && nvm install 22 && nvm alias default 22
curl -fsSL https://get.pnpm.io/install.sh | sh -
export PNPM_HOME="$HOME/.local/share/pnpm"; export PATH="$PNPM_HOME:$PATH"
cd ~ && git clone https://github.com/FEX592/Emma.git emma && cd emma && ./run.sh
```

### openSUSE (Tumbleweed / Leap)

```sh
sudo zypper refresh && sudo zypper install -y bash git curl ca-certificates openssl python3 ffmpeg && sudo zypper install -t pattern -y devel_basis
curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.42.0/install.sh | bash
source "$HOME/.nvm/nvm.sh" && nvm install 22 && nvm alias default 22
curl -fsSL https://get.pnpm.io/install.sh | sh -
export PNPM_HOME="$HOME/.local/share/pnpm"; export PATH="$PNPM_HOME:$PATH"
cd ~ && git clone https://github.com/FEX592/Emma.git emma && cd emma && ./run.sh
```

*(On older Leap 15.x systems requiring OpenSSL 3, also install `openssl-3`.)*

### Alpine Linux (Docker / Minimal Containers)

*Alpine 3.21+ includes Node.js 22 LTS natively (`nodejs`). On older Alpine releases, install Node.js 22+ via `nvm` or the `community` repo.*

```sh
apk update && apk add --no-cache bash git curl ca-certificates openssl nodejs npm build-base libc6-compat libatomic python3 ffmpeg
cd ~ && git clone https://github.com/FEX592/Emma.git emma && cd emma && ./run.sh
```

### Void Linux

```sh
sudo xbps-install -Syu && sudo xbps-install -y bash git curl ca-certificates openssl base-devel python3 ffmpeg
curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.42.0/install.sh | bash
source "$HOME/.nvm/nvm.sh" && nvm install 22 && nvm alias default 22
curl -fsSL https://get.pnpm.io/install.sh | sh -
export PNPM_HOME="$HOME/.local/share/pnpm"; export PATH="$PNPM_HOME:$PATH"
cd ~ && git clone https://github.com/FEX592/Emma.git emma && cd emma && ./run.sh
```

### NixOS

```sh
nix-shell -p bash git curl cacert openssl gnumake gcc nodejs_22 python3 ffmpeg
curl -fsSL https://get.pnpm.io/install.sh | sh -
export PNPM_HOME="$HOME/.local/share/pnpm"; export PATH="$PNPM_HOME:$PATH"
cd ~ && git clone https://github.com/FEX592/Emma.git emma && cd emma && ./run.sh
```

---

## First-Time Setup

1. **Open the dashboard:** [http://127.0.0.1:3000](http://127.0.0.1:3000)
2. **Add your AI provider key:** In **Runtime Settings**, choose **OpenAI**, **Anthropic**, or **Custom OpenAI-compatible** (e.g. NVIDIA NIM: `https://integrate.api.nvidia.com/v1`), enter your model ID, and save your API key.
3. **Add your Owner number & pair WhatsApp:** Add your primary WhatsApp number (digits with country code) in **Owner Numbers**, then enter EMMA's WhatsApp number in **WhatsApp Gateway** and click **Start live pairing** to link with the pairing code on your phone.

To start EMMA again later:

```sh
cd ~/emma && ./run.sh
```

---

## Troubleshooting

| Problem | Fix |
| --- | --- |
| `Install Error!` / `.bashrc: No such file or directory` / `pkg install openssl-tool` on Termux | You ran standard Linux `nvm`/`pnpm` steps directly in outer Termux. Use **Option A (Native Termux)** or **Option B (`proot-distro`)** above. |
| `-bash: /home/.../.bashrc: Permission denied` | You ran `~/.bashrc` without `source`. Run `source ~/.bashrc` (or `[ -f ~/.bashrc ] && source ~/.bashrc`). |
| `sudo ./run.sh` says `Node.js >= 22.13.0 is required` | `sudo` hides user-installed `node` and `pnpm`. Run `./run.sh` **without** `sudo`. |
| `pnpm >= 11.25.0 is required` right after install | Run `export PNPM_HOME="$HOME/.local/share/pnpm"; export PATH="$PNPM_HOME:$PATH"` or open a new terminal, then rerun `./run.sh`. |
| `pnpm` installer warns about missing `openssl` | Install `openssl` via your distro package manager (`openssl-tool` on Termux), then retry — or run `./run.sh` using `npm`. |
| Alpine says `env: 'bash': No such file or directory` | `apk add --no-cache bash` |
| Missing `libatomic.so.1` on minimal containers | Install `libatomic1` (Debian/Ubuntu) or `libatomic` (Fedora/RHEL/Alpine). |
| WSL is slow or hits permission errors | Move the folder from `/mnt/c/...` into `~/emma` inside WSL. |
| Check system readiness | Run `node scripts/doctor.mjs` inside `~/emma`. |

---

## Commands & Environment Variables

### Daily Commands

| Command | Purpose |
| --- | --- |
| `./run.sh` | Auto-discover Node/pnpm (or fall back to `npm`), install deps if missing, and start EMMA |
| `pnpm dev` / `npm run dev` | Start in watch mode |
| `pnpm start` / `npm start` | Start production server |
| `pnpm test` / `npm test` | Run automated test suite (`node:test`) |
| `pnpm health` / `npm run health` | Check health endpoint (`http://127.0.0.1:3000/api/health`) |
| `node scripts/doctor.mjs` | Verify Node.js, `node:sqlite`, `python3`, `ffmpeg`, disk, RAM, and WhatsApp reachability |

### Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `EMMA_HOME` | `~/.emma` | Runtime directory (`.env`, SQLite DB, Baileys auth, logs) |
| `EMMA_PORT` | `3000` | HTTP dashboard port (`1024`–`65535`) |
| `EMMA_HOST` | `127.0.0.1` | Bind host |
| `EMMA_ALLOW_REMOTE` | `0` | Set `1` to allow non-loopback binding *(put behind auth/TLS if exposed)* |
| `EMMA_WA_BROWSER` | `android` | `android` enables view-once media delivery; use `ubuntu` for Web compatibility / some Business accounts |

---

## Architecture & Key Features

- **Autonomous Agent + Tools:** Shell (`run_command`), Python (`run_python`), workspace files, SQLite semantic/episodic memory (`save_memory`, `search_memory`), diagnostics/self-repair (`diagnose`, `repair`), and live Baileys socket actions (`whatsapp_operation`) with mandatory post-action verification.
- **Self-Programmable WhatsApp Event Modules (`manage_whatsapp_modules`):** EMMA authors, tests, hot-reloads, and operates real JS/ESM modules (`<EMMA_HOME>/whatsapp-modules/`) with universal Baileys event ingress, reconnect-safe live `ctx.sock` access, persistent `ctx.kv`, inter-module `ctx.emit`/`ctx.modules`, error isolation, and `bypassReadMode`/`bypassAgent` control (`docs/whatsapp-event-runtime.md`).
- **1-Shot `/commands` & Cron Scheduling:** Standalone quick actions (`quick_action`) and persistent one-time/recurring schedules (`manage_scheduled_task`) with IANA time zones.
- **Access Policies & Read Modes:** Owner-configured DM policy (`all`, `allowlist`, `owners_only`), group policy (`all`, `allowlist`, `disabled`), group read modes (`adaptive`, `continuous`, `random`, `tagged_only`), per-chat mutes, and `chat`/`full` non-owner tool scoping.
- **WhatsApp Identity Separation:** Distinguishes EMMA's paired account (`selfIdentity`) from owner numbers (`whatsapp.allowedNumbers`) and supports quoted replies, reactions, voice notes, view-once media unwrapping, and multi-participant `@mentions`.
- **Hardware-Adaptive Parallelism:** `apps/server/lib/hardware-parallel.mjs` scales JS/Python worker pools and parallel lanes based on CPU, RAM, GPU, disk, and event-loop lag.

---

## Security Notes

- Keep EMMA on loopback (`127.0.0.1`) unless protected by your own authenticated reverse proxy.
- API keys are stored in `$EMMA_HOME/.env` (`0600`) and masked in UI/logs; **never** paste keys, pairing codes, or `$EMMA_HOME/auth` files into chats, logs, or commits.
- Agent shell and Python tools execute directly with the EMMA process's OS permissions inside its host/container/proot. Run EMMA in an isolated user, container, or `proot-distro` without sensitive unrelated credentials.

---

## Project Structure

```text
emma/
├── apps/
│   ├── agent/       Agent runtime, outbound guard, chat selector, task review
│   ├── gateway/     Live gitplog (Baileys) adapter, pairing, anti-ban
│   ├── resources/   Universal skills, docs, package & security resource intelligence
│   ├── sandbox/     Portable, self-configurable multi-backend execution sandbox
│   └── server/      HTTP control plane, SQLite store, trigger/quick-action engines
├── config/          System prompt & accepted library behaviors
├── docs/            Subsystem guides (`sandbox.md`, `resources.md`)
├── public/          Local dashboard UI
├── scripts/         Install, cross-Linux discovery, doctor, health, QA, updater
├── skills/          Reusable agent task skills
├── sockets/         Baileys technical reference docs
├── tests/           Automated node:test suite
└── run.sh           One-command startup script
```

## Subsystems

- **Portable Sandbox (`apps/sandbox/`)**: Host-detected isolated execution workspaces (`vm`, `podman`, `docker`, `bwrap`, `namespaces`, `proot`, `host-limited`) with honest isolation reporting, standalone CLI/HTTP server, and dashboard view. See [`docs/sandbox.md`](docs/sandbox.md).
  ```sh
  npm run sandbox -- status
  npm run sandbox -- discover
  ```
- **Universal Resource Intelligence (`apps/resources/`)**: Discovery-first catalog & live adapters for skills, `llms.txt`/docs, packages (`npm`, `PyPI`, `crates.io`, `pub.dev`, Go, Maven), GitHub repositories, sandbox-isolated acquisition with rollback, and defensive security checks. See [`docs/resources.md`](docs/resources.md).
  ```sh
  npm run resources -- status
  npm run resources -- discover react
  ```

## Contributing & Rules

1. Inspect `sockets/` and the installed Baileys package API before adding gateway operations.
2. Keep live socket ownership inside `apps/gateway/` and validate tool proposals before execution.
3. Run `pnpm test` (or `npm test`) and `node scripts/doctor.mjs` after changes.
