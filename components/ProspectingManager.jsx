"use client";

import { useEffect, useMemo, useState } from "react";
import { Check, CheckSquare, History, Lock, Pencil, RotateCcw, Send, Trash2, Unlock, Upload } from "lucide-react";
import { formatBrazilianPhone } from "@/lib/phone-utils";
import { useWhatsappBlocked } from "@/components/WhatsappAccessProvider";
import { isColdListLock } from "@/lib/cold-list-core.mjs";

// scope diferencia ORIGEM/PROPRIEDADE da base — nunca quem está atendendo:
// "company" = Base da Imobiliária (fila compartilhada, comportamento
// original, sem alterações); "mine" = Minha Base do corretor logado;
// "broker" = drill-down somente leitura de um corretor específico, visível
// apenas para o administrador principal (Prospecção > Bases dos Corretores).
export default function ProspectingManager({
  initialContacts = [],
  isAdmin = false,
  isOwner = false,
  users = [],
  scope = "company",
  label = "Fila compartilhada",
  brokerId = ""
}) {
  const readOnly = scope === "broker";
  // Acesso WhatsApp bloqueado (2026-10-04): o "Disparar" NÃO é renderizado (o servidor também recusa).
  const whatsappBlocked = useWhatsappBlocked();
  // "Minha Base": o corretor pode importar e prospectar a própria base, mas
  // editar/ver histórico/desbloquear/excluir continuam restritos a
  // admin/gestor (mesma regra de hoje na Base da Imobiliária) — não amplia
  // permissões além do estritamente pedido (importar na base própria).
  const canManage = isAdmin && scope === "company";
  // Filtro por DDD e paginação são controles de visualização (não de gestão)
  // — devem existir também no drill-down somente leitura de "Bases dos
  // Corretores".
  const canFilter = canManage || scope === "broker";
  // Excluir/transferir contatos de OUTRO corretor (drill-down de "Bases dos
  // Corretores") é sensível o bastante para ficar restrito exclusivamente ao
  // administrador principal (isOwnerAdminEmail) — nunca a qualquer admin
  // geral/gestor, diferente da fila compartilhada (canManage, inalterado).
  const canBulkManage = canManage || (scope === "broker" && isOwner);
  const canImport = readOnly ? false : scope === "mine" ? true : isAdmin;
  const listEndpoint = scope === "broker" ? `/api/prospecting/broker-bases/${brokerId}` : `/api/prospecting${scope === "mine" ? "?scope=mine" : ""}`;
  const [contacts, setContacts] = useState(initialContacts);
  const [busy, setBusy] = useState("");
  const [summary, setSummary] = useState(null);
  const [history, setHistory] = useState({ id: "", items: [] });
  const [importDraft, setImportDraft] = useState(null);
  const [dddMode, setDddMode] = useState("all");
  const [dddValue, setDddValue] = useState("14");
  const [selectedIds, setSelectedIds] = useState([]);
  const [bulkBrokerId, setBulkBrokerId] = useState("");
  const [pageSize, setPageSize] = useState("10");
  const [currentPage, setCurrentPage] = useState(1);
  // "Disparar" (2026-10-02): estado vem sempre do servidor (Meta 100%, X/10,
  // cooldown) — a tela só mostra; a trava real está na API.
  const [dispatchStatus, setDispatchStatus] = useState(null);
  const [queuedIds, setQueuedIds] = useState([]);
  const filteredContacts = useMemo(() => contacts.filter((contact) => {
    if (dddMode === "equal" && dddValue.length === 2) return getPhoneDdd(contact.phone) === dddValue;
    if (dddMode === "different" && dddValue.length === 2) return getPhoneDdd(contact.phone) !== dddValue;
    return true;
  }), [contacts, dddMode, dddValue]);
  const totalPages = pageSize === "all" ? 1 : Math.max(1, Math.ceil(filteredContacts.length / Number(pageSize)));
  const visibleContacts = useMemo(() => pageSize === "all" ? filteredContacts : filteredContacts.slice((currentPage - 1) * Number(pageSize), currentPage * Number(pageSize)), [filteredContacts, pageSize, currentPage]);
  const allVisibleSelected = filteredContacts.length > 0 && filteredContacts.every((contact) => selectedIds.includes(contact.id));

  useEffect(() => { if (currentPage > totalPages) setCurrentPage(totalPages); }, [currentPage, totalPages]);
  useEffect(() => {
    if (readOnly) return undefined;
    let active = true;
    const load = () => fetch("/api/prospecting/extra-dispatch").then((response) => response.ok ? response.json() : null).then((data) => { if (active && data) setDispatchStatus(data); }).catch(() => {});
    load();
    // Cooldown/processamento mudam com o tempo: atualiza de minuto em minuto — só com a aba visível (cada
    // leitura custa ~10 consultas no servidor; aba em segundo plano não precisa) e relê ao voltar.
    const timer = setInterval(() => { if (document.visibilityState === "visible") load(); }, 60000);
    const onVisible = () => { if (document.visibilityState === "visible") load(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => { active = false; clearInterval(timer); document.removeEventListener("visibilitychange", onVisible); };
  }, [readOnly]);
  const dispatchLocked = !dispatchStatus || !dispatchStatus.available;

  function toggleSelectAll() {
    const visibleIds = filteredContacts.map((contact) => contact.id);
    setSelectedIds((current) => allVisibleSelected
      ? current.filter((id) => !visibleIds.includes(id))
      : Array.from(new Set([...current, ...visibleIds])));
  }

  function toggleContact(id) {
    setSelectedIds((current) => current.includes(id) ? current.filter((item) => item !== id) : [...current, id]);
  }

  async function loadExcel(event) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    try {
      const XLSX = await import("xlsx");
      const workbook = XLSX.read(await file.arrayBuffer(), { type: "array" });
      const raw = XLSX.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]], { defval: "" });
      const headers = Array.from(new Set(raw.flatMap((row) => Object.keys(row))));
      if (!headers.length || !raw.length) throw new Error("A primeira aba da planilha está vazia.");
      setImportDraft({
        headers,
        rows: raw,
        nameColumn: guessColumn(headers, ["nome", "name", "cliente"]),
        phoneColumn: guessColumn(headers, ["whatsapp", "telefone", "phone", "celular", "numero", "número"])
      });
      setSummary(null);
    } catch (error) { alert(error.message || "Não foi possível ler a planilha."); }
  }

  async function confirmImport() {
    if (!importDraft?.nameColumn || !importDraft?.phoneColumn) {
      alert("Selecione as colunas de nome e WhatsApp.");
      return;
    }
    if (importDraft.nameColumn === importDraft.phoneColumn) {
      alert("Nome e WhatsApp devem usar colunas diferentes.");
      return;
    }
    setBusy("import");
    try {
      const rows = importDraft.rows.map((row) => ({ name: row[importDraft.nameColumn], phone: row[importDraft.phoneColumn] }));
      const response = await fetch("/api/prospecting", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ rows, scope }) });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error);
      setSummary(data);
      setImportDraft(null);
      await reload();
    } catch (error) { alert(error.message || "Não foi possível importar a planilha."); }
    finally { setBusy(""); }
  }

  // Não abre o WhatsApp nem envia: põe o cliente na fila de disparo do
  // corretor (um por clique, sem lote).
  async function dispatch(contact) {
    setBusy(contact.id);
    try {
      const response = await fetch(`/api/prospecting/${contact.id}`, { method: "POST" });
      const data = await response.json().catch(() => ({}));
      if (data.status) setDispatchStatus(data.status);
      if (!response.ok) throw new Error(data.error || "Não foi possível adicionar à fila de disparo.");
      setQueuedIds((current) => current.includes(contact.id) ? current : [...current, contact.id]);
    } catch (error) { alert(error.message); }
    finally { setBusy(""); }
  }

  // Prospecção manual 1 a 1 (2026-12-14): reserva o contato e abre o WhatsApp do próprio corretor. Nada automático.
  // O servidor recusa a 3ª prospecção em menos de 1 minuto (anti-banimento).
  async function startManual(contact) {
    setBusy(contact.id);
    const popup = window.open("", "_blank");
    try {
      const response = await fetch(`/api/prospecting/${contact.id}?modo=manual`, { method: "POST" });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || "Não foi possível iniciar a prospecção.");
      setQueuedIds((current) => current.includes(contact.id) ? current : [...current, contact.id]);
      if (data.whatsappUrl) { if (popup) popup.location.href = data.whatsappUrl; else window.location.href = data.whatsappUrl; }
      else if (popup) popup.close();
    } catch (error) { if (popup) popup.close(); alert(error.message); }
    finally { setBusy(""); }
  }

  async function edit(contact) {
    const name = prompt("Nome", contact.name);
    if (name === null) return;
    const phone = prompt("WhatsApp", contact.phone);
    if (phone === null) return;
    await mutate(contact.id, "PATCH", { name, phone });
  }
  async function unblock(contact) { await mutate(contact.id, "PATCH", { action: "unblock" }); }
  async function remove(contact) { if (confirm(`Excluir ${contact.name} da prospecção?`)) await mutate(contact.id, "DELETE"); }
  async function showHistory(contact) {
    if (history.id === contact.id) { setHistory({ id: "", items: [] }); return; }
    const response = await fetch(`/api/prospecting/${contact.id}`);
    const data = await response.json();
    if (!response.ok) { alert(data.error); return; }
    setHistory({ id: contact.id, items: data });
  }
  async function mutate(id, method, body) {
    setBusy(id);
    try {
      const response = await fetch(`/api/prospecting/${id}`, { method, headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error);
      await reload();
    } catch (error) { alert(error.message); }
    finally { setBusy(""); }
  }
  async function reload() { const response = await fetch(listEndpoint); if (response.ok) setContacts(await response.json()); }

  async function bulkAction(action) {
    if (!selectedIds.length) return;
    if (action === "assign" && !bulkBrokerId) return alert("Selecione um corretor.");
    if (action === "delete" && !confirm(`Excluir permanentemente ${selectedIds.length} contato${selectedIds.length === 1 ? "" : "s"} selecionado${selectedIds.length === 1 ? "" : "s"}?`)) return;
    setBusy("bulk");
    try {
      const response = await fetch("/api/prospecting/bulk", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action, ids: selectedIds, assignedUserId: bulkBrokerId, context: scope === "broker" ? "broker" : undefined }) });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || "Não foi possível atualizar os contatos.");
      setSelectedIds([]);
      await reload();
    } catch (error) { alert(error.message); }
    finally { setBusy(""); }
  }

  return (
    <section className="container-page space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div><h2 className="sr-only">Prospecção</h2><p className="text-[11px] font-extrabold uppercase tracking-[0.1em] text-accent-text">{label}</p>{false && !readOnly && dispatchStatus ? <p className="mt-2 flex flex-wrap items-center gap-2 text-sm font-bold text-muted">{dispatchLocked ? <span className="inline-flex items-center gap-1.5 text-navy"><Lock aria-hidden="true" className="h-4 w-4 text-brand" />{dispatchStatus.message}</span> : null}{dispatchStatus.automaticDispatch === "unavailable_restricted" ? <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-200 bg-emerald-50 px-3 py-1 text-xs font-extrabold text-emerald-800"><Unlock aria-hidden="true" className="h-3.5 w-3.5" />Prospecção manual liberada</span> : <span className="rounded-full bg-mist px-2.5 py-0.5 text-xs font-black text-navy" title="Clientes adicionados ao disparo neste ciclo">{dispatchStatus.count}/{dispatchStatus.limit}</span>}</p> : null}</div>
        {canImport ? <label className="premium-button-primary cursor-pointer"><Upload className="h-4 w-4" /> Importar Excel<input className="hidden" type="file" accept=".xlsx" onChange={loadExcel} disabled={busy === "import"} /></label> : null}
      </div>
      {importDraft ? (
        <div className="rounded-panel border border-line bg-white p-5 shadow-soft">
          <h3 className="text-xl font-black text-navy">Identifique as colunas</h3>
          <p className="mt-1 text-sm font-bold text-muted">{importDraft.rows.length} linhas encontradas na primeira aba.</p>
          <div className="mt-4 grid gap-3 sm:grid-cols-2">
            <label className="text-sm font-black text-navy">Coluna do nome<select className="mt-2 h-12 w-full rounded-2xl border border-line bg-white px-4 font-bold outline-none focus:border-brand" value={importDraft.nameColumn} onChange={(event) => setImportDraft((current) => ({ ...current, nameColumn: event.target.value }))}><option value="">Selecione</option>{importDraft.headers.map((header) => <option key={header} value={header}>{header}</option>)}</select></label>
            <label className="text-sm font-black text-navy">Coluna do WhatsApp<select className="mt-2 h-12 w-full rounded-2xl border border-line bg-white px-4 font-bold outline-none focus:border-brand" value={importDraft.phoneColumn} onChange={(event) => setImportDraft((current) => ({ ...current, phoneColumn: event.target.value }))}><option value="">Selecione</option>{importDraft.headers.map((header) => <option key={header} value={header}>{header}</option>)}</select></label>
          </div>
          {importDraft.nameColumn && importDraft.phoneColumn ? <div className="mt-4 rounded-2xl bg-mist px-4 py-3 text-sm text-muted"><strong className="text-navy">Prévia:</strong> {String(importDraft.rows[0]?.[importDraft.nameColumn] || "-")} · {String(importDraft.rows[0]?.[importDraft.phoneColumn] || "-")}</div> : null}
          <div className="mt-4 flex flex-wrap gap-2"><button className="premium-button-primary" disabled={busy === "import"} onClick={confirmImport} type="button">Confirmar importação</button><button className="premium-button-secondary" disabled={busy === "import"} onClick={() => setImportDraft(null)} type="button">Cancelar</button></div>
        </div>
      ) : null}
      {summary ? <div className="rounded-2xl border border-line bg-white px-5 py-4 font-bold text-navy">Importados: {summary.imported} | Duplicados ignorados: {summary.duplicates} | Inválidos: {summary.invalid} | Não contactar ignorados: {summary.doNotContact}</div> : null}
      {canFilter ? <div className="flex flex-wrap items-center gap-3 rounded-panel border border-line bg-white p-3 shadow-soft">
        <label className="min-w-[210px] flex-1 sm:flex-none"><span className="sr-only">Tipo de filtro por DDD</span><select className="h-11 w-full rounded-2xl border border-brand/25 bg-white px-4 text-sm font-extrabold text-navy outline-none focus:border-brand" value={dddMode} onChange={(event) => setDddMode(event.target.value)}><option value="all">Todos os DDDs</option><option value="equal">DDD igual a</option><option value="different">DDD diferente de</option></select></label>
        {dddMode !== "all" ? <label className="w-24"><span className="sr-only">Número do DDD</span><input className="h-11 w-full rounded-2xl border border-brand/25 bg-white px-4 text-center text-sm font-extrabold text-navy outline-none focus:border-brand" inputMode="numeric" maxLength={2} onChange={(event) => setDddValue(event.target.value.replace(/\D/g, "").slice(0, 2))} placeholder="DDD" value={dddValue} /></label> : null}
        <label><span className="sr-only">Quantidade por página</span><select className="h-11 rounded-2xl border border-brand/25 bg-white px-4 text-sm font-extrabold text-navy" value={pageSize} onChange={(event) => { setPageSize(event.target.value); setCurrentPage(1); }}><option value="10">10 por página</option><option value="20">20 por página</option><option value="50">50 por página</option><option value="100">100 por página</option><option value="all">Todos</option></select></label>
        {canBulkManage ? <button className="premium-button-secondary" onClick={toggleSelectAll} type="button"><CheckSquare className="h-4 w-4" /> {allVisibleSelected ? "Desmarcar tudo" : "Selecionar tudo"}</button> : null}
        {canBulkManage && selectedIds.length ? <span className="text-sm font-extrabold text-muted">{selectedIds.length} selecionado{selectedIds.length === 1 ? "" : "s"}</span> : null}
        {canBulkManage && selectedIds.length ? <><select className="h-11 min-w-[190px] rounded-2xl border border-brand/25 bg-white px-4 text-sm font-extrabold text-navy" value={bulkBrokerId} onChange={(event) => setBulkBrokerId(event.target.value)}><option value="">Selecionar corretor</option>{users.map((user) => <option key={user.id} value={user.id}>{user.name}</option>)}</select><button className="premium-button-secondary" disabled={busy === "bulk"} onClick={() => bulkAction("assign")} type="button">Atribuir selecionados</button><button className="inline-flex h-11 items-center gap-2 rounded-full border border-red-200 bg-white px-4 text-sm font-black text-red-700" disabled={busy === "bulk"} onClick={() => bulkAction("delete")} type="button"><Trash2 className="h-4 w-4" />Excluir selecionados</button></> : null}
      </div> : null}
      <div className="grid gap-3">
        {visibleContacts.map((contact) => {
          const blocked = contact.status !== "available";
          const statusLabel = contact.status === "recent_attempt" ? "Tentativa recente" : contact.status === "do_not_contact" ? "Não contactar" : contact.status === "claimed" ? "Em atendimento" : "Disponível";
          return <article key={contact.id} className="rounded-panel border border-line bg-white p-5 shadow-soft">
            <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-center">
              <div className="flex min-w-0 items-start gap-3">{canBulkManage ? <input aria-label={`Selecionar ${contact.name}`} checked={selectedIds.includes(contact.id)} className="mt-1 h-5 w-5 shrink-0 accent-brand" onChange={() => toggleContact(contact.id)} type="checkbox" /> : null}<div><h3 className="text-xl font-black text-navy">{contact.name}</h3><p className="mt-1 font-bold text-muted">{formatBrazilianPhone(contact.phone)}</p><p className={`mt-2 text-sm font-black ${blocked ? "text-red-700" : "text-emerald-700"}`}>{statusLabel}</p>{contact.status === "recent_attempt" ? <p className="text-sm font-bold text-muted">{isColdListLock(contact.availableAfter) ? "Lista fria: cliente arquivado, não volta à fila" : `Disponível novamente em ${formatDate(contact.availableAfter)}`}</p> : null}{canManage && contact.registrationId ? <select className="mt-3 h-9 rounded-xl border border-line bg-white px-3 text-sm font-bold text-navy" value={contact.assignedUserId} onChange={(event) => mutate(contact.id, "PATCH", { assignedUserId: event.target.value })}><option value="">Sem responsável</option>{users.map((user) => <option key={user.id} value={user.id}>{user.name}</option>)}</select> : null}</div></div>
              <div className="flex flex-wrap gap-2">
                {!readOnly && !whatsappBlocked ? (queuedIds.includes(contact.id)
                  ? <button className="premium-button-secondary" disabled type="button"><Check className="h-4 w-4" /> Iniciado</button>
                  : <button className="premium-button-secondary" disabled={blocked || busy === contact.id} onClick={() => startManual(contact)} title="Abre o seu WhatsApp para você chamar o cliente. Máximo de 2 por minuto." type="button"><Send className="h-4 w-4" /> WhatsApp</button>) : null}
                {canManage ? <><button className="icon-button" title="Histórico" onClick={() => showHistory(contact)}><History className="h-4 w-4" /></button><button className="icon-button" title="Editar" onClick={() => edit(contact)}><Pencil className="h-4 w-4" /></button>{["recent_attempt", "do_not_contact"].includes(contact.status) ? <button className="icon-button" title="Retirar bloqueio" onClick={() => unblock(contact)}><RotateCcw className="h-4 w-4" /></button> : null}<button className="icon-button text-red-600" title="Excluir" onClick={() => remove(contact)}><Trash2 className="h-4 w-4" /></button></> : null}
              </div>
            </div>
            {history.id === contact.id ? <div className="mt-4 border-t border-line pt-3 text-sm">{history.items.length ? history.items.map((item) => <p className="py-1 text-muted" key={item.id}><strong className="text-navy">{historyLabel(item.eventType)}</strong> · {item.userName} · {formatDateTime(item.createdAt)}</p>) : <p className="text-muted">Nenhum evento registrado.</p>}</div> : null}
          </article>;
        })}
        {!visibleContacts.length ? <div className="rounded-panel border border-line bg-white p-10 text-center font-black text-navy">Nenhum contato disponível para este filtro.</div> : null}
      </div>
      {pageSize !== "all" && totalPages > 1 ? <div className="flex items-center justify-center gap-3"><button className="premium-button-secondary" disabled={currentPage === 1} onClick={() => setCurrentPage((page) => Math.max(1, page - 1))} type="button">Anterior</button><span className="text-sm font-black text-muted">Página {currentPage} de {totalPages}</span><button className="premium-button-secondary" disabled={currentPage === totalPages} onClick={() => setCurrentPage((page) => Math.min(totalPages, page + 1))} type="button">Próxima</button></div> : null}
    </section>
  );
}

function guessColumn(headers, names) { return headers.find((header) => { const normalized = String(header).trim().toLowerCase(); return names.some((name) => normalized === name || normalized.startsWith(name)); }) || ""; }
function getPhoneDdd(value) { const digits = String(value || "").replace(/\D/g, ""); const national = digits.startsWith("55") ? digits.slice(2) : digits; return national.slice(0, 2); }
function formatDate(value) { return value ? new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo" }).format(new Date(value)) : ""; }
function formatDateTime(value) { return value ? new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo", dateStyle: "short", timeStyle: "short" }).format(new Date(value)) : ""; }
function historyLabel(value) { return ({ claimed: "Contato assumido", bulk_assigned: "Atribuído em massa", in_service: "Em atendimento", returned: "Devolvido por 30 dias", auto_returned: "Devolvido automaticamente por 30 dias", do_not_contact: "Não contactar", unblocked: "Bloqueio removido", edited: "Contato editado", cold_list_archived: "Lista fria: arquivado após 3 passagens sem resposta" })[value] || value; }
