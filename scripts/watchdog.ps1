<#
.SYNOPSIS
  Unbreakable Watchdog Supervisor for delphi-scout Catalyst-Clock Autopilot.
.DESCRIPTION
  Launches `node dist/cli.js autopilot --live --interval 15 --max-per-cycle 2`,
  monitors `logs/autopilot-heartbeat.json` for stalled loops (> 2x interval),
  respects `logs/KILL_SWITCH` and safety pauses, and auto-restarts with
  exponential backoff on crash or hang.
#>
param(
  [int]$IntervalMinutes = 15,
  [int]$MaxPerCycle = 2,
  [int]$CheckSeconds = 30
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $RepoRoot

$HeartbeatPath = Join-Path $RepoRoot "logs\autopilot-heartbeat.json"
$KillSwitchPath = Join-Path $RepoRoot "logs\KILL_SWITCH"
$WatchdogLogPath = Join-Path $RepoRoot "logs\watchdog.log"
$StallLimitMinutes = [Math]::Max(10, ($IntervalMinutes * 2) + 2)

function Write-WatchdogLog {
  param([string]$Message)
  $ts = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")
  $line = "[$ts] $Message"
  Write-Host $line
  Add-Content -Path $WatchdogLogPath -Value $line -ErrorAction SilentlyContinue
}

$backoffSec = 5
$maxBackoffSec = 60

Write-WatchdogLog "Watchdog started (interval=${IntervalMinutes}m, maxPerCycle=${MaxPerCycle}, stallLimit=${StallLimitMinutes}m)."

while ($true) {
  if (Test-Path $KillSwitchPath) {
    Write-WatchdogLog "KILL_SWITCH detected at $KillSwitchPath. Watchdog standing by."
    Start-Sleep -Seconds $CheckSeconds
    continue
  }

  $startedAt = Get-Date
  $argsList = @("dist/cli.js", "autopilot", "--live", "--interval", "$IntervalMinutes", "--max-per-cycle", "$MaxPerCycle")
  Write-WatchdogLog "Starting daemon: node $($argsList -join ' ')"
  $proc = Start-Process -FilePath "node" -ArgumentList $argsList -WorkingDirectory $RepoRoot -PassThru -NoNewWindow

  $stalled = $false
  $safetyPaused = $false

  while (-not $proc.HasExited) {
    Start-Sleep -Seconds $CheckSeconds

    if (Test-Path $KillSwitchPath) {
      Write-WatchdogLog "KILL_SWITCH detected while running — stopping PID $($proc.Id)."
      Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
      break
    }

    if (Test-Path $HeartbeatPath) {
      try {
        $hb = Get-Content $HeartbeatPath -Raw | ConvertFrom-Json
        if ($hb.pausedReason) {
          Write-WatchdogLog "Autopilot safety-paused: $($hb.pausedReason). Not auto-restarting."
          $safetyPaused = $true
          break
        }
        if ($hb.at) {
          $hbTime = [DateTimeOffset]::Parse($hb.at).UtcDateTime
          $ageMin = ((Get-Date).ToUniversalTime() - $hbTime).TotalMinutes
          $uptimeMin = ((Get-Date) - $startedAt).TotalMinutes
          if ($uptimeMin -gt 5 -and $ageMin -gt $StallLimitMinutes) {
            Write-WatchdogLog "STALL DETECTED: heartbeat age $([Math]::Round($ageMin, 1))m > ${StallLimitMinutes}m (PID $($proc.Id)). Restarting..."
            Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
            $stalled = $true
            break
          }
        }
      } catch {
        # Ignore transient read while atomic rename is occurring
      }
    }
  }

  if ($safetyPaused) {
    Write-WatchdogLog "Watchdog exiting cleanly because autopilot entered PAUSED_SAFETY."
    exit 0
  }

  $ranForSec = ((Get-Date) - $startedAt).TotalSeconds
  if ($ranForSec -ge 300) {
    $backoffSec = 5
  }

  $exitCode = if ($proc.HasExited) { $proc.ExitCode } else { -1 }
  Write-WatchdogLog "Daemon stopped (exitCode=$exitCode, stalled=$stalled, uptime=$([Math]::Round($ranForSec, 0))s). Restarting in ${backoffSec}s..."
  Start-Sleep -Seconds $backoffSec
  $backoffSec = [Math]::Min($maxBackoffSec, $backoffSec * 2)
}
