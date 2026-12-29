// Auditoria de transmissões de voz (pedido da central):
// - Cada transmissão ao vivo vira uma linha JSON em data/audit.jsonl
//   (quem falou, quando, escopo, par no privado, duração, frames,
//   bytes, ouvintes alcançados e resultado). Sem segredos, sem token.
// - Rotação por tamanho: ao passar do limite (padrão 5 MB, variável
//   AUDIT_MAX_BYTES), gira audit.jsonl -> .1 -> .2 (mantém 3 arquivos).
// - Gravação de áudio DESLIGADA por padrão. Só com RECORD_AUDIO=1 o
//   servidor guarda um WAV por transmissão em data/recordings/<id>.wav,
//   ligado ao registro pelo campo `recording`, com retenção de
//   RECORDING_RETENTION_DAYS dias (padrão 7) e limpeza automática.
//   Antes de ligar em produção, leia o aviso de consentimento /
//   legislação trabalhista e privacidade no README.
const fs = require("fs");
const path = require("path");
const store = require("./store");

const AUDIT_FILE = path.join(store.DATA_DIR, "audit.jsonl");
const RECORDINGS_DIR = path.join(store.DATA_DIR, "recordings");
const ROTATED = [AUDIT_FILE, AUDIT_FILE + ".1", AUDIT_FILE + ".2"]; // 3 arquivos

function auditMaxBytes() {
  const n = Number(process.env.AUDIT_MAX_BYTES);
  return Number.isFinite(n) && n > 0 ? n : 5 * 1024 * 1024;
}
function recordingEnabled() {
  return process.env.RECORD_AUDIO === "1";
}
function recordingRetentionDays() {
  const n = Number(process.env.RECORDING_RETENTION_DAYS);
  return Number.isFinite(n) && n > 0 ? n : 7;
}

function rotateIfNeeded(incomingBytes) {
  let size = 0;
  try { size = fs.statSync(AUDIT_FILE).size; } catch { return; }
  if (size + incomingBytes <= auditMaxBytes()) return;
  try { fs.unlinkSync(ROTATED[2]); } catch {}
  try { fs.renameSync(ROTATED[1], ROTATED[2]); } catch {}
  try { fs.renameSync(ROTATED[0], ROTATED[1]); } catch {}
}

function appendAudit(entry) {
  const line = JSON.stringify(entry) + "\n";
  fs.mkdirSync(store.DATA_DIR, { recursive: true });
  rotateIfNeeded(Buffer.byteLength(line));
  fs.appendFileSync(AUDIT_FILE, line);
  return entry;
}

// Lê todos os arquivos (atual + rotacionados), mais recentes primeiro.
// Linhas corrompidas são ignoradas (nunca derruba a consulta).
function readAll() {
  const entries = [];
  for (const file of ROTATED) {
    let text;
    try { text = fs.readFileSync(file, "utf8"); } catch { continue; }
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try { entries.push(JSON.parse(line)); } catch {}
    }
  }
  entries.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
  return entries;
}

function normalize(value) {
  return String(value || "")
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .trim().toLowerCase();
}

// Filtros: from/to (ISO, sobre startedAt), person (nome parcial sem
// acento/caixa, ou id exato — casa quem falou OU o par do privado),
// limit. Retorna { total, transmissions } já ordenado (recente 1º).
function listAudit({ from, to, person, limit = 100 } = {}) {
  const fromMs = from ? Date.parse(from) : NaN;
  const toMs = to ? Date.parse(to) : NaN;
  const needle = person ? normalize(person) : "";
  const filtered = readAll().filter((e) => {
    const started = Date.parse(e.startedAt);
    if (Number.isFinite(fromMs) && started < fromMs) return false;
    if (Number.isFinite(toMs) && started > toMs) return false;
    if (needle) {
      const people = [e.speaker, e.peer].filter(Boolean);
      const hit = people.some((p) =>
        p.id === person || normalize(p.name).includes(needle));
      if (!hit) return false;
    }
    return true;
  });
  const capped = Math.max(1, Math.min(Number(limit) || 100, 1000));
  return { total: filtered.length, transmissions: filtered.slice(0, capped) };
}

