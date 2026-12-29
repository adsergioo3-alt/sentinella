// Relay de voz pelo servidor (v1.6.0): WebSocket em /api/v1/audio,
// PCM 16 kHz, floor validado no servidor, isolamento do privado,
// auditoria e gravação desligada por padrão.
// Cliente WebSocket mínimo escrito à mão (RFC 6455, frames com
// máscara) para não adicionar dependência só para testar.
const { test, before, after } = require("node:test");
const assert = require("node:assert");
const net = require("node:net");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

let base, port, server, dataDir;
process.env.ROOM_PIN = "1234";
process.env.OPERATOR_PASSWORD = "senha-teste-operador";
process.env.AUDIO_AUTH_TIMEOUT_MS = "400"; // p/ testar timeout sem esperar 5s
delete process.env.RECORD_AUDIO; // gravação DESLIGADA por padrão
dataDir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "sentinela-audio-"));
process.env.SENTINELA_DATA_DIR = dataDir;
before(async () => {
  server = require("../src/server");
  await new Promise((r) => server.listen(0, r));
  port = server.address().port;
  base = `http://localhost:${port}/api/v1`;
});
after(() => server.close());

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(pathname, { method = "GET", token, body } = {}) {
  const r = await fetch(base + pathname, {
    method,
    headers: { "Content-Type": "application/json",
      ...(token && { Authorization: `Bearer ${token}` }) },
    body: body && JSON.stringify(body),
  });
  const text = await r.text();
  let json = {};
  try { json = JSON.parse(text); } catch {}
  return { status: r.status, json, text, headers: r.headers };
}
const join = async (name, extra = {}) =>
  (await call("/join", { method: "POST", body: { name, pin: "1234", ...extra } })).json;
const joinOperator = async () =>
  (await call("/join", { method: "POST",
    body: { name: "Central", role: "operator", password: "senha-teste-operador" } })).json;

// Frame do cliente: sempre mascarado (regra do RFC 6455).
function encodeClientFrame(opcode, payload, { fin = true } = {}) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), "utf8");
  const mask = crypto.randomBytes(4);
  let header;
  if (data.length < 126) {
    header = Buffer.alloc(2);
    header[1] = 0x80 | data.length;
  } else if (data.length < 65536) {
    header = Buffer.alloc(4);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(data.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(data.length), 2);
  }
  header[0] = (fin ? 0x80 : 0) | opcode;
  const masked = Buffer.alloc(data.length);
  for (let i = 0; i < data.length; i++) masked[i] = data[i] ^ mask[i % 4];
  return Buffer.concat([header, mask, masked]);
}

