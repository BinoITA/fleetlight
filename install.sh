#!/usr/bin/env bash
# Fleetlight installer: one command per machine, run from a checkout of this
# repository.
#
#   ./install.sh dashboard [--port 3030] [--listen 127.0.0.1|0.0.0.0]
#                          [--public-url URL] [--brand FILE] [--system]
#   ./install.sh agent --dashboard URL --id ID --token TOKEN [--name NAME]
#                      [--site TAG] [--port 3001] [--bind IP] [--system]
#   ./install.sh status
#   ./install.sh uninstall [dashboard|agent] [--purge]
#   ./install.sh reset-password
#   ./install.sh rotate-api-key
#   ./install.sh print-agent-token ID [--dashboard URL]
#
# Where things go:
#
#                macOS (LaunchAgent)           Linux, systemd --user          Linux, --system (sudo)
#   code         ~/Library/Application         ~/.local/share/fleetlight/     /opt/fleetlight/
#                  Support/Fleetlight/<role>/    <role>/                        <role>/
#   settings     ~/Library/Application         ~/.config/fleetlight/          /etc/fleetlight/
#                  Support/Fleetlight/           <role>.env (0600)              <role>.env (0640 root:<group>)
#                  <role>.env (0600)
#   data         .../Fleetlight/data/          ~/.local/share/fleetlight/     /var/lib/fleetlight/
#                                                data/
#   logs         ~/Library/Logs/Fleetlight/    journald                       journald
#   service      ~/Library/LaunchAgents/       ~/.config/systemd/user/        /etc/systemd/system/
#                  dev.fleetlight.<role>.plist   fleetlight-<role>.service      fleetlight-<role>.service
#
# Code lives in <role>/releases/<version>-<time>/, with a `current` symlink
# to the running one (the previous release is kept). A wrapper,
# bin/fleetlight-<role>, loads the env file and execs the code with the Node
# binary that built it (absolute path). The unit or plist names only the
# wrapper, so it never holds a secret.
#
# Secrets: the dashboard's SESSION_SECRET, FLEET_SECRET and API_KEY are 32
# random bytes each. The admin password is read without echo (or from stdin
# when stdin is not a terminal), piped to scripts/hash-password.mjs, and only
# its scrypt hash is stored. No secret is ever passed on a command line.
# Re-running `install.sh dashboard` keeps the existing secrets.
#
# Testing hooks (scripts/test-install.sh). They only work together with
# FLEETLIGHT_DRY_RUN=1, which must point HOME at a throwaway directory:
#   FLEETLIGHT_DRY_RUN=1          print launchctl, systemctl, loginctl,
#                                 journalctl and sudo commands instead of
#                                 running them; skip the port check and the
#                                 health checks. Files are still written (under HOME).
#   FLEETLIGHT_FAKE_BUILD_DIR=DIR use DIR/standalone and DIR/agent.mjs instead
#                                 of running pnpm install, build and bundle.
#   FLEETLIGHT_OS=darwin|linux    use that OS's layout.
#   FLEETLIGHT_SYSROOT=DIR        stands in for / with --system.
#   FLEETLIGHT_DRY_RUN_FAIL=port|health|crash
#                                 simulate a busy port, a failed health
#                                 check, or a crash (kill -9) right after the
#                                 settings are saved.
set -euo pipefail
umask 022
# bash 5.2: keep `&` in replacement text literal in ${var//pattern/text}.
shopt -u patsub_replacement 2>/dev/null || true

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DRY_RUN="${FLEETLIGHT_DRY_RUN:-0}"
DRY_FAIL="${FLEETLIGHT_DRY_RUN_FAIL:-}"
FAKE_BUILD="${FLEETLIGHT_FAKE_BUILD_DIR:-}"

DEFAULT_DASHBOARD_PORT=3030
DEFAULT_AGENT_PORT=3001
HEALTH_WAIT_SECONDS=45
ENROLL_WAIT_SECONDS=40

RE_MACHINE_ID='^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$'
RE_TOKEN='^[A-Za-z0-9_-]+$'
RE_SITE='^[A-Za-z0-9 ._-]{1,32}$'
RE_PORT='^[0-9]{1,5}$'
RE_IP='^[0-9A-Fa-f:.]+$'
# A base URL: http(s), a host (name, IPv4 or [IPv6]), an optional port and
# path. Nothing a shell would interpret when the URL is pasted or sourced.
RE_URL='^https?://([A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(:[0-9]{1,5})?(/[A-Za-z0-9._~%/-]*)?$'

# ------------------------------------------------------------------ output --

say() { printf '%s\n' "$*"; }
info() { printf '==> %s\n' "$*"; }
warn() { printf 'Warning: %s\n' "$*" >&2; }
die() { printf 'Error: %s\n' "$*" >&2; exit 1; }
dry() { [ "$DRY_RUN" = 1 ]; }

usage() {
  cat <<'EOF'
Fleetlight installer (run it from a checkout of the repository).

  ./install.sh dashboard [--port 3030] [--listen 127.0.0.1|0.0.0.0]
                         [--public-url URL] [--brand FILE] [--system]
      Build and install the dashboard as a service. The first install asks for
      the admin password (or reads it from stdin) and prints the API key once.
      Re-running it updates the code and keeps the settings and secrets.

  ./install.sh agent --dashboard URL --id ID --token TOKEN [--name NAME]
                     [--site TAG] [--port 3001] [--bind IP] [--system]
      Build and install the agent on a machine to monitor. Get the exact
      command from `./install.sh print-agent-token ID` on the dashboard host.
      --token - reads the token from stdin; with no --token you are prompted.
      Re-running it with no flags updates the code and keeps the settings.

  ./install.sh status                      service state and health
  ./install.sh uninstall [dashboard|agent] [--purge]
      Remove services and code. Settings and data are kept unless --purge.
  ./install.sh reset-password              new admin password (signs everyone out)
  ./install.sh rotate-api-key              new API key, printed once
  ./install.sh print-agent-token ID [--dashboard URL]
      On the dashboard host: print the agent command for machine ID.

macOS installs a LaunchAgent for your user. Linux installs a systemd user
service (with lingering, so it runs while you are logged out), or a system
service with --system (uses sudo; runs as your user).
EOF
}

# -------------------------------------------------------------- privileges --

# sys CMD...: change the service manager's state. Dry run: print instead.
sys() {
  if dry; then say "[dry-run] would run: $*"; else "$@"; fi
}
# sys_root CMD...: the same, through sudo for --system.
sys_root() {
  if [ "$MODE" = system ]; then sys sudo "$@"; else sys "$@"; fi
}
# as_root CMD...: a file operation, through sudo for --system. Dry run:
# without sudo (the --system paths are then under FLEETLIGHT_SYSROOT).
as_root() {
  if [ "$MODE" = system ] && ! dry; then sudo "$@"; else "$@"; fi
}
# own OWNER PATH...: chown, for --system only. Dry run: print instead.
own() {
  [ "$MODE" = system ] || return 0
  if dry; then say "[dry-run] would chown $*"; else sudo chown "$@"; fi
}

# put_file DEST MODE: write stdin to DEST atomically (a temp file in the same
# directory, created under umask 077, then chmod and mv). The content travels
# on stdin, never on a command line.
# shellcheck disable=SC2016  # $1..$2 belong to the inner sh
PUT_FILE_SH='umask 077; t=$(mktemp "$1.tmp.XXXXXX") || exit 1; if cat > "$t" && chmod "$2" "$t" && mv -f "$t" "$1"; then exit 0; fi; rm -f "$t"; exit 1'
put_file() {
  as_root sh -c "$PUT_FILE_SH" sh "$1" "$2" || die "Could not write $1."
}
# put_user_file DEST MODE: the same, as the invoking user (never sudo), for
# files in directories that user owns: a link planted there cannot redirect
# a root write. mv replaces a link at DEST instead of following it.
put_user_file() {
  sh -c "$PUT_FILE_SH" sh "$1" "$2" || die "Could not write $1."
}

