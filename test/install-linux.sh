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

# Git Bash on Windows copies on `ln -s` unless native symlinks are enabled.
HAS_SYMLINKS=0
if MSYS=winsymlinks:nativestrict ln -s "$TMP" "$TMP/symlink-probe" 2>/dev/null &&
   [[ -L "$TMP/symlink-probe" ]]; then
  HAS_SYMLINKS=1
fi
rm -rf -- "$TMP/symlink-probe"

# 1. dry-run changes nothing
expect "dry-run exit 0" bash -c "'$INSTALLER' --prefix '$PREFIX' --bin-dir '$BIN_DIR' --dry-run >/dev/null"
expect "dry-run created no prefix" bash -c "! test -d '$PREFIX'"
expect "dry-run created no wrapper" bash -c "! test -e '$BIN_DIR/codex-dsh-hands'"

# 2. install with a fake dsh on PATH
expect "install exit 0 and selftest passes" bash -c "'$INSTALLER' --prefix '$PREFIX' --bin-dir '$BIN_DIR' >/dev/null"

# 3. the wrapper must survive a login-less shell: absolute node, PATH prefix, exec
WRAPPER="$BIN_DIR/codex-dsh-hands"
expect "wrapper exists and is executable" test -x "$WRAPPER"
NODE_REAL="$(readlink -f -- "$(command -v node)" 2>/dev/null || realpath -- "$(command -v node)" 2>/dev/null || node -p 'require("node:fs").realpathSync(process.argv[1])' "$(command -v node)" 2>/dev/null || command -v node)"
expect "wrapper pins the absolute node path" grep -Fq "exec \"$NODE_REAL\"" "$WRAPPER"
expect "wrapper prepends the tool PATH" grep -q '^PATH="' "$WRAPPER"
expect "wrapper sources the optional env file" grep -q '.config/codex-dsh-hands/env' "$WRAPPER"
expect "bridge files were copied" bash -c "test -f '$PREFIX/server.mjs' && test -f '$PREFIX/core.mjs'"

# 3b. a DSH_HOME with spaces and a quote stays one shell word
SPACED="$TMP/home dir/q'uote"
expect "install accepts a spaced DSH_HOME" bash -c "'$INSTALLER' --prefix '$PREFIX' --bin-dir '$BIN_DIR' --dsh-home \"$SPACED\" >/dev/null"
escaped=$(node -e 'process.stdout.write(process.argv[1].replace(/\x27/g, "\x27\\\x27\x27"))' "$SPACED")
expect "wrapper quotes DSH_HOME literally" grep -qF "DSH_HOME='$escaped'" "$WRAPPER"
expect "wrapper parses" sh -n "$WRAPPER"
expect "installer rejects a quote in --prefix" bash -c "! '$INSTALLER' --prefix '$TMP/bad\"dir' --bin-dir '$BIN_DIR' --dry-run >/dev/null 2>&1"

# 4. MCP handshake through the wrapper
expect "server answers initialize" bash -c "printf '%s\n' '{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"initialize\",\"params\":{\"protocolVersion\":\"2025-06-18\",\"capabilities\":{},\"clientInfo\":{\"name\":\"t\",\"version\":\"1\"}}}' | DSH_HANDS_PROVIDER=fake DSH_HANDS_MODEL=fake '$WRAPPER' | grep -q '\"serverInfo\"'"

