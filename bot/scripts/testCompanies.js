// People from another company in our group, with the app installed there too: every message must go through the right Teams server and
// company, and they may only see groups they're in. Fake Teams servers, temp data. Run: node scripts/testCompanies.js
if (!process.env.SNACK_TEST_MONGO) process.env.MONGODB_URI = ""; // never touch a real database (see testGroups.js)
const assert = require("assert"), os = require("os"), path = require("path"), fs = require("fs");
process.env.BOT_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "co-bot-"));
process.env.POLL_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "co-poll-"));
Object.assign(process.env, { HR_USER_ID: "hr1", TENANT_ID: "ours", CLIENT_ID: "bot" });
const actions = require("../teamsActions"), groups = require("../groups"), router = require("../groupRouter");
const scope = require("../../poll/scope"), store = require("../../poll/store");

// One fake server per company. It refuses chats that live on the other one, as Teams would.
const log = [];
const server = (name, prefix) => ({ conversations: {
  createActivity: async (cid, m) => { if (!cid.startsWith(prefix)) throw new Error(`${name}: unknown chat ${cid}`); log.push(`${name}>${cid}`); return { id: "a" + log.length }; },
  updateActivity: async (cid) => { if (!cid.startsWith(prefix)) throw new Error("unknown chat"); },
  create: async ({ members, tenantId }) => { if (tenantId !== name) throw new Error(`${name}: not my company: ${tenantId}`); return { id: `${prefix}dm-${members[0].id}` }; },
  getMembers: async (cid) => { if (!cid.startsWith(prefix)) throw new Error("unknown chat"); return cid === "o:grp2" ? [{ id: "e1", name: "E1", tenantId: "ours" }] : [{ id: "e1", name: "E1", tenantId: "ours" }, { id: "x1", name: "X1", tenantId: "theirs" }, { id: "x2", name: "X2", tenantId: "theirs" }]; },
} });
const ours = server("ours", "o:"), theirs = server("theirs", "t:");
const msg = (api, tenantId, from, conv, type, text = "") => ({ activity: { text, serviceUrl: `https://${tenantId}.example/`, from: { id: from, name: from }, conversation: { id: conv, conversationType: type, tenantId }, entities: [] }, api, log: { warn() {}, error() {} }, send: async () => {} });
const from = async (c) => { await actions.noteActivity(c); return router.route(c); };

(async () => {
  const c1 = msg(ours, "ours", "hr1", "o:grp1", "groupChat", "use this chat"); await actions.noteActivity(c1);
  const G1 = (await actions.useThisChat(c1)).group;

  // A 1:1 message from the other company comes in last: posting in our group still uses our server, and our company id is kept
  let r = await from(msg(theirs, "theirs", "x1", "t:dm-x1", "personal", "which polls are open?"));
  assert.strictEqual(r.group.id, G1.id); // x1 is in the group
  await scope.run(G1, () => actions.postAnnouncement({ id: "a", text: "hi", delivery: "group" }));
  assert.deepStrictEqual(log.splice(0), ["ours>o:grp1"]);
  assert.strictEqual((await store.doc("tenant", { global: true }).get()).tenantId, "ours");

  // Private messages: a known chat, someone of ours, and someone of theirs who never wrote to the bot
  await scope.run(G1, () => actions.postAnnouncement({ id: "b", text: "hi", delivery: "dm" }));
  assert.deepStrictEqual(log.splice(0).sort(), ["ours>o:dm-e1", "theirs>t:dm-x1", "theirs>t:dm-x2"]);

  // Strangers from another company get nothing, even with only one group attached; our own people are as before
  r = await from(msg(theirs, "theirs", "x9", "t:dm-x9", "personal", "which polls are open?")); assert.ok(/only help people/.test(r.reply) && !r.group);
  assert.strictEqual((await from(msg(ours, "ours", "e9", "o:dm-e9", "personal", "help"))).group.id, G1.id);

  // Two groups: x1 is only in the first, and naming the second doesn't let them in
  const c2 = msg(ours, "ours", "hr1", "o:grp2", "groupChat", "use this chat"); await actions.noteActivity(c2);
  const G2 = (await actions.useThisChat(c2)).group; await groups.rename(G2.id, "Finance");
  assert.strictEqual((await from(msg(theirs, "theirs", "x1", "t:dm-x1", "personal", "which polls are open?"))).group.id, G1.id);
  r = await from(msg(theirs, "theirs", "x1", "t:dm-x1", "personal", "which polls are open in Finance")); assert.ok(/not in that group/.test(r.reply) && !r.group);
  assert.strictEqual((await from(msg(ours, "ours", "hr1", "o:dm-hr1", "personal", "close poll in Finance"))).group.id, G2.id); // HR may

  // HR by email: only our own company's accounts count, even if another company gives someone the same email
  const { isHr } = require("../commands").internals; process.env.HR_EMAIL = "hr@ours.example";
  const asks = (tenantId, id, conv, memberTenant) => { const c = msg({ conversations: { getMemberById: async () => ({ id, email: "hr@ours.example", ...(memberTenant ? { tenantId: memberTenant } : {}) }) } }, tenantId, id, conv, "personal"); return isHr(c); };
  assert.strictEqual(await asks("ours", "real", "o:dm-real"), true);
  assert.strictEqual(await asks("theirs", "fake1", "t:dm-fake1"), false); // in their own 1:1 chat
  assert.strictEqual(await asks("ours", "fake2", "o:grp1", "theirs"), false); // in our group, as an external member

  // Saved, so it still works after a restart
  const saved = await store.doc("chat-servers", { global: true }).get();
  assert.deepStrictEqual(saved["t:dm-x1"], { url: "https://theirs.example", tenantId: "theirs" }); assert.strictEqual(saved["o:grp1"].url, "https://ours.example");
  delete require.cache[require.resolve("../teamsActions")]; const fresh = require("../teamsActions");
  const { Client } = require("@microsoft/teams.api"), http = new Client("https://default.example").http;
  fresh.init({ api: { http } }); await fresh.noteActivity(msg(theirs, "theirs", "x1", "t:dm-x1", "personal"));
  assert.strictEqual(fresh.apiFor("o:grp1").serviceUrl, "https://ours.example");
  console.log("companies tests passed");
})().then(() => store.close()).then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
