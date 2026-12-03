param(
  [Parameter(Mandatory = $true)]
  [string]$Title
)

$ErrorActionPreference = "Stop"

Add-Type -AssemblyName System.Windows.Forms

[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)

$dialog = New-Object System.Windows.Forms.FolderBrowserDialog
$dialog.Description = $Title
$dialog.ShowNewFolderButton = $false
$owner = New-Object System.Windows.Forms.Form
$owner.ShowInTaskbar = $false
$owner.TopMost = $true
$owner.Opacity = 0
$owner.Width = 1
$owner.Height = 1
$owner.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen

try {
  $owner.Show()
  $owner.Activate()
  $result = $dialog.ShowDialog($owner)

  if ($result -eq [System.Windows.Forms.DialogResult]::OK) {
    $response = @{
      selected = $true
      path = $dialog.SelectedPath
    } | ConvertTo-Json -Compress
  } else {
    $response = @{
      selected = $false
    } | ConvertTo-Json -Compress
  }
} finally {
  $dialog.Dispose()
  $owner.Close()
  $owner.Dispose()
}

[Console]::Out.Write($response)
