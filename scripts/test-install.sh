#!/usr/bin/env bash
# Tests for install.sh. Pure bash; runs on macOS (including its bash 3.2) and
# on Linux:
#
#   bash scripts/test-install.sh
#
# Nothing is installed for real. Every case runs install.sh in a throwaway
# sandbox with:
#
#   HOME=<sandbox>/home             every per-user path lands under it
#   FLEETLIGHT_DRY_RUN=1            install.sh prints launchctl, systemctl,
#                                   loginctl, journalctl and sudo commands
#                                   instead of running them, and skips the port
#                                   check and the health checks (nothing runs)
#   FLEETLIGHT_FAKE_BUILD_DIR=...   skip `pnpm install`, `pnpm build` and the
#                                   agent bundle: copy a tiny fake standalone
#                                   tree and agent.mjs instead (dry run only)
#   FLEETLIGHT_OS=darwin|linux      which layout to use (dry run only), so the
#                                   macOS and Linux layouts are both tested on
#                                   either OS
#   FLEETLIGHT_SYSROOT=<sandbox>/root   stands in for / with --system (dry run only)
#   FLEETLIGHT_DRY_RUN_FAIL=...     (some cases) simulate a busy port, a failed
#                                   health check or a crash (dry run only)
#
# TEST_ONLY=<regex> runs only the cases whose name matches.
#
# and a PATH whose launchctl, systemctl, loginctl, journalctl, sudo and pnpm
# are traps: if install.sh runs one, the call is recorded and the case fails.
# `node` on that PATH is a shim that records each call's argv and environment
# before running the real node, for the password test.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
INSTALL="$ROOT/install.sh"
REAL_NODE="$(command -v node || true)"
[ -n "$REAL_NODE" ] || { echo "test-install: node is required" >&2; exit 1; }
BASE_PATH="$PATH"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/fleetlight-install-test.XXXXXX")"
WORK="$(cd "$WORK" && pwd -P)"
SAMPLER_PID=""

cleanup() {
  if [ -n "$SAMPLER_PID" ]; then kill "$SAMPLER_PID" 2>/dev/null; wait "$SAMPLER_PID" 2>/dev/null; fi
  rm -rf "$WORK"
}
trap cleanup EXIT

case "$(uname -s)" in
  Darwin) file_mode() { stat -f %Lp "$1"; } ;;
  *) file_mode() { stat -c %a "$1"; } ;;
esac

# ---------------------------------------------------------------- sandbox --

# new_sandbox OS: a fresh HOME, sysroot, fake build and trap PATH in $SB.
new_sandbox() {
  OS=$1
  SB="$WORK/case$CASE_NO-$OS"
  mkdir -p "$SB/home" "$SB/root" "$SB/bin" "$SB/build/standalone/packages/dashboard/.next"
  : > "$SB/trap.log"
  : > "$SB/node.log"

  # The fake build: just enough files to look like the real thing.
  printf '%s\n' "// fake front server" > "$SB/build/standalone/packages/dashboard/server.mjs"
  printf '%s\n' "// fake body caps" > "$SB/build/standalone/packages/dashboard/bodyCaps.mjs"
  printf '%s\n' '{"name":"fake"}' > "$SB/build/standalone/packages/dashboard/package.json"
  printf '%s\n' "// fake agent bundle" > "$SB/build/agent.mjs"

  local t
  for t in launchctl systemctl loginctl journalctl sudo pnpm corepack; do
    cat > "$SB/bin/$t" <<EOF
#!/bin/sh
echo "$t \$*" >> "$SB/trap.log"
echo "TRAP: install.sh ran $t during a dry run" >&2
exit 97
EOF
    chmod +x "$SB/bin/$t"
  done

  cat > "$SB/bin/node" <<EOF
#!/bin/sh
{ printf 'ARGV:'; for a in "\$@"; do printf ' [%s]' "\$a"; done; printf '\n'; env | sed 's/^/ENV: /'; } >> "$SB/node.log"
exec "$REAL_NODE" "\$@"
EOF
  chmod +x "$SB/bin/node"

  H="$SB/home"
  case "$OS" in
    darwin)
      PREFIX="$H/Library/Application Support/Fleetlight"
      CONF="$PREFIX"; DATA="$PREFIX/data"
      UNIT_DASH="$H/Library/LaunchAgents/dev.fleetlight.dashboard.plist"
      UNIT_AGENT="$H/Library/LaunchAgents/dev.fleetlight.agent.plist"
      LOGS="$H/Library/Logs/Fleetlight" ;;
    linux)
      PREFIX="$H/.local/share/fleetlight"
      CONF="$H/.config/fleetlight"; DATA="$PREFIX/data"
      UNIT_DASH="$H/.config/systemd/user/fleetlight-dashboard.service"
      UNIT_AGENT="$H/.config/systemd/user/fleetlight-agent.service"
      LOGS="" ;;
    linux-system)
      PREFIX="$SB/root/opt/fleetlight"
      CONF="$SB/root/etc/fleetlight"; DATA="$SB/root/var/lib/fleetlight"
      UNIT_DASH="$SB/root/etc/systemd/system/fleetlight-dashboard.service"
      UNIT_AGENT="$SB/root/etc/systemd/system/fleetlight-agent.service"
      LOGS="" ;;
  esac
  ENV_DASH="$CONF/dashboard.env"
  ENV_AGENT="$CONF/agent.env"
}

