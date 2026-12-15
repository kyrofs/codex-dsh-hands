# Changelog

## 0.1.17 — 2026-12-15

- The Windows installer now names the real problem when `mcp_servers` is assigned as a value
  (`assigns mcp_servers itself; remove that assignment...`) instead of claiming `dsh-hands` already exists.
- `test/install-windows.ps1` asserts that diagnostic for the parent-table cases (65 checks).

## 0.1.16 — 2026-12-15

- The Windows installer refuses a config that assigns `mcp_servers` itself (inline table, empty table, array or
  scalar): appending `[mcp_servers.dsh-hands]` there would redefine a TOML table and corrupt the file. A dotted
  `mcp_servers.other.command` key remains accepted.
- `test/install-windows.ps1` covers those parent forms (61 checks).

## 0.1.15 — 2026-12-15

- `install/windows.ps1` now decides whether `mcp_servers.dsh-hands` already exists with
  a small TOML tokenizer instead of line/regular-expression matching: table headers with
  trailing comments, nested and quoted inline tables, dotted keys and array tables are all
  refused; a harmless `dsh-hands` word inside a multiline array string, multiline string
  or root-level key is accepted.
- Added `test/install-windows.ps1` (46 checks) and a Windows CI step running it.
- README updated: installer test command, protocol test count 63, CI wording.

## 0.1.14 — 2026-12-15

- `install/windows.ps1` refuses an existing `mcp_servers.dsh-hands` definition in dotted keys,
  inline tables and quoted keys, not only a bare table header; a harmless root-level
  `dsh-hands = ...` key stays allowed.
- Console request lines: a >32 MiB line whose newline arrives in a later chunk is rejected
  with one `-32600` instead of being parsed, and a >64 MiB line yields exactly one error.
- `add_dirs` rejects more than 32 entries with a tool error instead of silently passing them
  to dsh.
- README: EOF shutdown semantics match the bridge (running jobs are cancelled as soon as
  nothing is in flight; the 30 s deadline bounds only a stuck handler), the documented EOF
  override is `DSH_HANDS_EOF_DEADLINE_MS`, the answer cap note includes the truncation
  marker, and the CI description for `windows.ps1` is accurate.

## 0.1.13 — 2026-12-15

- A dropped oversized stdout event now keeps its failure reason through a
  `completed` final event: the run reports `state: "failed"` instead of a silent
  success whose `phase` says `error`.
- Request lines up to 32 MiB are parsed; a larger line is answered once and its
  remainder is discarded to the next newline instead of producing a spurious
  `-32700`. A 1.2 MB prompt is covered by a regression test.
- `--dry-run` runs the foreign-directory guard before printing "would install";
  the marker is written before the files are copied; the uninstall hint carries
  the prefix and bin directory with shell quoting.
- `runCapture` caps probe output at 1 MiB; stdout scanning resumes at the new
  chunk instead of rescanning the whole buffer (34 MiB event: ~14 s → ~3 s
  locally with the test fixture; a 16 MiB event takes ~1.4 s).
- A trailing backslash in a Windows argument is doubled before the closing
  quote, so `"C:\Program Files\"` no longer swallows the rest of the line.
- The Windows TOML guard matches table/key positions: `dsh-hands-laptop` or a
  comment mentioning the name no longer aborts install.
- `line_skipped` (dropped event) and `text_capped` (8 MiB text accumulator) are
  separate flags; tests cover the dropped-event failure and a 1.2 MB request.

## 0.1.12 — 2026-12-15

- `install/windows.ps1` refuses any pre-existing `dsh-hands` table in every TOML spelling (quoted, dotted, inline), not only the bare header.
- The Linux installer refuses a non-empty foreign directory and a marker naming another path, so uninstall cannot delete someone else's project; `/tmp` and `/var` join the forbidden roots.
- Path resolution falls back to Node's `realpath` (with missing components preserved) when GNU `realpath -m`/`readlink -f` are absent, restoring macOS/BSD installs.
- An oversized stdout line keeps its failure reason through the final event, `job.result.text` is capped at 8 MiB, `add_dirs` rejects non-string entries, and a second cancel reports `cancelled: false`.
- Tests: 59 protocol checks and 45 installer checks (foreign directory, `/tmp`, BSD path stubs).