# path_has_dotdot PATH: does PATH have a .. component?
path_has_dotdot() {
  case "/$1/" in */../*) return 0 ;; esac
  return 1
}

# read_private FILE: print a settings file (sudo when only root can read it).
read_private() {
  if [ -r "$1" ]; then cat "$1"
  elif [ "$MODE" = system ] && ! dry && [ -e "$1" ]; then sudo cat "$1"
  else return 1
  fi
}

# ---------------------------------------------------------------- env files --

# conf_get FILE KEY: print the value of the last KEY=... line (quotes removed).
conf_get() {
  local file=$1 key=$2 line val="" found=1
  [ -e "$file" ] || return 1
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in "$key="*) val="${line#*=}"; found=0 ;; esac
  done < <(read_private "$file" || true)
  [ "$found" = 0 ] || return 1
  case "$val" in
    \'*\') val="${val#\'}"; val="${val%\'}" ;;
    \"*\") val="${val#\"}"; val="${val%\"}" ;;
  esac
  printf '%s' "$val"
}

# extra_lines FILE KEY...: the KEY=value lines of FILE whose key is not one
# of the given ones (settings the operator added; re-installs keep them).
extra_lines() {
  local file=$1 line key k skip
  shift
  [ -e "$file" ] || return 0
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in [A-Za-z_]*=*) ;; *) continue ;; esac
    key="${line%%=*}"
    case "$key" in *[!A-Za-z0-9_]*) continue ;; esac
    skip=0
    for k in "$@"; do [ "$k" = "$key" ] && skip=1; done
    [ "$skip" = 1 ] || printf '%s\n' "$line"
  done < <(read_private "$file" || true)
}

# check_value NAME VALUE: values are written single-quoted; refuse what would
# break that (a quote or a newline).
check_value() {
  case "$2" in
    *"'"* | *$'\n'* | *$'\r'*) die "$1 must not contain a quote or a line break." ;;
  esac
}
env_line() { printf "%s='%s'\n" "$1" "$2"; }

# check_path PATH: install paths end up in units, plists and shell scripts;
# keep them to characters that need no escaping in any of them.
check_path() {
  case "$1" in
    *[!A-Za-z0-9._/@+\ -]*) die "Unsupported characters in path: $1 (use letters, digits, space, . _ / @ + -)." ;;
  esac
}

gen_secret() {
  "$NODE" -e 'process.stdout.write(require("crypto").randomBytes(32).toString("base64url"))'
}

# --------------------------------------------------------------- preflight --

detect_os() {
  local os
  os="$(uname -s)"
  if [ -n "${FLEETLIGHT_OS:-}" ]; then
    dry || die "FLEETLIGHT_OS only works with FLEETLIGHT_DRY_RUN=1 (tests)."
    os="$FLEETLIGHT_OS"
  fi
  case "$os" in
    Darwin | darwin) OS=darwin ;;
    Linux | linux) OS=linux ;;
    *) die "Unsupported OS: $os. Fleetlight installs on macOS and Linux." ;;
  esac
  case "$(uname -m)" in
    arm64 | aarch64 | x86_64 | amd64) ;;
    *) die "Unsupported CPU architecture: $(uname -m) (arm64 and x86_64 only)." ;;
  esac
}

find_node() {
  NODE="$(command -v node || true)"
  [ -n "$NODE" ] || die "Node.js 22 or later is required (https://nodejs.org, nvm, fnm or Homebrew)."
  local major
  major="$("$NODE" -p 'process.versions.node.split(".")[0]')"
  case "$major" in '' | *[!0-9]*) die "Could not read the Node version from $NODE." ;; esac
  # 22 for both roles: better-sqlite3 (dashboard) needs it, and the root
  # package.json declares it, so pnpm install refuses older Node anyway.
  [ "$major" -ge 22 ] || die "Node $("$NODE" -v) is too old: Fleetlight needs Node 22 or later."
  # The real binary, not a version-manager shim or a per-shell symlink: the
  # service must keep using the Node that built the code.
  NODE_REAL="$("$NODE" -p 'process.execPath')"
  NODE_VERSION="$("$NODE" -v)"
  check_path "$NODE_REAL"
}

find_pnpm() {
  if command -v pnpm >/dev/null 2>&1; then
    PNPM_VIA=pnpm
  elif command -v corepack >/dev/null 2>&1; then
    PNPM_VIA=corepack
    info "pnpm is not on PATH; running it through corepack."
  else
    die "pnpm 10.26 or later is required. Enable it with 'corepack enable pnpm' (Node 22-24 include corepack) or install it with 'npm install -g pnpm'."
  fi
}
pnpm_run() {
  if [ "$PNPM_VIA" = corepack ]; then corepack pnpm "$@"; else pnpm "$@"; fi
}

read_version() {
  local v sha
  v="$("$NODE" -p 'require(process.argv[1]).version || ""' "$SCRIPT_DIR/package.json" 2>/dev/null || true)"
  [ -n "$v" ] || v=0.0.0
  if sha="$(git -C "$SCRIPT_DIR" rev-parse --short HEAD 2>/dev/null)" && [ -n "$sha" ]; then v="$v-$sha"; fi
  VERSION="${v//[^A-Za-z0-9._-]/_}"
}

init() {
  detect_os
  if ! dry && [ "$(id -u)" = 0 ]; then
    die "Run install.sh as the user the service should run as, not as root. With --system it calls sudo itself."
  fi
  find_node
  if dry; then
    local real_home
    real_home="$("$NODE" -p 'require("os").userInfo().homedir')"
    if [ "$HOME" -ef "$real_home" ]; then
      die "FLEETLIGHT_DRY_RUN=1 still writes files under HOME. Point HOME at a throwaway directory."
    fi
    say "[dry-run] FLEETLIGHT_DRY_RUN=1: no service manager, sudo or health checks; files go under HOME=$HOME"
  fi
  if [ -n "$FAKE_BUILD" ] && ! dry; then
    die "FLEETLIGHT_FAKE_BUILD_DIR only works with FLEETLIGHT_DRY_RUN=1 (tests)."
  fi
  check_path "$HOME"
  path_has_dotdot "$HOME" && die "HOME=$HOME has a .. component; use the plain path."
  check_path "$SCRIPT_DIR"
  SVC_USER="$(id -un)"
  SVC_GROUP="$(id -gn)"
  UID_N="$(id -u)"
  read_version
}

# ------------------------------------------------------------------ layout --

# set_layout: directories for $OS and $SYSTEM (0 or 1).
set_layout() {
  local root=""
  if [ "$OS" = darwin ]; then
    [ "$SYSTEM" = 0 ] || die "--system is for Linux. On macOS Fleetlight runs as a LaunchAgent for your user (no sudo)."
    MODE=launchd
    PREFIX="$HOME/Library/Application Support/Fleetlight"
    CONF_DIR="$PREFIX"
    DATA_DIR="$PREFIX/data"
    LOG_DIR="$HOME/Library/Logs/Fleetlight"
    UNIT_DIR="$HOME/Library/LaunchAgents"
  elif [ "$SYSTEM" = 1 ]; then
    MODE=system
    if dry; then
      root="${FLEETLIGHT_SYSROOT:-}"
      case "$root" in /*) ;; *) die "A dry run with --system needs FLEETLIGHT_SYSROOT=<an absolute temp dir standing in for />." ;; esac
      [ -d "$root" ] || die "FLEETLIGHT_SYSROOT=$root is not a directory."
      if [ "$root" -ef / ] || path_has_dotdot "$root"; then
        die "FLEETLIGHT_SYSROOT=$root is (or can lead to) the real /. Use a throwaway directory."
      fi
    fi
    PREFIX="$root/opt/fleetlight"
    CONF_DIR="$root/etc/fleetlight"
    DATA_DIR="$root/var/lib/fleetlight"
    LOG_DIR=""
    UNIT_DIR="$root/etc/systemd/system"
  else
    MODE=user
    PREFIX="$HOME/.local/share/fleetlight"
    CONF_DIR="$HOME/.config/fleetlight"
    DATA_DIR="$PREFIX/data"
    LOG_DIR=""
    UNIT_DIR="$HOME/.config/systemd/user"
  fi
  BIN_DIR="$PREFIX/bin"
  check_path "$PREFIX"
  check_path "$CONF_DIR"
  check_path "$DATA_DIR"
  check_path "$UNIT_DIR"
}

# role_paths ROLE: the role's files in the current layout.
role_paths() {
  ROLE=$1
  CODE_DIR="$PREFIX/$ROLE"
  ENV_FILE="$CONF_DIR/$ROLE.env"
  # Exists while a newly generated API key has not been shown (no secret in it).
  KEY_MARK="$CONF_DIR/.$ROLE-api-key-not-shown"
  WRAPPER="$BIN_DIR/fleetlight-$ROLE"
  if [ "$MODE" = launchd ]; then
    LABEL="dev.fleetlight.$ROLE"
    UNIT_NAME="$LABEL"
    UNIT_FILE="$UNIT_DIR/$LABEL.plist"
    LOG_FILE="$LOG_DIR/$ROLE.log"
  else
    LABEL=""
    UNIT_NAME="fleetlight-$ROLE.service"
    UNIT_FILE="$UNIT_DIR/$UNIT_NAME"
    LOG_FILE=""
  fi
  if [ "$ROLE" = dashboard ]; then
    ENTRY="$CODE_DIR/current/packages/dashboard/server.mjs"
  else
    ENTRY="$CODE_DIR/current/agent.mjs"
  fi
}

use_layout() {  # use_layout SYSTEM ROLE
  SYSTEM=$1
  set_layout
  role_paths "$2"
}

system_probe_ok() { [ "$OS" = linux ] && { ! dry || [ -n "${FLEETLIGHT_SYSROOT:-}" ]; }; }
present() { [ -e "$UNIT_FILE" ] || [ -e "$CODE_DIR" ] || [ -e "$ENV_FILE" ]; }

# locate ROLE: switch to the layout an existing install of ROLE uses.
# Returns 1 (on the default layout) when there is none.
locate() {
  if [ "$SYSTEM_GIVEN" = 1 ] || [ "$OS" = darwin ]; then
    use_layout "$SYSTEM_GIVEN" "$1"
    present
    return
  fi
  use_layout 0 "$1"
  present && return 0
  if system_probe_ok; then
    use_layout 1 "$1"
    present && return 0
  fi
  use_layout 0 "$1"
  return 1
}

# layout_for_install ROLE: --system if asked, or if a --system install of
# ROLE is already there (an update); otherwise the per-user layout.
layout_for_install() {
  if [ "$SYSTEM_GIVEN" = 1 ]; then use_layout 1 "$1"; return; fi
  if system_probe_ok; then
    use_layout 1 "$1"
    if [ -e "$UNIT_FILE" ]; then info "Found a --system install of the $1: updating it."; return; fi
  fi
  use_layout 0 "$1"
}

mode_label() {
  case "$MODE" in
    launchd) printf 'macOS LaunchAgent' ;;
    user) printf 'systemd --user' ;;
    system) printf 'systemd system service (--system)' ;;
  esac
}

log_hint() {
  case "$MODE" in
    launchd) printf '%s' "tail -f '$LOG_FILE'" ;;
    user) printf '%s' "journalctl --user -u $UNIT_NAME -f" ;;
    system) printf '%s' "sudo journalctl -u $UNIT_NAME -f" ;;
  esac
}

prepare_dirs() {
  if [ "$MODE" = system ]; then
    dry || sudo -v || die "--system needs sudo."
    as_root mkdir -p "$PREFIX" "$BIN_DIR" "$CODE_DIR/releases" "$UNIT_DIR" "$CONF_DIR" "$DATA_DIR"
    as_root chmod 755 "$PREFIX" "$BIN_DIR"
    as_root chmod 750 "$CONF_DIR" "$DATA_DIR"
    own "root:$SVC_GROUP" "$CONF_DIR"
    own "$SVC_USER:$SVC_GROUP" "$DATA_DIR"
  else
    mkdir -p "$PREFIX" "$BIN_DIR" "$CODE_DIR/releases" "$UNIT_DIR" "$CONF_DIR" "$DATA_DIR"
    chmod 700 "$CONF_DIR" "$DATA_DIR"
    if [ -n "$LOG_DIR" ]; then mkdir -p "$LOG_DIR"; chmod 700 "$LOG_DIR"; fi
  fi
}

# write_env_file: stdin -> $ENV_FILE, 0600 (0640 root:<group> for --system).
write_env_file() {
  if [ "$MODE" = system ]; then
    put_file "$ENV_FILE" 640
    own "root:$SVC_GROUP" "$ENV_FILE"
  else
    put_file "$ENV_FILE" 600
  fi
}

# ------------------------------------------------------------------- build --

# in_repo CMD...: run CMD in the checkout, with the service's Node first on
# PATH (so native modules are built for it) and the version stamped into the
# dashboard build.
in_repo() {
  (
    cd "$SCRIPT_DIR" || exit 1
    PATH="$(dirname "$NODE_REAL"):$PATH"
    NEXT_PUBLIC_APP_VERSION="$VERSION"
    NEXT_TELEMETRY_DISABLED=1
    export PATH NEXT_PUBLIC_APP_VERSION NEXT_TELEMETRY_DISABLED
    "$@"
  )
}

build_dashboard() {  # sets BUILD_SRC (a standalone tree)
  if [ -n "$FAKE_BUILD" ]; then
    BUILD_SRC="$FAKE_BUILD/standalone"
    say "[dry-run] skipping pnpm install and pnpm build: using the fake build in $BUILD_SRC"
  else
    find_pnpm
    info "Installing dependencies (pnpm install --frozen-lockfile)"
    # CI=true: nobody is there to answer pnpm's prompts (such as rebuilding
    # node_modules after a pnpm upgrade) when stdin is not a terminal.
    CI=true in_repo pnpm_run install --frozen-lockfile || die "pnpm install failed."
    info "Building the dashboard $VERSION with Node $NODE_VERSION (pnpm build)"
    in_repo pnpm_run build || die "pnpm build failed."
    BUILD_SRC="$SCRIPT_DIR/packages/dashboard/.next/standalone"
  fi
  [ -f "$BUILD_SRC/packages/dashboard/server.mjs" ] \
    || die "The build has no $BUILD_SRC/packages/dashboard/server.mjs."
}

build_agent() {  # sets BUILD_SRC (agent.mjs)
  if [ -n "$FAKE_BUILD" ]; then
    BUILD_SRC="$FAKE_BUILD/agent.mjs"
    say "[dry-run] skipping pnpm install and the agent bundle: using the fake bundle $BUILD_SRC"
  else
    find_pnpm
    info "Installing the agent's dependencies (pnpm install --frozen-lockfile)"
    CI=true in_repo pnpm_run install --frozen-lockfile --filter "@fleetlight/agent..." || die "pnpm install failed."
    in_repo pnpm_run --filter @fleetlight/shared build || die "Building packages/shared failed."
    info "Bundling the agent $VERSION (pnpm --filter agent bundle)"
    in_repo pnpm_run --filter @fleetlight/agent bundle || die "The agent bundle failed."
    BUILD_SRC="$SCRIPT_DIR/packages/agent/dist/agent.mjs"
  fi
  [ -f "$BUILD_SRC" ] || die "The build has no $BUILD_SRC."
}

# stage_release: copy BUILD_SRC to a new release dir (REL_DIR) and check it
# loads with the service's Node. The running release is untouched.
stage_release() {
  local stamp n=1
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  REL_DIR="$CODE_DIR/releases/$VERSION-$stamp"
  while [ -e "$REL_DIR" ]; do n=$((n + 1)); REL_DIR="$CODE_DIR/releases/$VERSION-$stamp-$n"; done
  as_root mkdir -p "$REL_DIR"
  if [ "$ROLE" = dashboard ]; then
    as_root cp -R "$BUILD_SRC/." "$REL_DIR/"
    # Next loads .env files from the app directory at start-up; a developer's
    # .env.local must not ride along into the service.
    local f
    while IFS= read -r f; do
      [ -n "$f" ] || continue
      warn "Not installing $f (env files come from $ENV_FILE only)."
      as_root rm -f "$f"
    done < <(find "$REL_DIR" -maxdepth 3 -name '.env*' -type f 2>/dev/null)
  else
    as_root cp "$BUILD_SRC" "$REL_DIR/agent.mjs"
  fi
  [ "$MODE" = system ] && as_root chmod -R u+rwX,go+rX,go-w "$REL_DIR"

  if [ -n "$FAKE_BUILD" ]; then
    say "[dry-run] skipping the load check of the fake build"
  elif [ "$ROLE" = dashboard ]; then
    (cd "$REL_DIR/packages/dashboard" && "$NODE_REAL" -e 'const D = require("better-sqlite3"); new D(":memory:").close()') \
      || { as_root rm -rf "$REL_DIR"; die "better-sqlite3 in the build does not load with $NODE_REAL ($NODE_VERSION). Re-run with the Node that ran pnpm install, and with pnpm 10.26 or later (older pnpm skips the better-sqlite3 build)."; }
  else
    "$NODE_REAL" --check "$REL_DIR/agent.mjs" || { as_root rm -rf "$REL_DIR"; die "The agent bundle does not parse with $NODE_REAL."; }
  fi
}

# activate_release: point `current` at REL_DIR; keep only it and the
# release it replaces.
activate_release() {
  local prev="" target d
  if [ -L "$CODE_DIR/current" ]; then
    target="$(readlink "$CODE_DIR/current")"
    prev="$CODE_DIR/${target#./}"
  fi
  as_root ln -sfn "releases/$(basename "$REL_DIR")" "$CODE_DIR/current"
  for d in "$CODE_DIR/releases"/*; do
    [ -d "$d" ] || continue
    [ "$d" = "$REL_DIR" ] && continue
    [ -n "$prev" ] && [ "$d" = "$prev" ] && continue
    as_root rm -rf -- "$d"
  done
}

# render TEMPLATE KEY VALUE...: the template with each {{KEY}} replaced.
render() {
  local file=$1 text key val pat
  shift
  text="$(cat "$file")" || die "Missing template $file."
  while [ $# -ge 2 ]; do
    key=$1 val=$2
    shift 2
    pat="{{$key}}"
    text=${text//"$pat"/$val}
  done
  case "$text" in *'{{'*) die "Template $file has a placeholder install.sh did not fill." ;; esac
  printf '%s\n' "$text"
}

write_wrapper() {
  local content
  content="$(render "$SCRIPT_DIR/installer/wrapper.sh.tmpl" \
    ROLE "$ROLE" VERSION "$VERSION" ENV_FILE "$ENV_FILE" NODE "$NODE_REAL" \
    NODE_VERSION "$NODE_VERSION" ENTRY "$ENTRY" WORKDIR "$DATA_DIR")"
  printf '%s\n' "$content" | put_file "$WRAPPER" 755
}

write_unit() {
  local content net="" run_as="" hardening="" wanted
  if [ "$MODE" = launchd ]; then
    content="$(render "$SCRIPT_DIR/installer/templates/$ROLE.plist.tmpl" \
      LABEL "$LABEL" WRAPPER "$WRAPPER" WORKDIR "$DATA_DIR" LOG_FILE "$LOG_FILE")"
    printf '%s\n' "$content" | put_file "$UNIT_FILE" 644
    return
  fi
  if [ "$MODE" = system ]; then
    net=$'Wants=network-online.target\nAfter=network-online.target'
    run_as="User=$SVC_USER"$'\n'"Group=$SVC_GROUP"
    hardening=$'NoNewPrivileges=yes\nPrivateTmp=yes'
    wanted=multi-user.target
  else
    # A user manager has no network-online.target to wait for.
    wanted=default.target
  fi
  if [ "$ROLE" = dashboard ]; then
    content="$(render "$SCRIPT_DIR/installer/templates/dashboard.service.tmpl" \
      ENV_FILE "$ENV_FILE" NETWORK_DEPS "$net" RUN_AS "$run_as" WORKDIR "$DATA_DIR" \
      WRAPPER "$WRAPPER" HARDENING "$hardening" WANTED_BY "$wanted")"
  else
    content="$(render "$SCRIPT_DIR/installer/templates/agent.service.tmpl" \
      ENV_FILE "$ENV_FILE" NETWORK_DEPS "$net" RUN_AS "$run_as" WORKDIR "$DATA_DIR" \
      WRAPPER "$WRAPPER" WANTED_BY "$wanted")"
  fi
  printf '%s\n' "$content" | put_file "$UNIT_FILE" 644
}

# ---------------------------------------------------------------- services --

svc_loaded() {
  dry && return 1
  case "$MODE" in
    launchd) launchctl print "gui/$UID_N/$LABEL" >/dev/null 2>&1 ;;
    user) systemctl --user is-active --quiet "$UNIT_NAME" ;;
    system) systemctl is-active --quiet "$UNIT_NAME" ;;
  esac
}

svc_stop() {
  case "$MODE" in
    launchd)
      if dry; then sys launchctl bootout "gui/$UID_N/$LABEL"
      elif svc_loaded; then launchctl bootout "gui/$UID_N/$LABEL" 2>/dev/null || true
      fi ;;
    user) sys systemctl --user stop "$UNIT_NAME" 2>/dev/null || true ;;
    system) sys_root systemctl stop "$UNIT_NAME" 2>/dev/null || true ;;
  esac
}

check_user_manager() {
  [ "$MODE" = user ] || return 0
  dry && return 0
  systemctl --user show-environment >/dev/null 2>&1 \
    || die "systemctl --user cannot reach your user manager (no login session, e.g. after su or sudo). Log in as $SVC_USER directly, or use --system."
}

ensure_linger() {
  [ "$MODE" = user ] || return 0
  if ! dry && [ "$(loginctl show-user "$SVC_USER" -p Linger --value 2>/dev/null || true)" = yes ]; then return 0; fi
  if ! sys loginctl enable-linger "$SVC_USER"; then
    warn "Could not enable lingering for $SVC_USER: the service will stop when you log out. Ask an admin to run 'sudo loginctl enable-linger $SVC_USER', or reinstall with --system."
  fi
}

svc_start() {
  case "$MODE" in
    launchd)
      sys launchctl enable "gui/$UID_N/$LABEL"
      if dry; then
        sys launchctl bootstrap "gui/$UID_N" "$UNIT_FILE"
      else
        # Right after a bootout launchd can still be tearing the job down.
        for _ in 1 2 3 4 5 6; do
          launchctl bootstrap "gui/$UID_N" "$UNIT_FILE" 2>/dev/null && return 0
          sleep 1
        done
        launchctl bootstrap "gui/$UID_N" "$UNIT_FILE" || die "launchctl bootstrap failed for $UNIT_FILE."
      fi ;;
    user)
      sys systemctl --user daemon-reload
      sys systemctl --user enable "$UNIT_NAME"
      sys systemctl --user restart "$UNIT_NAME"
      ensure_linger ;;
    system)
      sys_root systemctl daemon-reload
      sys_root systemctl enable "$UNIT_NAME"
      sys_root systemctl restart "$UNIT_NAME" ;;
  esac
}

svc_restart() {
  case "$MODE" in
    launchd) sys launchctl kickstart -k "gui/$UID_N/$LABEL" ;;
    user) sys systemctl --user restart "$UNIT_NAME" ;;
    system) sys_root systemctl restart "$UNIT_NAME" ;;
  esac
}

svc_remove() {
  case "$MODE" in
    launchd)
      if dry; then sys launchctl bootout "gui/$UID_N/$LABEL"
      else launchctl bootout "gui/$UID_N/$LABEL" 2>/dev/null || true
      fi
      rm -f "$UNIT_FILE" ;;
    user)
      sys systemctl --user disable --now "$UNIT_NAME" 2>/dev/null || true
      rm -f "$UNIT_FILE"
      sys systemctl --user daemon-reload 2>/dev/null || true ;;
    system)
      sys_root systemctl disable --now "$UNIT_NAME" 2>/dev/null || true
      as_root rm -f "$UNIT_FILE"
      sys_root systemctl daemon-reload 2>/dev/null || true ;;
  esac
}

svc_state() {  # one word or a short phrase
  local out pid
  case "$MODE" in
    launchd)
      if ! out="$(launchctl print "gui/$UID_N/$LABEL" 2>/dev/null)"; then printf 'not loaded'; return; fi
      pid="$(printf '%s\n' "$out" | sed -n 's/^[[:space:]]*pid = \([0-9][0-9]*\).*/\1/p' | head -n 1)"
      if [ -n "$pid" ]; then printf 'running (pid %s)' "$pid"; else printf 'loaded, not running'; fi ;;
    user) systemctl --user is-active "$UNIT_NAME" 2>/dev/null || true ;;
    system) systemctl is-active "$UNIT_NAME" 2>/dev/null || true ;;
  esac
}