# inst ARGS...: run install.sh in the sandbox (stdin passes through).
inst() {
  local os=$OS
  [ "$os" = linux-system ] && os=linux
  env -u XDG_CONFIG_HOME -u XDG_DATA_HOME -u XDG_RUNTIME_DIR \
    -u ADMIN_PASSWORD_HASH -u SESSION_SECRET -u FLEET_SECRET -u API_KEY -u DB_PATH \
    HOME="$SB/home" PATH="$SB/bin:$BASE_PATH" \
    FLEETLIGHT_DRY_RUN="${T_DRY_RUN-1}" FLEETLIGHT_OS="$os" FLEETLIGHT_SYSROOT="${T_SYSROOT-$SB/root}" \
    FLEETLIGHT_FAKE_BUILD_DIR="$SB/build" FLEETLIGHT_DRY_RUN_FAIL="${T_FAIL-}" \
    bash "$INSTALL" "$@"
}

# install_dashboard [ARGS...]: first install with $PW on stdin; output in $SB/out.
install_dashboard() {
  printf '%s\n' "$PW" | inst dashboard "$@" > "$SB/out" 2>&1
}

new_password() { PW="Tr0ub4dor-$RANDOM$RANDOM-staple-$$"; }

# ------------------------------------------------------------- assertions --

fail() { echo "      $*" >&2; return 1; }
show_out() { [ -f "$SB/out" ] && sed 's/^/      | /' "$SB/out" >&2; return 0; }
assert_ok() { [ "$1" = 0 ] || { show_out; fail "install.sh exited $1, wanted 0"; }; }
assert_file() { [ -f "$1" ] || fail "missing file: $1"; }
assert_dir() { [ -d "$1" ] || fail "missing dir: $1"; }
assert_gone() { [ ! -e "$1" ] && [ ! -L "$1" ] || fail "should not exist: $1"; }
assert_mode() {
  local m; m="$(file_mode "$1")" || return 1
  [ "$m" = "$2" ] || fail "mode of $1 is $m, wanted $2"
}
assert_contains() { grep -qF -- "$2" "$1" || fail "$1 does not contain: $2"; }
assert_lacks() { ! grep -qF -- "$2" "$1" || fail "$1 must not contain: ${3:-$2}"; }
no_traps() { [ ! -s "$SB/trap.log" ] || fail "dry run ran a trapped command: $(cat "$SB/trap.log")"; }

# env_val FILE KEY: the value of KEY in an env file written by install.sh.
env_val() {
  local line
  line="$(grep -E "^$2=" "$1" | tail -n 1)" || return 1
  line="${line#*=}"; line="${line#\'}"; line="${line%\'}"
  printf '%s' "$line"
}

count_in() { grep -oF -- "$2" "$1" | wc -l | tr -d ' '; }

# hash_matches HASH: does the scrypt hash verify $PW? (password via stdin)
hash_matches() {
  printf '%s' "$PW" | "$REAL_NODE" -e '
    const { scryptSync, timingSafeEqual } = require("crypto");
    const [, n, r, p, salt, key] = process.argv[1].split("$");
    let pw = ""; process.stdin.on("data", d => pw += d).on("end", () => {
      const want = Buffer.from(key, "base64url");
      const got = scryptSync(pw, Buffer.from(salt, "base64url"), want.length, { N: +n, r: +r, p: +p, maxmem: 64 * 1024 * 1024 });
      process.exit(timingSafeEqual(want, got) ? 0 : 1);
    });' "$1"
}

SECRET_KEYS="ADMIN_PASSWORD_HASH SESSION_SECRET FLEET_SECRET API_KEY"

secrets_of() {  # FILE -> "KEY=value" lines for the four secrets
  local k
  for k in $SECRET_KEYS; do printf '%s=%s\n' "$k" "$(env_val "$1" "$k")"; done
}

# ------------------------------------------------------------------ cases --

