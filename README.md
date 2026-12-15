# codex-dsh-hands

[![ci](https://github.com/kyrofs/codex-dsh-hands/actions/workflows/ci.yml/badge.svg)](https://github.com/kyrofs/codex-dsh-hands/actions/workflows/ci.yml)

**Let Codex on Windows drive `dsh` on a Linux machine, over SSH.**
Codex gets four MCP tools and can run `dsh --profile headless` tasks in Linux
repositories, continue the same dsh session, and kill a stuck run — while you
keep working in the Codex GUI you already use.

```
┌──────────── Windows ────────────┐        ┌──────────────── Linux ────────────────┐
│ Codex (GUI / CLI)               │  ssh   │ sshd                                  │
│  └─ mcp_servers.dsh-hands ──────┼───────▶│  ~/.local/bin/codex-dsh-hands         │
│                                 │ stdio  │   └─ node server.mjs                  │
│                                 │◀───────┼────── dsh --profile headless --json    │
└─────────────────────────────────┘        └───────────────────────────────────────┘
```

## Why this exists

The interesting agent work usually sits on the other side of an OS boundary:

- Your NixOS/Linux box has the shell, containers, systemd units, `nix develop`
  shells and the repositories that only build there.
- Your desk has Windows, the Codex GUI, Office, and whatever tooling refuses to
  run outside it.

Running a second agent on Linux and copy-pasting results back loses context,
history and approvals. Running Codex inside WSL loses the Windows-side
environment and still needs a second copy of the repo.

This bridge keeps Codex where you like to work and gives it real Linux hands:
`dsh` runs headless on the Linux machine, in a real POSIX path, with the real
NixOS environment, and reports back through MCP. Codex decides, dsh executes.

Typical uses:

- "Run `nix build` in `/home/dev/Projects/app` and tell me what broke."
- "Inspect the systemd unit, reproduce the failure, patch it, run the tests."
- "Grep this monorepo and summarise where the HTTP client is constructed."
- Multi-hour refactors in a Codex thread, executed by dsh on Linux, without
  leaving the Codex UI.

`git` stays the shared boundary: the bridge moves prompts and answers, not
working trees.

## Which half do I need?

| You want | Repo |
|---|---|
| Codex on Windows orchestrates dsh on Linux | **this repo** (`codex-dsh-hands`) |
| dsh on Linux orchestrates Codex on Windows | [`dsh-codex-hands`](https://github.com/kyrofs/dsh-codex-hands) |

The two halves are independent and can be installed together, giving each agent
tools on the other machine.

## How it works

MCP servers are stdin/stdout JSON-RPC processes; SSH turns that into a remote
pipe, so Codex sees a local stdio server and never knows it is talking to Linux.

1. Codex reads `[mcp_servers.dsh-hands]` from `%USERPROFILE%\.codex\config.toml`
   and spawns `ssh -i <key> <user>@<host> node <remote>/server.mjs`.
2. The bridge answers `initialize` / `tools/list` with four tools.
3. `dsh_task` runs `dsh --profile headless --json [--session-id ...]
   [--permission-mode ...] [--approval-policy ...] [--add-dir ...] -` in the
   requested `cwd`, with the task written to stdin.
4. dsh NDJSON is parsed into state: `session` → `session_id`/`cwd`, `text`,
   `tool_call`, and `final`. `final.reason` is an object
   (`{kind:"error",error:{...}}`), so a failed turn becomes `state: "failed"` and
   `dsh error: ...` even though dsh exits 0.
5. The call returns after `wait_sec` (25 s by default): either the final answer or
   `state: "running"` plus a `job_id` for `dsh_job`.

Sessions resume by `session_id`. dsh validates that the resumed session was
recorded in the same `cwd`, so pass the identical path.

## Requirements

Linux (hands):

- `dsh` 0.2.x on `PATH`, `ssh`, `node` ≥ 20.
- A **working** `headless` profile with a model provider:
  `dsh --profile headless --json "say OK"` must succeed. Without credentials the
  bridge faithfully returns `dsh error: ... MISSING_CREDENTIAL ...`.
- `sshd` running and reachable from Windows.

Windows (orchestrator):

- Windows 10/11 with the OpenSSH client (`ssh.exe`).
- Codex (GUI or CLI) using `%USERPROFILE%\.codex\config.toml`.
- No administrator rights needed.

## Install

```bash
# 1. Linux: install the server and wrapper, then selftest against local dsh
./install/linux.sh
```

The script prints the wrapper path and the command for Windows. It puts the
bridge in `~/.local/lib/codex-dsh-hands` and a launcher in `~/.local/bin`.
The launcher embeds the absolute `node` path, the directory that holds `dsh`
and the `DSH_HOME` that was set during installation, because sshd hands
non-interactive sessions a minimal environment.

```powershell
# 2. Windows: generate a key, authorise it on Linux, register the MCP server
.\install\windows.ps1 -LinuxHost 192.168.1.10 -LinuxUser dev
```

`ssh` asks for the Linux password once to append the public key to
`~/.ssh/authorized_keys`. If password auth is unavailable, use `-NoKeyCopy` and
add the printed key manually.

The installer writes a managed block into `config.toml`:

```toml
# >>> codex-dsh-hands:managed >>>
[mcp_servers.dsh-hands]
command = "ssh"
args = ["-i", "...id_ed25519_codex-dsh", "-o", "BatchMode=yes", ...,
        "dev@192.168.1.10", "/home/dev/.local/bin/codex-dsh-hands"]
startup_timeout_sec = 60.0
tool_timeout_sec = 3600.0
# <<< codex-dsh-hands:managed <<<
```

Restart Codex, then check: `codex mcp list` shows `dsh-hands`; the tools appear
as `mcp__dsh-hands__dsh_probe`, `dsh_task`, `dsh_job`, `dsh_cancel`.

Useful flags: `-Port 2222`, `-KeyPath C:\Users\me\.ssh\my_key`,
`-RemoteBin /usr/local/bin/codex-dsh-hands`, `-NoKeyCopy`, `-SkipCheck`.
`-RemoteBin` takes the installed wrapper (default) and sshd executes it
directly; if it ends in `.js`/`.mjs` the installer prefixes `node`, because a
module has no shebang.
On Linux: `--prefix`, `--bin-dir`, `--dsh-home`, `--dry-run`, `--uninstall`.

## Tools

| Tool | What it does |
|---|---|
| `dsh_probe` | dsh version, `DSH_HOME`, Node, platform, default workspace, probe latency |
| `dsh_task` | Run a dsh headless task; returns `answer`, `session_id`, `job_id`, `state` |
| `dsh_job` | Poll a long run by `job_id`; same payload shape |
| `dsh_cancel` | SIGKILL the task's process group |

`dsh_task` arguments:

| Argument | Meaning |
|---|---|
| `prompt` (required) | Task text; sent over stdin |
| `cwd` | Absolute POSIX path, e.g. `/home/dev/project`; defaults to `DSH_HANDS_WORKSPACE` |
| `session_id` | Continue a previous dsh session (same `cwd` required) |
| `permission_mode` | Permission preset name configured in the headless profile |
| `approval_policy` | `ask` (profile default) or `never` for unattended runs |
| `reasoning_effort` | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`; this task only |
| `add_dirs` | Extra directories dsh may access |
| `wait_sec` | Blocking window, 0–600, default 25 |
| `timeout_sec` | Hard kill, 10–21600, default 3600 |

## Job model

MCP calls are synchronous, agent tasks are not. The server holds the state:

- up to 4 concurrent jobs (`BRIDGE_MAX_JOBS`); more are rejected with a clear
  message instead of being queued invisibly;
- default hard timeout 1 hour; a cancelled job records `cancel_reason` (`timeout`,
  `cancelled by caller`, `cancelled by client`, `stdin closed`);
- `dsh_cancel` kills the process group (`SIGKILL`/`taskkill /T /F`), so no orphan
  `dsh` workers keep burning CPU; `cancelled: true` means a running job was
  stopped, and cancelling a finished job returns `cancelled: false`;
- a job finishes on process `exit`; a grandchild that keeps the pipes open after exit is cancelled with `cancel_reason: "pipes held after exit"`;
- `wait_sec`/`timeout_sec` outside their documented range is a tool error, not a
  silent fallback, and arguments are quoted for cmd.exe with no `shell: true`;
- output tails keep the last 2 MB inside the job; the job payload carries the last 4 KB of stderr. Answers are capped at 200,000 characters plus the truncation marker.

## Approvals

`approval_policy: "never"` is the honest setting for unattended runs: there is
nobody in a headless session to answer a prompt. Without it the profile policy
(`ask`) applies and the task can block waiting for an approval that will never
come. `permission_mode` selects a preset from the headless profile.

## Reasoning effort

`reasoning_effort` changes how hard the Linux-side model thinks for one task,
without editing the profile. The bridge writes a temporary overlay and starts
dsh with `--patch`:

```yaml
- id: agent-default-model
  config:
    provider: <from the profile>
    model: <from the profile>
    reasoningEffort: high
```

A patch entry replaces the whole entry, so the overlay must repeat provider
and model. The bridge reads both once from
`dsh --profile headless --dump-config`; set `DSH_HANDS_PROVIDER` and
`DSH_HANDS_MODEL` to skip the lookup.

The model has to declare the level in the headless profile, otherwise dsh
rejects the run with `UNSUPPORTED_REASONING_EFFORT`:

```yaml
- id: llm-pi-ai
  config:
    providers:
      pmux:
        models:
          opencode/deepseek-v4.1-flash-free:
            reasoningEfforts: { off: null, low: low, medium: medium, high: high, xhigh: xhigh, max: max }
```

The effort is per run, so a resumed `session_id` can use a different level
than the original turn. The overlay is deleted on exit, failure and
cancellation alike. Whether the provider actually thinks longer is its own
business: an OpenAI-compatible endpoint may accept `reasoning_effort` and
ignore it.
## Verify without Codex

```bash
node bridge/server.mjs --selftest        # JSON: ok, dsh_version, DSH_HOME, cwd
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}' \
  | node bridge/server.mjs
```

From Windows the same check runs over SSH:
`ssh -i <key> <user>@<host> node <remote>/server.mjs --selftest`.

## Environment

The Linux wrapper sources an optional shell file before starting Node, so the
bridge and every `dsh` run it spawns inherit extra variables:

```sh
# ~/.config/codex-dsh-hands/env
export MY_PROXY_API_KEY=dummy   # example: any OpenAI-compatible endpoint key
```

Use it for provider keys that the headless profile resolves through an
environment variable (`apiKeyEnv` in the profile patch). Keep it `chmod 600`.

## Troubleshooting

- `dsh error: ... MISSING_CREDENTIAL` — the headless profile has no model
  provider configured. Not a bridge problem: fix
  `dsh --profile headless "say OK"` first; if the profile reads a key from the
  environment, put it in `~/.config/codex-dsh-hands/env` (see Environment).
- `Permission denied (publickey)` — the key is not in `authorized_keys`, or sshd
  has `PubkeyAuthentication no`.
- Codex does not see the server — the GUI may use a different `CODEX_HOME`;
  check `%USERPROFILE%\.codex\config.toml` and `codex mcp list`.
- Task hangs on an approval — pass `approval_policy: "never"` or configure a
  no-approval preset in the headless profile.
- `session ... was recorded in <a> not <b>` — resume with the original `cwd`;
  dsh refuses to continue a session from another directory.

## Security model

- Authentication is the SSH key only; nothing else listens on the network.
- The bridge runs as the Linux SSH user, with that user's rights — including
  access to the repositories and secrets on that account.
- Traffic is protected by SSH; there is no additional token layer.
- No files are copied; only prompts and answers cross the wire.
- This is a LAN tool. Keep sshd off the public internet; for remote work put
  WireGuard, Tailscale or an SSH jump host in front of it.

### EOF and the 30-second deadline

When stdin closes, the bridge finishes requests that are already in flight,
cancels every running job (so nothing outlives the bridge), removes overlays and
capture children, and exits 0. A handler stuck in flight is cut off after 30
seconds (`DSH_HANDS_EOF_DEADLINE_MS`): its open request is answered with JSON-RPC
error -32000 ("bridge is shutting down before the call finished"), every running
job is cancelled, overlays and capture children are removed, and the bridge
exits 0. The exit code is 0 whether the bridge ended
cleanly or hit that deadline.

## Layout

```
bridge/core.mjs        MCP stdio server + job runner (same shape as the other half)
bridge/server.mjs      dsh-specific: argv, NDJSON parsing, reason normalisation, selftest
install/linux.sh       copy to ~/.local/lib, launcher in ~/.local/bin, selftest, uninstall
install/windows.ps1    keygen, key delivery, managed config.toml block, `codex mcp list` check
test/mcp.mjs           MCP client over stdio against a fake dsh
test/install-linux.sh  installer smoke test in a throwaway HOME
test/install-windows.ps1  windows.ps1 guard/accept/idempotency tests in throwaway profiles
.github/workflows/ci.yml  Linux + macOS + Windows, Node 20 and 22
test/fixtures/dsh      fake CLI speaking `dsh --profile headless --json`
```

## Uninstall

```bash
./install/linux.sh --uninstall        # removes ~/.local/lib/codex-dsh-hands and the launcher
                                      # (refuses /, $HOME, and directories without server.mjs)
```

On Windows delete the `# >>> codex-dsh-hands:managed >>>` block from
`config.toml` (or restore the `.bak` file); the key can stay if you still use it.

## Tests

```bash
node test/mcp.mjs                   # 63 checks: handshake, task, resume, error reason, cancel, effort, oversized event, large request, injection, bounds, null line, null id, EOF, retention, add_dirs string, cwd guard
bash test/install-linux.sh          # 49 checks: dry-run, wrapper, spaced DSH_HOME, handshake, uninstall guards, reinstall, uninstall, BSD fallback
# Windows (PowerShell 7): exercises install/windows.ps1 against throwaway USERPROFILE dirs
pwsh -NoProfile -File test/install-windows.ps1  # 65 checks: TOML guard forms, parent tables, diagnostics, multiline strings, root key, idempotency
```

## Status

Linux side is covered by tests and was exercised against dsh 0.2.2-rc.1 (a real
run correctly surfaced a missing provider credential as `state: "failed"`). The
PowerShell installer is exercised on the Windows CI runner by
`test/install-windows.ps1` (TOML guard forms, parent tables, multiline strings, root keys,
idempotency).

CI runs the protocol and installer tests on Linux, macOS and Windows with Node
20 and 22. The bridge declares JSON Schema output and tool hints, honours
`notifications/cancelled`, and prunes finished jobs after 20 entries
(`BRIDGE_MAX_FINISHED`; `DSH_HANDS_EOF_DEADLINE_MS` overrides the 30 s EOF deadline and `BRIDGE_MAX_JOBS` the 4-job limit; `0` is not a disable switch). `mcplint -- node bridge/server.mjs` reports grade A.

## License

MIT — see [LICENSE](LICENSE).
