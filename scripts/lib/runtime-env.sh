#!/usr/bin/env bash
# Shared Linux runtime discovery helper for EMMA.
# Supports native Linux distros (Debian/Ubuntu, Fedora/RHEL, Arch, openSUSE,
# Alpine, Void, NixOS), WSL 1/2, containers, and Termux proot-distro.

EMMA_MIN_NODE_VERSION="22.13.0"
EMMA_MIN_PNPM_VERSION="11.25.0"

# Compare two semver-like strings (major.minor.patch). Returns 0 if $1 >= $2.
emma_version_ge() {
  local v1="${1#v}"
  local v2="${2#v}"
  v1="${v1%%[^0-9.]*}"
  v2="${v2%%[^0-9.]*}"
  [ -n "$v1" ] && [ -n "$v2" ] || return 1

  local a1 a2 a3 b1 b2 b3
  IFS='.' read -r a1 a2 a3 <<< "$v1"
  IFS='.' read -r b1 b2 b3 <<< "$v2"
  a1="${a1:-0}"; a2="${a2:-0}"; a3="${a3:-0}"
  b1="${b1:-0}"; b2="${b2:-0}"; b3="${b3:-0}"

  if [ "$a1" -ne "$b1" ] 2>/dev/null; then
    [ "$a1" -gt "$b1" ]
    return
  fi
  if [ "$a2" -ne "$b2" ] 2>/dev/null; then
    [ "$a2" -gt "$b2" ]
    return
  fi
  [ "$a3" -ge "$b3" ] 2>/dev/null
}

