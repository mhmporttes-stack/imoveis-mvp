import test from "node:test";
import assert from "node:assert/strict";
import { manualProspectingWaitSeconds, manualProspectingWaitMessage } from "../lib/prospecting-manual-rate-core.mjs";

const NOW = Date.parse("2026-12-14T15:00:00Z");
const ago = (seconds) => new Date(NOW - seconds * 1000).toISOString();

test("sem prospecções recentes ou só 1: pode", () => {
  assert.equal(manualProspectingWaitSeconds([], NOW), 0);
  assert.equal(manualProspectingWaitSeconds([ago(10)], NOW), 0);
});

test("2 na janela de 1 minuto: a 3ª espera até a mais antiga sair da janela", () => {
  assert.equal(manualProspectingWaitSeconds([ago(10), ago(30)], NOW), 30);
  assert.equal(manualProspectingWaitSeconds([ago(5), ago(55)], NOW), 5);
});

test("prospecções com mais de 60 s não contam", () => {
  assert.equal(manualProspectingWaitSeconds([ago(61), ago(90), ago(10)], NOW), 0);
  assert.equal(manualProspectingWaitSeconds([ago(60), ago(10)], NOW), 0);
});

test("mais de 2 na janela: conta pelas 2 mais recentes", () => {
  assert.equal(manualProspectingWaitSeconds([ago(2), ago(20), ago(40)], NOW), 40);
});

test("entradas inválidas são ignoradas e a mensagem cita o tempo", () => {
  assert.equal(manualProspectingWaitSeconds([null, "x", undefined, ago(5)], NOW), 0);
  assert.match(manualProspectingWaitMessage(17), /17 s/);
});
