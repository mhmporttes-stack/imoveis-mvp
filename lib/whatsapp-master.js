import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";

import { saveWhatsappMasterRuntimeSettings } from "./crm";
import { canonicalWhatsappPhone, digitsOnly, toWhatsAppDigits } from "./phone-utils";
import { findConversationByPhone, findDoNotContactInboundBlock, findLatestRegistrationIdsByPhones, findRecentFormRegistration } from "./client-phone-lookup";
import { isFormCompletionMessage, shouldSuppressKeywordReply } from "./whatsapp-form-completion.mjs";
import { hasContactCodeMarker } from "./whatsapp-contact-code-core.mjs";
import { isHumanAttendingPhone } from "./whatsapp-attendance";
import { findInternalTeamPhone } from "./internal-phones";
import { getSupabaseAdminClient } from "./supabase";
import {
  buildAutomationResponseText,
  findResponsibleBrokerProfileByPhone,
  incrementAutomationReplyTriggerCount,
  materializeClientFromAutomationReply,
  matchAutomationReply
} from "./whatsapp-automation-replies";

const DEFAULT_GRAPH_VERSION = "v23.0";

// Caixa de entrada: as mensagens recebidas pelo número oficial já ficam
// gravadas em whatsapp_master_events (processWhatsappWebhook, abaixo) desde
// que a integração existe — só não existia nenhuma tela para ver essa lista.
// Só "message" (o que o cliente mandou de verdade); "sent"/"delivered"/"read"
// são status de entrega das mensagens que O SISTEMA envia, ruído numa caixa
// de entrada. "Carregar mais" por cursor de created_at, mais barato que
// OFFSET numa tabela que só cresce.
export async function listWhatsappMasterEvents({ limit = 30, beforeCreatedAt = "" } = {}) {
  const supabase = getSupabaseAdminClient();
  if (!supabase) throw new Error("Supabase administrativo não configurado.");

  let query = supabase
    .from("whatsapp_master_events")
    .select("id, message_id, sender_phone, contact_name, message_type, message_text, event_at, received_at, related_client_id, created_at")
    .eq("event_type", "message")
    .order("created_at", { ascending: false })
    .limit(Math.min(Math.max(Number(limit) || 30, 1), 100));

  if (beforeCreatedAt) query = query.lt("created_at", beforeCreatedAt);

  const { data, error } = await query;
  if (error) throw error;

  const clientIds = [...new Set((data || []).map((row) => row.related_client_id).filter(Boolean))];
  const clientsById = clientIds.length ? await getClientsByIds(clientIds) : {};

  return (data || []).map((row) => ({
    id: row.id,
    senderPhone: row.sender_phone || "",
    contactName: row.contact_name || "",
    messageType: row.message_type || "text",
    messageText: row.message_text || "",
    eventAt: row.event_at || row.received_at || row.created_at,
    createdAt: row.created_at,
    client: clientsById[row.related_client_id] || null
  }));
}

async function getClientsByIds(ids) {
  const supabase = getSupabaseAdminClient();
  const { data, error } = await supabase.from("simulation_registrations").select("id, full_name, client_code").in("id", ids);
  if (error) throw error;
  return (data || []).reduce((result, row) => {
    result[row.id] = { id: row.id, name: row.full_name || "Cliente sem nome", code: row.client_code || "" };
    return result;
  }, {});
}

export function getWhatsappMasterEnvironmentStatus() {
  return {
    accessToken: Boolean(process.env.WHATSAPP_ACCESS_TOKEN),
    phoneNumberId: Boolean(process.env.WHATSAPP_PHONE_NUMBER_ID),
    businessAccountId: Boolean(process.env.WHATSAPP_BUSINESS_ACCOUNT_ID),
    webhookVerifyToken: Boolean(process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN),
    appSecret: Boolean(getAppSecret())
  };
}

export function getWhatsappMasterDisplaySettings(settings) {
  const environment = getWhatsappMasterEnvironmentStatus();
  return {
    ...settings,
    phone: process.env.WHATSAPP_DISPLAY_PHONE_NUMBER || settings.phone,
    connectionStatus: environment.accessToken && environment.phoneNumberId
      ? settings.connectionStatus
      : "not_configured"
  };
}

export async function testWhatsappMasterConnection(updatedBy = null) {
  const token = process.env.WHATSAPP_ACCESS_TOKEN || "";
  const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID || "";
  const checkedAt = new Date().toISOString();

  if (!token || !phoneNumberId) {
    const settings = await saveWhatsappMasterRuntimeSettings({
      connectionStatus: "not_configured",
      phoneNumberId,
      businessAccountId: process.env.WHATSAPP_BUSINESS_ACCOUNT_ID || "",
      lastCheckedAt: checkedAt,
      lastError: "Credenciais da Meta ainda não configuradas."
    }, updatedBy);
    return { ok: false, settings, error: settings.lastError };
  }

  try {
    const version = normalizeGraphVersion(process.env.WHATSAPP_GRAPH_API_VERSION);
    const url = new URL(`https://graph.facebook.com/${version}/${encodeURIComponent(phoneNumberId)}`);
    url.searchParams.set("fields", "display_phone_number,verified_name,quality_rating");
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      cache: "no-store",
      signal: AbortSignal.timeout(12000)
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || payload?.error) throw new Error(sanitizeMetaError(payload?.error));

    const settings = await saveWhatsappMasterRuntimeSettings({
      phone: payload.display_phone_number || "",
      connectionStatus: "connected",
      phoneNumberId,
      businessAccountId: process.env.WHATSAPP_BUSINESS_ACCOUNT_ID || "",
      lastConnectedAt: checkedAt,
      lastCheckedAt: checkedAt,
      lastError: "",
      active: true
    }, updatedBy);
    return {
      ok: true,
      settings,
      meta: { verifiedName: payload.verified_name || "", qualityRating: payload.quality_rating || "" }
    };
  } catch (error) {
    const message = error?.name === "TimeoutError"
      ? "A API da Meta não respondeu a tempo."
      : String(error?.message || "Falha ao validar a conexão com a Meta.").slice(0, 240);
    const settings = await saveWhatsappMasterRuntimeSettings({
      connectionStatus: "disconnected",
      phoneNumberId,
      businessAccountId: process.env.WHATSAPP_BUSINESS_ACCOUNT_ID || "",
      lastCheckedAt: checkedAt,
      lastError: message
    }, updatedBy);
    return { ok: false, settings, error: message };
  }
}

