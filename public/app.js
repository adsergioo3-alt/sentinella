// Cliente de referência Sentinela PTT: WebRTC (áudio direto entre
// navegadores) + sinalização pelo servidor, usando só as APIs /api/v1.
//
// Chamada privada central -> colaborador:
// - o colaborador NÃO interage para ouvir: bipe curto + áudio abre
//   automaticamente, microfone mudo por padrão;
// - o botão PTT grande serve só para responder enquanto pressionado;
// - enquanto em privado, o áudio do canal geral é cortado nos dois
//   lados (sender sem track para terceiros + áudios gerais mudos).
const $ = (id) => document.getElementById(id);
let me = null;            // { userId, name, role, token }
let localStream = null;   // microfone (começa mudo)
const peers = new Map();  // userId -> RTCPeerConnection
const users = new Map();  // userId -> { id, name, role, status }
let speaker = null;       // quem transmite no canal geral
let privateCall = null;   // chamada privada atual (resumo do servidor)
let privateSpeaker = null;
let iceServers = [];
let config = {};

async function post(path, body = {}) {
  const headers = { "Content-Type": "application/json" };
  if (me?.token) headers.Authorization = "Bearer " + me.token;
  const r = await fetch(path, { method: "POST", headers, body: JSON.stringify(body) });
  return r.json();
}
async function get(path) {
  const r = await fetch(path, {
    headers: me?.token ? { Authorization: "Bearer " + me.token } : {},
  });
  return r.json();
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
        btn.textContent = "🔒 Falar privado";
        btn.onclick = () => startPrivateCall(u.id);
        li.appendChild(btn);
      }
      const voiceBtn = document.createElement("button");
      voiceBtn.className = "voiceBtn";
      voiceBtn.textContent = "🎙️ Mensagem";
      voiceBtn.onclick = () => { $("voiceTo").value = u.name; toggleRecording(); };
      li.appendChild(voiceBtn);
    }
    ul.appendChild(li);
  }
}

function setMic(on) {
  if (localStream) localStream.getAudioTracks().forEach((t) => (t.enabled = on));
  $("pttBtn").classList.toggle("transmitting", on);
  $("pttBtn").textContent = on
    ? "🔴 TRANSMITINDO…"
    : privateCall ? "🎙️ SEGURE PARA RESPONDER" : "🎙️ SEGURE PARA FALAR";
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
  } catch {}
  if (navigator.vibrate) navigator.vibrate([200, 100, 200]);
}

function privatePeerId() {
  if (!privateCall) return null;
  return privateCall.operator.id === me.userId ? privateCall.target.id : privateCall.operator.id;
}

// Corta o canal geral durante o privado: minha voz só vai para o par
// (sender sem track para os demais) e só ouço o par.
async function applyRouting() {
  const peerId = privatePeerId();
  const track = localStream?.getAudioTracks()[0] || null;
  for (const [id, pc] of peers) {
    const allowed = !privateCall || id === peerId;
    for (const sender of pc.getSenders())
      if (sender.track === null || sender.track?.kind === "audio")
        try { await sender.replaceTrack(allowed ? track : null); } catch {}
    const audio = document.getElementById("audio-" + id);
    if (audio) {
      audio.muted = !allowed;
      if (allowed) audio.play().catch(() => {});
    }
  }
}

function createPeer(peerId) {
  const pc = new RTCPeerConnection({ iceServers });
  peers.set(peerId, pc);
  localStream.getTracks().forEach((t) => pc.addTrack(t, localStream));
  pc.onicecandidate = (e) => {
    if (e.candidate) post("/api/v1/signal", { to: peerId, kind: "ice", data: e.candidate });
  };
  pc.ontrack = (e) => {
    let audio = document.getElementById("audio-" + peerId);
    if (!audio) {
      audio = document.createElement("audio");
      audio.id = "audio-" + peerId;
      audio.autoplay = true;
      $("audios").appendChild(audio);
    }
    audio.srcObject = e.streams[0];
    applyRouting(); // respeita privado já em andamento
  };
  return pc;
}

async function callPeer(peerId) {
  if (peers.has(peerId)) return;
  // Em privado, sinalização com terceiros é bloqueada pelo servidor;
  // conecta quando a chamada terminar (ensurePeers).
  if (privateCall && peerId !== privatePeerId()) return;
  const pc = createPeer(peerId);
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  const r = await post("/api/v1/signal", { to: peerId, kind: "offer", data: offer });
  if (r.error) { pc.close(); peers.delete(peerId); }
}

function ensurePeers() {
  for (const id of users.keys()) if (id !== me.userId) callPeer(id);
}

async function handleSignal({ from, kind, data }) {
  if (privateCall && from !== privatePeerId()) return; // nada do geral em privado
  let pc = peers.get(from);
  if (kind === "offer") {
    if (!pc) pc = createPeer(from);
    await pc.setRemoteDescription(data);
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    post("/api/v1/signal", { to: from, kind: "answer", data: answer });
    applyRouting();
  } else if (kind === "answer" && pc) {
    await pc.setRemoteDescription(data);
  } else if (kind === "ice" && pc) {
    try { await pc.addIceCandidate(data); } catch {}
  }
}

// ----- chamada privada -----
function showPrivate(call, incoming) {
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
  applyRouting();
  renderUsers();
}

function hidePrivate(reason) {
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
  const r = await post("/api/v1/calls/private", { targetId });
  if (r.error) return alert(r.error.message);
  if (!privateCall) showPrivate(r.call, false);
}

