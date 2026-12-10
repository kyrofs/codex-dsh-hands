<#
.SYNOPSIS
  codex-dsh-hands — Windows side (the "orchestrator" half) installer.

.DESCRIPTION
  Generates an ssh key, authorises it on the Linux box, registers the Linux MCP
  server in Codex's config.toml as `dsh-hands`, and checks that Codex parses the
  config. Codex then gets tools mcp__dsh-hands__*.

  Run from a normal PowerShell (no elevation needed unless ssh-keygen is
  missing, in which case install the OpenSSH Client optional feature).

.EXAMPLE
  .\install\windows.ps1 -LinuxHost 192.168.1.10 -LinuxUser kyro

.EXAMPLE
  .\install\windows.ps1 -LinuxHost devbox.local -LinuxUser kyro -Port 2222 -NoKeyCopy
#>

[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string]$LinuxHost,

  [string]$LinuxUser = $env:USERNAME,

  [int]$Port = 22,

  [string]$KeyPath = (Join-Path $env:USERPROFILE ".ssh\id_ed25519_codex-dsh"),

  [string]$RemoteBin = "",

  [switch]$NoKeyCopy,

  [switch]$SkipCheck
)

$ErrorActionPreference = "Stop"

function Ensure-SshClient {
  if (-not (Get-Command ssh -ErrorAction SilentlyContinue)) {
    throw "ssh.exe not found. Install the OpenSSH Client capability: Add-WindowsCapability -Online -Name OpenSSH.Client~~~~0.0.1.0"
  }
}

function Ensure-Key {
  if (Test-Path $KeyPath) {
    Write-Host "key exists: $KeyPath"
    return
  }
  New-Item -ItemType Directory -Force -Path (Split-Path $KeyPath) | Out-Null
  # cmd.exe keeps the empty -N argument; PowerShell 5.1 drops it.
  $line = 'ssh-keygen -q -t ed25519 -N "" -C "codex-dsh-hands" -f "' + $KeyPath + '"'
  & cmd.exe /c $line
  if ($LASTEXITCODE -ne 0) { throw "ssh-keygen failed (exit $LASTEXITCODE)" }
  Write-Host "created key: $KeyPath"
}

function Get-RemoteBin {
  if ($RemoteBin) { return $RemoteBin }
  return "/home/$LinuxUser/.local/bin/codex-dsh-hands"
}

function Copy-PublicKey {
  $pub = Get-Content "$KeyPath.pub" -Raw
  $target = "${LinuxUser}@${LinuxHost}"
  $remote = "mkdir -p ~/.ssh && chmod 700 ~/.ssh && cat >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys && echo KEY_INSTALLED"
  Write-Host "authorising key on $target (ssh will ask for the Linux password once)"
  $pub | & ssh -p $Port -o StrictHostKeyChecking=accept-new $target $remote
  if ($LASTEXITCODE -ne 0) { throw "key copy failed (exit $LASTEXITCODE). Use -NoKeyCopy and add the key manually." }
}

function Set-CodexConfig {
  param([string]$Bin)

  $configDir = Join-Path $env:USERPROFILE ".codex"
  New-Item -ItemType Directory -Force -Path $configDir | Out-Null
  $config = Join-Path $configDir "config.toml"

  $begin = "# >>> codex-dsh-hands:managed >>>"
  $end = "# <<< codex-dsh-hands:managed <<<"

  $escapedKey = $KeyPath -replace '\\', '\\'
  # The Linux wrapper is a shell script; sshd must execute it directly. A raw
  # .mjs path needs node in front because it has no shebang.
  $remoteBin = if ($Bin -match '\.(mjs|js)$') {
    '  "node", "' + $Bin + '"'
  } else {
    '  "' + $Bin + '"'
  }
  $block = @(
    $begin
    "[mcp_servers.dsh-hands]"
    'command = "ssh"'
    "args = ["
    '  "-i", "' + $escapedKey + '",'
    '  "-o", "BatchMode=yes",'
    '  "-o", "StrictHostKeyChecking=accept-new",'
    '  "-o", "ConnectTimeout=10",'
    '  "-o", "ServerAliveInterval=30",'
    '  "-p", "' + $Port + '",'
    '  "' + $LinuxUser + '@' + $LinuxHost + '",'
    $remoteBin
    "]"
    "startup_timeout_sec = 60.0"
    "tool_timeout_sec = 3600.0"
    $end
  ) -join "`n"

  $original = if (Test-Path $config) { Get-Content $config -Raw } else { "" }
  $pattern = "(?s)\r?\n?" + [regex]::Escape($begin) + ".*?" + [regex]::Escape($end)
  $cleaned = [regex]::Replace($original, $pattern, "").TrimEnd()
  $next = if ($cleaned) { $cleaned + "`n`n" + $block + "`n" } else { $block + "`n" }

  if ($next -eq $original) {
    Write-Host "config unchanged: $config"
    return $config
  }
  if ($original) {
    $backup = "$config.bak." + (Get-Date -Format "yyyyMMddHHmmss")
    Copy-Item $config $backup
    Write-Host "backup: $backup"
  }
  Set-Content -Path $config -Value $next -Encoding utf8
  Write-Host "config updated: $config"
  return $config
}

function Test-CodexConfig {
  param([string]$ConfigPath)
  if ($SkipCheck) { return }
  if (-not (Get-Command codex -ErrorAction SilentlyContinue)) {
    Write-Host "warning: codex CLI not on PATH; skipping config check. The GUI reads the same config.toml."
    return
  }
  $output = & cmd.exe /c "codex mcp list" 2>&1 | Out-String
  Write-Host $output.Trim()
  if ($output -match "dsh-hands") {
    Write-Host "codex sees mcp server dsh-hands"
  } else {
    Write-Host "warning: 'codex mcp list' did not show dsh-hands. Restart the Codex app and re-check."
  }
}

Ensure-SshClient
Ensure-Key
$bin = Get-RemoteBin
$pubKey = (Get-Content "$KeyPath.pub" -Raw).Trim()

if (-not $NoKeyCopy) {
  Copy-PublicKey
}

Write-Host ""
Write-Host "Public key for manual authorisation:"
Write-Host $pubKey
Write-Host ""

$configPath = Set-CodexConfig -Bin $bin
Test-CodexConfig -ConfigPath $configPath

Write-Host ""
Write-Host "Windows side registered."
Write-Host "Remote command: $bin"
Write-Host "Make sure the Linux side ran install/linux.sh (wrapper + selftest)."
Write-Host "Restart the Codex app, then ask it to call mcp__dsh-hands__dsh_probe."
