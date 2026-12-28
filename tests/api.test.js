// Teste da API: sobe o servidor numa porta livre e simula dois clientes
// de plataformas diferentes usando só HTTP (join + long-polling + PTT).
const { test, before, after } = require("node:test");
const assert = require("node:assert");

let base, server;
process.env.ROOM_PIN = "1234";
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

test("fluxo completo: entrar, presença, sinalização e PTT", async () => {
  const wrong = await call("/join", { method: "POST", body: { name: "Intruso", pin: "9999" } });
  assert.equal(wrong.status, 401); // PIN errado não entra
  const a = await call("/join", { method: "POST", body: { name: "Adriano", pin: "1234" } });
  assert.equal(a.status, 200);
  assert.ok(a.json.token);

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
