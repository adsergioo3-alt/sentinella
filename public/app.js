// Cliente de referência Sentinela PTT: WebRTC (áudio direto entre
// navegadores) + sinalização pelo servidor, usando só as APIs /api/v1.
//
// Chamada privada central -> colaborador:
// - o colaborador NÃO interage para ouvir: bipe curto + áudio abre
//   automaticamente, microfone mudo por padrão;
// - o botão PTT grande serve só para responder enquanto pressionado;
// - enquanto em privado, o áudio do canal geral é cortado nos dois
//   lados (clone do microfone fechado para terceiros + áudios gerais
//   mudos).
const $ = (id) => document.getElementById(id);
let me = null;            // { userId, name, role, token }
let localStream = null;   // microfone (começa mudo)
const peers = new Map();  // userId -> RTCPeerConnection
const peerTracks = new Map(); // userId -> clone da track do mic (um por peer)
const users = new Map();  // userId -> { id, name, role, status }
let speaker = null;       // quem transmite no canal geral
let privateCall = null;   // chamada privada atual (resumo do servidor)
let privateSpeaker = null;
let iceServers = [];
let config = {};
let lastSeq = 0;                 // último evento SSE aplicado (dedupe do replay)
const pendingIce = new Map();    // userId -> candidatos ICE aguardando descrição remota
const makingOffer = new Set();   // userIds com offer em andamento (anti-glare)

// ----- logs de diagnóstico (modal 📋 Logs) -----
// Buffer circular em memória (últimas 300 entradas) para acompanhar a
// sessão e diagnosticar falhas (ex.: áudio não sai). NUNCA registra
// PIN, senha da central, token de sessão ou conteúdo de mensagens;
// IPs e identificadores longos são mascarados antes de entrar.
const LOG_MAX = 300;
const logEntries = [];
function sanitizeLog(value) {
  return String(value ?? "")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer ***")
    .replace(/([?&](?:token|pin|password|senha)=)[^&\s]+/gi, "$1***")
    .replace(/\b(pin|password|senha|token)\b\s*[:=]\s*[^\s&]+/gi, "$1=***")
    .replace(/\b(\d{1,3}\.\d{1,3})\.\d{1,3}\.\d{1,3}\b/g, "$1.*.*")
    .replace(/\b[0-9a-f]{8}-[0-9a-f-]{27,}\b/gi, (m) => m.slice(0, 8) + "…")
    .replace(/\b[A-Za-z0-9+/=_-]{40,}\b/g, (m) => m.slice(0, 6) + "…");
}
function logMsg(level, message) {
  const now = new Date();
  const time = now.toLocaleTimeString("pt-BR", { hour12: false }) +
    "." + String(now.getMilliseconds()).padStart(3, "0");
  logEntries.push(`[${time}] [${level}] ${sanitizeLog(message)}`);
  while (logEntries.length > LOG_MAX) logEntries.shift();
  if (!$("logsOverlay").hidden) renderLogs();
}
const logInfo = (m) => logMsg("info", m);
const logWarn = (m) => logMsg("aviso", m);
const logError = (m) => logMsg("erro", m);
function shortId(id) { return String(id || "?").slice(0, 6); }
function peerLabel(id) {
  // Nome + id curto da sessão: duas sessões podem ter o mesmo nome
  // (ex.: central no PTTZap e web aberta) e o log precisa diferenciar.
  const u = users.get(id);
  return u ? `${u.name} [${shortId(id)}]` : `par [${shortId(id)}]`;
}
function renderLogs() {
  const view = $("logsView");
  view.textContent = logEntries.length ? logEntries.join("\n") : "(sem logs ainda)";
  if ($("logsAutoScroll").checked) view.scrollTop = view.scrollHeight;
}
function openLogs() { $("logsOverlay").hidden = false; renderLogs(); $("logsCloseBtn").focus(); }
function closeLogs() { $("logsOverlay").hidden = true; }
$("logsBtn").onclick = openLogs;
$("logsCloseBtn").onclick = closeLogs;
$("logsOverlay").addEventListener("pointerdown", (e) => {
  if (e.target === $("logsOverlay")) closeLogs(); // clique fora fecha
});
addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !$("logsOverlay").hidden) closeLogs();
});
$("logsClearBtn").onclick = () => { logEntries.length = 0; logInfo("Logs limpos pelo usuário."); renderLogs(); };
$("logsCopyBtn").onclick = async () => {
  const text = logEntries.join("\n");
  try {
    await navigator.clipboard.writeText(text);
    $("logsCopyBtn").textContent = "✅ Copiado";
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text; document.body.appendChild(ta); ta.select();
    try { document.execCommand("copy"); $("logsCopyBtn").textContent = "✅ Copiado"; }
    catch { $("logsCopyBtn").textContent = "❌ Não copiou"; }
    ta.remove();
  }
  setTimeout(() => { $("logsCopyBtn").textContent = "📋 Copiar"; }, 2000);
};
$("logsDownloadBtn").onclick = () => {
  const blob = new Blob([logEntries.join("\n") + "\n"], { type: "text/plain;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `sentinela-logs-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.txt`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
};
addEventListener("error", (e) => logError(`Erro na página: ${e.message || "desconhecido"}`));
addEventListener("unhandledrejection", (e) =>
  logError(`Erro não tratado: ${e.reason?.message || e.reason || "desconhecido"}`));
logInfo("Página do Sentinela PTT carregada. Aguardando entrada na sala.");

async function apiCall(method, path, options = {}) {
  let r;
  try {
    r = await fetch(path, { method, ...options });
  } catch (err) {
    logError(`API ${method} ${path.split("?")[0]} falhou (rede): ${err.message}`);
    throw err;
  }
  const data = await r.json().catch(() => ({}));
  if (!r.ok || data.error)
    logWarn(`API ${method} ${path.split("?")[0]} -> HTTP ${r.status}` +
      (data.error?.code ? ` (${data.error.code})` : ""));
  return data;
}
async function post(path, body = {}) {
  const headers = { "Content-Type": "application/json" };
  if (me?.token) headers.Authorization = "Bearer " + me.token;
  return apiCall("POST", path, { headers, body: JSON.stringify(body) });
}
async function get(path) {
  return apiCall("GET", path, {
    headers: me?.token ? { Authorization: "Bearer " + me.token } : {},
  });
}

const STATUS_LABEL = { online: "🟢 livre", speaking: "🎙️ falando", private: "🔒 em privado" };

function renderUsers() {
  const ul = $("users");
  ul.innerHTML = "";
  for (const u of users.values()) {
    const li = document.createElement("li");
    const status = u.id === speaker && u.status !== "private" ? "speaking" : u.status;
    if (status === "speaking") li.className = "speaking";
    if (status === "private") li.className = "private";
    const left = document.createElement("span");
    left.textContent = (u.role === "operator" ? "🎧 " : "") +
      (u.id === me.userId ? u.name + " (você)" : u.name);
    const badge = document.createElement("span");
    badge.className = "badge";
    badge.textContent = STATUS_LABEL[status] || status;
    li.append(left, badge);
    // Central: chamada privada (colaborador livre) e mensagem de voz
    // gravada para qualquer colaborador (online ou depois, offline).
    if (me.role === "operator" && u.role === "collaborator" && !privateCall) {
      if (u.status !== "private") {
        const btn = document.createElement("button");
        btn.textContent = "🔒 Privado";
        btn.title = "Falar privado com " + u.name;
        btn.onclick = () => startPrivateCall(u.id);
        li.appendChild(btn);
      }
      const voiceBtn = document.createElement("button");
      voiceBtn.className = "voiceBtn";
      voiceBtn.textContent = "🎙️ Msg";
      voiceBtn.title = "Mensagem de voz para " + u.name;
      voiceBtn.onclick = () => { $("voiceTo").value = u.name; toggleRecording(); };
      li.appendChild(voiceBtn);
    }
    ul.appendChild(li);
  }
}

// Transmitindo = floor concedido E botão segurado. A track original
// do microfone fica sempre enabled; quem abre/fecha o envio é o clone
// dela em cada peer (enabled em applyRouting). NUNCA esvaziar o sender
// antes da offer/answer: m-line negociada sem track nasce sem envio
// (recvonly/inactive) e colocar a track depois, sem renegociar, não
// faz o áudio sair — ninguém ouvia ninguém, com presença e floor OK
// (relato de 2026-12-29). O clone por peer também isola o privado:
// só o clone do par abre, os demais seguem mudos.
let transmitting = false;
function setMic(on) {
  if (on !== transmitting) logInfo(on ? "🎙️ Microfone aberto (transmitindo)." : "🔇 Microfone mudo.");
  transmitting = on;
  if (localStream) localStream.getAudioTracks().forEach((t) => (t.enabled = true));
  $("pttBtn").classList.toggle("transmitting", on);
  $("pttBtn").textContent = on
    ? "🔴 TRANSMITINDO…"
    : privateCall ? "🎙️ SEGURE PARA RESPONDER" : "🎙️ SEGURE PARA FALAR";
  applyRouting();
}

// Bipe curto de alerta (colaborador ouve sem tocar em nada).
let audioCtx = null;
function beep(freqs = [880, 1320]) {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    audioCtx.resume();
    freqs.forEach((f, i) => {
      const o = audioCtx.createOscillator();
      const g = audioCtx.createGain();
      o.frequency.value = f;
      g.gain.setValueAtTime(0.25, audioCtx.currentTime + i * 0.18);
      g.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + i * 0.18 + 0.16);
      o.connect(g).connect(audioCtx.destination);
      o.start(audioCtx.currentTime + i * 0.18);
      o.stop(audioCtx.currentTime + i * 0.18 + 0.17);
    });
  } catch (err) { logWarn(`Bipe de alerta falhou: ${err.message}`); }
  if (navigator.vibrate) navigator.vibrate([200, 100, 200]);
}

