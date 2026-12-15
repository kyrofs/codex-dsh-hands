# Regression tests for the Windows side installer (install/windows.ps1).
# Runs the installer against throwaway USERPROFILE directories; no SSH is used
# (-NoKeyCopy -SkipCheck) and the existing key file keeps ssh-keygen idle.
$ErrorActionPreference = "Stop"

$repo = Split-Path -Parent $PSScriptRoot
$installer = Join-Path $repo "install\windows.ps1"
$hostExe = (Get-Process -Id $PID).Path
$script:checks = 0
$script:failures = New-Object System.Collections.ArrayList

function Assert-Check {
  param([bool]$Condition, [string]$Name)
  $script:checks++
  if (-not $Condition) { [void]$script:failures.Add($Name) }
}

function New-TempRoot {
  $root = Join-Path ([IO.Path]::GetTempPath()) ("codex-dsh-hands-win-" + [guid]::NewGuid().ToString("N"))
  New-Item -ItemType Directory -Force -Path (Join-Path $root ".codex") | Out-Null
  [IO.File]::WriteAllText((Join-Path $root "key"), "k")
  [IO.File]::WriteAllText((Join-Path $root "key.pub"), "k`n")
  return $root
}

function Invoke-Installer {
  param([string]$Root)
  $oldProfile = $env:USERPROFILE
  $oldPref = $ErrorActionPreference
  $env:USERPROFILE = $Root
  $ErrorActionPreference = "Continue"
  try {
    $output = & $hostExe -NoLogo -NoProfile -File $installer -LinuxHost 192.0.2.10 -LinuxUser dev -KeyPath (Join-Path $Root "key") -NoKeyCopy -SkipCheck 2>&1 | Out-String
    $code = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $oldPref
    if ($null -eq $oldProfile) { Remove-Item Env:\USERPROFILE -ErrorAction SilentlyContinue } else { $env:USERPROFILE = $oldProfile }
  }
  return @{ Code = $code; Output = $output }
}