class WsClient {
  constructor() {
    this.messages = []; // { kind: "text"|"binary"|"pong"|"close", data }
    this.waiters = [];
    this.buffer = Buffer.alloc(0);
    this.closed = false;
  }
  static connect() {
    return new Promise((resolve, reject) => {
      const client = new WsClient();
      const socket = net.connect(port, "localhost");
      client.socket = socket;
      let handshake = Buffer.alloc(0);
      let upgraded = false;
      socket.on("connect", () => {
        socket.write(
          "GET /api/v1/audio HTTP/1.1\r\n" +
          `Host: localhost:${port}\r\n` +
          "Upgrade: websocket\r\nConnection: Upgrade\r\n" +
          `Sec-WebSocket-Key: ${crypto.randomBytes(16).toString("base64")}\r\n` +
          "Sec-WebSocket-Version: 13\r\n\r\n");
      });
      socket.on("data", (chunk) => {
        if (!upgraded) {
          handshake = Buffer.concat([handshake, chunk]);
          const idx = handshake.indexOf("\r\n\r\n");
          if (idx < 0) return;
          const head = handshake.subarray(0, idx).toString("latin1");
          if (!head.includes("101")) return reject(new Error("upgrade recusado: " + head));
          upgraded = true;
          client._onData(handshake.subarray(idx + 4));
          return resolve(client);
        }
        client._onData(chunk);
      });
      socket.on("close", () => client._push({ kind: "close", data: null }));
      socket.on("error", (err) => { if (!upgraded) reject(err); });
    });
  }
  _onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (true) {
      const buf = this.buffer;
      if (buf.length < 2) return;
      const opcode = buf[0] & 0x0f;
      let len = buf[1] & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2); offset = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2)); offset = 10;
      }
      if (buf.length < offset + len) return;
      const payload = buf.subarray(offset, offset + len);
      this.buffer = buf.subarray(offset + len);
      if (opcode === 0x1) this._push({ kind: "text", data: JSON.parse(payload.toString("utf8")) });
      else if (opcode === 0x2) this._push({ kind: "binary", data: Buffer.from(payload) });
      else if (opcode === 0xa) this._push({ kind: "pong", data: payload });
      else if (opcode === 0x8) {
        this._push({ kind: "close",
          data: payload.length >= 2 ? payload.readUInt16BE(0) : null });
        this.socket.destroy();
      } else if (opcode === 0x9) {
        this.socket.write(encodeClientFrame(0xa, payload)); // pong
      }
    }
  }
  _push(msg) {
    this.messages.push(msg);
    this.waiters = this.waiters.filter(({ pred, resolve }) => {
      if (pred(msg)) { resolve(msg); return false; }
      return true;
    });
  }
  waitFor(pred, timeoutMs = 3000) {
    const found = this.messages.find(pred);
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("timeout esperando mensagem WS")), timeoutMs);
      this.waiters.push({ pred, resolve: (m) => { clearTimeout(timer); resolve(m); } });
    });
  }
  texts(type) {
    return this.messages.filter((m) => m.kind === "text" && m.data.type === type);
  }
  binaries() {
    return this.messages.filter((m) => m.kind === "binary");
  }
  sendText(obj) { this.socket.write(encodeClientFrame(0x1, JSON.stringify(obj))); }
  sendBinary(buf) { this.socket.write(encodeClientFrame(0x2, buf)); }
  async auth(token) {
    this.sendText({ type: "auth", token });
    const ready = await this.waitFor((m) => m.kind === "text" && m.data.type === "ready");
    return ready.data;
  }
  close() {
    try { this.socket.write(encodeClientFrame(0x8, Buffer.alloc(0))); } catch {}
    this.socket.destroy();
  }
}

const pcmFrame = (value = 1000) => {
  const buf = Buffer.alloc(640);
  for (let i = 0; i < 320; i++) buf.writeInt16LE(value, i * 2);
  return buf;
};
async function connectAuthed(user) {
  const ws = await WsClient.connect();
  const ready = await ws.auth(user.token);
  assert.equal(ready.user.id, user.user.id);
  return ws;
}

test("geral: entrega aos outros com tx-start/tx-end, nunca ao transmissor", async () => {
  const a = await join("Adriano");
  const b = await join("Eli");
  const c = await join("Terceiro");
  const [wa, wb, wc] = await Promise.all([a, b, c].map(connectAuthed));

  const floor = await call("/ptt/start", { method: "POST", token: a.token });
  assert.equal(floor.json.granted, true);
  for (let i = 0; i < 5; i++) wa.sendBinary(pcmFrame(1000 + i));
  await sleep(150);
  await call("/ptt/stop", { method: "POST", token: a.token });

  for (const w of [wb, wc]) {
    const start = await w.waitFor((m) => m.kind === "text" && m.data.type === "tx-start");
    assert.equal(start.data.from, "Adriano");
    assert.equal(start.data.fromId, a.user.id);
    assert.equal(start.data.scope, "general");
    await w.waitFor((m) => m.kind === "text" && m.data.type === "tx-end");
    assert.equal(w.binaries().length, 5);
    assert.equal(w.binaries()[0].data.length, 640);
    assert.equal(w.binaries()[0].data.readInt16LE(0), 1000);
    // tx-start vem antes do primeiro frame binário.
    const kinds = w.messages.map((m) =>
      m.kind === "text" ? m.data.type : m.kind);
    assert.ok(kinds.indexOf("tx-start") < kinds.indexOf("binary"));
    assert.ok(kinds.lastIndexOf("binary") < kinds.indexOf("tx-end"));
  }
  // Transmissor não recebe o próprio áudio nem tx-start.
  assert.equal(wa.binaries().length, 0);
  assert.equal(wa.texts("tx-start").length, 0);

  // Auditoria registrou a transmissão (gravação desligada: sem arquivo).
  const op = await joinOperator();
  const auditRes = await call("/audit", { token: op.token });
  assert.equal(auditRes.status, 200);
  const entry = auditRes.json.transmissions.find((t) => t.speaker.id === a.user.id);
  assert.ok(entry, "transmissão do Adriano na auditoria");
  assert.equal(entry.scope, "general");
  assert.equal(entry.frames, 5);
  assert.equal(entry.bytes, 5 * 640);
  assert.equal(entry.listeners, 2);
  assert.equal(entry.result, "delivered");
  assert.equal(entry.recording, null);
  assert.ok(entry.startedAt && entry.endedAt && entry.durationMs >= 0);
  const recordingsDir = path.join(dataDir, "recordings");
  assert.ok(!fs.existsSync(recordingsDir) ||
    fs.readdirSync(recordingsDir).filter((f) => f.endsWith(".wav")).length === 0,
    "gravação desligada por padrão não cria arquivo");
  // Download de gravação inexistente = 404; colaborador nem acessa a auditoria.
  const dl = await call(`/audit/${entry.id}/audio`, { token: op.token });
  assert.equal(dl.status, 404);
  assert.equal((await call("/audit", { token: b.token })).status, 403);
  assert.equal((await call(`/audit/${entry.id}/audio`, { token: b.token })).status, 403);

  for (const w of [wa, wb, wc]) w.close();
  for (const u of [a, b, c, op]) await call("/leave", { method: "POST", token: u.token });
});