test_first_install() {
  new_password
  install_dashboard; assert_ok $? || return 1
  no_traps || return 1

  assert_file "$ENV_DASH" || return 1
  assert_mode "$ENV_DASH" 600 || return 1
  local k v
  for k in SESSION_SECRET FLEET_SECRET API_KEY; do
    v="$(env_val "$ENV_DASH" "$k")"
    [ "${#v}" -ge 43 ] || fail "$k is ${#v} characters, wanted >= 43" || return 1
    case "$v" in *[!A-Za-z0-9_-]*) fail "$k is not base64url"; return 1 ;; esac
  done
  [ "$(env_val "$ENV_DASH" SESSION_SECRET)" != "$(env_val "$ENV_DASH" FLEET_SECRET)" ] || fail "secrets are not distinct" || return 1
  v="$(env_val "$ENV_DASH" ADMIN_PASSWORD_HASH)"
  # shellcheck disable=SC2016  # a literal prefix, not an expansion
  case "$v" in 'scrypt$32768$8$1$'*) ;; *) fail "ADMIN_PASSWORD_HASH is not an scrypt hash: $v"; return 1 ;; esac
  hash_matches "$v" || fail "ADMIN_PASSWORD_HASH does not verify the password" || return 1
  [ "$(env_val "$ENV_DASH" DB_PATH)" = "$DATA/fleetlight.db" ] || fail "DB_PATH is $(env_val "$ENV_DASH" DB_PATH)" || return 1
  [ "$(env_val "$ENV_DASH" HOST)" = 127.0.0.1 ] || fail "HOST should default to 127.0.0.1" || return 1
  [ "$(env_val "$ENV_DASH" PORT)" = 3030 ] || fail "PORT should default to 3030" || return 1
  assert_dir "$DATA" || return 1

  # Code: a release dir with `current` pointing at it; a wrapper; a unit.
  assert_file "$PREFIX/dashboard/current/packages/dashboard/server.mjs" || return 1
  local wrapper="$PREFIX/bin/fleetlight-dashboard"
  assert_file "$wrapper" || return 1
  [ -x "$wrapper" ] || fail "wrapper is not executable" || return 1
  assert_contains "$wrapper" "$("$REAL_NODE" -p process.execPath)" || return 1
  assert_contains "$wrapper" "$ENV_DASH" || return 1
  assert_contains "$wrapper" "$PREFIX/dashboard/current/packages/dashboard/server.mjs" || return 1
  assert_contains "$wrapper" 'set -a' || return 1
  assert_file "$UNIT_DASH" || return 1
  assert_contains "$UNIT_DASH" "$wrapper" || return 1

  # Unit, plist and wrapper carry paths only, never a secret.
  local f
  for f in "$UNIT_DASH" "$wrapper"; do
    for k in $SECRET_KEYS; do assert_lacks "$f" "$(env_val "$ENV_DASH" "$k")" "the $k value" || return 1; done
  done

  # The API key is printed exactly once; the other secrets never.
  [ "$(count_in "$SB/out" "$(env_val "$ENV_DASH" API_KEY)")" = 1 ] || fail "API key should be printed exactly once" || return 1
  for k in ADMIN_PASSWORD_HASH SESSION_SECRET FLEET_SECRET; do
    assert_lacks "$SB/out" "$(env_val "$ENV_DASH" "$k")" "the $k value" || return 1
  done
  assert_contains "$SB/out" "http://127.0.0.1:3030" || return 1
  assert_contains "$SB/out" "print-agent-token" || return 1
  assert_contains "$SB/out" "claude mcp add --transport http fleetlight http://127.0.0.1:3030/api/mcp" || return 1
}

test_reinstall_keeps_secrets() {
  new_password
  install_dashboard; assert_ok $? || return 1
  secrets_of "$ENV_DASH" > "$SB/before"
  echo "SLACK_EXTRA_SETTING='kept'" >> "$ENV_DASH"

  # No password on stdin this time: it must not ask for one.
  inst dashboard --port 3999 < /dev/null > "$SB/out" 2>&1; assert_ok $? || return 1
  no_traps || return 1
  secrets_of "$ENV_DASH" > "$SB/after"
  cmp -s "$SB/before" "$SB/after" || fail "secrets changed on re-install" || return 1
  assert_mode "$ENV_DASH" 600 || return 1
  [ "$(env_val "$ENV_DASH" PORT)" = 3999 ] || fail "--port was not applied on re-install" || return 1
  assert_contains "$ENV_DASH" "SLACK_EXTRA_SETTING='kept'" || return 1
  assert_lacks "$SB/out" "$(env_val "$ENV_DASH" API_KEY)" "the API key (printed only at first install)" || return 1

  # Two releases now; `current` points at the newer one.
  local n; n="$(find "$PREFIX/dashboard/releases" -mindepth 1 -maxdepth 1 -type d | wc -l | tr -d ' ')"
  [ "$n" = 2 ] || fail "wanted 2 releases kept, found $n" || return 1
}

test_uninstall_keeps_data() {
  new_password
  install_dashboard; assert_ok $? || return 1
  echo "fake db" > "$DATA/fleetlight.db"
  inst uninstall > "$SB/out" 2>&1; assert_ok $? || return 1
  no_traps || return 1
  assert_gone "$UNIT_DASH" || return 1
  assert_gone "$PREFIX/dashboard" || return 1
  assert_gone "$PREFIX/bin/fleetlight-dashboard" || return 1
  assert_file "$DATA/fleetlight.db" || return 1
  assert_file "$ENV_DASH" || return 1
  assert_contains "$SB/out" "$DATA" || return 1
}

test_purge_removes_data() {
  new_password
  install_dashboard; assert_ok $? || return 1
  echo "fake db" > "$DATA/fleetlight.db"
  echo "fake wal" > "$DATA/fleetlight.db-wal"
  inst uninstall --purge > "$SB/out" 2>&1; assert_ok $? || return 1
  no_traps || return 1
  assert_gone "$UNIT_DASH" || return 1
  assert_gone "$DATA/fleetlight.db" || return 1
  assert_gone "$DATA/fleetlight.db-wal" || return 1
  assert_gone "$DATA" || return 1
  assert_gone "$ENV_DASH" || return 1
  assert_gone "$PREFIX" || return 1
  if [ -n "$LOGS" ]; then assert_gone "$LOGS" || return 1; fi
}

