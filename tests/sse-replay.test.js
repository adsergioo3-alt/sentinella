// Regressão: sinalização (answer/ICE) enviada enquanto o SSE do
// destinatário ainda não abriu — ou durante uma queda/reconexão — não
// pode se perder. Sem isso o WebRTC nunca conecta e ninguém ouve
// ninguém, mesmo com floor concedido (relato do Adriano em 2026-12-28).
const { test, before, after } = require("node:test");
const assert = require("node:assert");

let base, server;
process.env.ROOM_PIN = "1234";
process.env.OPERATOR_PASSWORD = "senha-teste-operador";
process.env.SENTINELA_DATA_DIR = require("node:fs").mkdtempSync(
  require("node:path").join(require("node:os").tmpdir(), "sentinela-sse-test-"));
before(async () => {
  server = require("../src/server");
  await new Promise((r) => server.listen(0, r));
  base = `http://localhost:${server.address().port}/api/v1`;
});
after(() => server.close());

async function call(path, { method = "GET", token, body } = {}) {
  const r = await fetch(base + path, {
    method,
    headers: { "Content-Type": "application/json", ...(token && { Authorization: `Bearer ${token}` }) },
    body: body && JSON.stringify(body),
  });
  return { status: r.status, json: await r.json() };
}

// Abre o SSE, coleta eventos até `until(ev)` ou timeout, e fecha.
async function readSse(path, { headers = {}, until, timeoutMs = 3000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const events = [];
  try {
    const r = await fetch(base + path, { headers, signal: ctrl.signal });
    assert.equal(r.status, 200);
    const reader = r.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const idLine = block.split("\n").find((l) => l.startsWith("id:"));
        const dataLine = block.split("\n").find((l) => l.startsWith("data:"));
        if (!dataLine) continue;
        const ev = JSON.parse(dataLine.slice(5).trim());
        ev._sseId = idLine ? Number(idLine.slice(3).trim()) : null;
        events.push(ev);
        if (until && until(ev)) { ctrl.abort(); return events; }
      }
    }
  } catch (e) {
    if (e.name !== "AbortError") throw e;
  } finally {
    clearTimeout(timer);
  }
  return events;
}

test("SSE entrega sinalização enviada antes de o canal abrir (cursor do join)", async () => {
  const op = (await call("/join", { method: "POST",
    body: { name: "Central", role: "operator", password: "senha-teste-operador" } })).json;
  const eli = (await call("/join", { method: "POST", body: { name: "Eli", pin: "1234" } })).json;

  // Eli responde a sinalização ANTES de a central abrir o SSE
  // (é o que acontece quando quem entra oferece e o outro responde rápido).
  await call("/signal", { method: "POST", token: eli.token,
    body: { to: op.user.id, kind: "answer", data: { type: "answer", sdp: "fake" } } });
  await call("/signal", { method: "POST", token: eli.token,
    body: { to: op.user.id, kind: "ice", data: { candidate: "candidate:fake" } } });

  const events = await readSse(`/events?token=${op.token}&cursor=${op.cursor}`, {
    until: (ev) => ev.type === "signal" && ev.kind === "ice",
  });
  const signals = events.filter((e) => e.type === "signal");
  assert.deepEqual(signals.map((e) => e.kind), ["answer", "ice"],
    "answer e ICE anteriores à abertura do SSE devem ser entregues na conexão");
  // Cada evento carrega id SSE = seq, para o Last-Event-ID da reconexão.
  for (const e of signals) assert.equal(e._sseId, e.seq);

  await call("/leave", { method: "POST", token: op.token });
  await call("/leave", { method: "POST", token: eli.token });
});

test("SSE reconectando com Last-Event-ID recebe o que perdeu, sem duplicar", async () => {
  const op = (await call("/join", { method: "POST",
    body: { name: "Central", role: "operator", password: "senha-teste-operador" } })).json;
  const eli = (await call("/join", { method: "POST", body: { name: "Eli", pin: "1234" } })).json;

  // Primeira conexão: recebe um sinal e cai.
  await call("/signal", { method: "POST", token: eli.token,
    body: { to: op.user.id, kind: "offer", data: { type: "offer", sdp: "1" } } });
  const first = await readSse(`/events?token=${op.token}&cursor=${op.cursor}`, {
    until: (ev) => ev.type === "signal",
  });
  const lastSeq = Math.max(...first.map((e) => e.seq));

  // Com o SSE caído, chega outro sinal (ex.: ICE tardio / nova offer).
  await call("/signal", { method: "POST", token: eli.token,
    body: { to: op.user.id, kind: "ice", data: { candidate: "candidate:tarde" } } });

  // Reconexão como o EventSource faz: header Last-Event-ID.
  const second = await readSse(`/events?token=${op.token}`, {
    headers: { "Last-Event-ID": String(lastSeq) },
    until: (ev) => ev.type === "signal" && ev.kind === "ice",
  });
  const signals = second.filter((e) => e.type === "signal");
  assert.deepEqual(signals.map((e) => e.kind), ["ice"],
    "reconexão deve entregar só o evento perdido, sem repetir o já recebido");

  await call("/leave", { method: "POST", token: op.token });
  await call("/leave", { method: "POST", token: eli.token });
});
