// Cliente PTT: WebRTC (áudio direto entre navegadores) + sinalização pelo servidor
const $ = (id) => document.getElementById(id);
let me = null;            // { userId, name }
let localStream = null;   // microfone (começa mudo)
const peers = new Map();  // userId -> RTCPeerConnection
const names = new Map();  // userId -> nome
let speaker = null;
let iceServers = [];

async function post(path, body = {}) {
  const headers = { "Content-Type": "application/json" };
  if (me?.token) headers.Authorization = "Bearer " + me.token;
  const r = await fetch(path, { method: "POST", headers, body: JSON.stringify(body) });
  return r.json();
}

function renderUsers() {
  const ul = $("users");
  ul.innerHTML = "";
  for (const [id, name] of names) {
    const li = document.createElement("li");
    li.textContent = (id === me.userId ? name + " (você)" : name) + (speaker === id ? " 🎙️ falando" : "");
    if (speaker === id) li.className = "speaking";
    ul.appendChild(li);
  }
}

function setMic(on) {
  if (localStream) localStream.getAudioTracks().forEach((t) => (t.enabled = on));
  $("pttBtn").classList.toggle("transmitting", on);
  $("pttBtn").textContent = on ? "🔴 TRANSMITINDO…" : "🎙️ SEGURE PARA FALAR";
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
  };
  return pc;
}

async function callPeer(peerId) {
  const pc = createPeer(peerId);
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  post("/api/v1/signal", { to: peerId, kind: "offer", data: offer });
}

async function handleSignal({ from, kind, data }) {
  let pc = peers.get(from);
  if (kind === "offer") {
    if (!pc) pc = createPeer(from);
    await pc.setRemoteDescription(data);
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    post("/api/v1/signal", { to: from, kind: "answer", data: answer });
  } else if (kind === "answer" && pc) {
    await pc.setRemoteDescription(data);
  } else if (kind === "ice" && pc) {
    try { await pc.addIceCandidate(data); } catch {}
  }
}

fetch("/api/v1/config").then((r) => r.json()).then((c) => { if (c.pinRequired) $("pin").hidden = false; }).catch(() => {});

$("joinBtn").onclick = async () => {
  const name = $("name").value.trim();
  if (!name) return alert("Digite seu nome.");
  try {
    localStream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch {
    return alert("Não consegui acessar o microfone. Use localhost ou HTTPS e permita o microfone.");
  }
  setMic(false);

  const joined = await post("/api/v1/join", { name, pin: $("pin").value.trim() });
  if (joined.error) return alert(joined.error.message);
  try { iceServers = (await (await fetch("/api/v1/config")).json()).iceServers || []; } catch {}
  me = { userId: joined.user.id, name: joined.user.name, token: joined.token, room: joined.room, peers: joined.peers, speaker: joined.speaker };
  $("room").textContent = me.room.name;
  names.set(me.userId, me.name);
  for (const p of me.peers) names.set(p.id, p.name);
  speaker = me.speaker;

  const events = new EventSource(`/api/v1/events?token=${me.token}`);
  events.onmessage = async (e) => {
    const ev = JSON.parse(e.data);
    if (ev.type === "user-joined") { names.set(ev.user.id, ev.user.name); renderUsers(); }
    if (ev.type === "user-left") {
      names.delete(ev.userId);
      peers.get(ev.userId)?.close(); peers.delete(ev.userId);
      document.getElementById("audio-" + ev.userId)?.remove();
      renderUsers();
    }
    if (ev.type === "floor") { speaker = ev.speaker; if (speaker !== me.userId) setMic(false); renderUsers(); }
    if (ev.type === "signal") handleSignal(ev);
  };

  // Quem entra chama quem já estava na sala
  for (const p of me.peers) callPeer(p.id);

  $("joinBox").hidden = true;
  $("radioBox").hidden = false;
  $("status").textContent = "Você está na sala. 🎧";
  $("pttBtn").disabled = false;
  renderUsers();
};

async function startTalk() {
  if (!me || speaker === me.userId) return;
  const r = await post("/api/v1/ptt/start");
  if (r.granted) { speaker = me.userId; setMic(true); renderUsers(); }
  else $("status").textContent = "Canal ocupado — aguarde sua vez.";
}

async function stopTalk() {
  if (!me || speaker !== me.userId) return;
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
