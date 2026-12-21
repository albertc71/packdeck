$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '../../../desktop/scripts/verify-windows-package.ps1')
Add-Type -AssemblyName System.IO.Compression.FileSystem
$root = Join-Path ([System.IO.Path]::GetTempPath()) ('packdeck-release-test-' + [guid]::NewGuid())
$package = Join-Path $root 'package'
$appSigning = Join-Path $root 'app'
$zip = Join-Path $root 'Packdeck-0.2.0-win.zip'
$system = Join-Path $env:SystemRoot 'System32'
$goodExe = Join-Path $system 'whoami.exe'
$otherExe = Join-Path $system 'where.exe'
$goodDll = Join-Path $system 'version.dll'
$otherDll = Join-Path $system 'winmm.dll'
try {
  New-Item -ItemType Directory -Path (Join-Path $package 'resources'), (Join-Path $appSigning 'signed/dlls') -Force | Out-Null
  Copy-Item $goodExe (Join-Path $appSigning 'signed.exe')
  Copy-Item $goodDll (Join-Path $appSigning 'signed/dlls/owned-0000.dll')
  $calls = [System.Collections.Generic.List[string]]::new()
  $verify = {
    param([string] $File)
    $name = Split-Path -Leaf $File
    $calls.Add($name)
    if ($name -eq $rejectSignature) { throw 'Fixture verifier rejected a signature' }
  }
  function Check-Archive([string] $Exe, [string] $Dll, [string] $RejectSignature) {
    $inZipExe = Join-Path $package 'Packdeck.exe'
    $inZipDll = Join-Path $package 'resources/version.dll'
    # Keep the archive nonempty even when neither binary is present.
    Copy-Item $otherExe (Join-Path $package 'other.exe') -Force
    foreach ($file in @($inZipExe, $inZipDll, $zip)) {
      if (Test-Path -LiteralPath $file) { Remove-Item -LiteralPath $file }
    }
    if ($Exe -eq 'match') { Copy-Item $goodExe $inZipExe }
    if ($Exe -eq 'changed') { Copy-Item $otherExe $inZipExe }
    if ($Dll -eq 'match') { Copy-Item $goodDll $inZipDll }
    if ($Dll -in @('changed', 'unlisted')) { Copy-Item $otherDll $inZipDll }
    $dlls = @()
    if ($Dll -notin @('unlisted', 'none')) { $dlls += @{ name = 'owned-0000.dll'; relative = 'resources/version.dll' } }
    @{ dlls = $dlls } | ConvertTo-Json -Depth 3 | Set-Content (Join-Path $appSigning 'request.json')
    [System.IO.Compression.ZipFile]::CreateFromDirectory($package, $zip)
    if ($Dll -eq 'unlisted') {
      $archive = [System.IO.Compression.ZipFile]::OpenRead($zip)
      try {
        if (-not ($archive.Entries | Where-Object { $_.FullName -ieq 'resources/version.dll' -or $_.FullName -ieq 'resources\version.dll' })) {
          throw 'Unlisted DLL fixture missing from archive'
        }
      } finally { $archive.Dispose() }
    }
    $calls.Clear()
    $problem = $null
    try { Confirm-SignedPortableZip $zip $root $verify } catch { $problem = $_ }
    $wantSuccess = $Exe -eq 'match' -and $Dll -in @('match', 'unlisted', 'none') -and -not $RejectSignature
    if (($null -eq $problem) -ne $wantSuccess) { throw "Wrong verdict for exe=$Exe dll=$Dll verifier=$RejectSignature : $problem" }
    if ($RejectSignature -and $problem.Exception.Message -cne 'Fixture verifier rejected a signature') { throw $problem }
    $expectedCalls = @()
    if ($Exe -eq 'match') {
      $expectedCalls += 'Packdeck.exe'
      if ($Dll -eq 'match' -and $RejectSignature -ne 'Packdeck.exe') { $expectedCalls += 'version.dll' }
    }
    if (($calls -join ',') -cne ($expectedCalls -join ',')) { throw "Unexpected signature checks for exe=$Exe dll=$Dll verifier=$RejectSignature : $calls" }
    if (@(Get-ChildItem -LiteralPath $root -Directory -Filter 'portable-*').Count) { throw 'ZIP extraction directory survived verification' }
  }
  foreach ($exe in @('match', 'changed', 'missing')) {
    foreach ($dll in @('match', 'changed', 'missing', 'unlisted', 'none')) { Check-Archive $exe $dll '' }
  }
  Check-Archive 'match' 'match' 'Packdeck.exe'
  Check-Archive 'match' 'match' 'version.dll'
  '15 byte-matching cases and 2 signature rejections passed'
} finally {
  if (Test-Path -LiteralPath $root) { Remove-Item -LiteralPath $root -Recurse -Force }
}