// Mensagem de TEXTO livre (não template) — só pode ser mandada dentro da
// janela de 24h após a última mensagem do cliente (regra da própria Meta),
// que é exatamente a situação aqui: estamos respondendo a uma mensagem que
// ELE acabou de mandar. Por isso não precisa de template aprovado, ao
// contrário de sendWhatsappTemplateMessage (usada pelo Disparo, que manda
// pra quem não iniciou conversa nenhuma).
// allowRawRecipient: usado pelo CHAT para RESPONDER a quem escreveu — o
// número vem da própria Meta (wa_id), então vale mesmo quando não passa na
// validação de celular brasileiro (ex.: sem o nono dígito, número de fora).
export async function sendWhatsappTextMessage({ to, text, allowRawRecipient = false, replyToMessageId = "" }) {
  const token = process.env.WHATSAPP_ACCESS_TOKEN || "";
  const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID || "";
  const recipient = toWhatsAppDigits(to) || (allowRawRecipient ? digitsOnly(to) : "");
  const body = String(text || "").trim();

  if (!token || !phoneNumberId) throw new Error("Credenciais da Meta Cloud API não configuradas.");
  if (!recipient) throw new Error("WhatsApp do destinatário inválido.");
  if (!body) throw new Error("Mensagem vazia.");

  const version = normalizeGraphVersion(process.env.WHATSAPP_GRAPH_API_VERSION);
  const response = await fetch(`https://graph.facebook.com/${version}/${encodeURIComponent(phoneNumberId)}/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: recipient,
      type: "text",
      // Link na mensagem: pede a prévia (cartão com foto e título) — sem isso a Meta entrega só o texto (2026-10-09).
      text: { body: body.slice(0, 4096), ...(/https?:\/\//i.test(body) ? { preview_url: true } : {}) },
      ...(replyToMessageId ? { context: { message_id: replyToMessageId } } : {})
    }),
    cache: "no-store",
    signal: AbortSignal.timeout(12000)
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload?.error) throw new Error(sanitizeMetaError(payload?.error));

  const messageId = String(payload?.messages?.[0]?.id || "");
  if (!messageId) throw new Error("A Meta não retornou o ID da mensagem enviada.");
  return { messageId, recipient: String(payload?.contacts?.[0]?.wa_id || recipient) };
}

// Mensagem já no formato da Cloud API ({type:"text"|"interactive", ...}) —
// usada pelos Fluxos (botões de resposta, lista, botão de link). Mesmas regras
// da mensagem de texto livre: só dentro da janela de 24h e nunca expõe o token.
// Texto com link: pede a prévia do link (preview_url), como o WhatsApp do celular faz.
function withLinkPreview(message) {
  if (message?.type !== "text" || !message.text?.body || message.text.preview_url !== undefined) return message;
  return /https?:\/\//i.test(message.text.body) ? { ...message, text: { ...message.text, preview_url: true } } : message;
}

export async function sendWhatsappMessagePayload({ to, message, allowRawRecipient = true }) {
  const token = process.env.WHATSAPP_ACCESS_TOKEN || "";
  const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID || "";
  const recipient = toWhatsAppDigits(to) || (allowRawRecipient ? digitsOnly(to) : "");

  if (!token || !phoneNumberId) throw new Error("Credenciais da Meta Cloud API não configuradas.");
  if (!recipient) throw new Error("WhatsApp do destinatário inválido.");
  if (!message || !["text", "interactive", "image", "audio", "document", "reaction"].includes(message.type)) throw new Error("Mensagem inválida.");

  const version = normalizeGraphVersion(process.env.WHATSAPP_GRAPH_API_VERSION);
  const response = await fetch(`https://graph.facebook.com/${version}/${encodeURIComponent(phoneNumberId)}/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ messaging_product: "whatsapp", recipient_type: "individual", to: recipient, ...withLinkPreview(message) }),
    cache: "no-store",
    signal: AbortSignal.timeout(12000)
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload?.error) {
    // `metaRejected`: a Meta respondeu e RECUSOU a mensagem (nada foi entregue) — quem chama pode tentar outro formato com
    // segurança. Falha de rede/tempo esgotado não tem a marca: a mensagem pode ter saído (nunca reenviar nesses casos).
    throw Object.assign(new Error(sanitizeMetaError(payload?.error)), { metaRejected: true });
  }

  const messageId = String(payload?.messages?.[0]?.id || "");
  if (!messageId) throw new Error("A Meta não retornou o ID da mensagem enviada.");
  return { messageId, recipient: String(payload?.contacts?.[0]?.wa_id || recipient) };
}

