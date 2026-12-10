#!/usr/bin/env bash
# codex-dsh-hands — Linux side (the "hands" half) installer.
#
# Installs the MCP server into ~/.local/lib/codex-dsh-hands, writes a wrapper
# into ~/.local/bin and verifies it against the local dsh installation. Then it
# prints the exact Windows command that registers this box in Codex.
#
#   ./install/linux.sh
#   ./install/linux.sh --prefix /opt/codex-dsh-hands --bin-dir /usr/local/bin
#   ./install/linux.sh --uninstall
#
# Exit codes: 0 ok, 1 failure, 2 usage.

set -Eeuo pipefail
IFS=$'\n\t'

PREFIX="${HOME}/.local/lib/codex-dsh-hands"
BIN_DIR="${HOME}/.local/bin"
MODE="install"
DRY_RUN=0
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(dirname -- "$SCRIPT_DIR")"

usage() {
  printf 'Usage: %s [options]\n\n' "$0"
  printf '  --prefix PATH    install directory (default %s)\n' "$PREFIX"
  printf '  --bin-dir PATH   wrapper directory (default %s)\n' "$BIN_DIR"
  printf '  --uninstall      remove installed files\n'
  printf '  --dry-run        print actions, change nothing\n'
}

die() { printf 'error: %s\n' "$*" >&2; exit 1; }

while (($#)); do
  case "$1" in
    --prefix) PREFIX="${2:?--prefix needs a value}"; shift 2 ;;
    --bin-dir) BIN_DIR="${2:?--bin-dir needs a value}"; shift 2 ;;
    --uninstall) MODE="uninstall"; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown argument: $1 (see --help)" ;;
  esac
done

WRAPPER="$BIN_DIR/codex-dsh-hands"

if [[ "$MODE" == "uninstall" ]]; then
  [[ "$DRY_RUN" -eq 1 ]] && { printf 'would remove %s and %s\n' "$PREFIX" "$WRAPPER"; exit 0; }
  rm -rf -- "$PREFIX"
  rm -f -- "$WRAPPER"
  printf 'removed %s and %s\n' "$PREFIX" "$WRAPPER"
  exit 0
fi

[[ -f "$REPO_DIR/bridge/server.mjs" ]] || die "bridge/server.mjs not found under $REPO_DIR"
command -v node >/dev/null || die "node not found on PATH (need Node.js 20+)"

if [[ "$DRY_RUN" -eq 1 ]]; then
  printf 'would install %s -> %s\n' "$REPO_DIR/bridge" "$PREFIX"
  printf 'would write wrapper %s\n' "$WRAPPER"
  exit 0
fi

mkdir -p -- "$PREFIX" "$BIN_DIR"
cp -- "$REPO_DIR"/bridge/core.mjs "$REPO_DIR"/bridge/server.mjs "$PREFIX"/
chmod 644 -- "$PREFIX"/*.mjs

cat >"$WRAPPER" <<EOF
#!/usr/bin/env sh
exec node "$PREFIX/server.mjs" "\$@"
EOF
chmod 755 -- "$WRAPPER"

printf 'installed: %s\n' "$PREFIX"
printf 'wrapper:   %s\n' "$WRAPPER"

if command -v dsh >/dev/null; then
  printf '\nselftest:\n'
  "$WRAPPER" --selftest || die "selftest failed: is the headless profile usable? (dsh --profile headless --help)"
else
  printf '\nwarning: dsh is not on PATH for non-interactive shells; the bridge will report ok=false until it is.\n' >&2
fi

printf '\nNext: run this on the Windows box (elevated PowerShell, from the repo root):\n\n'
printf '  .\\install\\windows.ps1 -LinuxHost <linux-ip> -LinuxUser %s\n\n' "${USER:-user}"
printf 'After that Codex gets tools mcp__dsh-hands__dsh_probe / dsh_task / dsh_job / dsh_cancel.\n'
printf 'Remote command used by Codex: %s\n' "$WRAPPER"
printf 'Uninstall here with: %s --uninstall\n' "$0"