# bind_free HOST PORT: can a server listen there now?
bind_free() {
  "$NODE" -e '
    const s = require("net").createServer();
    s.once("error", () => process.exit(1));
    s.listen(Number(process.argv[2]), process.argv[1], () => s.close(() => process.exit(0)));' "$1" "$2" 2>/dev/null
}

wait_port_free() {  # HOST PORT
  if dry && [ "$DRY_FAIL" = port ]; then die "Port $2 on $1 is in use by another program (simulated: FLEETLIGHT_DRY_RUN_FAIL=port)."; fi
  dry && { say "[dry-run] skipping the check that port $2 is free"; return 0; }
  for _ in $(seq 1 15); do
    bind_free "$1" "$2" && return 0
    sleep 1
  done
  die "Port $2 on $1 is in use by another program. Free it, or choose another port with --port."
}

# health_status URL: the "status" field of a /api/health answer (empty if none).
health_status() {
  "$NODE" -e '
    fetch(process.argv[1], { signal: AbortSignal.timeout(2000) })
      .then(r => r.json())
      .then(j => process.stdout.write(String(j && j.status)))
      .catch(() => process.exit(1));' "$1" 2>/dev/null || true
}

wait_healthy() {  # URL
  for _ in $(seq 1 "$HEALTH_WAIT_SECONDS"); do
    [ "$(health_status "$1")" = ok ] && return 0
    sleep 1
  done
  return 1
}