emma_prepend_path() {
  local dir="$1"
  [ -n "$dir" ] && [ -d "$dir" ] || return 0
  # Skip Windows mounts under WSL so Linux binaries are always preferred.
  case "$dir" in
    /mnt/[a-zA-Z]/*|/mnt/[a-zA-Z]) return 0 ;;
  esac
  case ":${PATH:-}:" in
    ":$dir:"*) return 0 ;;
    *)
      export PATH="$dir${PATH:+:$PATH}"
      hash -r 2>/dev/null || true
      ;;
  esac
}

emma_node_version_of() {
  local bin="$1"
  [ -n "$bin" ] && [ -x "$bin" ] || return 1
  "$bin" -p 'process.versions.node' 2>/dev/null | head -n 1 | tr -d '[:space:]'
}

emma_pnpm_version_of() {
  local bin="$1"
  [ -n "$bin" ] && [ -x "$bin" ] || return 1
  "$bin" --version 2>/dev/null | head -n 1 | tr -d '[:space:]'
}

emma_is_wsl() {
  [ -n "${WSL_DISTRO_NAME:-}" ] && return 0
  [ -r /proc/version ] && grep -qiE 'microsoft|wsl' /proc/version 2>/dev/null
}

emma_warn_if_wsl_mnt() {
  local root="$1"
  [ "${EMMA_WSL_MNT_WARNED:-}" = "1" ] && return 0
  if emma_is_wsl; then
    case "$root" in
      /mnt/[a-zA-Z]/*)
        export EMMA_WSL_MNT_WARNED=1
        echo "Note: running EMMA from a Windows mount ($root) on WSL can be slow and cause permission quirks. Moving the repo to \$HOME/emma is recommended." >&2
        ;;
    esac
  fi
}

emma_warn_if_sudo() {
  [ "${EMMA_SUDO_WARNED:-}" = "1" ] && return 0
  if [ "$(id -u)" -eq 0 ] && [ -n "${SUDO_USER:-}" ] && [ "${SUDO_USER}" != "root" ]; then
    export EMMA_SUDO_WARNED=1
    echo "Warning: running with sudo hides ${SUDO_USER}'s user-installed Node.js/pnpm (e.g. nvm, fnm, volta) and stores EMMA data under /root/.emma." >&2
    echo "Run ./run.sh as your normal user (${SUDO_USER}), without sudo." >&2
  fi
}

# Collect candidate directories where Linux Node.js / pnpm may live even when
# non-login shells haven't sourced ~/.bashrc or ~/.profile.
emma_collect_candidate_dirs() {
  local home_dir="${HOME:-}"
  local xdg_data="${XDG_DATA_HOME:-${home_dir:+$home_dir/.local/share}}"
  local nvm_dir="${NVM_DIR:-${home_dir:+$home_dir/.nvm}}"
  local fnm_dir="${FNM_DIR:-${xdg_data:+$xdg_data/fnm}}"
  local volta_home="${VOLTA_HOME:-${home_dir:+$home_dir/.volta}}"
  local asdf_dir="${ASDF_DATA_DIR:-${home_dir:+$home_dir/.asdf}}"
  local mise_dir="${MISE_DATA_DIR:-${xdg_data:+$xdg_data/mise}}"
  local nodenv_dir="${NODENV_ROOT:-${home_dir:+$home_dir/.nodenv}}"
  local n_prefix="${N_PREFIX:-}"
  local d

  for d in \
    "${PNPM_HOME:-}" \
    "${xdg_data:+$xdg_data/pnpm}" \
    "${home_dir:+$home_dir/.local/share/pnpm}" \
    "${home_dir:+$home_dir/.pnpm-global/bin}" \
    "${home_dir:+$home_dir/.local/bin}" \
    "${home_dir:+$home_dir/.npm-global/bin}" \
    "$volta_home/bin" \
    "$asdf_dir/shims" \
    "$mise_dir/shims" \
    "$nodenv_dir/shims" \
    "${n_prefix:+$n_prefix/bin}" \
    "${home_dir:+$home_dir/.n/bin}" \
    "/usr/local/bin" \
    "/opt/node/bin" \
    "/opt/pnpm"
  do
    [ -n "$d" ] && [ -d "$d" ] && printf '%s\n' "$d"
  done

  # Scan version-manager Node installations newest-first (nvm, fnm).
  if [ -n "$nvm_dir" ] && [ -d "$nvm_dir/versions/node" ]; then
    local nvm_bins
    nvm_bins="$(find "$nvm_dir/versions/node" -mindepth 2 -maxdepth 2 -type d -name bin 2>/dev/null || true)"
    if [ -n "$nvm_bins" ]; then
      printf '%s\n' "$nvm_bins" | (sort -V -r 2>/dev/null || sort -r)
    fi
  fi
  for d in "$fnm_dir" "${home_dir:+$home_dir/.fnm}"; do
    if [ -n "$d" ] && [ -d "$d/node-versions" ]; then
      local fnm_bins
      fnm_bins="$(find "$d/node-versions" -mindepth 3 -maxdepth 3 -type d -name bin 2>/dev/null || true)"
      if [ -n "$fnm_bins" ]; then
        printf '%s\n' "$fnm_bins" | (sort -V -r 2>/dev/null || sort -r)
      fi
    fi
  done
}

emma_resolve_node() {
  local current_bin current_ver dir cand_ver
  current_bin="$(command -v node 2>/dev/null || true)"
  if [ -n "$current_bin" ]; then
    # Ignore Windows node.exe under WSL.
    case "$current_bin" in
      *.exe|/mnt/[a-zA-Z]/*) current_bin="" ;;
    esac
  fi
  if [ -n "$current_bin" ]; then
    current_ver="$(emma_node_version_of "$current_bin" || true)"
    if [ -n "$current_ver" ] && emma_version_ge "$current_ver" "$EMMA_MIN_NODE_VERSION"; then
      return 0
    fi
  fi

  while IFS= read -r dir; do
    [ -x "$dir/node" ] || continue
    cand_ver="$(emma_node_version_of "$dir/node" || true)"
    if [ -n "$cand_ver" ] && emma_version_ge "$cand_ver" "$EMMA_MIN_NODE_VERSION"; then
      emma_prepend_path "$dir"
      return 0
    fi
  done < <(emma_collect_candidate_dirs)

  return 1
}

emma_resolve_pnpm() {
  local current_bin current_ver node_bin node_dir dir cand_ver
  current_bin="$(command -v pnpm 2>/dev/null || true)"
  if [ -n "$current_bin" ]; then
    case "$current_bin" in
      *.exe|*.cmd|*.ps1|/mnt/[a-zA-Z]/*) current_bin="" ;;
    esac
  fi
  if [ -n "$current_bin" ]; then
    current_ver="$(emma_pnpm_version_of "$current_bin" || true)"
    if [ -n "$current_ver" ] && emma_version_ge "$current_ver" "$EMMA_MIN_PNPM_VERSION"; then
      return 0
    fi
  fi

  node_bin="$(command -v node 2>/dev/null || true)"
  if [ -n "$node_bin" ]; then
    node_dir="$(dirname "$node_bin")"
    if [ -x "$node_dir/pnpm" ]; then
      cand_ver="$(emma_pnpm_version_of "$node_dir/pnpm" || true)"
      if [ -n "$cand_ver" ] && emma_version_ge "$cand_ver" "$EMMA_MIN_PNPM_VERSION"; then
        emma_prepend_path "$node_dir"
        return 0
      fi
    fi
  fi

  while IFS= read -r dir; do
    [ -x "$dir/pnpm" ] || continue
    cand_ver="$(emma_pnpm_version_of "$dir/pnpm" || true)"
    if [ -n "$cand_ver" ] && emma_version_ge "$cand_ver" "$EMMA_MIN_PNPM_VERSION"; then
      emma_prepend_path "$dir"
      return 0
    fi
  done < <(emma_collect_candidate_dirs)

  return 1
}

emma_prepare_runtime() {
  local root="${1:-.}"
  emma_warn_if_wsl_mnt "$root"
  emma_resolve_node || true
  emma_resolve_pnpm || true
}

emma_require_node() {
  if ! emma_resolve_node; then
    emma_warn_if_sudo
    local current_bin current_ver
    current_bin="$(command -v node 2>/dev/null || true)"
    case "$current_bin" in *.exe|/mnt/[a-zA-Z]/*) current_bin="" ;; esac
    if [ -n "$current_bin" ]; then
      current_ver="$(emma_node_version_of "$current_bin" || echo "unknown")"
      echo "Node.js >= ${EMMA_MIN_NODE_VERSION} is required (found v${current_ver} at ${current_bin})." >&2
    else
      echo "Node.js >= ${EMMA_MIN_NODE_VERSION} is required and was not found on PATH." >&2
    fi
    echo "Install Node.js 22+ (e.g. via your package manager, nvm, or on Termux: pkg install -y nodejs), or run: [ -f ~/.bashrc ] && source ~/.bashrc" >&2
    return 1
  fi
  return 0
}

emma_require_pnpm() {
  if ! emma_resolve_pnpm; then
    emma_warn_if_sudo
    local current_bin current_ver
    current_bin="$(command -v pnpm 2>/dev/null || true)"
    case "$current_bin" in *.exe|*.cmd|*.ps1|/mnt/[a-zA-Z]/*) current_bin="" ;; esac
    if [ -n "$current_bin" ]; then
      current_ver="$(emma_pnpm_version_of "$current_bin" || echo "unknown")"
      echo "pnpm >= ${EMMA_MIN_PNPM_VERSION} is required (found ${current_ver} at ${current_bin})." >&2
      echo "Upgrade pnpm with: pnpm self-update (or npm install -g pnpm, or curl -fsSL https://get.pnpm.io/install.sh | sh -)" >&2
    else
      echo "pnpm >= ${EMMA_MIN_PNPM_VERSION} is required and was not found on PATH." >&2
      if [ -d "/data/data/com.termux" ]; then
        echo "On native Termux, run ./run.sh (uses npm automatically) or install via: npm install -g pnpm" >&2
      elif command -v curl >/dev/null 2>&1; then
        echo "Install pnpm with: curl -fsSL https://get.pnpm.io/install.sh | sh - (or npm install -g pnpm)" >&2
      elif command -v wget >/dev/null 2>&1; then
        echo "Install pnpm with: wget -qO- https://get.pnpm.io/install.sh | sh - (or npm install -g pnpm)" >&2
      else
        echo "Install curl/wget or npm, then install pnpm from https://pnpm.io/installation" >&2
      fi
      echo "Then open a new terminal or run: [ -f ~/.bashrc ] && source ~/.bashrc" >&2
    fi
    return 1
  fi
  return 0
}