function privatePeerId() {
  if (!privateCall) return null;
  return privateCall.operator.id === me.userId ? privateCall.target.id : privateCall.operator.id;
}

// Roteamento do áudio nos dois sentidos:
// - envio: minha voz só sai com o floor (transmitting) e, em privado,
//   só para o par; o clone de cada peer fica sempre no sender (desde
//   a negociação) e só o enabled dele abre/fecha;
// - recepção: em privado só ouço o par; no geral ouço todos.
function applyRouting() {
  const peerId = privatePeerId();
  for (const id of peers.keys()) {
    const allowed = !privateCall || id === peerId;
    const clone = peerTracks.get(id);
    if (clone) clone.enabled = allowed && transmitting;
    const audio = document.getElementById("audio-" + id);
    if (audio) {
      audio.muted = !allowed;
      if (allowed) audio.play().catch(() => {});
    }
  }
}

const iceLocalCount = new Map();  // peerId -> candidatos ICE locais gerados
const iceRemoteCount = new Map(); // peerId -> candidatos ICE recebidos
const iceLocalTypes = new Map();  // peerId -> Set("host/udp", "srflx/udp", "relay/udp"…)
const iceRemoteTypes = new Map();
function noteIceType(map, peerId, kind) {
  if (!map.has(peerId)) map.set(peerId, new Set());
  map.get(peerId).add(kind);
}
// Resumo de diagnóstico se a ligação não fechar: após 6s e 15s da
// criação do peer, registra estados e tipos de candidato dos dois
// lados. Sem candidato relay (TURN) e sem connected, o suspeito é
// NAT/rede fechada entre os aparelhos — o servidor só sinaliza.
function scheduleIceWatchdog(peerId, pc) {
  for (const delay of [6000, 15000]) {
    setTimeout(() => {
      if (peers.get(peerId) !== pc) return; // peer já fechado/trocado
      const ok = ["connected", "completed"].includes(pc.iceConnectionState);
      const types = (m) => [...(m.get(peerId) || [])].join(",") || "nenhum";
      const summary = `WebRTC ${peerLabel(peerId)}: resumo após ${delay / 1000}s — ` +
        `ICE=${pc.iceConnectionState}, conexão=${pc.connectionState}, ` +
        `sinalização=${pc.signalingState}, candidatos locais=${iceLocalCount.get(peerId) || 0} ` +
        `(${types(iceLocalTypes)}), remotos=${iceRemoteCount.get(peerId) || 0} ` +
        `(${types(iceRemoteTypes)}), fila ICE pendente=${(pendingIce.get(peerId) || []).length}.`;
      if (ok) { logInfo(summary + " Ligação de voz fechada ✅"); return; }
      logWarn(summary);
      const hasRelay = [...(iceLocalTypes.get(peerId) || []), ...(iceRemoteTypes.get(peerId) || [])]
        .some((t) => t.startsWith("relay"));
      if (!hasRelay)
        logWarn(`WebRTC ${peerLabel(peerId)}: nenhum candidato relay (TURN) — ` +
          `se os aparelhos estão em redes diferentes, NAT fechado pode impedir o áudio; ` +
          `configurar TURN no servidor é o próximo passo.`);
    }, delay);
  }
}
function iceKind(candidate) {
  const text = typeof candidate === "string" ? candidate : candidate?.candidate || "";
  const type = / typ (\w+)/.exec(text)?.[1] || "?";
  const proto = /\s(udp|tcp)\s/i.exec(text)?.[1]?.toLowerCase() || "?";
  return `${type}/${proto}`;
}
function createPeer(peerId) {
  // Guarda idempotente por userId (sessão): um único RTCPeerConnection
  // por par. Chamadas repetidas (lista inicial + user-joined +
  // ensurePeers) reaproveitam o peer existente, sem offer duplicada.
  const existing = peers.get(peerId);
  if (existing) return existing;
  logInfo(`WebRTC: criando peer com ${peerLabel(peerId)} ` +
    `(ICE servers: ${iceServers.length ? iceServers.map((s) => [].concat(s.urls).join(",")).join(" | ") : "nenhum"}).`);
  const pc = new RTCPeerConnection({ iceServers });
  peers.set(peerId, pc);
  // Clone próprio deste peer, presente no sender desde já (mudo):
  // é isso que faz a m-line nascer sendrecv na offer/answer.
  const clone = localStream.getAudioTracks()[0].clone();
  clone.enabled = false;
  peerTracks.set(peerId, clone);
  pc.addTrack(clone, new MediaStream([clone]));
  for (const tr of pc.getTransceivers()) tr.direction = "sendrecv";
  applyRouting();
  scheduleIceWatchdog(peerId, pc);
  pc.onicecandidate = (e) => {
    if (e.candidate) {
      const n = (iceLocalCount.get(peerId) || 0) + 1;
      iceLocalCount.set(peerId, n);
      noteIceType(iceLocalTypes, peerId, iceKind(e.candidate));
      logInfo(`WebRTC ${peerLabel(peerId)}: candidato ICE local #${n} (${iceKind(e.candidate)}, IP mascarado).`);
      post("/api/v1/signal", { to: peerId, kind: "ice", data: e.candidate });
    } else {
      logInfo(`WebRTC ${peerLabel(peerId)}: coleta ICE local concluída ` +
        `(${iceLocalCount.get(peerId) || 0} candidatos).`);
    }
  };
  pc.onconnectionstatechange = () =>
    logInfo(`WebRTC ${peerLabel(peerId)}: conexão = ${pc.connectionState}.`);
  pc.onsignalingstatechange = () =>
    logInfo(`WebRTC ${peerLabel(peerId)}: sinalização = ${pc.signalingState}.`);
  pc.ontrack = (e) => {
    let audio = document.getElementById("audio-" + peerId);
    if (!audio) {
      audio = document.createElement("audio");
      audio.id = "audio-" + peerId;
      audio.autoplay = true;
      audio.playsInline = true;
      $("audios").appendChild(audio);
    }
    // Cliente nativo pode mandar a track sem stream associado:
    // sem este fallback o elemento fica sem fonte e não toca nada.
    logInfo(`WebRTC ${peerLabel(peerId)}: track remota recebida ` +
      `(${e.track.kind}, muted=${e.track.muted}, stream=${e.streams[0] ? "sim" : "não"}).`);
    e.track.onmute = () => logWarn(`WebRTC ${peerLabel(peerId)}: track remota ficou muda (mute).`);
    e.track.onunmute = () => logInfo(`WebRTC ${peerLabel(peerId)}: track remota voltou (unmute).`);
    audio.srcObject = e.streams[0] || new MediaStream([e.track]);
    // Tocar é obrigatório: sem play() explícito alguns navegadores
    // seguram o áudio remoto mesmo com autoplay. Se bloquear, o
    // próximo toque/clique na tela retoma (ouvir sem interagir é a
    // regra; isto é só a rede de segurança do navegador).
    audio.play()
      .then(() => logInfo(`WebRTC ${peerLabel(peerId)}: áudio remoto tocando.`))
      .catch((err) => {
        logWarn(`WebRTC ${peerLabel(peerId)}: autoplay do áudio remoto bloqueado (${err.name}).`);
        $("status").textContent = "🔇 Toque na tela uma vez para liberar o áudio do rádio.";
        addEventListener("pointerdown", () => audio.play().catch(() => {}), { once: true });
      });
    applyRouting(); // respeita privado já em andamento
  };
  pc.oniceconnectionstatechange = () => {
    const state = pc.iceConnectionState;
    (state === "failed" || state === "disconnected" ? logWarn : logInfo)(
      `WebRTC ${peerLabel(peerId)}: ICE = ${state}.`);
    if (state === "failed")
      logWarn(`WebRTC ${peerLabel(peerId)}: ICE falhou — redes podem exigir TURN ` +
        `(hoje o servidor anuncia: ${iceServers.length ? "STUN/TURN configurado" : "nenhum ICE server"}).`);
    // ICE caiu (troca de rede, NAT): o lado "iniciador" (menor id,
    // determinístico para os dois não brigarem) reinicia o ICE com
    // nova offer; o outro lado só responde.
    if (pc.iceConnectionState === "failed" && me && me.userId < peerId) {
      logInfo(`WebRTC ${peerLabel(peerId)}: reiniciando ICE (nova offer).`);
      sendOffer(peerId, { iceRestart: true })
        .catch((err) => logError(`WebRTC ${peerLabel(peerId)}: ICE restart falhou: ${err.message}`));
    }
  };
  return pc;
}