# local_url HOST PORT: how to reach a listener from this machine.
local_url() {
  case "$1" in
    '' | 0.0.0.0 | :: | '[::]') printf 'http://127.0.0.1:%s' "$2" ;;
    *:*) printf 'http://[%s]:%s' "$1" "$2" ;;
    *) printf 'http://%s:%s' "$1" "$2" ;;
  esac
}

show_log_tail() {
  say "Last log lines:"
  case "$MODE" in
    launchd) tail -n 25 "$LOG_FILE" 2>/dev/null | sed 's/^/  | /' || true ;;
    user) journalctl --user -u "$UNIT_NAME" -n 25 --no-pager -o cat 2>/dev/null | sed 's/^/  | /' || true ;;
    system) sudo journalctl -u "$UNIT_NAME" -n 25 --no-pager -o cat 2>/dev/null | sed 's/^/  | /' || true ;;
  esac
}

# ---------------------------------------------------------------- password --

# read_new_password: NEW_PW from the terminal (twice, no echo), or one line
# of stdin when stdin is not a terminal.
read_new_password() {
  local again=""
  NEW_PW=""
  if [ -t 0 ]; then
    printf 'Choose the admin password (at least 12 characters, not shown): ' >&2
    IFS= read -rs NEW_PW || true
    printf '\nType it again: ' >&2
    IFS= read -rs again || true
    printf '\n' >&2
    [ "$NEW_PW" = "$again" ] || { NEW_PW=""; again=""; die "The two passwords differ."; }
    again=""
  else
    IFS= read -r NEW_PW || true
    NEW_PW="${NEW_PW%$'\r'}"
  fi
  [ -n "$NEW_PW" ] || die "No admin password given. Type it at the prompt, or pipe it on stdin (printf '%s\n' \"\$PASSWORD\" | ./install.sh dashboard)."
  if [ "${#NEW_PW}" -lt 12 ]; then
    NEW_PW=""
    die "The admin password must be at least 12 characters."
  fi
}

