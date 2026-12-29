// Cliente web v1.6.0: voz pelo servidor (WebSocket + PCM), sem
// WebRTC mesh — nada de peer connections, ICE, replaceTrack ou track
// silenciosa. Captura só transmitindo, reprodução automática com
// jitter buffer, reconexão com backoff e reentrada se a sessão cair.
const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const app = fs.readFileSync(
  path.join(__dirname, "..", "public", "app.js"), "utf8");
const html = fs.readFileSync(
  path.join(__dirname, "..", "public", "index.html"), "utf8");

test("sem WebRTC mesh: nenhum peer/ICE/track silenciosa/sinalização", () => {
  for (const dead of ["RTCPeerConnection", "replaceTrack", "iceServers",
    "createMediaStreamDestination", "/api/v1/signal", "ontrack",
    "setRemoteDescription", "addIceCandidate"])
    assert.ok(!app.includes(dead), `código morto de WebRTC: ${dead}`);
  assert.ok(!html.includes('id="audios"'));
});

test("canal de áudio: WebSocket /api/v1/audio, auth na 1ª mensagem, sem token na URL", () => {
  assert.match(app, /new WebSocket\(`\$\{proto\}\/\/\$\{location\.host\}\/api\/v1\/audio`\)/);
  assert.match(app, /ws\.send\(JSON\.stringify\(\{ type: "auth", token: me\.token \}\)\)/);
  assert.doesNotMatch(app, /api\/v1\/audio\?/);
  assert.match(app, /ws\.binaryType = "arraybuffer"/);
});

test("captura: AudioWorklet inline reamostra p/ 16 kHz, frames de 320 amostras", () => {
  assert.match(app, /registerProcessor\("ptt-capture"/);
  assert.match(app, /new AudioWorkletNode\(ctx, "ptt-capture"/);
  assert.match(app, /targetRate: 16000/);
  assert.match(app, /new Int16Array\(320\)/);
  // Fallback justificado para navegador sem AudioWorklet.
  assert.match(app, /createScriptProcessor\(2048, 1, 1\)/);
  assert.match(app, /makeResampler\(ctx\.sampleRate, sendPcmFrame\)/);
});

test("reprodução automática com jitter buffer e troca de falante", () => {
  assert.match(app, /const RX_JITTER_SEC = 0\.09;/);
  assert.match(app, /ctx\.createBuffer\(1, pcm\.length, 16000\)/);
  assert.match(app, /source\.start\(state\.nextTime\)/);
  assert.match(app, /underruns/);
  assert.match(app, /troca de falante/);
  assert.match(app, /msg\.type === "tx-start"/);
  assert.match(app, /msg\.type === "tx-end"/);
});

test("reconexão do WS com backoff e reentrada se o token expirar", () => {
  assert.match(app, /wsBackoffMs = Math\.min\(wsBackoffMs \* 2, 15000\)/);
  assert.match(app, /scheduleRejoin\(\)/);
  assert.match(app, /post\("\/api\/v1\/join", joinParams\)/);
});

test("auditoria da central: botão, modal, CSV e download de gravação", () => {
  for (const id of ["auditBtn", "auditOverlay", "auditModal", "auditList",
    "auditCloseBtn", "auditRefreshBtn", "auditCsvBtn", "auditNote"])
    assert.match(html, new RegExp(`id="${id}"`), id);
  assert.match(app, /get\("\/api\/v1\/audit\?limit=50"\)/);
  assert.match(app, /\/api\/v1\/audit\?format=csv&limit=1000/);
  assert.match(app, /\/api\/v1\/audit\/\$\{t\.id\}\/audio/);
});

test("log diferencia sessões com o mesmo nome pelo id curto", () => {
  assert.match(app, /function shortId\(id\)/);
  assert.match(app, /\$\{u\.name\} \[\$\{shortId\(id\)\}\]/);
  assert.match(app, /Sessões na sala:/);
});
