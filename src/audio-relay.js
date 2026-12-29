// Relay de voz pelo servidor (v1.6.0): substitui o WebRTC mesh.
// O cliente abre um WebSocket em GET /api/v1/audio, autentica com o
// token de sessão na primeira mensagem e envia PCM cru enquanto tem
// o floor. O servidor decide quem ouve a partir do estado de
// floor/chamada privada — nunca confia em escopo vindo do cliente —
// e repassa tx-start + frames binários + tx-end aos destinatários.
//
// Contrato completo em docs/API.md ("Canal de áudio").
// - PCM 16-bit little-endian, 16000 Hz, mono, frames de 20 ms
//   (320 amostras = 640 bytes); aceita 320–1280 bytes, múltiplo de 2.
// - Sem floor = frame descartado. Taxa limitada por balde de fichas.
// - Geral: todos os outros na sala (quem está em privado NÃO recebe
//   o geral). Privado: só o par. Nunca devolve ao transmissor.
// - Cada transmissão vira um registro de auditoria (src/audit.js);
//   gravação WAV só com RECORD_AUDIO=1.
const crypto = require("crypto");
const audit = require("./audit");

const FRAME_MIN_BYTES = 320;   // 10 ms de PCM 16 kHz
const FRAME_MAX_BYTES = 1280;  // 40 ms
const SILENCE_END_MS = 350;    // sem frame aceito por >300 ms = fim
const AUTH_TIMEOUT_DEFAULT_MS = 5000;
// Balde de fichas por transmissor: PCM normal = 32 KB/s. Capacidade
// de 2 s e reposição de 1,5x a taxa normal absorve rajadas de rede
// sem deixar um cliente inundar os ouvintes.
const BUCKET_CAPACITY_BYTES = 64 * 1024;
const BUCKET_REFILL_BYTES_PER_SEC = 48 * 1024;
const SLOW_LISTENER_DROP_BYTES = 256 * 1024; // acima disso, descarta p/ esse ouvinte
const SLOW_LISTENER_CLOSE_BYTES = 1024 * 1024;

