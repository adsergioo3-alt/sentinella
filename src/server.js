// Servidor Sentinela PTT — API-first, só Node puro, sem dependências.
// Qualquer plataforma (web, Android, iOS, desktop) cria seu cliente
// usando apenas estas APIs. Ver docs/API.md.
//
// - Uma sala fixa ("Sala Geral"), guardada em data/state.json
// - Colaborador entra só com o nome (+ PIN se ROOM_PIN) via POST /api/v1/join
// - Operador da central entra com role:"operator" + senha própria
//   (OPERATOR_PASSWORD). Sem essa variável, o papel operator fica
//   indisponível — nunca existe senha padrão.
// - Presença e controle de quem fala (floor) em memória
// - Chamada privada central -> colaborador: só os dois recebem
//   sinalização/áudio; o colaborador ouve automaticamente (cliente),
//   microfone mudo, botão PTT só para responder
// - Mensagem de voz gravada da central para um colaborador pelo nome,
//   online ou offline: áudio em data/messages/, metadados em JSON,
//   entrega automática ao entrar/reconectar (ouve sem interagir),
//   status pendente/entregue/ouvida/expirada, cancelável enquanto
//   pendente. Só a central envia; só o destinatário baixa/ ouve.
// - Eventos em tempo real: SSE (/api/v1/events) ou long-polling
//   (/api/v1/events/poll) para plataformas sem suporte a SSE
// - Voz ao vivo PELO SERVIDOR (v1.6.0, sem WebRTC/TURN): WebSocket em
//   GET /api/v1/audio com PCM 16 kHz; o servidor valida o floor e
//   repassa só para quem deve ouvir (geral ou par do privado).
//   Cada transmissão gera registro de auditoria (data/audit.jsonl);
//   gravação de áudio só com RECORD_AUDIO=1 (desligada por padrão).
const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const store = require("./store");
const { handleUpgrade } = require("./ws");
const { AudioRelay } = require("./audio-relay");
const audit = require("./audit");

// Fonte única da versão: package.json. Toda mudança entregue sobe a
// versão lá (ver "Versionamento" no README) e o layout mostra a atual.
const VERSION = require("../package.json").version;
const PORT = process.env.PORT || 3000;
const PUBLIC = path.join(__dirname, "..", "public");
const STALE_MS = 20000; // sem heartbeat/eventos por 20s = saiu da sala

const sessions = new Map(); // token -> userId
const pinAttempts = new Map(); // ip -> { count, until } (anti força-bruta)