// "Digitando…" para o cliente (Cloud API: marca a mensagem dele como lida e mostra o indicador por até 25 s ou até a
// próxima mensagem). Só funciona respondendo a uma mensagem recebida; best-effort — nunca derruba o envio.
export async function sendTypingIndicator(inboundMessageId) {
  const token = process.env.WHATSAPP_ACCESS_TOKEN || "";
  const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID || "";
  if (!token || !phoneNumberId || !inboundMessageId) return false;
  try {
    const version = normalizeGraphVersion(process.env.WHATSAPP_GRAPH_API_VERSION);
    const response = await fetch(`https://graph.facebook.com/${version}/${encodeURIComponent(phoneNumberId)}/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ messaging_product: "whatsapp", status: "read", message_id: inboundMessageId, typing_indicator: { type: "text" } }),
      cache: "no-store",
      signal: AbortSignal.timeout(5000)
    });
    return response.ok;
  } catch {
    return false;
  }
}

// Automação de resposta por palavra-chave (Disparo → cliente responde →
// resposta automática, opcionalmente com o contato indo pra roleta). Regras
// e textos são geridos em lib/whatsapp-automation-replies.js — aqui só liga
// "chegou mensagem" com "manda a resposta configurada".
async function processAutomationReply(event) {
  // Integrante da equipe escrevendo para o número: automação de cliente não
  // responde (regra do dono, 2026-10-02 — conversa interna ≠ cliente).
  if (await findInternalTeamPhone(event.sender_phone)) {
    console.info(JSON.stringify({ source: "whatsapp-automation-reply", event: "skipped_team_phone", messageId: event.message_id }));
    return;
  }
  // Atendimento humano ativo (uma pessoa respondeu este cliente pelo Chat há menos
  // de 30 min): a resposta automática por palavra-chave não interfere na conversa.
  if (await isHumanAttendingPhone(event.sender_phone)) {
    console.info(JSON.stringify({ source: "whatsapp-automation-reply", event: "skipped_human_attending", messageId: event.message_id }));
    return;
  }

  // Cliente que ACABOU de preencher o formulário (mensagem do botão "Receber minha simulação"
  // ou cadastro recente por formulário/link) já tem corretor: a resposta automática não interfere.
  const isFormMessage = isFormCompletionMessage(event.message_text);
  // Mensagem com o código do atendimento (botões do link, dono 2026-10-20): cliente já cadastrado — sem resposta por palavra-chave.
  const codedContact = hasContactCodeMarker(event.message_text);
  const recentForm = isFormMessage || codedContact ? null : await findRecentFormRegistration(event.sender_phone);
  if (shouldSuppressKeywordReply({ isFormMessage, recentForm: Boolean(recentForm), codedContact })) {
    console.info(JSON.stringify({ source: "whatsapp-automation-reply", event: "skipped_post_form_contact", messageId: event.message_id, byMessage: isFormMessage }));
    return;
  }

  const rule = await matchAutomationReply(event.message_text);
  if (!rule) return;

  // "Não contactar" (regra inviolável 9; PRO-8): nem resposta nem roleta, mesmo quando o cliente volta a escrever —
  // reativar é decisão humana. Erro na checagem lança (o chamador registra) e nada é enviado.
  const conversation = await findConversationByPhone(event.sender_phone, "id, client_id");
  const doNotContactReason = await findDoNotContactInboundBlock(event.sender_phone, conversation?.client_id || null);
  if (doNotContactReason) {
    console.info(JSON.stringify({ source: "whatsapp-automation-reply", event: "skipped_do_not_contact", reason: doNotContactReason, ruleId: rule.id, messageId: event.message_id }));
    return;
  }

  let brokerProfile = null;
  if (rule.forwardToRoleta) {
    const result = await materializeClientFromAutomationReply({
      phone: event.sender_phone,
      name: event.contact_name,
      conversationId: conversation?.id || null,
      via: "keyword_reply",
      details: { ruleId: rule.id }
    });
    brokerProfile = result.brokerProfile;
  }
  // Já é cliente (ex.: repetiu o texto do anúncio): usa o link do corretor responsável, não o genérico.
  if (!brokerProfile) brokerProfile = await findResponsibleBrokerProfileByPhone(event.sender_phone);

  const responseText = buildAutomationResponseText(rule.responseMessage, { brokerProfile });
  const sent = await sendWhatsappTextMessage({ to: event.sender_phone, text: responseText, allowRawRecipient: true });
  await incrementAutomationReplyTriggerCount(rule.id);

  // Aparece no CHAT como mensagem de "automação" (best-effort — nunca derruba
  // a automação em si).
  try {
    const { recordOutboundAutomationMessage } = await import("./whatsapp-chat");
    await recordOutboundAutomationMessage({
      phone: event.sender_phone,
      text: responseText,
      metaMessageId: sent.messageId,
      automationId: rule.id,
      metadata: { kind: "keyword_reply" }
    });
  } catch (chatError) {
    console.warn("Falha ao registrar a resposta automática no CHAT:", chatError?.message || chatError);
  }
}

// buttonUrlParameter: só usado quando o template tem um botão de URL
// DINÂMICA (ex.: "{{site}}/simulacao?c={{1}}", criado com essa variável em
// createWhatsappMessageTemplate) — a Meta exige o valor do sufixo em um
// component `type: "button"` próprio, separado do corpo. Nunca a URL inteira,
// só o parâmetro que preenche {{1}} nela.
// callbackData: texto opaco (até 512 caracteres) que a Meta devolve nos webhooks de
// status desta mensagem (biz_opaque_callback_data) — o Disparo usa o ID da própria
// linha para reconciliar envios interrompidos sem reenviar.
//
// Erros lançados aqui carregam `metaRejected = true` quando a Meta RESPONDEU com
// erro, ou `notSent = true` quando falhou antes de chamar a Meta (validação local) —
// nos dois casos a mensagem certamente NÃO foi aceita. Sem essas marcas (timeout, rede, resposta
// sem ID) o resultado é DESCONHECIDO: a Meta pode ter aceitado — quem chama nunca
// deve reenviar automaticamente.
function notSentError(message) {
  const error = new Error(message);
  error.notSent = true;
  return error;
}

export async function sendWhatsappTemplateMessage({ to, templateName, languageCode = "pt_BR", bodyParameters = [], buttonUrlParameter = "", callbackData = "" }) {
  const token = process.env.WHATSAPP_ACCESS_TOKEN || "";
  const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID || "";
  const recipient = toWhatsAppDigits(to);
  const cleanTemplateName = String(templateName || "").trim();

  // Falhas ANTES de qualquer chamada à Meta: a mensagem certamente não foi enviada (notSent).
  if (!token || !phoneNumberId) throw notSentError("Credenciais da Meta Cloud API não configuradas.");
  if (!recipient) throw notSentError("WhatsApp do destinatário inválido.");
  if (!cleanTemplateName) throw notSentError("Modelo de lembrete do WhatsApp não configurado.");

  const template = {
    name: cleanTemplateName,
    language: { code: String(languageCode || "pt_BR").trim() || "pt_BR" }
  };
  const components = [];
  const parameters = bodyParameters.map((value) => ({ type: "text", text: cleanTemplateParameter(value) }));
  if (parameters.length) components.push({ type: "body", parameters });
  if (buttonUrlParameter) {
    components.push({
      type: "button",
      sub_type: "url",
      index: "0",
      parameters: [{ type: "text", text: cleanTemplateParameter(buttonUrlParameter) }]
    });
  }
  if (components.length) template.components = components;

  const version = normalizeGraphVersion(process.env.WHATSAPP_GRAPH_API_VERSION);
  const response = await fetch(`https://graph.facebook.com/${version}/${encodeURIComponent(phoneNumberId)}/messages`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: recipient,
      type: "template",
      template,
      ...(callbackData ? { biz_opaque_callback_data: String(callbackData).slice(0, 512) } : {})
    }),
    cache: "no-store",
    signal: AbortSignal.timeout(12000)
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload?.error) {
    const rejection = new Error(sanitizeMetaError(payload?.error));
    rejection.metaRejected = true;
    throw rejection;
  }

  const messageId = String(payload?.messages?.[0]?.id || "");
  if (!messageId) throw new Error("A Meta não retornou o ID da mensagem enviada.");
  return { messageId, recipient: String(payload?.contacts?.[0]?.wa_id || recipient) };
}