# hash_new_password: PW_HASH from NEW_PW, which goes to the hasher on stdin.
hash_new_password() {
  PW_HASH="$(printf '%s' "$NEW_PW" | "$NODE" "$SCRIPT_DIR/scripts/hash-password.mjs")" || { NEW_PW=""; die "Hashing the password failed."; }
  NEW_PW=""
  case "$PW_HASH" in 'scrypt$'*) ;; *) die "Unexpected output from scripts/hash-password.mjs." ;; esac
}

# --------------------------------------------------------------- dashboard --

DASH_KEYS="HOST PORT DB_PATH PUBLIC_URL ADMIN_PASSWORD_HASH SESSION_SECRET FLEET_SECRET API_KEY"

load_dashboard_env() {
  D_HOST="$(conf_get "$ENV_FILE" HOST || true)"
  D_PORT="$(conf_get "$ENV_FILE" PORT || true)"
  D_DB_PATH="$(conf_get "$ENV_FILE" DB_PATH || true)"
  D_PUBLIC_URL="$(conf_get "$ENV_FILE" PUBLIC_URL || true)"
  S_HASH="$(conf_get "$ENV_FILE" ADMIN_PASSWORD_HASH || true)"
  S_SESSION="$(conf_get "$ENV_FILE" SESSION_SECRET || true)"
  S_FLEET="$(conf_get "$ENV_FILE" FLEET_SECRET || true)"
  S_API="$(conf_get "$ENV_FILE" API_KEY || true)"
  # shellcheck disable=SC2086  # DASH_KEYS is a word list
  D_EXTRA="$(extra_lines "$ENV_FILE" $DASH_KEYS)"
}

save_dashboard_env() {
  local v
  for v in "$D_HOST" "$D_PORT" "$D_DB_PATH" "$D_PUBLIC_URL" "$S_HASH" "$S_SESSION" "$S_FLEET" "$S_API"; do
    check_value "A dashboard setting" "$v"
  done
  {
    say "# Fleetlight dashboard settings and secrets, written by install.sh."
    say "# Private: never commit or share it. The service wrapper loads it; the"
    say "# unit or plist holds no secrets. Re-installs keep these values."
    say "#   ./install.sh reset-password   new admin password (signs everyone out)"
    say "#   ./install.sh rotate-api-key   new API_KEY for /v1 and MCP clients"
    say "# Lines you add for other settings are kept by re-installs."
    env_line HOST "$D_HOST"
    env_line PORT "$D_PORT"
    env_line DB_PATH "$D_DB_PATH"
    [ -z "$D_PUBLIC_URL" ] || env_line PUBLIC_URL "$D_PUBLIC_URL"
    env_line ADMIN_PASSWORD_HASH "$S_HASH"
    env_line SESSION_SECRET "$S_SESSION"
    env_line FLEET_SECRET "$S_FLEET"
    env_line API_KEY "$S_API"
    [ -z "$D_EXTRA" ] || printf '%s\n' "$D_EXTRA"
  } | write_env_file
}

# agent_dashboard_url: the dashboard address to give agents.
agent_dashboard_url() {
  if [ -n "$D_PUBLIC_URL" ]; then printf '%s' "$D_PUBLIC_URL"; return; fi
  case "$D_HOST" in
    0.0.0.0 | :: | '[::]' | '')
      printf 'http://%s:%s' "$("$NODE" -e '
        const os = require("os");
        const a = Object.values(os.networkInterfaces()).flat().find(i => i && i.family === "IPv4" && !i.internal);
        process.stdout.write(a ? a.address : os.hostname());')" "$D_PORT" ;;
    *) local_url "$D_HOST" "$D_PORT" ;;
  esac
}

KEY_PENDING=0

# key_shown: the new API key is on screen; drop the not-shown marker.
key_shown() {
  KEY_PENDING=0
  as_root rm -f "$KEY_MARK"
}

# show_key_on_failure STATUS (EXIT trap): an install that saved a new API key
# and then failed shows the key anyway; a re-run would keep it unseen.
show_key_on_failure() {
  local rc=$1
  if [ "$KEY_PENDING" = 1 ] && [ "$rc" != 0 ]; then
    {
      say ""
      say "The install stopped after saving its settings, with this new API key:"
      say "  API key:   $S_API"
      say "             Shown only now: store it in a password manager. Re-running"
      say "             ./install.sh dashboard keeps it; ./install.sh rotate-api-key replaces it."
    } >&2
    key_shown 2>/dev/null || true
  fi
  exit "$rc"
}

# mcp_name: the MCP server name in $DATA_DIR/brand.json (mcpName), or
# "fleetlight". Only a name the dashboard would accept is used.
mcp_name() {
  local f="$DATA_DIR/brand.json" name=""
  if [ -f "$f" ] && [ ! -L "$f" ]; then
    name="$("$NODE" -e 'try { const n = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).mcpName; if (typeof n === "string" && /^[A-Za-z0-9_-]{1,40}$/.test(n)) process.stdout.write(n); } catch (e) {}' "$f" 2>/dev/null || true)"
  fi
  printf '%s\n' "${name:-fleetlight}"
}