test_password_never_leaks() {
  new_password
  # Watch the process table for the whole install.
  ( while :; do ps -A -o args= >> "$SB/ps.log" 2>/dev/null; done ) &
  SAMPLER_PID=$!
  install_dashboard; local rc=$?
  kill "$SAMPLER_PID" 2>/dev/null; wait "$SAMPLER_PID" 2>/dev/null; SAMPLER_PID=""
  assert_ok $rc || return 1
  [ -s "$SB/ps.log" ] || fail "the ps sampler saw nothing" || return 1
  grep -q '^ARGV:' "$SB/node.log" || fail "the node shim saw no calls" || return 1

  assert_lacks "$SB/out" "$PW" "the password (in install output)" || return 1
  assert_lacks "$SB/ps.log" "$PW" "the password (in a process's argv)" || return 1
  assert_lacks "$SB/node.log" "$PW" "the password (in node argv or environment)" || return 1
  ! grep -rqF -- "$PW" "$SB/home" "$SB/root" || fail "the password was written to a file" || return 1

  # Same for the generated secrets: never on a command line or in a child's env.
  local k
  for k in $SECRET_KEYS; do
    assert_lacks "$SB/node.log" "$(env_val "$ENV_DASH" "$k")" "the $k value (in node argv or environment)" || return 1
    assert_lacks "$SB/ps.log" "$(env_val "$ENV_DASH" "$k")" "the $k value (in a process's argv)" || return 1
  done

  # reset-password: same rules.
  new_password
  ( while :; do ps -A -o args= >> "$SB/ps2.log" 2>/dev/null; done ) &
  SAMPLER_PID=$!
  printf '%s\n' "$PW" | inst reset-password > "$SB/out" 2>&1; rc=$?
  kill "$SAMPLER_PID" 2>/dev/null; wait "$SAMPLER_PID" 2>/dev/null; SAMPLER_PID=""
  assert_ok $rc || return 1
  assert_lacks "$SB/out" "$PW" "the new password (in output)" || return 1
  assert_lacks "$SB/ps2.log" "$PW" "the new password (in argv)" || return 1
  assert_lacks "$SB/node.log" "$PW" "the new password (in node argv or environment)" || return 1
}

test_no_password_fails_cleanly() {
  inst dashboard < /dev/null > "$SB/out" 2>&1 && { show_out; fail "install without a password should fail"; return 1; }
  no_traps || return 1
  assert_gone "$ENV_DASH" || return 1
  assert_gone "$UNIT_DASH" || return 1
  assert_contains "$SB/out" "password" || return 1

  PW="short"
  install_dashboard && { show_out; fail "a 5-character password should be refused"; return 1; }
  assert_gone "$ENV_DASH" || return 1
}

test_unit_contents() {
  new_password
  install_dashboard; assert_ok $? || return 1
  case "$OS" in
    darwin)
      assert_contains "$UNIT_DASH" '<string>dev.fleetlight.dashboard</string>' || return 1
      assert_contains "$UNIT_DASH" "<string>$LOGS/dashboard.log</string>" || return 1
      assert_contains "$UNIT_DASH" '<key>KeepAlive</key>' || return 1
      assert_contains "$SB/out" "[dry-run] would run: launchctl bootstrap gui/" || return 1 ;;
    linux)
      assert_contains "$UNIT_DASH" "ExecStart=\"$PREFIX/bin/fleetlight-dashboard\"" || return 1
      assert_contains "$UNIT_DASH" 'WantedBy=default.target' || return 1
      assert_lacks "$UNIT_DASH" 'User=' || return 1
      assert_contains "$SB/out" "[dry-run] would run: systemctl --user enable fleetlight-dashboard.service" || return 1
      assert_contains "$SB/out" "[dry-run] would run: loginctl enable-linger" || return 1 ;;
  esac
}

test_linux_system_layout() {
  new_password
  install_dashboard --system --listen 0.0.0.0; assert_ok $? || return 1
  no_traps || return 1
  assert_file "$ENV_DASH" || return 1
  assert_mode "$ENV_DASH" 640 || return 1
  assert_contains "$SB/out" "would chown root:$(id -gn) $ENV_DASH" || return 1
  [ "$(env_val "$ENV_DASH" DB_PATH)" = "$DATA/fleetlight.db" ] || fail "DB_PATH is $(env_val "$ENV_DASH" DB_PATH)" || return 1
  [ "$(env_val "$ENV_DASH" HOST)" = 0.0.0.0 ] || fail "--listen was not applied" || return 1
  assert_file "$UNIT_DASH" || return 1
  assert_contains "$UNIT_DASH" "User=$(id -un)" || return 1
  assert_contains "$UNIT_DASH" 'WantedBy=multi-user.target' || return 1
  assert_contains "$UNIT_DASH" 'NoNewPrivileges=yes' || return 1
  assert_file "$PREFIX/dashboard/current/packages/dashboard/server.mjs" || return 1
  assert_contains "$SB/out" "[dry-run] would run: sudo systemctl enable fleetlight-dashboard.service" || return 1

  # status and uninstall find the --system install without being told.
  inst status > "$SB/out" 2>&1; assert_ok $? || return 1
  assert_contains "$SB/out" "$UNIT_DASH" || return 1
  inst uninstall > "$SB/out" 2>&1; assert_ok $? || return 1
  assert_gone "$UNIT_DASH" || return 1
  assert_gone "$PREFIX/dashboard" || return 1
  assert_file "$ENV_DASH" || return 1
}

test_macos_refuses_system() {
  inst dashboard --system < /dev/null > "$SB/out" 2>&1 && { show_out; fail "--system should be refused on macOS"; return 1; }
  assert_contains "$SB/out" "--system" || return 1
  assert_gone "$UNIT_DASH" || return 1
}

AGENT_TOKEN_OK="abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ"   # 43 characters, base64url