// Cria um modelo (template) de mensagem na Meta para ser usado depois com
// sendWhatsappTemplateMessage — igual ao modelo de lembrete de atividade
// (WHATSAPP_REMINDER_TEMPLATE_NAME), só que criado por aqui em vez de manual
// no WhatsApp Manager. A Meta sempre exige revisão antes do modelo poder ser
// usado (normalmente minutos, às vezes até 24h) — status volta "PENDING".
// Suporta cabeçalho/corpo/rodapé/botão (item 5 do pedido "Disparo") mantendo
// 100% de retrocompatibilidade com o uso atual (provisionamento dos 3
// templates fixos do resumo diário só passa name/category/languageCode/
// bodyText/bodyExample — todos os campos novos são opcionais). O botão, se
// informado, é sempre do tipo URL DINÂMICA ({{1}} no final da URL) — é assim
// que uma campanha nova pode reaproveitar o MESMO template apontando para um
// link diferente a cada disparo (ver sendWhatsappTemplateMessage,
// buttonUrlParameter), sem precisar de um template por campanha.
// Limite de texto por botão de resposta rápida em template — mesmo valor (20) já usado pelos botões
// interativos do resto do app (Fluxos, Chat), para o dono nunca ter que decorar dois limites diferentes.
const QUICK_REPLY_BUTTON_MAX = 20;
const MAX_QUICK_REPLY_BUTTONS = 3;

export async function createWhatsappMessageTemplate({
  name,
  category = "UTILITY",
  languageCode = "pt_BR",
  headerText = "",
  bodyText,
  bodyExample = [],
  footerText = "",
  buttonText = "",
  buttonUrlTemplate = "",
  // Botões de resposta rápida (até 3, textos livres) — alternativa ao botão de link acima. A Meta não permite
  // misturar os dois tipos no mesmo componente BUTTONS, então um exclui o outro (resposta rápida tem prioridade
  // se os dois vierem preenchidos por engano).
  quickReplyButtons = []
}) {
  const token = process.env.WHATSAPP_ACCESS_TOKEN || "";
  const businessAccountId = process.env.WHATSAPP_BUSINESS_ACCOUNT_ID || "";
  const cleanName = String(name || "").trim();
  const cleanBody = String(bodyText || "").trim();

  if (!token || !businessAccountId) throw new Error("Credenciais da Meta Cloud API não configuradas.");
  if (!cleanName) throw new Error("Nome do modelo não informado.");
  if (!cleanBody) throw new Error("Texto do modelo não informado.");

  const cleanQuickReplies = (Array.isArray(quickReplyButtons) ? quickReplyButtons : [])
    .map((label) => String(label || "").trim())
    .filter(Boolean)
    .slice(0, MAX_QUICK_REPLY_BUTTONS);
  for (const label of cleanQuickReplies) {
    if (label.length > QUICK_REPLY_BUTTON_MAX) throw new Error(`Botão "${label}" passa de ${QUICK_REPLY_BUTTON_MAX} caracteres.`);
  }
  if (new Set(cleanQuickReplies.map((label) => label.toLowerCase())).size !== cleanQuickReplies.length) {
    throw new Error("Há botões de resposta rápida repetidos.");
  }

  const components = [];
  const cleanHeader = String(headerText || "").trim();
  if (cleanHeader) components.push({ type: "HEADER", format: "TEXT", text: cleanHeader });

  const bodyComponent = { type: "BODY", text: cleanBody };
  if (bodyExample.length) bodyComponent.example = { body_text: [bodyExample] };
  components.push(bodyComponent);

  const cleanFooter = String(footerText || "").trim();
  if (cleanFooter) components.push({ type: "FOOTER", text: cleanFooter });

  if (cleanQuickReplies.length) {
    components.push({ type: "BUTTONS", buttons: cleanQuickReplies.map((label) => ({ type: "QUICK_REPLY", text: label })) });
  } else {
    const cleanButtonText = String(buttonText || "").trim();
    const cleanButtonUrl = String(buttonUrlTemplate || "").trim();
    if (cleanButtonText && cleanButtonUrl) {
      components.push({
        type: "BUTTONS",
        buttons: [{ type: "URL", text: cleanButtonText, url: cleanButtonUrl, example: [buildButtonUrlExample(cleanButtonUrl)] }]
      });
    }
  }

  const version = normalizeGraphVersion(process.env.WHATSAPP_GRAPH_API_VERSION);
  const response = await fetch(`https://graph.facebook.com/${version}/${encodeURIComponent(businessAccountId)}/message_templates`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ name: cleanName, language: languageCode, category, components }),
    cache: "no-store",
    signal: AbortSignal.timeout(15000)
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload?.error) throw new Error(sanitizeMetaError(payload?.error));

  return { id: payload?.id || "", status: payload?.status || "PENDING", category: payload?.category || category, components };
}

// A Meta exige um exemplo de valor plausível para o parâmetro dinâmico de um
// botão URL na hora de submeter o template (não afeta o disparo real, só a
// análise) — usa "exemplo123" no lugar de {{1}} na própria URL configurada.
function buildButtonUrlExample(urlTemplate) {
  return urlTemplate.replace(/\{\{\d+\}\}/g, "exemplo123");
}

// Usado antes de criar um modelo novo, para não tentar recriar um que já
// existe — a Meta rejeita nome duplicado. Também é a base da sincronização
// do Disparo (item 9 do pedido):
// `id`/`components` a mais aqui são o que permite reconciliar templates que já
// existiam na conta com o registro local (whatsapp_templates) sem duplicar.
// Segue paginação da Graph API (`paging.next`) — uma conta com muitos
// templates não pode ficar limitada aos primeiros 200.
export async function listWhatsappMessageTemplates() {
  const token = process.env.WHATSAPP_ACCESS_TOKEN || "";
  const businessAccountId = process.env.WHATSAPP_BUSINESS_ACCOUNT_ID || "";
  if (!token || !businessAccountId) throw new Error("Credenciais da Meta Cloud API não configuradas.");

  const version = normalizeGraphVersion(process.env.WHATSAPP_GRAPH_API_VERSION);
  let url = new URL(`https://graph.facebook.com/${version}/${encodeURIComponent(businessAccountId)}/message_templates`);
  url.searchParams.set("fields", "id,name,status,category,language,components");
  url.searchParams.set("limit", "200");

  const templates = [];
  for (let page = 0; page < 10 && url; page += 1) {
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      cache: "no-store",
      signal: AbortSignal.timeout(15000)
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || payload?.error) throw new Error(sanitizeMetaError(payload?.error));
    templates.push(...(payload?.data || []));
    url = payload?.paging?.next ? new URL(payload.paging.next) : null;
  }
  return templates;
}

