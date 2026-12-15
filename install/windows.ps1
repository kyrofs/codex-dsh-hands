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
  .\install\windows.ps1 -LinuxHost 192.168.1.10 -LinuxUser dev

.EXAMPLE
  .\install\windows.ps1 -LinuxHost devbox.local -LinuxUser dev -Port 2222 -NoKeyCopy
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

# --- TOML definition scan -----------------------------------------------------
# Codex's config is TOML. A hand-written dsh-hands server can be spelled as a
# header, an array table, dotted keys, or an inline table (nested too), and a
# string or comment may contain the same words. This small tokenizer walks the
# document structurally so only real key paths count.
function Get-TomlTokens {
  param([string]$Text)
  $tokens = New-Object System.Collections.ArrayList
  $i = 0
  $n = $Text.Length
  while ($i -lt $n) {
    $c = $Text[$i]
    if ($c -eq ' ' -or $c -eq "`t" -or $c -eq "`r") { $i++; continue }
    if ($c -eq "`n") { [void]$tokens.Add(@{ t = 'nl' }); $i++; continue }
    if ($c -eq '#') {
      while ($i -lt $n -and $Text[$i] -ne "`n") { $i++ }
      continue
    }
    if ($c -eq '[' -or $c -eq ']' -or $c -eq '{' -or $c -eq '}' -or $c -eq '=' -or $c -eq ',' -or $c -eq '.') {
      [void]$tokens.Add(@{ t = [string]$c })
      $i++
      continue
    }
    if ($c -eq '"' -or $c -eq "'") {
      $triple = ($i + 2 -lt $n -and $Text[$i + 1] -eq $c -and $Text[$i + 2] -eq $c)
      if ($triple) {
        $i += 3
        while ($i -lt $n) {
          if ($c -eq '"' -and $Text[$i] -eq '\') { $i += 2; continue }
          if ($i + 2 -lt $n -and $Text[$i] -eq $c -and $Text[$i + 1] -eq $c -and $Text[$i + 2] -eq $c) { $i += 3; break }
          $i++
        }
        [void]$tokens.Add(@{ t = 'str'; v = '' })
        continue
      }
      if ($c -eq '"') {
        $i++
        $sb = New-Object System.Text.StringBuilder
        while ($i -lt $n) {
          $ch = $Text[$i]
          if ($ch -eq '\') {
            $i++
            if ($i -ge $n) { break }
            $e = [string]$Text[$i]
            $i++
            if ($e -eq 'b') { [void]$sb.Append([char]8) }
            elseif ($e -eq 't') { [void]$sb.Append("`t") }
            elseif ($e -eq 'n') { [void]$sb.Append("`n") }
            elseif ($e -eq 'f') { [void]$sb.Append([char]12) }
            elseif ($e -eq 'r') { [void]$sb.Append("`r") }
            elseif ($e -eq '"') { [void]$sb.Append('"') }
            elseif ($e -eq '\') { [void]$sb.Append('\') }
            elseif ($e -eq '/') { [void]$sb.Append('/') }
            elseif ($e -eq 'u' -and $i + 4 -le $n) { [void]$sb.Append([char][Convert]::ToInt32($Text.Substring($i, 4), 16)); $i += 4 }
            elseif ($e -eq 'U' -and $i + 8 -le $n) { [void]$sb.Append([char]::ConvertFromUtf32([Convert]::ToInt32($Text.Substring($i, 8), 16))); $i += 8 }
            else { [void]$sb.Append($e) }
          } elseif ($ch -eq '"') { $i++; break }
          else { [void]$sb.Append($ch); $i++ }
        }
        [void]$tokens.Add(@{ t = 'str'; v = $sb.ToString() })
      } else {
        $i++
        $start = $i
        while ($i -lt $n -and $Text[$i] -ne "'") { $i++ }
        $v = $Text.Substring($start, $i - $start)
        if ($i -lt $n) { $i++ }
        [void]$tokens.Add(@{ t = 'str'; v = $v })
      }
      continue
    }
    $start = $i
    while ($i -lt $n) {
      $ch = $Text[$i]
      if ($ch -eq ' ' -or $ch -eq "`t" -or $ch -eq "`r" -or $ch -eq "`n" -or $ch -eq '#' -or $ch -eq '[' -or $ch -eq ']' -or $ch -eq '{' -or $ch -eq '}' -or $ch -eq '=' -or $ch -eq ',' -or $ch -eq '.' -or $ch -eq '"' -or $ch -eq "'") { break }
      $i++
    }
    if ($i -eq $start) { $i++; continue }
    [void]$tokens.Add(@{ t = 'word'; v = $Text.Substring($start, $i - $start) })
  }
  return $tokens
}

function Test-TomlDshHandsPath {
  param($Path)
  if ($Path.Count -ge 2 -and $Path[0] -ceq 'mcp_servers' -and $Path[1] -ceq 'dsh-hands') {
    $script:tomlFound = $true
  }
}

function Read-TomlKeyPath {
  $tokens = $script:tomlTokens
  $parts = @()
  while ($true) {
    while ($script:tomlIndex -lt $tokens.Count -and $tokens[$script:tomlIndex].t -eq 'nl') { $script:tomlIndex++ }
    if ($script:tomlIndex -ge $tokens.Count) { return $parts }
    $t = $tokens[$script:tomlIndex]
    if ($t.t -eq 'str') {
      $parts += [string]$t.v
      $script:tomlIndex++
    } elseif ($t.t -eq 'word') {
      $parts += [string]$t.v
      $script:tomlIndex++
    } else {
      return $parts
    }
    if ($script:tomlIndex -lt $tokens.Count -and $tokens[$script:tomlIndex].t -eq '.') {
      $script:tomlIndex++
      continue
    }
    return $parts
  }
}

function Read-TomlValue {
  param($Prefix)
  $tokens = $script:tomlTokens
  while ($script:tomlIndex -lt $tokens.Count -and $tokens[$script:tomlIndex].t -eq 'nl') { $script:tomlIndex++ }
  if ($script:tomlIndex -ge $tokens.Count) { return }
  $t = $tokens[$script:tomlIndex]
  if ($t.t -eq '{') {
    $script:tomlIndex++
    while ($script:tomlIndex -lt $tokens.Count) {
      while ($script:tomlIndex -lt $tokens.Count -and $tokens[$script:tomlIndex].t -eq 'nl') { $script:tomlIndex++ }
      if ($script:tomlIndex -ge $tokens.Count) { return }
      if ($tokens[$script:tomlIndex].t -eq '}') { $script:tomlIndex++; return }
      $key = @(Read-TomlKeyPath)
      if ($key.Count -eq 0) { $script:tomlIndex++; continue }
      $path = @($Prefix) + @($key)
      Test-TomlDshHandsPath $path
      while ($script:tomlIndex -lt $tokens.Count -and $tokens[$script:tomlIndex].t -eq 'nl') { $script:tomlIndex++ }
      if ($script:tomlIndex -lt $tokens.Count -and $tokens[$script:tomlIndex].t -eq '=') { $script:tomlIndex++ }
      Read-TomlValue $path
      while ($script:tomlIndex -lt $tokens.Count -and $tokens[$script:tomlIndex].t -eq 'nl') { $script:tomlIndex++ }
      if ($script:tomlIndex -lt $tokens.Count -and $tokens[$script:tomlIndex].t -eq ',') { $script:tomlIndex++; continue }
      if ($script:tomlIndex -lt $tokens.Count -and $tokens[$script:tomlIndex].t -eq '}') { $script:tomlIndex++; return }
    }
    return
  }
  if ($t.t -eq '[') {
    $script:tomlIndex++
    while ($script:tomlIndex -lt $tokens.Count) {
      while ($script:tomlIndex -lt $tokens.Count -and $tokens[$script:tomlIndex].t -eq 'nl') { $script:tomlIndex++ }
      if ($script:tomlIndex -ge $tokens.Count) { return }
      if ($tokens[$script:tomlIndex].t -eq ']') { $script:tomlIndex++; return }
      Read-TomlValue $Prefix
      while ($script:tomlIndex -lt $tokens.Count -and $tokens[$script:tomlIndex].t -eq 'nl') { $script:tomlIndex++ }
      if ($script:tomlIndex -lt $tokens.Count -and $tokens[$script:tomlIndex].t -eq ',') { $script:tomlIndex++; continue }
      if ($script:tomlIndex -lt $tokens.Count -and $tokens[$script:tomlIndex].t -eq ']') { $script:tomlIndex++; return }
      $script:tomlIndex++
    }
    return
  }
  while ($script:tomlIndex -lt $tokens.Count) {
    $tt = $tokens[$script:tomlIndex].t
    if ($tt -eq 'nl' -or $tt -eq ',' -or $tt -eq '}' -or $tt -eq ']') { return }
    $script:tomlIndex++
  }
}

function Test-TomlDshHandsDefinition {
  param([string]$Text)
  $script:tomlTokens = @(Get-TomlTokens $Text)
  $script:tomlIndex = 0
  $script:tomlFound = $false
  $script:tomlParent = $false
  $tokens = $script:tomlTokens
  $table = @()
  while ($script:tomlIndex -lt $tokens.Count) {
    while ($script:tomlIndex -lt $tokens.Count -and $tokens[$script:tomlIndex].t -eq 'nl') { $script:tomlIndex++ }
    if ($script:tomlIndex -ge $tokens.Count) { break }
    if ($tokens[$script:tomlIndex].t -eq '[') {
      $script:tomlIndex++
      $isArray = $false
      if ($script:tomlIndex -lt $tokens.Count -and $tokens[$script:tomlIndex].t -eq '[') { $isArray = $true; $script:tomlIndex++ }
      $key = @(Read-TomlKeyPath)
      if ($key.Count -gt 0) {
        $table = $key
        Test-TomlDshHandsPath $table
      }
      if ($script:tomlIndex -lt $tokens.Count -and $tokens[$script:tomlIndex].t -eq ']') { $script:tomlIndex++ }
      if ($isArray -and $script:tomlIndex -lt $tokens.Count -and $tokens[$script:tomlIndex].t -eq ']') { $script:tomlIndex++ }
      continue
    }
    $key = @(Read-TomlKeyPath)
    if ($key.Count -eq 0) { $script:tomlIndex++; continue }
    $path = @($table) + @($key)
    Test-TomlDshHandsPath $path
    # An assignment to mcp_servers itself (inline table, array or scalar) cannot
    # be extended by [mcp_servers.dsh-hands]: TOML forbids redefining a table.
    if ($path.Count -eq 1 -and $path[0] -ceq "mcp_servers") { $script:tomlFound = $true; $script:tomlParent = $true }
    if ($script:tomlIndex -lt $tokens.Count -and $tokens[$script:tomlIndex].t -eq '=') { $script:tomlIndex++ }
    Read-TomlValue $path
  }
  return $script:tomlFound
}

function Set-CodexConfig {
  param([string]$Bin)

  $configDir = Join-Path $env:USERPROFILE ".codex"
  New-Item -ItemType Directory -Force -Path $configDir | Out-Null
  $config = Join-Path $configDir "config.toml"

  $begin = "# >>> codex-dsh-hands:managed >>>"
  $end = "# <<< codex-dsh-hands:managed <<<"

  # TOML basic strings interpret backslashes and quotes; a literal string does
  # not, so use one whenever the value has no single quote.
  function Tq([string]$value) {
    if ($value -notmatch "'") { return "'" + $value + "'" }
    return '"' + ($value -replace '\\', '\\\\' -replace '"', '\"') + '"'
  }
  $escapedKey = Tq $KeyPath
  # The Linux wrapper is a shell script; sshd must execute it directly. A raw
  # .mjs path needs node in front because it has no shebang.
  $remoteBin = if ($Bin -match '\.(mjs|js)$') {
    '  "node", ' + (Tq $Bin)
  } else {
    '  ' + (Tq $Bin)
  }
  $block = @(
    $begin
    "[mcp_servers.dsh-hands]"
    'command = "ssh"'
    "args = ["
    '  "-i", ' + $escapedKey + ','
    '  "-o", "BatchMode=yes",'
    '  "-o", "StrictHostKeyChecking=accept-new",'
    '  "-o", "ConnectTimeout=10",'
    '  "-o", "ServerAliveInterval=30",'
    '  "-p", "' + $Port + '",'
    '  ' + (Tq ($LinuxUser + '@' + $LinuxHost)) + ','
    $remoteBin
    "]"
    "startup_timeout_sec = 60.0"
    "tool_timeout_sec = 3600.0"
    $end
  ) -join "`n"

  $original = ""
  if (Test-Path $config) {
    $raw = Get-Content $config -Raw
    if ($null -ne $raw) { $original = $raw }
  }
  $pattern = "(?s)\r?\n?" + [regex]::Escape($begin) + ".*?" + [regex]::Escape($end)
  $cleaned = [regex]::Replace($original, $pattern, "").TrimEnd()
  # A hand-edited file may carry the markers in reverse order: drop that too.
  $reversed = "(?s)" + [regex]::Escape($end) + ".*?" + [regex]::Escape($begin)
  $cleaned = [regex]::Replace($cleaned, $reversed, "").TrimEnd()
  # A hand-written mcp_servers.dsh-hands outside our markers would become a
  # duplicate TOML table and break Codex's whole config: refuse instead of
  # appending a second one.
  if (Test-TomlDshHandsDefinition $cleaned) {
    if ($script:tomlParent) {
      throw "config $config assigns mcp_servers itself; remove that assignment or move it inside the codex-dsh-hands markers"
    }
    throw "config $config already defines dsh-hands outside the codex-dsh-hands markers; remove it or move it inside them"
  }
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
  # WriteAllText without a BOM: Codex parses config.toml with a Rust toml reader
  # that rejects the BOM Set-Content -Encoding utf8 puts in front of the file.
  $utf8 = New-Object System.Text.UTF8Encoding($false)
  [IO.File]::WriteAllText($config, $next, $utf8)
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
