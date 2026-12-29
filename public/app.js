// Cliente de referência Sentinela PTT v1.7.2: voz PELO SERVIDOR.
// Sem WebRTC/TURN: um WebSocket em /api/v1/audio leva e traz PCM
// 16 kHz (16-bit, mono, frames de 20 ms). O servidor valida o floor
// e decide quem ouve (geral ou par do privado) — o cliente só envia
// áudio enquanto transmite e toca o que recebe, automaticamente.
//
// Chamada privada central -> colaborador:
// - o colaborador NÃO interage para ouvir: bipe curto + voz abre
//   automaticamente, microfone mudo por padrão;
// - o botão PTT compacto alterna a resposta a cada toque;
// - o isolamento é do servidor: em privado, o geral não chega.
//
// Microfone NÃO fica capturado fora da transmissão: ele só é aberto
// com o floor concedido e parado (track.stop()) ao desligar — assim a
// página não monopoliza o dispositivo e outros apps conseguem usar
// o microfone.
const $ = (id) => document.getElementById(id);
const themeButton = $("themeBtn");
function applyTheme(theme) {
  const nextTheme = theme === "light" ? "light" : "dark";
  document.documentElement.dataset.theme = nextTheme;
  const dark = nextTheme === "dark";
  themeButton.textContent = dark ? "☀️" : "🌙";
  themeButton.title = dark ? "Mudar para tema claro" : "Mudar para tema escuro";
  themeButton.setAttribute("aria-label", themeButton.title);
  themeButton.setAttribute("aria-pressed", String(dark));
  try { localStorage.setItem("sentinela-theme", nextTheme); } catch {}
}
applyTheme(document.documentElement.dataset.theme);
themeButton.addEventListener("click", () =>
  applyTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark"));
let me = null;            // { userId, name, role, token }
let joinParams = null;    // só em memória, para reentrar se a sessão cair
let micStream = null;     // microfone REAL: só existe transmitindo
let audioCtx = null;
const users = new Map();  // userId -> { id, name, role, status }
let speaker = null;       // quem transmite no canal geral
let privateCall = null;   // chamada privada atual (resumo do servidor)
let privateSpeaker = null;
let config = {};
let lastSeq = 0;          // último evento SSE aplicado (dedupe do replay)
let eventsSource = null;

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
function userLabel(id) {
  // Nome + id curto da sessão: duas sessões podem ter o mesmo nome
  // (ex.: central no PTTZap e web aberta) e o log precisa diferenciar.
  const u = users.get(id);
  return u ? `${u.name} [${shortId(id)}]` : `usuário [${shortId(id)}]`;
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
  if (e.key !== "Escape") return;
  if (!$("logsOverlay").hidden) closeLogs();
  if (!$("auditOverlay").hidden) closeAudit();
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

function updateSpeakerBanner() {
  const banner = $("speakerBanner");
  if (!banner || !me) return;
  const activeId = privateCall ? privateSpeaker : speaker;
  banner.classList.toggle("active", Boolean(activeId));
  banner.classList.toggle("mine", activeId === me.userId);
  if (!activeId) {
    banner.textContent = privateCall
      ? "🎧 Privado livre — toque no botão para responder."
      : "🎧 Canal livre — ninguém transmitindo.";
  } else if (activeId === me.userId) {
    banner.textContent = "🔴 Você está transmitindo — toque no botão para parar.";
  } else {
    const name = users.get(activeId)?.name || "Alguém";
    banner.textContent = `🔊 ${name} está falando${privateCall ? " no privado" : ""}.`;
  }
}

function renderUsers() {
  updateSpeakerBanner();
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

function ensureAudioCtx() {
  if (!audioCtx)
    audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  if (audioCtx.state === "suspended") audioCtx.resume().catch(() => {});
  return audioCtx;
}

// ----- canal de áudio (WebSocket + PCM pelo servidor) -----
let audioWs = null;
let audioReady = false;       // autenticado no canal de áudio
let audioAuthFailed = false;  // servidor recusou o token (sessão caiu)
let wsBackoffMs = 1000;
let wsReconnectTimer = null;
let rejoinAttempts = 0;

function connectAudio() {
  if (!me) return;
  clearTimeout(wsReconnectTimer);
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(`${proto}//${location.host}/api/v1/audio`);
  ws.binaryType = "arraybuffer";
  audioWs = ws;
  audioReady = false;
  ws.onopen = () => {
    logInfo("Áudio WS conectado; autenticando…");
    // Token só dentro do canal (WSS em HTTPS), nunca na URL.
    ws.send(JSON.stringify({ type: "auth", token: me.token }));
  };
  ws.onmessage = (e) => {
    if (typeof e.data !== "string") return playPcmFrame(e.data);
    let msg;
    try { msg = JSON.parse(e.data); } catch { return; }
    if (msg.type === "ready") {
      audioReady = true;
      wsBackoffMs = 1000;
      rejoinAttempts = 0;
      logInfo("Áudio WS pronto (PCM 16 kHz pelo servidor, sem TURN)." +
        (msg.recordingEnabled ? " ⚠️ Gravação de transmissões LIGADA no servidor." : ""));
    } else if (msg.type === "error") {
      logWarn(`Áudio WS: servidor respondeu erro (${msg.code || "erro"}).`);
      if (msg.code === "unauthorized" || msg.code === "auth_timeout")
        audioAuthFailed = true;
    } else if (msg.type === "tx-start") {
      handleTxStart(msg);
    } else if (msg.type === "tx-end") {
      handleTxEnd(msg);
    }
  };
  ws.onerror = () => logWarn("Áudio WS: erro de conexão.");
  ws.onclose = (e) => {
    if (audioWs === ws) audioWs = null;
    const wasReady = audioReady;
    audioReady = false;
    if (!me) return;
    if (pttOn || transmitting) {
      logWarn("PTT: conexão de áudio caiu; encerrando transmissão e liberando o microfone.");
      stopTalk("conexão de áudio caiu");
    }
    if (audioAuthFailed) {
      // Sessão expirou/servidor reiniciou: reentra na sala com os
      // mesmos dados (em memória) e reconecta SSE + áudio.
      audioAuthFailed = false;
      logWarn("Áudio WS: sessão recusada; reentrando na sala…");
      scheduleRejoin();
      return;
    }
    logWarn(`Áudio WS caiu (código ${e.code}${wasReady ? "" : ", antes de autenticar"}); ` +
      `reconectando em ${Math.round(wsBackoffMs / 1000)}s…`);
    wsReconnectTimer = setTimeout(connectAudio, wsBackoffMs);
    wsBackoffMs = Math.min(wsBackoffMs * 2, 15000);
  };
}

function scheduleRejoin() {
  if (!joinParams || rejoinAttempts >= 10) {
    $("status").textContent = "⚠️ Sessão caiu. Recarregue a página e entre de novo.";
    logError("Reentrada automática desistiu; recarregue a página.");
    return;
  }
  rejoinAttempts++;
  const delay = Math.min(1000 * 2 ** (rejoinAttempts - 1), 15000);
  wsReconnectTimer = setTimeout(rejoin, delay);
}

async function rejoin() {
  try {
    // Sai da sessão antiga se ela ainda existir (ex.: encerra chamada
    // privada órfã); se o token já morreu, o erro é ignorado.
    await post("/api/v1/leave").catch(() => {});
    const joined = await post("/api/v1/join", joinParams);
    if (joined.error) throw new Error(joined.error.code || "join recusado");
    logInfo("Reentrou na sala; reconectando eventos e áudio.");
    setupSession(joined);
  } catch (err) {
    logWarn(`Reentrada falhou (${err.message}); tentando de novo…`);
    scheduleRejoin();
  }
}

// ----- recepção: jitter buffer simples, reprodução automática -----
// Acumula ~90 ms antes de começar e agenda AudioBufferSources em
// sequência contínua (sem picotar). Se um frame atrasa (underrun),
// reancora com 30 ms; se o atraso acumulado passa de 450 ms, pula
// para perto do tempo real (rádio ao vivo não pode atrasar).
const RX_JITTER_SEC = 0.09;
const RX_MAX_AHEAD_SEC = 0.45;
let rx = null; // transmissão sendo ouvida agora

function stopRxSources(state) {
  for (const src of state.sources) {
    try { src.stop(); } catch {}
  }
  state.sources.clear();
}

function handleTxStart({ from, fromId, scope }) {
  if (rx && rx.fromId !== fromId) {
    logInfo(`Áudio: troca de falante (${rx.from || "?"} -> ${from}).`);
    stopRxSources(rx);
  }
  rx = {
    from, fromId, scope,
    nextTime: null, frames: 0, underruns: 0, skips: 0,
    sources: new Set(), ended: false,
  };
  logInfo(`🔊 Ouvindo ${from} [${shortId(fromId)}] (${scope === "private" ? "privado" : "geral"})…`);
}

function handleTxEnd({ fromId }) {
  if (!rx || rx.fromId !== fromId) return;
  rx.ended = true;
  logInfo(`🔇 Fim da transmissão de ${rx.from}: ${rx.frames} frames recebidos, ` +
    `${rx.underruns} pausa(s) por atraso (jitter), ${rx.skips} salto(s).`);
  const state = rx;
  const waitMs = state.nextTime
    ? Math.max(0, (state.nextTime - ensureAudioCtx().currentTime) * 1000) + 200
    : 0;
  setTimeout(() => { if (rx === state) rx = null; }, waitMs);
}

function playPcmFrame(buffer) {
  const ctx = ensureAudioCtx();
  if (!rx) {
    // Frame sem tx-start (ex.: entrou no meio): toca mesmo assim.
    rx = { from: "?", fromId: null, scope: "general", nextTime: null,
      frames: 0, underruns: 0, skips: 0, sources: new Set(), ended: false };
    logWarn("Áudio: frame recebido sem tx-start; tocando mesmo assim.");
  }
  const state = rx;
  const pcm = new Int16Array(buffer);
  if (!pcm.length) return;
  const audioBuffer = ctx.createBuffer(1, pcm.length, 16000);
  const channel = audioBuffer.getChannelData(0);
  for (let i = 0; i < pcm.length; i++) channel[i] = pcm[i] / 32768;
  const source = ctx.createBufferSource();
  source.buffer = audioBuffer;
  source.connect(ctx.destination);
  const now = ctx.currentTime;
  if (state.nextTime == null || state.nextTime < now + 0.01) {
    if (state.frames > 0) state.underruns++; // chegou tarde: pausa audível
    state.nextTime = now + (state.frames > 0 ? 0.03 : RX_JITTER_SEC);
  }
  if (state.nextTime - now > RX_MAX_AHEAD_SEC) {
    state.skips++;
    state.nextTime = now + RX_JITTER_SEC;
  }
  source.start(state.nextTime);
  state.nextTime += audioBuffer.duration;
  state.frames++;
  state.sources.add(source);
  source.onended = () => state.sources.delete(source);
}

// ----- transmissão: captura só com o floor, PCM 16 kHz / 20 ms -----
let transmitting = false;
let micCaptureSeq = 0; // invalida captura que resolve após desligar
let capture = null;    // { source, node, mute } nós de captura ativos
let txFrames = 0, txBytes = 0, txDropped = 0;

function sendPcmFrame(buffer) {
  if (!transmitting) return;
  if (audioWs && audioReady && audioWs.readyState === WebSocket.OPEN) {
    audioWs.send(buffer);
    txFrames++;
    txBytes += buffer.byteLength;
  } else {
    txDropped++;
  }
}

// AudioWorklet inline (Blob): reamostra do sampleRate do microfone
// para 16 kHz e entrega frames de 320 amostras PCM16 (640 bytes).
const WORKLET_CODE = `
class PttCapture extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.ratio = sampleRate / options.processorOptions.targetRate;
    this.buf = [];
    this.pos = 0;
    this.out = new Int16Array(320);
    this.outLen = 0;
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    for (let i = 0; i < ch.length; i++) this.buf.push(ch[i]);
    while (this.pos + 1 < this.buf.length) {
      const i = Math.floor(this.pos), frac = this.pos - i;
      const v = this.buf[i] * (1 - frac) + this.buf[i + 1] * frac;
      const c = Math.max(-1, Math.min(1, v));
      this.out[this.outLen++] = c < 0 ? c * 32768 : c * 32767;
      this.pos += this.ratio;
      if (this.outLen === 320) {
        const copy = this.out.slice();
        this.port.postMessage(copy.buffer, [copy.buffer]);
        this.outLen = 0;
      }
    }
    const consumed = Math.floor(this.pos);
    if (consumed > 0) { this.buf.splice(0, consumed); this.pos -= consumed; }
    return true;
  }
}
registerProcessor("ptt-capture", PttCapture);`;
let workletReady = null;
function ensureWorklet(ctx) {
  if (!workletReady) {
    const url = URL.createObjectURL(
      new Blob([WORKLET_CODE], { type: "application/javascript" }));
    workletReady = ctx.audioWorklet.addModule(url)
      .finally(() => URL.revokeObjectURL(url));
  }
  return workletReady;
}

// Mesma reamostragem no thread principal, para o fallback
// ScriptProcessor (navegador sem AudioWorklet; API legada, mas ainda
// funciona e é melhor que não transmitir).
function makeResampler(inputRate, onFrame) {
  const ratio = inputRate / 16000;
  let buf = [], pos = 0;
  const out = new Int16Array(320);
  let outLen = 0;
  return (channel) => {
    for (let i = 0; i < channel.length; i++) buf.push(channel[i]);
    while (pos + 1 < buf.length) {
      const i = Math.floor(pos), frac = pos - i;
      const v = buf[i] * (1 - frac) + buf[i + 1] * frac;
      const c = Math.max(-1, Math.min(1, v));
      out[outLen++] = c < 0 ? c * 32768 : c * 32767;
      pos += ratio;
      if (outLen === 320) { onFrame(out.slice().buffer); outLen = 0; }
    }
    const consumed = Math.floor(pos);
    if (consumed > 0) { buf.splice(0, consumed); pos -= consumed; }
  };
}

async function startCapture(stream) {
  const ctx = ensureAudioCtx();
  const source = ctx.createMediaStreamSource(stream);
  let node;
  try {
    await ensureWorklet(ctx);
    node = new AudioWorkletNode(ctx, "ptt-capture",
      { processorOptions: { targetRate: 16000 } });
    node.port.onmessage = (e) => sendPcmFrame(e.data);
  } catch (err) {
    logWarn(`AudioWorklet indisponível (${err.message}); usando ScriptProcessor.`);
    node = ctx.createScriptProcessor(2048, 1, 1);
    const resample = makeResampler(ctx.sampleRate, sendPcmFrame);
    node.onaudioprocess = (e) => resample(e.inputBuffer.getChannelData(0));
  }
  // Ganho zero até a saída: mantém o grafo puxando amostras sem
  // devolver a própria voz no alto-falante (sem eco/feedback).
  const mute = ctx.createGain();
  mute.gain.value = 0;
  source.connect(node);
  node.connect(mute);
  mute.connect(ctx.destination);
  capture = { source, node, mute };
}

function stopCapture() {
  if (!capture) return;
  const { source, node, mute } = capture;
  capture = null;
  try { source.disconnect(); } catch {}
  try { node.disconnect(); } catch {}
  try { mute.disconnect(); } catch {}
  if (node.port) node.port.onmessage = null;
  if ("onaudioprocess" in node) node.onaudioprocess = null;
}

async function requestMicStream(reason) {
  logInfo(`Microfone: capturando (${reason})…`);
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    const track = stream.getAudioTracks()[0];
    logInfo(`Microfone capturado (${reason}; track ${track?.readyState}, muted=${track?.muted}).`);
    return stream;
  } catch (err) {
    logError(`getUserMedia falhou — microfone negado (${reason}; ${err.name}): ` +
      `permissão recusada ou página sem HTTPS/localhost.`);
    return null;
  }
}

function stopMicStream(stream, reason) {
  if (!stream) return;
  stream.getTracks().forEach((t) => t.stop());
  logInfo(`Microfone liberado (${reason}).`);
}

function updatePttUi(on, pending = false) {
  const btn = $("pttBtn");
  btn.classList.toggle("transmitting", on);
  btn.classList.toggle("pending", pending);
  btn.setAttribute("aria-pressed", on ? "true" : "false");
  btn.setAttribute("aria-label", on
    ? "Transmitindo. Toque para parar de transmitir"
    : "Toque para falar");
  $("pttLabel").textContent = pending
    ? "Conectando…"
    : on ? "Transmitindo" : privateCall ? "Toque para responder" : "Toque para falar";
  $("pttSub").textContent = pending
    ? "pedindo o canal"
    : on ? "toque para parar" : "um toque liga · outro desliga";
  document.body.classList.toggle("transmitting", on);
  updateSpeakerBanner();
}

async function setMic(on) {
  if (on) {
    if (transmitting && micStream) return true;
    transmitting = true;
    txFrames = 0; txBytes = 0; txDropped = 0;
    updatePttUi(true);
    const seq = ++micCaptureSeq;
    const stream = await requestMicStream("transmissão PTT");
    // Desligou no toque seguinte (ou perdeu o floor) enquanto
    // capturava: para a track recém-capturada e não transmite nada.
    if (seq !== micCaptureSeq || !transmitting) {
      stopMicStream(stream, "transmissão desligada durante a captura");
      return false;
    }
    if (!stream) {
      transmitting = false;
      updatePttUi(false);
      $("status").textContent =
        "⚠️ Microfone negado ou indisponível — verifique a permissão do navegador.";
      return false;
    }
    micStream = stream;
    await startCapture(stream); // frames PCM vão pelo WebSocket
    if (seq !== micCaptureSeq || !transmitting) {
      stopCapture();
      if (micStream === stream) { micStream = null; stopMicStream(stream, "transmissão desligada"); }
      return false;
    }
    logInfo("🎙️ Microfone aberto (transmitindo pelo servidor).");
    return true;
  }
  const wasTransmitting = transmitting;
  transmitting = false;
  micCaptureSeq++; // invalida captura em andamento
  updatePttUi(false);
  stopCapture();
  const stream = micStream;
  micStream = null;
  stopMicStream(stream, "fim da transmissão");
  if (wasTransmitting)
    logInfo(`🔇 Microfone mudo e liberado. Enviados ${txFrames} frames ` +
      `(${Math.round(txBytes / 1024)} KB) pelo canal de áudio` +
      (txDropped ? `; ${txDropped} descartados (canal indisponível).` : "."));
  return false;
}

// Bipe curto de alerta (colaborador ouve sem tocar em nada).
function beep(freqs = [880, 1320]) {
  try {
    const ctx = ensureAudioCtx();
    freqs.forEach((f, i) => {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.frequency.value = f;
      g.gain.setValueAtTime(0.25, ctx.currentTime + i * 0.18);
      g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + i * 0.18 + 0.16);
      o.connect(g).connect(ctx.destination);
      o.start(ctx.currentTime + i * 0.18);
      o.stop(ctx.currentTime + i * 0.18 + 0.17);
    });
  } catch (err) { logWarn(`Bipe de alerta falhou: ${err.message}`); }
  if (navigator.vibrate) navigator.vibrate([200, 100, 200]);
}

// ----- chamada privada -----
function showPrivate(call, incoming) {
  logInfo(`Chamada privada ${incoming ? "recebida" : "iniciada"}: ` +
    `${call.operator.name} (central) ↔ ${call.target.name}. Canal geral cortado pelo servidor.`);
  privateCall = call;
  privateSpeaker = call.speaker || null;
  resetPttToggle("chamada privada iniciada"); // mic mudo por padrão
  document.body.classList.add("in-private");
  $("privateBox").hidden = false;
  if (me.role === "operator") {
    $("privateText").textContent = `🔒 Chamada privada com ${call.target.name}. Toque no botão para falar e toque de novo para parar.`;
    $("status").textContent = "Canal geral cortado enquanto durar o privado.";
  } else {
    $("privateText").textContent = `🔔 ${call.operator.name} (central) chamando — chamada privada. Você já está ouvindo.`;
    $("status").textContent = "Não precisa tocar em nada para ouvir. Toque no botão só se for responder.";
  }
  $("pttHint").textContent = "Um toque responde no privado; o toque seguinte para de transmitir.";
  updatePttUi(false);
  if (incoming) beep();
  renderUsers();
}

function hidePrivate(reason) {
  logInfo(`Chamada privada encerrada (${reason || "normal"}). Voltou ao canal geral.`);
  privateCall = null;
  privateSpeaker = null;
  resetPttToggle("chamada privada encerrada");
  document.body.classList.remove("in-private");
  $("privateBox").hidden = true;
  $("status").textContent = reason === "timeout"
    ? "Chamada privada encerrada por inatividade. Você voltou ao canal geral. 🎧"
    : "Chamada privada encerrada. Você voltou ao canal geral. 🎧";
  $("pttHint").textContent = "Toque uma vez para transmitir e toque novamente para parar. A tecla espaço faz o mesmo.";
  updatePttUi(false);
  beep([660]);
  renderUsers();
  playVoiceQueue(); // mensagens aguardando tocam ao voltar ao geral
}

async function startPrivateCall(targetId) {
  logInfo(`Central: chamando ${userLabel(targetId)} no privado…`);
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
let recordCancelled = false, recordStarting = false, recordStream = null;

function pickRecorderMime() {
  if (!window.MediaRecorder) return null;
  for (const mime of ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"])
    if (MediaRecorder.isTypeSupported(mime)) return mime;
  return ""; // deixa o navegador escolher
}

async function toggleRecording() {
  if (recorder?.state === "recording") return recorder.stop(); // para e envia
  if (recordStarting) return; // clique duplo enquanto captura o mic
  const to = $("voiceTo").value.trim();
  if (!to) return alert("Informe o nome do colaborador (pode estar offline).");
  if (!window.MediaRecorder)
    return alert("Este navegador não suporta gravação de áudio (MediaRecorder). Use Chrome/Edge/Firefox atual, em localhost ou HTTPS.");
  // Microfone real só durante a gravação, em stream próprio: nada é
  // enviado ao canal de áudio, então ninguém na sala ouve a gravação
  // ao vivo. Ao parar/cancelar, libera.
  recordStarting = true;
  recordStream = await requestMicStream("gravação de mensagem de voz");
  recordStarting = false;
  if (!recordStream)
    return alert("Não consegui acessar o microfone para gravar. Verifique a permissão do navegador.");
  const mime = pickRecorderMime();
  recorder = new MediaRecorder(recordStream, mime ? { mimeType: mime } : undefined);
  recordChunks = [];
  recordCancelled = false;
  recorder.ondataavailable = (e) => { if (e.data.size) recordChunks.push(e.data); };
  recorder.onerror = (e) => {
    logError(`Gravação de mensagem de voz falhou: ${e.error?.message || "erro do MediaRecorder"}`);
    if (recorder?.state === "recording") recorder.stop();
  };
  recorder.onstop = async () => {
    clearInterval(recordTimer);
    stopMicStream(recordStream, "fim da gravação de mensagem de voz");
    recordStream = null;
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

// ----- auditoria de transmissões (só central) -----
const AUDIT_RESULT_LABEL = {
  delivered: "✅ entregue", "no-listeners": "🔇 sem ouvintes",
  interrupted: "⚠️ interrompida",
};
function openAudit() { $("auditOverlay").hidden = false; refreshAudit(); $("auditCloseBtn").focus(); }
function closeAudit() { $("auditOverlay").hidden = true; }
$("auditBtn").onclick = openAudit;
$("auditCloseBtn").onclick = closeAudit;
$("auditOverlay").addEventListener("pointerdown", (e) => {
  if (e.target === $("auditOverlay")) closeAudit();
});
$("auditRefreshBtn").onclick = () => refreshAudit();

async function downloadWithAuth(path, filename) {
  const r = await fetch(path, { headers: { Authorization: "Bearer " + me.token } });
  if (!r.ok) {
    const data = await r.json().catch(() => ({}));
    alert(data.error?.message || "Download indisponível.");
    return;
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(await r.blob());
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
$("auditCsvBtn").onclick = () =>
  downloadWithAuth("/api/v1/audit?format=csv&limit=1000", "sentinela-auditoria.csv");

async function refreshAudit() {
  if (me?.role !== "operator") return;
  const data = await get("/api/v1/audit?limit=50");
  const ul = $("auditList");
  ul.innerHTML = "";
  $("auditNote").textContent = data.recordingEnabled
    ? "⚠️ Gravação de transmissões LIGADA no servidor (RECORD_AUDIO=1)."
    : "Gravação de áudio desligada — só o registro de quem falou, quando e para quem.";
  for (const t of data.transmissions || []) {
    const li = document.createElement("li");
    const when = new Date(t.startedAt).toLocaleString("pt-BR",
      { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
    const scope = t.scope === "private" ? `🔒 privado com ${t.peer?.name || "?"}` : "📢 geral";
    const text = document.createElement("span");
    text.textContent = `${when} · ${t.speaker?.name || "?"} · ${scope} · ` +
      `${(t.durationMs / 1000).toFixed(1)}s · ${t.listeners} ouvinte(s) · ` +
      (AUDIT_RESULT_LABEL[t.result] || t.result);
    li.appendChild(text);
    if (t.recording) {
      const btn = document.createElement("button");
      btn.textContent = "⬇️ Áudio";
      btn.title = "Baixar gravação desta transmissão";
      btn.onclick = () => downloadWithAuth(
        `/api/v1/audit/${t.id}/audio`, `transmissao-${t.id}.wav`);
      li.appendChild(btn);
    }
    ul.appendChild(li);
  }
  if (!ul.children.length)
    ul.innerHTML = "<li>Nenhuma transmissão registrada ainda.</li>";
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
    `áudio ${c.audio?.transport || "?"} PCM ${c.audio?.sampleRate || "?"} Hz pelo servidor, ` +
    `gravação ${c.recordingEnabled ? "LIGADA" : "desligada"}.`);
  config = c;
  showVersion(c.version);
  if (!c.operatorAvailable) {
    document.querySelector('input[name="role"][value="operator"]').disabled = true;
    $("operatorNote").hidden = false;
  }
  refreshJoinForm();
  return c;
}
const configReady = loadConfig().catch((err) => {
  logError(`Falha ao carregar /api/v1/config: ${err.message}`);
  showVersion(null); return null;
});

function connectEvents() {
  if (eventsSource) eventsSource.close();
  // cursor do join: o servidor reentrega o que aconteceu entre o join
  // e a abertura do SSE; nas reconexões o EventSource manda
  // Last-Event-ID sozinho.
  const events = new EventSource(`/api/v1/events?token=${me.token}&cursor=${lastSeq}`);
  eventsSource = events;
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
      logInfo(`Presença: ${userLabel(ev.userId)} saiu da sala.`);
      users.delete(ev.userId);
      renderUsers();
    }
    if (ev.type === "floor") {
      speaker = ev.speaker;
      logInfo(speaker ? `Floor geral: ${userLabel(speaker)} está falando.` : "Floor geral livre.");
      if (!privateCall && speaker !== me.userId && (pttOn || transmitting))
        resetPttToggle("floor geral perdido ou liberado");
      renderUsers();
    }
    if (ev.type === "private-call-incoming") {
      // Ouvir é automático: bipe, voz pelo canal de áudio, mic mudo.
      showPrivate(ev.call, true);
      post(`/api/v1/calls/${ev.call.id}/delivered`);
    }
    if (ev.type === "private-call-started" && !privateCall) showPrivate(ev.call, false);
    if (ev.type === "private-call-delivered") {
      logInfo(`Chamada privada entregue para ${ev.call.target.name}.`);
      $("status").textContent = `✅ ${ev.call.target.name} recebeu a chamada. Toque no botão para falar.`;
    }
    if (ev.type === "private-floor") {
      privateSpeaker = ev.speaker;
      logInfo(privateSpeaker ? `Floor privado: ${userLabel(privateSpeaker)} está falando.` : "Floor privado livre.");
      if (privateSpeaker !== me.userId && (pttOn || transmitting))
        resetPttToggle("floor privado perdido ou liberado");
      renderUsers();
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
}

// Monta a sessão após join (ou reentrada): presença, SSE e áudio.
function setupSession(joined) {
  me = { userId: joined.user.id, name: joined.user.name, role: joined.user.role, token: joined.token };
  users.clear();
  users.set(me.userId, joined.user);
  for (const p of joined.peers) users.set(p.id, p);
  speaker = joined.speaker;
  privateCall = null;
  privateSpeaker = null;
  resetPttToggle("nova sessão");
  document.body.classList.remove("in-private");
  $("privateBox").hidden = true;
  logInfo(`Sessões na sala: eu [${shortId(me.userId)}]` +
    (joined.peers.length
      ? "; " + joined.peers.map((p) => `${p.name} [${shortId(p.id)}] (${p.role === "operator" ? "central" : "colaborador"})`).join("; ")
      : " (sozinho)") + ".");
  lastSeq = joined.cursor || 0;
  connectEvents();
  connectAudio();
  document.body.classList.toggle("operator", me.role === "operator");
  $("joinBox").hidden = true;
  $("radioBox").hidden = false;
  $("status").textContent = me.role === "operator"
    ? "Você é a central 🎧 — Privado ou Msg em cada colaborador."
    : "Você está na sala. Se a central chamar ou mandar mensagem, você ouve automaticamente. 🎧";
  $("pttBtn").disabled = false;
  updatePttUi(false);
  renderUsers();
  if (me.role === "operator") {
    $("operatorBox").hidden = false;
    refreshSentMessages();
    refreshKnownNames();
  } else {
    enqueueVoiceMessages(joined.pendingMessages); // ouve ao entrar, sem tocar
  }
}

$("joinBtn").onclick = async () => {
  const name = $("name").value.trim();
  if (!name) return alert("Digite seu nome.");
  const role = selectedRole();
  if (!(await configReady)) await loadConfig().catch(() => {});
  logInfo(`Entrando na sala como ${name} (${role === "operator" ? "central" : "colaborador"})…`);
  // Pede a permissão do microfone já na entrada (para o primeiro PTT
  // não travar no prompt), mas LIBERA o dispositivo em seguida: fora
  // da transmissão a página não segura o microfone e outros apps
  // conseguem usá-lo.
  const probe = await requestMicStream("permissão ao entrar na sala");
  if (!probe)
    return alert("Não consegui acessar o microfone. Use localhost ou HTTPS e permita o microfone.");
  stopMicStream(probe, "permissão concedida; só captura ao transmitir");
  setMic(false);
  beep([440]); // desbloqueia o áudio do navegador já no clique de entrar

  joinParams = {
    name, role,
    pin: $("pin").value.trim(),
    password: $("operatorPassword").value,
  };
  const joined = await post("/api/v1/join", joinParams);
  if (joined.error) {
    logWarn(`Entrada recusada pelo servidor (${joined.error.code || "erro"}).`);
    return alert(joined.error.message);
  }
  logInfo(`Entrou na sala ${joined.room.name} como ${joined.user.name} ` +
    `(${joined.user.role === "operator" ? "central" : "colaborador"}); ` +
    `${joined.peers.length} pessoa(s) já na sala.`);
  $("room").textContent = joined.room.name + (joined.user.role === "operator" ? " — central 🎧" : "");
  setupSession(joined);
};

// ----- PTT por toque alternado (geral ou privado: mesmo botão) -----
// Um toque pede o floor e liga a transmissão; o toque seguinte para
// de enviar, libera o microfone e devolve o floor. Não é mais
// segurar apertado. O estado desejado (pttOn) é separado do estado
// físico (transmitting) para cancelar pedidos assíncronos com
// segurança: desligar enquanto o servidor responde ou enquanto o
// microfone abre nunca deixa áudio/mic presos.
const PTT_MAX_MS = 60_000;
let pttOn = false;
let pttSeq = 0;
let pttMaxTimer = null;

function clearPttMaxTimer() {
  if (pttMaxTimer) clearTimeout(pttMaxTimer);
  pttMaxTimer = null;
}

function armPttMaxTimer(seq) {
  clearPttMaxTimer();
  pttMaxTimer = setTimeout(() => {
    if (!pttOn || seq !== pttSeq) return;
    logWarn("PTT: limite de 60s de transmissão contínua atingido; desligando automaticamente.");
    $("status").textContent = "⏱️ Transmissão encerrada no limite de 60 segundos. Toque para falar de novo.";
    beep([520]);
    stopTalk("limite de 60s");
  }, PTT_MAX_MS);
}

// Desliga só o estado local (mic/UI/timer), sem chamar o servidor.
// Usado quando o floor já foi perdido/tomado ou a sessão trocou.
function resetPttToggle(reason) {
  const wasOn = pttOn || transmitting;
  pttOn = false;
  pttSeq++;
  clearPttMaxTimer();
  setMic(false);
  if (wasOn && reason) logInfo(`PTT: transmissão desligada localmente (${reason}); microfone liberado.`);
}

async function startTalk(source = "toque") {
  if (!me || pttOn) return;
  if (privateCall ? privateSpeaker === me.userId : speaker === me.userId) {
    pttOn = true;
    updatePttUi(true);
    return;
  }
  pttOn = true;
  const seq = ++pttSeq;
  updatePttUi(false, true);
  // Microfone real só é capturado DEPOIS do floor concedido: floor
  // negado não captura nada e não monopoliza o dispositivo.
  logInfo(`PTT: toque para falar (${source}); pedindo floor (${privateCall ? "privado" : "geral"})…`);
  let r;
  try {
    r = await post("/api/v1/ptt/start");
  } catch (err) {
    if (seq === pttSeq) {
      pttOn = false;
      updatePttUi(false);
      $("status").textContent = "⚠️ Não consegui pedir o canal. Verifique a conexão e toque de novo.";
    }
    logWarn(`PTT: pedido de floor falhou (${err.message}); microfone não capturado.`);
    return;
  }
  // Toque seguinte enquanto o servidor respondia: cancela tudo e
  // devolve o floor se ele chegou a ser concedido.
  if (!pttOn || seq !== pttSeq) {
    if (r.granted) await post("/api/v1/ptt/stop").catch(() => {});
    return;
  }
  if (!r.granted) {
    pttOn = false;
    updatePttUi(false);
    logWarn("PTT: floor negado (canal ocupado); microfone não capturado.");
    $("status").textContent = privateCall
      ? "A central está falando — aguarde para responder."
      : "Canal ocupado — aguarde sua vez.";
    return;
  }
  logInfo(`PTT: floor concedido (${r.scope || (privateCall ? "private" : "general")}).`);
  if (!audioReady)
    logWarn("PTT: canal de áudio ainda não pronto; a voz pode não sair até reconectar.");
  if (r.scope === "private") privateSpeaker = me.userId; else speaker = me.userId;
  renderUsers();
  const micOk = await setMic(true); // captura o mic e envia PCM pelo WebSocket
  if (!pttOn || seq !== pttSeq) {
    // Desligou durante a captura: setMic já liberou; devolve o floor.
    await post("/api/v1/ptt/stop").catch(() => {});
    if (r.scope === "private") privateSpeaker = null; else speaker = null;
    renderUsers();
    return;
  }
  if (!micOk) {
    // Sem microfone não há transmissão: devolve o floor na hora.
    pttOn = false;
    clearPttMaxTimer();
    if (r.scope === "private") privateSpeaker = null; else speaker = null;
    await post("/api/v1/ptt/stop").catch(() => {});
    updatePttUi(false);
    renderUsers();
    return;
  }
  armPttMaxTimer(seq);
  logInfo("PTT: transmissão ligada por toque; toque novamente para parar.");
}

async function stopTalk(reason = "toque seguinte") {
  if (!me) { resetPttToggle(reason); return; }
  const wasOn = pttOn || transmitting;
  const talking = privateCall ? privateSpeaker === me.userId : speaker === me.userId;
  pttOn = false;
  pttSeq++;
  clearPttMaxTimer();
  await setMic(false); // para a captura e libera o microfone
  if (privateCall && privateSpeaker === me.userId) privateSpeaker = null;
  else if (speaker === me.userId) speaker = null;
  updatePttUi(false);
  renderUsers();
  if (!wasOn && !talking) return;
  logInfo(`PTT: transmissão desligada (${reason}); liberando o floor.`);
  await post("/api/v1/ptt/stop").catch((err) =>
    logWarn(`PTT: liberar floor falhou (${err.message}); microfone já liberado.`));
  renderUsers();
}

function toggleTalk(source = "toque") {
  if (!me || $("pttBtn").disabled) return;
  if (pttOn || transmitting ||
      (privateCall ? privateSpeaker === me.userId : speaker === me.userId)) {
    logInfo(`PTT: toque para parar (${source}).`);
    stopTalk(source === "espaço" ? "tecla espaço" : "toque seguinte");
  } else {
    startTalk(source);
  }
}

const btn = $("pttBtn");
btn.addEventListener("click", () => toggleTalk("toque"));
btn.addEventListener("contextmenu", (e) => e.preventDefault());
addEventListener("keydown", (e) => {
  if (e.code !== "Space" || e.repeat || !me) return;
  if (!$("logsOverlay").hidden || !$("auditOverlay").hidden) return;
  const t = e.target;
  if (t?.closest?.("input, textarea, select, [contenteditable='true']")) return;
  e.preventDefault();
  toggleTalk("espaço");
});

// Página oculta ou fechando: libera o microfone imediatamente (e
// devolve o floor), para nunca prender o dispositivo em segundo
// plano. Vale para transmissão e para gravação de mensagem.
addEventListener("pagehide", () => {
  resetPttToggle("página fechando");
  if (recorder?.state === "recording") { recordCancelled = true; recorder.stop(); }
  stopMicStream(recordStream, "página fechando");
  recordStream = null;
});
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "hidden") return;
  if (pttOn || transmitting || micStream) {
    logInfo("Página oculta: desligando transmissão, liberando microfone e floor.");
    stopTalk("página oculta");
  }
  if (recorder?.state === "recording") {
    logInfo("Página oculta: cancelando gravação e liberando microfone.");
    recordCancelled = true;
    recorder.stop();
  }
});