function authTimeoutMs() {
  const n = Number(process.env.AUDIO_AUTH_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? n : AUTH_TIMEOUT_DEFAULT_MS;
}

// Dependências injetadas pelo server.js (estado de presença/floor):
// - userForToken(token) -> { id, name, role } | null
// - publicUser(id) -> { id, name, role, status } | null
// - floorOf(userId) -> { scope:"general" } |
//                      { scope:"private", callId, peerId } | null
// - recipientsOf(userId, floor) -> [userId] quem deve ouvir agora
// - touchPresence(userId) — conexão de áudio conta como presença
class AudioRelay {
  constructor(deps) {
    this.deps = deps;
    this.connections = new Map(); // userId -> Set<conn>
    this.transmissions = new Map(); // userId -> transmissão ativa
  }

  hasConnection(userId) {
    const set = this.connections.get(userId);
    return !!set && set.size > 0;
  }

  // Registra uma conexão WS recém-aceita (ainda sem autenticação).
  // Retorna os callbacks para o handleUpgrade de src/ws.js.
  accept() {
    const state = {
      user: null,           // preenchido na autenticação
      conn: null,
      bucket: BUCKET_CAPACITY_BYTES,
      bucketAt: Date.now(),
      rejected: 0,          // frames descartados nesta conexão
      rejectedLoggedAt: 0,
      lastActivityAt: Date.now(),
      authTimer: null,
      pingTimer: null,
    };
    state.authTimer = setTimeout(() => {
      if (!state.user && state.conn) {
        state.conn.sendJson({ type: "error", code: "auth_timeout",
          message: "autentique em até 5s com {\"type\":\"auth\",\"token\":\"...\"}" });
        state.conn.close(1008, "auth timeout");
      }
    }, authTimeoutMs());
    state.authTimer.unref();

    const callbacks = {
      onText: (text) => this._onText(state, text),
      onBinary: (buffer) => this._onBinary(state, buffer),
      onPong: () => { state.lastActivityAt = Date.now(); },
      onClose: () => this._onClose(state),
    };
    return {
      callbacks,
      attach: (conn) => {
        state.conn = conn;
        // Ping periódico + queda de conexão morta (sem pong/atividade).
        state.pingTimer = setInterval(() => {
          if (Date.now() - state.lastActivityAt > 60000) {
            conn.close(1001, "sem atividade");
            return;
          }
          conn.ping();
          if (state.user) this.deps.touchPresence(state.user.id);
        }, 25000);
        state.pingTimer.unref();
      },
    };
  }

  _onText(state, text) {
    state.lastActivityAt = Date.now();
    let msg;
    try { msg = JSON.parse(text); } catch { msg = null; }
    if (!state.user) {
      // Primeira mensagem tem que ser a autenticação. O token nunca
      // vai em URL nem em log — só aqui, dentro do canal (WSS em HTTPS).
      const user = msg && msg.type === "auth" && typeof msg.token === "string"
        ? this.deps.userForToken(msg.token)
        : null;
      if (!user) {
        state.conn.sendJson({ type: "error", code: "unauthorized",
          message: "token inválido ou sessão expirada; entre novamente" });
        state.conn.close(1008, "unauthorized");
        return;
      }
      clearTimeout(state.authTimer);
      state.user = user;
      if (!this.connections.has(user.id)) this.connections.set(user.id, new Set());
      this.connections.get(user.id).add(state.conn);
      state.conn._audioState = state;
      this.deps.touchPresence(user.id);
      state.conn.sendJson({
        type: "ready",
        user: this.deps.publicUser(user.id) || user,
        audio: { format: "pcm_s16le", sampleRate: 16000, channels: 1, frameMs: 20, frameBytes: 640 },
        recordingEnabled: audit.recordingEnabled(),
      });
      // Se alguém já está transmitindo no escopo dele, ele entra
      // ouvindo no meio: recebe tx-start antes dos próximos frames
      // (o relay confere destinatários a cada frame).
      return;
    }
    // Já autenticado: mensagens de texto do cliente são ignoradas
    // (o controle é pelas APIs REST; escopo nunca vem do cliente).
  }

  _onBinary(state, buffer) {
    state.lastActivityAt = Date.now();
    if (!state.user) {
      state.conn.sendJson({ type: "error", code: "unauthorized",
        message: "autentique antes de enviar áudio" });
      state.conn.close(1008, "unauthorized");
      return;
    }
    const userId = state.user.id;
    this.deps.touchPresence(userId);

    if (buffer.length < FRAME_MIN_BYTES || buffer.length > FRAME_MAX_BYTES ||
        buffer.length % 2 !== 0) {
      this._reject(state, "tamanho de frame inválido");
      return;
    }
    // Taxa: balde de fichas em bytes.
    const now = Date.now();
    state.bucket = Math.min(BUCKET_CAPACITY_BYTES,
      state.bucket + ((now - state.bucketAt) / 1000) * BUCKET_REFILL_BYTES_PER_SEC);
    state.bucketAt = now;
    if (buffer.length > state.bucket) {
      this._reject(state, "taxa acima do limite");
      return;
    }
    // Floor: decidido pelo servidor, no escopo atual do transmissor.
    const floor = this.deps.floorOf(userId);
    if (!floor) {
      this._reject(state, "sem floor");
      return;
    }
    state.bucket -= buffer.length;

    let tx = this.transmissions.get(userId);
    if (tx && (tx.scope !== floor.scope || tx.callId !== (floor.callId || null))) {
      // Escopo trocou no meio (ex.: entrou em privado): encerra a
      // transmissão antiga antes de começar a nova.
      this._endTransmission(tx, "interrupted");
      tx = null;
    }
    if (!tx) tx = this._startTransmission(state, floor);
    tx.frames++;
    tx.bytes += buffer.length;
    tx.lastFrameAt = now;
    if (tx.recorder) {
      try { tx.recorder.write(buffer); } catch { tx.recorder = null; }
    }
    clearTimeout(tx.silenceTimer);
    tx.silenceTimer = setTimeout(
      () => this._endTransmission(tx, "silence"), SILENCE_END_MS);
    tx.silenceTimer.unref();

    this._relayFrame(tx, floor, buffer);
  }

  _reject(state, reason) {
    state.rejected++;
    const tx = state.user && this.transmissions.get(state.user.id);
    if (tx) tx.rejectedFrames++;
    // Log no servidor, no máximo 1x/min por conexão, sem segredos.
    const now = Date.now();
    if (now - state.rejectedLoggedAt > 60000) {
      state.rejectedLoggedAt = now;
      console.log(`[audio] frame descartado (${reason}) de ` +
        `${state.user ? state.user.name : "?"}; total na conexão: ${state.rejected}`);
    }
  }

  _startTransmission(state, floor) {
    const id = crypto.randomUUID();
    const peer = floor.scope === "private" ? this.deps.publicUser(floor.peerId) : null;
    const tx = {
      id,
      userId: state.user.id,
      speaker: { id: state.user.id, name: state.user.name, role: state.user.role },
      scope: floor.scope,
      callId: floor.callId || null,
      peer: peer ? { id: peer.id, name: peer.name } : null,
      startedAt: new Date(),
      frames: 0,
      bytes: 0,
      rejectedFrames: 0,
      listeners: new Set(),       // userIds que receberam tx-start
      listenerNames: new Map(),   // userId -> nome (auditoria)
      droppedFrames: 0,           // descartes por ouvinte lento
      recorder: null,
      silenceTimer: null,
      ended: false,
    };
    if (audit.recordingEnabled()) {
      try { tx.recorder = audit.startRecording(id); }
      catch (err) { console.log(`[audio] gravação indisponível: ${err.message}`); }
    }
    this.transmissions.set(tx.userId, tx);
    return tx;
  }

  _relayFrame(tx, floor, buffer) {
    const recipients = new Set(this.deps.recipientsOf(tx.userId, floor));
    recipients.delete(tx.userId); // nunca devolve ao transmissor
    // Quem deixou de ser destinatário (entrou em privado, saiu):
    // recebe tx-end e para de ouvir na hora.
    for (const listenerId of [...tx.listeners]) {
      if (!recipients.has(listenerId)) {
        this._sendToUser(listenerId, (conn) =>
          conn.sendJson({ type: "tx-end", fromId: tx.userId }));
        tx.listeners.delete(listenerId);
      }
    }
    for (const recipientId of recipients) {
      const conns = this.connections.get(recipientId);
      if (!conns || !conns.size) continue; // sem canal de áudio aberto
      if (!tx.listeners.has(recipientId)) {
        tx.listeners.add(recipientId);
        const u = this.deps.publicUser(recipientId);
        tx.listenerNames.set(recipientId, u ? u.name : recipientId);
        this._sendToUser(recipientId, (conn) => conn.sendJson({
          type: "tx-start",
          from: tx.speaker.name,
          fromId: tx.userId,
          scope: tx.scope,
        }));
      }
      for (const conn of conns) {
        if (conn.bufferedAmount > SLOW_LISTENER_CLOSE_BYTES) {
          conn.close(1008, "ouvinte lento demais");
          continue;
        }
        if (conn.bufferedAmount > SLOW_LISTENER_DROP_BYTES) {
          tx.droppedFrames++; // protege os demais ouvintes do atraso
          continue;
        }
        conn.sendBinary(buffer);
      }
    }
  }

  _sendToUser(userId, send) {
    const conns = this.connections.get(userId);
    if (!conns) return;
    for (const conn of conns) send(conn);
  }

  // Encerra a transmissão de um usuário (floor liberado, chamada
  // encerrada, prioridade da central, saída...). reason interno:
  // "floor-released" | "silence" = fim normal; demais = interrompida.
  endTransmission(userId, reason = "floor-released") {
    const tx = this.transmissions.get(userId);
    if (tx) this._endTransmission(tx, reason);
  }

  _endTransmission(tx, reason) {
    if (tx.ended) return;
    tx.ended = true;
    clearTimeout(tx.silenceTimer);
    if (this.transmissions.get(tx.userId) === tx)
      this.transmissions.delete(tx.userId);
    for (const listenerId of tx.listeners)
      this._sendToUser(listenerId, (conn) =>
        conn.sendJson({ type: "tx-end", fromId: tx.userId }));
    let recording = null;
    if (tx.recorder) {
      tx.recorder.close();
      recording = tx.recorder.file;
    }
    const endedAt = new Date();
    const normal = reason === "floor-released" || reason === "silence";
    const result = !normal
      ? "interrupted"
      : tx.listenerNames.size ? "delivered" : "no-listeners";
    try {
      audit.appendAudit({
        id: tx.id,
        startedAt: tx.startedAt.toISOString(),
        endedAt: endedAt.toISOString(),
        durationMs: endedAt - tx.startedAt,
        speaker: tx.speaker,
        scope: tx.scope,
        peer: tx.peer,
        callId: tx.callId,
        frames: tx.frames,
        bytes: tx.bytes,
        rejectedFrames: tx.rejectedFrames,
        droppedFrames: tx.droppedFrames,
        listeners: tx.listenerNames.size,
        listenerNames: [...tx.listenerNames.values()],
        result,
        endReason: reason,
        recording,
      });
    } catch (err) {
      console.log(`[audio] falha ao gravar auditoria: ${err.message}`);
    }
  }

  _onClose(state) {
    clearTimeout(state.authTimer);
    clearInterval(state.pingTimer);
    if (!state.user) return;
    const set = this.connections.get(state.user.id);
    if (set) {
      set.delete(state.conn);
      if (!set.size) this.connections.delete(state.user.id);
    }
    // Última conexão do transmissor caiu no meio da fala: interrompe.
    if (!this.hasConnection(state.user.id))
      this.endTransmission(state.user.id, "disconnected");
  }

  // Usuário saiu da sala (leave/timeout): encerra transmissão e fecha
  // os canais de áudio dele.
  userGone(userId) {
    this.endTransmission(userId, "disconnected");
    const set = this.connections.get(userId);
    if (set) for (const conn of [...set]) conn.close(1001, "sessao encerrada");
    this.connections.delete(userId);
  }
}

module.exports = { AudioRelay, FRAME_MIN_BYTES, FRAME_MAX_BYTES };
