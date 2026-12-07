// Trava dos scripts de atualizacao sem parar do CRM no PC do escritorio (servidor-local/windows, dono 2026-12-02).
// Nao executa PowerShell: confere estrutura, ASCII puro (PowerShell 5.1 le .ps1 sem BOM como ANSI), troca com volta automatica,
// apagamento so dentro de C:\MMCRM\releases e que nenhum valor de variavel de ambiente/segredo e impresso.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const dir = path.resolve(import.meta.dirname, "..", "servidor-local", "windows");
const NEW_FILES = [
  "atualizar-sem-parar.ps1",
  "voltar-versao-anterior.ps1",
  "agendar-atualizacao-automatica.ps1",
  "atualizar-lib.ps1"
];
const read = (f) => fs.readFileSync(path.join(dir, f), "utf8");
const allPs1 = () => fs.readdirSync(dir).filter((f) => f.endsWith(".ps1"));

test("arquivos novos existem e o legado aponta para o novo", () => {
  for (const f of NEW_FILES) assert.ok(fs.existsSync(path.join(dir, f)), `falta ${f}`);
  assert.ok(fs.existsSync(path.join(dir, "atualizar-crm.ps1")), "o legado nao pode ser apagado");
  assert.match(read("atualizar-crm.ps1"), /LEGADO[\s\S]*atualizar-sem-parar\.ps1/);
});

test("nenhum .ps1 tem caractere nao-ASCII", () => {
  for (const f of allPs1()) {
    const buf = fs.readFileSync(path.join(dir, f));
    const bad = [...buf].findIndex((b) => b > 127);
    assert.equal(bad, -1, `${f} tem byte nao-ASCII na posicao ${bad}`);
  }
});

test("troca com volta automatica, trava, teste na 3001 e pausa do vigia", () => {
  const lib = read("atualizar-lib.ps1");
  for (const s of [
    "AppDirectory",
    "function Switch-Release",
    "function Restore-OldDir",
    "VOLTA AUTOMATICA",
    "function Start-AndVerify",
    "/admin/login",
    "$TestPort = 3001",
    "$ProdPort = 3000",
    "function Acquire-Lock",
    "vigia.pausa",
    "$MinFreeGb = 5"
  ]) assert.ok(lib.includes(s), `atualizar-lib.ps1 sem: ${s}`);
  const main = read("atualizar-sem-parar.ps1");
  for (const s of ["-DryRun", "-Commit", "-SemTeste", "Switch-Release", "BelowNormal", "NEXT_TELEMETRY_DISABLED", "--frozen-lockfile", "ultima-atualizacao", "MM_NONINTERACTIVE", "-Verb RunAs"]) {
    assert.ok(main.includes(s) || lib.includes(s), `sem: ${s}`);
  }
  assert.ok(read("voltar-versao-anterior.ps1").includes("Switch-Release"));
  const wd = read("watchdog-crm.ps1");
  assert.ok(wd.includes("vigia.pausa"), "watchdog precisa respeitar a pausa");
  assert.ok(lib.includes("C:\\MMCRM\\releases") && lib.includes("estado.json"));
});

test("Remove-Item/rmdir so existem dentro de Remove-ReleaseDir, que trava em C:\\MMCRM\\releases", () => {
  for (const f of NEW_FILES) {
    const src = read(f);
    const m = src.match(/function Remove-ReleaseDir[\s\S]*?\n}\n/);
    const outside = m ? src.replace(m[0], "") : src;
    assert.doesNotMatch(outside, /Remove-Item|rmdir|\brd\s|Delete\(\s*\$[A-Za-z]*Dir|\[System\.IO\.Directory\]::Delete/i, `${f}: apaga pasta fora de Remove-ReleaseDir`);
  }
  const lib = read("atualizar-lib.ps1");
  const body = lib.match(/function Remove-ReleaseDir[\s\S]*?\n}\n/)[0];
  assert.match(body, /\$Releases/);
  assert.match(body, /StartsWith\(\$root/);
  assert.match(body, /throw "Recusei apagar fora de/);
  assert.match(body, /ReparsePoint/);
  assert.match(lib, /\$Releases = Join-Path \$Base "releases"/);
  assert.match(lib, /\$Base = "C:\\MMCRM"/);
  // watchdog e legado nao ganharam apagamento
  assert.doesNotMatch(read("watchdog-crm.ps1"), /Remove-Item/);
});

test("nenhum script imprime variaveis de ambiente ou o .env", () => {
  for (const f of NEW_FILES) {
    const src = read(f);
    assert.doesNotMatch(src, /Get-ChildItem\s+Env:|dir\s+Env:|\bgci\s+Env:|\[Environment\]::GetEnvironmentVariables|\$env:\*/i, `${f}: lista variaveis de ambiente`);
    // nunca le/mostra o conteudo do .env (so copia o arquivo)
    assert.doesNotMatch(src, /(Get-Content|type|cat)\s+[^\n|]*\.env/i, `${f}: le o .env`);
    // nenhuma linha escreve $env:ALGO na tela/log (so atribui)
    for (const line of src.split("\n")) {
      if (/(Say|Write-Log|Write-Host|Write-Output)\b.*\$env:(?!MM_NONINTERACTIVE)/.test(line)) assert.fail(`${f}: imprime variavel de ambiente: ${line.trim()}`);
    }
  }
  const lib = read("atualizar-lib.ps1");
  // o env do servico e lido para aplicar ao processo de teste, nunca escrito em log
  assert.doesNotMatch(lib, /Write-Log[^\n]*AppEnvironmentExtra|Say[^\n]*AppEnvironmentExtra/);
});

test("parametros e saida nao interativa", () => {
  const main = read("atualizar-sem-parar.ps1");
  assert.match(main, /param\(\s*\[switch\]\$DryRun,\s*\[string\]\$Commit = "",\s*\[switch\]\$SemTeste/);
  assert.match(read("agendar-atualizacao-automatica.ps1"), /\[switch\]\$Remover/);
  assert.match(read("agendar-atualizacao-automatica.ps1"), /-Daily -At/);
  assert.match(read("atualizar-lib.ps1"), /function Pause-End \{ if \(\$env:MM_NONINTERACTIVE -ne "1"\)/);
});