test_agent_install() {
  inst agent --dashboard http://192.0.2.10:3030/ --id gpu-box-1 --token "$AGENT_TOKEN_OK" \
    --name "GPU box" --site lab --port 3101 --bind 127.0.0.1 < /dev/null > "$SB/out" 2>&1
  assert_ok $? || return 1
  no_traps || return 1
  assert_file "$ENV_AGENT" || return 1
  assert_mode "$ENV_AGENT" 600 || return 1
  [ "$(env_val "$ENV_AGENT" AGENT_TOKEN)" = "$AGENT_TOKEN_OK" ] || fail "AGENT_TOKEN not written" || return 1
  [ "$(env_val "$ENV_AGENT" DASHBOARD_URL)" = "http://192.0.2.10:3030" ] || fail "DASHBOARD_URL: $(env_val "$ENV_AGENT" DASHBOARD_URL)" || return 1
  [ "$(env_val "$ENV_AGENT" MACHINE_ID)" = gpu-box-1 ] || fail "MACHINE_ID not written" || return 1
  [ "$(env_val "$ENV_AGENT" MACHINE_NAME)" = "GPU box" ] || fail "MACHINE_NAME not written" || return 1
  [ "$(env_val "$ENV_AGENT" MACHINE_SITE)" = lab ] || fail "MACHINE_SITE not written" || return 1
  [ "$(env_val "$ENV_AGENT" AGENT_PORT)" = 3101 ] || fail "AGENT_PORT not written" || return 1
  [ "$(env_val "$ENV_AGENT" AGENT_BIND_HOST)" = 127.0.0.1 ] || fail "AGENT_BIND_HOST not written" || return 1
  assert_file "$PREFIX/agent/current/agent.mjs" || return 1
  assert_file "$UNIT_AGENT" || return 1
  assert_lacks "$UNIT_AGENT" "$AGENT_TOKEN_OK" "the agent token" || return 1
  assert_lacks "$PREFIX/bin/fleetlight-agent" "$AGENT_TOKEN_OK" "the agent token" || return 1
  assert_lacks "$SB/out" "$AGENT_TOKEN_OK" "the agent token" || return 1

  # Re-running with no flags keeps the settings (an upgrade).
  inst agent < /dev/null > "$SB/out" 2>&1; assert_ok $? || return 1
  [ "$(env_val "$ENV_AGENT" AGENT_TOKEN)" = "$AGENT_TOKEN_OK" ] || fail "re-install lost the token" || return 1
  [ "$(env_val "$ENV_AGENT" AGENT_PORT)" = 3101 ] || fail "re-install lost the port" || return 1

  # The token can come from stdin instead of argv.
  printf '%s\n' "${AGENT_TOKEN_OK}x" | inst agent --token - > "$SB/out" 2>&1; assert_ok $? || return 1
  [ "$(env_val "$ENV_AGENT" AGENT_TOKEN)" = "${AGENT_TOKEN_OK}x" ] || fail "--token - did not read stdin" || return 1
}

test_agent_rejects_bad_input() {
  inst agent --dashboard http://192.0.2.10:3030 --id gpu-box-1 --token short-token < /dev/null > "$SB/out" 2>&1 \
    && { show_out; fail "a short token should be refused"; return 1; }
  assert_contains "$SB/out" "32" || return 1
  assert_gone "$ENV_AGENT" || return 1
  assert_gone "$UNIT_AGENT" || return 1
  inst agent --dashboard ftp://x --id gpu-box-1 --token "$AGENT_TOKEN_OK" < /dev/null > "$SB/out" 2>&1 \
    && { show_out; fail "a non-http dashboard URL should be refused"; return 1; }
  inst agent --dashboard http://192.0.2.10:3030 --id 'bad id;rm' --token "$AGENT_TOKEN_OK" < /dev/null > "$SB/out" 2>&1 \
    && { show_out; fail "a machine id with spaces and ; should be refused"; return 1; }
  inst agent --dashboard http://192.0.2.10:3030 --token "$AGENT_TOKEN_OK" < /dev/null > "$SB/out" 2>&1 \
    && { show_out; fail "a missing --id should be refused"; return 1; }
  assert_gone "$ENV_AGENT" || return 1
  no_traps
}

test_print_agent_token() {
  new_password
  install_dashboard --listen 0.0.0.0 --public-url https://fleet.example.test; assert_ok $? || return 1
  inst print-agent-token gpu-box-7 < /dev/null > "$SB/out" 2>&1; assert_ok $? || return 1
  no_traps || return 1
  local want
  want="$(FLEET_SECRET="$(env_val "$ENV_DASH" FLEET_SECRET)" "$REAL_NODE" -e \
    'process.stdout.write(require("crypto").createHmac("sha256", process.env.FLEET_SECRET).update("agent:gpu-box-7").digest("base64url"))')"
  assert_contains "$SB/out" "./install.sh agent --dashboard 'https://fleet.example.test' --id 'gpu-box-7' --token '$want'" || return 1
  # The secret behind the tokens never goes on a command line.
  assert_lacks "$SB/node.log" "$(env_val "$ENV_DASH" FLEET_SECRET)" "FLEET_SECRET (in node argv or environment)" || return 1

  inst print-agent-token 'bad id' < /dev/null > "$SB/out" 2>&1 && { fail "a bad machine id should be refused"; return 1; }
  return 0
}