// Consulta status/detalhe de UM template específico pelo Meta template ID —
// usada para atualizar o status de um template já criado sem precisar
// relistar a conta inteira (item 8: "Status dos templates").
export async function getWhatsappMessageTemplateStatus(metaTemplateId) {
  const token = process.env.WHATSAPP_ACCESS_TOKEN || "";
  const id = String(metaTemplateId || "").trim();
  if (!token) throw new Error("Credenciais da Meta Cloud API não configuradas.");
  if (!id) throw new Error("ID do template na Meta não informado.");

  const version = normalizeGraphVersion(process.env.WHATSAPP_GRAPH_API_VERSION);
  const url = new URL(`https://graph.facebook.com/${version}/${encodeURIComponent(id)}`);
  url.searchParams.set("fields", "id,name,status,category,language,components");
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
    cache: "no-store",
    signal: AbortSignal.timeout(15000)
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload?.error) throw new Error(sanitizeMetaError(payload?.error));
  return payload;
}

export function verifyWhatsappWebhookChallenge(searchParams) {
  const expected = process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN || "";
  const mode = searchParams.get("hub.mode") || "";
  const token = searchParams.get("hub.verify_token") || "";
  const challenge = searchParams.get("hub.challenge") || "";
  return expected && mode === "subscribe" && challenge && safeEqual(token, expected) ? challenge : null;
}

export function verifyWhatsappWebhookSignature(rawBody, signature) {
  const secret = getAppSecret();
  if (!secret || !signature?.startsWith("sha256=")) return false;
  const expected = `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`;
  return safeEqual(signature, expected);
}

