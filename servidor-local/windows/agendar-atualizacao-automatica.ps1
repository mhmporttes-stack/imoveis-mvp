# Liga ou desliga a atualizacao automatica do CRM (dono, 2026-12-02). NAO vem ligada: o dono decide.
# Cria a tarefa "MMCRM-Atualizacao-Automatica" no Agendador do Windows: todo dia as 05:00 roda atualizar-sem-parar.ps1,
# que so faz algo se houver commit novo no main (e nunca se ja houver um build/atualizacao em andamento).
# Uso:  .\agendar-atualizacao-automatica.ps1            (liga, 05:00)
#       .\agendar-atualizacao-automatica.ps1 -Hora 04:30
#       .\agendar-atualizacao-automatica.ps1 -Remover   (desliga)
# A tarefa roda com a SUA conta (so com voce logado), porque o login do GitHub (Git) fica guardado nela; como SYSTEM nao funcionaria.
# Arquivo SEM acentos de proposito (PowerShell 5.1). Guia: servidor-local/GUIA-PC.md.
param(
  [switch]$Remover,
  [string]$Hora = "05:00"
)
$ErrorActionPreference = "Stop"
$TaskName = "MMCRM-Atualizacao-Automatica"
function Say($msg, $color = "White") { Write-Host $msg -ForegroundColor $color }
function Pause-End { if ($env:MM_NONINTERACTIVE -ne "1") { Read-Host "Aperte Enter para fechar" } }
function Fail($msg) { Say "ERRO: $msg" Red; Pause-End; exit 1 }

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
  if (-not $PSCommandPath) { Fail "Abra o PowerShell como Administrador e rode de novo." }
  $argList = @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", ('"' + $PSCommandPath + '"'), "-Hora", $Hora)
  if ($Remover) { $argList += "-Remover" }
  Start-Process powershell -Verb RunAs -ArgumentList $argList
  exit 0
}

if ($Remover) {
  if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Say "Atualizacao automatica DESLIGADA (tarefa removida)." Green
  } else { Say "A atualizacao automatica ja estava desligada." Yellow }
  Pause-End
  exit 0
}

if ($Hora -notmatch '^([01]?[0-9]|2[0-3]):[0-5][0-9]$') { Fail "-Hora precisa ser HH:MM (ex.: 05:00)." }
$script = Join-Path $PSScriptRoot "atualizar-sem-parar.ps1"
if (-not (Test-Path -LiteralPath $script)) { Fail "Nao achei $script (este arquivo precisa ficar na mesma pasta dele)." }
if (-not (Test-Path -LiteralPath (Join-Path $PSScriptRoot "atualizar-lib.ps1"))) { Fail "Nao achei atualizar-lib.ps1 na mesma pasta." }

$arg = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $script + '" -Agendado'
$action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument $arg
$trigger = New-ScheduledTaskTrigger -Daily -At $Hora
# Prioridade 7 = abaixo do normal; IgnoreNew = nunca roda duas vezes ao mesmo tempo; StartWhenAvailable = recupera se o PC estava desligado as 05:00.
$settings = New-ScheduledTaskSettingsSet -Priority 7 -MultipleInstances IgnoreNew -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Hours 3)
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Highest
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description "Atualiza o CRM sem parar o site, so se houver commit novo no main (servidor-local/GUIA-PC.md)" -Force | Out-Null
Say "Atualizacao automatica LIGADA: todo dia as $Hora, conta $user (so roda com essa conta logada)." Green
Say "Roda: $script -Agendado. Resultado em C:\MMCRM\logs\atualizar.log e ultima-atualizacao.json." Green
Say "Para desligar: agendar-atualizacao-automatica.ps1 -Remover" Green
Pause-End
