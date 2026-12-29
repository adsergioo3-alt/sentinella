// Regressão 2026-12-29: logs mostravam "criando peer" e offer duas
// vezes para o mesmo nome. Causa: duas sessões com o mesmo nome na
// sala (ids diferentes) e nenhuma guarda visível/idempotente no
// cliente. Correção: um RTCPeerConnection por userId (sessão), offer
// única por par, id curto da sessão no log e resumo ICE periódico.
const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const app = fs.readFileSync(path.join(__dirname, "..", "public", "app.js"), "utf8");

test("createPeer é idempotente por userId (um peer por sessão)", () => {
  const fn = app.match(/function createPeer\(peerId\) \{[\s\S]*?\n  const pc = new RTCPeerConnection/)[0];
  assert.match(fn, /const existing = peers\.get\(peerId\);/);
  assert.match(fn, /if \(existing\) return existing;/);
  // A guarda vem antes de criar a conexão.
  assert.ok(fn.indexOf("if (existing)") < fn.indexOf("new RTCPeerConnection"));
});

test("sendOffer não duplica offer em andamento para o mesmo par", () => {
  assert.match(app, /if \(makingOffer\.has\(peerId\) && !options\.iceRestart\)/);
  assert.match(app, /offer já em andamento; duplicada ignorada/);
});

test("log diferencia sessões com o mesmo nome pelo id curto", () => {
  assert.match(app, /function shortId\(id\)/);
  assert.match(app, /\$\{u\.name\} \[\$\{shortId\(id\)\}\]/);
  assert.match(app, /Sessões na sala:/);
});

test("resumo ICE após 6s/15s e aviso de NAT sem relay (TURN)", () => {
  assert.match(app, /function scheduleIceWatchdog\(peerId, pc\)/);
  assert.match(app, /\[6000, 15000\]/);
  assert.match(app, /resumo após/);
  assert.match(app, /nenhum candidato relay \(TURN\)/);
  assert.match(app, /scheduleIceWatchdog\(peerId, pc\);/);
});
