<#
.SYNOPSIS
Oikos on Windows: installs it with Docker Desktop, and updates it when you run it again.

.DESCRIPTION
First run:  checks Docker, asks for a time zone and your first admin, starts Oikos, waits until it answers and opens it.
Later runs: apply the settings file, fetch the newest Oikos and restart it. Your data stays.

Updates:    if you want, a Windows scheduled task runs a copy of this script once a day, as you and without administrator rights.
It makes a backup first, and goes back to the version before if the new one does not start.

It runs one container (atsob/oikos:all-in-one, with its own database). It writes to one folder of its own, by default
Oikos in your user folder:
    oikos.env     the settings (time zone, port, optional keys); change them and run this script again
    backups\      Oikos's own database backups
    update.log    what the automatic updates did
    secrets\      a copy of the key for two-factor sign-in, made on each later run
The database itself is in the Docker volume "oikos-data".

.PARAMETER Dir
The folder for the settings and backups.
.PARAMETER Port
The port to open Oikos on (first run only; later, change it in oikos.env).
.PARAMETER Version
A release such as v2026-12-31.3 instead of the newest one. Turns automatic updates off, as they would replace it.
.PARAMETER Name
The container's name, for a second Oikos on the same PC. Its data is then in the volume "<Name>-data"; give it its own -Dir and -Port too.
.PARAMETER Auto
Used by the scheduled task: asks nothing, and does nothing when there is no new release.
#>
[CmdletBinding()]
param(
    [string]$Dir = (Join-Path $HOME 'Oikos'),
    [int]$Port = 8443,
    [string]$Version = '',
    [string]$Name = 'oikos',
    [switch]$Auto
)
# Works in Windows PowerShell 5.1, which every Windows has, so: ASCII only, and no newer syntax.
# There, a native program that writes to its error stream stops a script set to 'Stop'. Docker does so in normal use, hence
# 'Continue', and every docker call that matters is checked by its exit code.
$ErrorActionPreference = 'Continue'

function Write-Log([string]$Text) {
    if ($Auto -and (Test-Path $Dir)) { [System.IO.File]::AppendAllText((Join-Path $Dir 'update.log'), "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')  $Text`r`n") }
}
function Say([string]$Text)  { Write-Host "==> $Text" -ForegroundColor Cyan; Write-Log $Text }
function Warn([string]$Text) { Write-Host "!!  $Text" -ForegroundColor Yellow; Write-Log $Text }
function Die([string]$Text)  { Write-Host "xx  $Text" -ForegroundColor Red; Write-Log $Text; exit 1 }
function Ask([string]$Question, [string]$Default) {
    $a = Read-Host "$Question [$Default]"
    if ([string]::IsNullOrWhiteSpace($a)) { return $Default }
    return $a.Trim()
}
function Get-Quiet([string[]]$DockerArgs) {        # docker's answer as text, or nothing when it fails
    $out = & docker @DockerArgs 2>$null
    if ($LASTEXITCODE -ne 0) { return $null }
    return (($out | Out-String).Trim())
}
function Test-PortBusy([int]$P) {
    $c = New-Object System.Net.Sockets.TcpClient
    try { $c.Connect('127.0.0.1', $P); return $true } catch { return $false } finally { $c.Close() }
}
function Get-OtherUserHint([int]$P) {              # Docker Desktop keeps each Windows user's containers apart, so this is all we can tell
    return "Does another Windows user of this PC already run Oikos? Then don't install it again: open https://localhost:$P and sign in with your own Oikos user."
}
function Read-NewPassword([string]$User) {
    while ($true) {
        $plain = @()
        foreach ($q in "Password for $User (at least 8 characters)", 'Again') {
            $plain += (New-Object System.Net.NetworkCredential('', (Read-Host $q -AsSecureString))).Password
        }
        if ($plain[0].Length -lt 8) { Warn 'At least 8 characters.'; continue }
        if ($plain[0] -cne $plain[1]) { Warn 'The two did not match.'; continue }
        return $plain[0]
    }
}
function Get-LocalZone {                           # Windows has its own names for time zones; these are the common ones
    $id = [System.TimeZoneInfo]::Local.Id
    if ($id -match '^[A-Za-z_]+/') { return $id }
    $map = @{
        'GTB Standard Time' = 'Europe/Athens'; 'FLE Standard Time' = 'Europe/Helsinki'; 'E. Europe Standard Time' = 'Europe/Chisinau'
        'W. Europe Standard Time' = 'Europe/Berlin'; 'Romance Standard Time' = 'Europe/Paris'; 'GMT Standard Time' = 'Europe/London'
        'Central Europe Standard Time' = 'Europe/Budapest'; 'Central European Standard Time' = 'Europe/Warsaw'
        'Turkey Standard Time' = 'Europe/Istanbul'; 'Israel Standard Time' = 'Asia/Jerusalem'; 'India Standard Time' = 'Asia/Kolkata'
        'China Standard Time' = 'Asia/Shanghai'; 'Tokyo Standard Time' = 'Asia/Tokyo'; 'Singapore Standard Time' = 'Asia/Singapore'
        'AUS Eastern Standard Time' = 'Australia/Sydney'; 'New Zealand Standard Time' = 'Pacific/Auckland'
        'Eastern Standard Time' = 'America/New_York'; 'Central Standard Time' = 'America/Chicago'
        'Mountain Standard Time' = 'America/Denver'; 'Pacific Standard Time' = 'America/Los_Angeles'
        'E. South America Standard Time' = 'America/Sao_Paulo'; 'South Africa Standard Time' = 'Africa/Johannesburg'
    }
    if ($map.ContainsKey($id)) { return $map[$id] }
    return 'UTC'
}

