// Admin reset API: the key check, everything is deleted (storage and memory), and the bot works again afterwards.
// Runs the real HTTP route on a local port, with temp data. Run: node scripts/testReset.js
if (!process.env.SNACK_TEST_MONGO) process.env.MONGODB_URI = ""; // never touch a real database (see testGroups.js)
const assert = require("assert"), os = require("os"), path = require("path"), fs = require("fs");
process.env.BOT_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "rst-bot-"));
process.env.POLL_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "rst-poll-"));
process.env.HR_USER_ID = "hr1";
const KEY = "0123456789abcdef".repeat(4);

const { App } = require("@microsoft/teams.apps");
const store = require("../../poll/store"), scope = require("../../poll/scope"), polls = require("../../poll/poll");
const announce = require("../../poll/announce"), santa = require("../../poll/santa"), settings = require("../../poll/settings");
const groups = require("../groups"), actions = require("../teamsActions"), reset = require("../adminReset");
const { internals } = require("../commands");

const act = (conv, type, from) => ({ activity: { from: { id: from, name: from }, conversation: { id: conv, conversationType: type, tenantId: "t1" } }, api: {}, send: async () => {} });

(async () => {
  // Every stored name in the code is on the list that gets cleared.
  const known = new Set([...store.GROUP_DATA, ...store.GLOBAL_DATA]);
  for (const dir of [path.join(__dirname, ".."), path.join(__dirname, "../../poll")]) {
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".js") && !x.startsWith("test") && x !== "store.js")) {
      for (const m of fs.readFileSync(path.join(dir, f), "utf8").matchAll(/\b(?:col|doc)\((["'])([\w-]+)\1/g)) assert.ok(known.has(m[2]), `${f}: "${m[2]}" is missing from GROUP_DATA / GLOBAL_DATA in poll/store.js`);
    }
  }

  const fill = async () => {
    await actions.noteActivity(act("dm1", "personal", "hr1"));
    const A = (await groups.add(act("convA", "groupChat", "hr1").activity)).group, B = (await groups.add(act("convB", "groupChat", "hr1").activity)).group;
    for (const g of [A, B]) await scope.run(g, async () => {
      await polls.createCustomPoll({ question: "Q?", options: ["a", "b"], createdBy: { userId: "hr1" } });
      await polls.setSchedule("weekly", "close", "Tuesday", "11:00"); await settings.setDelivery("dm");
      await announce.add({ text: "x", time: "10:00", days: ["mon"] }); await santa.createEvent({ title: "S", createdBy: { userId: "hr1" } });
    });
    await internals.feedbackCmd(act("dm1", "personal", "hr1"), [null, "good"]);
    return [A, B];
  };
  const [A, B] = await fill();

  // Off without a key, or with a weak one
  for (const k of [undefined, "", "abc123", "z".repeat(64)]) {
    if (k === undefined) delete process.env.ADMIN_RESET_KEY; else process.env.ADMIN_RESET_KEY = k;
    assert.strictEqual((await reset.handle({ headers: { "x-admin-key": k } })).status, 404);
  }
  process.env.ADMIN_RESET_KEY = KEY;

  // Over real HTTP
  const app = new App({ dangerouslyAllowUnauthenticatedRequests: true, logger: { ...console, child() { return this; }, debug() {}, info() {}, warn() {}, log() {} } });
  reset.register(app);
  const port = 20000 + Math.floor(Math.random() * 20000);
  await app.start(port);
  const url = `http://127.0.0.1:${port}${reset.PATH}`;
  const post = (headers) => fetch(url, { method: "POST", headers });
  for (const h of [{}, { "x-admin-key": "" }, { "x-admin-key": KEY.slice(1) }, { "x-admin-key": "f".repeat(64) }]) assert.strictEqual((await post(h)).status, 401);
  assert.strictEqual((await fetch(`${url}?key=${KEY}`, { method: "POST" })).status, 401); // the key only counts in the header (URLs end up in logs)
  assert.strictEqual((await fetch(url, { headers: { "x-admin-key": KEY } })).status, 404); // GET does nothing
  assert.strictEqual((await groups.list()).length, 2); // still all there

  const res = await post({ "x-admin-key": KEY }); assert.strictEqual(res.status, 200);
  const out = await res.json(); assert.ok(out.ok);
  for (const n of ["groups", "polls", "schedule", "settings", "announcements", "santa", "feedback", "tenant", "dm-conversations"]) assert.ok(out.deleted[n], n);

  // Gone from memory and storage, in both groups
  const empty = async () => {
    assert.strictEqual((await groups.list()).length, 0); assert.strictEqual(actions.getTargetInfo(), null);
    for (const g of [A, B]) await scope.run(g, async () => {
      assert.strictEqual((await polls.getOpenPolls()).length, 0); assert.strictEqual((await announce.list()).length, 0);
      assert.strictEqual(await santa.getCurrentEvent(), null); assert.strictEqual(await settings.getDelivery(), "group");
      assert.strictEqual((await polls.getSchedule()).weekly.close.day, "Monday");
    });
    for (const n of store.GLOBAL_DATA) assert.strictEqual((await store.col(n, { global: true }).all()).length, 0, n);
  };
  await empty();
  assert.deepStrictEqual((await (await post({ "x-admin-key": KEY })).json()).deleted, {}); // again: nothing left, no error

  // The bot starts fresh: attaching and saving work without a restart, including the tenant id
  await fill(); assert.strictEqual((await groups.list()).length, 2);
  assert.strictEqual((await store.doc("tenant", { global: true }).get()).tenantId, "t1");
  assert.strictEqual((await post({ "x-admin-key": KEY })).status, 200); await empty();
  await app.stop();
  console.log("reset tests passed");
})().then(() => store.close()).then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