# 5. uninstall refuses a directory that is not an install
NOTOURS="$TMP/not-an-install"
mkdir -p "$NOTOURS"
printf 'keep me\n' >"$NOTOURS/data.txt"
expect "refuses a foreign directory" bash -c "\"\$INSTALLER\" --prefix '$TMP/hostile' --uninstall 2>&1 | grep -q 'refusing to remove'; test \${PIPESTATUS[0]} -ne 0"
expect "foreign directory survives" test -f "$NOTOURS/data.txt"
FOREIGN_INSTALL="$TMP/foreign-install"
mkdir -p "$FOREIGN_INSTALL"
printf 'user data\n' >"$FOREIGN_INSTALL/notes.txt"
printf 'old\n' >"$FOREIGN_INSTALL/server.mjs"
expect "install refuses a non-empty foreign directory" bash -c "! '$INSTALLER' --prefix '$FOREIGN_INSTALL' --bin-dir '$BIN_DIR' >/dev/null 2>&1"
expect "dry-run also refuses the foreign directory" bash -c "! '$INSTALLER' --dry-run --prefix '$FOREIGN_INSTALL' --bin-dir '$BIN_DIR' >/dev/null 2>&1"
# GNU realpath/readlink may be absent on macOS and BSD: the installer must still
# resolve a path with spaces through its Node fallback.
FAKEBIN="$TMP/fakebin"
mkdir -p "$FAKEBIN"
printf '#!/bin/sh\nexit 1\n' >"$FAKEBIN/realpath"
REAL_READLINK="$(command -v readlink || true)"
printf '#!/bin/sh\ncase "$1" in -f|--*) exit 1;; esac\nexec %s "$@"\n' "$REAL_READLINK" >"$FAKEBIN/readlink"
chmod 755 "$FAKEBIN/realpath" "$FAKEBIN/readlink"
BSD_PREFIX="$TMP/bsd has space"
expect "install resolves a spaced path without GNU tools" bash -c "PATH='$FAKEBIN':\$PATH '$INSTALLER' --prefix '$BSD_PREFIX' --bin-dir '$BIN_DIR' >/dev/null 2>&1"
expect "BSD-style install wrote the wrapper" test -x "$WRAPPER"
expect "BSD-style uninstall removes it" bash -c "PATH='$FAKEBIN':\$PATH '$INSTALLER' --prefix '$BSD_PREFIX' --bin-dir '$BIN_DIR' --uninstall >/dev/null 2>&1 && ! test -e '$WRAPPER'"
expect "foreign install data survives" test -f "$FOREIGN_INSTALL/notes.txt"
expect "install refuses /tmp itself" bash -c "! '$INSTALLER' --prefix '/tmp' --bin-dir '$BIN_DIR' >/dev/null 2>&1"
# Uninstall of a symlink with a trailing slash must refuse, never follow it.
if [[ "$HAS_SYMLINKS" -eq 1 ]]; then
  LINK_PREFIX="$TMP/link-prefix"
  MSYS=winsymlinks:nativestrict ln -s "$PREFIX" "$LINK_PREFIX"
  expect "uninstall through a symlink refuses" bash -c "! '$INSTALLER' --uninstall --prefix '$LINK_PREFIX/' --bin-dir '$BIN_DIR' >/dev/null 2>&1"
  expect "symlinked install directory survives" test -f "$PREFIX/server.mjs"
else
  printf 'skip symlink uninstall checks (symlinks unavailable)\n'
fi

expect "uninstall refuses HOME" bash -c "! '$INSTALLER' --prefix '$HOME' --bin-dir '$BIN_DIR' --uninstall >/dev/null 2>&1"
FOREIGN="$TMP/foreign-server"
mkdir -p "$FOREIGN"
printf '%s\n' "console.log('not ours')" >"$FOREIGN/server.mjs"
expect "uninstall refuses a foreign server.mjs" bash -c "! '$INSTALLER' --prefix '$FOREIGN' --bin-dir '$BIN_DIR' --uninstall >/dev/null 2>&1"
expect "foreign server.mjs survives" test -f "$FOREIGN/server.mjs"
expect "installer refuses a relative prefix" bash -c "! '$INSTALLER' --prefix relative/dir --bin-dir '$BIN_DIR' >/dev/null 2>&1"
expect "installer refuses a dollar in the prefix" bash -c "! '$INSTALLER' --prefix '\$TMP/\$HOME' --bin-dir '\$BIN_DIR' >/dev/null 2>&1"