async function sendOffer(peerId, options = {}) {
  // Offer única por par: se já há offer em andamento para esta sessão
  // (ensurePeers chamado duas vezes), não manda outra.
  if (makingOffer.has(peerId) && !options.iceRestart) {
    logInfo(`WebRTC ${peerLabel(peerId)}: offer já em andamento; duplicada ignorada.`);
    return;
  }
  const pc = peers.get(peerId) || createPeer(peerId);
  makingOffer.add(peerId);
  try {
    const offer = await pc.createOffer(options);
    await pc.setLocalDescription(offer);
    const r = await post("/api/v1/signal", { to: peerId, kind: "offer", data: offer });
    if (r.error) {
      logWarn(`WebRTC ${peerLabel(peerId)}: offer recusada pelo servidor (${r.error.code || "erro"}); peer fechado.`);
      pc.close(); peers.delete(peerId); peerTracks.get(peerId)?.stop(); peerTracks.delete(peerId);
    } else {
      logInfo(`WebRTC ${peerLabel(peerId)}: offer enviada${options.iceRestart ? " (ICE restart)" : ""}.`);
    }
  } finally {
    makingOffer.delete(peerId);
  }
}

async function callPeer(peerId) {
  if (peers.has(peerId)) return;
  // Em privado, sinalização com terceiros é bloqueada pelo servidor;
  // conecta quando a chamada terminar (ensurePeers).
  if (privateCall && peerId !== privatePeerId()) return;
  await sendOffer(peerId);
}

