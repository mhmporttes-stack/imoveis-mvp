# Atualiza o CRM SEM PARAR o site (dono, 2026-12-02): monta a versao nova numa pasta nova (C:\MMCRM\releases\<sha>) enquanto o
# servico MMCRM segue no ar, testa numa porta de teste (3001) e so entao troca (segundos fora do ar), com volta automatica.
# Substitui o atualizar-crm.ps1 (legado). Precisa de atualizar-lib.ps1 na MESMA pasta. Guia: servidor-local/GUIA-PC.md.
# Arquivo SEM acentos de proposito (PowerShell 5.1 le .ps1 sem BOM como ANSI).
#
# Parametros:
#   -DryRun     faz tudo (build e teste na porta 3001), MENOS a troca. Bom para o primeiro teste.
#   -Commit     sha completo (40 caracteres) ou prefixo da ponta do main; sem isso usa o origin/main.
#   -SemTeste   pula o teste na porta 3001 (a verificacao depois da troca continua).
#   -Agendado   para a tarefa agendada: nunca espera Enter.
# Saida: 0 = ok ou nada novo; 1 = falhou (o CRM segue no ar na versao anterior); 3 = ja tem outra atualizacao rodando.
param(
  [switch]$DryRun,
  [string]$Commit = "",
  [switch]$SemTeste,
  [switch]$Agendado
)
if ($Agendado) { $env:MM_NONINTERACTIVE = "1" }
if (-not $PSScriptRoot) { Write-Host "ERRO: rode este arquivo salvo em disco (junto com atualizar-lib.ps1), nao colado no console." -ForegroundColor Red; exit 1 }
. (Join-Path $PSScriptRoot "atualizar-lib.ps1")

$forward = @()
if ($DryRun) { $forward += "-DryRun" }
if ($SemTeste) { $forward += "-SemTeste" }
if ($Agendado) { $forward += "-Agendado" }
if ($Commit) {
  if ($Commit -notmatch '^[0-9a-fA-F]{7,40}$') { Say "ERRO: -Commit precisa ser um sha em hexadecimal (7 a 40 caracteres)." Red; Pause-End; exit 1 }
  $forward += @("-Commit", $Commit)
}
Ensure-Admin $PSCommandPath $forward

# Roda "cmd /c <comando>" numa pasta, gravando a saida no log (sem passar pelo console) e com tempo limite. Retorna o codigo de saida.
function Invoke-Logged([string]$dir, [string]$cmdLine, [string]$logPath, [int]$timeoutMin) {
  $cmdArgs = '/d /s /c "' + $cmdLine + ' >> "' + $logPath + '" 2>&1"'
  $p = Start-Process -FilePath "cmd.exe" -ArgumentList $cmdArgs -WorkingDirectory $dir -PassThru -WindowStyle Hidden
  $null = $p.Handle
  $t0 = Get-Date
  $lastBeat = $t0
  while (-not $p.HasExited) {
    Start-Sleep -Seconds 5
    $mins = ((Get-Date) - $t0).TotalMinutes
    if ($mins -gt $timeoutMin) {
      & taskkill.exe /PID $p.Id /T /F | Out-Null
      Write-Log "Tempo limite de $timeoutMin min estourado: $cmdLine" Red
      return 124
    }
    if (((Get-Date) - $lastBeat).TotalSeconds -ge 60) { Say ("  ... {0} min ({1})" -f [int]$mins, $cmdLine) DarkGray; $lastBeat = Get-Date }
  }
  $p.WaitForExit()
  return $p.ExitCode
}
function Show-LogTail([string]$logPath) {
  if (Test-Path -LiteralPath $logPath) { Say "--- ultimas linhas de $logPath ---" DarkGray; Get-Content -LiteralPath $logPath -Tail 15 | ForEach-Object { Say $_ DarkGray } }
}