cmd_dashboard() {
  local port="" listen="" public_url="" brand=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --port) port="${2:?--port needs a value}"; shift 2 ;;
      --listen) listen="${2:?--listen needs an address}"; shift 2 ;;
      --public-url) public_url="${2:?--public-url needs a URL}"; shift 2 ;;
      --brand) brand="${2:?--brand needs a file}"; shift 2 ;;
      --system) SYSTEM_GIVEN=1; shift ;;
      -h | --help) usage; exit 0 ;;
      *) die "Unknown option for dashboard: $1 (see ./install.sh --help)." ;;
    esac
  done
  init
  layout_for_install dashboard

  # Settings: flags, else the existing env file, else defaults.
  load_dashboard_env
  [ -z "$port" ] || D_PORT="$port"
  [ -z "$listen" ] || D_HOST="$listen"
  [ -z "$public_url" ] || D_PUBLIC_URL="${public_url%/}"
  [ -n "$D_PORT" ] || D_PORT=$DEFAULT_DASHBOARD_PORT
  [ -n "$D_HOST" ] || D_HOST=127.0.0.1
  [ -n "$D_DB_PATH" ] || D_DB_PATH="$DATA_DIR/fleetlight.db"
  [[ "$D_PORT" =~ $RE_PORT ]] && [ "$D_PORT" -ge 1 ] && [ "$D_PORT" -le 65535 ] || die "--port must be 1-65535."
  [[ "$D_HOST" =~ $RE_IP ]] || die "--listen must be an IP address, such as 127.0.0.1 or 0.0.0.0."
  [ -z "$D_PUBLIC_URL" ] || [[ "$D_PUBLIC_URL" =~ $RE_URL ]] || die "--public-url must be an http(s) URL."
  if [ -n "$brand" ]; then
    [ -f "$brand" ] || die "--brand: no such file: $brand"
    "$NODE" -e 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))' "$brand" 2>/dev/null \
      || die "--brand: $brand is not valid JSON."
  fi

  # No service yet: check the port before asking for or saving anything, so
  # a busy port costs nothing. (Checked again once the old service is down.)
  [ -e "$UNIT_FILE" ] || wait_port_free "$D_HOST" "$D_PORT"

  # Ask for the password before the long build, and only on a first install.
  local first_key=0
  if [ -z "$S_HASH" ]; then
    read_new_password
    hash_new_password
    S_HASH="$PW_HASH"
  fi
  [ -n "$S_SESSION" ] || S_SESSION="$(gen_secret)"
  [ -n "$S_FLEET" ] || S_FLEET="$(gen_secret)"
  if [ -z "$S_API" ]; then
    S_API="$(gen_secret)"
    first_key=1
  elif [ -e "$KEY_MARK" ]; then
    first_key=1
    info "An earlier install saved an API key without showing it; it is shown at the end."
  fi

  info "Installing the Fleetlight dashboard $VERSION ($(mode_label))"
  build_dashboard
  prepare_dirs
  stage_release
  if [ "$first_key" = 1 ]; then
    # The marker first: whatever happens next, a later run knows the saved
    # key was never shown. On a failure from here on, the trap shows it.
    : | put_file "$KEY_MARK" 600
    KEY_PENDING=1
    trap 'show_key_on_failure $?' EXIT
  fi
  save_dashboard_env
  if dry && [ "$DRY_FAIL" = crash ]; then kill -9 $$; fi
  if [ -n "$brand" ]; then
    # As the invoking user, who owns the data directory (with --system too):
    # never through sudo into a directory the service user can write to.
    put_user_file "$DATA_DIR/brand.json" 644 < "$brand"
  fi

  check_user_manager
  svc_stop
  wait_port_free "$D_HOST" "$D_PORT"
  activate_release
  write_wrapper
  write_unit
  svc_start

  local url
  url="$(local_url "$D_HOST" "$D_PORT")"
  if dry; then
    [ "$DRY_FAIL" != health ] || die "The dashboard did not report healthy within ${HEALTH_WAIT_SECONDS}s (simulated: FLEETLIGHT_DRY_RUN_FAIL=health)."
    say "[dry-run] would wait for $url/api/health to report status ok"
  elif wait_healthy "$url/api/health"; then
    info "The dashboard answers at $url (health: ok)."
  else
    show_log_tail
    die "The dashboard did not report healthy within ${HEALTH_WAIT_SECONDS}s. Logs: $(log_hint)"
  fi

  say ""
  say "Fleetlight dashboard $VERSION is installed."
  say "  Open:      ${D_PUBLIC_URL:-$url}  (sign in with the admin password)"
  if [ "$first_key" = 1 ]; then
    say "  API key:   $S_API"
    say "             Shown only this once: store it in a password manager. It authorizes"
    say "             /v1 (the model gateway) and /api/mcp. Replace it: ./install.sh rotate-api-key"
    key_shown
  else
    say "  API key:   unchanged (shown at the first install; ./install.sh rotate-api-key makes a new one)"
  fi
  say "  MCP:       claude mcp add --transport http $(mcp_name) ${D_PUBLIC_URL:-$url}/api/mcp --header \"Authorization: Bearer <API_KEY>\""
  say "  Add a machine: run ./install.sh print-agent-token <machine-id> here; it prints"
  say "             the ./install.sh agent ... command to run on that machine."
  case "$D_HOST" in
    127.* | ::1)
      say "  Note:      it listens on this machine only. For agents on other machines, re-run"
      say "             with --listen 0.0.0.0 and reach it over a VPN or a TLS proxy." ;;
  esac
  say "  Settings:  $ENV_FILE"
  say "  Database:  $D_DB_PATH"
  say "  Logs:      $(log_hint)"
}

# ------------------------------------------------------------------- agent --

AGENT_KEYS="DASHBOARD_URL MACHINE_ID MACHINE_NAME MACHINE_SITE AGENT_TOKEN AGENT_PORT AGENT_BIND_HOST AGENT_VERSION FLEETLIGHT_AGENT_CONFIG AGENT_PID_FILE"

read_token_input() {  # sets A_TOKEN from the terminal or stdin
  if [ -t 0 ]; then
    printf 'Agent token (from ./install.sh print-agent-token on the dashboard host; not shown): ' >&2
    IFS= read -rs A_TOKEN || true
    printf '\n' >&2
  else
    IFS= read -r A_TOKEN || true
    A_TOKEN="${A_TOKEN%$'\r'}"
  fi
}

# agent_log_since: what the agent logged since this install started it.
agent_log_since() {
  case "$MODE" in
    launchd) tail -c "+$((LOG_OFFSET + 1))" "$LOG_FILE" 2>/dev/null || true ;;
    user) journalctl --user -u "$UNIT_NAME" --since "@$START_EPOCH" --no-pager -o cat 2>/dev/null || true ;;
    system) sudo journalctl -u "$UNIT_NAME" --since "@$START_EPOCH" --no-pager -o cat 2>/dev/null || true ;;
  esac
}

# check_enrollment: did the dashboard accept this agent? The agent logs the
# answer to its registration (index.ts); read it from the log.
check_enrollment() {
  local text=""
  for _ in $(seq 1 "$ENROLL_WAIT_SECONDS"); do
    text="$(agent_log_since)"
    case "$text" in
      *"Registered with dashboard"*)
        info "Enrolled: the dashboard at $A_URL accepted this agent as $A_ID."
        return 0 ;;
      *"token rejected by dashboard"*)
        say "Token rejected: the dashboard at $A_URL answered 401. The token must be the output of"
        say "  ./install.sh print-agent-token $A_ID   on the dashboard host, for this exact id."
        say "  Fix it with: ./install.sh agent --token -   (paste the token on stdin)"
        return 1 ;;
      *"Dashboard rejected registration (403)"*)
        say "Blocked: the dashboard has $A_ID on its block list (403). Unblock it in the dashboard."
        return 1 ;;
    esac
    sleep 1
  done
  case "$text" in
    *"Could not reach dashboard"*) warn "The agent cannot reach $A_URL yet; it retries every 30 s. Check the address and the firewall." ;;
    *) warn "No answer from the dashboard yet; the agent keeps retrying." ;;
  esac
  say "  Follow it with: $(log_hint)"
  return 0
}

