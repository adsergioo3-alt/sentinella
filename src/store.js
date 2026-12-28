// Guarda sala e usuários num arquivo JSON (sem banco de dados)
const fs = require("fs");
const path = require("path");

const FILE = path.join(__dirname, "..", "data", "state.json");

function load() {
  try {
    return JSON.parse(fs.readFileSync(FILE, "utf8"));
  } catch {
    return { room: { id: "geral", name: "Sala Geral" }, users: [] };
  }
}

function save(state) {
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

module.exports = { load, save, upsertUser };
