// Servidor Sentinela PTT — API-first, só Node puro, sem dependências.
// Qualquer plataforma (web, Android, iOS, desktop) cria seu cliente
// usando apenas estas APIs. Ver docs/API.md.
//
// - Uma sala fixa ("Sala Geral"), guardada em data/state.json
// - Colaborador entra só com o nome (POST /api/v1/join) e recebe um token
// - Presença e controle de quem fala (floor) em memória
// - Eventos em tempo real: SSE (/api/v1/events) ou long-polling
//   (/api/v1/events/poll) para plataformas sem suporte a SSE
// - Sinalização WebRTC repassada pela API (/api/v1/signal);
//   o áudio vai direto entre os clientes (WebRTC)
const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const store = require("./store");

const PORT = process.env.PORT || 3000;
const PUBLIC = path.join(__dirname, "..", "public");
const STALE_MS = 20000; // sem heartbeat/eventos por 20s = saiu da sala

const sessions = new Map(); // token -> userId
const pinAttempts = new Map(); // ip -> { count, until } (anti força-bruta no PIN)

function pinOk(pin) {
  const expected = process.env.ROOM_PIN || "";
  if (!expected) return true; // sem PIN configurado, entrada livre
  const a = Buffer.from(String(pin || ""));
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const presence = new Map(); // userId -> { name, lastSeen, sse: Set<res> }
let speaker = null;         // userId de quem está transmitindo
let seq = 0;                // sequência dos eventos
const eventLog = [];        // últimos eventos (para long-polling)
const waiters = new Set();  // requisições de poll aguardando

// ---------- eventos ----------
function pushEvent(type, data = {}, { to = null, except = null } = {}) {
  const event = { seq: ++seq, ts: new Date().toISOString(), type, to, except, ...data };
  eventLog.push(event);
  if (eventLog.length > 500) eventLog.splice(0, eventLog.length - 500);
  const payload = `data: ${JSON.stringify(publicEvent(event))}\n\n`;
  for (const [id, p] of presence) {
    if (to && id !== to) continue;
    if (except && id === except) continue;
    for (const res of p.sse) res.write(payload);
  }
  for (const w of [...waiters]) w();
  return event;
}
function publicEvent({ to, except, ...rest }) { return rest; }
function eventsFor(userId, cursor) {
  return eventLog
    .filter((e) => e.seq > cursor && (!e.to || e.to === userId) && e.except !== userId)
    .map(publicEvent);
}

// ---------- presença ----------
function usersOnline() {
  return [...presence.entries()].map(([id, p]) => ({ id, name: p.name }));
}
function removeUser(userId, reason = "left") {
  const p = presence.get(userId);
  if (!p) return;
  presence.delete(userId);
  for (const [token, id] of sessions) if (id === userId) sessions.delete(token);
  if (speaker === userId) { speaker = null; pushEvent("floor", { speaker: null }); }
  pushEvent("user-left", { userId, reason });
}
setInterval(() => {
  const now = Date.now();
  for (const [id, p] of presence) {
    if (p.sse.size) p.lastSeen = now; // conexão SSE aberta = presente
    else if (now - p.lastSeen > STALE_MS) removeUser(id, "timeout");
  }
}, 5000).unref();

// ---------- HTTP helpers ----------
function send(res, status, body, type = "application/json") {
  res.writeHead(status, {
    "Content-Type": type,
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  });
  res.end(type === "application/json" ? JSON.stringify(body) : body);
}
function fail(res, status, code, message) {
  send(res, status, { error: { code, message } });
}
function readBody(req) {
  return new Promise((resolve) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => { try { resolve(JSON.parse(data || "{}")); } catch { resolve({}); } });
  });
}
function auth(req, url) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : url.searchParams.get("token");
  const userId = token && sessions.get(token);
  return userId && presence.has(userId) ? userId : null;
}

