#!/usr/bin/env bash
# Installer test: dry-run, wrapper contents, self-test and uninstall in a
# throwaway HOME, with the fake dsh from test/fixtures first on PATH.

set -Eeuo pipefail
IFS=$'\n\t'

HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(dirname -- "$HERE")"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

fail=0
ok() { printf 'ok   %s\n' "$1"; }
no() { printf 'FAIL %s\n' "$1"; fail=1; }
expect() { local description="$1"; shift; if "$@"; then ok "$description"; else no "$description"; fi; }

export HOME="$TMP/home"
export PATH="$HERE/fixtures:$PATH"
PREFIX="$TMP/lib"
BIN_DIR="$TMP/bin"
mkdir -p "$HOME" "$BIN_DIR"

INSTALLER="$REPO/install/linux.sh"

# 1. dry-run changes nothing
expect "dry-run exit 0" bash -c "'$INSTALLER' --prefix '$PREFIX' --bin-dir '$BIN_DIR' --dry-run >/dev/null"
expect "dry-run created no prefix" bash -c "! test -d '$PREFIX'"
expect "dry-run created no wrapper" bash -c "! test -e '$BIN_DIR/codex-dsh-hands'"

# 2. install with a fake dsh on PATH
expect "install exit 0 and selftest passes" bash -c "'$INSTALLER' --prefix '$PREFIX' --bin-dir '$BIN_DIR' >/dev/null"

# 3. the wrapper must survive a login-less shell: absolute node, PATH prefix, exec
WRAPPER="$BIN_DIR/codex-dsh-hands"
expect "wrapper exists and is executable" test -x "$WRAPPER"
expect "wrapper pins the absolute node path" bash -c "grep -q 'exec \"$(command -v node)\"' '$WRAPPER'"
expect "wrapper prepends the tool PATH" grep -q '^PATH="' "$WRAPPER"
expect "wrapper sources the optional env file" grep -q '.config/codex-dsh-hands/env' "$WRAPPER"
expect "bridge files were copied" bash -c "test -f '$PREFIX/server.mjs' && test -f '$PREFIX/core.mjs'"

# 4. MCP handshake through the wrapper
expect "server answers initialize" bash -c "printf '%s\n' '{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"initialize\",\"params\":{\"protocolVersion\":\"2025-06-18\",\"capabilities\":{},\"clientInfo\":{\"name\":\"t\",\"version\":\"1\"}}}' | DSH_HANDS_PROVIDER=fake DSH_HANDS_MODEL=fake '$WRAPPER' | grep -q '\"serverInfo\"'"

# 5. reinstall is idempotent
expect "reinstall exit 0" bash -c "'$INSTALLER' --prefix '$PREFIX' --bin-dir '$BIN_DIR' >/dev/null"

# 6. uninstall removes both halves
expect "uninstall exit 0" bash -c "'$INSTALLER' --prefix '$PREFIX' --bin-dir '$BIN_DIR' --uninstall >/dev/null"
expect "prefix removed" bash -c "! test -d '$PREFIX'"
expect "wrapper removed" bash -c "! test -e '$WRAPPER'"

# 7. usage errors are fatal and explicit
expect "unknown flag fails" bash -c "! '$INSTALLER' --bogus 2>/dev/null"
expect "help exits 0" bash -c "'$INSTALLER' --help >/dev/null"

exit "$fail"
