# Starts only this project's server and HTTPS tunnel; Enter stops both.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

function Find-Program {
    param([string]$Name, [string[]]$Fallbacks)
    foreach ($candidate in $Fallbacks) {
        if ($candidate -and (Test-Path -LiteralPath $candidate -PathType Leaf)) { return $candidate }
    }
    $resolved = Get-Command $Name -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($resolved) { return $resolved.Source }
    return $null
}

function Stop-OwnedProcess {
    param([System.Diagnostics.Process]$Process)
    try {
        if ($null -ne $Process) {
            $Process.Refresh()
            if (-not $Process.HasExited) {
                # /T includes the terminal shell owned by this server. Never match by name.
                & "$env:SystemRoot\System32\taskkill.exe" /PID $Process.Id /T /F 2>&1 | Out-Null
            }
        }
    } catch {
        Write-Warning "Impossibile confermare l'arresto del processo $($Process.Id): $($_.Exception.Message)"
    }
}

$serverProcess = $null
$tunnelProcess = $null
$previousBind = $env:REMOTE_TERMINAL_BIND
$previousOrigins = $env:REMOTE_TERMINAL_ORIGINS
$previousLocation = Get-Location
$exitCode = 0

try {
    Set-Location -LiteralPath $PSScriptRoot
    $nodePath = Find-Program 'node.exe' @("$env:ProgramFiles\nodejs\node.exe")
    $npmPath = Find-Program 'npm.cmd' @("$env:ProgramFiles\nodejs\npm.cmd")
    $tunnelPath = Find-Program 'cloudflared.exe' @("${env:ProgramFiles(x86)}\cloudflared\cloudflared.exe", "$env:ProgramFiles\cloudflared\cloudflared.exe")
    if (-not $nodePath -or -not $npmPath) { throw 'Installa Node.js 22 o successivo da https://nodejs.org/ e riapri il programma.' }
    $nodeVersion = & $nodePath --version
    if ($LASTEXITCODE -ne 0 -or $nodeVersion -notmatch '^v(\d+)' -or [int]$matches[1] -lt 22) { throw 'Serve Node.js versione 22 o successiva.' }
    if (-not $tunnelPath) { throw 'Cloudflared non trovato. Installalo dalla guida Cloudflare e riapri il programma.' }

    $port = 8787
    if ($env:REMOTE_TERMINAL_PORT) {
        $parsedPort = 0
        if (-not [int]::TryParse($env:REMOTE_TERMINAL_PORT, [ref]$parsedPort) -or $parsedPort -lt 1024 -or $parsedPort -gt 65535) { throw 'REMOTE_TERMINAL_PORT deve essere un numero tra 1024 e 65535.' }
        $port = $parsedPort
    }
    $probe = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, $port)
    try { $probe.Start() } catch { throw "La porta $port e' gia' occupata. Chiudi la precedente istanza e riprova." } finally { $probe.Stop() }

    $dependencyPaths = @('node_modules\node-pty\package.json', 'node_modules\ws\package.json', 'node_modules\@xterm\xterm\package.json', 'node_modules\@xterm\addon-fit\package.json')
    $missingDependency = $dependencyPaths | Where-Object { -not (Test-Path -LiteralPath (Join-Path $PSScriptRoot $_)) }
    if ($missingDependency) {
        Write-Host 'Primo avvio: installazione delle dipendenze...' -ForegroundColor Cyan
        if (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'package-lock.json')) { & $npmPath ci } else { & $npmPath install }
        if ($LASTEXITCODE -ne 0) { throw 'Installazione non riuscita. Controlla la connessione e i messaggi qui sopra.' }
    }

    $localDirectory = Join-Path $PSScriptRoot '.local'
    New-Item -ItemType Directory -Path $localDirectory -Force | Out-Null
    $runStamp = Get-Date -Format 'yyyyMMdd-HHmmss-fff'
    $serverOutput = Join-Path $localDirectory "server-$runStamp.log"
    $serverError = Join-Path $localDirectory "server-$runStamp.error.log"
    $tunnelOutput = Join-Path $localDirectory "tunnel-$runStamp.log"
    $tunnelError = Join-Path $localDirectory "tunnel-$runStamp.error.log"
    $env:REMOTE_TERMINAL_BIND = '127.0.0.1'
    $origins = @('https://lagattix.github.io')
    if ($previousOrigins) { $origins += $previousOrigins.Split(',') }
    $env:REMOTE_TERMINAL_ORIGINS = ($origins | ForEach-Object { $_.Trim() } | Where-Object { $_ } | Select-Object -Unique) -join ','
    $serverScript = Join-Path $PSScriptRoot 'server.js'
    $serverProcess = Start-Process -FilePath $nodePath -ArgumentList @('"' + $serverScript + '"') -WorkingDirectory $PSScriptRoot -WindowStyle Hidden -PassThru -RedirectStandardOutput $serverOutput -RedirectStandardError $serverError

    $serviceUrl = "http://127.0.0.1:$port"
    $ready = $false
    $deadline = [DateTime]::UtcNow.AddSeconds(25)
    while ([DateTime]::UtcNow -lt $deadline) {
        $serverProcess.Refresh()
        if ($serverProcess.HasExited) { throw "Il server si e' arrestato. Dettagli: $serverError" }
        try {
            $health = Invoke-RestMethod -Uri "$serviceUrl/api/health" -TimeoutSec 2
            if ($health.ok -eq $true) { $ready = $true; break }
        } catch { }
        Start-Sleep -Milliseconds 250
    }
    if (-not $ready) { throw "Il server non risponde. Dettagli: $serverError" }

    Write-Host 'Connessione HTTPS al PC in preparazione...' -ForegroundColor Cyan
    $tunnelProcess = Start-Process -FilePath $tunnelPath -ArgumentList @('tunnel', '--no-autoupdate', '--url', $serviceUrl) -WorkingDirectory $PSScriptRoot -WindowStyle Hidden -PassThru -RedirectStandardOutput $tunnelOutput -RedirectStandardError $tunnelError
    $remoteUrl = $null
    $deadline = [DateTime]::UtcNow.AddSeconds(60)
    while ([DateTime]::UtcNow -lt $deadline) {
        $tunnelProcess.Refresh()
        $serverProcess.Refresh()
        if ($tunnelProcess.HasExited) { throw "Il tunnel si e' arrestato. Dettagli: $tunnelError" }
        if ($serverProcess.HasExited) { throw "Il server si e' arrestato. Dettagli: $serverError" }
        foreach ($logPath in @($tunnelOutput, $tunnelError)) {
            if (Test-Path -LiteralPath $logPath) {
                $logText = Get-Content -LiteralPath $logPath -Raw -ErrorAction SilentlyContinue
                if ($logText -and $logText -match 'https://[a-z0-9-]+\.trycloudflare\.com') { $remoteUrl = $matches[0]; break }
            }
        }
        if ($remoteUrl) { break }
        Start-Sleep -Milliseconds 500
    }
    if (-not $remoteUrl) { throw "Cloudflare non ha restituito un indirizzo entro 60 secondi. Dettagli: $tunnelError" }

    $remoteReady = $false
    $deadline = [DateTime]::UtcNow.AddSeconds(15)
    while ([DateTime]::UtcNow -lt $deadline) {
        $serverProcess.Refresh()
        $tunnelProcess.Refresh()
        if ($serverProcess.HasExited -or $tunnelProcess.HasExited) { throw 'Il server o il tunnel si sono arrestati durante la verifica. Controlla i log in .local.' }
        try {
            $remoteHealth = Invoke-RestMethod -Uri "$remoteUrl/api/health" -Headers @{Origin='https://lagattix.github.io'} -TimeoutSec 4
            if ($remoteHealth.ok -eq $true) { $remoteReady = $true; break }
        } catch { }
        Start-Sleep -Milliseconds 1000
    }

    $accessKey = $env:REMOTE_TERMINAL_KEY
    if (-not $accessKey) { $accessKey = (Get-Content -LiteralPath (Join-Path $localDirectory 'access-key') -Raw).Trim() }
    Write-Host ''
    if ($remoteReady) {
        Write-Host 'POCKET TERMINAL - collegamento HTTPS verificato' -ForegroundColor Green
    } else {
        Write-Host 'POCKET TERMINAL - server locale e tunnel avviati' -ForegroundColor Yellow
        Write-Warning 'Verifica HTTPS da questo PC non riuscita: possibile ritardo DNS o filtro della rete. Dal telefono prova la rete mobile; consulta la guida per i DNS.'
    }
    Write-Host 'Sul telefono apri: https://lagattix.github.io/remote-terminal-pwa/'
    Write-Host ''
    Write-Host "Indirizzo del PC: $remoteUrl" -ForegroundColor Cyan
    Write-Host "Chiave di accesso: $accessKey" -ForegroundColor Yellow
    Write-Host ''
    Write-Host 'Inserisci indirizzo e chiave nell''app. Non condividere la chiave.'
    Write-Host 'Mantieni questa finestra aperta. Il PC deve restare acceso.'
    Write-Host 'Premi INVIO per arrestare terminale e tunnel.'
    [void](Read-Host)
} catch {
    $exitCode = 1
    Write-Host ''
    Write-Host $_.Exception.Message -ForegroundColor Red
} finally {
    Stop-OwnedProcess $tunnelProcess
    Stop-OwnedProcess $serverProcess
    $env:REMOTE_TERMINAL_BIND = $previousBind
    $env:REMOTE_TERMINAL_ORIGINS = $previousOrigins
    Set-Location -LiteralPath $previousLocation.Path
}
exit $exitCode
