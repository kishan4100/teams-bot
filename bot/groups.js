// Attached groups: every group chat / channel the bot has been attached to with `use this chat`.
// Stored through poll/store.js (JSON file, or MongoDB when MONGODB_URI is set), kept in memory after the first read.
// Each group has its own data (see poll/scope.js), so polls, menu, schedule, alerts and Secret Santa are separate.
//
// A group: { id, name, nameFrom?, conversationId, conversationType, dir, setAt, removed? }
//   nameFrom "hr" = named by HR, never changed automatically; "teams" = the chat's name in Teams, kept up to date.
//   dir "" = the base data (the first group, so data saved before multi-group keeps working);
//   later groups get "groups/<id>" (a separate folder in file mode; separate records in MongoDB).
// Migration: if no group exists yet but the old single target (bot/data/target.json) does, that chat becomes the first group.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const store = require("../poll/store");

const dataDir = () => process.env.BOT_DATA_DIR || path.join(__dirname, "data");
const col = () => store.col("groups", { global: true });

let cache = null; // array of all groups (including removed ones), in creation order

async function load() {
  if (cache) return cache;
  const found = (await col().all()).sort((a, b) => String(a.setAt).localeCompare(String(b.setAt)));
  if (!found.length) {
    try {
      const old = JSON.parse(fs.readFileSync(path.join(dataDir(), "target.json"), "utf8")); // the single target from before multi-group
      if (old && old.conversationId) {
        const g = { id: "main", name: "Main group", conversationId: old.conversationId, conversationType: old.conversationType || null, dir: "", setAt: old.setAt || new Date().toISOString() };
        await col().put(g.id, g);
        found.push(g);
      }
    } catch { /* no old target: start empty */ }
  }
  cache = found;
  return cache;
}
const live = () => cache.filter((g) => !g.removed);

const norm = (s) => String(s || "").trim().replace(/\s+/g, " ").toLowerCase();
// Letters and digits only, so "Group 2", "group2" and "GROUP-2" all match the same group.
const looseKey = (s) => String(s || "").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

async function list() { await load(); return live().map((g) => ({ ...g })); }
async function get(id) { await load(); const g = live().find((x) => x.id === id); return g ? { ...g } : null; }
async function byConversation(conversationId) { await load(); const g = live().find((x) => x.conversationId === conversationId); return g ? { ...g } : null; }
async function byName(name) {
  await load();
  const g = live().find((x) => norm(x.name) === norm(name)) || (looseKey(name) ? live().find((x) => looseKey(x.name) === looseKey(name)) : null);
  return g ? { ...g } : null;
}

// A readable name that's unique among attached groups (names are how HR picks a group).
function uniqueName(wanted, exceptId) {
  const base = String(wanted || "").trim().replace(/\s+/g, " ").slice(0, 80) || `Group ${live().length + 1}`;
  let name = base, n = 2;
  while (live().some((g) => g.id !== exceptId && looseKey(g.name) === looseKey(name))) name = `${base} ${n++}`;
  return name;
}

// Best name Teams gives us: the chat topic, or the channel / team name.
function nameFromActivity(activity) {
  const conv = (activity && activity.conversation) || {};
  const cd = (activity && activity.channelData) || {};
  return conv.name || (cd.channel && cd.channel.name) || (cd.team && cd.team.name) || "";
}

/** Attach the conversation of this activity. Returns { group, created }. Re-attaching a removed group brings its data back. */
async function add(activity) {
  await load();
  const conv = activity.conversation;
  const existing = cache.find((g) => g.conversationId === conv.id);
  if (existing) {
    const revived = !!existing.removed;
    if (revived) { delete existing.removed; existing.setAt = new Date().toISOString(); await col().put(existing.id, existing); }
    return { group: { ...existing }, created: revived };
  }
  const id = "g" + crypto.randomBytes(3).toString("hex");
  const first = !cache.some((g) => g.dir === ""); // the first group ever keeps using the base data
  const group = {
    id,
    name: uniqueName(nameFromActivity(activity)), // "Group 1" if Teams sent no name (it doesn't for group chats): see refreshNames
    ...(nameFromActivity(activity) ? { nameFrom: "teams" } : {}),
    conversationId: conv.id,
    conversationType: conv.conversationType || null,
    dir: first ? "" : `groups/${id}`,
    setAt: new Date().toISOString(),
  };
  cache.push(group);
  await col().put(id, group);
  return { group: { ...group }, created: true };
}

async function rename(id, name) {
  await load();
  const g = live().find((x) => x.id === id);
  if (!g) throw new Error("That group isn't attached any more.");
  g.name = uniqueName(name, id);
  g.nameFrom = "hr";
  await col().put(id, g);
  return { ...g };
}

// ---------- The chat's own name in Teams ----------
// Teams doesn't put a group chat's name in the messages it sends, so it's read from Microsoft Graph. That needs the application
// permission Chat.ReadBasic.WhereInstalled on the bot's Entra app (admin consent), and most likely webApplicationInfo.id in the Teams
// manifest so Graph can match the installed app (see MERGE-NOTES 21). Without them groups keep "Group 1", "Group 2" ...
let fetchName = null; // async (conversationId) → name, or null if the chat has none
let warned = false;
const setNameSource = (fn) => { fetchName = fn; warned = false; };

// For index.js: reads names with the Teams app's own Graph client.
const graphNames = (app) => async (conversationId) => {
  const { data } = await app.graph.http.get(`/chats/${encodeURIComponent(conversationId)}?$select=topic`, { timeout: 5000 });
  return (data && data.topic) || null;
};

// Names HR didn't choose. Groups saved before nameFrom existed: only the bot's own "Group N" names.
const isAuto = (g) => (g.nameFrom ? g.nameFrom !== "hr" : /^Group \d+$/.test(g.name));

/** Bring automatic names in line with Teams (all groups, or one). Never throws: a name is not worth failing a request for. */
async function refreshNames(onlyId) {
  await load();
  if (!fetchName) return;
  await Promise.all(live().filter((g) => (!onlyId || g.id === onlyId) && g.conversationType === "groupChat" && isAuto(g)).map(async (g) => {
    try {
      const topic = String((await fetchName(g.conversationId)) || "").trim();
      if (!topic || !isAuto(g) || g.removed) return; // unnamed chat, or HR renamed / detached it meanwhile
      const name = uniqueName(topic, g.id);
      if (name === g.name && g.nameFrom === "teams") return;
      g.name = name; g.nameFrom = "teams";
      await col().put(g.id, g);
    } catch (e) {
      if (!warned) console.warn(`[groups] couldn't read a chat's name from Teams (see MERGE-NOTES section 21): ${e.message}`);
      warned = true;
    }
  }));
}

/** Detach: the bot stops posting there. The data stays and comes back if the chat is attached again. */
async function remove(id) {
  await load();
  const g = live().find((x) => x.id === id);
  if (!g) throw new Error("That group isn't attached any more.");
  g.removed = true;
  await col().put(id, g);
  return { ...g };
}

module.exports = { list, get, byConversation, byName, add, rename, remove, nameFromActivity, setNameSource, graphNames, refreshNames, _reset: () => { cache = null; } };
