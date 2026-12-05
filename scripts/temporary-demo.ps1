param(
  [switch]$Sweep,
  [ValidatePattern('^[0-9a-f]{32}$')][string]$SessionId,
  [int]$OwnerProcessId,
  [long]$OwnerStarted
)

$ErrorActionPreference = 'Stop'
$runtime = Join-Path (Split-Path -Parent $PSScriptRoot) '.runtime'
$sessions = Join-Path $runtime 'temporary-demos'
$markerName = 'launcher-session.json'

function Assert-PlainDirectory([IO.DirectoryInfo]$Directory) {
  if ($Directory.Attributes -band [IO.FileAttributes]::ReparsePoint) {
    throw "Reparse point in temporary demo storage: $($Directory.FullName)"
  }
}

function Find-Process([int]$ProcessId, [long]$Started) {
  try {
    $process = Get-Process -Id $ProcessId -ErrorAction SilentlyContinue
    if ($process -and $process.StartTime.ToUniversalTime().Ticks -eq $Started -and -not $process.HasExited) { return $process }
  } catch [InvalidOperationException] {
    # The process exited while its start time was being read.
  }
}

function Remove-DemoEntries([IO.DirectoryInfo]$Directory, [string]$Prefix, [string]$Keep = '') {
  Assert-PlainDirectory $Directory
  foreach ($entry in $Directory.GetFileSystemInfos()) {
    if ($entry.Name -eq $Keep) { continue }
    if (-not $entry.FullName.StartsWith($Prefix, [StringComparison]::OrdinalIgnoreCase) -or
        ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
      throw "Unexpected entry in temporary demo storage: $($entry.FullName)"
    }
    if ($entry -is [IO.DirectoryInfo]) { Remove-DemoEntries $entry $Prefix }
    $entry.Delete()
  }
}

function Remove-DemoSession([string]$Id) {
  if ($Id -cnotmatch '^[0-9a-f]{32}$') { throw 'Invalid temporary demo identifier.' }
  $directory = [IO.DirectoryInfo]::new((Join-Path $sessions $Id))
  if (-not $directory.Exists) { return }
  Assert-PlainDirectory ([IO.DirectoryInfo]::new($runtime))
  Assert-PlainDirectory ([IO.DirectoryInfo]::new($sessions))
  Assert-PlainDirectory $directory
  if ($directory.Parent.FullName -ne [IO.Path]::GetFullPath($sessions)) { throw 'Invalid temporary demo directory.' }

  $marker = [IO.FileInfo]::new((Join-Path $directory.FullName $markerName))
  if (-not $marker.Exists -or ($marker.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return }
  $lease = Get-Content -LiteralPath $marker.FullName -Raw | ConvertFrom-Json
  if ($lease.id -cne $Id) { return }

  for ($attempt = 0; $attempt -lt 50; $attempt++) {
    try {
      # Keep the marker until the database files are gone so a later launch can retry.
      Remove-DemoEntries $directory ($directory.FullName + '\') $markerName
      $marker.Delete()
      $directory.Delete()
      return
    } catch [IO.IOException] {
      if ($attempt -eq 49) { throw }
      Start-Sleep -Milliseconds 200
    }
  }
}

if ($Sweep) {
  if (-not (Test-Path -LiteralPath $sessions -PathType Container)) { return }
  Assert-PlainDirectory ([IO.DirectoryInfo]::new($runtime))
  Assert-PlainDirectory ([IO.DirectoryInfo]::new($sessions))
  foreach ($entry in Get-ChildItem -LiteralPath $sessions -Directory) {
    if ($entry.Name -cnotmatch '^[0-9a-f]{32}$' -or ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint)) { continue }
    try {
      $marker = [IO.FileInfo]::new((Join-Path $entry.FullName $markerName))
      if (-not $marker.Exists -or ($marker.Attributes -band [IO.FileAttributes]::ReparsePoint)) { continue }
      $lease = Get-Content -LiteralPath $marker.FullName -Raw | ConvertFrom-Json
      if ($lease.id -cne $entry.Name -or (Find-Process $lease.ownerId $lease.ownerStarted) -or
          (Find-Process $lease.watcherId $lease.watcherStarted)) { continue }
      Remove-DemoSession $entry.Name
    } catch { Write-Warning "临时演示目录清理失败：$($entry.FullName)。$($_.Exception.Message)" }
  }
  return
}

if (-not $SessionId -or $OwnerProcessId -le 0 -or $OwnerStarted -le 0) { throw 'Missing temporary demo owner.' }
$owner = Find-Process $OwnerProcessId $OwnerStarted
if (-not $owner) { return }
$watcher = Get-Process -Id $PID
try {
  Assert-PlainDirectory ([IO.DirectoryInfo]::new($runtime))
  New-Item -ItemType Directory -Path $sessions -Force | Out-Null
  Assert-PlainDirectory ([IO.DirectoryInfo]::new($sessions))
  $directory = New-Item -ItemType Directory -Path (Join-Path $sessions $SessionId)
  $record = @{
    id = $SessionId
    ownerId = $OwnerProcessId
    ownerStarted = $OwnerStarted
    watcherId = $PID
    watcherStarted = $watcher.StartTime.ToUniversalTime().Ticks
  } | ConvertTo-Json -Compress
  # Publishing the marker tells the launcher that cleanup is registered.
  $pending = Join-Path $directory.FullName 'launcher-session.pending'
  Set-Content -LiteralPath $pending -Value $record -Encoding Ascii
  Move-Item -LiteralPath $pending -Destination (Join-Path $directory.FullName $markerName)
  $owner.WaitForExit()
  Remove-DemoSession $SessionId
} catch {
  Add-Content -LiteralPath (Join-Path $runtime 'temp-demo-cleanup.log') -Value "$(Get-Date -Format o) $SessionId $($_.Exception.Message)"
  exit 1
} finally {
  $owner.Dispose()
  $watcher.Dispose()
}