$Dir = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Dir)     # docker needs the full path
if ($Dir.Length -gt 3) { $Dir = $Dir.TrimEnd('\', '/') }
$volume = "$Name-data"
$tag = 'all-in-one'
if ($Version) { $tag = "$Version-all-in-one" }
$image = "atsob/oikos:$tag"

# -- 1. Docker ---------------------------------------------------------------------------------------------------------------
if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
    if (Test-PortBusy $Port) { Warn (Get-OtherUserHint $Port) }
    Die "Docker Desktop is needed. Install it from https://www.docker.com/products/docker-desktop/ , start it, and run this again."
}
$os = Get-Quiet @('info', '--format', '{{.OSType}}')
if ($Auto) {                                       # just after signing in, Docker Desktop is still starting
    for ($i = 0; $i -lt 40 -and -not $os; $i++) { Start-Sleep -Seconds 15; $os = Get-Quiet @('info', '--format', '{{.OSType}}') }
}
if (-not $os -and -not $Auto -and (Test-PortBusy $Port)) { Warn (Get-OtherUserHint $Port) }
if (-not $os) { Die 'Docker is installed but not running. Start Docker Desktop, wait until it says it is running, and run this again.' }
if ($os -ne 'linux') { Die 'Docker Desktop is set to Windows containers. Right-click its icon near the clock, choose "Switch to Linux containers", and run this again.' }

# -- 2. what is there already ------------------------------------------------------------------------------------------------
$hasContainer = [bool](Get-Quiet @('ps', '-aq', '--filter', "name=^/?$Name$"))
$hasData = [bool](Get-Quiet @('volume', 'ls', '-q', '--filter', "name=^$volume$"))
if ($hasContainer) {
    $mounts = Get-Quiet @('inspect', '-f', '{{range .Mounts}}{{.Name}} {{end}}', $Name)
    if (($mounts -split '\s+') -notcontains $volume) {
        Die "There is already a container called '$Name' that this script did not make. Nothing was changed. To install a second Oikos, use -Name."
    }
}
$envFile = Join-Path $Dir 'oikos.env'
$unfinished = Join-Path $Dir 'setup-unfinished.txt'      # there from the first start until the first admin exists
if (Test-Path $unfinished) { $hasData = $false }
$backups = Join-Path $Dir 'backups'
$secrets = Join-Path $Dir 'secrets'
$failedFile = Join-Path $Dir 'update-failed.txt'         # the image that did not start: automatic updates skip it
$newSettings = -not (Test-Path $envFile)
if ($Auto -and ($newSettings -or -not $hasData -or -not $hasContainer)) { Die 'Automatic update: Oikos is not installed here. Run the install script.' }
if (-not $newSettings -and -not $hasData -and -not (Test-Path $unfinished)) { Warn "The settings are in $envFile, but there is no data yet: starting with an empty Oikos." }

# -- 3. the image, before anything is changed ---------------------------------------------------------------------------------
if (-not $Auto) { Say 'Downloading Oikos (the first time takes a few minutes)' }
if ($Auto) { & docker pull -q $image 2>&1 | Out-Null } else { & docker pull $image }
if ($LASTEXITCODE -ne 0) { Die 'The download failed. Nothing was changed.' }
$newImage = Get-Quiet @('image', 'inspect', '-f', '{{.Id}}', $image)
$oldImage = $null
if ($hasContainer) { $oldImage = Get-Quiet @('inspect', '-f', '{{.Image}}', $Name) }
if ($Auto) {
    if ($newImage -eq $oldImage) { Write-Host 'Oikos is up to date.'; exit 0 }
    if ((Test-Path $failedFile) -and ([System.IO.File]::ReadAllText($failedFile).Trim() -eq $newImage)) { Write-Host 'This release did not start before; waiting for the next one.'; exit 0 }
    if ((Get-Quiet @('inspect', '-f', '{{.State.Running}}', $Name)) -ne 'true') { Write-Host 'Oikos is stopped; not updating it.'; exit 0 }
    Say 'A new release is available'
}

# -- 4. settings --------------------------------------------------------------------------------------------------------------
New-Item -ItemType Directory -Force -Path $Dir, $backups | Out-Null
if (-not (Test-Path $backups)) { Die "Could not make the folder $backups." }
if ($newSettings) {
    while ($true) {
        $zone = Ask 'Time zone' (Get-LocalZone)
        if ($zone -match '^[A-Za-z0-9_+/-]+$') {
            & docker run --rm --network none --entrypoint python $image -c 'import sys,zoneinfo; zoneinfo.ZoneInfo(sys.argv[1])' $zone 2>$null | Out-Null
            if ($LASTEXITCODE -eq 0) { break }
        }
        Warn 'Not a time zone. Write it like Europe/Athens or America/New_York.'
    }
    $bind = '127.0.0.1'
    if ((Ask 'Open Oikos from your phone and other computers at home too? (y/n)' 'n') -match '^[Yy]') { $bind = '0.0.0.0' }
    $autoUpdate = 'no'
    if (-not $Version -and (Ask 'Update Oikos automatically when there is a new release? (y/n)' 'y') -match '^[Yy]') { $autoUpdate = 'yes' }
    $names = @()
    try {
        $pc = [System.Net.Dns]::GetHostName()
        $names += $pc, "$pc.local"
        $names += [System.Net.Dns]::GetHostAddresses($pc) | Where-Object { $_.AddressFamily -eq 'InterNetwork' -and $_.ToString() -notmatch '^(127|169\.254)\.' } | ForEach-Object { $_.ToString() }
    } catch { Write-Verbose 'no network name' }
    $lines = @(
        '# Oikos settings. After a change, run the install script again.'
        '# One NAME=value per line, without quotes or spaces around the =. A line that starts with # is not used.'
        "DB_TIMEZONE=$zone"
        "OIKOS_PORT=$Port"
        '# 127.0.0.1 = only this PC can open Oikos; 0.0.0.0 = other devices in your network too'
        "OIKOS_BIND=$bind"
        '# names and addresses in the HTTPS certificate, which is made on the first start'
        "OIKOS_HOSTS=$(($names | Select-Object -Unique) -join ',')"
        '# yes = once a day, look for a new release and install it, after a backup; no = only when you run the script'
        "OIKOS_AUTO_UPDATE=$autoUpdate"
        ''
        '# Optional services: remove the # and add your key'
        '#EODHD_API_KEY='
        '#FRED_API_KEY='
        '#TELEGRAM_BOT_TOKEN='
        '#TELEGRAM_CHAT_ID='
        '# AI assistant: a local model with Ollama installed on this PC ...'
        '#AI_PROVIDER=ollama'
        '#OLLAMA_IP=host.docker.internal'
        '# ... or Claude'
        '#AI_PROVIDER=anthropic'
        '#ANTHROPIC_API_KEY='
    )
    [System.IO.File]::WriteAllLines($envFile, [string[]]$lines)       # UTF-8 without a byte-order mark
}
$set = @{}
foreach ($l in [System.IO.File]::ReadAllLines($envFile)) {
    if ($l -match '^\s*([A-Z_]+)=(.*)$') { $set[$Matches[1]] = $Matches[2].Trim() }
}
$webPort = 8443
if ($set['OIKOS_PORT']) { $webPort = $set['OIKOS_PORT'] -as [int] }
if (-not $webPort -or $webPort -lt 1 -or $webPort -gt 65535) { Die "OIKOS_PORT in $envFile is not a port number." }
$bind = '127.0.0.1'
if ($set['OIKOS_BIND']) { $bind = $set['OIKOS_BIND'] }
if ((Get-Quiet @('port', $Name, '8443')) -notmatch ":$webPort(\s|$)" -and (Test-PortBusy $webPort)) {      # before anything is stopped
    if (-not $hasContainer) { Warn (Get-OtherUserHint $webPort) }
    Die "Port $webPort is already in use. If it is another program, change OIKOS_PORT in $envFile (for example to 8444) and run this again."
}

$admin = ''
$password = ''
if (-not $hasData) {
    $admin = Ask 'First admin username' 'admin'
    $password = Read-NewPassword $admin
}

# -- 5. start -----------------------------------------------------------------------------------------------------------------
function Stop-Oikos {                              # with time for the database to close properly
    & docker stop -t 60 $Name 2>&1 | Out-Null
    & docker rm $Name 2>&1 | Out-Null
    if (Get-Quiet @('ps', '-aq', '--filter', "name=^/?$Name$")) { Die "Could not remove the old container '$Name'. Your data is safe. Restart Docker Desktop and run this again." }
}
function Start-Oikos([string]$Image, [bool]$WithAdmin) {        # true when it was started
    $a = @('run', '-d', '--name', $Name, '--restart', 'unless-stopped', '--shm-size=256m', '--stop-timeout=60',
           '-p', "${bind}:${webPort}:8443", '-v', "${volume}:/data", '-v', "${backups}:/data/backups", '--env-file', $envFile)
    if ($WithAdmin) {                              # names only: docker takes the values from this process, so they are on no command line
        $env:ADMIN_USERNAME = $admin
        $env:ADMIN_PASSWORD = $password
        $a += '-e', 'ADMIN_USERNAME', '-e', 'ADMIN_PASSWORD'
    }
    $a += $Image
    & docker @a | Out-Null
    $code = $LASTEXITCODE
    Remove-Item Env:ADMIN_USERNAME, Env:ADMIN_PASSWORD -ErrorAction SilentlyContinue
    if ($code -ne 0) { & docker rm $Name 2>&1 | Out-Null }       # made but not started, e.g. the port is taken
    return ($code -eq 0)
}
function Wait-Oikos {                              # true when it answers
    Say 'Waiting until it answers (a minute or two)'
    for ($i = 0; $i -lt 120; $i++) {
        $state = Get-Quiet @('inspect', '-f', '{{.State.Health.Status}} {{.RestartCount}}', $Name)
        if ($state -like 'healthy*') { return $true }
        if ($state -match ' ([3-9]|\d\d+)$') { break }        # it keeps stopping
        Start-Sleep -Seconds 3
    }
    return $false
}
function Start-First([bool]$WithAdmin) {           # start and wait, or stop the script with the reason
    if (-not (Start-Oikos $image $WithAdmin)) {
        Die 'Docker could not start Oikos; the reason is in the lines above. Your settings and data are kept: run this again after fixing it.'
    }
    if (-not (Wait-Oikos)) {
        & docker logs --tail 25 $Name
        Die "Oikos did not start; its last lines are above. All of them: docker logs $Name"
    }
}

$updating = $hasContainer -and $hasData -and $oldImage -ne $newImage
if ($hasContainer) {
    & docker cp "${Name}:/data/secrets/mfa.key" (Join-Path $Dir 'mfa.key.new') 2>&1 | Out-Null
    if ($LASTEXITCODE -eq 0) {
        New-Item -ItemType Directory -Force -Path $secrets | Out-Null
        Move-Item -Force (Join-Path $Dir 'mfa.key.new') (Join-Path $secrets 'mfa.key')
    }
    if ($newSettings) {                            # installed by hand before: its backups are in the volume, bring them along
        & docker cp "${Name}:/data/backups/." $backups 2>&1 | Out-Null
        if ($LASTEXITCODE -ne 0) { Die "Could not copy the earlier backups to $backups. Nothing was changed." }
    }
    if ($updating -and (Get-Quiet @('inspect', '-f', '{{.State.Running}}', $Name)) -eq 'true') {
        Say 'Making a backup first'
        $dump = "before_update_$(Get-Date -Format 'yyyyMMdd_HHmmss').dump"
        # no double quotes in here: Windows PowerShell 5.1 loses them on the way to docker
        & docker exec $Name sh -c "PGPASSWORD=`$(cat /data/secrets/db_password) pg_dump -h 127.0.0.1 -U oikos -N oikos_recover -Fc -f /data/backups/$dump Oikos" 2>&1 | Out-Null
        if ($LASTEXITCODE -ne 0) {
            if ($Auto) { Die 'The backup before the update failed, so Oikos was not updated. It is still running.' }
            Warn 'The backup failed.'
            if ((Ask 'Update without a backup? (y/n)' 'n') -notmatch '^[Yy]') { Die 'Oikos was not updated. It is still running.' }
        }
    }
    Say 'Stopping the running Oikos'
    Stop-Oikos
}
for ($i = 0; $i -lt 10 -and (Test-PortBusy $webPort); $i++) { Start-Sleep -Seconds 1 }     # Docker may need a moment to let go of it
if (Test-PortBusy $webPort) {
    if (-not $hasContainer) { Warn (Get-OtherUserHint $webPort) }
    Die "Port $webPort is already in use. If it is another program, change OIKOS_PORT in $envFile (for example to 8444) and run this again."
}
Say 'Starting Oikos'
if (-not $hasData) { [System.IO.File]::WriteAllText($unfinished, 'The first start of Oikos has not finished. Run the install script again.') }
if ($updating) {
    if (-not ((Start-Oikos $image $false) -and (Wait-Oikos))) {
        Warn 'The new release did not start. Going back to the one before'
        [System.IO.File]::WriteAllText($failedFile, $newImage)
        & docker logs --tail 25 $Name 2>&1 | Out-File (Join-Path $Dir 'update-failed.log')
        Stop-Oikos
        if ((Start-Oikos $oldImage $false) -and (Wait-Oikos)) { Die "Oikos runs again, on the release before. The reason is in $(Join-Path $Dir 'update-failed.log')" }
        Die "Oikos does not start on the release before either. Your data is kept, and there is a backup in $backups. See: docker logs $Name"
    }
    Remove-Item $failedFile -ErrorAction SilentlyContinue
} else {
    Start-First (-not $hasData)
}
if (-not $hasData) {
    $password = ''
    Remove-Item $unfinished
    Say 'Your account is made; starting once more without its password in the settings of the container'
    Stop-Oikos
    Start-First $false
}

if ($updating) {
    & docker image rm $oldImage 2>&1 | Out-Null    # the version before, over a gigabyte; docker keeps it if something else uses it
}

if ($Auto) { Say 'Updated'; exit 0 }

# -- 6. automatic updates ------------------------------------------------------------------------------------------------------
$task = "Oikos update ($Name)"
$copy = Join-Path $Dir 'update-oikos.ps1'
if ($PSCommandPath -and $PSCommandPath -ne $copy) { Copy-Item -Force $PSCommandPath $copy }
$autoUpdate = ($set['OIKOS_AUTO_UPDATE'] -eq 'yes') -and -not $Version
if ($Version -and $set['OIKOS_AUTO_UPDATE'] -eq 'yes') { Warn "Automatic updates are off while you stay on $Version. Run the script without -Version to turn them on again." }
try {
    if ($autoUpdate) {
        $run = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$copy`" -Auto -Dir `"$Dir`" -Name $Name"
        $what = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $run
        $when = New-ScheduledTaskTrigger -Daily -At '05:00'
        # a PC that was off at that hour catches up later; on battery too, as most laptops would otherwise never update
        $how = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Hours 1)
        Register-ScheduledTask -TaskName $task -Action $what -Trigger $when -Settings $how -Force -ErrorAction Stop | Out-Null
    } elseif (Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue) {
        Unregister-ScheduledTask -TaskName $task -Confirm:$false -ErrorAction Stop
    }
} catch {
    Warn "Could not set the automatic updates: $($_.Exception.Message)"
    Warn 'Oikos itself is fine. Update it by running this script again.'
    $autoUpdate = $false
}

# -- 7. done ------------------------------------------------------------------------------------------------------------------
$url = "https://localhost:$webPort"
Write-Host ''
Say "Oikos is running: $url"
if (-not $hasData) {
    Write-Host "    Sign in as: $admin"
    Write-Host '    Admins set up two-factor sign-in at the first sign-in: have an authenticator app ready.'
}
Write-Host '    The browser warns about the certificate the first time, as it was made on this PC: choose to continue.'
if ($bind -ne '127.0.0.1') { Write-Host "    From other devices: https://$([System.Net.Dns]::GetHostName()):$webPort, or this PC's address. Allow it if Windows Firewall asks." }
Write-Host "    Settings and backups: $Dir"
if ($autoUpdate) { Write-Host '    Updates: automatic, once a day. To turn them off, set OIKOS_AUTO_UPDATE=no in oikos.env and run this script again.' }
else { Write-Host '    Update later: run this script again.' }
try { Start-Process $url -ErrorAction Stop } catch { Write-Verbose 'no browser to open' }
