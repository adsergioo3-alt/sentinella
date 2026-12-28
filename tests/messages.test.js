// Teste das mensagens de voz gravadas central -> colaborador offline.
// Sobe o servidor numa porta livre com dados isolados em pasta temporária
// e usa áudio fake pequeno (cabeçalho WebM válido + bytes).
const { test, before, after } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

process.env.ROOM_PIN = "1234";
process.env.OPERATOR_PASSWORD = "senha-teste-operador";
process.env.SENTINELA_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "sentinela-test-"));

let base, server;
before(async () => {
  server = require("../src/server");
  await new Promise((r) => server.listen(0, r));
  base = `http://localhost:${server.address().port}/api/v1`;
});
after(() => server.close());

async function call(pathname, { method = "GET", token, body } = {}) {
  const r = await fetch(base + pathname, {
    method,
    headers: { "Content-Type": "application/json", ...(token && { Authorization: `Bearer ${token}` }) },
    body: body && JSON.stringify(body),
  });
  return { status: r.status, json: await r.json() };
}
async function sendAudio(token, to, bytes, mime = "audio/webm") {
  const r = await fetch(`${base}/messages?to=${encodeURIComponent(to)}`, {
    method: "POST",
    headers: { "Content-Type": mime, ...(token && { Authorization: `Bearer ${token}` }) },
    body: bytes,
  });
  return { status: r.status, json: await r.json() };
}
const poll = (user, cursor) =>
  call(`/events/poll?cursor=${cursor}&timeout=2`, { token: user.token });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Áudio fake: assinatura EBML do WebM + preenchimento.
const fakeWebm = (size = 64) =>
  Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(size)]);

test("mensagem de voz: offline recebe ao entrar, terceiro não acessa, status até ouvida", async () => {
  const op = (await call("/join", { method: "POST",
    body: { name: "Central", role: "operator", password: "senha-teste-operador" } })).json;
  const eli = (await call("/join", { method: "POST", body: { name: "Eli", pin: "1234" } })).json;

  // Colaborador não envia mensagem de voz.
  const forbidden = await sendAudio(eli.token, "Maria", fakeWebm());
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.json.error.code, "operator_only");

  // Formato não suportado e conteúdo que não bate com o mime: 415.
  assert.equal((await sendAudio(op.token, "Maria", fakeWebm(), "text/plain")).status, 415);
  assert.equal((await sendAudio(op.token, "Maria", Buffer.from("não é áudio"))).status, 415);
  // Sem destinatário: 400.
  const noTo = await fetch(`${base}/messages`, { method: "POST",
    headers: { "Content-Type": "audio/webm", Authorization: `Bearer ${op.token}` },
    body: fakeWebm() });
  assert.equal(noTo.status, 400);

  // Central envia para colaboradora OFFLINE (nunca entrou): fica pendente.
  const sent = await sendAudio(op.token, "Maria Silva", fakeWebm(128));
  assert.equal(sent.status, 201);
  const msg = sent.json.message;
  assert.equal(msg.status, "pending");
  assert.equal(msg.recipient, "Maria Silva");
  assert.equal(msg.file, undefined); // caminho interno não vaza
  assert.ok(Date.parse(msg.expiresAt) > Date.now());

  // Nome vira conhecido para a central (mesmo sem nunca ter entrado).
  const known = await call("/known-names", { token: op.token });
  assert.ok(known.json.names.some((n) => n.name === "Maria Silva" && n.online === false));
  assert.equal((await call("/known-names", { token: eli.token })).status, 403);

  // Terceiro não baixa nem confirma; status geral é só da central.
  const thirdDownload = await fetch(`${base}/messages/${msg.id}/audio`,
    { headers: { Authorization: `Bearer ${eli.token}` } });
  assert.equal(thirdDownload.status, 403);
  assert.equal((await call(`/messages/${msg.id}/played`, { method: "POST", token: eli.token })).status, 403);
  assert.equal((await call("/messages", { token: eli.token })).status, 403);
  const statusList = await call("/messages", { token: op.token });
  assert.equal(statusList.json.messages.find((m) => m.id === msg.id).status, "pending");

  // Destinatária entra (nome com caixa/espaços diferentes = mesmo nome):
  // já recebe as pendentes na resposta do join e no evento.
  const maria = (await call("/join", { method: "POST",
    body: { name: "maria  silva", pin: "1234" } })).json;
  assert.equal(maria.pendingMessages.length, 1);
  assert.equal(maria.pendingMessages[0].id, msg.id);
  const evMaria = await poll(maria, maria.cursor - 1);
  assert.ok(evMaria.json.events.some((e) => e.type === "voice-messages-pending"));

  const pending = await call("/messages/pending", { token: maria.token });
  assert.equal(pending.json.messages.length, 1);

  // Baixar marca entregue; central é avisada por evento.
  const download = await fetch(`${base}/messages/${msg.id}/audio`,
    { headers: { Authorization: `Bearer ${maria.token}` } });
  assert.equal(download.status, 200);
  assert.equal(download.headers.get("content-type"), "audio/webm");
  assert.equal((await download.arrayBuffer()).byteLength, 132);
  let current = await call(`/messages/${msg.id}`, { token: op.token });
  assert.equal(current.json.message.status, "delivered");
  assert.ok(current.json.message.deliveredAt);

  // Confirmar ouvida: status played, áudio apagado, central avisada.
  const played = await call(`/messages/${msg.id}/played`, { method: "POST", token: maria.token });
  assert.equal(played.json.message.status, "played");
  assert.ok(played.json.message.playedAt);
  const again = await fetch(`${base}/messages/${msg.id}/audio`,
    { headers: { Authorization: `Bearer ${maria.token}` } });
  assert.equal(again.status, 410);
  const evOp = await poll(op, op.cursor);
  assert.ok(evOp.json.events.some((e) =>
    e.type === "voice-message-status" && e.message.id === msg.id && e.message.status === "played"));
  assert.equal((await call("/messages/pending", { token: maria.token })).json.messages.length, 0);

  // Destinatário online recebe evento na hora do envio.
  const sent2 = await sendAudio(op.token, "Maria Silva", fakeWebm());
  assert.equal(sent2.status, 201);
  const evMaria2 = await poll(maria, evMaria.json.cursor);
  assert.ok(evMaria2.json.events.some((e) =>
    e.type === "voice-message-pending" && e.message.id === sent2.json.message.id));

  // Cancelar: só pendente. A segunda ainda está pendente: cancela.
  const cancelled = await call(`/messages/${sent2.json.message.id}/cancel`,
    { method: "POST", token: op.token });
  assert.equal(cancelled.json.message.status, "cancelled");
  assert.equal((await call("/messages/pending", { token: maria.token })).json.messages.length, 0);
  // Já ouvida não cancela; colaborador não cancela.
  assert.equal((await call(`/messages/${msg.id}/cancel`, { method: "POST", token: op.token })).status, 409);
  const sent3 = await sendAudio(op.token, "Eli", fakeWebm());
  assert.equal((await call(`/messages/${sent3.json.message.id}/cancel`,
    { method: "POST", token: eli.token })).status, 403);
  await call(`/messages/${sent3.json.message.id}/cancel`, { method: "POST", token: op.token });

  await call("/leave", { method: "POST", token: op.token });
  await call("/leave", { method: "POST", token: eli.token });
  await call("/leave", { method: "POST", token: maria.token });
});