# 5b. non-canonical prefix spellings must still own their launcher
CANON="$TMP/canon"
expect "install accepts a trailing slash" bash -c "'$INSTALLER' --prefix '$CANON//' --bin-dir '$BIN_DIR' >/dev/null 2>&1"
expect "trailing-slash install wrote the launcher" test -x "$WRAPPER"
expect "uninstall by canonical path removes the launcher" bash -c "'$INSTALLER' --prefix '$CANON' --bin-dir '$BIN_DIR' --uninstall >/dev/null && ! test -e '$WRAPPER'"
SYM="$TMP/sym-install"
if [[ "$HAS_SYMLINKS" -eq 1 ]]; then
  mkdir -p "$TMP/sym-real"
  MSYS=winsymlinks:nativestrict ln -s "$TMP/sym-real" "$SYM"
  expect "install through a symlink works" bash -c "'$INSTALLER' --prefix '$SYM' --bin-dir '$BIN_DIR' >/dev/null 2>&1"
  expect "symlink install wrote the launcher" test -x "$WRAPPER"
  expect "uninstall by real path removes the launcher" bash -c "'$INSTALLER' --prefix '$TMP/sym-real' --bin-dir '$BIN_DIR' --uninstall >/dev/null && ! test -e '$WRAPPER'"
else
  printf 'skip symlink install checks (symlinks unavailable)\n'
fi
expect "install refuses / " bash -c "! '$INSTALLER' --prefix / --bin-dir '$BIN_DIR' >/dev/null 2>&1"
expect "install refuses home" bash -c "! '$INSTALLER' --prefix '$HOME' --bin-dir '$BIN_DIR' >/dev/null 2>&1"

# 6. reinstall is idempotent
expect "reinstall exit 0" bash -c "'$INSTALLER' --prefix '$PREFIX' --bin-dir '$BIN_DIR' >/dev/null"

# 6. uninstall removes both halves
expect "uninstall exit 0" bash -c "'$INSTALLER' --prefix '$PREFIX' --bin-dir '$BIN_DIR' --uninstall >/dev/null"
expect "prefix removed" bash -c "! test -d '$PREFIX'"
expect "wrapper removed" bash -c "! test -e '$WRAPPER'"

# 7. destructive prefixes are refused even when they hold a server.mjs
mkdir -p "$TMP/hostile" && touch "$TMP/hostile/server.mjs"
# The guards must run: an unset INSTALLER inside bash -c would make `! ""`
# succeed and prove nothing.
export INSTALLER
expect "refuses /" bash -c "\"\$INSTALLER\" --prefix / --uninstall 2>&1 | grep -q 'refusing to remove'; test \${PIPESTATUS[0]} -ne 0"
expect "refuses //" bash -c "\"\$INSTALLER\" --prefix // --uninstall 2>&1 | grep -q 'refusing to remove'; test \${PIPESTATUS[0]} -ne 0"
expect "refuses home with slash" bash -c "\"\$INSTALLER\" --prefix \"$HOME/\" --uninstall 2>&1 | grep -q 'refusing to remove'; test \${PIPESTATUS[0]} -ne 0"
expect "refuses /usr" bash -c "\"\$INSTALLER\" --prefix /usr --uninstall 2>&1 | grep -q 'refusing to remove'; test \${PIPESTATUS[0]} -ne 0"
expect "refuses a foreign directory" bash -c "\"\$INSTALLER\" --prefix '$TMP/hostile' --uninstall 2>&1 | grep -q 'refusing to remove'; test \${PIPESTATUS[0]} -ne 0"

# 8. usage errors are fatal and explicit
expect "unknown flag fails" bash -c "! '$INSTALLER' --bogus 2>/dev/null"
expect "help exits 0" bash -c "'$INSTALLER' --help >/dev/null"

exit "$fail"
