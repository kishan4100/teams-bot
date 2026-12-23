// One-time import of the local JSON data into MongoDB.
//   MONGODB_URI=mongodb://localhost:27017 MONGODB_DB=snackoverflow node scripts/migrateJsonToMongo.js          (shows what it would copy)
//   MONGODB_URI=... node scripts/migrateJsonToMongo.js --yes                                                    (copies it)
// Reads poll/data (+ poll/data/groups/<id>/ for extra groups) and bot/data. Safe to run again: records are overwritten by id.
// The old target.json is picked up automatically the first time the bot runs (it becomes the first group), so it isn't copied here.
const fs = require("fs");
const path = require("path");
if (!process.env.MONGODB_URI) { console.error("Set MONGODB_URI first (e.g. mongodb://localhost:27017)."); process.exit(1); }
const store = require("../../poll/store");
const scope = require("../../poll/scope");

const yes = process.argv.includes("--yes");
const pollData = process.env.POLL_DATA_DIR || path.join(__dirname, "..", "..", "poll", "data");
const botData = process.env.BOT_DATA_DIR || path.join(__dirname, "..", "data");
const read = (f) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch (e) { if (e.code === "ENOENT") return null; throw e; } };
const asMap = (v) => (Array.isArray(v) ? Object.fromEntries(v.map((el, i) => [(el && el.id) || `legacy-${i}`, el])) : v || {});

// Collections kept per group, and single documents kept per group.
const PER_GROUP_COLS = ["polls", "menus", "announcements", "santa"];
const PER_GROUP_DOCS = ["schedule", "settings"];

async function copyGroupFolder(dir, label) {
  let n = 0;
  for (const name of PER_GROUP_COLS) {
    const m = asMap(read(path.join(dir, `${name}.json`)));
    for (const [id, doc] of Object.entries(m)) { n++; if (yes) await store.col(name).put(id, doc); }
    if (Object.keys(m).length) console.log(`  ${label}: ${name} (${Object.keys(m).length})`);
  }
  for (const name of PER_GROUP_DOCS) {
    const d = read(path.join(dir, `${name}.json`));
    if (d && Object.keys(d).length) { n++; console.log(`  ${label}: ${name}`); if (yes) await store.doc(name).set(d); }
  }
  return n;
}

(async () => {
  console.log(yes ? "Copying into MongoDB:" : "Dry run (add --yes to copy):");
  await store.init();
  let total = 0;
  // The base group (also used before multi-group existed).
  total += await scope.run(null, () => copyGroupFolder(pollData, "base group"));
  // Extra groups: poll/data/groups/<id>/ (the group ids are the folder names).
  const groupsDir = path.join(pollData, "groups");
  if (fs.existsSync(groupsDir)) {
    for (const id of fs.readdirSync(groupsDir)) {
      total += await scope.run({ id, dir: `groups/${id}` }, () => copyGroupFolder(path.join(groupsDir, id), `group ${id}`));
    }
  }
  // Shared (not per group)
  const glob = store.col.bind(store);
  const dm = read(path.join(botData, "dm-conversations.json"));
  if (dm && Object.keys(dm).length) { total++; console.log(`  1:1 chats (${Object.keys(dm).length})`); if (yes) await store.doc("dm-conversations", { global: true }).set(dm); }
  const tenant = read(path.join(botData, "tenant.json"));
  if (tenant && tenant.tenantId) { total++; console.log("  tenant id"); if (yes) await store.doc("tenant", { global: true }).set(tenant); }
  const act = read(path.join(botData, "active-groups.json"));
  if (act && Object.keys(act).length) { total++; console.log("  active groups"); if (yes) await store.doc("active-groups", { global: true }).set(act); }
  const actions = read(path.join(botData, "agent-actions.json")) || {};
  for (const [uid, list] of Object.entries(actions)) { total++; if (yes) await glob("agent-actions", { global: true }).put(uid, list); }
  if (Object.keys(actions).length) console.log(`  agent action logs (${Object.keys(actions).length} users)`);
  const fb = asMap(read(path.join(botData, "feedback.json")));
  for (const [id, doc] of Object.entries(fb)) { total++; if (yes) await glob("feedback", { global: true }).put(id, doc); }
  if (Object.keys(fb).length) console.log(`  feedback (${Object.keys(fb).length})`);
  const groups = asMap(read(path.join(botData, "groups.json"))); // only exists if an earlier build wrote it
  for (const [id, g] of Object.entries(groups)) { total++; if (yes) await glob("groups", { global: true }).put(id, g); }
  if (Object.keys(groups).length) console.log(`  groups (${Object.keys(groups).length})`);
  console.log(`${total} records ${yes ? "copied" : "found"}.`);
  await store.close();
})().catch((e) => { console.error(e); process.exit(1); });