function getAudit(id) {
  return readAll().find((e) => e.id === id) || null;
}

function csvCell(value) {
  const text = value == null ? "" : String(value);
  return /[",\n;]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
}

// CSV com ; como separador (abre direto no Excel em pt-BR).
function auditToCsv(transmissions) {
  const header = [
    "id", "inicio", "fim", "duracao_ms", "quem_falou", "papel",
    "escopo", "par", "frames", "bytes", "ouvintes", "resultado", "gravacao",
  ].join(";");
  const lines = transmissions.map((e) => [
    e.id, e.startedAt, e.endedAt, e.durationMs,
    e.speaker?.name, e.speaker?.role, e.scope, e.peer?.name || "",
    e.frames, e.bytes, e.listeners, e.result, e.recording || "",
  ].map(csvCell).join(";"));
  return [header, ...lines].join("\n") + "\n";
}

// ----- gravação WAV (só com RECORD_AUDIO=1) -----
// PCM 16-bit little-endian, 16000 Hz, mono — o mesmo formato do canal.
const SAMPLE_RATE = 16000;
function wavHeader(dataBytes) {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "latin1");
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write("WAVE", 8, "latin1");
  header.write("fmt ", 12, "latin1");
  header.writeUInt32LE(16, 16);        // tamanho do chunk fmt
  header.writeUInt16LE(1, 20);         // PCM
  header.writeUInt16LE(1, 22);         // mono
  header.writeUInt32LE(SAMPLE_RATE, 24);
  header.writeUInt32LE(SAMPLE_RATE * 2, 28); // bytes/s
  header.writeUInt16LE(2, 32);         // block align
  header.writeUInt16LE(16, 34);        // bits por amostra
  header.write("data", 36, "latin1");
  header.writeUInt32LE(dataBytes, 40);
  return header;
}

function recordingPath(id) {
  // id é gerado pelo servidor (UUID); basename por segurança extra.
  return path.join(RECORDINGS_DIR, path.basename(String(id)) + ".wav");
}

// Gravador em streaming: escreve header provisório + PCM conforme os
// frames chegam e corrige os tamanhos do header ao fechar. Se o
// processo cair no meio, o WAV pode ficar com header provisório —
// limitação conhecida (ver README).
function startRecording(id) {
  fs.mkdirSync(RECORDINGS_DIR, { recursive: true });
  const file = recordingPath(id);
  const fd = fs.openSync(file, "w");
  fs.writeSync(fd, wavHeader(0));
  let dataBytes = 0;
  let closed = false;
  return {
    file: path.basename(file),
    write(chunk) {
      if (closed) return;
      fs.writeSync(fd, chunk);
      dataBytes += chunk.length;
    },
    close() {
      if (closed) return;
      closed = true;
      try {
        fs.writeSync(fd, wavHeader(dataBytes), 0, 44, 0);
        fs.closeSync(fd);
      } catch {}
    },
  };
}

// Apaga gravações além da retenção (pela data do arquivo). O registro
// de auditoria permanece; o download passa a responder 404.
let lastSweepAt = 0;
function sweepRecordings(force = false) {
  const now = Date.now();
  if (!force && now - lastSweepAt < 60 * 60 * 1000) return 0; // no máx. 1x/hora
  lastSweepAt = now;
  const cutoff = now - recordingRetentionDays() * 24 * 60 * 60 * 1000;
  let removed = 0;
  let names = [];
  try { names = fs.readdirSync(RECORDINGS_DIR); } catch { return 0; }
  for (const name of names) {
    if (!name.endsWith(".wav")) continue;
    const full = path.join(RECORDINGS_DIR, name);
    try {
      if (fs.statSync(full).mtimeMs < cutoff) { fs.unlinkSync(full); removed++; }
    } catch {}
  }
  return removed;
}

module.exports = {
  AUDIT_FILE, RECORDINGS_DIR,
  appendAudit, listAudit, getAudit, auditToCsv,
  recordingEnabled, recordingRetentionDays,
  startRecording, recordingPath, sweepRecordings,
};
