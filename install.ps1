param(
  [string]$HerdrAppHome = $(if ($env:HERDR_APP_HOME) { $env:HERDR_APP_HOME } elseif ($env:XDG_CONFIG_HOME) { Join-Path $env:XDG_CONFIG_HOME "herdr-app" } else { Join-Path $HOME ".config\herdr-app" }),
  [switch]$WithLayout
)

$ErrorActionPreference = "Stop"
# Make a relative -HerdrAppHome absolute (from the current PowerShell folder).
$HerdrAppHome = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($HerdrAppHome)
$RepoRoot = (Resolve-Path -LiteralPath (Split-Path -Parent $MyInvocation.MyCommand.Path)).Path
$ModsSrcRoot = Join-Path $RepoRoot "mods"
$ModsDest = Join-Path $HerdrAppHome "mods"

New-Item -ItemType Directory -Force -Path $ModsDest | Out-Null
$ResolvedSrc = (Resolve-Path -LiteralPath $ModsSrcRoot).Path.TrimEnd('\', '/')
$ResolvedDst = (Resolve-Path -LiteralPath $ModsDest).Path.TrimEnd('\', '/')
if ($ResolvedSrc -ieq $ResolvedDst) {
  throw "Refusing to install: source mods folder and destination '$ModsDest' are the same directory."
}

function Sync-ModInPlace {
  param([string]$FromDir, [string]$ToDir)
  # Sync in place without deleting $ToDir itself so Herdr's Windows folder watcher stays attached and hot-reloads live.
  New-Item -ItemType Directory -Force -Path $ToDir | Out-Null
  $SrcRelSet = @{}
  Get-ChildItem -LiteralPath $FromDir -Recurse -Force | ForEach-Object {
    $Rel = $_.FullName.Substring($FromDir.Length).TrimStart('\', '/')
    $SrcRelSet[$Rel.ToLowerInvariant()] = $true
    $Target = Join-Path $ToDir $Rel
    if ($_.PSIsContainer) {
      New-Item -ItemType Directory -Force -Path $Target | Out-Null
    } else {
      New-Item -ItemType Directory -Force -Path (Split-Path -Parent $Target) | Out-Null
      Copy-Item -LiteralPath $_.FullName -Destination $Target -Force
    }
  }
  Get-ChildItem -LiteralPath $ToDir -Recurse -Force | Sort-Object { $_.FullName.Length } -Descending | ForEach-Object {
    $Rel = $_.FullName.Substring($ToDir.Length).TrimStart('\', '/')
    if (-not $SrcRelSet.ContainsKey($Rel.ToLowerInvariant()) -and $_.Name -notin @("herdr.d.ts", "gpui-kit.d.ts")) {
      Remove-Item -LiteralPath $_.FullName -Recurse -Force
    }
  }
}

$LockFile = Join-Path $ModsDest ".install-md-viewer.lockfile"
$LockStream = $null
for ($attempt = 0; $attempt -lt 40; $attempt++) {
  try {
    $LockStream = [System.IO.File]::Open(
      $LockFile,
      [System.IO.FileMode]::OpenOrCreate,
      [System.IO.FileAccess]::ReadWrite,
      [System.IO.FileShare]::None
    )
    break
  } catch {
    Start-Sleep -Milliseconds 250
  }
}
if ($null -eq $LockStream) {
  throw "Another herdr-markdown-viewer install is already running (lock: $LockFile)."
}

$Mods = @("file-viewer", "files-editor")
$HerdrCmd = Get-Command herdr-app -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
$HerdrExe = if ($HerdrCmd) { $HerdrCmd.Source } else { $null }

$Staged = @{}
$Backups = @{}
$HadExisting = @{}
$TouchedDst = @{}
$Committed = $false
$TmpLayout = $null

try {
  foreach ($Mod in $Mods) {
    $Src = Join-Path $ModsSrcRoot $Mod
    $Dst = Join-Path $ModsDest $Mod
    $Stage = Join-Path $ModsDest ".staging-$Mod-$PID"
    $Backup = Join-Path $ModsDest ".backup-$Mod-$PID"
    $Staged[$Mod] = $Stage
    $Backups[$Mod] = $Backup
    $HadExisting[$Mod] = (Test-Path -LiteralPath $Dst)
    $TouchedDst[$Mod] = $false

    if (Test-Path -LiteralPath $Stage) { Remove-Item -LiteralPath $Stage -Recurse -Force }
    if (Test-Path -LiteralPath $Backup) { Remove-Item -LiteralPath $Backup -Recurse -Force }
    Copy-Item -LiteralPath $Src -Destination $Stage -Recurse -Force

    if ($HerdrExe) {
      $PreOut = & cmd /c "`"$HerdrExe`" check `"$Stage`" 2>&1"
      if ($LASTEXITCODE -ne 0) {
        Write-Error ($PreOut -join "`n")
        throw "Pre-install 'herdr-app check' failed on staged $Mod; live mods left untouched."
      }
    }
    $GeneratedDts = Join-Path $Stage "gpui-kit.d.ts"
    if (Test-Path -LiteralPath $GeneratedDts) { Remove-Item -LiteralPath $GeneratedDts -Force }
  }

  foreach ($Mod in $Mods) {
    $Dst = Join-Path $ModsDest $Mod
    $Stage = $Staged[$Mod]
    $Backup = $Backups[$Mod]
    if ($HadExisting[$Mod]) {
      Copy-Item -LiteralPath $Dst -Destination $Backup -Recurse -Force
    }
    $TouchedDst[$Mod] = $true
    Sync-ModInPlace -FromDir $Stage -ToDir $Dst
    Remove-Item -LiteralPath $Stage -Recurse -Force -ErrorAction SilentlyContinue
  }

  foreach ($Mod in $Mods) {
    $Dst = Join-Path $ModsDest $Mod
    if ($HerdrExe) {
      $Out = & cmd /c "`"$HerdrExe`" check `"$Dst`" 2>&1"
      if ($LASTEXITCODE -ne 0) {
        Write-Error ($Out -join "`n")
        throw "herdr-app check failed for installed $Mod"
      }
      if ($Out) { Write-Host ($Out -join "`n") }
    }
    Write-Host "Installed $Mod -> $Dst"
  }

  $Committed = $true
  foreach ($Mod in $Mods) {
    $Backup = $Backups[$Mod]
    if ($Backup -and (Test-Path -LiteralPath $Backup)) {
      Remove-Item -LiteralPath $Backup -Recurse -Force -ErrorAction SilentlyContinue
    }
  }

  if ($WithLayout) {
    $LayoutsDest = Join-Path $HerdrAppHome "layouts"
    New-Item -ItemType Directory -Force -Path $LayoutsDest | Out-Null
    $LayoutDst = Join-Path $LayoutsDest "markdown-viewer.json"
    $TmpLayout = "$LayoutDst.tmp-$PID"
    if (-not (Test-Path -LiteralPath $LayoutDst)) {
      Copy-Item -LiteralPath (Join-Path $RepoRoot "layouts\markdown-viewer.json") -Destination $LayoutDst
      Write-Host "Installed layout -> $LayoutDst"
    } else {
      try {
        $Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
        $RawJson = [System.IO.File]::ReadAllText($LayoutDst, $Utf8NoBom)
        if ($RawJson.Length -gt 0 -and [int][char]$RawJson[0] -eq 0xFEFF) {
          $RawJson = $RawJson.Substring(1)
        }
        $HasDepth = (Get-Command ConvertFrom-Json).Parameters.ContainsKey("Depth")
        $LayoutObj = if ($HasDepth) { ConvertFrom-Json -InputObject $RawJson -Depth 64 } else { ConvertFrom-Json -InputObject $RawJson }
        $Handlers = @()
        if ($null -ne $LayoutObj.PSObject.Properties["link_handlers"] -and $LayoutObj.link_handlers) {
          $Handlers = @($LayoutObj.link_handlers)
        }
        if ($Handlers -notcontains "file-viewer") {
          $Handlers = @("file-viewer") + $Handlers
          if ($null -ne $LayoutObj.PSObject.Properties["link_handlers"]) {
            $LayoutObj.link_handlers = $Handlers
          } else {
            $LayoutObj | Add-Member -NotePropertyName "link_handlers" -NotePropertyValue $Handlers
          }
          [System.IO.File]::WriteAllText($TmpLayout, (($LayoutObj | ConvertTo-Json -Depth 64) + "`n"), $Utf8NoBom)
          Move-Item -LiteralPath $TmpLayout -Destination $LayoutDst -Force
          Write-Host "Added file-viewer link_handler -> $LayoutDst"
        } else {
          Write-Host "Skipped layout (already exists with file-viewer link_handler at $LayoutDst)"
        }
      } catch {
        Write-Host "Skipped layout (already exists at $LayoutDst)"
      }
    }
  }

  if ($HerdrExe) {
    Write-Host "Verified file-viewer and files-editor with 'herdr-app check' (0 errors)."
  }
} finally {
  if (-not $Committed) {
    foreach ($Mod in $Mods) {
      $Dst = Join-Path $ModsDest $Mod
      $Stage = $Staged[$Mod]
      $Backup = $Backups[$Mod]
      if ($Stage -and (Test-Path -LiteralPath $Stage)) {
        Remove-Item -LiteralPath $Stage -Recurse -Force -ErrorAction SilentlyContinue
      }
      $RestoreFailed = $false
      if ($TouchedDst[$Mod]) {
        if ($HadExisting[$Mod] -and $Backup -and (Test-Path -LiteralPath $Backup)) {
          try { Sync-ModInPlace -FromDir $Backup -ToDir $Dst } catch {
            $RestoreFailed = $true
            Write-Warning "Could not restore the previous $Mod. Your previous copy is kept at: $Backup"
          }
        } elseif (-not $HadExisting[$Mod] -and (Test-Path -LiteralPath $Dst)) {
          Remove-Item -LiteralPath $Dst -Recurse -Force -ErrorAction SilentlyContinue
        }
      }
      if (-not $RestoreFailed -and $Backup -and (Test-Path -LiteralPath $Backup)) {
        Remove-Item -LiteralPath $Backup -Recurse -Force -ErrorAction SilentlyContinue
      }
    }
  }
  if ($TmpLayout -and (Test-Path -LiteralPath $TmpLayout)) {
    Remove-Item -LiteralPath $TmpLayout -Force -ErrorAction SilentlyContinue
  }
  if ($null -ne $LockStream) {
    try { $LockStream.Close(); $LockStream.Dispose() } catch {}
    Remove-Item -LiteralPath $LockFile -Force -ErrorAction SilentlyContinue
  }
}
