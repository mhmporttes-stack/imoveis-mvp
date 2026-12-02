# CRM rodando no PC do escritório (sem a Vercel)

Decisão do dono (2026-11-08): sair da Vercel (cobrança por consumo, fatura em aberto bloqueou o site) e rodar o CRM no mesmo PC do WhatsApp.
O banco (Supabase) continua na nuvem. O endereço `www.matheusmachadoimoveis.com.br` passa a chegar ao PC por um túnel da Cloudflare (grátis).

Pasta no PC: `C:\MMCRM` (`app` = código da instalação inicial, `releases` = versões montadas pelo atualizar-sem-parar, `scripts`, `config` = segredos, `logs`, `ferramentas`). O serviço roda da pasta indicada por `nssm get MMCRM AppDirectory`.

## Ordem dos passos

**Passo 1 — Pegar a configuração (segredos) da Vercel.** O painel da Vercel continua abrindo mesmo com o projeto bloqueado.
Vercel › projeto `imoveis-mvp` › **Settings › Environment Variables**. Você vai colar esses valores no arquivo `C:\MMCRM\config\.env.production`
(o instalador abre o Bloco de Notas para isso). Os nomes estão em `.env.example`. Valores marcados como "Sensitive" na Vercel não aparecem:
esses precisam ser gerados de novo na origem (ex.: chave do Resend, tokens da Meta) — me diga quais faltam.

**Passo 2 — Instalar.** No navegador (logado no GitHub): `servidor-local/windows/instalar-crm.ps1` › **Raw** › copiar tudo.
No PC: crie a pasta `C:\MMCRM`, abra o Bloco de Notas, cole, **Salvar como** `C:\MMCRM\instalar-crm.ps1` (tipo "Todos os arquivos").
Botão direito no arquivo › **Executar com o PowerShell**. Ele instala Node, Git e pnpm, baixa o CRM (abre o login do GitHub),
abre o Bloco de Notas para a configuração, monta o CRM (5 a 10 min) e cria o serviço **MM CRM (site e painel)**.
Pode rodar de novo sem perder nada.

**Passo 3 — Testar no próprio PC.** Abra `http://127.0.0.1:3000` no navegador do PC: o site tem que abrir. Entre no painel com o seu login.

**Passo 4 — Cloudflare e domínio (Registro.br).**
1. Crie a conta grátis em cloudflare.com › **Add a domain** › `matheusmachadoimoveis.com.br` › plano **Free**.
2. A Cloudflare importa os registros atuais do DNS. **Confira se os de e-mail (MX, TXT/SPF, DKIM) vieram**; se faltar algum, copie do Registro.br (Painel › DNS).
3. No Registro.br: se o domínio tiver **DNSSEC**, desative antes. Depois troque os **servidores DNS** pelos dois que a Cloudflare mostrar.
4. Espera a Cloudflare dizer "Active" (de minutos a algumas horas).

**Passo 5 — Túnel.** Cloudflare › **Zero Trust › Networks › Tunnels › Create a tunnel › Cloudflared**, nome `mm-crm`.
Escolha **Windows**, copie o comando de instalação (ele traz o token) e rode no PowerShell do PC como administrador: vira serviço e liga com o Windows.
Em **Public Hostname**: hostname `www` + domínio `matheusmachadoimoveis.com.br`, serviço **HTTP** `localhost:3000`.
O endereço sem `www`: **Rules › Redirect Rules** da Cloudflare, de `matheusmachadoimoveis.com.br` para `https://www.matheusmachadoimoveis.com.br`.

**Passo 6 — Rotinas automáticas (eu faço).** As rotinas do banco (pg_cron) ainda chamam `imoveis-mvp.vercel.app`. Com o domínio no ar,
eu troco para `https://www.matheusmachadoimoveis.com.br` (com a sua aprovação) e confiro que cada rotina volta a rodar.
Webhooks da Meta/WhatsApp usam o domínio da marca e não mudam.

**Passo 7 — Vigia.** Copie `servidor-local/windows/watchdog-crm.ps1` para `C:\MMCRM\watchdog-crm.ps1` e, no PowerShell como administrador:

```
$acao = New-ScheduledTaskAction -Execute "powershell.exe" -Argument '-NoProfile -ExecutionPolicy Bypass -File "C:\MMCRM\watchdog-crm.ps1"'
$gatilho = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 1)
Register-ScheduledTask -TaskName "MMCRM-Vigia" -Action $acao -Trigger $gatilho -User "SYSTEM" -RunLevel Highest -Force
```

Conferir: `Get-Content C:\MMCRM\logs\watchdog.log -Tail 20` (só escreve quando há falha ou reinício).

## Dia a dia

- **Atualizar o CRM** (quando houver mudança nova): `atualizar-sem-parar.ps1` — ver "Atualizar sem parar o CRM" abaixo (o site continua no ar durante o build).
  Não há mais deploy automático a cada commit. O antigo `atualizar-crm.ps1` é **legado** (parava o site no build inteiro e mira `C:\MMCRM\app`): não use.