$refused = @(
  @{ Name = "table header with trailing comment"; Text = "[mcp_servers.dsh-hands] # hand-written server`ncommand = `"ssh`"`n" },
  @{ Name = "dotted header key with quoted subkey and comment"; Text = "[mcp_servers] # servers`n`"dsh-hands`" = { command = `"ssh`" }`n" },
  @{ Name = "nested inline table"; Text = "mcp_servers = { other = { command = `"x`" }, dsh-hands = { command = `"ssh`" } }`n" },
  @{ Name = "nested inline table with quoted key"; Text = "model = `"gpt-5`"`nmcp_servers = { other = { command = `"x`" }, `"dsh-hands`" = { command = `"ssh`" } }`n" },
  @{ Name = "dotted root key"; Text = "mcp_servers.dsh-hands.command = `"ssh`"`n" },
  @{ Name = "quoted subkey under mcp_servers"; Text = "[mcp_servers]`n`"dsh-hands`" = { command = `"ssh`" }`n" },
  @{ Name = "array table header"; Text = "[[mcp_servers.dsh-hands]]`ncommand = `"ssh`"`n" },
  @{ Name = "literal quoted dotted key"; Text = "mcp_servers.'dsh-hands' = { command = `"ssh`" }`n" },
  @{ Name = "inline mcp_servers without dsh-hands"; Text = "mcp_servers = { other = { command = `"x`" } }`n" },
  @{ Name = "empty inline mcp_servers"; Text = "mcp_servers = {}`n" },
  @{ Name = "array mcp_servers"; Text = "mcp_servers = []`n" },
  @{ Name = "scalar mcp_servers"; Text = "mcp_servers = `"x`"`n" }
)

foreach ($case in $refused) {
  $root = New-TempRoot
  $config = Join-Path $root ".codex\config.toml"
  [IO.File]::WriteAllText($config, $case.Text)
  $before = [IO.File]::ReadAllBytes($config)
  $result = Invoke-Installer $root
  Assert-Check ($result.Code -ne 0) ("refuses: " + $case.Name)
  if ($case.Name -match "^(inline mcp_servers|empty inline|array mcp_servers|scalar mcp_servers)") {
    Assert-Check ($result.Output -match "assigns mcp_servers itself") ("parent diagnostic: " + $case.Name + " -> " + ($result.Output.Trim() -replace "`r?`n", " | "))
  }
  Assert-Check (([Convert]::ToBase64String($before)) -eq ([Convert]::ToBase64String([IO.File]::ReadAllBytes($config)))) ("unchanged after refusal: " + $case.Name)
  Remove-Item -Recurse -Force $root
}

$accepted = @(
  @{ Name = "dsh-hands inside a multiline array string is not a key"; Text = "[mcp_servers]`nprompt = [`n  `"dsh-hands = x`",`n]`n" },
  @{ Name = "unrelated root dsh-hands key stays allowed"; Text = "dsh-hands = `"x`"`n" },
  @{ Name = "empty config"; Text = "" },
  @{ Name = "multiline string containing a fake table header"; Text = "note = `"`"`"`n[mcp_servers.dsh-hands]`n`"`"`"`n" },
  @{ Name = "dotted mcp_servers key is an extendable table"; Text = "mcp_servers.other.command = `"x`"`n" }
)

foreach ($case in $accepted) {
  $root = New-TempRoot
  $config = Join-Path $root ".codex\config.toml"
  if ($case.Text.Length -gt 0) { [IO.File]::WriteAllText($config, $case.Text) }
  $result = Invoke-Installer $root
  Assert-Check ($result.Code -eq 0) ("accepts: " + $case.Name + " (" + $result.Code + ") " + ($result.Output.Trim() -replace "`r?`n", " | "))
  $written = ""
  if (Test-Path $config) { $written = [IO.File]::ReadAllText($config) }
  Assert-Check ($written.Contains("[mcp_servers.dsh-hands]")) ("writes managed table: " + $case.Name)
  $expectedTables = if ($case.Name -eq "multiline string containing a fake table header") { 2 } else { 1 }
  Assert-Check (([regex]::Matches($written, [regex]::Escape("[mcp_servers.dsh-hands]")).Count -eq $expectedTables)) ("single table: " + $case.Name)
  Assert-Check (([regex]::Matches($written, [regex]::Escape("# >>> codex-dsh-hands:managed >>>")).Count -eq 1)) ("single marked block: " + $case.Name)
  if ($case.Name -eq "unrelated root dsh-hands key stays allowed") {
    Assert-Check ($written.Contains("dsh-hands = `"x`"")) ("keeps root key: " + $case.Name)
  }
  if ($case.Name -eq "dsh-hands inside a multiline array string is not a key") {
    Assert-Check ($written.Contains("`"dsh-hands = x`"")) ("keeps array string: " + $case.Name)
  }
  # Running again over the marked config is accepted and leaves one table.
  $second = Invoke-Installer $root
  Assert-Check ($second.Code -eq 0) ("idempotent: " + $case.Name)
  $writtenAgain = [IO.File]::ReadAllText($config)
  $expectedAgain = if ($case.Name -eq "multiline string containing a fake table header") { 2 } else { 1 }
  Assert-Check (([regex]::Matches($writtenAgain, [regex]::Escape("[mcp_servers.dsh-hands]")).Count -eq $expectedAgain)) ("still single table: " + $case.Name)
  Assert-Check (([regex]::Matches($writtenAgain, [regex]::Escape("# >>> codex-dsh-hands:managed >>>")).Count -eq 1)) ("still single marked block: " + $case.Name)
  Remove-Item -Recurse -Force $root
}

if ($script:failures.Count -gt 0) {
  Write-Host ("{0}/{1} checks passed; failed: {2}" -f ($script:checks - $script:failures.Count), $script:checks, ($script:failures -join "; "))
  exit 1
}
Write-Host ("{0}/{1} checks passed" -f $script:checks, $script:checks)
