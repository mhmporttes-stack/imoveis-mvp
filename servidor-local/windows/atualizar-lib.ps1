# Funcoes comuns da atualizacao sem parar o CRM (dono, 2026-12-02). NAO e para rodar sozinho: e carregado (dot-source) por
# atualizar-sem-parar.ps1 e voltar-versao-anterior.ps1, que precisam estar NA MESMA PASTA que este arquivo.
# Arquivo SEM acentos de proposito (PowerShell 5.1 le .ps1 sem BOM como ANSI). Guia: servidor-local/GUIA-PC.md.
#
# Ideia: o servico MMCRM roda de UMA pasta (nssm AppDirectory). A versao nova e montada em outra pasta (C:\MMCRM\releases\<sha>)
# sem tocar no servico; so a troca (parar, trocar AppDirectory, iniciar) tira o site do ar, por segundos. Se a troca falhar,
# volta sozinho para a pasta anterior.

# Natives (git, nssm, pnpm) escrevem em stderr sem ser erro: por isso "Continue" e checagem explicita de $LASTEXITCODE.
$ErrorActionPreference = "Continue"

$Base = "C:\MMCRM"
$Releases = Join-Path $Base "releases"
$Logs = Join-Path $Base "logs"
$Nssm = Join-Path $Base "ferramentas\nssm.exe"
$ServiceName = "MMCRM"
$ProdPort = 3000
$TestPort = 3001
$LogFile = Join-Path $Logs "atualizar.log"
$SummaryFile = Join-Path $Logs "ultima-atualizacao.json"
$LockFile = Join-Path $Logs "atualizar.lock"
$PauseFile = Join-Path $Logs "vigia.pausa"
$StateFile = Join-Path $Releases "estado.json"
$MinFreeGb = 5
$script:LockHeld = $false
$script:TestProc = $null
$script:StartedAt = Get-Date