- **Log do CRM:** `C:\MMCRM\logs\crm.log`. **Reiniciar:** `Restart-Service MMCRM` (ou `Stop-Process` do processo se travar; o vigia faz isso sozinho).
- **PC:** não pode dormir nem hibernar na tomada (o instalador desliga). Use no-break e deixe o Windows Update fora do horário de trabalho.

## Atualizar sem parar o CRM (desde 2026-12-02)

O serviço roda de **uma pasta** (`nssm get MMCRM AppDirectory`; hoje `C:\MMCRM\app-next`). A versão nova é montada numa pasta **ao lado**
(`C:\MMCRM\releases\<sha-curto>`) enquanto o site segue no ar; só a **troca** (parar, apontar para a pasta nova, iniciar) leva segundos.
Se a verificação depois da troca falhar, o script volta sozinho para a pasta anterior.

**Instalar os scripts (uma vez).** Copie da pasta atual do CRM para `C:\MMCRM\scripts` os 4 arquivos de `servidor-local\windows`:
`atualizar-sem-parar.ps1`, `voltar-versao-anterior.ps1`, `agendar-atualizacao-automatica.ps1` e `atualizar-lib.ps1` (ficam sempre **juntos**).
Depois de cada atualização bem-sucedida, o script mantém essas cópias iguais às da versão nova. Copie também o `watchdog-crm.ps1` novo
para `C:\MMCRM\watchdog-crm.ps1` (ele agora respeita a pausa durante a troca).

**Como atualizar** (PowerShell como administrador; use `$env:MM_NONINTERACTIVE = "1"` se for o Claude Code do PC rodando):

```
C:\MMCRM\scripts\atualizar-sem-parar.ps1 -DryRun    # 1o teste: monta e testa na porta 3001, NAO troca
C:\MMCRM\scripts\atualizar-sem-parar.ps1            # atualiza de verdade (nada novo = sai sem fazer nada)
C:\MMCRM\scripts\atualizar-sem-parar.ps1 -Commit <sha-completo>   # um commit específico
C:\MMCRM\scripts\atualizar-sem-parar.ps1 -SemTeste  # pula o teste da porta 3001
```

O que ele faz: confere espaço (mín. 5 GB) e se há outro build; baixa o commit (clone raso) em `releases\<sha>`; copia o `.env.production`
da pasta atual (sem mostrar); `pnpm install` + `pnpm build` com prioridade baixa; sobe na porta **3001** (só 127.0.0.1) e confere
`/admin/login`, `/` e os arquivos `/_next/static`; troca; confirma `http://127.0.0.1:3000/admin/login` 200 em até 60 s; senão **volta sozinho**.
Guarda a pasta anterior e mais uma; apaga as mais velhas (só dentro de `C:\MMCRM\releases`).
Resultado: `C:\MMCRM\logs\atualizar.log` (histórico), `C:\MMCRM\logs\ultima-atualizacao.json` (resumo) e logs do build em `C:\MMCRM\logs\release-<sha>-*.log`.
Sai com 0 (ok ou nada novo), 1 (falhou; o site segue na versão de antes) ou 3 (já há outra atualização rodando).

**Como voltar** (a versão anterior fica guardada; leva segundos, sem build):

```
C:\MMCRM\scripts\voltar-versao-anterior.ps1
```

**Como agendar** (não vem ligado; o dono decide): todo dia às 05:00, só se houver commit novo no `main`, prioridade baixa, nunca com build em andamento.
A tarefa roda com a conta de quem a criou **e só com essa conta logada** (o login do GitHub do Git fica nela).

```
C:\MMCRM\scripts\agendar-atualizacao-automatica.ps1            # liga (-Hora 04:30 muda o horário)
C:\MMCRM\scripts\agendar-atualizacao-automatica.ps1 -Remover   # desliga
```

Cuidados:
- **Não rode o `instalar-crm.ps1` de novo depois de usar este fluxo**: ele aponta o serviço de volta para `C:\MMCRM\app`. A pasta atual é sempre a do `nssm get MMCRM AppDirectory`.
- Durante a troca os scripts criam `C:\MMCRM\logs\vigia.pausa` (o vigia ignora o CRM por até 15 min). A porta 3001 não é olhada pelo vigia.
- Trava de execução única: `C:\MMCRM\logs\atualizar.lock` (PID e hora; trava velha, de processo morto ou com mais de 4 h, é limpa sozinha).
- A pasta anterior para voltar fica registrada em `C:\MMCRM\releases\estado.json`.

## O que muda no código

`MM_PRODUCTION_HOST=1` (definida pelo serviço) faz o CRM se comportar como em produção: sem banco SQLite local e cookies do painel sempre seguros.
Cookies também ficam seguros atrás do túnel (`x-forwarded-proto`). Ver `lib/runtime.js`.

## Riscos conhecidos

PC desligado, sem internet ou sem luz = site, painel, formulário de captação e Atalho do SMS fora do ar. Ponto único de falha: no-break,
internet reserva e o vigia reduzem, não eliminam.