const MIME = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript" };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const route = `${req.method} ${url.pathname}`;

  if (req.method === "OPTIONS") return send(res, 204, "");

  // Cliente web de referência (usa as mesmas APIs)
  if (req.method === "GET" && !url.pathname.startsWith("/api/")) {
    const file = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
    const full = path.join(PUBLIC, file);
    if (!full.startsWith(PUBLIC) || !fs.existsSync(full)) return fail(res, 404, "not_found", "arquivo não encontrado");
    return send(res, 200, fs.readFileSync(full), MIME[path.extname(full)] || "text/plain");
  }

  // ----- APIs públicas -----
  if (route === "GET /api/v1/health") return send(res, 200, { ok: true, version: "1.0.0" });

  // Configuração WebRTC para qualquer cliente (STUN/TURN via ambiente)
  if (route === "GET /api/v1/config") {
    const iceServers = [];
    const stun = (process.env.STUN_URLS || "stun:stun.l.google.com:19302").split(",").map((u) => u.trim()).filter(Boolean);
    if (stun.length) iceServers.push({ urls: stun });
    if (process.env.TURN_URL) iceServers.push({
      urls: process.env.TURN_URL,
      username: process.env.TURN_USERNAME || "",
      credential: process.env.TURN_CREDENTIAL || "",
    });
    return send(res, 200, { iceServers, pinRequired: !!process.env.ROOM_PIN });
  }

  if (route === "GET /api/v1/room") {
    const state = store.load();
    return send(res, 200, { room: state.room, online: usersOnline(), speaker });
  }

  // Colaborador coloca o nome e entra na sala
  if (route === "POST /api/v1/join") {
    const { name, pin } = await readBody(req);
    const clean = String(name || "").trim().slice(0, 30);
    if (!clean) return fail(res, 400, "invalid_name", "informe um nome");
    const ip = req.socket.remoteAddress || "?";
    const att = pinAttempts.get(ip);
    if (att && att.until > Date.now())
      return fail(res, 429, "too_many_attempts", "muitas tentativas de PIN; aguarde um minuto");
    if (!pinOk(pin)) {
      const count = (att?.count || 0) + 1;
      pinAttempts.set(ip, { count, until: count >= 5 ? Date.now() + 60000 : 0 });
      return fail(res, 401, "invalid_pin", "PIN da sala incorreto");
    }
    pinAttempts.delete(ip);
    const id = crypto.randomUUID();
    const token = crypto.randomBytes(24).toString("hex");
    const state = store.upsertUser({ id, name: clean, lastSeen: new Date().toISOString() });
    sessions.set(token, id);
    presence.set(id, { name: clean, lastSeen: Date.now(), sse: new Set() });
    pushEvent("user-joined", { user: { id, name: clean } }, { except: id });
    return send(res, 200, {
      user: { id, name: clean },
      token,
      room: state.room,
      peers: usersOnline().filter((u) => u.id !== id),
      speaker,
      cursor: seq,
    });
  }

  // ----- APIs autenticadas (Authorization: Bearer <token>) -----
  const me = auth(req, url);
  if (url.pathname.startsWith("/api/v1/") && !me)
    return fail(res, 401, "unauthorized", "token inválido ou sessão expirada; entre novamente");
  if (me) presence.get(me).lastSeen = Date.now();

  if (route === "POST /api/v1/leave") { removeUser(me); return send(res, 200, { ok: true }); }
  if (route === "POST /api/v1/heartbeat") return send(res, 200, { ok: true, speaker });
  if (route === "GET /api/v1/presence") return send(res, 200, { online: usersOnline(), speaker });
  if (route === "GET /api/v1/ptt") return send(res, 200, { speaker });

  // Eventos via SSE (web e plataformas com suporte)
  if (route === "GET /api/v1/events") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream", "Cache-Control": "no-cache",
      Connection: "keep-alive", "Access-Control-Allow-Origin": "*",
    });
    res.write(`data: ${JSON.stringify({ seq, type: "connected", speaker })}\n\n`);
    presence.get(me).sse.add(res);
    const ping = setInterval(() => res.write(": ping\n\n"), 25000);
    req.on("close", () => { clearInterval(ping); presence.get(me)?.sse.delete(res); });
    return;
  }

  // Eventos via long-polling (qualquer plataforma, só HTTP)
  if (route === "GET /api/v1/events/poll") {
    const cursor = Number(url.searchParams.get("cursor") || 0);
    const timeout = Math.min(Number(url.searchParams.get("timeout") || 20), 25) * 1000;
    const ready = eventsFor(me, cursor);
    if (ready.length) return send(res, 200, { events: ready, cursor: ready[ready.length - 1].seq });
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer); waiters.delete(done);
        const evs = eventsFor(me, cursor);
        send(res, 200, { events: evs, cursor: evs.length ? evs[evs.length - 1].seq : cursor });
        resolve();
      };
      const timer = setTimeout(done, timeout);
      waiters.add(done);
      req.on("close", () => { clearTimeout(timer); waiters.delete(done); resolve(); });
    });
  }

  // Sinalização WebRTC entre clientes (offer/answer/ice)
  if (route === "POST /api/v1/signal") {
    const { to, kind, data } = await readBody(req);
    if (!["offer", "answer", "ice"].includes(kind)) return fail(res, 400, "invalid_kind", "kind deve ser offer, answer ou ice");
    if (!presence.has(to)) return fail(res, 404, "peer_offline", "usuário destino não está na sala");
    pushEvent("signal", { from: me, kind, data }, { to });
    return send(res, 200, { ok: true });
  }

  // Apertar / soltar o botão de falar
  if (route === "POST /api/v1/ptt/start") {
    if (speaker && speaker !== me) return send(res, 200, { granted: false, speaker });
    speaker = me;
    pushEvent("floor", { speaker });
    return send(res, 200, { granted: true, speaker });
  }
  if (route === "POST /api/v1/ptt/stop") {
    if (speaker === me) { speaker = null; pushEvent("floor", { speaker: null }); }
    return send(res, 200, { granted: false, speaker });
  }

  return fail(res, 404, "not_found", "rota não encontrada");
});

if (require.main === module) {
  server.listen(PORT, "0.0.0.0", () => {
    console.log(`Sentinela PTT (API v1) rodando na porta ${PORT}`);
    console.log(`Neste computador: http://localhost:${PORT}`);
    for (const nets of Object.values(os.networkInterfaces()))
      for (const net of nets || [])
        if (net.family === "IPv4" && !net.internal) console.log(`Na rede local:    http://${net.address}:${PORT}`);
  });
}
module.exports = server;
