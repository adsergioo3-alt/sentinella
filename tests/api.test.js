// Teste da API: sobe o servidor numa porta livre e simula clientes de
// plataformas diferentes usando só HTTP (join + long-polling + PTT +
// chamada privada central -> colaborador).
const { test, before, after } = require("node:test");
const assert = require("node:assert");

let base, server;
process.env.ROOM_PIN = "1234";
process.env.OPERATOR_PASSWORD = "senha-teste-operador";
// Dados isolados: teste não suja data/state.json real.
process.env.SENTINELA_DATA_DIR = require("node:fs").mkdtempSync(
  require("node:path").join(require("node:os").tmpdir(), "sentinela-test-"));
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
const poll = (user, cursor) =>
  call(`/events/poll?cursor=${cursor}&timeout=2`, { token: user.token });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("fluxo completo: entrar, presença, sinalização e PTT", async () => {
  const wrong = await call("/join", { method: "POST", body: { name: "Intruso", pin: "9999" } });
  assert.equal(wrong.status, 401); // PIN errado não entra
  const a = await call("/join", { method: "POST", body: { name: "Adriano", pin: "1234" } });
  assert.equal(a.status, 200);
  assert.ok(a.json.token);
  assert.equal(a.json.user.role, "collaborator");

  const b = await call("/join", { method: "POST", body: { name: "Eli", pin: "1234" } });
  assert.equal(b.json.peers[0].name, "Adriano"); // Eli vê quem já estava

  // Adriano recebe o evento de entrada do Eli via long-polling
  const ev = await call(`/events/poll?cursor=${a.json.cursor}&timeout=2`, { token: a.json.token });
  assert.ok(ev.json.events.some((e) => e.type === "user-joined" && e.user.name === "Eli"));

  // Sinalização WebRTC Adriano -> Eli
  const sig = await call("/signal", { method: "POST", token: a.json.token,
    body: { to: b.json.user.id, kind: "offer", data: { sdp: "fake" } } });
  assert.equal(sig.json.ok, true);
  const evB = await call(`/events/poll?cursor=${b.json.cursor}&timeout=2`, { token: b.json.token });
  assert.ok(evB.json.events.some((e) => e.type === "signal" && e.kind === "offer"));

  // PTT: Adriano fala, Eli é negado, Adriano solta, Eli consegue
  const p1 = await call("/ptt/start", { method: "POST", token: a.json.token });
  assert.equal(p1.json.granted, true);
  assert.equal(p1.json.scope, "general");
  const p2 = await call("/ptt/start", { method: "POST", token: b.json.token });
  assert.equal(p2.json.granted, false);
  await call("/ptt/stop", { method: "POST", token: a.json.token });
  const p3 = await call("/ptt/start", { method: "POST", token: b.json.token });
  assert.equal(p3.json.granted, true);

  // Sem token = 401
  const no = await call("/presence");
  assert.equal(no.status, 401);

  await call("/leave", { method: "POST", token: a.json.token });
  await call("/leave", { method: "POST", token: b.json.token });
});

