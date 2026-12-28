// Guarda sala, usuários, registro de chamadas, nomes conhecidos e
// metadados das mensagens de voz num arquivo JSON (sem banco de dados).
// O registro de chamadas guarda só metadados (quem chamou quem,
// início/entrega/fim) — nunca áudio. O áudio das mensagens de voz fica
// em arquivos separados sob data/messages/ (apagado ao ouvir, cancelar
// ou expirar); aqui ficam só os metadados (status, horários, tamanho).
//
// SENTINELA_DATA_DIR permite apontar os dados para outra pasta
// (usado pelos testes para não sujar os dados reais).
const fs = require("fs");
const path = require("path");

const DATA_DIR = process.env.SENTINELA_DATA_DIR
  ? path.resolve(process.env.SENTINELA_DATA_DIR)
  : path.join(__dirname, "..", "data");
const FILE = path.join(DATA_DIR, "state.json");
const MESSAGES_DIR = path.join(DATA_DIR, "messages");
const CALL_LOG_LIMIT = 200; // mantém só as 200 chamadas mais recentes
const MESSAGE_LIMIT = 500;  // metadados de mensagens mais recentes
const KNOWN_NAME_LIMIT = 500;

function emptyState() {
  return {
    room: { id: "geral", name: "Sala Geral" },
    users: [], callLog: [], knownNames: [], messages: [],
  };
}

function load() {
  try {
    const state = JSON.parse(fs.readFileSync(FILE, "utf8"));
    if (!Array.isArray(state.users)) state.users = [];
    if (!Array.isArray(state.callLog)) state.callLog = [];
    if (!Array.isArray(state.knownNames)) state.knownNames = [];
    if (!Array.isArray(state.messages)) state.messages = [];
    if (!state.room) state.room = { id: "geral", name: "Sala Geral" };
    return state;
  } catch {
    return emptyState();
  }
}

function save(state) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify(state, null, 2));
}

function upsertUser(user) {
  const state = load();
  const i = state.users.findIndex((u) => u.id === user.id);
  if (i >= 0) state.users[i] = { ...state.users[i], ...user };
  else state.users.push(user);
  save(state);
  return state;
}

function appendCallLog(entry) {
  const state = load();
  state.callLog.push(entry);
  if (state.callLog.length > CALL_LOG_LIMIT)
    state.callLog = state.callLog.slice(-CALL_LOG_LIMIT);
  save(state);
  return entry;
}

function updateCallLog(id, patch) {
  const state = load();
  const entry = state.callLog.find((c) => c.id === id);
  if (entry) { Object.assign(entry, patch); save(state); }
  return entry || null;
}

// Cadastro leve de nomes de colaboradores já vistos (ou para quem a
// central já enviou mensagem). Sem contas nem senhas: serve para a
// central enviar mensagem de voz para quem está offline pelo nome.
// A identidade continua sendo nome + PIN compartilhado da sala.
function upsertKnownName(name, normalized, seenAt) {
  const state = load();
  const entry = state.knownNames.find((k) => k.normalized === normalized);
  if (entry) {
    entry.name = name;
    if (seenAt) entry.lastSeen = seenAt;
  } else {
    state.knownNames.push({ name, normalized, lastSeen: seenAt || null });
    if (state.knownNames.length > KNOWN_NAME_LIMIT)
      state.knownNames = state.knownNames.slice(-KNOWN_NAME_LIMIT);
  }
  save(state);
  return state.knownNames;
}

function listKnownNames() {
  return load().knownNames;
}

// ----- mensagens de voz (metadados; áudio em MESSAGES_DIR) -----
function addMessage(message) {
  const state = load();
  state.messages.push(message);
  if (state.messages.length > MESSAGE_LIMIT)
    state.messages = state.messages.slice(-MESSAGE_LIMIT);
  save(state);
  return message;
}

function getMessage(id) {
  return load().messages.find((m) => m.id === id) || null;
}

function listMessages() {
  return load().messages;
}

function updateMessage(id, patch) {
  const state = load();
  const entry = state.messages.find((m) => m.id === id);
  if (entry) { Object.assign(entry, patch); save(state); }
  return entry || null;
}

// Remove metadados antigos já encerrados (ouvida/cancelada/expirada)
// além do prazo de retenção. O áudio já foi apagado na transição.
function purgeMessages(cutoffMs) {
  const state = load();
  const before = state.messages.length;
  state.messages = state.messages.filter((m) => {
    if (m.status === "pending" || m.status === "delivered") return true;
    const ref = Date.parse(m.playedAt || m.cancelledAt || m.expiredAt || m.createdAt);
    return Number.isNaN(ref) || ref >= cutoffMs;
  });
  if (state.messages.length !== before) save(state);
  return before - state.messages.length;
}

module.exports = {
  load, save, upsertUser, appendCallLog, updateCallLog,
  upsertKnownName, listKnownNames,
  addMessage, getMessage, listMessages, updateMessage, purgeMessages,
  DATA_DIR, MESSAGES_DIR,
};