$exitCode = 1
$fromSha = "desconhecido"
$toSha = "desconhecido"
$newDir = ""
try {
  New-Item -ItemType Directory -Force -Path $Releases, $Logs | Out-Null
  if (-not (Acquire-Lock "atualizar-sem-parar")) { Pause-End; exit 3 }
  if (Test-OtherBuildRunning) { Write-Log "Ja existe um 'next build' rodando neste PC. Nao vou iniciar outro." Yellow; Release-Lock; Pause-End; exit 3 }
  # Prioridade baixa: o build herda e nao disputa CPU com o site no ar.
  try { (Get-Process -Id $PID).PriorityClass = "BelowNormal" } catch { Write-Log "Nao consegui baixar a prioridade do processo (segue normal)." Yellow }
  $env:NEXT_TELEMETRY_DISABLED = "1"
  $env:GIT_TERMINAL_PROMPT = "0"
  if ($Agendado) { $env:GCM_INTERACTIVE = "never" }
  Refresh-Path
  foreach ($tool in @("git", "pnpm", "node")) { if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) { throw "$tool nao encontrado no PATH." } }
  if (-not (Test-Path -LiteralPath $Nssm)) { throw "nssm nao encontrado em $Nssm (rode o instalar-crm.ps1)." }

  # (a) pasta e commit atuais
  $curDir = Get-CurrentDir
  $fromSha = Get-GitSha $curDir
  Write-Log ("Atual: {0} (commit {1})" -f $curDir, (Short-Sha $fromSha))

  # (b) o que ha de novo no GitHub (a URL do origin sai do repositorio atual e nunca e impressa)
  $remoteUrl = ([string](& git -C $curDir remote get-url origin 2>$null)).Trim()
  if ($LASTEXITCODE -ne 0 -or -not $remoteUrl) { throw "Nao consegui ler o endereco do GitHub (origin) da pasta atual." }
  $tip = ""
  $ls = & git ls-remote $remoteUrl refs/heads/main 2>$null
  if ($LASTEXITCODE -ne 0 -or -not $ls) { throw "Nao consegui consultar o GitHub (rede ou login do Git)." }
  $tip = ([string]($ls | Select-Object -First 1)).Split("`t")[0].Trim()
  if ($Commit) {
    if ($Commit.Length -eq 40) { $toSha = $Commit.ToLowerInvariant() }
    elseif ($tip.StartsWith($Commit.ToLowerInvariant())) { $toSha = $tip }
    else { throw "-Commit curto so vale se for o inicio da ponta do main ($(Short-Sha $tip)). Informe o sha completo (40 caracteres)." }
  } else { $toSha = $tip }
  if ($toSha -notmatch '^[0-9a-f]{40}$') { throw "sha invalido recebido do GitHub." }
  if ($toSha -eq $fromSha) {
    Write-Log "Nada novo no GitHub (commit $(Short-Sha $toSha)). Nada a fazer." Green
    Write-Summary "nada-novo" $fromSha $toSha "" $DryRun.IsPresent
    Release-Lock; Pause-End; exit 0
  }
  Write-Log ("Novo: commit {0}" -f (Short-Sha $toSha))

  # (c) espaco e montagem da pasta nova (o servico NAO e tocado)
  $freeGb = (New-Object System.IO.DriveInfo "C").AvailableFreeSpace / 1GB
  if ($freeGb -lt $MinFreeGb) { throw ("Pouco espaco no disco C: ({0:N1} GB livres, minimo {1} GB)." -f $freeGb, $MinFreeGb) }
  $short = Short-Sha $toSha
  $newDir = Join-Path $Releases $short
  $marker = Join-Path $newDir ".mm-build-ok"
  if ((Test-Path -LiteralPath $newDir) -and -not (Test-Path -LiteralPath $marker)) {
    Write-Log "Pasta $short existe sem build completo: refazendo."
    Remove-ReleaseDir $newDir
  }
  if (Test-Path -LiteralPath $marker) {
    Write-Log "Release $short ja montada antes (build aproveitado)." Green
  } else {
    New-Item -ItemType Directory -Force -Path $newDir | Out-Null
    Write-Log "Baixando o commit $short (clone raso)..." Cyan
    & git -C $newDir init -q
    if ($LASTEXITCODE -ne 0) { throw "git init falhou." }
    & git -C $newDir remote add origin $remoteUrl
    & git -C $newDir fetch -q --depth 1 origin $toSha
    if ($LASTEXITCODE -ne 0) { throw "git fetch do commit falhou (rede, login ou commit inexistente)." }
    & git -C $newDir checkout -q FETCH_HEAD
    if ($LASTEXITCODE -ne 0) { throw "git checkout falhou." }
    if ((Get-GitSha $newDir) -ne $toSha) { throw "o commit baixado nao e o pedido." }
    # .env.production da pasta atual (valores nunca sao mostrados); se faltar, usa a copia mestra da pasta config
    $envSrc = Join-Path $curDir ".env.production"
    if (-not (Test-Path -LiteralPath $envSrc)) { $envSrc = Join-Path $Base "config\.env.production" }
    if (-not (Test-Path -LiteralPath $envSrc)) { throw "Nao achei o .env.production (nem na pasta atual, nem em C:\MMCRM\config)." }
    Copy-Item -LiteralPath $envSrc -Destination (Join-Path $newDir ".env.production") -Force
    Write-Log "Instalando dependencias (pnpm install)..." Cyan
    $instLog = Join-Path $Logs ("release-{0}-install.log" -f $short)
    $code = Invoke-Logged $newDir "pnpm install --frozen-lockfile" $instLog 45
    if ($code -ne 0) { Show-LogTail $instLog; throw "pnpm install falhou (codigo $code). Log: $instLog" }
    Write-Log "Montando o CRM (pnpm build, prioridade baixa; pode levar de 10 a 30 min)..." Cyan
    $buildLog = Join-Path $Logs ("release-{0}-build.log" -f $short)
    $code = Invoke-Logged $newDir "pnpm build" $buildLog 90
    if ($code -ne 0) { Show-LogTail $buildLog; throw "pnpm build falhou (codigo $code). Log: $buildLog" }
    if (-not (Test-Path -LiteralPath (Join-Path $newDir ".next\BUILD_ID"))) { throw "build terminou sem .next\BUILD_ID." }
    Set-Content -LiteralPath $marker -Value $toSha -Encoding ASCII
    Write-Log "Build concluido." Green
  }

  # (d) teste na porta 3001
  if ($SemTeste) { Write-Log "Teste na porta $TestPort pulado (-SemTeste)." Yellow }
  else {
    Write-Log "Testando a versao nova na porta $TestPort (so neste PC)..." Cyan
    try { $why = Test-ReleaseHealth $newDir } finally { Stop-TestServer }
    if ($why) { throw "teste da versao nova reprovado: $why" }
    Write-Log "Teste da versao nova aprovado (/admin/login, / e arquivos estaticos)." Green
  }

  if ($DryRun) {
    Write-Log "DryRun: parei antes da troca. O CRM continua em $curDir. Release pronta em $newDir." Green
    Write-Summary "dryrun-ok" $fromSha $toSha "pasta nova pronta e testada; troca nao feita" $true
    $exitCode = 0
  } else {
    # (e) troca (com volta automatica dentro de Switch-Release)
    if ((Get-CurrentDir).TrimEnd("\") -ne $curDir.TrimEnd("\")) { throw "a pasta do servico mudou durante a atualizacao; abortei sem trocar." }
    $res = Switch-Release $newDir $curDir
    if ($res.Ok) {
      Write-State $newDir $curDir
      Write-Summary "ok" $fromSha $toSha "" $false
      Write-Log "CRM atualizado e no ar ($(Short-Sha $fromSha) -> $short)." Green
      Prune-Releases @($newDir, $curDir)
      # Mantem as copias dos scripts em C:\MMCRM\scripts iguais as da versao nova (so se rodou de la)
      if ($PSScriptRoot.TrimEnd("\") -ieq (Join-Path $Base "scripts")) {
        foreach ($f in @("atualizar-sem-parar.ps1", "voltar-versao-anterior.ps1", "agendar-atualizacao-automatica.ps1", "atualizar-lib.ps1")) {
          $src = Join-Path $newDir ("servidor-local\windows\" + $f)
          $dst = Join-Path $PSScriptRoot $f
          try { if ((Test-Path -LiteralPath $src) -and ((Get-FileHash -LiteralPath $src).Hash -ne (Get-FileHash -LiteralPath $dst -ErrorAction SilentlyContinue).Hash)) { Copy-Item -LiteralPath $src -Destination $dst -Force; Write-Log "Script atualizado: $f" } } catch { Write-Log "Nao consegui atualizar o script ${f}: $($_.Exception.Message)" Yellow }
        }
      }
      $exitCode = 0
    } elseif ($res.Rolled) {
      Write-Summary "falhou-voltou" $fromSha $toSha $res.Reason $false
      Write-Log "A troca falhou, mas o CRM voltou para a versao anterior e esta no ar." Red
    } else {
      Write-Summary "falhou-critico" $fromSha $toSha $res.Reason $false
      Write-Log "ATENCAO: a troca falhou e a volta tambem. Rode voltar-versao-anterior.ps1 ou veja C:\MMCRM\logs\crm.log." Red
    }
  }
} catch {
  Write-Log ("ERRO: " + $_.Exception.Message) Red
  Write-Summary "erro" $fromSha $toSha $_.Exception.Message $DryRun.IsPresent
  $exitCode = 1
} finally {
  Stop-TestServer
  # So limpa a pausa do vigia e a trava se ESTA execucao as criou (nao mexe nas de outra atualizacao em andamento).
  if ($script:LockHeld) { Clear-WatchdogPause; Release-Lock }
}
Pause-End
exit $exitCode
