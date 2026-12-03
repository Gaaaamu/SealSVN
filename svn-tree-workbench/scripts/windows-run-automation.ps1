param(
  [Parameter(Mandatory = $true)]
  [string]$ScriptPath,
  [Parameter(Mandatory = $true)]
  [string]$WorkingDirectory
)

$ErrorActionPreference = "Stop"
Set-Location -LiteralPath $WorkingDirectory
& $ScriptPath
$exitCode = $LASTEXITCODE
if ($null -eq $exitCode) { exit 0 }
exit $exitCode