export async function processWhatsappWebhook(payload) {
  const configuredPhoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID || "";
  const metadata = getWebhookMetadata(payload);

  if (!configuredPhoneNumberId) throw new Error("ID do número WhatsApp Master não configurado.");
  if (!metadata.phoneNumberIds.includes(configuredPhoneNumberId)) {
    return { received: 0, inserted: 0, ignored: "phone_number_id_mismatch" };
  }

  const events = extractWhatsappEvents(payload, configuredPhoneNumberId);
  if (!events.length) return { received: 0, inserted: 0 };

  const supabase = getSupabaseAdminClient();
  if (!supabase) throw new Error("Supabase não configurado no servidor.");

  // Um webhook pode trazer dezenas de eventos de uma vez (a Meta agrupa) —
  // busca todos os telefones remetentes numa única consulta em vez de uma
  // por evento, senão um webhook de uma campanha de Disparo vira dezenas de
  // round-trips sequenciais só pra correlacionar cliente.
  const clientByPhone = await findLatestRegistrationIdsByPhones(events.map((event) => event.sender_phone));
  // Botões do link (/s/<token> e "Receber minha simulação", dono 2026-10-18): a mensagem traz o código do atendimento; o
  // cadastro do código vira o cliente deste telefone nesta entrega (conversa nova já nasce ligada a ele, sem roleta nem
  // cliente novo). Cliente arquivado não entra (WA-13). Falha aqui só registra: segue o vínculo por telefone de sempre.
  let codedContacts = new Map();
  try {
    const { resolveCodedContacts } = await import("./whatsapp-contact-code");
    codedContacts = await resolveCodedContacts(events, clientByPhone);
    for (const [phone, { registration }] of codedContacts) {
      if (registration.status !== "archived") clientByPhone.set(phone, registration.id);
    }
  } catch (codeError) {
    console.error("Falha ao ler o código do atendimento das mensagens do WhatsApp oficial:", codeError?.message || codeError);
  }
  const rows = events.map((event) => ({ ...event, related_client_id: event.sender_phone ? clientByPhone.get(event.sender_phone) || null : null }));

  // select() após upsert com ignoreDuplicates:true só devolve as linhas
  // REALMENTE inseridas agora (a Meta reentrega o mesmo evento às vezes) —
  // é o que garante que a automação de resposta abaixo nunca processa o
  // mesmo "sim" do cliente duas vezes por causa de um reenvio de webhook.
  const { data, error } = await supabase
    .from("whatsapp_master_events")
    .upsert(rows, { onConflict: "event_key", ignoreDuplicates: true })
    .select("id, event_type, direction, sender_phone, contact_name, message_text, message_id, message_type, raw_payload");
  if (error) throw error;

  // CHAT (WhatsApp Master > Chat): projeta mensagens recebidas em
  // conversa/mensagem e aplica os status de entrega das mensagens enviadas
  // pelo CRM. Idempotente (chaveado pelo ID da Meta) e best-effort: uma falha
  // aqui não pode impedir a automação/sincronizações abaixo nem fazer a Meta
  // reenviar o webhook inteiro — o evento bruto já está em whatsapp_master_events.
  try {
    const { projectChatFromEvents } = await import("./whatsapp-chat");
    await projectChatFromEvents(events, clientByPhone);
  } catch (chatError) {
    console.error("Falha ao projetar o webhook no CHAT do WhatsApp:", chatError?.message || chatError);
  }

  // Conversa vinda de um botão do link: ligada ao cliente do código e entregue ao corretor responsável (antes do cadastro
  // automático do contato direto, para nunca virar cliente novo nem ir à roleta).
  if (codedContacts.size) {
    try {
      const { attachCodedConversations } = await import("./whatsapp-contact-code");
      await attachCodedConversations(codedContacts);
    } catch (attachError) {
      console.error("Falha ao atribuir a conversa do código do atendimento:", attachError?.message || attachError);
    }
  }

  // "Pare" (B12, regra do dono 2026-10-12): pedido claro para parar → frase de confirmação + "Não contactar", ANTES da
  // roleta, do Fluxo, da palavra-chave e da resposta fora do horário. As mensagens de quem pediu saem dessas automações.
  let optedOutPhones = new Set();
  try {
    const { processOfficialOptOuts } = await import("./prospecting-reply");
    optedOutPhones = await processOfficialOptOuts(data || []);
  } catch (optOutError) {
    console.error("Falha ao processar o pedido para parar no número oficial:", optOutError?.message || optOutError);
  }
  let automationRows = (data || []).filter((row) => !optedOutPhones.has(row.sender_phone));

  // Mensagens de NÚMERO DA EQUIPE no Oficial (dono, 2026-11-10 — WA-40): (1) resposta "sim"/"ok" à oferta ao próximo da roleta
  // (casada pelo telefone com a oferta pendente; resposta tardia = fila de aceite tardio); (2) o "Bom dia, já estou disponível"
  // das 08:00 (e o reenvio "oi"/👋) NÃO dispara Fluxo, palavra-chave nem resposta fora do horário — WA-12: nunca vira cliente/card.
  // Roda antes das automações; falha aqui nunca derruba o webhook.
  try {
    const teamHandled = new Set();
    const { processRouletteOfferReplies } = await import("./roulette-offer");
    for (const phone of await processRouletteOfferReplies(automationRows)) teamHandled.add(phone);
    const { isKeepaliveMessage } = await import("./official-window-keepalive-core.mjs");
    for (const row of automationRows) {
      if (row.event_type === "message" && row.direction === "inbound" && row.sender_phone && isKeepaliveMessage(row.message_text) && await findInternalTeamPhone(row.sender_phone)) teamHandled.add(row.sender_phone);
    }
    if (teamHandled.size) automationRows = automationRows.filter((row) => !teamHandled.has(row.sender_phone));
  } catch (teamError) {
    console.error("Falha ao tratar mensagem da equipe no número oficial:", teamError?.message || teamError);
  }

  // Lista de documentos pedida pelo botão da apresentação (código do atendimento + pedido da lista; dono, 2026-10-20):
  // texto + imagem pelo oficial, uma vez por pedido. Depois do "pare" e da ligação da conversa ao cadastro do código.
  if (codedContacts.size) {
    try {
      const { processAutoDocumentsListRequests } = await import("./documents-list-auto");
      await processAutoDocumentsListRequests(automationRows, codedContacts);
    } catch (listError) {
      console.error("Falha no envio automático da lista de documentos:", listError?.message || listError);
    }
  }

  // Lead PATROCINADO (Click to WhatsApp) que ainda não é cliente: entra na roleta existente e a conversa
  // vai para o mesmo corretor. Roda antes das automações (o cliente já existe quando elas rodam) e nunca
  // derruba o webhook (a rede de segurança do cron reconcilia se falhar).
  try {
    const { processSponsoredLeads } = await import("./whatsapp-sponsored-lead");
    await processSponsoredLeads(automationRows);
  } catch (sponsoredError) {
    console.error("Falha ao processar o lead patrocinado:", sponsoredError?.message || sponsoredError);
  }

  // Contato direto (sem anúncio) que ainda não é cliente: cadastro automático pela roleta, mesmo caminho do
  // patrocinado. Roda antes das automações (o cliente já existe quando elas rodam) e nunca derruba o webhook
  // (a rede de segurança do cron reconcilia se falhar).
  try {
    const { processOrganicLeads } = await import("./whatsapp-sponsored-lead");
    await processOrganicLeads(automationRows);
  } catch (organicError) {
    console.error("Falha ao cadastrar o contato direto do WhatsApp:", organicError?.message || organicError);
  }

  // Áudio recebido: o servidor baixa da Meta e guarda em storage privado (o Chat toca dali).
  try {
    const { downloadInboundMediaForEvents } = await import("./whatsapp-media");
    await downloadInboundMediaForEvents(data || []);
  } catch (mediaError) {
    console.error("Falha ao baixar a mídia recebida do WhatsApp:", mediaError?.message || mediaError);
  }

  // Fluxo do anúncio no número Oficial (dono, 2026-11-10 — WA-40; DESLIGADO por padrão): depois do cadastro do lead do anúncio
  // (o cliente já existe "segurado"); o que ele tratar sai dos Fluxos de grafo, da palavra-chave e da resposta fora do horário.
  let adFlowHandled = new Set();
  try {
    const { processOfficialAdFlowInbound } = await import("./official-ad-flow");
    adFlowHandled = await processOfficialAdFlowInbound(automationRows);
  } catch (adFlowError) {
    console.error("Falha no fluxo do anúncio no número oficial:", adFlowError?.message || adFlowError);
  }
  if (adFlowHandled.size) automationRows = automationRows.filter((row) => !adFlowHandled.has(row.sender_phone));

  const newInboundMessages = automationRows.filter((row) => row.event_type === "message" && row.direction === "inbound" && row.message_text);
  if (newInboundMessages.length) {
    // Best-effort: uma falha na automação (ex.: nenhum corretor ativo na
    // roleta) nunca pode derrubar o processamento do webhook em si — a Meta
    // reenvia webhooks que respondem erro, e o restante do evento (guardar a
    // mensagem, sincronizar status de disparo) já terminou de qualquer jeito.
    // Fluxos (WhatsApp Master > Fluxos) têm prioridade: se o cliente está no
    // meio de um fluxo, ou a mensagem dispara um fluxo ativo, ele cuida da
    // resposta e a resposta automática por palavra-chave (abaixo) não roda.
    // Sequencial (não em paralelo) para não disputar a mesma sessão quando o
    // mesmo cliente manda várias mensagens num webhook só.
    for (const event of newInboundMessages) {
      // Mensagem atrasada (>23 h, janela de 24 h fechada): Fluxo/palavra-chave enviariam texto livre e a Meta recusaria.
      const staleAt = Date.parse(event.event_at || "");
      if (Number.isFinite(staleAt) && Date.now() - staleAt > 23 * 60 * 60 * 1000) continue;
      let handledByFlow = false;
      try {
        const { processFlowInbound } = await import("./whatsapp-flows");
        handledByFlow = await processFlowInbound(event);
      } catch (flowError) {
        console.warn("Falha ao processar Fluxo do WhatsApp:", flowError?.message || flowError);
      }
      if (handledByFlow) continue;
      await processAutomationReply(event).catch((automationError) => {
        console.warn("Falha na automação de resposta do WhatsApp:", automationError?.message || automationError);
      });
    }
  }

  // Resposta FORA DO HORÁRIO (regra do dono, 2026-10-12): laço próprio, DEPOIS dos Fluxos/palavra-chave (o que eles
  // acabaram de responder já conta como automação no período) e com o próprio filtro de tipo — áudio, imagem, vídeo e
  // documento não têm message_text e não passam pelo laço acima. Uma por conversa e período fechado.
  try {
    const { processAfterHoursReplies } = await import("./whatsapp-after-hours");
    await processAfterHoursReplies(automationRows);
  } catch (afterHoursError) {
    console.warn("Falha na resposta fora do horário do WhatsApp:", afterHoursError?.message || afterHoursError);
  }

  // Reaproveita o MESMO webhook (item 33 do pedido "Disparo") — nenhum
  // endpoint novo. Toda mensagem enviada por uma campanha de Disparo tem seu
  // whatsapp_message_id salvo em whatsapp_broadcast_messages no momento do
  // envio (ver lib/whatsapp-broadcasts.js); aqui só correlaciona o evento de
  // status recebido a essa linha, por ID — mensagens de fora de uma campanha
  // (lembrete de atividade, resumo diário) simplesmente não encontram
  // nenhuma linha e são ignoradas silenciosamente (comportamento correto).
  await syncBroadcastMessageStatuses(events.filter((event) => event.direction === "outbound"));

  const now = new Date().toISOString();
  await saveWhatsappMasterRuntimeSettings({
    phoneNumberId: configuredPhoneNumberId,
    businessAccountId: process.env.WHATSAPP_BUSINESS_ACCOUNT_ID || "",
    connectionStatus: "connected",
    lastConnectedAt: now,
    lastWebhookAt: now,
    lastError: "",
    active: true
  });

  return { received: events.length, inserted: data?.length || 0 };
}