test("chamada privada: central chama, só o alvo recebe, floor liberado", async () => {
  // Sem OPERATOR_PASSWORD no servidor, papel operator é indisponível.
  const saved = process.env.OPERATOR_PASSWORD;
  delete process.env.OPERATOR_PASSWORD;
  const unavailable = await call("/join", { method: "POST",
    body: { name: "Central", role: "operator", password: "qualquer" } });
  assert.equal(unavailable.status, 403);
  assert.equal(unavailable.json.error.code, "operator_unavailable");
  process.env.OPERATOR_PASSWORD = saved;

  // Senha do operador errada não entra; certa entra como operator.
  const wrongOp = await call("/join", { method: "POST",
    body: { name: "Central", role: "operator", password: "errada" } });
  assert.equal(wrongOp.status, 401);
  const op = (await call("/join", { method: "POST",
    body: { name: "Central", role: "operator", password: saved } })).json;
  assert.equal(op.user.role, "operator");

  const eli = (await call("/join", { method: "POST", body: { name: "Eli", pin: "1234" } })).json;
  const terceiro = (await call("/join", { method: "POST", body: { name: "Terceiro", pin: "1234" } })).json;

  // Colaborador não inicia chamada privada.
  const forbidden = await call("/calls/private", { method: "POST", token: eli.token,
    body: { targetId: terceiro.user.id } });
  assert.equal(forbidden.status, 403);

  // Eli falando no canal geral; a central chama mesmo assim (prioridade).
  const talking = await call("/ptt/start", { method: "POST", token: eli.token });
  assert.equal(talking.json.granted, true);
  const cursorTerceiro = terceiro.cursor;
  const started = await call("/calls/private", { method: "POST", token: op.token,
    body: { targetId: eli.user.id } });
  assert.equal(started.status, 201);
  const callId = started.json.call.id;
  assert.equal(started.json.call.target.id, eli.user.id);

  // Floor geral liberado ao iniciar o privado.
  const floor = await call("/ptt", { token: terceiro.token });
  assert.equal(floor.json.speaker, null);

  // Evento de chamada chega só ao alvo; terceiro só vê status público.
  const evEli = await poll(eli, eli.cursor);
  assert.ok(evEli.json.events.some((e) => e.type === "private-call-incoming" && e.call.id === callId));
  const evTerceiro = await poll(terceiro, cursorTerceiro);
  assert.ok(!evTerceiro.json.events.some((e) => e.type.startsWith("private-call")));
  assert.ok(evTerceiro.json.events.some(
    (e) => e.type === "user-status" && e.user.id === eli.user.id && e.user.status === "private"));

  // Presença mostra em privado sem revelar conteúdo.
  const presence = await call("/presence", { token: terceiro.token });
  assert.equal(presence.json.online.find((u) => u.id === eli.user.id).status, "private");
  assert.equal(presence.json.online.find((u) => u.id === op.user.id).status, "private");

  // Sinalização: terceiro não sinaliza para quem está em privado;
  // central -> alvo funciona e não chega ao terceiro.
  const blocked = await call("/signal", { method: "POST", token: terceiro.token,
    body: { to: eli.user.id, kind: "offer", data: { sdp: "x" } } });
  assert.equal(blocked.status, 403);
  const sig = await call("/signal", { method: "POST", token: op.token,
    body: { to: eli.user.id, kind: "offer", data: { sdp: "privado" } } });
  assert.equal(sig.json.ok, true);
  const evEli2 = await poll(eli, evEli.json.cursor);
  assert.ok(evEli2.json.events.some((e) => e.type === "signal" && e.scope === "private"));
  const evTerceiro2 = await poll(terceiro, evTerceiro.json.cursor);
  assert.ok(!evTerceiro2.json.events.some((e) => e.type === "signal"));

  // Alvo confirma entrega; central recebe o evento.
  const delivered = await call(`/calls/${callId}/delivered`, { method: "POST", token: eli.token });
  assert.equal(delivered.json.ok, true);
  assert.ok(delivered.json.call.deliveredAt);
  const evOp = await poll(op, op.cursor);
  assert.ok(evOp.json.events.some((e) => e.type === "private-call-delivered" && e.call.id === callId));

  // PTT no privado: alvo responde; central tem prioridade e toma o floor;
  // alvo é negado enquanto a central fala; depois volta a responder.
  const reply = await call("/ptt/start", { method: "POST", token: eli.token });
  assert.deepEqual([reply.json.granted, reply.json.scope], [true, "private"]);
  const preempt = await call(`/calls/${callId}/ptt/start`, { method: "POST", token: op.token });
  assert.equal(preempt.json.granted, true);
  const denied = await call("/ptt/start", { method: "POST", token: eli.token });
  assert.equal(denied.json.granted, false);
  await call(`/calls/${callId}/ptt/stop`, { method: "POST", token: op.token });
  const reply2 = await call("/ptt/start", { method: "POST", token: eli.token });
  assert.equal(reply2.json.granted, true);
  await call("/ptt/stop", { method: "POST", token: eli.token });

  // Canal geral continua livre para os demais durante o privado.
  const general = await call("/ptt/start", { method: "POST", token: terceiro.token });
  assert.deepEqual([general.json.granted, general.json.scope], [true, "general"]);
  await call("/ptt/stop", { method: "POST", token: terceiro.token });

  // Alvo encerra; central recebe o fim; status volta ao normal.
  const ended = await call(`/calls/${callId}/end`, { method: "POST", token: eli.token });
  assert.equal(ended.json.ok, true);
  const evOp2 = await poll(op, evOp.json.cursor);
  assert.ok(evOp2.json.events.some((e) => e.type === "private-call-ended" && e.reason === "target-ended"));
  const current = await call("/calls/current", { token: eli.token });
  assert.equal(current.json.call, null);
  const presence2 = await call("/presence", { token: terceiro.token });
  assert.equal(presence2.json.online.find((u) => u.id === eli.user.id).status, "online");

  // Histórico (só central) registra início/entrega/fim, sem áudio.
  const history = await call("/calls/history", { token: op.token });
  const record = history.json.calls.find((c) => c.id === callId);
  assert.ok(record && record.deliveredAt && record.endedAt && record.endReason === "target-ended");
  const historyForbidden = await call("/calls/history", { token: eli.token });
  assert.equal(historyForbidden.status, 403);

  // Timeout de inatividade encerra a chamada sozinho.
  process.env.PRIVATE_CALL_TIMEOUT_MS = "200";
  const started2 = await call("/calls/private", { method: "POST", token: op.token,
    body: { targetId: terceiro.user.id } });
  assert.equal(started2.status, 201);
  await sleep(1600);
  const current2 = await call("/calls/current", { token: terceiro.token });
  assert.equal(current2.json.call, null);
  delete process.env.PRIVATE_CALL_TIMEOUT_MS;

  await call("/leave", { method: "POST", token: op.token });
  await call("/leave", { method: "POST", token: eli.token });
  await call("/leave", { method: "POST", token: terceiro.token });
});
