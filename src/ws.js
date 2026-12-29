// WebSocket mínimo (RFC 6455) só com a biblioteca padrão do Node —
// sem dependências novas. Implementa o suficiente para o canal de
// áudio do Sentinela PTT:
// - handshake de upgrade (Sec-WebSocket-Accept)
// - frames de texto e binários, com fragmentação (FIN=0 + continuações)
// - máscara obrigatória nos frames do cliente (regra do RFC)
// - ping -> pong automático, pong, close (eco + encerramento)
// - limites de tamanho para um cliente malcomportado não derrubar o
//   servidor nem estourar a memória
//
// Não implementa (não precisamos): extensões (permessage-deflate),
// subprotocolos, frames de controle fragmentados (proibidos pelo RFC).
const crypto = require("crypto");

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const OP = { CONTINUATION: 0x0, TEXT: 0x1, BINARY: 0x2, CLOSE: 0x8, PING: 0x9, PONG: 0xa };
const MAX_PAYLOAD = 64 * 1024; // frame/mensagem maior que isso = fecha

function acceptKey(key) {
  return crypto.createHash("sha1").update(key + GUID).digest("base64");
}

// Frame do servidor para o cliente: nunca mascarado.
function encodeFrame(opcode, payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), "utf8");
  const len = data.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = 0x80 | opcode; // FIN=1
  return Buffer.concat([header, data]);
}

class WsConnection {
  // socket: net.Socket já após o handshake HTTP de upgrade.
  // callbacks: onText(string), onBinary(Buffer), onClose(code), onPong()
  constructor(socket, callbacks = {}) {
    this.socket = socket;
    this.callbacks = callbacks;
    this.buffer = Buffer.alloc(0);
    this.fragments = null; // { opcode, chunks: [], size } mensagem fragmentada
    this.closed = false;
    this.closeSent = false;

    socket.on("data", (chunk) => this._onData(chunk));
    socket.on("close", () => this._emitClose(1006));
    socket.on("error", () => this._emitClose(1006));
  }

  get bufferedAmount() {
    return this.socket.writableLength || 0;
  }

  sendText(text) {
    if (this.closed) return false;
    return this.socket.write(encodeFrame(OP.TEXT, text));
  }
  sendJson(obj) {
    return this.sendText(JSON.stringify(obj));
  }
  sendBinary(buffer) {
    if (this.closed) return false;
    return this.socket.write(encodeFrame(OP.BINARY, buffer));
  }
  ping() {
    if (!this.closed) this.socket.write(encodeFrame(OP.PING, Buffer.alloc(0)));
  }

  // Fecha com código/motivo (motivo curto, sem segredos) e encerra o TCP.
  close(code = 1000, reason = "") {
    if (this.closed) return;
    if (!this.closeSent) {
      this.closeSent = true;
      const reasonBuf = Buffer.from(String(reason).slice(0, 100), "utf8");
      const payload = Buffer.alloc(2 + reasonBuf.length);
      payload.writeUInt16BE(code, 0);
      reasonBuf.copy(payload, 2);
      try { this.socket.write(encodeFrame(OP.CLOSE, payload)); } catch {}
    }
    this.closed = true;
    // Dá um instante para o frame de close sair antes de derrubar o TCP.
    setTimeout(() => { try { this.socket.destroy(); } catch {} }, 50).unref();
    this._emitClose(code);
  }

  _emitClose(code) {
    if (this._closeEmitted) return;
    this._closeEmitted = true;
    this.closed = true;
    if (this.callbacks.onClose) this.callbacks.onClose(code);
  }

  _fail(code, reason) {
    this.close(code, reason);
  }

  _onData(chunk) {
    if (this.closed) return;
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    // Consome quantos frames completos houver no buffer.
    while (true) {
      const frame = this._tryParseFrame();
      if (!frame) return; // incompleto: espera mais bytes (ou já fechou)
      if (!this._handleFrame(frame)) return; // fechou
    }
  }