function extractWhatsappEvents(payload, configuredPhoneNumberId) {
  const rows = [];
  for (const entry of Array.isArray(payload?.entry) ? payload.entry : []) {
    for (const change of Array.isArray(entry?.changes) ? entry.changes : []) {
      const value = change?.value || {};
      const recipientPhoneId = value?.metadata?.phone_number_id || "";
      if (recipientPhoneId !== configuredPhoneNumberId) continue;
      const contacts = new Map((value.contacts || []).map((contact) => [digitsOnly(contact?.wa_id), contact?.profile?.name || ""]));

      for (const message of Array.isArray(value.messages) ? value.messages : []) {
        const senderPhone = normalizeIncomingPhone(message?.from);
        const messageId = String(message?.id || "");
        if (!messageId) continue;
        rows.push({
          event_key: `message:${messageId}`,
          message_id: messageId,
          direction: "inbound",
          event_type: "message",
          sender_phone: senderPhone || null,
          contact_name: contacts.get(digitsOnly(message?.from)) || null,
          recipient_phone_id: recipientPhoneId || null,
          message_type: message?.type || "unknown",
          message_text: extractMessageText(message),
          event_at: unixToIso(message?.timestamp),
          raw_payload: { message, metadata: value.metadata || {} }
        });
      }

      for (const status of Array.isArray(value.statuses) ? value.statuses : []) {
        const messageId = String(status?.id || "");
        const statusName = String(status?.status || "unknown");
        if (!messageId) continue;
        rows.push({
          event_key: `status:${messageId}:${statusName}:${status?.timestamp || ""}`,
          message_id: messageId,
          direction: "outbound",
          event_type: statusName,
          sender_phone: normalizeIncomingPhone(status?.recipient_id) || null,
          contact_name: null,
          recipient_phone_id: recipientPhoneId || null,
          message_type: null,
          message_text: null,
          event_at: unixToIso(status?.timestamp),
          raw_payload: { status, metadata: value.metadata || {} }
        });
      }
    }
  }
  return rows;
}

const BROADCAST_STATUS_MAP = { sent: "sent", delivered: "delivered", read: "read", failed: "failed" };
const BROADCAST_STATUS_TIMESTAMP_COLUMN = { sent: "sent_at", delivered: "delivered_at", read: "read_at", failed: "failed_at" };
// Ordem de progresso — nunca deixa um "delivered" tardio regredir um
// "read" já registrado (a Meta pode reentregar eventos fora de ordem).
const BROADCAST_STATUS_RANK = { queued: 0, processing: 1, sent: 2, delivered: 3, read: 4, failed: 5 };

async function syncBroadcastMessageStatuses(statusEvents) {
  const relevantEvents = statusEvents.filter((event) => BROADCAST_STATUS_MAP[event.event_type] && event.message_id);
  if (!relevantEvents.length) return;
  const supabase = getSupabaseAdminClient();

  // Uma leitura só pra todos os message_id deste webhook, em vez de uma
  // consulta por evento de status — a Meta costuma agrupar vários eventos
  // de uma mesma campanha de Disparo no mesmo POST.
  const messageIds = [...new Set(relevantEvents.map((event) => event.message_id))];
  await reconcileInterruptedBroadcastSends(supabase, relevantEvents);
  const { data: currentRows, error: readError } = await supabase
    .from("whatsapp_broadcast_messages")
    .select("id, broadcast_id, status, whatsapp_message_id")
    .in("whatsapp_message_id", messageIds);
  if (readError) return;
  const byMessageId = new Map((currentRows || []).map((row) => [row.whatsapp_message_id, row]));

  const broadcastIdsTouched = new Set();
  for (const event of relevantEvents) {
    const current = byMessageId.get(event.message_id);
    if (!current) continue; // mensagem de fora de uma campanha de Disparo — ignora
    const nextStatus = BROADCAST_STATUS_MAP[event.event_type];
    if ((BROADCAST_STATUS_RANK[current.status] || 0) >= BROADCAST_STATUS_RANK[nextStatus]) continue;

    const update = { status: nextStatus, [BROADCAST_STATUS_TIMESTAMP_COLUMN[nextStatus]]: event.event_at || new Date().toISOString() };
    // A Meta informa em cada status se a mensagem é cobrada e a categoria — base dos "Gastos" do Disparo.
    const pricing = event.raw_payload?.status?.pricing;
    if (pricing && typeof pricing.billable === "boolean") {
      update.billable = pricing.billable;
      if (pricing.category) update.pricing_category = String(pricing.category).toLowerCase();
    }
    if (nextStatus === "failed") {
      const errorInfo = event.raw_payload?.status?.errors?.[0];
      if (errorInfo) {
        update.error_code = String(errorInfo.code || "");
        update.error_message = String(errorInfo.title || errorInfo.message || "").slice(0, 500);
      }
    }
    const { error: updateError } = await supabase.from("whatsapp_broadcast_messages").update(update).eq("id", current.id);
    if (!updateError) {
      broadcastIdsTouched.add(current.broadcast_id);
      // Mantém o cache local coerente com o banco caso o mesmo message_id
      // apareça mais de uma vez neste webhook (ex.: "sent" e "delivered"
      // no mesmo lote), pra não deixar passar um status mais avançado.
      current.status = nextStatus;
    }
  }

  await recomputeBroadcastCounters([...broadcastIdsTouched]);
}

