<#
.SYNOPSIS
  Merge deploy/ops-web-client-flags.env into services/ops-web/.env.production.local
  so a production Next.js build keeps the same client feature flags as VPS.
#>
$ErrorActionPreference = 'Stop'
$RepoRoot = Split-Path -Parent $PSScriptRoot
if (-not (Test-Path (Join-Path $RepoRoot 'services\ops-web\package.json'))) {
  $RepoRoot = (Get-Location).Path
}
$FlagsFile = Join-Path $RepoRoot 'deploy\ops-web-client-flags.env'
$Target = Join-Path $RepoRoot 'services\ops-web\.env.production.local'
if (-not (Test-Path $FlagsFile)) { throw "Missing $FlagsFile" }

function Read-EnvFile([string]$path) {
  $map = [ordered]@{}
  if (-not (Test-Path $path)) { return $map }
  Get-Content $path | ForEach-Object {
    $line = $_.TrimEnd()
    if ($line -match '^\s*#' -or $line.Trim() -eq '') { return }
    if ($line -match '^([^=]+)=(.*)$') { $map[$Matches[1].Trim()] = $Matches[2] }
  }
  return $map
}

$flags = Read-EnvFile $FlagsFile
$existing = Read-EnvFile $Target
if (Test-Path $Target) {
  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  Copy-Item $Target "$Target.bak-$stamp" -Force
}

foreach ($k in $flags.Keys) { $existing[$k] = $flags[$k] }

$out = New-Object System.Collections.Generic.List[string]
$out.Add("# Generated/merged by scripts/prepare-ops-web-prod-flags.ps1 — do not rely on a stale copy.")
foreach ($k in $existing.Keys) { $out.Add("$k=$($existing[$k])") }
$utf8 = New-Object System.Text.UTF8Encoding $false
[System.IO.File]::WriteAllLines($Target, $out, $utf8)
Write-Host "Wrote $Target"
Write-Host "NEXT_PUBLIC_MARKET_RESEARCH=$($existing['NEXT_PUBLIC_MARKET_RESEARCH'])"
if ($existing['NEXT_PUBLIC_MARKET_RESEARCH'] -ne '1') {
  throw 'NEXT_PUBLIC_MARKET_RESEARCH must be 1 for production ops-web builds'
}