async function flushPendingIce(peerId) {
  const pc = peers.get(peerId);
  const queue = pendingIce.get(peerId) || [];
  pendingIce.delete(peerId);
  if (!pc) return;
  if (queue.length)
    logInfo(`WebRTC ${peerLabel(peerId)}: aplicando ${queue.length} candidato(s) ICE que aguardavam.`);
  for (const candidate of queue)
    try { await pc.addIceCandidate(candidate); }
    catch (err) { logWarn(`WebRTC ${peerLabel(peerId)}: candidato ICE recusado: ${err.message}`); }
}

function ensurePeers() {
  for (const id of users.keys()) if (id !== me.userId) callPeer(id);
}

async function handleSignal({ from, kind, data }) {
  if (privateCall && from !== privatePeerId()) {
    logInfo(`Sinalização ${kind} de ${peerLabel(from)} ignorada (em chamada privada).`);
    return; // nada do geral em privado
  }
  try { await handleSignalInner({ from, kind, data }); }
  catch (err) { logError(`WebRTC ${peerLabel(from)}: erro ao tratar ${kind}: ${err.message}`); }
}
async function handleSignalInner({ from, kind, data }) {
  let pc = peers.get(from);
  if (kind === "offer") {
    logInfo(`WebRTC ${peerLabel(from)}: offer recebida.`);
    if (!pc) pc = createPeer(from);
    // Glare: os dois ofereceram ao mesmo tempo. O lado "educado"
    // (menor id) desfaz a própria offer e aceita a do outro; o outro
    // ignora a offer recebida e espera a answer da sua.
    const collision = makingOffer.has(from) || pc.signalingState !== "stable";
    if (collision && me.userId > from) {
      logInfo(`WebRTC ${peerLabel(from)}: offer simultânea (glare) ignorada; aguardando answer.`);
      return;
    }
    if (collision) {
      logInfo(`WebRTC ${peerLabel(from)}: offer simultânea (glare); desfazendo a minha (rollback).`);
      await pc.setLocalDescription({ type: "rollback" }).catch(() => {});
    }
    await pc.setRemoteDescription(data);
    await flushPendingIce(from);
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    logInfo(`WebRTC ${peerLabel(from)}: answer enviada.`);
    post("/api/v1/signal", { to: from, kind: "answer", data: answer });
    applyRouting();
  } else if (kind === "answer" && pc) {
    logInfo(`WebRTC ${peerLabel(from)}: answer recebida.`);
    if (pc.signalingState === "have-local-offer") {
      await pc.setRemoteDescription(data);
      await flushPendingIce(from);
      applyRouting();
    }
  } else if (kind === "ice") {
    const n = (iceRemoteCount.get(from) || 0) + 1;
    iceRemoteCount.set(from, n);
    noteIceType(iceRemoteTypes, from, iceKind(data));
    logInfo(`WebRTC ${peerLabel(from)}: candidato ICE recebido #${n} (${iceKind(data)}, IP mascarado)` +
      `${pc?.remoteDescription ? "." : " — aguardando descrição remota."}`);
    // ICE pode chegar antes da offer/answer (POSTs em paralelo) ou
    // antes de o peer existir: guarda e aplica após a descrição remota,
    // em vez de descartar o candidato.
    if (pc?.remoteDescription) {
      try { await pc.addIceCandidate(data); }
      catch (err) { logWarn(`WebRTC ${peerLabel(from)}: candidato ICE recusado: ${err.message}`); }
    } else {
      if (!pendingIce.has(from)) pendingIce.set(from, []);
      pendingIce.get(from).push(data);
    }
  }
}