$("endCallBtn").onclick = async () => {
  if (privateCall) await post(`/api/v1/calls/${privateCall.id}/end`);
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
    voiceQueue.shift();
    voicePlaying = false;
    if (voiceQueue.length) return playVoiceQueue();
    $("voiceText").textContent = "✅ Mensagem da central ouvida.";
    setTimeout(() => { if (!voiceQueue.length) $("voiceBox").hidden = true; }, 4000);
  } catch (err) {
    voicePlaying = false;
    if (err?.name === "NotAllowedError") {
      // Autoplay bloqueado: um toque só e a fila toca inteira.
      $("voiceText").textContent =
        `🔔 ${voiceQueue.length} mensagem(ns) de voz da central aguardando.`;
      $("playVoiceBtn").hidden = false;
    } else {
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
  // Clone da track: grava sem abrir o microfone para a sala (a track
  // original continua muda; ninguém ouve a gravação ao vivo).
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
    if (recordCancelled) { $("recordStatus").textContent = "Gravação cancelada."; return; }
    const blob = new Blob(recordChunks, { type: recorder.mimeType || "audio/webm" });
    $("recordStatus").textContent = `Enviando para ${to}…`;
    const r = await fetch(`/api/v1/messages?to=${encodeURIComponent(to)}`, {
      method: "POST",
      headers: { "Content-Type": blob.type, Authorization: "Bearer " + me.token },
      body: blob,
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      $("recordStatus").textContent = "❌ " + (data.error?.message || "falha ao enviar");
      return;
    }
    $("recordStatus").textContent =
      `✅ Mensagem enviada para ${to}. Status: aguardando ouvir.`;
    refreshSentMessages();
    refreshKnownNames();
  };
  recorder.start();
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
fetch("/api/v1/config").then((r) => r.json()).then((c) => {
  config = c;
  showVersion(c.version);
  iceServers = c.iceServers || [];
  if (!c.operatorAvailable) {
    document.querySelector('input[name="role"][value="operator"]').disabled = true;
    $("operatorNote").hidden = false;
  }
  refreshJoinForm();
}).catch(() => showVersion(null));

$("joinBtn").onclick = async () => {
  const name = $("name").value.trim();
  if (!name) return alert("Digite seu nome.");
  const role = selectedRole();
  try {
    localStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
  } catch {
    return alert("Não consegui acessar o microfone. Use localhost ou HTTPS e permita o microfone.");
  }
  setMic(false);
  beep([440]); // desbloqueia o áudio do navegador já no clique de entrar

  const joined = await post("/api/v1/join", {
    name, role,
    pin: $("pin").value.trim(),
    password: $("operatorPassword").value,
  });
  if (joined.error) return alert(joined.error.message);
  me = { userId: joined.user.id, name: joined.user.name, role: joined.user.role, token: joined.token };
  $("room").textContent = joined.room.name + (me.role === "operator" ? " — central 🎧" : "");
  users.set(me.userId, joined.user);
  for (const p of joined.peers) users.set(p.id, p);
  speaker = joined.speaker;

  const events = new EventSource(`/api/v1/events?token=${me.token}`);
  events.onmessage = async (e) => {
    const ev = JSON.parse(e.data);
    if (ev.type === "user-joined") { users.set(ev.user.id, ev.user); renderUsers(); }
    if (ev.type === "user-status") { users.set(ev.user.id, ev.user); renderUsers(); }
    if (ev.type === "user-left") {
      users.delete(ev.userId);
      peers.get(ev.userId)?.close(); peers.delete(ev.userId);
      document.getElementById("audio-" + ev.userId)?.remove();
      renderUsers();
    }
    if (ev.type === "floor") {
      speaker = ev.speaker;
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
    if (ev.type === "private-call-delivered")
      $("status").textContent = `✅ ${ev.call.target.name} recebeu a chamada. Segure o botão para falar.`;
    if (ev.type === "private-floor") {
      privateSpeaker = ev.speaker;
      if (privateSpeaker !== me.userId) setMic(false);
    }
    if (ev.type === "private-call-ended" && privateCall?.id === ev.call.id)
      hidePrivate(ev.reason);
    // Mensagem de voz da central: toca sozinha, sem interação.
    if (ev.type === "voice-message-pending") enqueueVoiceMessages([ev.message]);
    if (ev.type === "voice-messages-pending") enqueueVoiceMessages(ev.messages);
    if (ev.type === "connected") enqueueVoiceMessages(ev.pendingMessages);
    if (ev.type === "voice-message-status") refreshSentMessages();
  };

  // Quem entra chama quem já estava na sala
  ensurePeers();

  $("joinBox").hidden = true;
  $("radioBox").hidden = false;
  $("status").textContent = me.role === "operator"
    ? "Você é a central. Use “Falar privado” ou grave uma mensagem de voz. 🎧"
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
async function startTalk() {
  if (!me) return;
  if (privateCall ? privateSpeaker === me.userId : speaker === me.userId) return;
  const r = await post("/api/v1/ptt/start");
  if (r.granted) {
    if (r.scope === "private") privateSpeaker = me.userId; else speaker = me.userId;
    setMic(true);
    renderUsers();
  } else {
    $("status").textContent = privateCall
      ? "A central está falando — aguarde para responder."
      : "Canal ocupado — aguarde sua vez.";
  }
}

async function stopTalk() {
  if (!me) return;
  const talking = privateCall ? privateSpeaker === me.userId : speaker === me.userId;
  if (!talking) return;
  setMic(false);
  await post("/api/v1/ptt/stop");
}

const btn = $("pttBtn");
btn.addEventListener("pointerdown", (e) => { e.preventDefault(); startTalk(); });
btn.addEventListener("pointerup", stopTalk);
btn.addEventListener("pointerleave", stopTalk);
btn.addEventListener("pointercancel", stopTalk);
addEventListener("keydown", (e) => { if (e.code === "Space" && !e.repeat && me) { e.preventDefault(); startTalk(); } });
addEventListener("keyup", (e) => { if (e.code === "Space") stopTalk(); });