test("privado: só o par ouve; terceiro não recebe nada", async () => {
  const op = await joinOperator();
  const eli = await join("Eli");
  const terceiro = await join("Terceiro");
  const [wop, weli, wter] = await Promise.all([op, eli, terceiro].map(connectAuthed));

  const started = await call("/calls/private",
    { method: "POST", token: op.token, body: { targetId: eli.user.id } });
  assert.equal(started.status, 201);

  // Central fala no privado.
  const floor = await call("/ptt/start", { method: "POST", token: op.token });
  assert.deepEqual([floor.json.granted, floor.json.scope], [true, "private"]);
  for (let i = 0; i < 3; i++) wop.sendBinary(pcmFrame(2000));
  await sleep(150);
  await call("/ptt/stop", { method: "POST", token: op.token });

  const start = await weli.waitFor((m) => m.kind === "text" && m.data.type === "tx-start");
  assert.equal(start.data.scope, "private");
  assert.equal(start.data.from, "Central");
  await weli.waitFor((m) => m.kind === "text" && m.data.type === "tx-end");
  assert.equal(weli.binaries().length, 3);
  // Terceiro: nada de áudio nem tx-start do privado.
  assert.equal(wter.binaries().length, 0);
  assert.equal(wter.texts("tx-start").length, 0);

  // Eli responde no privado; central ouve, terceiro continua sem nada.
  const reply = await call("/ptt/start", { method: "POST", token: eli.token });
  assert.equal(reply.json.granted, true);
  weli.sendBinary(pcmFrame(3000));
  await sleep(150);
  await call("/ptt/stop", { method: "POST", token: eli.token });
  await wop.waitFor((m) => m.kind === "binary");
  assert.equal(wop.binaries().length, 1);
  assert.equal(wter.binaries().length, 0);

  // Terceiro falando no geral NÃO chega a quem está em privado.
  await call("/ptt/start", { method: "POST", token: terceiro.token });
  wter.sendBinary(pcmFrame(4000));
  await sleep(150);
  await call("/ptt/stop", { method: "POST", token: terceiro.token });
  assert.equal(weli.binaries().length, 3);
  assert.equal(wop.binaries().length, 1);

  // Auditoria do privado: escopo, par e ouvintes = 1.
  const auditRes = await call("/audit?person=Eli", { token: op.token });
  const priv = auditRes.json.transmissions.find(
    (t) => t.scope === "private" && t.speaker.name === "Central");
  assert.ok(priv);
  assert.equal(priv.peer.name, "Eli");
  assert.equal(priv.listeners, 1);
  // Exportação CSV.
  const csv = await call("/audit?format=csv", { token: op.token });
  assert.match(csv.headers.get("content-type"), /text\/csv/);
  assert.match(csv.text, /quem_falou/);
  assert.match(csv.text, /Central/);

  await call(`/calls/${started.json.call.id}/end`, { method: "POST", token: op.token });
  for (const w of [wop, weli, wter]) w.close();
  for (const u of [op, eli, terceiro]) await call("/leave", { method: "POST", token: u.token });
});