// ----- chamada privada -----
function showPrivate(call, incoming) {
  logInfo(`Chamada privada ${incoming ? "recebida" : "iniciada"}: ` +
    `${call.operator.name} (central) ↔ ${call.target.name}. Canal geral cortado.`);
  privateCall = call;
  privateSpeaker = call.speaker || null;
  setMic(false); // microfone mudo por padrão, sempre
  document.body.classList.add("in-private");
  $("privateBox").hidden = false;
  if (me.role === "operator") {
    $("privateText").textContent = `🔒 Chamada privada com ${call.target.name}. Segure o botão para falar.`;
    $("status").textContent = "Canal geral cortado enquanto durar o privado.";
  } else {
    $("privateText").textContent = `🔔 ${call.operator.name} (central) chamando — chamada privada. Você já está ouvindo.`;
    $("status").textContent = "Não precisa tocar em nada para ouvir. Segure o botão só se for responder.";
  }
  $("pttHint").textContent = "Segure para responder no privado. Solte para ouvir.";
  setMic(false);
  if (incoming) beep();
  // Garante conexão WebRTC com o par mesmo se ela ainda não existia
  // (ex.: central chamou antes de o peer do canal geral conectar).
  const peerId = privatePeerId();
  if (peerId && !peers.has(peerId)) callPeer(peerId);
  applyRouting();
  renderUsers();
}

function hidePrivate(reason) {
  logInfo(`Chamada privada encerrada (${reason || "normal"}). Voltou ao canal geral.`);
  privateCall = null;
  privateSpeaker = null;
  setMic(false);
  document.body.classList.remove("in-private");
  $("privateBox").hidden = true;
  $("status").textContent = reason === "timeout"
    ? "Chamada privada encerrada por inatividade. Você voltou ao canal geral. 🎧"
    : "Chamada privada encerrada. Você voltou ao canal geral. 🎧";
  $("pttHint").textContent = "Segure o botão (ou a tecla espaço) para transmitir. Solte para ouvir.";
  beep([660]);
  applyRouting();
  ensurePeers(); // conecta com quem entrou durante o privado
  renderUsers();
  playVoiceQueue(); // mensagens aguardando tocam ao voltar ao geral
}

async function startPrivateCall(targetId) {
  logInfo(`Central: chamando ${peerLabel(targetId)} no privado…`);
  const r = await post("/api/v1/calls/private", { targetId });
  if (r.error) { logWarn(`Chamada privada recusada: ${r.error.code || r.error.message}`); return alert(r.error.message); }
  if (!privateCall) showPrivate(r.call, false);
}

$("endCallBtn").onclick = async () => {
  if (privateCall) { logInfo("Encerrando chamada privada pelo botão."); await post(`/api/v1/calls/${privateCall.id}/end`); }
  // O evento private-call-ended confirma e restaura a tela.
};

// ----- mensagem de voz gravada da central -----
// Colaborador: ouve automaticamente em sequência após o bipe, sem
// tocar em nada. Se o navegador bloquear o autoplay, aparece um único
// botão grande de ouvir (no Android isso será automático de verdade).
const voiceQueue = [];   // mensagens aguardando reprodução
const voiceSeen = new Set();
let voicePlaying = false;

function enqueueVoiceMessages(messages) {
  for (const m of messages || []) {
    if (voiceSeen.has(m.id)) continue;
    voiceSeen.add(m.id);
    voiceQueue.push(m);
    logInfo(`Mensagem de voz da central (${m.sender?.name || "central"}) na fila para ouvir.`);
  }
  if (voiceQueue.length) playVoiceQueue();
}

async function playVoiceQueue() {
  if (voicePlaying || privateCall || !voiceQueue.length) return;
  voicePlaying = true;
  const message = voiceQueue[0];
  $("voiceBox").hidden = false;
  $("playVoiceBtn").hidden = true;
  $("voiceText").textContent =
    `🔔 Mensagem de voz da central (${message.sender.name}) — ouvindo automaticamente…`;
  beep();
  try {
    const r = await fetch(`/api/v1/messages/${message.id}/audio`, {
      headers: { Authorization: "Bearer " + me.token },
    });
    if (!r.ok) throw new Error((await r.json()).error?.message || "áudio indisponível");
    await post(`/api/v1/messages/${message.id}/delivered`);
    const url = URL.createObjectURL(await r.blob());
    const audio = new Audio(url);
    await audio.play(); // pode ser bloqueado pelo navegador (autoplay)
    await new Promise((resolve) => { audio.onended = resolve; audio.onerror = resolve; });
    URL.revokeObjectURL(url);
    await post(`/api/v1/messages/${message.id}/played`);
    logInfo("Mensagem de voz da central ouvida até o fim.");
    voiceQueue.shift();
    voicePlaying = false;
    if (voiceQueue.length) return playVoiceQueue();
    $("voiceText").textContent = "✅ Mensagem da central ouvida.";
    setTimeout(() => { if (!voiceQueue.length) $("voiceBox").hidden = true; }, 4000);
  } catch (err) {
    voicePlaying = false;
    if (err?.name === "NotAllowedError") {
      logWarn("Mensagem de voz: autoplay bloqueado pelo navegador; aguardando toque.");
      // Autoplay bloqueado: um toque só e a fila toca inteira.
      $("voiceText").textContent =
        `🔔 ${voiceQueue.length} mensagem(ns) de voz da central aguardando.`;
      $("playVoiceBtn").hidden = false;
    } else {
      logWarn(`Mensagem de voz indisponível: ${err.message}`);
      voiceQueue.shift(); // expirada/cancelada/indisponível: segue a fila
      $("voiceText").textContent = "Mensagem da central indisponível (expirou ou foi cancelada).";
      if (voiceQueue.length) playVoiceQueue();
      else setTimeout(() => { $("voiceBox").hidden = true; }, 4000);
    }
  }
}
$("playVoiceBtn").onclick = () => { beep([440]); playVoiceQueue(); };

