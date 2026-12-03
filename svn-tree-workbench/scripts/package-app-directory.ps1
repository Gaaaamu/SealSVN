param(
  [Parameter(Mandatory = $true)][string]$SourcePath,
  [Parameter(Mandatory = $true)][string]$DestinationPath
)
$ErrorActionPreference = 'Stop'
$packageSource = (Resolve-Path -LiteralPath $SourcePath).Path
$packageDestination = [IO.Path]::GetFullPath($DestinationPath)
if (Test-Path -LiteralPath $packageDestination) {
  throw "App directory artifact already exists: $packageDestination"
}
Add-Type -AssemblyName System.IO.Compression.FileSystem
[IO.Compression.ZipFile]::CreateFromDirectory($packageSource, $packageDestination, [IO.Compression.CompressionLevel]::Optimal, $false)
