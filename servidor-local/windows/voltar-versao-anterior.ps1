# Volta o CRM para a versao anterior guardada em C:\MMCRM\releases (dono, 2026-12-02): troca em segundos, sem build.
# Mesma trava, mesma verificacao e mesmo log do atualizar-sem-parar.ps1; se a volta falhar, restaura a versao que estava no ar.
# Precisa de atualizar-lib.ps1 na MESMA pasta. Guia: servidor-local/GUIA-PC.md. Arquivo SEM acentos de proposito (PowerShell 5.1).
# Saida: 0 = voltou; 1 = nao voltou (CRM segue na versao de antes); 3 = ja tem outra atualizacao rodando.
param(
  [switch]$Agendado
)
if ($Agendado) { $env:MM_NONINTERACTIVE = "1" }
if (-not $PSScriptRoot) { Write-Host "ERRO: rode este arquivo salvo em disco (junto com atualizar-lib.ps1), nao colado no console." -ForegroundColor Red; exit 1 }
. (Join-Path $PSScriptRoot "atualizar-lib.ps1")

$forward = @()
if ($Agendado) { $forward += "-Agendado" }
Ensure-Admin $PSCommandPath $forward

$exitCode = 1
$fromSha = "desconhecido"
$toSha = "desconhecido"
try {
  New-Item -ItemType Directory -Force -Path $Releases, $Logs | Out-Null
  if (-not (Acquire-Lock "voltar-versao-anterior")) { Pause-End; exit 3 }
  if (Test-OtherBuildRunning) { Write-Log "Ha um 'next build' rodando neste PC. Espere terminar e tente de novo." Yellow; Release-Lock; Pause-End; exit 3 }
  Refresh-Path
  if (-not (Test-Path -LiteralPath $Nssm)) { throw "nssm nao encontrado em $Nssm." }

  $curDir = Get-CurrentDir
  $fromSha = Get-GitSha $curDir
  # Alvo: a "anterior" gravada na ultima troca; sem isso, a release mais recente (com build completo) que nao seja a atual.
  $target = ""
  $state = Read-State
  if ($state -and $state.anterior) { $target = [string]$state.anterior }
  if (-not $target -or -not (Test-Path -LiteralPath (Join-Path $target ".next\BUILD_ID"))) {
    $cand = Get-ChildItem -LiteralPath $Releases -Directory -Force -ErrorAction SilentlyContinue |
      Where-Object { ($_.FullName.TrimEnd("\") -ine $curDir.TrimEnd("\")) -and (Test-Path -LiteralPath (Join-Path $_.FullName ".next\BUILD_ID")) } |
      Sort-Object CreationTime -Descending | Select-Object -First 1
    if ($cand) { $target = $cand.FullName } else { $target = "" }
  }
  if (-not $target) { throw "Nao ha versao anterior guardada para voltar (C:\MMCRM\releases vazia ou sem build completo)." }
  if ($target.TrimEnd("\") -ieq $curDir.TrimEnd("\")) { throw "A versao anterior e a propria versao atual. Nada a fazer." }
  $toSha = Get-GitSha $target
  Write-Log ("Voltando: {0} (commit {1}) -> {2} (commit {3})" -f $curDir, (Short-Sha $fromSha), $target, (Short-Sha $toSha))

  $res = Switch-Release $target $curDir
  if ($res.Ok) {
    Write-State $target $curDir
    Write-Summary "voltou" $fromSha $toSha "" $false
    Write-Log "CRM voltou para a versao anterior e esta no ar." Green
    $exitCode = 0
  } elseif ($res.Rolled) {
    Write-Summary "falhou-voltou" $fromSha $toSha $res.Reason $false
    Write-Log "A volta falhou, mas o CRM continua na versao de antes e esta no ar." Red
  } else {
    Write-Summary "falhou-critico" $fromSha $toSha $res.Reason $false
    Write-Log "ATENCAO: a volta falhou e a restauracao tambem. Veja C:\MMCRM\logs\crm.log e C:\MMCRM\logs\atualizar.log." Red
  }
} catch {
  Write-Log ("ERRO: " + $_.Exception.Message) Red
  Write-Summary "erro" $fromSha $toSha $_.Exception.Message $false
  $exitCode = 1
} finally {
  if ($script:LockHeld) { Clear-WatchdogPause; Release-Lock }
}
Pause-End
exit $exitCode
