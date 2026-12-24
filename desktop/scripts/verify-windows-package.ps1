Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Get-ReleaseDigest([string] $File) {
  (Get-FileHash -LiteralPath $File -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Assert-SignedReleaseFile([string] $File, [string] $SignedFile) {
  if ((Get-ReleaseDigest $File) -cne (Get-ReleaseDigest $SignedFile)) {
    throw "Package file differs from the verified signing result: $(Split-Path -Leaf $File)"
  }
}

# The digest Node.js published for the node.exe the app carries.
function Get-PinnedNodeDigest {
  (Get-Content -LiteralPath (Join-Path $PSScriptRoot '../node-windows.json') -Raw | ConvertFrom-Json).executableSha256
}

function Confirm-SignedPackageApp([string] $Folder, [string] $AppSigning, [scriptblock] $VerifySignature, [string] $NodeDigest = (Get-PinnedNodeDigest)) {
  $app = Join-Path $Folder 'Packdeck.exe'
  Assert-SignedReleaseFile $app (Join-Path $AppSigning 'signed.exe')
  & $VerifySignature $app
  $request = Get-Content -LiteralPath (Join-Path $AppSigning 'request.json') -Raw | ConvertFrom-Json
  $prefix = [System.IO.Path]::GetFullPath($Folder).TrimEnd([System.IO.Path]::DirectorySeparatorChar, [System.IO.Path]::AltDirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
  foreach ($dll in @($request.dlls)) {
    if ($dll.name -cnotmatch '^owned-[0-9]{4}\.dll$' -or $dll.relative -cnotmatch '^(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*\.dll$') { throw 'Invalid packaged DLL path' }
    $dllFile = [System.IO.Path]::GetFullPath((Join-Path $Folder $dll.relative))
    if (-not $dllFile.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase)) { throw 'DLL is outside the package' }
    Assert-SignedReleaseFile $dllFile (Join-Path $AppSigning "signed/dlls/$($dll.name)")
    & $VerifySignature $dllFile
  }
  if ((Get-ReleaseDigest (Join-Path $Folder 'resources/node/node.exe')) -cne $NodeDigest) { throw 'The packaged Node.js is not the pinned one' }
}

function Confirm-SignedPortableZip([string] $Zip, [string] $SigningRoot, [scriptblock] $VerifySignature, [string] $NodeDigest = (Get-PinnedNodeDigest)) {
  $extracted = Join-Path $SigningRoot ('portable-' + [guid]::NewGuid())
  try {
    Expand-Archive -LiteralPath $Zip -DestinationPath $extracted
    Confirm-SignedPackageApp $extracted (Join-Path $SigningRoot 'app') $VerifySignature $NodeDigest
  } finally {
    if (Test-Path -LiteralPath $extracted) { Remove-Item -LiteralPath $extracted -Recurse -Force }
  }
}
