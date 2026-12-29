// Regressão 2026-12-29: ninguém ouvia ninguém, mas presença/floor
// funcionavam. Causa: o sender era esvaziado com replaceTrack(null)
// ANTES da offer/answer; m-line negociada sem track nasce sem envio
// (recvonly/inactive) e replaceTrack(track) depois, sem renegociação,
// não faz o áudio sair. Correção: cada peer tem um clone próprio da
// track do microfone, sempre presente no sender desde a negociação;
// quem abre/fecha é o enabled do clone (mudo fora do floor e, no
// privado, só o clone do par abre).
const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const app = fs.readFileSync(
  path.join(__dirname, "..", "public", "app.js"), "utf8");

test("sender nunca fica sem track: nada de replaceTrack(null)", () => {
  assert.doesNotMatch(app, /replaceTrack\(\s*null\s*\)/);
  assert.doesNotMatch(app, /replaceTrack\(/);
});

test("cada peer recebe clone próprio da track, mudo ao nascer", () => {
  assert.match(app, /peerTracks/);
  assert.match(app, /\.clone\(\)/);
  assert.match(app, /clone\.enabled = false/);
  assert.match(app, /pc\.addTrack\(clone/);
});

test("roteamento abre só o clone liberado e só transmitindo", () => {
  assert.match(app, /clone\.enabled = allowed && transmitting/);
});

test("áudio remoto sem stream (cliente nativo) ainda toca", () => {
  assert.match(app, /e\.streams\[0\] \|\| new MediaStream\(\[e\.track\]\)/);
});