cmd_agent() {
  local url="" id="" token="" token_given=0 name="" site="" port="" bind=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --dashboard) url="${2:?--dashboard needs a URL}"; shift 2 ;;
      --id) id="${2:?--id needs a machine id}"; shift 2 ;;
      --token) token="${2:?--token needs a value (or - to read stdin)}"; token_given=1; shift 2 ;;
      --name) name="${2:?--name needs a value}"; shift 2 ;;
      --site) site="${2:?--site needs a value}"; shift 2 ;;
      --port) port="${2:?--port needs a value}"; shift 2 ;;
      --bind) bind="${2:?--bind needs an address}"; shift 2 ;;
      --system) SYSTEM_GIVEN=1; shift ;;
      -h | --help) usage; exit 0 ;;
      *) die "Unknown option for agent: $1 (see ./install.sh --help)." ;;
    esac
  done
  init
  layout_for_install agent

  # Settings: flags, else the existing env file (an update), else defaults.
  A_URL="$(conf_get "$ENV_FILE" DASHBOARD_URL || true)"
  A_ID="$(conf_get "$ENV_FILE" MACHINE_ID || true)"
  A_TOKEN="$(conf_get "$ENV_FILE" AGENT_TOKEN || true)"
  A_NAME="$(conf_get "$ENV_FILE" MACHINE_NAME || true)"
  A_SITE="$(conf_get "$ENV_FILE" MACHINE_SITE || true)"
  A_PORT="$(conf_get "$ENV_FILE" AGENT_PORT || true)"
  A_BIND="$(conf_get "$ENV_FILE" AGENT_BIND_HOST || true)"
  # shellcheck disable=SC2086  # AGENT_KEYS is a word list
  A_EXTRA="$(extra_lines "$ENV_FILE" $AGENT_KEYS)"
  [ -z "$url" ] || A_URL="$url"
  [ -z "$id" ] || A_ID="$id"
  [ -z "$name" ] || A_NAME="$name"
  [ -z "$site" ] || A_SITE="$site"
  [ -z "$port" ] || A_PORT="$port"
  [ -z "$bind" ] || A_BIND="$bind"
  [ -n "$A_PORT" ] || A_PORT=$DEFAULT_AGENT_PORT
  [ -n "$A_BIND" ] || A_BIND=0.0.0.0

  while [ "${A_URL%/}" != "$A_URL" ]; do A_URL="${A_URL%/}"; done
  [ -n "$A_URL" ] || die "--dashboard URL is required (the address this machine uses to reach the dashboard)."
  [[ "$A_URL" =~ $RE_URL ]] || die "--dashboard must be an http(s) URL, such as http://192.0.2.10:3030."
  [ -n "$A_ID" ] || die "--id is required: the machine id you passed to print-agent-token."
  [[ "$A_ID" =~ $RE_MACHINE_ID ]] || die "--id must be 1-64 letters, digits, . _ - (starting with a letter or digit)."
  [ -z "$A_SITE" ] || [[ "$A_SITE" =~ $RE_SITE ]] || die "--site must be 1-32 letters, digits, spaces, . _ -."
  [ -z "$A_NAME" ] || check_value "--name" "$A_NAME"
  [[ "$A_PORT" =~ $RE_PORT ]] && [ "$A_PORT" -ge 1 ] && [ "$A_PORT" -le 65535 ] || die "--port must be 1-65535."
  [[ "$A_BIND" =~ $RE_IP ]] || die "--bind must be an IP address, such as 0.0.0.0 or 100.64.0.5."

  # The token last: it may be read from stdin.
  if [ "$token_given" = 1 ] && [ "$token" != - ]; then
    A_TOKEN="$token"
  elif [ "$token_given" = 1 ] || [ -z "$A_TOKEN" ]; then
    read_token_input
  fi
  token=""
  [ -n "$A_TOKEN" ] || die "No agent token given. Get it on the dashboard host: ./install.sh print-agent-token $A_ID"
  [[ "$A_TOKEN" =~ $RE_TOKEN ]] || die "The agent token has characters a token from print-agent-token never has (it is base64url)."
  [ "${#A_TOKEN}" -ge 32 ] || die "The agent token is ${#A_TOKEN} characters; it must be at least 32. Use the one print-agent-token prints (43 characters)."
  [ "${#A_TOKEN}" = 43 ] || warn "The agent token is ${#A_TOKEN} characters; print-agent-token prints 43. Check that it was pasted whole."

  if dry; then
    say "[dry-run] skipping the reachability check of $A_URL/api/health"
  elif [ "$(health_status "$A_URL/api/health")" = ok ]; then
    info "The dashboard at $A_URL answers (health: ok)."
  else
    warn "No healthy answer from $A_URL/api/health from this machine. Installing anyway: the agent retries until it can reach it."
  fi

  info "Installing the Fleetlight agent $VERSION ($(mode_label))"
  build_agent
  prepare_dirs
  stage_release
  local v
  for v in "$A_URL" "$A_ID" "$A_TOKEN" "$A_NAME" "$A_SITE" "$A_PORT" "$A_BIND"; do check_value "An agent setting" "$v"; done
  {
    say "# Fleetlight agent settings, written by install.sh. Private: AGENT_TOKEN"
    say "# lets this machine report to the dashboard. The service wrapper loads it;"
    say "# the unit or plist holds no secrets. Re-installs keep these values, and"
    say "# lines you add for other settings."
    say "# Incident playbook settings go in FLEETLIGHT_AGENT_CONFIG (JSON)."
    env_line DASHBOARD_URL "$A_URL"
    env_line MACHINE_ID "$A_ID"
    [ -z "$A_NAME" ] || env_line MACHINE_NAME "$A_NAME"
    [ -z "$A_SITE" ] || env_line MACHINE_SITE "$A_SITE"
    env_line AGENT_TOKEN "$A_TOKEN"
    env_line AGENT_PORT "$A_PORT"
    env_line AGENT_BIND_HOST "$A_BIND"
    env_line AGENT_VERSION "$VERSION"
    env_line FLEETLIGHT_AGENT_CONFIG "$CONF_DIR/agent.json"
    env_line AGENT_PID_FILE "$DATA_DIR/agent.pid"
    [ -z "$A_EXTRA" ] || printf '%s\n' "$A_EXTRA"
  } | write_env_file

  check_user_manager
  svc_stop
  wait_port_free "$A_BIND" "$A_PORT"
  activate_release
  write_wrapper
  write_unit
  LOG_OFFSET=0
  if [ -n "$LOG_FILE" ] && [ -f "$LOG_FILE" ]; then LOG_OFFSET="$(wc -c < "$LOG_FILE" | tr -d ' ')"; fi
  START_EPOCH="$(date +%s)"
  svc_start

  local url enrolled=0
  url="$(local_url "$A_BIND" "$A_PORT")"
  if dry; then
    say "[dry-run] would wait for $url/api/health to report status ok, then read the agent log for the dashboard's answer"
  else
    if wait_healthy "$url/api/health"; then
      info "The agent answers at $url (health: ok)."
    else
      show_log_tail
      die "The agent did not report healthy within ${HEALTH_WAIT_SECONDS}s. Logs: $(log_hint)"
    fi
    check_enrollment || enrolled=1
  fi

  say ""
  say "Fleetlight agent $VERSION is installed as $A_ID, reporting to $A_URL."
  say "  Listens:   $A_BIND:$A_PORT (the dashboard must reach it there)"
  say "  Settings:  $ENV_FILE"
  say "  Incidents: $CONF_DIR/agent.json (optional; observe-only without it)"
  say "  Logs:      $(log_hint)"
  [ "$enrolled" = 0 ] || exit 1
}

# ---------------------------------------------------------- other commands --

cmd_status() {
  local any_bad=0 role db
  while [ $# -gt 0 ]; do
    case "$1" in
      --system) SYSTEM_GIVEN=1; shift ;;
      *) die "Unknown option for status: $1" ;;
    esac
  done
  init
  for role in dashboard agent; do
    if ! locate "$role"; then
      say "$role: not installed"
      continue
    fi
    if [ ! -e "$UNIT_FILE" ] && [ ! -e "$CODE_DIR" ]; then
      say "$role: not installed (settings kept in $ENV_FILE)"
      continue
    fi
    say "$role: installed ($(mode_label)), release $(readlink "$CODE_DIR/current" 2>/dev/null | sed 's|^releases/||' || echo '?')"
    local host port url
    if [ "$role" = dashboard ]; then
      host="$(conf_get "$ENV_FILE" HOST || echo 127.0.0.1)"
      port="$(conf_get "$ENV_FILE" PORT || echo "$DEFAULT_DASHBOARD_PORT")"
    else
      host="$(conf_get "$ENV_FILE" AGENT_BIND_HOST || echo 0.0.0.0)"
      port="$(conf_get "$ENV_FILE" AGENT_PORT || echo "$DEFAULT_AGENT_PORT")"
    fi
    url="$(local_url "$host" "$port")/api/health"
    if dry; then
      say "  service:  [dry run: not queried]"
      say "  health:   [dry run: not checked] $url"
    else
      local state health
      state="$(svc_state)"
      health="$(health_status "$url")"
      say "  service:  ${state:-unknown}"
      say "  health:   ${health:-no answer} ($url)"
      [ "$health" = ok ] || any_bad=1
    fi
    say "  unit:     $UNIT_FILE"
    say "  settings: $ENV_FILE"
    if [ "$role" = dashboard ]; then
      db="$(conf_get "$ENV_FILE" DB_PATH || true)"
      say "  database: ${db:-?}"
    fi
    say "  logs:     $(log_hint)"
  done
  return "$any_bad"
}