function Say($msg, $color = "White") { Write-Host $msg -ForegroundColor $color }
# MM_NONINTERACTIVE=1 (Claude Code no PC ou tarefa agendada): nunca para esperando Enter.
function Pause-End { if ($env:MM_NONINTERACTIVE -ne "1") { Read-Host "Aperte Enter para fechar" } }
function Write-Log($msg, $color = "White") {
  Say $msg $color
  try {
    if (-not (Test-Path -LiteralPath $Logs)) { New-Item -ItemType Directory -Force -Path $Logs | Out-Null }
    Add-Content -LiteralPath $LogFile -Value ("{0} {1}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $msg) -Encoding UTF8
  } catch { }
}

function Refresh-Path { $env:Path = [Environment]::GetEnvironmentVariable("Path", "Machine") + ";" + [Environment]::GetEnvironmentVariable("Path", "User") }

# Se nao for administrador, reabre elevado repassando os parametros ($forward) e sai desta janela.
function Ensure-Admin([string]$scriptPath, [string[]]$forward) {
  $isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  if ($isAdmin) { return }
  if (-not $scriptPath) { Say "ERRO: abra o PowerShell como Administrador e rode de novo." Red; Pause-End; exit 1 }
  $argList = @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", ('"' + $scriptPath + '"')) + $forward
  Start-Process powershell -Verb RunAs -ArgumentList $argList
  exit 0
}

# ---------- trava (um unico build/troca por vez) ----------
function Test-OtherBuildRunning {
  $procs = Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue
  foreach ($p in $procs) {
    if ($p.CommandLine -and ($p.CommandLine -match 'next[\\/]dist[\\/]bin[\\/]next(\.js)?"?\s+build')) { return $true }
  }
  return $false
}
function Acquire-Lock([string]$who) {
  for ($i = 0; $i -lt 2; $i++) {
    try {
      $fs = [System.IO.File]::Open($LockFile, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::Read)
      $bytes = [Text.Encoding]::ASCII.GetBytes(("{0}|{1}|{2}" -f $PID, (Get-Date -Format "s"), $who))
      $fs.Write($bytes, 0, $bytes.Length)
      $fs.Close()
      $script:LockHeld = $true
      return $true
    } catch [System.IO.IOException] {
      $raw = [string](Get-Content -LiteralPath $LockFile -Raw -ErrorAction SilentlyContinue)
      $parts = $raw.Trim().Split("|")
      $lockPid = 0
      $lockTime = [datetime]::MinValue
      if ($parts.Count -ge 2) {
        [void][int]::TryParse($parts[0], [ref]$lockPid)
        [void][datetime]::TryParse($parts[1], [ref]$lockTime)
      }
      $alive = $false
      if ($lockPid -gt 0) {
        $proc = Get-Process -Id $lockPid -ErrorAction SilentlyContinue
        if ($proc -and ($proc.ProcessName -match "^(powershell|pwsh)")) { $alive = $true }
      }
      $tooOld = ((Get-Date) - $lockTime).TotalHours -gt 4
      if ($alive -and -not $tooOld) { Write-Log ("Ja existe uma atualizacao em andamento (trava de PID {0}, {1})." -f $lockPid, $lockTime) Yellow; return $false }
      Write-Log ("Trava velha removida (PID {0}, {1})." -f $lockPid, $lockTime) Yellow
      [System.IO.File]::Delete($LockFile)
    }
  }
  return $false
}
function Release-Lock {
  if ($script:LockHeld) { [System.IO.File]::Delete($LockFile); $script:LockHeld = $false }
}

# Pausa do vigia (watchdog-crm.ps1 ignora o CRM enquanto este arquivo for recente: 15 min).
function Set-WatchdogPause { Set-Content -LiteralPath $PauseFile -Value (Get-Date -Format "s") -Encoding ASCII }
function Clear-WatchdogPause { [System.IO.File]::Delete($PauseFile) }

# ---------- apagar pasta de release (UNICO lugar do arquivo que apaga pasta) ----------
function Remove-ReleaseDir([string]$path) {
  $full = [System.IO.Path]::GetFullPath($path).TrimEnd("\")
  $root = ([System.IO.Path]::GetFullPath($Releases)).TrimEnd("\") + "\"
  $parent = [System.IO.Path]::GetDirectoryName($full) + "\"
  # Regras: so dentro de C:\MMCRM\releases, so filho DIRETO da pasta releases, nunca a propria releases.
  if (-not $full.StartsWith($root, [System.StringComparison]::OrdinalIgnoreCase)) { throw "Recusei apagar fora de $Releases : $full" }
  if (-not $parent.Equals($root, [System.StringComparison]::OrdinalIgnoreCase)) { throw "Recusei apagar subpasta: $full" }
  if (-not (Test-Path -LiteralPath $full)) { return }
  $item = Get-Item -LiteralPath $full -Force
  if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { throw "Recusei apagar atalho/junction: $full" }
  # Caminhos longos (node_modules do pnpm): o prefixo \\?\ evita o limite de 260 caracteres.
  Start-Process -FilePath "cmd.exe" -ArgumentList ('/d /c rmdir /s /q "\\?\' + $full + '"') -Wait -WindowStyle Hidden
  if (Test-Path -LiteralPath $full) { Remove-Item -LiteralPath $full -Recurse -Force -ErrorAction Stop }
}

# ---------- nssm / servico ----------
function Get-NssmValue([string]$name) {
  $out = & $Nssm get $ServiceName $name 2>$null
  if ($LASTEXITCODE -ne 0) { return "" }
  # nssm responde em UTF-16: sem isso sobram caracteres nulos no texto.
  return (([string]($out -join "`n")) -replace "`0", "").Trim()
}
function Get-CurrentDir {
  $dir = (Get-NssmValue "AppDirectory").TrimEnd("\")
  if (-not $dir -or -not (Test-Path -LiteralPath $dir)) { throw "Nao consegui descobrir a pasta de onde o servico $ServiceName roda (AppDirectory='$dir')." }
  return $dir
}
function Get-GitSha([string]$dir) {
  if (-not (Test-Path -LiteralPath (Join-Path $dir ".git"))) { return "desconhecido" }
  $sha = (& git -C $dir rev-parse HEAD 2>$null)
  if ($LASTEXITCODE -ne 0 -or -not $sha) { return "desconhecido" }
  return ([string]$sha).Trim()
}
function Short-Sha([string]$sha) { if ($sha.Length -ge 7) { return $sha.Substring(0, 7) } else { return $sha } }

function Wait-ServiceStopped([int]$seconds) {
  $end = (Get-Date).AddSeconds($seconds)
  while ((Get-Date) -lt $end) {
    $svc = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
    if ($null -eq $svc -or $svc.Status -eq "Stopped") { return $true }
    Start-Sleep -Seconds 1
  }
  return $false
}
function Stop-CrmService {
  & $Nssm stop $ServiceName | Out-Null
  if (Wait-ServiceStopped 30) { return $true }
  $cim = Get-CimInstance Win32_Service -Filter ("Name='{0}'" -f $ServiceName) -ErrorAction SilentlyContinue
  if ($cim -and $cim.ProcessId -gt 0) { & taskkill.exe /PID $cim.ProcessId /T /F | Out-Null }
  return (Wait-ServiceStopped 15)
}

# ---------- verificacao HTTP ----------
function Get-Http([string]$url, [int]$timeout = 10) {
  try {
    $r = Invoke-WebRequest -UseBasicParsing -Uri $url -TimeoutSec $timeout -ErrorAction Stop
    return @{ Code = [int]$r.StatusCode; Body = [string]$r.Content }
  } catch {
    $code = 0
    if ($_.Exception.Response) { $code = [int]$_.Exception.Response.StatusCode }
    return @{ Code = $code; Body = "" }
  }
}
function Wait-Http200([string]$url, [int]$seconds) {
  $end = (Get-Date).AddSeconds($seconds)
  while ($true) {
    $r = Get-Http $url 8
    if ($r.Code -eq 200) { return $true }
    if ((Get-Date) -ge $end) { return $false }
    Start-Sleep -Seconds 2
  }
}

# Sobe a versao nova numa porta de teste (so 127.0.0.1) com o mesmo env do servico e confere saude. Retorna $null se ok, ou o motivo.
function Test-ReleaseHealth([string]$releaseDir) {
  $nodeExe = Get-NssmValue "Application"
  if (-not $nodeExe -or -not (Test-Path -LiteralPath $nodeExe)) { $nodeExe = (Get-Command node -ErrorAction Stop).Source }
  # Sobra de teste anterior na porta de teste.
  $old = Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue
  foreach ($p in $old) { if ($p.CommandLine -and ($p.CommandLine -match "start.*-p $TestPort\b")) { & taskkill.exe /PID $p.ProcessId /T /F | Out-Null } }
  $busy = [System.Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners() | Where-Object { $_.Port -eq $TestPort }
  if ($busy) { return "porta de teste $TestPort ocupada por outro programa" }

  # Mesmo env do servico (valores nunca sao mostrados).
  $env:NODE_ENV = "production"; $env:MM_PRODUCTION_HOST = "1"; $env:NEXT_TELEMETRY_DISABLED = "1"
  foreach ($line in ((Get-NssmValue "AppEnvironmentExtra") -split "`n")) {
    $t = $line.Trim()
    if ($t.Contains("=") -and $t.IndexOf("=") -gt 0) { $i = $t.IndexOf("="); Set-Item -LiteralPath ("Env:" + $t.Substring(0, $i)) -Value $t.Substring($i + 1) }
  }
  $outLog = Join-Path $Logs "teste-3001.out.log"
  $errLog = Join-Path $Logs "teste-3001.err.log"
  $script:TestProc = Start-Process -FilePath $nodeExe -ArgumentList ("node_modules\next\dist\bin\next start -H 127.0.0.1 -p " + $TestPort) -WorkingDirectory $releaseDir -PassThru -WindowStyle Hidden -RedirectStandardOutput $outLog -RedirectStandardError $errLog
  $base = "http://127.0.0.1:$TestPort"
  if (-not (Wait-Http200 "$base/admin/login" 90)) { return "/admin/login nao respondeu 200 na porta de teste em 90 s (veja $errLog)" }
  $page = Get-Http "$base/" 30
  if ($page.Code -ne 200) { return "/ respondeu " + $page.Code + " na porta de teste" }
  $assets = @()
  foreach ($m in [regex]::Matches($page.Body, '/_next/static/[^"''\s\\<>()]+?\.(?:js|css)(?:\?[^"''\s\\<>()]*)?')) { if ($assets -notcontains $m.Value) { $assets += $m.Value } }
  if ($assets.Count -eq 0) { return "a pagina inicial nao aponta nenhum arquivo /_next/static" }
  foreach ($a in ($assets | Select-Object -First 8)) {
    $r = Get-Http ($base + $a) 20
    if ($r.Code -ne 200) { return ("arquivo estatico respondeu {0}: {1}" -f $r.Code, $a) }
  }
  return $null
}
function Stop-TestServer {
  if ($script:TestProc -and -not $script:TestProc.HasExited) { & taskkill.exe /PID $script:TestProc.Id /T /F | Out-Null }
  $script:TestProc = $null
}

# ---------- troca de versao, com volta automatica ----------
function Set-ServiceDir([string]$dir, [string]$fromDir, [string]$toDir) {
  & $Nssm set $ServiceName AppDirectory $dir | Out-Null
  if ($LASTEXITCODE -ne 0) { return $false }
  if ((Get-NssmValue "AppDirectory").TrimEnd("\") -ne $dir.TrimEnd("\")) { return $false }
  # Se algum dia AppParameters tiver caminho absoluto da pasta, acompanha a troca (hoje e relativo: node_modules\next\...).
  $params = Get-NssmValue "AppParameters"
  if ($fromDir -and $params -match [regex]::Escape($fromDir)) {
    $newParams = $params -replace [regex]::Escape($fromDir), $toDir.Replace('$', '$$')
    & $Nssm set $ServiceName AppParameters $newParams | Out-Null
    if ($LASTEXITCODE -ne 0) { return $false }
  }
  return $true
}
# Inicia o servico e confirma: /admin/login 200 em ate 60 s, AppDirectory certo e processo iniciado DEPOIS da troca.
function Start-AndVerify([string]$expectedDir) {
  for ($attempt = 1; $attempt -le 2; $attempt++) {
    $tSet = Get-Date
    & $Nssm start $ServiceName | Out-Null
    if (-not (Wait-Http200 "http://127.0.0.1:$ProdPort/admin/login" 60)) { return "/admin/login nao respondeu 200 em 60 s" }
    if ((Get-NssmValue "AppDirectory").TrimEnd("\") -ne $expectedDir.TrimEnd("\")) { return "AppDirectory do servico nao e o esperado" }
    $cim = Get-CimInstance Win32_Service -Filter ("Name='{0}'" -f $ServiceName) -ErrorAction SilentlyContinue
    $proc = $null
    if ($cim -and $cim.ProcessId -gt 0) { $proc = Get-Process -Id $cim.ProcessId -ErrorAction SilentlyContinue }
    # Se alguem (ex.: vigia antigo) iniciou o servico antes da troca, ele pode estar na pasta velha: reinicia uma vez.
    $startedAt = $null
    try { if ($proc) { $startedAt = $proc.StartTime } } catch { $startedAt = $null }
    if ($startedAt -and $startedAt -lt $tSet.AddSeconds(-3) -and $attempt -eq 1) {
      Write-Log "Servico ja estava rodando desde antes da troca: reiniciando uma vez para garantir a pasta nova." Yellow
      [void](Stop-CrmService)
      continue
    }
    return $null
  }
  return "nao consegui confirmar o servico na pasta nova"
}
# Troca o servico para $newDir. Retorna @{ Ok; Rolled; Reason }. Se falhar depois de parar o servico, restaura $oldDir.
function Switch-Release([string]$newDir, [string]$oldDir) {
  $res = @{ Ok = $false; Rolled = $false; Reason = "" }
  if (-not (Test-Path -LiteralPath (Join-Path $newDir ".next\BUILD_ID"))) { $res.Reason = "pasta nova sem .next\BUILD_ID (build incompleto)"; return $res }
  Set-WatchdogPause
  try {
    Write-Log "Trocando: parando o servico $ServiceName..." Yellow
    if (-not (Stop-CrmService)) { $res.Reason = "nao consegui parar o servico"; [void](Restore-OldDir $newDir $oldDir $res); return $res }
    if (-not (Set-ServiceDir $newDir $oldDir $newDir)) { $res.Reason = "nssm set AppDirectory falhou"; [void](Restore-OldDir $newDir $oldDir $res); return $res }
    $why = Start-AndVerify $newDir
    if ($why) { $res.Reason = "verificacao apos a troca falhou: $why"; [void](Restore-OldDir $newDir $oldDir $res); return $res }
    $res.Ok = $true
    return $res
  } catch {
    # Qualquer erro inesperado depois de mexer no servico tambem cai na volta automatica.
    $res.Ok = $false
    $res.Reason = "excecao durante a troca: " + $_.Exception.Message
    [void](Restore-OldDir $newDir $oldDir $res)
    return $res
  } finally { Clear-WatchdogPause }
}
# VOLTA AUTOMATICA: restaura o AppDirectory anterior, reinicia e confirma 200.
function Restore-OldDir([string]$newDir, [string]$oldDir, $res) {
  Write-Log "VOLTA AUTOMATICA: restaurando $oldDir ..." Red
  [void](Stop-CrmService)
  $ok = Set-ServiceDir $oldDir $newDir $oldDir
  $why = $null
  if ($ok) { $why = Start-AndVerify $oldDir } else { $why = "nssm set AppDirectory (restauracao) falhou" }
  if ($why) { $res.Reason = $res.Reason + " | CRITICO: a volta tambem falhou: $why"; $res.Rolled = $false }
  else { $res.Rolled = $true; Write-Log "Versao anterior restaurada e respondendo 200." Yellow }
  return $res
}

# ---------- estado e resumo ----------
function Read-State {
  if (-not (Test-Path -LiteralPath $StateFile)) { return $null }
  try { return (Get-Content -LiteralPath $StateFile -Raw -ErrorAction Stop | ConvertFrom-Json) } catch { return $null }
}
function Write-State([string]$atual, [string]$anterior) {
  $o = [ordered]@{ atual = $atual; anterior = $anterior; atualizadoEm = (Get-Date -Format "s") }
  Set-Content -LiteralPath $StateFile -Value ($o | ConvertTo-Json) -Encoding ASCII
}
function Write-Summary([string]$resultado, [string]$from, [string]$to, [string]$motivo, [bool]$dryRun) {
  $dur = [int]((Get-Date) - $script:StartedAt).TotalSeconds
  $o = [ordered]@{ data = (Get-Date -Format "s"); commitAnterior = $from; commitNovo = $to; resultado = $resultado; duracaoSegundos = $dur; motivo = $motivo; dryRun = $dryRun }
  try { Set-Content -LiteralPath $SummaryFile -Value ($o | ConvertTo-Json) -Encoding ASCII } catch { }
  Write-Log ("RESULTADO: {0} | {1} -> {2} | {3} s | {4}" -f $resultado, (Short-Sha $from), (Short-Sha $to), $dur, $motivo)
}

# Mantem a atual, a anterior e mais uma (2 antigas no total); apaga as mais velhas. $protect = pastas que nunca saem.
function Prune-Releases([string[]]$protect) {
  if (-not (Test-Path -LiteralPath $Releases)) { return }
  $norm = @($protect | Where-Object { $_ } | ForEach-Object { $_.TrimEnd("\").ToLowerInvariant() })
  $others = @(Get-ChildItem -LiteralPath $Releases -Directory -Force | Where-Object { ($norm -notcontains $_.FullName.TrimEnd("\").ToLowerInvariant()) -and -not ($_.Attributes -band [System.IO.FileAttributes]::ReparsePoint) } | Sort-Object CreationTime -Descending)
  # protect traz [atual, anterior]: as antigas guardadas sao a anterior + as mais novas ate fechar 2.
  $oldKept = 0
  if ($protect.Count -ge 2 -and $protect[1]) { $oldKept = 1 }
  $toKeep = [Math]::Max(0, 2 - $oldKept)
  $i = 0
  foreach ($d in $others) {
    $i++
    if ($i -le $toKeep) { continue }
    try { Remove-ReleaseDir $d.FullName; Write-Log ("Release antiga apagada: " + $d.Name) } catch { Write-Log ("Nao consegui apagar release antiga " + $d.Name + ": " + $_.Exception.Message) Yellow }
  }
}
