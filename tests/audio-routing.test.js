// Regressões de áudio ao vivo (2026-12-29):
// 1) Ninguém ouvia ninguém: sender esvaziado com replaceTrack(null)
//    antes da offer/answer fazia a m-line nascer sem envio.
// 2) Página monopolizava o microfone: a track real ficava capturada
//    desde a entrada na sala, mesmo sem transmitir.
// Correção v1.5.2: cada peer negocia com track SILENCIOSA gerada
// (sender nunca vazio, sendrecv) e o microfone real só é capturado
// com o floor concedido, trocado via replaceTrack (áudio por áudio,
// sem renegociação) só nos peers liberados; ao soltar, volta a
// silenciosa e a track real é parada, liberando o dispositivo.
const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const app = fs.readFileSync(
  path.join(__dirname, "..", "public", "app.js"), "utf8");

test("sender nunca fica sem track: nada de replaceTrack(null)", () => {
  assert.doesNotMatch(app, /replaceTrack\(\s*null\s*\)/);
  assert.match(app, /sender\.replaceTrack\(desired\)/);
});

test("cada peer negocia com track silenciosa gerada (ganho zero)", () => {
  assert.match(app, /createMediaStreamDestination/);
  assert.match(app, /gain\.gain\.value = 0/);
  assert.match(app, /const silent = silentTrackClone\(\)/);
  assert.match(app, /pc\.addTrack\(silent/);
  assert.match(app, /tr\.direction = "sendrecv"/);
});

test("roteamento: track real só para liberado e transmitindo", () => {
  assert.match(app, /const realTrack = transmitting \? micStream/);
  assert.match(app, /allowed && realTrack \? realTrack : peerSilentTracks\.get\(id\)/);
});

test("áudio remoto sem stream (cliente nativo) ainda toca", () => {
  assert.match(app, /e\.streams\[0\] \|\| new MediaStream\(\[e\.track\]\)/);
});
