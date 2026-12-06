# Registers the bot to start automatically with Windows and to restart if it
# stops. Run this once from an elevated PowerShell:
#
#   powershell -ExecutionPolicy Bypass -File C:\fortnite-pirate-bot\scripts\install-autostart.ps1
#
# The task runs as the current user with a non-interactive token (S4U), so no
# password is stored and no console window appears.

#Requires -RunAsAdministrator

$ErrorActionPreference = 'Stop'

$TaskName = 'FortnitePirateBot'
$ProjectDir = Split-Path -Parent $PSScriptRoot
$NodeExe = (Get-Command node -ErrorAction Stop).Source
$UserId = "$env:USERDOMAIN\$env:USERNAME"
$Supervisor = Join-Path $ProjectDir 'scripts\supervisor.js'

if (-not (Test-Path $Supervisor)) {
    throw "Supervisor not found at $Supervisor"
}

Write-Host "Project: $ProjectDir"
Write-Host "Node:    $NodeExe"
Write-Host "Task:    $TaskName ($UserId)"

$action = New-ScheduledTaskAction `
    -Execute $NodeExe `
    -Argument 'scripts\supervisor.js' `
    -WorkingDirectory $ProjectDir

$startupTrigger = New-ScheduledTaskTrigger -AtStartup
$logonTrigger = New-ScheduledTaskTrigger -AtLogOn -User $UserId

$principal = New-ScheduledTaskPrincipal `
    -UserId $UserId `
    -LogonType S4U `
    -RunLevel Limited

$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -DontStopOnIdleEnd `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -RestartCount 999 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -StartWhenAvailable `
    -MultipleInstances IgnoreNew

Register-ScheduledTask `
    -TaskName $TaskName `
    -Description 'Personal Fortnite Pirate Shop claim bot (supervised).' `
    -Action $action `
    -Trigger @($startupTrigger, $logonTrigger) `
    -Principal $principal `
    -Settings $settings `
    -Force | Out-Null

Write-Host 'Scheduled task registered.'
Write-Host 'Starting it now...'
Start-ScheduledTask -TaskName $TaskName

Start-Sleep -Seconds 12

$task = Get-ScheduledTask -TaskName $TaskName
$info = Get-ScheduledTaskInfo -TaskName $TaskName

Write-Host ''
Write-Host "State:        $($task.State)"
Write-Host "Last result:  $($info.LastTaskResult)"
Write-Host "Next run:     $($info.NextRunTime)"
Write-Host ''
Write-Host 'Checking health endpoint...'

$healthy = $false
for ($i = 0; $i -lt 20; $i++) {
    try {
        $health = Invoke-RestMethod -Uri 'http://127.0.0.1:3000/health' -TimeoutSec 3
        if ($health.status -eq 'ok') {
            $healthy = $true
            $health | ConvertTo-Json -Depth 5
            break
        }
    } catch {
        Start-Sleep -Seconds 2
    }
}

if (-not $healthy) {
    Write-Warning 'The health endpoint is not responding yet. Check logs\supervisor.log.'
    exit 1
}

Write-Host ''
Write-Host 'Done. The bot will now start when Windows starts and restart if it crashes.'