# remove_role: the service, the code and the wrapper. PURGE=1: also the
# settings, the data and the logs of this role.
remove_role() {
  local db="" f
  [ "$ROLE" = dashboard ] && db="$(conf_get "$ENV_FILE" DB_PATH || true)"
  info "Removing the $ROLE ($(mode_label))"
  svc_remove
  as_root rm -f "$WRAPPER"
  as_root rm -rf -- "${CODE_DIR:?}"
  if [ "$PURGE" = 1 ]; then
    as_root rm -f "$ENV_FILE" "$KEY_MARK"
    if [ "$ROLE" = dashboard ]; then
      [ -n "$db" ] || db="$DATA_DIR/fleetlight.db"
      if path_has_dotdot "$db"; then
        say "Kept $db: DB_PATH has a .. component. Delete it yourself if you want it gone."
      else
        case "$db" in
          "$DATA_DIR"/*) as_root rm -f "$db" "$db-wal" "$db-shm" "$db-journal" ;;
          *) say "Kept $db: it is outside $DATA_DIR. Delete it yourself if you want it gone." ;;
        esac
      fi
      as_root rm -f "$DATA_DIR/brand.json"
    else
      as_root rm -f "$CONF_DIR/agent.json" "$DATA_DIR/agent.pid"
    fi
    [ -z "$LOG_FILE" ] || rm -f "$LOG_FILE"
  else
    say "Kept the settings ($ENV_FILE) and the data ($DATA_DIR). Remove them too with: ./install.sh uninstall $ROLE --purge"
  fi
}

# rmdir_quiet DIR...: remove the directories that are empty.
rmdir_quiet() {
  local d
  for d in "$@"; do
    [ -n "$d" ] && [ -d "$d" ] || continue
    as_root rmdir "$d" 2>/dev/null || true
  done
}

cmd_uninstall() {
  local roles="dashboard agent" role found=0
  PURGE=0
  while [ $# -gt 0 ]; do
    case "$1" in
      dashboard | agent) roles=$1; shift ;;
      --purge) PURGE=1; shift ;;
      --system) SYSTEM_GIVEN=1; shift ;;
      *) die "Unknown option for uninstall: $1" ;;
    esac
  done
  init
  for role in $roles; do
    if locate "$role"; then
      found=1
      remove_role
      rmdir_quiet "$BIN_DIR" "$DATA_DIR" "$CONF_DIR" "$LOG_DIR" "$PREFIX"
      [ "$PURGE" = 0 ] || [ ! -d "$DATA_DIR" ] || say "Kept $DATA_DIR: it holds other files."
    else
      say "$role: not installed"
    fi
  done
  [ "$found" = 1 ] && info "Uninstalled."
  return 0
}

require_dashboard() {
  locate dashboard && [ -e "$ENV_FILE" ] || die "No dashboard install found (no dashboard.env). Run ./install.sh dashboard first."
  load_dashboard_env
  [ -n "$S_FLEET" ] && [ -n "$S_API" ] && [ -n "$S_SESSION" ] || die "$ENV_FILE is missing secrets. Re-run ./install.sh dashboard to fill them in."
}

restart_dashboard() {
  if [ ! -e "$UNIT_FILE" ]; then
    say "The dashboard service is not installed; the new value applies when it next starts."
    return 0
  fi
  check_user_manager
  svc_restart
  local url
  url="$(local_url "$D_HOST" "$D_PORT")"
  if dry; then
    say "[dry-run] would wait for $url/api/health to report status ok"
  elif ! wait_healthy "$url/api/health"; then
    show_log_tail
    die "The dashboard did not come back healthy. Logs: $(log_hint)"
  fi
}

cmd_reset_password() {
  while [ $# -gt 0 ]; do
    case "$1" in
      --system) SYSTEM_GIVEN=1; shift ;;
      *) die "Unknown option for reset-password: $1" ;;
    esac
  done
  init
  require_dashboard
  read_new_password
  hash_new_password
  S_HASH="$PW_HASH"
  # A new session key signs everyone out, the old password's sessions included.
  S_SESSION="$(gen_secret)"
  save_dashboard_env
  restart_dashboard
  info "Admin password changed. Every session was signed out."
}

cmd_rotate_api_key() {
  while [ $# -gt 0 ]; do
    case "$1" in
      --system) SYSTEM_GIVEN=1; shift ;;
      *) die "Unknown option for rotate-api-key: $1" ;;
    esac
  done
  init
  require_dashboard
  S_API="$(gen_secret)"
  save_dashboard_env
  restart_dashboard
  say "New API key (shown only this once; the old one no longer works):"
  say "  $S_API"
  key_shown
  say "Update every client that used the old key: MCP clients and /v1 gateway users."
}

cmd_print_agent_token() {
  local id="" dash_url=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --dashboard) dash_url="${2:?--dashboard needs a URL}"; shift 2 ;;
      --system) SYSTEM_GIVEN=1; shift ;;
      -*) die "Unknown option for print-agent-token: $1" ;;
      *) [ -z "$id" ] || die "Give one machine id."; id=$1; shift ;;
    esac
  done
  [ -n "$id" ] || die "Usage: ./install.sh print-agent-token <machine-id> [--dashboard URL]"
  [[ "$id" =~ $RE_MACHINE_ID ]] || die "The machine id must be 1-64 letters, digits, . _ - (starting with a letter or digit)."
  init
  require_dashboard
  [ -n "$dash_url" ] || dash_url="$(agent_dashboard_url)"
  dash_url="${dash_url%/}"
  [[ "$dash_url" =~ $RE_URL ]] || die "--dashboard must be an http(s) URL."
  local token
  # FLEET_SECRET stays in the env file: the script reads it from there.
  token="$("$NODE" "$SCRIPT_DIR/scripts/print-agent-token.mjs" "$id" --env-file "$ENV_FILE")" \
    || die "Could not compute the token (can you read $ENV_FILE?)."
  say "Agent token for $id. Keep it private: it lets a machine report as $id."
  say ""
  say "On $id, from a checkout of this repository, run:"
  say ""
  say "  ./install.sh agent --dashboard '$dash_url' --id '$id' --token '$token'"
  say ""
  say "That line lands in the shell history. To keep the token out of it, run the"
  say "command without the --token part and paste the token when asked."
  case "$dash_url" in
    http://127.* | http://localhost* | 'http://[::1]'*)
      say "Note: $dash_url only works for an agent on this same machine. For other machines,"
      say "pass --dashboard with an address they can reach, or re-install the dashboard with --listen 0.0.0.0." ;;
  esac
}

# -------------------------------------------------------------------- main --

SYSTEM_GIVEN=0
SYSTEM=0
MODE=""

# check_hooks: an unexpected FLEETLIGHT_DRY_RUN value (such as "true") must
# not quietly mean a real install.
check_hooks() {
  case "$DRY_RUN" in
    0 | 1) ;;
    *) die "FLEETLIGHT_DRY_RUN must be 1 (dry run) or 0/unset (real install), not '$DRY_RUN'." ;;
  esac
  case "$DRY_FAIL" in
    '') ;;
    port | health | crash) dry || die "FLEETLIGHT_DRY_RUN_FAIL only works with FLEETLIGHT_DRY_RUN=1 (tests)." ;;
    *) die "FLEETLIGHT_DRY_RUN_FAIL must be port, health or crash." ;;
  esac
}

main() {
  check_hooks
  [ $# -ge 1 ] || { usage; exit 1; }
  local cmd=$1
  shift
  case "$cmd" in
    dashboard) cmd_dashboard "$@" ;;
    agent) cmd_agent "$@" ;;
    status) cmd_status "$@" ;;
    uninstall) cmd_uninstall "$@" ;;
    reset-password) cmd_reset_password "$@" ;;
    rotate-api-key) cmd_rotate_api_key "$@" ;;
    print-agent-token) cmd_print_agent_token "$@" ;;
    -h | --help | help) usage ;;
    *) usage >&2; die "Unknown command: $cmd" ;;
  esac
}

main "$@"