  // Retorna { fin, opcode, payload } ou null se ainda faltam bytes.
  // Erro de protocolo fecha a conexão e retorna null.
  _tryParseFrame() {
    const buf = this.buffer;
    if (buf.length < 2) return null;
    const fin = (buf[0] & 0x80) !== 0;
    const rsv = buf[0] & 0x70;
    const opcode = buf[0] & 0x0f;
    const masked = (buf[1] & 0x80) !== 0;
    let len = buf[1] & 0x7f;
    let offset = 2;
    if (rsv) { this._fail(1002, "rsv"); return null; }
    if (!masked) { this._fail(1002, "frame sem mascara"); return null; } // RFC: cliente mascara sempre
    if (len === 126) {
      if (buf.length < offset + 2) return null;
      len = buf.readUInt16BE(offset);
      offset += 2;
    } else if (len === 127) {
      if (buf.length < offset + 8) return null;
      const big = buf.readBigUInt64BE(offset);
      offset += 8;
      if (big > BigInt(MAX_PAYLOAD)) { this._fail(1009, "mensagem grande demais"); return null; }
      len = Number(big);
    }
    if (len > MAX_PAYLOAD) { this._fail(1009, "mensagem grande demais"); return null; }
    if (opcode >= 0x8 && (!fin || len > 125)) {
      this._fail(1002, "controle invalido");
      return null;
    }
    if (buf.length < offset + 4 + len) return null; // máscara + payload
    const mask = buf.subarray(offset, offset + 4);
    offset += 4;
    const payload = Buffer.alloc(len);
    for (let i = 0; i < len; i++) payload[i] = buf[offset + i] ^ mask[i % 4];
    this.buffer = buf.subarray(offset + len);
    return { fin, opcode, payload };
  }

  // Retorna false se a conexão fechou.
  _handleFrame({ fin, opcode, payload }) {
    switch (opcode) {
      case OP.PING:
        if (!this.closed) this.socket.write(encodeFrame(OP.PONG, payload));
        return true;
      case OP.PONG:
        if (this.callbacks.onPong) this.callbacks.onPong();
        return true;
      case OP.CLOSE: {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
        if (!this.closeSent) {
          this.closeSent = true;
          try { this.socket.write(encodeFrame(OP.CLOSE, payload)); } catch {}
        }
        this.closed = true;
        setTimeout(() => { try { this.socket.destroy(); } catch {} }, 50).unref();
        this._emitClose(code);
        return false;
      }
      case OP.TEXT:
      case OP.BINARY: {
        if (this.fragments) { this._fail(1002, "fragmentacao invalida"); return false; }
        if (fin) return this._deliver(opcode, payload);
        this.fragments = { opcode, chunks: [payload], size: payload.length };
        return true;
      }
      case OP.CONTINUATION: {
        if (!this.fragments) { this._fail(1002, "continuacao sem inicio"); return false; }
        this.fragments.chunks.push(payload);
        this.fragments.size += payload.length;
        if (this.fragments.size > MAX_PAYLOAD) {
          this._fail(1009, "mensagem grande demais");
          return false;
        }
        if (!fin) return true;
        const { opcode: original, chunks } = this.fragments;
        this.fragments = null;
        return this._deliver(original, Buffer.concat(chunks));
      }
      default:
        this._fail(1002, "opcode desconhecido");
        return false;
    }
  }

  _deliver(opcode, payload) {
    if (opcode === OP.TEXT) {
      if (this.callbacks.onText) this.callbacks.onText(payload.toString("utf8"));
    } else if (this.callbacks.onBinary) {
      this.callbacks.onBinary(payload);
    }
    return !this.closed;
  }
}

// Faz o handshake de upgrade. Retorna a WsConnection ou null (já
// respondeu erro HTTP e destruiu o socket).
function handleUpgrade(req, socket, head, callbacks) {
  const key = req.headers["sec-websocket-key"];
  const version = req.headers["sec-websocket-version"];
  if (!key || version !== "13") {
    socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return null;
  }
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n" +
    "Upgrade: websocket\r\n" +
    "Connection: Upgrade\r\n" +
    `Sec-WebSocket-Accept: ${acceptKey(key)}\r\n` +
    "\r\n");
  socket.setNoDelay(true); // áudio ao vivo: nada de Nagle segurando frame
  const conn = new WsConnection(socket, callbacks);
  if (head && head.length) conn._onData(head);
  return conn;
}

module.exports = { handleUpgrade, WsConnection, encodeFrame, acceptKey, OP, MAX_PAYLOAD };