test_rotate_api_key() {
  new_password
  install_dashboard; assert_ok $? || return 1
  secrets_of "$ENV_DASH" | grep -v '^API_KEY=' > "$SB/before"
  local old; old="$(env_val "$ENV_DASH" API_KEY)"
  inst rotate-api-key < /dev/null > "$SB/out" 2>&1; assert_ok $? || return 1
  no_traps || return 1
  local new; new="$(env_val "$ENV_DASH" API_KEY)"
  [ "$new" != "$old" ] && [ "${#new}" -ge 43 ] || fail "API_KEY was not replaced" || return 1
  secrets_of "$ENV_DASH" | grep -v '^API_KEY=' > "$SB/after"
  cmp -s "$SB/before" "$SB/after" || fail "rotate-api-key changed other secrets" || return 1
  [ "$(count_in "$SB/out" "$new")" = 1 ] || fail "the new API key should be printed exactly once" || return 1
  assert_lacks "$SB/out" "$old" "the old API key" || return 1
  assert_mode "$ENV_DASH" 600 || return 1
}

test_reset_password() {
  new_password
  install_dashboard; assert_ok $? || return 1
  local fleet api session hash
  fleet="$(env_val "$ENV_DASH" FLEET_SECRET)"; api="$(env_val "$ENV_DASH" API_KEY)"
  session="$(env_val "$ENV_DASH" SESSION_SECRET)"; hash="$(env_val "$ENV_DASH" ADMIN_PASSWORD_HASH)"
  new_password
  printf '%s\n' "$PW" | inst reset-password > "$SB/out" 2>&1; assert_ok $? || return 1
  no_traps || return 1
  [ "$(env_val "$ENV_DASH" ADMIN_PASSWORD_HASH)" != "$hash" ] || fail "hash unchanged" || return 1
  hash_matches "$(env_val "$ENV_DASH" ADMIN_PASSWORD_HASH)" || fail "new hash does not verify the new password" || return 1
  [ "$(env_val "$ENV_DASH" SESSION_SECRET)" != "$session" ] || fail "SESSION_SECRET should rotate (logs everyone out)" || return 1
  [ "$(env_val "$ENV_DASH" FLEET_SECRET)" = "$fleet" ] || fail "FLEET_SECRET changed (would orphan every agent)" || return 1
  [ "$(env_val "$ENV_DASH" API_KEY)" = "$api" ] || fail "API_KEY changed" || return 1
}

test_status() {
  inst status < /dev/null > "$SB/out" 2>&1; assert_ok $? || return 1
  assert_contains "$SB/out" "not installed" || return 1
  new_password
  install_dashboard; assert_ok $? || return 1
  inst status < /dev/null > "$SB/out" 2>&1; assert_ok $? || return 1
  no_traps || return 1
  assert_contains "$SB/out" "$ENV_DASH" || return 1
  assert_contains "$SB/out" "dry run" || return 1
}

# A first install that fails after saving its settings must still show the
# API key (or a re-run must), and no re-run may claim it was shown when it
# was not.
test_api_key_shown_when_start_fails() {
  new_password
  printf '%s\n' "$PW" | T_FAIL=health inst dashboard > "$SB/out" 2>&1 && { show_out; fail "the simulated health failure should fail the install"; return 1; }
  no_traps || return 1
  assert_file "$ENV_DASH" || return 1
  local key; key="$(env_val "$ENV_DASH" API_KEY)"
  [ "$(count_in "$SB/out" "$key")" = 1 ] || { show_out; fail "the API key should be printed exactly once when the install fails after saving it"; return 1; }
  inst dashboard < /dev/null > "$SB/out" 2>&1; assert_ok $? || return 1
  assert_lacks "$SB/out" "$key" "the API key (already shown)" || return 1
  assert_contains "$SB/out" "unchanged" || return 1
}

test_api_key_port_busy_first_install() {
  new_password
  printf '%s\n' "$PW" | T_FAIL=port inst dashboard > "$SB/out" 2>&1 && { show_out; fail "a busy port should fail the install"; return 1; }
  assert_contains "$SB/out" "in use" || return 1
  # Checked before anything is saved: nothing to lose, no key yet.
  assert_gone "$ENV_DASH" || return 1
  assert_lacks "$SB/out" "API key:" || return 1
  install_dashboard; assert_ok $? || return 1
  [ "$(count_in "$SB/out" "$(env_val "$ENV_DASH" API_KEY)")" = 1 ] || fail "the re-run should print the new key once" || return 1
}

test_api_key_after_crash() {
  new_password
  # Killed right after the settings are saved: no trap gets to run.
  printf '%s\n' "$PW" | T_FAIL=crash inst dashboard > "$SB/out" 2>&1 && { fail "the simulated crash should fail the install"; return 1; }
  assert_file "$ENV_DASH" || return 1
  local key; key="$(env_val "$ENV_DASH" API_KEY)"
  assert_lacks "$SB/out" "$key" "the API key (the crash came before any output of it)" || return 1
  inst dashboard < /dev/null > "$SB/out" 2>&1; assert_ok $? || return 1
  [ "$(count_in "$SB/out" "$key")" = 1 ] || { show_out; fail "the re-run should show the never-shown key once"; return 1; }
  assert_lacks "$SB/out" "unchanged (shown" "a claim that the key was shown" || return 1
  inst dashboard < /dev/null > "$SB/out" 2>&1; assert_ok $? || return 1
  assert_lacks "$SB/out" "$key" "the API key (now shown)" || return 1
  inst uninstall --purge > "$SB/out" 2>&1; assert_ok $? || return 1
  assert_gone "$PREFIX" || return 1
  assert_gone "$CONF" || return 1
}

test_dry_run_value_is_strict() {
  local v
  for v in true yes 2 " 1"; do
    printf '%s\n' "Pw-$RANDOM-long-enough" | T_DRY_RUN="$v" inst dashboard > "$SB/out" 2>&1 && { show_out; fail "FLEETLIGHT_DRY_RUN='$v' should be refused"; return 1; }
    assert_contains "$SB/out" "FLEETLIGHT_DRY_RUN must be" || return 1
    no_traps || return 1
    assert_gone "$ENV_DASH" || return 1
  done
}

