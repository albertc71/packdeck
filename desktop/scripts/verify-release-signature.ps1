param(
  [Parameter(Mandatory)][string] $File,
  [Parameter(Mandatory)][string] $SignTool,
  [string] $RequestDirectory,
  [string] $UnsignedFile
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if (-not (Test-Path -LiteralPath $SignTool -PathType Leaf)) { throw 'Windows SDK signtool is required' }
if (-not (Test-Path -LiteralPath $File -PathType Leaf)) { throw 'Signed file is missing' }
$output = & $SignTool verify /pa /all /tw /v $File 2>&1
if ($LASTEXITCODE -ne 0 -or ($output | Out-String) -match '(?i)\bwarning\b') { throw 'SignTool rejected the signature or reported a warning' }
$signature = Get-AuthenticodeSignature -LiteralPath $File
if ($signature.Status -ne 'Valid' -or -not $signature.SignerCertificate -or -not $signature.TimeStamperCertificate) { throw 'Missing valid signer or timestamp' }
if ($signature.SignerCertificate.GetNameInfo([System.Security.Cryptography.X509Certificates.X509NameType]::SimpleName, $false) -cne 'SignPath Foundation') { throw 'Unexpected publisher' }

Add-Type -AssemblyName System.Security.Cryptography.Pkcs
$bytes = [System.IO.File]::ReadAllBytes((Resolve-Path -LiteralPath $File))
function Read-U16([int] $Offset) {
  if ($Offset -lt 0 -or $Offset + 2 -gt $bytes.Length) { throw 'Invalid PE header' }
  [BitConverter]::ToUInt16($bytes, $Offset)
}
function Read-U32([int] $Offset) {
  if ($Offset -lt 0 -or $Offset + 4 -gt $bytes.Length) { throw 'Invalid PE header' }
  [BitConverter]::ToUInt32($bytes, $Offset)
}
if ((Read-U16 0) -ne 0x5a4d) { throw 'Not a PE file' }
$pe = [int](Read-U32 0x3c)
if ((Read-U32 $pe) -ne 0x4550) { throw 'Invalid PE signature' }
$optional = $pe + 24
$magic = Read-U16 $optional
if ($magic -eq 0x20b) { $directories = $optional + 112 }
elseif ($magic -eq 0x10b) { $directories = $optional + 96 }
else { throw 'Unknown PE optional header' }
$certificateOffset = [int](Read-U32 ($directories + 32))
$certificateSize = [int](Read-U32 ($directories + 36))
if ($certificateOffset -le 0 -or $certificateSize -lt 8 -or [long]$certificateOffset + $certificateSize -gt $bytes.Length) { throw 'Missing PE certificate table' }
$end = $certificateOffset + $certificateSize
$count = 0
while ($certificateOffset -lt $end) {
  $length = [int](Read-U32 $certificateOffset)
  if ($length -lt 8 -or [long]$certificateOffset + $length -gt $end -or (Read-U16 ($certificateOffset + 6)) -ne 2) { throw 'Invalid PE certificate entry' }
  $blob = [byte[]]::new($length - 8)
  [Array]::Copy($bytes, $certificateOffset + 8, $blob, 0, $blob.Length)
  $cms = [System.Security.Cryptography.Pkcs.SignedCms]::new()
  $cms.Decode($blob)
  if ($cms.SignerInfos.Count -ne 1) { throw 'Expected one signer per certificate entry' }
  foreach ($signer in $cms.SignerInfos) {
    if ($signer.DigestAlgorithm.Value -cne '2.16.840.1.101.3.4.2.1') { throw 'Signature digest is not SHA-256' }
    $timestamp = @($signer.UnsignedAttributes | Where-Object { $_.Oid.Value -cin @('1.2.840.113549.1.9.16.2.14', '1.3.6.1.4.1.311.3.3.1') })
    if ($timestamp.Count -ne 1) { throw 'Missing RFC 3161 timestamp' }
    if (@($signer.UnsignedAttributes | Where-Object { $_.Oid.Value -ceq '1.3.6.1.4.1.311.2.4.1' }).Count -ne 0) { throw 'Nested signatures are not supported' }
  }
  $count++
  $certificateOffset += ($length + 7) -band (-bnot 7)
}
if ($certificateOffset -ne $end -or $count -ne 1) { throw 'Unexpected certificate table' }

if ($RequestDirectory -or $UnsignedFile) {
  Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class PackdeckPeDigest {
  [DllImport("wintrust.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CryptCATAdminAcquireContext2(out IntPtr context, IntPtr subsystem, string algorithm, IntPtr policy, uint flags);
  [DllImport("wintrust.dll", SetLastError = true)]
  static extern bool CryptCATAdminCalcHashFromFileHandle2(IntPtr context, SafeFileHandle file, ref uint size, byte[] hash, uint flags);
  [DllImport("wintrust.dll", SetLastError = true)]
  static extern bool CryptCATAdminReleaseContext(IntPtr context, uint flags);
  public static string Hash(string path) {
    IntPtr context;
    if (!CryptCATAdminAcquireContext2(out context, IntPtr.Zero, "SHA256", IntPtr.Zero, 0)) throw new Win32Exception(Marshal.GetLastWin32Error());
    try {
      using (var file = File.OpenRead(path)) {
        uint size = 0;
        if (!CryptCATAdminCalcHashFromFileHandle2(context, file.SafeFileHandle, ref size, null, 0) || size != 32) throw new Win32Exception(Marshal.GetLastWin32Error());
        var result = new byte[size];
        file.Position = 0;
        if (!CryptCATAdminCalcHashFromFileHandle2(context, file.SafeFileHandle, ref size, result, 0) || size != 32) throw new Win32Exception(Marshal.GetLastWin32Error());
        return BitConverter.ToString(result).Replace("-", "").ToLowerInvariant();
      }
    } finally { if (!CryptCATAdminReleaseContext(context, 0)) throw new Win32Exception(Marshal.GetLastWin32Error()); }
  }
}
'@
  if ($RequestDirectory) {
    $request = Get-Content -LiteralPath (Join-Path $RequestDirectory 'request.json') -Raw | ConvertFrom-Json
    $unsigned = Join-Path $RequestDirectory 'unsigned.exe'
  } else { $unsigned = $UnsignedFile }
  $actualUnsigned = (Get-FileHash -LiteralPath $unsigned -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($RequestDirectory -and $request.unsignedHash -cne $actualUnsigned) { throw 'Signing request input changed' }
  $inputDigest = [PackdeckPeDigest]::Hash((Resolve-Path -LiteralPath $unsigned).Path)
  $outputDigest = [PackdeckPeDigest]::Hash((Resolve-Path -LiteralPath $File).Path)
  if ($inputDigest -cne $outputDigest) { throw 'Signed file Authenticode digest differs from request' }
  if (-not $RequestDirectory) { Write-Output $inputDigest; return }
  $returnedDlls = @()
  $dllDirectory = Join-Path $RequestDirectory 'signed/dlls'
  # An if statement unrolls an empty array to $null, and strict mode refuses $null.Count, so wrap the whole statement.
  $returnedFiles = @(if (Test-Path -LiteralPath $dllDirectory) { Get-ChildItem -LiteralPath $dllDirectory -Force })
  if ($returnedFiles.Count -ne @($request.dlls).Count -or @($returnedFiles | Where-Object { $_.PSIsContainer }).Count -ne 0) { throw 'Unexpected signed DLL set' }
  foreach ($dll in @($request.dlls)) {
    if ($dll.name -cnotmatch '^owned-[0-9]{4}\.dll$') { throw 'Invalid signed DLL name' }
    $unsignedDll = Join-Path $RequestDirectory "dlls/$($dll.name)"
    $signed = Join-Path $dllDirectory $dll.name
    if ((Get-FileHash -LiteralPath $unsignedDll -Algorithm SHA256).Hash.ToLowerInvariant() -cne $dll.unsignedHash) { throw 'DLL input changed' }
    $digest = & pwsh -NoProfile -NonInteractive -File $PSCommandPath -File $signed -SignTool $SignTool -UnsignedFile $unsignedDll
    if ($LASTEXITCODE -ne 0 -or $digest -cnotmatch '^[0-9a-f]{64}$') { throw 'DLL signature or Authenticode digest failed' }
    $returnedDlls += @{ name = $dll.name; unsignedHash = $dll.unsignedHash; signedHash = (Get-FileHash -LiteralPath $signed -Algorithm SHA256).Hash.ToLowerInvariant(); authenticodeHash = $digest }
  }
  $response = @{ role = $request.role; nonce = $request.nonce; unsignedHash = $actualUnsigned; signedHash = (Get-FileHash -LiteralPath $File -Algorithm SHA256).Hash.ToLowerInvariant(); authenticodeHash = $inputDigest; dlls = $returnedDlls }
  $temporary = Join-Path $RequestDirectory 'response.tmp'
  $response | ConvertTo-Json -Compress -Depth 6 | Set-Content -LiteralPath $temporary -Encoding utf8NoBOM
  Move-Item -LiteralPath $temporary -Destination (Join-Path $RequestDirectory 'response.json')
}
Write-Output 'Signature, publisher, SHA-256 and RFC 3161 timestamp verified'