## 0.1.11 — 2026-12-15

- A stdout event larger than 32 MiB is dropped whole and reported as a failed status instead of being chopped mid-line; events up to that size parse, and an answer over the 200000-character cap carries `answer_truncated: true`.
- A closed stderr no longer counts as the client hanging up: a pending call is still answered.
- The stdout-EPIPE branch runs the shutdown sweep, so an in-flight `dsh --version` capture, a running job and its overlay do not outlive the bridge.
- The wrapper, marker and ownership check all use the resolved prefix; install and uninstall share the same forbidden-target list.
- `install/windows.ps1` refuses a config that already holds an unmanaged `[mcp_servers.dsh-hands]` table instead of writing a duplicate that breaks Codex parsing.
- Tests: 59 protocol checks and 42 installer checks.

## 0.1.10 — 2026-12-15

- EPIPE with a call in flight cancels the running dsh and leaves on a bounded timer instead of waiting for EOF.
- The child's stdout accumulation is capped: a stream without a newline cannot grow unbounded.
- The answer is truncated while the job runs, not only when it exits.
- Uninstall removes the shared launcher only when it names the removed prefix (exact path match, not a substring).

## 0.1.9 — 2026-12-15

- EPIPE on stdout/stderr runs the shutdown path: no detached run, no overlay left.
- Uninstall removes the launcher only when it names the removed prefix; a symlinked core/server.mjs is replaced, not written through.
- Managed TOML blocks with reversed markers are replaced, not duplicated.

## 0.1.8 — 2026-12-15

- Portable prefix resolution, marker-guarded uninstall, EOF cancels running jobs.

## 0.1.5 — 2026-12-15

Correctness pass:

- Liveness is probed by process group (`kill(-pid, 0)`): a reaped leader with live descendants no longer looks finished.
- EOF answers every still-open request id with `-32000 bridge is shutting down before the call finished` before the deadline exit.
- Uninstall canonicalizes `--prefix` with `realpath -m` and refuses `/`, `//`, `$HOME/`, `/home`, `/usr`, `/etc` before any `rm -rf`.
- Installer tests cover the destructive prefixes.

## [0.1.4] - 2026-12-15

### Fixed
- Cancelling reports the process table, not the intent: the slot is released only after the exit event, and `dsh_cancel` answers `cancelled:false` when the worker survives.
- A run whose pipes stay open after exit is cancelled with reason "pipes held after exit" instead of being reported completed.
- The shutdown deadline cancels stuck runs with reason "stdin closed" before the bridge exits.
- `dsh_probe` runs in its own process group, so its timeout really kills the worker tree.
- Provider and model reach the effort overlay as quoted YAML scalars; `session_id`, `permission_mode` and `add_dirs` entries that look like flags are rejected.
- Uninstall refuses a directory whose `server.mjs` is not this package; `--prefix`/`--bin-dir` must be absolute and free of shell metacharacters; the wrapper is replaced atomically instead of through a following symlink.

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[semantic versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.3] - 2026-12-15

### Fixed

- Each task writes its own effort overlay (`randomUUID` instead of the millisecond clock), so two
  tasks started in the same millisecond no longer select each other's level or delete both files.
- Retention follows completion time: a long job that started first is no longer evicted by a burst
  of short ones.
- SIGINT, SIGTERM and SIGHUP cancel running jobs and exit within two seconds instead of orphaning
  detached dsh processes.