test_sysroot_guard() {
  local r
  for r in / // /. /./ "$SB/root/../../../../../../../../.." relative/dir; do
    printf '%s\n' "Pw-$RANDOM-long-enough" | T_SYSROOT="$r" inst dashboard --system > "$SB/out" 2>&1 \
      && { show_out; fail "FLEETLIGHT_SYSROOT='$r' should be refused"; return 1; }
    assert_contains "$SB/out" "FLEETLIGHT_SYSROOT" || return 1
  done
  no_traps
}

test_purge_keeps_paths_with_dotdot() {
  new_password
  install_dashboard; assert_ok $? || return 1
  # DB_PATH points outside the data dir through "..": the purge must not follow it.
  # (Checked at the resolved path: the purge removes the then-empty data dir.)
  local outside="$DATA/../outside.db" resolved
  resolved="$(dirname "$DATA")/outside.db"
  echo keep > "$resolved"; echo keep > "$resolved-wal"
  echo "DB_PATH='$outside'" >> "$ENV_DASH"
  inst uninstall --purge > "$SB/out" 2>&1; assert_ok $? || return 1
  assert_file "$resolved" || return 1
  assert_file "$resolved-wal" || return 1
  assert_contains "$SB/out" "Kept" || return 1
}

test_brand_never_follows_a_link() {
  new_password
  mkdir -p "$DATA"
  echo "precious" > "$SB/sentinel"
  ln -s "$SB/sentinel" "$DATA/brand.json"
  printf '%s\n' '{"name":"Acme Fleet"}' > "$SB/brand-in.json"
  install_dashboard --system --brand "$SB/brand-in.json"; assert_ok $? || return 1
  [ "$(cat "$SB/sentinel")" = precious ] || fail "the brand file was written through a planted link" || return 1
  [ ! -L "$DATA/brand.json" ] || fail "brand.json is still a link" || return 1
  assert_contains "$DATA/brand.json" "Acme Fleet" || return 1
  assert_mode "$DATA/brand.json" 644 || return 1
}

test_mcp_name_follows_brand() {
  new_password
  printf '%s\n' '{"name":"Acme Fleet","mcpName":"acme-ops"}' > "$SB/brand-in.json"
  install_dashboard --brand "$SB/brand-in.json"; assert_ok $? || return 1
  assert_contains "$SB/out" "claude mcp add --transport http acme-ops http://127.0.0.1:3030/api/mcp" || return 1
  # A name the dashboard would refuse falls back to the default, never reaches the shell line.
  printf '%s\n' '{"mcpName":"x; touch PWN"}' > "$SB/brand-in.json"
  install_dashboard --brand "$SB/brand-in.json"; assert_ok $? || return 1
  assert_contains "$SB/out" "claude mcp add --transport http fleetlight http://127.0.0.1:3030/api/mcp" || return 1
  assert_lacks "$SB/out" "touch PWN" "the refused mcpName" || return 1
}

test_urls_are_plain() {
  local u
  # shellcheck disable=SC2016  # literal $(...) is the hostile input under test
  for u in 'http://x$(touch PWN)' 'http://x`touch PWN`' 'http://x;touch PWN' 'http://x|y' 'http://x&y' \
           'http://x(y)' 'http://x"y' "http://x'y" 'http://x y' 'http://x/a?b=1' 'http://x\y'; do
    inst agent --dashboard "$u" --id gpu-box-1 --token "$AGENT_TOKEN_OK" < /dev/null > "$SB/out" 2>&1 \
      && { show_out; fail "--dashboard '$u' should be refused"; return 1; }
    printf '%s\n' "Pw-$RANDOM-long-enough" | inst dashboard --public-url "$u" > "$SB/out" 2>&1 \
      && { show_out; fail "--public-url '$u' should be refused"; return 1; }
  done
  assert_gone "$ENV_AGENT" || return 1
  assert_gone "$ENV_DASH" || return 1
  for u in http://192.0.2.10:3030 https://fleet.example.test/sub-path 'http://[fd00::1]:3030'; do
    inst agent --dashboard "$u" --id gpu-box-1 --token "$AGENT_TOKEN_OK" < /dev/null > "$SB/out" 2>&1; assert_ok $? || return 1
  done
  [ ! -e "$SB/PWN" ] && [ ! -e PWN ] || fail "a URL ran a command" || return 1
  no_traps
}

test_hostile_values_stay_literal() {
  # shellcheck disable=SC2016  # literal $(...) and backticks on purpose
  local name='$(touch '"$SB"'/pwn1) `touch '"$SB"'/pwn2` "dq" \bs $HOME'
  inst agent --dashboard http://192.0.2.10:3030 --id gpu-box-1 --token "$AGENT_TOKEN_OK" --name "$name" < /dev/null > "$SB/out" 2>&1
  assert_ok $? || return 1
  local got
  got="$(sh -c 'set -a; . "$1"; set +a; printf %s "$MACHINE_NAME"' sh "$ENV_AGENT")" || fail "sourcing agent.env failed" || return 1
  [ "$got" = "$name" ] || fail "MACHINE_NAME came back as [$got], wanted [$name]" || return 1
  [ ! -e "$SB/pwn1" ] && [ ! -e "$SB/pwn2" ] || fail "a value ran a command" || return 1
  # shellcheck disable=SC2016  # literal $(...) is the hostile input under test
  inst agent --site '$(touch '"$SB"'/pwn3)' < /dev/null > "$SB/out" 2>&1 && { fail "--site with \$(...) should be refused"; return 1; }
  [ ! -e "$SB/pwn3" ] || fail "--site ran a command" || return 1

  rm -f "$ENV_AGENT"
  local bad
  for bad in "it's" "$(printf 'two\nlines')" "$(printf 'cr\rhere')"; do
    inst agent --dashboard http://192.0.2.10:3030 --id gpu-box-1 --token "$AGENT_TOKEN_OK" --name "$bad" < /dev/null > "$SB/out" 2>&1 \
      && { show_out; fail "a --name with a quote, LF or CR should be refused"; return 1; }
    assert_gone "$ENV_AGENT" || return 1
  done
  no_traps
}

