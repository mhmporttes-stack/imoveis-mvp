// Prospecção MANUAL 1 a 1 (dono, 2026-12-14): o corretor pega um contato da base e chama no próprio WhatsApp, sem nada
// automático. Para evitar banimento, no máximo 2 novas prospecções por minuto por corretor (a 3ª dentro de 1 minuto é recusada).
// Regra pura — testes em tests/prospecting-manual-rate.test.mjs.
export const MANUAL_PROSPECTING_MAX_PER_WINDOW = 2;
export const MANUAL_PROSPECTING_WINDOW_MS = 60 * 1000;

// `claimTimes`: datas (ISO/Date/ms) das prospecções JÁ feitas pelo corretor. Devolve quantos segundos ele precisa esperar
// (0 = pode prospectar agora). Considera só as da janela; a espera termina quando a mais antiga que ainda conta sair da janela.
export function manualProspectingWaitSeconds(claimTimes = [], nowMs = Date.now(), { max = MANUAL_PROSPECTING_MAX_PER_WINDOW, windowMs = MANUAL_PROSPECTING_WINDOW_MS } = {}) {
  const recent = (claimTimes || [])
    .map((value) => (value instanceof Date ? value.getTime() : typeof value === "number" ? value : Date.parse(value)))
    .filter((time) => Number.isFinite(time) && nowMs - time < windowMs && time <= nowMs + 5000)
    .sort((a, b) => b - a);
  if (recent.length < max) return 0;
  const unlockAt = recent[max - 1] + windowMs;
  return Math.max(1, Math.ceil((unlockAt - nowMs) / 1000));
}

export function manualProspectingWaitMessage(seconds) {
  return `Calma: no máximo ${MANUAL_PROSPECTING_MAX_PER_WINDOW} prospecções por minuto, para proteger o seu WhatsApp. Aguarde ${Math.max(1, seconds)} s e tente de novo.`;
}

// Mantido do "Disparar" (dono, 2026-12-14: "pode manter"): até 10 por ciclo e pausa de 1 hora. Na prospecção manual vira "no máximo 10 por hora".
export const MANUAL_PROSPECTING_MAX_PER_HOUR = 10;
export const MANUAL_PROSPECTING_HOUR_MS = 60 * 60 * 1000;
export function manualProspectingHourMessage(seconds) {
  const minutes = Math.max(1, Math.ceil(seconds / 60));
  return `Você já fez ${MANUAL_PROSPECTING_MAX_PER_HOUR} prospecções na última hora. Novas prospecções em ${minutes} min.`;
}