test("sem floor não entrega; frame inválido é descartado", async () => {
  const a = await join("Adriano");
  const b = await join("Eli");
  const [wa, wb] = await Promise.all([a, b].map(connectAuthed));

  wa.sendBinary(pcmFrame()); // sem pedir floor
  await sleep(200);
  assert.equal(wb.binaries().length, 0);
  assert.equal(wb.texts("tx-start").length, 0);

  // Com floor, frame fora do tamanho aceito não é repassado.
  await call("/ptt/start", { method: "POST", token: a.token });
  wa.sendBinary(Buffer.alloc(100));   // pequeno demais
  wa.sendBinary(Buffer.alloc(2000));  // grande demais
  wa.sendBinary(Buffer.alloc(641));   // ímpar
  await sleep(200);
  assert.equal(wb.binaries().length, 0);
  wa.sendBinary(pcmFrame());          // válido: chega
  await wb.waitFor((m) => m.kind === "binary");
  assert.equal(wb.binaries().length, 1);
  await call("/ptt/stop", { method: "POST", token: a.token });

  wa.close(); wb.close();
  for (const u of [a, b]) await call("/leave", { method: "POST", token: u.token });
});

test("auth inválida fecha; sem auth em 5s fecha; ping recebe pong; fragmentação funciona", async () => {
  const a = await join("Adriano");
  const b = await join("Eli");

  // Token inválido: erro + fechamento.
  const bad = await WsClient.connect();
  bad.sendText({ type: "auth", token: "token-invalido" });
  const err = await bad.waitFor((m) => m.kind === "text" && m.data.type === "error");
  assert.equal(err.data.code, "unauthorized");
  await bad.waitFor((m) => m.kind === "close");

  // Áudio antes de autenticar: fecha.
  const early = await WsClient.connect();
  early.sendBinary(pcmFrame());
  await early.waitFor((m) => m.kind === "close");

  // Sem autenticar dentro do prazo (400 ms neste teste): fecha.
  const silent = await WsClient.connect();
  const timeoutErr = await silent.waitFor(
    (m) => m.kind === "text" && m.data.type === "error", 3000);
  assert.equal(timeoutErr.data.code, "auth_timeout");
  await silent.waitFor((m) => m.kind === "close");

  // Ping -> pong; frame binário fragmentado é remontado e entregue.
  const [wa, wb] = await Promise.all([a, b].map(connectAuthed));
  wa.socket.write(encodeClientFrame(0x9, Buffer.from("oi")));
  await wa.waitFor((m) => m.kind === "pong");
  await call("/ptt/start", { method: "POST", token: a.token });
  const frame = pcmFrame(5000);
  wa.socket.write(encodeClientFrame(0x2, frame.subarray(0, 320), { fin: false }));
  wa.socket.write(encodeClientFrame(0x0, frame.subarray(320)));
  const received = await wb.waitFor((m) => m.kind === "binary");
  assert.equal(received.data.length, 640);
  assert.equal(received.data.readInt16LE(0), 5000);
  await call("/ptt/stop", { method: "POST", token: a.token });

  wa.close(); wb.close();
  for (const u of [a, b]) await call("/leave", { method: "POST", token: u.token });
});

test("RECORD_AUDIO=1 grava WAV ligado à auditoria; download só do operador", async () => {
  const op = await joinOperator();
  const a = await join("Adriano");
  const b = await join("Eli");
  const [wa, wb] = await Promise.all([a, b].map(connectAuthed));

  process.env.RECORD_AUDIO = "1";
  try {
    await call("/ptt/start", { method: "POST", token: a.token });
    for (let i = 0; i < 4; i++) wa.sendBinary(pcmFrame(6000));
    await sleep(150);
    await call("/ptt/stop", { method: "POST", token: a.token });
  } finally {
    delete process.env.RECORD_AUDIO;
  }
  await wb.waitFor((m) => m.kind === "text" && m.data.type === "tx-end");

  const auditRes = await call("/audit?person=Adriano&limit=5", { token: op.token });
  const entry = auditRes.json.transmissions.find((t) => t.recording);
  assert.ok(entry, "transmissão gravada aparece na auditoria");
  assert.match(entry.recording, /\.wav$/);
  const file = path.join(dataDir, "recordings", entry.recording);
  assert.ok(fs.existsSync(file));
  const wav = fs.readFileSync(file);
  assert.equal(wav.subarray(0, 4).toString("latin1"), "RIFF");
  assert.equal(wav.subarray(8, 12).toString("latin1"), "WAVE");
  assert.equal(wav.readUInt32LE(24), 16000); // sample rate
  assert.equal(wav.length, 44 + 4 * 640);

  const dl = await fetch(`${base}/audit/${entry.id}/audio`,
    { headers: { Authorization: `Bearer ${op.token}` } });
  assert.equal(dl.status, 200);
  assert.match(dl.headers.get("content-type"), /audio\/wav/);
  assert.equal((await dl.arrayBuffer()).byteLength, wav.length);
  const dlForbidden = await call(`/audit/${entry.id}/audio`, { token: b.token });
  assert.equal(dlForbidden.status, 403);

  wa.close(); wb.close();
  for (const u of [op, a, b]) await call("/leave", { method: "POST", token: u.token });
});

