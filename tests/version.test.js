// Garante sincronia da versão: package.json é a fonte única; servidor
// (/health e /config) e layout (selo de versão) mostram a mesma.
const { test, before, after } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const pkg = require("../package.json");
let base, server;
process.env.SENTINELA_DATA_DIR = fs.mkdtempSync(
  path.join(require("node:os").tmpdir(), "sentinela-version-"));
before(async () => {
  server = require("../src/server");
  await new Promise((r) => server.listen(0, r));
  base = `http://localhost:${server.address().port}`;
});
after(() => server.close());

test("versão sincronizada: package.json, /health, /config e layout", async () => {
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
  const lock = require("../package-lock.json");
  assert.equal(lock.version, pkg.version);
  assert.equal(lock.packages[""].version, pkg.version);

  const health = await (await fetch(`${base}/api/v1/health`)).json();
  assert.equal(health.version, pkg.version);

  const config = await (await fetch(`${base}/api/v1/config`)).json();
  assert.equal(config.version, pkg.version);

  const html = fs.readFileSync(path.join(__dirname, "..", "public", "index.html"), "utf8");
  assert.match(html, /id="versionBadge"/);
  assert.match(html, /id="versionFooter"/);
  const app = fs.readFileSync(path.join(__dirname, "..", "public", "app.js"), "utf8");
  assert.match(app, /showVersion\(c\.version\)/); // layout busca do servidor
});
