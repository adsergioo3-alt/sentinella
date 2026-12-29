// Regressão 2026-12-29: a página do rádio monopolizava o microfone
// mesmo sem transmitir; Adriano precisou fechar o programa para
// mandar áudio em outro app. O microfone real só pode existir
// durante a transmissão (floor concedido) ou a gravação de mensagem,
// e tem que ser parado (track.stop()) ao terminar.
const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const app = fs.readFileSync(
  path.join(__dirname, "..", "public", "app.js"), "utf8");

test("getUserMedia só existe dentro de requestMicStream", () => {
  const calls = app.match(/navigator\.mediaDevices\.getUserMedia/g) || [];
  assert.equal(calls.length, 1);
  assert.match(app, /async function requestMicStream\(reason\)/);
});

test("entrada na sala pede permissão e libera o dispositivo em seguida", () => {
  assert.match(app, /const probe = await requestMicStream\("permissão ao entrar na sala"\)/);
  assert.match(app, /stopMicStream\(probe,/);
});

test("mic real só é capturado depois do floor concedido", () => {
  const granted = app.indexOf("if (r.granted)");
  const capture = app.indexOf("await setMic(true)");
  assert.ok(granted > -1 && capture > granted,
    "setMic(true) precisa vir depois do floor concedido");
  // Floor negado: nenhum caminho de captura no ramo else.
  const deniedBranch = app.slice(app.indexOf('logWarn("PTT: floor negado'));
  assert.doesNotMatch(deniedBranch.slice(0, 400), /setMic\(true\)|requestMicStream/);
});

test("ao soltar, volta à silenciosa e para as tracks reais", () => {
  assert.match(app, /await applyRouting\(\); \/\/ volta a track silenciosa/);
  assert.match(app, /stopMicStream\(stream, "fim da transmissão"\)/);
  assert.match(app, /stream\.getTracks\(\)\.forEach\(\(t\) => t\.stop\(\)\)/);
});

test("corrida apertar/soltar rápido invalida a captura", () => {
  assert.match(app, /micCaptureSeq/);
  assert.match(app, /seq !== micCaptureSeq \|\| !transmitting/);
  assert.match(app, /stopMicStream\(stream, "botão solto durante a captura"\)/);
});

test("gravação de mensagem captura só gravando e libera ao parar", () => {
  assert.match(app, /recordStream = await requestMicStream\("gravação de mensagem de voz"\)/);
  assert.match(app, /stopMicStream\(recordStream, "fim da gravação de mensagem de voz"\)/);
});

test("página oculta/fechando libera o microfone", () => {
  assert.match(app, /addEventListener\("pagehide"/);
  assert.match(app, /visibilitychange/);
  assert.match(app, /document\.visibilityState !== "hidden"/);
});

test("logs registram microfone capturado e liberado", () => {
  assert.match(app, /Microfone capturado/);
  assert.match(app, /Microfone liberado/);
  assert.match(app, /getUserMedia falhou — microfone negado/);
});