// Central: gravar (até 60s) e enviar para um nome, online ou offline.
let recorder = null, recordChunks = [], recordTimer = null, recordStartedAt = 0;
let recordCancelled = false;

function pickRecorderMime() {
  if (!window.MediaRecorder) return null;
  for (const mime of ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"])
    if (MediaRecorder.isTypeSupported(mime)) return mime;
  return ""; // deixa o navegador escolher
}

async function toggleRecording() {
  if (recorder?.state === "recording") return recorder.stop(); // para e envia
  const to = $("voiceTo").value.trim();
  if (!to) return alert("Informe o nome do colaborador (pode estar offline).");
  if (!window.MediaRecorder || !localStream)
    return alert("Este navegador não suporta gravação de áudio (MediaRecorder). Use Chrome/Edge/Firefox atual, em localhost ou HTTPS.");
  const mime = pickRecorderMime();
  // Clone da track: grava sem abrir o microfone para a sala (os clones
  // dos peers continuam fechados; ninguém ouve a gravação ao vivo).
  const track = localStream.getAudioTracks()[0].clone();
  track.enabled = true;
  recorder = new MediaRecorder(new MediaStream([track]), mime ? { mimeType: mime } : undefined);
  recordChunks = [];
  recordCancelled = false;
  recorder.ondataavailable = (e) => { if (e.data.size) recordChunks.push(e.data); };
  recorder.onstop = async () => {
    clearInterval(recordTimer);
    track.stop();
    $("recordBtn").classList.remove("recording");
    $("recordBtn").textContent = "⏺️ Gravar mensagem";
    $("cancelRecordBtn").hidden = true;
    if (recordCancelled) { logInfo("Gravação de mensagem de voz cancelada."); $("recordStatus").textContent = "Gravação cancelada."; return; }
    const blob = new Blob(recordChunks, { type: recorder.mimeType || "audio/webm" });
    $("recordStatus").textContent = `Enviando para ${to}…`;
    const r = await fetch(`/api/v1/messages?to=${encodeURIComponent(to)}`, {
      method: "POST",
      headers: { "Content-Type": blob.type, Authorization: "Bearer " + me.token },
      body: blob,
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      logWarn(`Mensagem de voz para ${to}: envio recusado (HTTP ${r.status}` +
        `${data.error?.code ? ", " + data.error.code : ""}).`);
      $("recordStatus").textContent = "❌ " + (data.error?.message || "falha ao enviar");
      return;
    }
    logInfo(`Mensagem de voz enviada para ${to} (${Math.round(blob.size / 1024)} KB).`);
    $("recordStatus").textContent =
      `✅ Mensagem enviada para ${to}. Status: aguardando ouvir.`;
    refreshSentMessages();
    refreshKnownNames();
  };
  recorder.start();
  logInfo(`Gravando mensagem de voz para ${to}…`);
  recordStartedAt = Date.now();
  $("recordBtn").classList.add("recording");
  $("recordBtn").textContent = "⏹️ Parar e enviar";
  $("cancelRecordBtn").hidden = false;
  const maxSec = config.voiceMessage?.maxDurationSec || 60;
  recordTimer = setInterval(() => {
    const sec = Math.floor((Date.now() - recordStartedAt) / 1000);
    $("recordStatus").textContent = `🔴 Gravando para ${to}… ${sec}s (máx. ${maxSec}s)`;
    if (sec >= maxSec && recorder?.state === "recording") recorder.stop();
  }, 250);
  $("recordStatus").textContent = `🔴 Gravando para ${to}… 0s`;
}
$("recordBtn").onclick = toggleRecording;
$("cancelRecordBtn").onclick = () => {
  recordCancelled = true;
  if (recorder?.state === "recording") recorder.stop();
};

const MESSAGE_STATUS_LABEL = {
  pending: "⏳ aguardando ouvir", delivered: "📥 entregue",
  played: "✅ ouvida", expired: "⌛ expirada", cancelled: "🚫 cancelada",
};
async function refreshSentMessages() {
  if (me?.role !== "operator") return;
  const { messages } = await get("/api/v1/messages?limit=30");
  const ul = $("sentMessages");
  ul.innerHTML = "";
  for (const m of messages || []) {
    const li = document.createElement("li");
    const when = new Date(m.createdAt).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
    const text = document.createElement("span");
    text.textContent = `${m.recipient} · ${when} · ${MESSAGE_STATUS_LABEL[m.status] || m.status}`;
    li.appendChild(text);
    if (m.status === "pending") {
      const btn = document.createElement("button");
      btn.textContent = "Cancelar";
      btn.onclick = async () => { await post(`/api/v1/messages/${m.id}/cancel`); refreshSentMessages(); };
      li.appendChild(btn);
    }
    ul.appendChild(li);
  }
  if (!ul.children.length) ul.innerHTML = "<li>Nenhuma mensagem enviada ainda.</li>";
}
async function refreshKnownNames() {
  if (me?.role !== "operator") return;
  const { names } = await get("/api/v1/known-names");
  $("knownNames").innerHTML = (names || [])
    .map((n) => `<option value="${n.name.replace(/"/g, "&quot;")}">`).join("");
}

// ----- entrada -----
function selectedRole() {
  return document.querySelector('input[name="role"]:checked').value;
}
function refreshJoinForm() {
  const role = selectedRole();
  $("operatorPassword").hidden = role !== "operator";
  $("pin").hidden = !(role === "collaborator" && config.pinRequired);
}
document.querySelectorAll('input[name="role"]').forEach((r) => (r.onchange = refreshJoinForm));

function showVersion(v) {
  const label = v ? `v${v}` : "v?";
  $("versionBadge").textContent = label;
  $("versionFooter").textContent = `Sentinela PTT ${label}`;
  document.title = `Sentinela PTT ${label} — Sala Geral`;
}
async function loadConfig() {
  const c = await (await fetch("/api/v1/config")).json();
  logInfo(`Config do servidor: versão ${c.version}, PIN ${c.pinRequired ? "exigido" : "não exigido"}, ` +
    `central ${c.operatorAvailable ? "disponível" : "indisponível"}, ` +
    `ICE servers: ${(c.iceServers || []).map((s) => [].concat(s.urls).join(",")).join(" | ") || "nenhum"}.`);
  config = c;
  showVersion(c.version);
  iceServers = c.iceServers || [];
  if (!c.operatorAvailable) {
    document.querySelector('input[name="role"][value="operator"]').disabled = true;
    $("operatorNote").hidden = false;
  }
  refreshJoinForm();
  return c;
}
// Entrar só depois do /config: sem ele não há STUN e a voz não
// atravessa redes diferentes.
const configReady = loadConfig().catch((err) => {
  logError(`Falha ao carregar /api/v1/config: ${err.message}`);
  showVersion(null); return null;
});

$("joinBtn").onclick = async () => {
  const name = $("name").value.trim();
  if (!name) return alert("Digite seu nome.");
  const role = selectedRole();
  if (!(await configReady)) await loadConfig().catch(() => {});
  logInfo(`Entrando na sala como ${name} (${role === "operator" ? "central" : "colaborador"})…`);
  try {
    localStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    const track = localStream.getAudioTracks()[0];
    logInfo(`Microfone liberado (track ${track?.readyState}, muted=${track?.muted}).`);
  } catch (err) {
    logError(`getUserMedia falhou (${err.name}): microfone negado ou página sem HTTPS/localhost.`);
    return alert("Não consegui acessar o microfone. Use localhost ou HTTPS e permita o microfone.");
  }
  setMic(false);
  beep([440]); // desbloqueia o áudio do navegador já no clique de entrar

  const joined = await post("/api/v1/join", {
    name, role,
    pin: $("pin").value.trim(),
    password: $("operatorPassword").value,
  });
  if (joined.error) {
    logWarn(`Entrada recusada pelo servidor (${joined.error.code || "erro"}).`);
    return alert(joined.error.message);
  }
  me = { userId: joined.user.id, name: joined.user.name, role: joined.user.role, token: joined.token };
  logInfo(`Entrou na sala ${joined.room.name} como ${me.name} ` +
    `(${me.role === "operator" ? "central" : "colaborador"}); ` +
    `${joined.peers.length} pessoa(s) já na sala.`);
  $("room").textContent = joined.room.name + (me.role === "operator" ? " — central 🎧" : "");
  users.set(me.userId, joined.user);
  for (const p of joined.peers) users.set(p.id, p);
  logInfo(`Sessões na sala: eu [${shortId(me.userId)}]` +
    (joined.peers.length
      ? "; " + joined.peers.map((p) => `${p.name} [${shortId(p.id)}] (${p.role === "operator" ? "central" : "colaborador"})`).join("; ")
      : " (sozinho)") + ".");
  speaker = joined.speaker;

  // cursor do join: o servidor reentrega o que aconteceu entre o join
  // e a abertura do SSE (answer/ICE inclusos); nas reconexões o
  // EventSource manda Last-Event-ID sozinho.
  lastSeq = joined.cursor || 0;
  const events = new EventSource(`/api/v1/events?token=${me.token}&cursor=${lastSeq}`);
  let sseOpenedOnce = false;
  events.onopen = () => {
    logInfo(sseOpenedOnce ? "SSE reconectado (eventos retomados)." : "SSE conectado (eventos ao vivo).");
    sseOpenedOnce = true;
  };
  events.onerror = () =>
    logWarn("SSE caiu ou falhou; o navegador tenta reconectar sozinho.");
  events.onmessage = async (e) => {
    const ev = JSON.parse(e.data);
    if (ev.type !== "connected") {
      if (ev.seq && ev.seq <= lastSeq) return; // replay duplicado
      if (ev.seq) lastSeq = ev.seq;
    }
    if (ev.type === "user-joined") {
      users.set(ev.user.id, ev.user);
      logInfo(`Presença: ${ev.user.name} entrou na sala.`);
      renderUsers();
    }
    if (ev.type === "user-status") {
      const before = users.get(ev.user.id)?.status;
      users.set(ev.user.id, ev.user);
      if (before !== ev.user.status)
        logInfo(`Presença: ${ev.user.name} agora está ${STATUS_LABEL[ev.user.status] || ev.user.status}.`);
      renderUsers();
    }
    if (ev.type === "user-left") {
      logInfo(`Presença: ${peerLabel(ev.userId)} saiu da sala; peer fechado.`);
      users.delete(ev.userId);
      peers.get(ev.userId)?.close(); peers.delete(ev.userId);
      iceLocalCount.delete(ev.userId); iceRemoteCount.delete(ev.userId);
      iceLocalTypes.delete(ev.userId); iceRemoteTypes.delete(ev.userId);
      pendingIce.delete(ev.userId); makingOffer.delete(ev.userId);
      peerTracks.get(ev.userId)?.stop(); peerTracks.delete(ev.userId);
      document.getElementById("audio-" + ev.userId)?.remove();
      renderUsers();
    }
    if (ev.type === "floor") {
      speaker = ev.speaker;
      logInfo(speaker ? `Floor geral: ${peerLabel(speaker)} está falando.` : "Floor geral livre.");
      if (!privateCall && speaker !== me.userId) setMic(false);
      renderUsers();
    }
    if (ev.type === "signal") handleSignal(ev);
    if (ev.type === "private-call-incoming") {
      // Ouvir é automático: bipe, áudio aberto, mic mudo. Só confirma entrega.
      showPrivate(ev.call, true);
      post(`/api/v1/calls/${ev.call.id}/delivered`);
      ensurePeers();
    }
    if (ev.type === "private-call-started" && !privateCall) showPrivate(ev.call, false);
    if (ev.type === "private-call-delivered") {
      logInfo(`Chamada privada entregue para ${ev.call.target.name}.`);
      $("status").textContent = `✅ ${ev.call.target.name} recebeu a chamada. Segure o botão para falar.`;
    }
    if (ev.type === "private-floor") {
      privateSpeaker = ev.speaker;
      logInfo(privateSpeaker ? `Floor privado: ${peerLabel(privateSpeaker)} está falando.` : "Floor privado livre.");
      if (privateSpeaker !== me.userId) setMic(false);
    }
    if (ev.type === "private-call-ended" && privateCall?.id === ev.call.id)
      hidePrivate(ev.reason);
    // Mensagem de voz da central: toca sozinha, sem interação.
    if (ev.type === "voice-message-pending") enqueueVoiceMessages([ev.message]);
    if (ev.type === "voice-messages-pending") enqueueVoiceMessages(ev.messages);
    if (ev.type === "connected") {
      logInfo("Servidor confirmou a conexão de eventos (connected).");
      enqueueVoiceMessages(ev.pendingMessages);
    }
    if (ev.type === "voice-message-status") {
      logInfo(`Mensagem de voz enviada: status = ${ev.message?.status || "atualizado"}.`);
      refreshSentMessages();
    }
  };

  // Quem entra chama quem já estava na sala
  ensurePeers();

  document.body.classList.toggle("operator", me.role === "operator");
  $("joinBox").hidden = true;
  $("radioBox").hidden = false;
  $("status").textContent = me.role === "operator"
    ? "Você é a central 🎧 — Privado ou Msg em cada colaborador."
    : "Você está na sala. Se a central chamar ou mandar mensagem, você ouve automaticamente. 🎧";
  $("pttBtn").disabled = false;
  renderUsers();
  if (me.role === "operator") {
    $("operatorBox").hidden = false;
    refreshSentMessages();
    refreshKnownNames();
  } else {
    enqueueVoiceMessages(joined.pendingMessages); // ouve ao entrar, sem tocar
  }
};

// ----- PTT (geral ou resposta no privado: mesmo botão) -----
let pttHeld = false; // botão fisicamente segurado agora
async function startTalk() {
  if (!me) return;
  if (privateCall ? privateSpeaker === me.userId : speaker === me.userId) return;
  const track = localStream?.getAudioTracks()[0];
  if (track && (track.muted || track.readyState !== "live")) {
    logWarn(`PTT: microfone mudo/desconectado (muted=${track.muted}, estado=${track.readyState}).`);
    $("status").textContent = "⚠️ Microfone mudo ou desconectado neste aparelho — verifique a permissão do navegador.";
  }
  logInfo(`PTT: pedindo floor (${privateCall ? "privado" : "geral"})…`);
  const r = await post("/api/v1/ptt/start");
  if (r.granted) {
    logInfo(`PTT: floor concedido (${r.scope || (privateCall ? "private" : "general")}).`);
    if (r.scope === "private") privateSpeaker = me.userId; else speaker = me.userId;
    // Soltou o botão antes de o servidor conceder: não transmite.
    if (!pttHeld) return stopTalk();
    setMic(true);
    renderUsers();
  } else {
    logWarn("PTT: floor negado (canal ocupado).");
    $("status").textContent = privateCall
      ? "A central está falando — aguarde para responder."
      : "Canal ocupado — aguarde sua vez.";
  }
}

async function stopTalk() {
  if (!me) return;
  const talking = privateCall ? privateSpeaker === me.userId : speaker === me.userId;
  if (!talking) { setMic(false); return; }
  setMic(false);
  if (privateCall) privateSpeaker = null; else speaker = null;
  logInfo("PTT: soltou o botão, liberando o floor.");
  await post("/api/v1/ptt/stop");
  renderUsers();
}

const btn = $("pttBtn");
btn.addEventListener("pointerdown", (e) => {
  e.preventDefault();
  // Captura o ponteiro: segurar no celular não vira rolagem nem
  // pointercancel no meio da fala (com touch-action:none no CSS).
  try { btn.setPointerCapture(e.pointerId); } catch {}
  pttHeld = true;
  startTalk();
});
const releaseBtn = () => { pttHeld = false; stopTalk(); };
btn.addEventListener("pointerup", releaseBtn);
btn.addEventListener("pointercancel", releaseBtn);
btn.addEventListener("contextmenu", (e) => e.preventDefault());
addEventListener("keydown", (e) => {
  if (e.code === "Space" && !e.repeat && me && $("logsOverlay").hidden) {
    e.preventDefault(); pttHeld = true; startTalk();
  }
});
addEventListener("keyup", (e) => { if (e.code === "Space") releaseBtn(); });
