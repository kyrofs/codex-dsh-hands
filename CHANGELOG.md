# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[semantic versioning](https://semver.org/spec/v2.0.0.html).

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
