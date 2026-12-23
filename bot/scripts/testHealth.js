// GET /api/health answers over real HTTP, without any credentials. Run: node scripts/testHealth.js
const assert = require("assert");
const { App } = require("@microsoft/teams.apps");
const health = require("../health");

(async () => {
  const quiet = { child() { return this; }, debug() {}, info() {}, warn() {}, error() {}, log() {} };
  const app = new App({ logger: quiet });
  health.register(app);
  const port = 20000 + Math.floor(Math.random() * 20000);
  await app.start(port);
  const res = await fetch(`http://127.0.0.1:${port}/api/health`);
  assert.strictEqual(res.status, 200); assert.deepStrictEqual(await res.json(), { status: "ok" });
  const msg = await fetch(`http://127.0.0.1:${port}/api/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  assert.strictEqual(msg.status, 401); // the bot endpoint itself still needs Teams' token
  await app.stop();
  console.log("health tests passed");
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
