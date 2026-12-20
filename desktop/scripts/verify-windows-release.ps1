Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$root = $env:PACKDECK_SIGNING_ROOT
$version = $env:PACKDECK_RELEASE_VERSION
if (-not $root -or $version -notmatch '^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$') { throw 'Missing release session' }
$installer = Join-Path (Resolve-Path 'desktop/release').Path "Packdeck-Setup-$version.exe"
$installed = Join-Path $root 'installed'
$verifier = (Resolve-Path 'desktop/scripts/verify-release-signature.ps1').Path
$signatureTool = $env:PACKDECK_SIGNTOOL
function Digest([string] $File) { (Get-FileHash -LiteralPath $File -Algorithm SHA256).Hash.ToLowerInvariant() }
function Require-Same([string] $Left, [string] $Right) {
  if ((Digest $Left) -cne (Digest $Right)) { throw 'Installed or final file differs from the verified signing result' }
}
function Verify([string] $File) {
  & $verifier -File $File -SignTool $signatureTool
}
function Require-Rejected([string] $File) {
  & pwsh -NoProfile -NonInteractive -File $verifier -File $File -SignTool $signatureTool 2>&1 | Out-Null
  if ($LASTEXITCODE -eq 0) { throw 'Invalid signature fixture was accepted' }
}
Require-Same $installer (Join-Path $root 'installer/signed.exe')
Verify $installer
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
  $app = Join-Path $installed 'Packdeck.exe'
  $uninstaller = Join-Path $installed 'Uninstall Packdeck.exe'
  Require-Same $app (Join-Path $root 'app/signed.exe')
  Require-Same $uninstaller (Join-Path $root 'uninstaller/signed.exe')
  Verify $app
  Verify $uninstaller
  $request = Get-Content -LiteralPath (Join-Path $root 'app/request.json') -Raw | ConvertFrom-Json
  foreach ($dll in @($request.dlls)) {
    if ($dll.name -cnotmatch '^owned-[0-9]{4}\.dll$' -or $dll.relative -cnotmatch '^(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*\.dll$') { throw 'Invalid installed DLL path' }
    $dllFile = [System.IO.Path]::GetFullPath((Join-Path $installed $dll.relative))
    if (-not $dllFile.StartsWith($installed + [System.IO.Path]::DirectorySeparatorChar, [System.StringComparison]::OrdinalIgnoreCase)) { throw 'DLL is outside the installed package' }
    Require-Same $dllFile (Join-Path $root "app/signed/dlls/$($dll.name)")
    Verify $dllFile
  }
  $deliverables = Join-Path $root 'deliverables'
  New-Item -ItemType Directory -Path $deliverables | Out-Null
  Copy-Item -LiteralPath $installer -Destination $deliverables
  $final = Join-Path $deliverables (Split-Path -Leaf $installer)
  $line = "$(Digest $final)  $(Split-Path -Leaf $final)"
  [System.IO.File]::WriteAllText((Join-Path $deliverables 'SHA256SUMS'), "$line`n", [System.Text.UTF8Encoding]::new($false))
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