# install.sh reads the agent's log for these lines to report enrollment, and
# checks `status` in both /api/health answers. Catch a rewording here.
test_log_markers_still_exist() {
  local agent="$ROOT/packages/agent/src" m
  for m in "Registered with dashboard" "token rejected by dashboard" \
           "Dashboard rejected registration (403)" "Could not reach dashboard"; do
    grep -rqF -- "$m" "$agent" || fail "the agent no longer logs: $m" || return 1
    grep -qF -- "$m" "$INSTALL" || fail "install.sh no longer looks for: $m" || return 1
  done
  grep -qF "res.json({ status: 'ok'" "$agent/app.ts" || fail "agent /api/health no longer answers status: 'ok'" || return 1
  grep -qF "status: dbOk ? 'ok'" "$ROOT/packages/dashboard/src/app/api/health/route.ts" \
    || fail "dashboard /api/health no longer answers status: 'ok'" || return 1
}

# ----------------------------------------------------------------- runner --

CASE_NO=0
PASSED=0
FAILED=0
FAILED_NAMES=""

run() {  # run OS "name" function   (TEST_ONLY=<regex> runs only matching names)
  if [ -n "${TEST_ONLY:-}" ] && ! printf '%s' "$2" | grep -qE -- "$TEST_ONLY"; then return 0; fi
  CASE_NO=$((CASE_NO + 1))
  new_sandbox "$1"
  local start=$SECONDS
  if "$3"; then
    PASSED=$((PASSED + 1)); printf 'PASS  [%s] %s (%ss)\n' "$1" "$2" "$((SECONDS - start))"
  else
    FAILED=$((FAILED + 1)); FAILED_NAMES="$FAILED_NAMES
  [$1] $2"; printf 'FAIL  [%s] %s (%ss)\n' "$1" "$2" "$((SECONDS - start))"
  fi
}

if [ ! -f "$INSTALL" ]; then
  echo "FAIL  install.sh not found at $INSTALL"
  exit 1
fi

for os in darwin linux; do
  run "$os" "dashboard install in temp HOME writes 0600 env with all secrets" test_first_install
  run "$os" "second install keeps existing secrets" test_reinstall_keeps_secrets
  run "$os" "uninstall removes unit and code, keeps data" test_uninstall_keeps_data
  run "$os" "--purge removes data" test_purge_removes_data
  run "$os" "password never appears in argv or output" test_password_never_leaks
  run "$os" "no password on stdin, or a short one: refused, nothing written" test_no_password_fails_cleanly
  run "$os" "unit or plist registers the wrapper (dry run)" test_unit_contents
  run "$os" "agent install writes 0600 env with the token, keeps it on re-install" test_agent_install
  run "$os" "agent install refuses a short token, bad URL or bad id" test_agent_rejects_bad_input
  run "$os" "print-agent-token prints a ready-to-paste agent command" test_print_agent_token
  run "$os" "rotate-api-key replaces only API_KEY and prints it once" test_rotate_api_key
  run "$os" "reset-password replaces the hash and SESSION_SECRET only" test_reset_password
  run "$os" "status reports what is installed" test_status
done
run linux-system "--system: /opt, /etc (0640 root:group), /var/lib, User= in the unit" test_linux_system_layout
run darwin "macOS refuses --system" test_macos_refuses_system
run darwin "agent log lines and health fields install.sh relies on still exist" test_log_markers_still_exist
for os in darwin linux; do
  run "$os" "first install failing after the save still shows the API key once" test_api_key_shown_when_start_fails
  run "$os" "first install on a busy port fails before saving anything" test_api_key_port_busy_first_install
  run "$os" "a key never shown (crash) is shown by the next run, once" test_api_key_after_crash
done
run darwin "FLEETLIGHT_DRY_RUN accepts only 1, 0 or unset" test_dry_run_value_is_strict
run linux-system "FLEETLIGHT_SYSROOT must be an absolute dir other than /" test_sysroot_guard
run linux "purge keeps a DB_PATH with a .. component" test_purge_keeps_paths_with_dotdot
run linux-system "--brand with --system replaces a planted link, never writes through it" test_brand_never_follows_a_link
run linux "the printed MCP command uses mcpName from brand.json" test_mcp_name_follows_brand
run linux "URLs: plain characters only; others refused" test_urls_are_plain
run linux "hostile --name stays literal when sourced; quote, LF, CR refused" test_hostile_values_stay_literal

echo
echo "$PASSED passed, $FAILED failed"
if [ "$FAILED" -gt 0 ]; then
  printf 'Failed:%s\n' "$FAILED_NAMES"
  exit 1
fi