test("mensagem de voz: limite de tamanho e expiração", async () => {
  const op = (await call("/join", { method: "POST",
    body: { name: "Central", role: "operator", password: "senha-teste-operador" } })).json;

  // Acima do limite configurado: 413 e nada é guardado.
  process.env.VOICE_MESSAGE_MAX_BYTES = "1024";
  const tooBig = await sendAudio(op.token, "João", fakeWebm(4096));
  assert.equal(tooBig.status, 413);
  assert.equal(tooBig.json.error.code, "message_too_large");
  delete process.env.VOICE_MESSAGE_MAX_BYTES;

  // TTL curto: expira, áudio some, status vira expired para a central.
  process.env.VOICE_MESSAGE_TTL_MS = "200";
  const sent = await sendAudio(op.token, "João", fakeWebm());
  assert.equal(sent.status, 201);
  delete process.env.VOICE_MESSAGE_TTL_MS;
  await sleep(1300); // varredura de 1s expira
  const current = await call(`/messages/${sent.json.message.id}`, { token: op.token });
  assert.equal(current.json.message.status, "expired");
  assert.ok(current.json.message.expiredAt);

  const joao = (await call("/join", { method: "POST", body: { name: "João", pin: "1234" } })).json;
  assert.equal(joao.pendingMessages.length, 0); // expirada não entrega
  const download = await fetch(`${base}/messages/${sent.json.message.id}/audio`,
    { headers: { Authorization: `Bearer ${joao.token}` } });
  assert.equal(download.status, 410);

  // Config expõe os limites para os clientes.
  const config = await call("/config");
  assert.equal(config.json.voiceMessage.maxBytes, 2 * 1024 * 1024);
  assert.equal(config.json.voiceMessage.ttlMs, 24 * 60 * 60 * 1000);
  assert.equal(config.json.voiceMessage.maxDurationSec, 60);

  await call("/leave", { method: "POST", token: op.token });
  await call("/leave", { method: "POST", token: joao.token });
});
