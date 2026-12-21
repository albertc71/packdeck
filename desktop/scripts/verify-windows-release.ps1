Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$root = $env:PACKDECK_SIGNING_ROOT
$version = $env:PACKDECK_RELEASE_VERSION
if (-not $root -or $version -notmatch '^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$') { throw 'Missing release session' }
$release = (Resolve-Path 'desktop/release').Path
$installer = Join-Path $release "Packdeck-Setup-$version.exe"
$zip = Join-Path $release "Packdeck-$version-win.zip"
$installed = Join-Path $root 'installed'
$verifier = (Resolve-Path 'desktop/scripts/verify-release-signature.ps1').Path
$signatureTool = $env:PACKDECK_SIGNTOOL
. (Join-Path $PSScriptRoot 'verify-windows-package.ps1')
$verify = { param([string] $File) & $verifier -File $File -SignTool $signatureTool }
function Require-Rejected([string] $File) {
  & pwsh -NoProfile -NonInteractive -File $verifier -File $File -SignTool $signatureTool 2>&1 | Out-Null
  if ($LASTEXITCODE -eq 0) { throw 'Invalid signature fixture was accepted' }
}
Assert-SignedReleaseFile $installer (Join-Path $root 'installer/signed.exe')
& $verify $installer
Require-Rejected (Join-Path $root 'app/unsigned.exe')
$tampered = Join-Path $root 'tampered.exe'
Copy-Item -LiteralPath $installer -Destination $tampered
$stream = [System.IO.File]::Open($tampered, 'Open', 'ReadWrite', 'None')
try {
  $stream.Position = 64
  $byte = $stream.ReadByte()
  if ($byte -lt 0) { throw 'Installer fixture is too short' }
  $stream.Position = 64
  $stream.WriteByte($byte -bxor 1)
} finally { $stream.Dispose() }
Require-Rejected $tampered
if (Test-Path -LiteralPath $installed) { throw 'Install directory already exists' }
try {
  $process = Start-Process -FilePath $installer -ArgumentList "/S /D=$installed" -PassThru
  if (-not $process.WaitForExit(120000)) { Stop-Process -Id $process.Id -Force; throw 'Installer timed out' }
  $process.Refresh()
  if ($process.ExitCode -ne 0) { throw 'Installer failed' }
  $uninstaller = Join-Path $installed 'Uninstall Packdeck.exe'
  Assert-SignedReleaseFile $uninstaller (Join-Path $root 'uninstaller/signed.exe')
  & $verify $uninstaller
  Confirm-SignedPackageApp $installed (Join-Path $root 'app') $verify
  Confirm-SignedPortableZip $zip $root $verify
  $deliverables = Join-Path $root 'deliverables'
  New-Item -ItemType Directory -Path $deliverables | Out-Null
  $lines = foreach ($artifact in @($installer, $zip)) {
    Copy-Item -LiteralPath $artifact -Destination $deliverables
    $name = Split-Path -Leaf $artifact
    "$(Get-ReleaseDigest (Join-Path $deliverables $name))  $name"
  }
  [System.IO.File]::WriteAllText((Join-Path $deliverables 'SHA256SUMS'), ($lines -join "`n") + "`n", [System.Text.UTF8Encoding]::new($false))
} finally {
  $uninstaller = Join-Path $installed 'Uninstall Packdeck.exe'
  if (Test-Path -LiteralPath $uninstaller) {
    $process = Start-Process -FilePath $uninstaller -ArgumentList "/S _?=$installed" -PassThru
    if (-not $process.WaitForExit(120000)) { Stop-Process -Id $process.Id -Force; throw 'Uninstaller timed out' }
    $process.Refresh()
    if ($process.ExitCode -ne 0) { throw 'Uninstaller failed' }
  }
  if (Test-Path -LiteralPath $installed) { Remove-Item -LiteralPath $installed -Recurse -Force }
}
