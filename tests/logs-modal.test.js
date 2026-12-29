// Modal de logs de diagnóstico do cliente web: botão/modal existem,
// buffer circular limitado e nenhum segredo (PIN, senha, token) é
// registrado — nem por interpolação direta, nem sem máscara.
const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const html = fs.readFileSync(path.join(__dirname, "..", "public", "index.html"), "utf8");
const app = fs.readFileSync(path.join(__dirname, "..", "public", "app.js"), "utf8");
const css = fs.readFileSync(path.join(__dirname, "..", "public", "style.css"), "utf8");

test("botão Logs sempre visível e modal com copiar/baixar/limpar", () => {
  for (const id of ["logsBtn", "logsOverlay", "logsModal", "logsView",
    "logsCloseBtn", "logsCopyBtn", "logsDownloadBtn", "logsClearBtn", "logsAutoScroll"])
    assert.match(html, new RegExp(`id="${id}"`), id);
  assert.match(css, /#logsBtn \{ position: fixed/); // sempre visível
  assert.match(app, /"Escape"/);                     // fecha no Esc
  assert.match(app, /e\.target === \$\("logsOverlay"\)/); // fecha clicando fora
  assert.match(app, /navigator\.clipboard\.writeText/);
  assert.match(app, /sentinela-logs-/);              // download .txt
});

test("buffer circular de 300 entradas com horário e nível", () => {
  assert.match(app, /const LOG_MAX = 300;/);
  assert.match(app, /while \(logEntries\.length > LOG_MAX\) logEntries\.shift\(\);/);
  assert.match(app, /\[info\]|\[aviso\]|\[erro\]|logMsg\("info"|logMsg\("aviso"|logMsg\("erro"/);
});

test("eventos de diagnóstico são registrados (SSE, floor, WebRTC, privado)", () => {
  for (const trecho of ["SSE conectado", "SSE caiu", "Floor geral", "floor concedido",
    "floor negado", "criando peer", "offer enviada", "offer recebida",
    "answer enviada", "answer recebida", "candidato ICE", "track remota recebida",
    "Microfone aberto", "Microfone mudo", "Chamada privada", "getUserMedia falhou",
    "autoplay do áudio remoto bloqueado"])
    assert.ok(app.includes(trecho), trecho);
});

test("nenhum segredo é logado", () => {
  // Nenhuma chamada de log interpola token/PIN/senha nem lê os campos.
  for (const line of app.split("\n")) {
    if (/log(Info|Warn|Error|Msg)\(/.test(line)) {
      assert.doesNotMatch(line, /me\.token|joined\.token|\$\("pin"\)|\$\("operatorPassword"\)/,
        line.trim());
    }
  }
  // A máscara cobre Bearer, query token/pin/password e IP completo.
  const fn = app.match(/function sanitizeLog\(value\) \{[\s\S]*?\n\}/)[0];
  const sanitizeLog = eval(`(${fn})`);
  assert.equal(sanitizeLog("Authorization: Bearer abc.def-123"), "Authorization: Bearer ***");
  assert.equal(sanitizeLog("/events?token=segredo&cursor=3"), "/events?token=***&cursor=3");
  assert.equal(sanitizeLog("pin=1234 password=abc"), "pin=*** password=***");
  assert.equal(sanitizeLog("candidato 192.168.10.25 udp"), "candidato 192.168.*.* udp");
});