function secretOk(given, expected) {
  if (!expected) return false;
  const a = Buffer.from(String(given || ""));
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function pinOk(pin) {
  const expected = process.env.ROOM_PIN || "";
  if (!expected) return true; // sem PIN configurado, entrada livre
  return secretOk(pin, expected);
}
function privateTimeoutMs() {
  const n = Number(process.env.PRIVATE_CALL_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? n : 5 * 60 * 1000; // 5 min sem atividade
}

// ----- mensagens de voz gravadas (central -> colaborador) -----
function voiceMaxBytes() {
  const n = Number(process.env.VOICE_MESSAGE_MAX_BYTES);
  return Number.isFinite(n) && n > 0 ? n : 2 * 1024 * 1024; // 2 MB
}
function voiceTtlMs() {
  const n = Number(process.env.VOICE_MESSAGE_TTL_MS);
  return Number.isFinite(n) && n > 0 ? n : 24 * 60 * 60 * 1000; // 24 h
}
function voiceRetentionMs() {
  const n = Number(process.env.VOICE_MESSAGE_RETENTION_MS);
  return Number.isFinite(n) && n > 0 ? n : 7 * 24 * 60 * 60 * 1000; // 7 dias de metadados
}
const VOICE_MAX_DURATION_SEC = 60; // alvo no cliente (servidor limita bytes)

// Identidade do colaborador é o nome normalizado (sem acento/caixa/
// espaços extras) + PIN compartilhado da sala. Não é conta individual:
// quem entrar com o mesmo nome e o PIN recebe as mensagens daquele nome.
function normalizeName(name) {
  return String(name || "")
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .trim().replace(/\s+/g, " ").toLowerCase().slice(0, 30);
}

// Formatos aceitos: mime -> extensão gerada pelo servidor (nunca usa
// nome de arquivo enviado pelo cliente) + assinatura inicial do arquivo.
const VOICE_FORMATS = {
  "audio/webm": { ext: "webm", magic: (b) => b.length > 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3 },
  "audio/ogg": { ext: "ogg", magic: (b) => b.subarray(0, 4).toString("latin1") === "OggS" },
  "audio/mp4": { ext: "m4a", magic: (b) => b.length > 8 && b.subarray(4, 8).toString("latin1") === "ftyp" },
  "audio/mpeg": { ext: "mp3", magic: (b) => b.subarray(0, 3).toString("latin1") === "ID3" || (b.length > 1 && b[0] === 0xff && (b[1] & 0xe0) === 0xe0) },
  "audio/wav": { ext: "wav", magic: (b) => b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WAVE" },
  "audio/x-wav": { ext: "wav", magic: (b) => b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WAVE" },
};

function messageSummary(m) {
  if (!m) return null;
  const { file, ...rest } = m; // caminho interno nunca vai para o cliente
  return rest;
}
function messageFilePath(m) {
  return m.file ? path.join(store.MESSAGES_DIR, path.basename(m.file)) : null;
}
function deleteMessageAudio(m) {
  const full = messageFilePath(m);
  if (full) try { fs.unlinkSync(full); } catch {}
}
function operatorIds() {
  return [...presence].filter(([, p]) => p.role === "operator").map(([id]) => id);
}
function pushMessageStatus(m) {
  const ids = operatorIds();
  if (ids.length) pushEvent("voice-message-status", { message: messageSummary(m) }, { to: ids });
}
// Expira pendentes/entregues vencidas: apaga o áudio na hora e marca
// "expired" (metadado fica pelo prazo de retenção para a central ver).
function sweepMessages() {
  const now = Date.now();
  for (const m of store.listMessages()) {
    if ((m.status === "pending" || m.status === "delivered") &&
        Date.parse(m.expiresAt) <= now) {
      deleteMessageAudio(m);
      const updated = store.updateMessage(m.id,
        { status: "expired", expiredAt: new Date().toISOString(), file: null });
      if (updated) pushMessageStatus(updated);
    }
  }
  store.purgeMessages(now - voiceRetentionMs());
}
function pendingMessagesFor(normalized) {
  sweepMessages();
  return store.listMessages()
    .filter((m) => m.recipientNormalized === normalized &&
      (m.status === "pending" || m.status === "delivered"))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .map(messageSummary);
}

const presence = new Map(); // userId -> { name, role, lastSeen, sse:Set<res> }
let speaker = null;         // userId transmitindo no canal GERAL
const calls = new Map();    // callId -> chamada privada ativa
const userCall = new Map(); // userId -> callId
// Relay de voz: o estado de floor/chamada daqui decide quem ouve;
// o cliente nunca informa escopo (ver src/audio-relay.js).
const relay = new AudioRelay({
  userForToken(token) {
    const userId = sessions.get(token);
    const p = userId && presence.get(userId);
    return p ? { id: userId, name: p.name, role: p.role } : null;
  },
  publicUser,
  floorOf(userId) {
    const call = currentCallOf(userId);
    if (call) {
      if (call.speaker !== userId) return null;
      return { scope: "private", callId: call.id,
        peerId: call.operatorId === userId ? call.targetId : call.operatorId };
    }
    return speaker === userId ? { scope: "general" } : null;
  },
  recipientsOf(userId, floor) {
    if (floor.scope === "private") return [floor.peerId];
    // Geral: todos os outros que não estão em chamada privada.
    return [...presence.keys()].filter((id) => id !== userId && !userCall.has(id));
  },
  touchPresence(userId) {
    const p = presence.get(userId);
    if (p) p.lastSeen = Date.now();
  },
});
let seq = 0;                // sequência dos eventos
const eventLog = [];        // últimos eventos (para long-polling)
const waiters = new Set();  // requisições de poll aguardando

// ---------- eventos ----------
// `to` pode ser um userId ou lista de userIds (evento privado: só o par).
function pushEvent(type, data = {}, { to = null, except = null } = {}) {
  const recipients = to == null ? null : (Array.isArray(to) ? to : [to]);
  const event = { seq: ++seq, ts: new Date().toISOString(), type, to: recipients, except, ...data };
  eventLog.push(event);
  if (eventLog.length > 500) eventLog.splice(0, eventLog.length - 500);
  // id: = seq, para o EventSource mandar Last-Event-ID ao reconectar
  // e o servidor reentregar o que se perdeu na queda (ver GET /events).
  const payload = `id: ${event.seq}\ndata: ${JSON.stringify(publicEvent(event))}\n\n`;
  for (const [id, p] of presence) {
    if (recipients && !recipients.includes(id)) continue;
    if (except && id === except) continue;
    for (const res of p.sse) res.write(payload);
  }
  for (const w of [...waiters]) w();
  return event;
}
function publicEvent({ to, except, ...rest }) { return rest; }
function eventsFor(userId, cursor) {
  return eventLog
    .filter((e) => e.seq > cursor && (!e.to || e.to.includes(userId)) && e.except !== userId)
    .map(publicEvent);
}

// ---------- presença / status ----------
function statusOf(userId) {
  if (userCall.has(userId)) return "private"; // em chamada privada (ocupado)
  if (speaker === userId) return "speaking";
  return "online";
}
function publicUser(id) {
  const p = presence.get(id);
  return p ? { id, name: p.name, role: p.role, status: statusOf(id) } : null;
}
function usersOnline() {
  return [...presence.keys()].map(publicUser);
}
function pushStatus(userId) {
  const u = publicUser(userId);
  if (u) pushEvent("user-status", { user: u });
}

// ---------- chamada privada ----------
function callSummary(call) {
  if (!call) return null;
  return {
    id: call.id,
    operator: publicUser(call.operatorId) || { id: call.operatorId, name: call.operatorName, role: "operator" },
    target: publicUser(call.targetId) || { id: call.targetId, name: call.targetName, role: "collaborator" },
    startedAt: call.startedAt,
    deliveredAt: call.deliveredAt,
    speaker: call.speaker, // quem transmite dentro do privado (ou null)
  };
}
function currentCallOf(userId) {
  const id = userCall.get(userId);
  return id ? calls.get(id) || null : null;
}
function touchCall(call) { call.lastActivityAt = Date.now(); }

function endCall(call, reason = "ended") {
  if (!calls.has(call.id)) return;
  if (call.speaker) relay.endTransmission(call.speaker, "call-ended");
  calls.delete(call.id);
  userCall.delete(call.operatorId);
  userCall.delete(call.targetId);
  const endedAt = new Date().toISOString();
  store.updateCallLog(call.id, { endedAt, endReason: reason });
  const summary = { ...callSummary(call), endedAt, reason };
  // Só o par recebe o fim da chamada; o resto só vê o status voltar.
  pushEvent("private-call-ended", { call: summary, reason },
    { to: [call.operatorId, call.targetId] });
  pushStatus(call.operatorId);
  pushStatus(call.targetId);
}

// Floor privado: a central tem prioridade (toma o floor do
// colaborador, encerrando a transmissão dele); o colaborador só fala
// com o floor livre. Retorna true se concedeu.
function grantPrivateFloor(call, userId) {
  touchCall(call);
  if (call.speaker && call.speaker !== userId && userId !== call.operatorId)
    return false;
  if (call.speaker && call.speaker !== userId)
    relay.endTransmission(call.speaker, "preempted");
  call.speaker = userId;
  pushEvent("private-floor", { callId: call.id, speaker: userId },
    { to: [call.operatorId, call.targetId] });
  return true;
}
function releasePrivateFloor(call, userId) {
  touchCall(call);
  if (call.speaker === userId) {
    call.speaker = null;
    relay.endTransmission(userId, "floor-released");
    pushEvent("private-floor", { callId: call.id, speaker: null },
      { to: [call.operatorId, call.targetId] });
  }
}

function removeUser(userId, reason = "left") {
  const p = presence.get(userId);
  if (!p) return;
  const call = currentCallOf(userId);
  relay.userGone(userId); // encerra transmissão e fecha o canal de áudio
  presence.delete(userId);
  for (const [token, id] of sessions) if (id === userId) sessions.delete(token);
  if (speaker === userId) { speaker = null; pushEvent("floor", { speaker: null }); }
  if (call) endCall(call, "peer-left");
  pushEvent("user-left", { userId, reason });
}

// Presença expirada + timeout de inatividade da chamada privada.
setInterval(() => {
  const now = Date.now();
  for (const [id, p] of [...presence]) {
    if (p.sse.size || relay.hasConnection(id)) p.lastSeen = now; // SSE/áudio aberto = presente
    else if (now - p.lastSeen > STALE_MS) removeUser(id, "timeout");
  }
  for (const call of [...calls.values()])
    if (now - call.lastActivityAt > privateTimeoutMs()) endCall(call, "timeout");
  sweepMessages(); // expira mensagens de voz vencidas (apaga o áudio)
  audit.sweepRecordings(); // retenção das gravações (no máx. 1x/hora)
}, 1000).unref();

// ---------- HTTP helpers ----------
function send(res, status, body, type = "application/json") {
  res.writeHead(status, {
    "Content-Type": type,
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Recipient-Name",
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
// Corpo binário (áudio) com limite rígido: passou do máximo, descarta
// o restante e sinaliza tooLarge sem guardar nada em memória além do teto.
function readBinary(req, maxBytes) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0, tooLarge = false;
    req.on("data", (c) => {
      size += c.length;
      if (size > maxBytes) { tooLarge = true; chunks.length = 0; return; }
      chunks.push(c);
    });
    req.on("end", () => resolve({ buffer: Buffer.concat(chunks), size, tooLarge }));
    req.on("error", () => resolve({ buffer: Buffer.alloc(0), size, tooLarge }));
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
  if (route === "GET /api/v1/health") return send(res, 200, { ok: true, version: VERSION });

  // Configuração para qualquer cliente (canal de áudio e requisitos)
  if (route === "GET /api/v1/config") {
    return send(res, 200, {
      version: VERSION,
      // Voz ao vivo pelo servidor (WebSocket + PCM), sem WebRTC/TURN.
      audio: {
        transport: "websocket",
        path: "/api/v1/audio",
        format: "pcm_s16le",
        sampleRate: 16000,
        channels: 1,
        frameMs: 20,
        frameBytes: 640,
      },
      // Transparência: clientes podem avisar a equipe se a gravação
      // de transmissões estiver ligada no servidor.
      recordingEnabled: audit.recordingEnabled(),
      pinRequired: !!process.env.ROOM_PIN,
      // false = OPERATOR_PASSWORD não definida no servidor: papel central
      // indisponível (sem senha padrão, por segurança).
      operatorAvailable: !!process.env.OPERATOR_PASSWORD,
      privateCallTimeoutMs: privateTimeoutMs(),
      voiceMessage: {
        maxBytes: voiceMaxBytes(),
        ttlMs: voiceTtlMs(),
        maxDurationSec: VOICE_MAX_DURATION_SEC,
        mimeTypes: Object.keys(VOICE_FORMATS),
      },
    });
  }

  if (route === "GET /api/v1/room") {
    const state = store.load();
    return send(res, 200, { room: state.room, online: usersOnline(), speaker });
  }

  // Entrar na sala: colaborador (nome + PIN da sala) ou central
  // (role:"operator" + senha do operador; não usa o PIN da sala).
  if (route === "POST /api/v1/join") {
    const { name, pin, role, password } = await readBody(req);
    const clean = String(name || "").trim().replace(/\s+/g, " ").slice(0, 30);
    if (!clean) return fail(res, 400, "invalid_name", "informe um nome");
    const asOperator = role === "operator";
    if (role !== undefined && !["collaborator", "operator"].includes(role))
      return fail(res, 400, "invalid_role", "role deve ser collaborator ou operator");
    if (asOperator && !process.env.OPERATOR_PASSWORD)
      return fail(res, 403, "operator_unavailable",
        "papel de operador indisponível: defina OPERATOR_PASSWORD no servidor");
    const ip = req.socket.remoteAddress || "?";
    const attKey = ip + (asOperator ? ":operator" : ":pin");
    const att = pinAttempts.get(attKey);
    if (att && att.until > Date.now())
      return fail(res, 429, "too_many_attempts", "muitas tentativas; aguarde um minuto");
    const credentialOk = asOperator
      ? secretOk(password, process.env.OPERATOR_PASSWORD)
      : pinOk(pin);
    if (!credentialOk) {
      const count = (att?.count || 0) + 1;
      pinAttempts.set(attKey, { count, until: count >= 5 ? Date.now() + 60000 : 0 });
      return asOperator
        ? fail(res, 401, "invalid_operator_password", "senha do operador incorreta")
        : fail(res, 401, "invalid_pin", "PIN da sala incorreto");
    }
    pinAttempts.delete(attKey);
    const id = crypto.randomUUID();
    const token = crypto.randomBytes(24).toString("hex");
    const userRole = asOperator ? "operator" : "collaborator";
    const state = store.upsertUser({ id, name: clean, role: userRole, lastSeen: new Date().toISOString() });
    sessions.set(token, id);
    presence.set(id, { name: clean, role: userRole, lastSeen: Date.now(), sse: new Set() });
    const user = publicUser(id);
    // Cadastro leve: colaborador que já entrou pode receber mensagem
    // de voz pelo nome mesmo offline depois.
    if (!asOperator)
      store.upsertKnownName(clean, normalizeName(clean), new Date().toISOString());
    pushEvent("user-joined", { user }, { except: id });
    // Mensagens de voz aguardando este nome: o cliente toca em
    // sequência automaticamente, sem interação (ver docs/API.md).
    const pendingMessages = asOperator ? [] : pendingMessagesFor(normalizeName(clean));
    if (pendingMessages.length)
      pushEvent("voice-messages-pending", { messages: pendingMessages }, { to: id });
    return send(res, 200, {
      user,
      token,
      room: state.room,
      peers: usersOnline().filter((u) => u.id !== id),
      speaker,
      privateCall: null,
      pendingMessages,
      cursor: seq,
    });
  }

  // ----- APIs autenticadas (Authorization: Bearer <token>) -----
  const me = auth(req, url);
  if (url.pathname.startsWith("/api/v1/") && !me)
    return fail(res, 401, "unauthorized", "token inválido ou sessão expirada; entre novamente");
  if (me) presence.get(me).lastSeen = Date.now();
  const myRole = me ? presence.get(me).role : null;

  if (route === "POST /api/v1/leave") { removeUser(me); return send(res, 200, { ok: true }); }
  if (route === "POST /api/v1/heartbeat")
    return send(res, 200, { ok: true, speaker, status: statusOf(me),
      privateCall: callSummary(currentCallOf(me)) });
  if (route === "GET /api/v1/presence")
    return send(res, 200, { online: usersOnline(), speaker, me: publicUser(me),
      privateCall: callSummary(currentCallOf(me)) });
  if (route === "GET /api/v1/ptt") {
    const call = currentCallOf(me);
    return send(res, 200, { speaker, privateSpeaker: call ? call.speaker : null,
      privateCall: callSummary(call) });
  }

  // Eventos via SSE (web e plataformas com suporte).
  // Replay: o cliente passa ?cursor=<cursor do join> na primeira conexão
  // e o EventSource manda Last-Event-ID nas reconexões, para não perder
  // presença/floor/chamada privada que aconteceram durante uma queda.
  if (route === "GET /api/v1/events") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream", "Cache-Control": "no-cache",
      Connection: "keep-alive", "Access-Control-Allow-Origin": "*",
    });
    const cursorParam = url.searchParams.has("cursor")
      ? Number(url.searchParams.get("cursor")) : NaN;
    const lastEventId = Number(req.headers["last-event-id"]);
    const cursor = Number.isFinite(lastEventId) && lastEventId >= 0
      ? lastEventId
      : (Number.isFinite(cursorParam) && cursorParam >= 0 ? cursorParam : null);
    // Registra antes do replay: este trecho é síncrono, então nenhum
    // evento novo entra no meio — replay e ao vivo não se duplicam.
    presence.get(me).sse.add(res);
    if (cursor !== null)
      for (const ev of eventsFor(me, cursor))
        res.write(`id: ${ev.seq}\ndata: ${JSON.stringify(ev)}\n\n`);
    res.write(`id: ${seq}\ndata: ${JSON.stringify({ seq, type: "connected", speaker,
      privateCall: callSummary(currentCallOf(me)),
      pendingMessages: presence.get(me).role === "operator"
        ? [] : pendingMessagesFor(normalizeName(presence.get(me).name)) })}\n\n`);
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

  // ----- Chamada privada central -> colaborador -----
  // Iniciar (somente operador). Prioridade: libera o floor geral do alvo
  // (e do operador) mesmo se estiverem falando no canal geral.
  if (route === "POST /api/v1/calls/private") {
    if (myRole !== "operator")
      return fail(res, 403, "operator_only", "somente o operador da central inicia chamada privada");
    const { targetId } = await readBody(req);
    const target = presence.get(targetId);
    if (!target) return fail(res, 404, "peer_offline", "colaborador não está na sala");
    if (targetId === me || target.role !== "collaborator")
      return fail(res, 400, "invalid_target", "o destino deve ser um colaborador");
    if (userCall.has(me)) return fail(res, 409, "operator_busy", "você já está em uma chamada privada");
    if (userCall.has(targetId)) return fail(res, 409, "target_busy", "colaborador já está em chamada privada");

    if (speaker === targetId || speaker === me) {
      const previous = speaker;
      speaker = null;
      relay.endTransmission(previous, "preempted");
      pushEvent("floor", { speaker: null });
    }
    const call = {
      id: crypto.randomUUID(),
      operatorId: me, operatorName: presence.get(me).name,
      targetId, targetName: target.name,
      startedAt: new Date().toISOString(),
      deliveredAt: null,
      speaker: null,
      lastActivityAt: Date.now(),
    };
    calls.set(call.id, call);
    userCall.set(me, call.id);
    userCall.set(targetId, call.id);
    store.appendCallLog({
      id: call.id,
      operator: { id: me, name: call.operatorName },
      target: { id: targetId, name: call.targetName },
      startedAt: call.startedAt, deliveredAt: null, endedAt: null, endReason: null,
    });
    const summary = callSummary(call);
    // Alvo: tocar bipe e abrir o áudio automaticamente (sem interação).
    pushEvent("private-call-incoming", { call: summary }, { to: targetId });
    pushEvent("private-call-started", { call: summary }, { to: me });
    // Demais: só o status público muda, sem conteúdo nem destino revelado
    // além de "em privado".
    pushStatus(me);
    pushStatus(targetId);
    return send(res, 201, { call: summary });
  }

  if (route === "GET /api/v1/calls/current")
    return send(res, 200, { call: callSummary(currentCallOf(me)) });

  // Histórico de chamadas (quem chamou quem, início/fim/entrega; sem áudio).
  if (route === "GET /api/v1/calls/history") {
    if (myRole !== "operator")
      return fail(res, 403, "operator_only", "histórico somente para o operador da central");
    return send(res, 200, { calls: store.load().callLog || [] });
  }

  const callMatch = url.pathname.match(/^\/api\/v1\/calls\/([^/]+)\/(end|delivered|ptt\/start|ptt\/stop)$/);
  if (req.method === "POST" && callMatch) {
    const call = calls.get(callMatch[1]);
    if (!call) return fail(res, 404, "call_not_found", "chamada não encontrada ou já encerrada");
    if (me !== call.operatorId && me !== call.targetId)
      return fail(res, 403, "not_participant", "você não participa desta chamada");
    const action = callMatch[2];

    if (action === "delivered") {
      if (me !== call.targetId)
        return fail(res, 403, "target_only", "só o colaborador confirma a entrega");
      if (!call.deliveredAt) {
        call.deliveredAt = new Date().toISOString();
        store.updateCallLog(call.id, { deliveredAt: call.deliveredAt });
        pushEvent("private-call-delivered", { call: callSummary(call) }, { to: call.operatorId });
      }
      touchCall(call);
      return send(res, 200, { ok: true, call: callSummary(call) });
    }
    if (action === "end") {
      endCall(call, me === call.operatorId ? "operator-ended" : "target-ended");
      return send(res, 200, { ok: true });
    }
    // PTT dentro do privado: floor próprio da chamada. A central tem
    // prioridade: se o colaborador estiver respondendo, o operador toma
    // o floor ao apertar; o colaborador só fala com o floor livre.
    if (action === "ptt/start") {
      const granted = grantPrivateFloor(call, me);
      return send(res, 200, { granted, scope: "private", callId: call.id, speaker: call.speaker });
    }
    if (action === "ptt/stop") {
      releasePrivateFloor(call, me);
      return send(res, 200, { granted: false, scope: "private", callId: call.id, speaker: call.speaker });
    }
  }

  // ----- Mensagem de voz gravada central -> colaborador (online/offline) -----
  // Enviar: POST /api/v1/messages?to=<nome> com o áudio binário no corpo
  // e Content-Type do formato (audio/webm, audio/ogg, audio/mp4,
  // audio/mpeg, audio/wav). Sem multipart, sem dependências: qualquer
  // plataforma (Android incluso) manda os bytes direto.
  if (route === "POST /api/v1/messages") {
    if (myRole !== "operator") {
      req.resume();
      return fail(res, 403, "operator_only", "somente o operador da central envia mensagem de voz");
    }
    const recipientName = String(
      url.searchParams.get("to") || req.headers["x-recipient-name"] || ""
    ).trim().replace(/\s+/g, " ").slice(0, 30);
    const recipientNormalized = normalizeName(recipientName);
    if (!recipientNormalized) {
      req.resume();
      return fail(res, 400, "invalid_recipient", "informe o destinatário em ?to=<nome>");
    }
    if (recipientNormalized === normalizeName(presence.get(me).name)) {
      req.resume();
      return fail(res, 400, "invalid_recipient", "a central não envia mensagem para si mesma");
    }
    const mime = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
    const format = VOICE_FORMATS[mime];
    if (!format) {
      req.resume();
      return fail(res, 415, "unsupported_audio",
        `Content-Type deve ser um de: ${Object.keys(VOICE_FORMATS).join(", ")}`);
    }
    const { buffer, size, tooLarge } = await readBinary(req, voiceMaxBytes());
    if (tooLarge)
      return fail(res, 413, "message_too_large",
        `áudio acima do limite de ${voiceMaxBytes()} bytes`);
    if (!size)
      return fail(res, 400, "empty_audio", "corpo vazio: envie os bytes do áudio");
    if (!format.magic(buffer))
      return fail(res, 415, "unsupported_audio",
        "o conteúdo não corresponde ao formato de áudio declarado");

    const id = crypto.randomUUID();
    const file = `${id}.${format.ext}`; // nome gerado pelo servidor
    fs.mkdirSync(store.MESSAGES_DIR, { recursive: true });
    fs.writeFileSync(path.join(store.MESSAGES_DIR, file), buffer);
    const now = new Date();
    const message = store.addMessage({
      id,
      sender: { id: me, name: presence.get(me).name },
      recipient: recipientName,
      recipientNormalized,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + voiceTtlMs()).toISOString(),
      sizeBytes: size,
      mime,
      status: "pending", // pending -> delivered -> played | cancelled | expired
      deliveredAt: null, playedAt: null, cancelledAt: null, expiredAt: null,
      file,
    });
    // Nome passa a ser conhecido: dá para enviar de novo com ele offline.
    store.upsertKnownName(recipientName, recipientNormalized, null);
    const summary = messageSummary(message);
    // Destinatário online (mesmo nome): avisa na hora para tocar sozinho.
    const onlineTargets = [...presence]
      .filter(([, p]) => p.role === "collaborator" &&
        normalizeName(p.name) === recipientNormalized)
      .map(([uid]) => uid);
    if (onlineTargets.length)
      pushEvent("voice-message-pending", { message: summary }, { to: onlineTargets });
    pushMessageStatus(message);
    return send(res, 201, { message: summary });
  }

  // Nomes conhecidos (para a central escolher destinatário offline).
  if (route === "GET /api/v1/known-names") {
    if (myRole !== "operator")
      return fail(res, 403, "operator_only", "nomes conhecidos somente para o operador da central");
    const onlineNormalized = new Set([...presence.values()]
      .filter((p) => p.role === "collaborator").map((p) => normalizeName(p.name)));
    return send(res, 200, { names: store.listKnownNames().map((k) => ({
      name: k.name, lastSeen: k.lastSeen, online: onlineNormalized.has(k.normalized),
    })) });
  }

  // Pendentes do próprio usuário (destinatário), mais antigas primeiro.
  if (route === "GET /api/v1/messages/pending")
    return send(res, 200, {
      messages: pendingMessagesFor(normalizeName(presence.get(me).name)),
    });

  // Status geral para a central (pendente/entregue/ouvida/expirada/cancelada).
  if (route === "GET /api/v1/messages") {
    if (myRole !== "operator")
      return fail(res, 403, "operator_only", "status geral somente para o operador da central");
    sweepMessages();
    const status = url.searchParams.get("status");
    const limit = Math.min(Number(url.searchParams.get("limit") || 100), 500);
    const messages = store.listMessages()
      .filter((m) => !status || m.status === status)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit).map(messageSummary);
    return send(res, 200, { messages });
  }

  const msgMatch = url.pathname.match(
    /^\/api\/v1\/messages\/([^/]+)(?:\/(audio|delivered|played|cancel))?$/);
  if (msgMatch && (req.method === "GET" || req.method === "POST")) {
    sweepMessages();
    const message = store.getMessage(msgMatch[1]);
    if (!message) return fail(res, 404, "message_not_found", "mensagem não encontrada");
    const action = msgMatch[2] || null;
    const isRecipient =
      normalizeName(presence.get(me).name) === message.recipientNormalized;

    // Status de uma mensagem: central ou o próprio destinatário.
    if (!action && req.method === "GET") {
      if (myRole !== "operator" && !isRecipient)
        return fail(res, 403, "not_recipient", "mensagem de outro destinatário");
      return send(res, 200, { message: messageSummary(message) });
    }

    // Baixar/ouvir o áudio: somente o destinatário. Baixar marca delivered.
    if (action === "audio" && req.method === "GET") {
      if (!isRecipient)
        return fail(res, 403, "not_recipient", "só o destinatário baixa o áudio");
      if (message.status === "expired")
        return fail(res, 410, "message_expired", "mensagem expirada antes de ser ouvida");
      if (message.status === "played" || message.status === "cancelled" || !message.file)
        return fail(res, 410, "message_unavailable", "áudio não está mais disponível");
      const full = messageFilePath(message);
      if (!full || !fs.existsSync(full))
        return fail(res, 410, "message_unavailable", "áudio não está mais disponível");
      let current = message;
      if (message.status === "pending") {
        current = store.updateMessage(message.id,
          { status: "delivered", deliveredAt: new Date().toISOString() }) || message;
        pushMessageStatus(current);
      }
      const audio = fs.readFileSync(full);
      res.writeHead(200, {
        "Content-Type": message.mime,
        "Content-Length": audio.length,
        "Cache-Control": "no-store",
        "Access-Control-Allow-Origin": "*",
      });
      return res.end(audio);
    }

    // Confirmações do destinatário: delivered (baixou/começou) e
    // played (terminou de ouvir; o áudio é apagado do servidor).
    if ((action === "delivered" || action === "played") && req.method === "POST") {
      if (!isRecipient)
        return fail(res, 403, "not_recipient", "só o destinatário confirma a mensagem");
      if (message.status === "expired")
        return fail(res, 410, "message_expired", "mensagem expirada antes de ser ouvida");
      if (message.status === "cancelled")
        return fail(res, 410, "message_unavailable", "mensagem cancelada pela central");
      let current = message;
      if (action === "delivered" && message.status === "pending")
        current = store.updateMessage(message.id,
          { status: "delivered", deliveredAt: new Date().toISOString() }) || message;
      if (action === "played" && message.status !== "played") {
        deleteMessageAudio(message);
        current = store.updateMessage(message.id, {
          status: "played",
          deliveredAt: message.deliveredAt || new Date().toISOString(),
          playedAt: new Date().toISOString(),
          file: null,
        }) || message;
      }
      pushMessageStatus(current);
      return send(res, 200, { ok: true, message: messageSummary(current) });
    }

    // Cancelar: somente a central, somente enquanto pendente.
    if (action === "cancel" && req.method === "POST") {
      if (myRole !== "operator")
        return fail(res, 403, "operator_only", "somente o operador da central cancela mensagem");
      if (message.status !== "pending")
        return fail(res, 409, "not_pending",
          `só dá para cancelar mensagem pendente (atual: ${message.status})`);
      deleteMessageAudio(message);
      const current = store.updateMessage(message.id, {
        status: "cancelled", cancelledAt: new Date().toISOString(), file: null,
      }) || message;
      pushMessageStatus(current);
      return send(res, 200, { ok: true, message: messageSummary(current) });
    }
    return fail(res, 404, "not_found", "rota não encontrada");
  }

  // ----- Auditoria de transmissões (somente operador) -----
  // GET /api/v1/audit?from=<ISO>&to=<ISO>&person=<nome|id>&limit=N
  //   &format=json|csv — quem falou, quando, escopo/par, duração,
  //   ouvintes e resultado. Sem áudio (gravação é outro endpoint).
  if (route === "GET /api/v1/audit") {
    if (myRole !== "operator")
      return fail(res, 403, "operator_only", "auditoria somente para o operador da central");
    const format = url.searchParams.get("format") || "json";
    if (!["json", "csv"].includes(format))
      return fail(res, 400, "invalid_format", "format deve ser json ou csv");
    const { total, transmissions } = audit.listAudit({
      from: url.searchParams.get("from"),
      to: url.searchParams.get("to"),
      person: url.searchParams.get("person"),
      limit: url.searchParams.get("limit"),
    });
    if (format === "csv") {
      res.writeHead(200, {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": 'attachment; filename="sentinela-auditoria.csv"',
        "Cache-Control": "no-store",
        "Access-Control-Allow-Origin": "*",
      });
      return res.end("\uFEFF" + audit.auditToCsv(transmissions)); // BOM p/ Excel
    }
    return send(res, 200, { total, recordingEnabled: audit.recordingEnabled(), transmissions });
  }

  // Download da gravação de uma transmissão (só operador, só se
  // RECORD_AUDIO=1 estava ligado e a retenção não apagou o arquivo).
  const auditAudioMatch = url.pathname.match(/^\/api\/v1\/audit\/([^/]+)\/audio$/);
  if (req.method === "GET" && auditAudioMatch) {
    if (myRole !== "operator")
      return fail(res, 403, "operator_only", "gravação somente para o operador da central");
    const entry = audit.getAudit(auditAudioMatch[1]);
    if (!entry) return fail(res, 404, "audit_not_found", "transmissão não encontrada na auditoria");
    if (!entry.recording)
      return fail(res, 404, "recording_unavailable",
        "esta transmissão não foi gravada (RECORD_AUDIO desligado na época)");
    const full = audit.recordingPath(entry.id);
    if (!fs.existsSync(full))
      return fail(res, 404, "recording_unavailable",
        "gravação apagada pela retenção ou indisponível");
    const audio = fs.readFileSync(full);
    res.writeHead(200, {
      "Content-Type": "audio/wav",
      "Content-Length": audio.length,
      "Content-Disposition": `attachment; filename="transmissao-${entry.id}.wav"`,
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
    });
    return res.end(audio);
  }

  // Apertar / soltar o botão de falar. Se estiver em chamada privada,
  // o mesmo botão responde dentro do privado (floor da chamada);
  // senão, é o floor do canal geral, como antes.
  if (route === "POST /api/v1/ptt/start" || route === "POST /api/v1/ptt/stop") {
    const call = currentCallOf(me);
    if (call) {
      if (route === "POST /api/v1/ptt/start") {
        const granted = grantPrivateFloor(call, me);
        return send(res, 200, { granted, scope: "private", callId: call.id, speaker: call.speaker });
      }
      releasePrivateFloor(call, me);
      return send(res, 200, { granted: false, scope: "private", callId: call.id, speaker: call.speaker });
    }
    if (route === "POST /api/v1/ptt/start") {
      if (speaker && speaker !== me)
        return send(res, 200, { granted: false, scope: "general", speaker });
      speaker = me;
      pushEvent("floor", { speaker });
      pushStatus(me);
      return send(res, 200, { granted: true, scope: "general", speaker });
    }
    if (speaker === me) {
      speaker = null;
      relay.endTransmission(me, "floor-released");
      pushEvent("floor", { speaker: null });
      pushStatus(me);
    }
    return send(res, 200, { granted: false, scope: "general", speaker });
  }

  return fail(res, 404, "not_found", "rota não encontrada");
});

// Canal de áudio: upgrade WebSocket em GET /api/v1/audio (WSS quando
// atrás de HTTPS, ex.: Render). Autenticação é a primeira mensagem
// do canal — token em URL é recusado de propósito.
server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url, "http://localhost");
  if (url.pathname !== "/api/v1/audio" || url.searchParams.has("token")) {
    socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  const accepted = relay.accept();
  const conn = handleUpgrade(req, socket, head, accepted.callbacks);
  if (conn) accepted.attach(conn);
});

if (require.main === module) {
  server.listen(PORT, "0.0.0.0", () => {
    console.log(`Sentinela PTT (API v1) rodando na porta ${PORT}`);
    console.log(`Neste computador: http://localhost:${PORT}`);
    for (const nets of Object.values(os.networkInterfaces()))
      for (const net of nets || [])
        if (net.family === "IPv4" && !net.internal) console.log(`Na rede local:    http://${net.address}:${PORT}`);
    if (!process.env.OPERATOR_PASSWORD)
      console.log("Aviso: OPERATOR_PASSWORD não definida — papel de operador (central) indisponível.");
    if (audit.recordingEnabled())
      console.log("Aviso: RECORD_AUDIO=1 — transmissões estão sendo GRAVADAS em data/recordings/ " +
        `(retenção de ${audit.recordingRetentionDays()} dias). Veja o aviso legal no README.`);
  });
}
module.exports = server;