- Closing stdin no longer cancels a one-shot `dsh_task`; the deadline only bounds stuck handlers.
- The last chunk of stdout before `exit` is drained for 1.5 s, so a large final burst is not lost.
- `add_dirs` accepts a single string; `id: null` is rejected as `-32600`, and `2025-11-25` is no
  longer advertised as a known protocol.
- The installer writes `DSH_HOME` as one single-quoted shell word (spaces and quotes survive) and
  rejects `--prefix`/`--bin-dir` values with a double quote or newline before touching the disk.

## [0.1.2] - 2026-12-12

### Fixed

- A single `null` line on stdin is a JSON-RPC error, not a crash that loses
  every running job.
- `wait_sec`/`timeout_sec` are validated before the process starts, so a
  rejected call cannot occupy a concurrency slot; bounds are enforced
  (`timeout_sec` minimum 10) and `true`/`"7"`/`1.5` are refused.
- `initialize` echoes only the protocol revisions this server implements.
- `%VAR%` arguments are rejected: cmd.exe expands them even inside quotes.
- Closing stdin waits up to 2 s for async handlers such as `dsh_probe`, so a
  one-shot client still gets its answer.
- `dsh_probe` reports `pid` as its schema promises; `runCapture` no longer
  spawns through a shell and its timeout settles the call.
- `dsh_cancel` reports `cancelled: true` only after the job actually reached
  `cancelled`; `taskkill` success is checked.

## [0.1.1] - 2026-12-12

### Fixed

- Jobs finish on process `exit`, so a grandchild holding the pipes can no longer
  leave a job `running` forever or make `dsh_cancel` answer before anything died.
- The JSON-RPC request is mapped to its job as soon as the process starts, so a
  `notifications/cancelled` sent during `wait_sec` is no longer dropped.
- Windows arguments are quoted for cmd.exe instead of spawning through
  `shell: true`; `add_dirs`, `session_id` and `permission_mode` containing
  `&`, `|` or `;` stay single arguments.
- `taskkill` is awaited before the cancel snapshot, and `dsh_cancel` reports
  `cancelled: true` only when it stopped a running job.
- `-Config` writes `config.toml` as UTF-8 without a BOM, which the Rust toml
  parser Codex uses rejects.
- `--uninstall` refuses `/`, `$HOME` and any directory without `server.mjs`.
- `dsh_probe` and the default-model lookup run asynchronously, so they no longer
  block job streaming; `wait_sec`/`timeout_sec` out of range fail loudly.

## [0.1.0] - 2026-12-11

### Added

- MCP bridge (`bridge/core.mjs`, `bridge/server.mjs`) exposing `dsh_probe`,
  `dsh_task`, `dsh_job` and `dsh_cancel` over stdio.
- Per-task `reasoning_effort`: the bridge writes a private `--patch` overlay for
  `agent-default-model`, so one call can run at any level the headless profile
  declares without touching the profile on disk.
- `install/linux.sh` for the Linux side: bridge deployment, wrapper with the
  absolute Node path, environment file and a self-test.
- `install/windows.ps1` for the Codex side: ssh key generation, public-key
  authorization, managed `mcp_servers.dsh-hands` block in `config.toml`.
- Protocol and installer tests (`test/mcp.mjs`, `test/install-linux.sh`).

### Changed

- Prompts travel over stdin, so Windows shims cannot mangle quoting.
- A failed `dsh` turn is reported as a failed job: real `dsh` exits 0 and puts
  `{kind: "error"}` into the final event, which the bridge normalizes.

### Fixed

- The Windows installer no longer prefixes `.mjs` binaries with `node`, which
  broke the wrapper's PATH and `DSH_HOME` environment.
- The `dsh` probe and model lookup go through the shell on Windows, so the
  `dsh.cmd` shim resolves instead of failing with `ENOENT`.
- A POSIX or missing `cwd` is rejected before spawning, where Windows would
  otherwise fail with an opaque `ENOENT`.
- The installer no longer passes `--` to `chmod`/`dirname`, so macOS runs with
  the BSD tools it ships.