// Envio interrompido no meio (processo caiu depois de chamar a Meta e antes de gravar
// o ID): a linha ficou 'delivery_unknown' — e NÃO foi reenviada. Se a Meta tiver
// aceitado, o webhook de status devolve o biz_opaque_callback_data ("bcm:<id da
// linha>") que o Disparo enviou; aqui a linha ganha o ID da Meta e volta a 'sent',
// e o fluxo normal abaixo avança para entregue/lida.
async function reconcileInterruptedBroadcastSends(supabase, statusEvents) {
  const byRowId = new Map();
  for (const event of statusEvents) {
    const callback = String(event.raw_payload?.status?.biz_opaque_callback_data || "");
    if (!callback.startsWith("bcm:")) continue;
    if (!byRowId.has(callback.slice(4))) byRowId.set(callback.slice(4), event);
  }
  if (!byRowId.size) return;

  const { data: rows, error } = await supabase
    .from("whatsapp_broadcast_messages")
    .select("id, status, error_code, whatsapp_message_id, audit")
    .in("id", [...byRowId.keys()])
    .is("whatsapp_message_id", null);
  if (error || !rows?.length) return;

  for (const row of rows) {
    const interrupted = row.status === "processing" || (row.status === "failed" && row.error_code === "delivery_unknown");
    if (!interrupted) continue;
    const event = byRowId.get(row.id);
    const at = event.event_at || new Date().toISOString();
    await supabase.from("whatsapp_broadcast_messages").update({
      whatsapp_message_id: event.message_id,
      status: "sent",
      sent_at: at,
      failed_at: null,
      error_code: null,
      error_message: null,
      claim_token: null,
      audit: [...(Array.isArray(row.audit) ? row.audit : []), { at: new Date().toISOString(), event: "reconciled_by_webhook", messageId: event.message_id }]
    }).eq("id", row.id).is("whatsapp_message_id", null);
  }
}

async function recomputeBroadcastCounters(broadcastIds) {
  const ids = [...new Set(Array.isArray(broadcastIds) ? broadcastIds : [broadcastIds])].filter(Boolean);
  if (!ids.length) return;
  const supabase = getSupabaseAdminClient();
  const { data, error } = await supabase.from("whatsapp_broadcast_messages").select("broadcast_id, status").in("broadcast_id", ids);
  if (error || !data) return;

  const countsByBroadcast = new Map();
  for (const row of data) {
    if (!countsByBroadcast.has(row.broadcast_id)) countsByBroadcast.set(row.broadcast_id, { queued: 0, processing: 0, sent: 0, delivered: 0, read: 0, failed: 0 });
    const counts = countsByBroadcast.get(row.broadcast_id);
    counts[row.status] = (counts[row.status] || 0) + 1;
  }

  for (const [broadcastId, counts] of countsByBroadcast) {
    await supabase.from("whatsapp_broadcasts").update({
      total_queued: counts.queued + counts.processing,
      total_sent: counts.sent + counts.delivered + counts.read,
      total_delivered: counts.delivered + counts.read,
      total_read: counts.read,
      total_failed: counts.failed
    }).eq("id", broadcastId);
  }
}

function getWebhookMetadata(payload) {
  const phoneNumberIds = [];
  for (const entry of Array.isArray(payload?.entry) ? payload.entry : []) {
    for (const change of Array.isArray(entry?.changes) ? entry.changes : []) {
      const metadata = change?.value?.metadata;
      if (metadata?.phone_number_id) phoneNumberIds.push(String(metadata.phone_number_id));
    }
  }
  return { phoneNumberIds };
}

function extractMessageText(message) {
  if (message?.type === "text") return message?.text?.body || null;
  if (message?.type === "button") return message?.button?.text || null;
  if (message?.type === "interactive") {
    return message?.interactive?.button_reply?.title || message?.interactive?.list_reply?.title || null;
  }
  return null;
}

// Telefone de quem escreve, no formato CANÔNICO (celular brasileiro sempre com o
// 9º dígito): a Meta às vezes entrega o wa_id sem o 9 — sem isto o mesmo contato
// abriria outra conversa e não acharia o cliente já cadastrado.
function normalizeIncomingPhone(value) {
  return canonicalWhatsappPhone(value);
}

function unixToIso(value) {
  const seconds = Number(value);
  return Number.isFinite(seconds) ? new Date(seconds * 1000).toISOString() : null;
}

export function normalizeGraphVersion(value) {
  const version = String(value || DEFAULT_GRAPH_VERSION).trim();
  return /^v\d+\.\d+$/.test(version) ? version : DEFAULT_GRAPH_VERSION;
}

function getAppSecret() {
  return process.env.WHATSAPP_APP_SECRET || process.env.APP_SECRET || "";
}

function safeEqual(left, right) {
  const leftBuffer = Buffer.from(String(left));
  const rightBuffer = Buffer.from(String(right));
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

export function sanitizeMetaError(error) {
  const message = String(error?.message || "Credenciais recusadas pela Meta.");
  const code = error?.code ? ` (código ${error.code})` : "";
  const details = [error?.error_data?.details, error?.error_user_title, error?.error_user_msg]
    .map((value) => String(value || "").trim())
    .filter(Boolean)
    .join(" — ");
  const subcode = error?.error_subcode ? `/${error.error_subcode}` : "";
  return `${message}${code}${subcode}${details ? `: ${details}` : ""}`.slice(0, 700);
}

function cleanTemplateParameter(value) {
  const text = String(value ?? "").trim().replace(/\s+/g, " ");
  return text.slice(0, 900) || "Não informado";
}
