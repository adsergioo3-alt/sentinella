// Regressão v1.7.0: PTT web por toque alternado (um toque liga, o
// seguinte desliga), botão compacto e layout lite. Não pode voltar
// ao modelo de segurar apertado nem prender microfone/floor.
const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const app = fs.readFileSync(path.join(root, "public", "app.js"), "utf8");
const html = fs.readFileSync(path.join(root, "public", "index.html"), "utf8");
const css = fs.readFileSync(path.join(root, "public", "style.css"), "utf8");

test("botão compacto com estado visual e texto de toque alternado", () => {
  assert.match(html, /id="pttBtn"[^>]*aria-pressed="false"/);
  assert.match(html, /id="pttLabel">Toque para falar</);
  assert.match(html, /id="pttSub">um toque liga · outro desliga</);
  assert.match(html, /id="speakerBanner"/);
  assert.match(css, /#pttBtn\s*\{[^}]*width: 152px; height: 152px;/s);
  assert.match(css, /body\.operator #pttBtn\s*\{[^}]*height: 58px;/s);
  assert.match(css, /#pttBtn\.transmitting/);
  assert.match(app, /"Transmitindo"/);
  assert.match(app, /"toque para parar"/);
  assert.match(app, /btn\.setAttribute\("aria-pressed", on \? "true" : "false"\)/);
});

test("um toque liga e o toque seguinte desliga, sem segurar", () => {
  assert.match(app, /function toggleTalk\(source = "toque"\)/);
  assert.match(app, /btn\.addEventListener\("click", \(\) => toggleTalk\("toque"\)\)/);
  assert.match(app, /if \(pttOn \|\| transmitting \|\|/);
  assert.match(app, /stopTalk\(source === "espaço" \? "tecla espaço" : "toque seguinte"\)/);
  assert.match(app, /startTalk\(source\)/);
  assert.doesNotMatch(app, /pttHeld/);
  assert.doesNotMatch(app, /btn\.addEventListener\("pointerdown"/);
  assert.doesNotMatch(app, /btn\.addEventListener\("pointerup"/);
  assert.doesNotMatch(app + html, /SEGURE PARA|Segure o botão|Segure para/);
});

test("floor negado não captura microfone e limpa o estado ligado", () => {
  const denied = app.slice(app.indexOf("if (!r.granted)"));
  assert.match(denied.slice(0, 520), /pttOn = false;/);
  assert.match(denied.slice(0, 520), /microfone não capturado/);
  assert.doesNotMatch(denied.slice(0, 520), /setMic\(true\)|requestMicStream/);
  assert.ok(app.indexOf("await setMic(true)") > app.indexOf("PTT: floor concedido"));
});

test("desligar libera mic e floor; falha de mic devolve o floor", () => {
  assert.match(app, /async function stopTalk\(reason = "toque seguinte"\)/);
  assert.match(app, /await setMic\(false\); \/\/ para a captura e libera o microfone/);
  assert.match(app, /post\("\/api\/v1\/ptt\/stop"\)/);
  assert.match(app, /const micOk = await setMic\(true\)/);
  assert.match(app, /if \(!micOk\) \{[\s\S]*?post\("\/api\/v1\/ptt\/stop"\)/);
  assert.match(app, /stopMicStream\(stream, "fim da transmissão"\)/);
});

test("cancelamento durante pedido/captura não deixa transmissão presa", () => {
  assert.match(app, /let pttSeq = 0;/);
  assert.match(app, /if \(!pttOn \|\| seq !== pttSeq\) \{[\s\S]*?post\("\/api\/v1\/ptt\/stop"\)/);
  assert.match(app, /transmissão desligada durante a captura/);
});

test("limite de 60s, queda de conexão e perda de floor desligam", () => {
  assert.match(app, /const PTT_MAX_MS = 60_000;/);
  assert.match(app, /limite de 60s de transmissão contínua atingido/);
  assert.match(app, /stopTalk\("limite de 60s"\)/);
  assert.match(app, /conexão de áudio caiu; encerrando transmissão/);
  assert.match(app, /resetPttToggle\("floor geral perdido ou liberado"\)/);
  assert.match(app, /resetPttToggle\("floor privado perdido ou liberado"\)/);
  assert.match(app, /resetPttToggle\("página fechando"\)/);
  assert.match(app, /stopTalk\("página oculta"\)/);
});

test("espaço alterna uma vez, sem repeat, modal ou campo de texto", () => {
  assert.match(app, /e\.code !== "Space" \|\| e\.repeat/);
  assert.match(app, /\$\("logsOverlay"\)\.hidden \|\| !\$\("auditOverlay"\)\.hidden/);
  assert.match(app, /input, textarea, select, \[contenteditable='true'\]/);
  assert.match(app, /toggleTalk\("espaço"\)/);
  assert.doesNotMatch(app, /addEventListener\("keyup"/);
});

test("logs registram ligar/desligar por toque", () => {
  assert.match(app, /PTT: toque para falar/);
  assert.match(app, /PTT: transmissão ligada por toque; toque novamente para parar\./);
  assert.match(app, /PTT: toque para parar/);
  assert.match(app, /PTT: transmissão desligada/);
});