test("transmissão sem ouvintes e interrompida por desconexão na auditoria", async () => {
  const op = await joinOperator();
  const solo = await join("Solo");
  const wsolo = await connectAuthed(solo);
  // Operador sem canal de áudio aberto: ninguém ouve.
  await call("/ptt/start", { method: "POST", token: solo.token });
  wsolo.sendBinary(pcmFrame());
  await sleep(120);
  await call("/ptt/stop", { method: "POST", token: solo.token });

  // Desconexão no meio da fala: interrompida.
  const b = await join("Eli");
  const wb = await connectAuthed(b);
  await call("/ptt/start", { method: "POST", token: solo.token });
  wsolo.sendBinary(pcmFrame());
  await wb.waitFor((m) => m.kind === "binary");
  wsolo.close(); // cai transmitindo
  await wb.waitFor((m) => m.kind === "text" && m.data.type === "tx-end");
  await sleep(100);

  const auditRes = await call("/audit?person=Solo", { token: op.token });
  const results = auditRes.json.transmissions.map((t) => t.result);
  assert.ok(results.includes("no-listeners"), JSON.stringify(results));
  assert.ok(results.includes("interrupted"), JSON.stringify(results));

  wb.close();
  for (const u of [op, solo, b]) await call("/leave", { method: "POST", token: u.token });
});

test("taxa limitada: inundação de frames é descartada, não repassada inteira", async () => {
  const a = await join("Adriano");
  const b = await join("Eli");
  const [wa, wb] = await Promise.all([a, b].map(connectAuthed));
  await call("/ptt/start", { method: "POST", token: a.token });
  for (let i = 0; i < 200; i++) wa.sendBinary(pcmFrame()); // 128 KB de uma vez
  await sleep(400);
  await call("/ptt/stop", { method: "POST", token: a.token });
  const received = wb.binaries().length;
  assert.ok(received >= 90 && received < 200,
    `esperava descarte por taxa, recebeu ${received}/200`);
  wa.close(); wb.close();
  for (const u of [a, b]) await call("/leave", { method: "POST", token: u.token });
});

test("auditoria rotaciona por tamanho (mantém 3 arquivos) e retenção apaga WAV velho", async () => {
  const audit = require("../src/audit");
  process.env.AUDIT_MAX_BYTES = "600"; // força rotação a cada ~2 registros
  try {
    for (let i = 0; i < 8; i++)
      audit.appendAudit({ id: `rotacao-${i}`, startedAt: new Date().toISOString(),
        endedAt: new Date().toISOString(), durationMs: 1,
        speaker: { id: "x", name: "Teste Rotação", role: "collaborator" },
        scope: "general", peer: null, frames: 1, bytes: 640,
        listeners: 0, listenerNames: [], result: "no-listeners", recording: null });
  } finally {
    delete process.env.AUDIT_MAX_BYTES;
  }
  const files = fs.readdirSync(dataDir).filter((f) => f.startsWith("audit.jsonl"));
  assert.ok(files.length >= 2 && files.length <= 3, files.join(","));
  // Consulta enxerga registros dos arquivos rotacionados.
  const found = audit.listAudit({ person: "Teste Rotação", limit: 50 });
  assert.ok(found.total >= 2);

  // Retenção: WAV antigo some, recente fica.
  const dir = path.join(dataDir, "recordings");
  fs.mkdirSync(dir, { recursive: true });
  const oldFile = path.join(dir, "velho.wav");
  const newFile = path.join(dir, "novo.wav");
  fs.writeFileSync(oldFile, "x");
  fs.writeFileSync(newFile, "x");
  const longAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  fs.utimesSync(oldFile, longAgo, longAgo);
  audit.sweepRecordings(true);
  assert.ok(!fs.existsSync(oldFile));
  assert.ok(fs.existsSync(newFile));
});
