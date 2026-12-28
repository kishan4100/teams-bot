// Person A's contract functions (task-split.md "Person A provides").
// Import: const actions = require("../bot/teamsActions"); all functions are async and throw on failure.
//
// All 7 implemented: postPollCard, updatePollCard, postSummary, postMenuPreview, postMenuCard,
// sendReminder, getMembers. (postPollCard has no @mention yet.)
//
// Where messages go:
//   - "target chat" (polls, summaries, menu card, reminders): set ONCE by HR sending `use this chat` in the
//     meal-poll group chat / channel. Saved to bot/data/target.json, so it survives restarts.
//     HR can then run every command from a 1:1 chat with the bot.
//   - "HR chat" (menu preview, paste box): the chat where HR typed the command (in memory).
// API client used for sending: every chat has its own Teams server address (it differs per company and region), so the bot
// remembers it per chat (apiFor). For a chat it hasn't heard from: the client of the latest message from our own company, which is
// also what makes sending work in Agents Playground (app.send() needs bot credentials, and Playground has none). If no message
// has arrived since startup, app.api (needs real bot credentials, i.e. real Teams).

const { buildPollCard } = require("./cards/pollCard");
const { buildSummaryCard } = require("./cards/summaryCard");
const { buildMenuPreviewCard, buildMenuCard } = require("./cards/menuCards");
const { weeklyWeekStart, nowInOffice } = require("./dates");
const { formatDay, formatDateTime } = require("./cards/pollCard");
const fs = require("fs");
const path = require("path");
const scope = require("../poll/scope"); // which attached group the current work belongs to (see groups.js)
const groups = require("./groups");
const { Client: ApiClient } = require("@microsoft/teams.api");
const store = require("../poll/store"); // JSON files, or MongoDB when MONGODB_URI is set

const DATA = process.env.BOT_DATA_DIR || path.join(__dirname, "data"); // BOT_DATA_DIR: tests use a temp folder
const TARGET_FILE = path.join(DATA, "target.json"); // the old single target; groups.js migrates it

let target = loadTarget(); // { conversationId, conversationType, setAt }: where team posts go
let hrChat = null; // { conversationId, api }: where the last HR command was typed
let lastApi = null; // ctx.api from the most recent incoming activity of our own company
const chatApis = new Map(); // conversationId -> ctx.api of its latest activity
let servers = null; // conversationId -> { url, tenantId }: the same, kept across restarts
let appRef = null; // the App, for the app.api fallback
let lastTenantId = null; // needed to open 1:1 chats; remembered across restarts (loaded by loadState)
const pollCards = new Map(); // pollId -> { conversationId, activityId }  (in memory; lost on restart)

// Small bits of state kept across restarts: the tenant id and the known 1:1 chats. Read once, then kept in memory and saved on change.
const tenantDoc = () => store.doc("tenant", { global: true });
const dmDoc = () => store.doc("dm-conversations", { global: true }); // { userId: conversationId }
const serversDoc = () => store.doc("chat-servers", { global: true });

// Our own company. Without TENANT_ID (Playground, tests) everyone counts as ours.
const isOurs = (tenantId) => !process.env.TENANT_ID || !tenantId || tenantId === process.env.TENANT_ID;
let stateLoaded = null;
function loadState() {
  return (stateLoaded ||= (async () => {
    if (!lastTenantId) lastTenantId = ((await tenantDoc().get()) || {}).tenantId || null;
    dmChats = (await dmDoc().get()) || {};
    servers = (await serversDoc().get()) || {};
  })().catch((e) => { stateLoaded = null; throw e; }));
}
const saveQuietly = (p) => p.catch((e) => console.warn(`[state] couldn't save: ${e.message}`));

// Cards sent while a group is active get that group's id on every button, so a click in a 1:1 chat (menu preview,
// confirm card, alert list ...) is handled for the right group even after HR has switched to another one.
function stampGroup(node, gid) {
  if (Array.isArray(node)) node.forEach((n) => stampGroup(n, gid));
  else if (node && typeof node === "object") {
    if (node.type === "Action.Submit") node.data = { ...(node.data || {}), _g: gid };
    for (const v of Object.values(node)) if (v && typeof v === "object") stampGroup(v, gid);
  }
  return node;
}

function cardMessage(card) {
  const g = scope.current();
  if (g && g.id) card = stampGroup(JSON.parse(JSON.stringify(card)), g.id);
  return {
    type: "message",
    attachments: [{ contentType: "application/vnd.microsoft.card.adaptive", content: card }],
  };
}

function loadTarget() {
  try {
    return JSON.parse(fs.readFileSync(TARGET_FILE, "utf8"));
  } catch {
    return null;
  }
}

// Called once from app.js with the App instance (fallback sender for the scheduler).
function init(app) {
  appRef = app;
}

// Called by app.js for every incoming activity: keep the freshest API client.
let firstActivityCallbacks = [];
async function noteActivity(ctx) {
  const conv = (ctx && ctx.activity && ctx.activity.conversation) || {};
  const tid = conv.tenantId;
  if (ctx && ctx.api) {
    if (conv.id) chatApis.set(conv.id, ctx.api);
    if (isOurs(tid)) lastApi = ctx.api; // another company's server can't reach our chats
  }
  const newTenant = tid && isOurs(tid) && tid !== lastTenantId;
  if (newTenant) lastTenantId = tid; // set at once, saved below
  await loadState().catch((e) => console.warn(`[state] couldn't load: ${e.message}`));
  if (newTenant) await saveQuietly(tenantDoc().set({ tenantId: tid }));
  await rememberPersonal(ctx && ctx.activity);
  await rememberServer(ctx && ctx.activity);
  if (firstActivityCallbacks.length) {
    const cbs = firstActivityCallbacks;
    firstActivityCallbacks = [];
    cbs.forEach((cb) => cb());
  }
}

// Run cb once, when the first activity arrives (used to delay the scheduler in Playground).
function onFirstActivity(cb) {
  if (lastApi) cb();
  else firstActivityCallbacks.push(cb);
}

// `use this chat`: make the current conversation the target and save it.
// Attaches this conversation as a group (several can be attached). Returns { group, created }.
async function useThisChat(ctx) {
  const conv = ctx.activity.conversation;
  // Kept in memory for callers that run outside any group (older single-chat paths, tests).
  target = { conversationId: conv.id, conversationType: conv.conversationType || null, setAt: new Date().toISOString() };
  chatApis.set(conv.id, ctx.api);
  if (isOurs(conv.tenantId)) lastApi = ctx.api;
  const res = await groups.add(ctx.activity);
  await groups.refreshNames(res.group.id); // its real name in Teams, if we may read it
  return { ...res, group: (await groups.get(res.group.id)) || res.group };
}

function getTargetInfo() {
  const g = scope.current();
  return g && g.conversationId ? g : target;
}

// Called by commands.js for each HR command: remember where HR is typing (for the preview).
function setTarget(ctx) {
  hrChat = { conversationId: ctx.activity.conversation.id, api: ctx.api };
}

// Called by app.js when a vote click arrives, so updatePollCard can find the card
// even if it was posted before a restart (Teams sends the card's id as replyToId).
function rememberPollCard(pollId, conversationId, activityId, api) {
  if (!pollId || !conversationId || !activityId) return;
  pollCards.set(scope.key(pollId), { conversationId, activityId });
  if (api) chatApis.set(conversationId, api);
}

// ---------- Private (1:1) messages ----------
// Known 1:1 chats (userId -> conversationId): filled whenever someone messages the bot in a personal chat, saved on disk.
let dmChats = null;
const saveDm = () => saveQuietly(dmDoc().set(dmChats));
async function rememberPersonal(activity) {
  if (!activity || !activity.from || !activity.conversation || activity.conversation.conversationType !== "personal") return;
  await loadState();
  if (dmChats[activity.from.id] !== activity.conversation.id) { dmChats[activity.from.id] = activity.conversation.id; await saveDm(); }
}

/**
 * Send one private message (text) to a user. Reuses their 1:1 chat with the bot if known, otherwise creates one (Teams opens it
 * if the app is allowed to message them; unverified in real Teams). A stale saved chat is dropped and re-created once.
 * opts.api / opts.tenantId override the defaults (tests, or when a context is at hand). Throws if Teams refuses.
 */
async function sendDm(userId, text, opts = {}) {
  await loadState();
  const chats = dmChats;
  if (chats[userId]) {
    try {
      await apiFor(chats[userId], opts.api).conversations.createActivity(chats[userId], { type: "message", text });
      return;
    } catch {
      delete chats[userId]; // stale: create a new one below
      await saveDm();
    }
  }
  const tenantId = opts.tenantId || process.env.TENANT_ID || lastTenantId;
  if (!tenantId) throw new Error("tenant id unknown yet (someone must message the bot once after startup)");
  // Someone from another company: use a server that company's chats are on, if we've seen one.
  const peer = !isOurs(tenantId) && Object.keys(servers).find((id) => servers[id].tenantId === tenantId);
  const api = peer ? apiFor(peer, opts.api) : opts.api || getApi();
  const res = await api.conversations.create({ members: [{ id: userId }], tenantId });
  chats[userId] = res.id;
  await saveDm();
  await api.conversations.createActivity(res.id, { type: "message", text });
}

/** DM the same text to several people ([{ userId, name }]). Returns the names it couldn't reach. */
async function sendDms(people, text, opts = {}) {
  const failed = [];
  for (const m of people) {
    try {
      await sendDm(m.userId, text, { ...(m.tenantId ? { tenantId: m.tenantId } : {}), ...opts }); // each person's own company
    } catch (err) {
      console.warn(`[dm] to ${m.userId} failed: ${err.message}`);
      failed.push(m.name);
    }
  }
  return failed;
}

async function rememberServer(activity) {
  const conv = (activity && activity.conversation) || {};
  if (!conv.id || !activity.serviceUrl || !servers) return;
  const url = String(activity.serviceUrl).replace(/\/$/, ""), known = servers[conv.id];
  if (known && known.url === url && known.tenantId === (conv.tenantId || null)) return;
  servers[conv.id] = { url, tenantId: conv.tenantId || null };
  await saveQuietly(serversDoc().set(servers));
}

/** The client that reaches this chat. Its own latest one, else built from its saved server address, else `fallback`. */
function apiFor(conversationId, fallback) {
  if (chatApis.has(conversationId)) return chatApis.get(conversationId);
  const saved = servers && servers[conversationId];
  if (saved && appRef && process.env.CLIENT_ID) {
    const api = new ApiClient(saved.url, appRef.api.http);
    chatApis.set(conversationId, api);
    return api;
  }
  return fallback || getApi();
}

function getApi() {
  if (lastApi) return lastApi;
  // app.api only works with real bot credentials (real Teams). Without them (Playground) it would call
  // Microsoft's public Teams endpoint unauthenticated, so don't try.
  if (appRef && process.env.CLIENT_ID) return appRef.api;
  throw new Error("Bot can't send yet: no message has arrived since startup (Playground needs one message first).");
}

function requireTarget() {
  const g = scope.current();
  const t = g && g.conversationId ? g : target; // the active group, else the single saved chat
  if (!t) {
    throw new Error("No group chat set yet. Open the group chat and send `use this chat` there.");
  }
  return { conversationId: t.conversationId, api: apiFor(t.conversationId) };
}

/** Post the poll card to the target chat. TODO: @mention (Phase 2, later). */
async function postPollCard(poll) {
  const { conversationId, api } = requireTarget();
  const res = await api.conversations.createActivity(conversationId, cardMessage(buildPollCard(poll)));
  pollCards.set(scope.key(poll.pollId), { conversationId, activityId: res.id });
}

/** Remind people who haven't joined the Secret Santa yet (@mentions them, in chunks). people = [{ userId, name }]. */
async function sendSantaReminder(event, people, delivery = "group") {
  const { conversationId, api } = requireTarget();
  if (delivery === "dm") {
    const failed = await sendDms(people, `🎅 Reminder: **${event.title}** is open. Press **Join** on the Secret Santa card in the group chat if you want to take part.`);
    if (failed.length) await sendSantaReminder(event, people.filter((m) => failed.includes(m.name)), "group");
    return { failed };
  }
  for (let i = 0; i < people.length; i += MENTIONS_PER_MESSAGE) {
    const chunk = people.slice(i, i + MENTIONS_PER_MESSAGE);
    const entities = chunk.map((m) => ({ type: "mention", text: `<at>${m.name}</at>`, mentioned: { id: m.userId, name: m.name } }));
    const names = entities.map((e) => e.text).join(", ");
    const text = i === 0
      ? `🎅 Reminder: **${event.title}** is open. Press **Join** on the Secret Santa card above if you want to take part.\nNot joined yet: ${names}`
      : `Not joined yet (cont.): ${names}`;
    await api.conversations.createActivity(conversationId, { type: "message", text, entities });
  }
  return { failed: [] };
}

/** Post a recurring announcement (plain text) to the target chat. */
async function postAnnouncement(a) {
  const { conversationId, api } = requireTarget();
  if (a.delivery === "dm") {
    const failed = await sendDms(await getMembers(), `🔔 ${a.text}`); // everyone in the group, privately
    if (failed.length) console.warn(`[announcement ${a.id}] couldn't DM: ${failed.join(", ")}`);
    return;
  }
  await api.conversations.createActivity(conversationId, { type: "message", text: `🔔 ${a.text}` });
}

/** Post any Adaptive Card to the target chat. Returns { conversationId, activityId }. */
async function postCard(card) {
  const { conversationId, api } = requireTarget();
  const res = await api.conversations.createActivity(conversationId, cardMessage(card));
  return { conversationId, activityId: res.id };
}

/** Replace the posted poll card with fresh counts (same message, edited in place). */
// Many people voting at once would mean one card edit per vote, and Teams limits how fast a message can be edited.
// So votes ask for a refresh and a single edit goes out ~1.5 s after the last one, showing the latest counts.
const refreshTimers = new Map();
function updatePollCardSoon(pollId, fetchPoll, delayMs = 1500) {
  const k = scope.key(pollId); // the timer runs later but still inside this group's scope
  clearTimeout(refreshTimers.get(k));
  refreshTimers.set(k, setTimeout(async () => {
    refreshTimers.delete(k);
    try {
      const poll = await fetchPoll();
      if (poll) await updatePollCard(poll);
    } catch (err) {
      console.warn(`[card refresh] ${pollId}: ${err.message}`);
    }
  }, delayMs));
}

async function updatePollCard(poll) {
  const ref = pollCards.get(scope.key(poll.pollId));
  if (!ref) throw new Error(`No posted card known for poll ${poll.pollId}`);
  const api = apiFor(ref.conversationId);
  await api.conversations.updateActivity(ref.conversationId, ref.activityId, cardMessage(buildPollCard(poll)));
}

/** Post the results card (counts + names; weekly also breakfast/lunch totals) to the target chat. */
async function postSummary(summary) {
  const { conversationId, api } = requireTarget();
  await api.conversations.createActivity(conversationId, cardMessage(buildSummaryCard(summary)));
  // Also flip the original poll card to "closed" (no buttons), whether the close came from the
  // `close poll` command or from the scheduler. Best effort: a failure here doesn't fail postSummary.
  if (pollCards.has(scope.key(summary.pollId))) {
    try {
      const poll = await require("../poll/poll").getPoll(summary.pollId);
      if (poll) await updatePollCard(poll);
    } catch (err) {
      console.warn(`[bot] couldn't refresh closed poll card ${summary.pollId}: ${err.message}`);
    }
  }
}

/** Show the parsed menu to HR (the chat where HR typed the command) with Confirm / Cancel. */
async function postMenuPreview(menu) {
  const chat = hrChat || requireTarget(); // falls back to the group if HR's chat is unknown
  const defaultWeek = weeklyWeekStart(nowInOffice().date);
  await chat.api.conversations.createActivity(chat.conversationId, cardMessage(buildMenuPreviewCard(menu, { defaultWeek })));
}

/** Post the clean day-by-day menu card to the target chat. */
async function postMenuCard(menu) {
  const { conversationId, api } = requireTarget();
  await api.conversations.createActivity(conversationId, cardMessage(buildMenuCard(menu)));
}

/**
 * Members of the target chat as [{ userId, name }]. userId = Teams user id (same as activity.from.id,
 * which is what votes are recorded under), plus tenantId (their company) when Teams gives it. Bots are left out. Throws if Teams refuses.
 */
async function getMembers() {
  const { conversationId, api } = requireTarget();
  const members = await api.conversations.getMembers(conversationId);
  return (members || [])
    .filter((m) => m && m.id && !String(m.id).startsWith("28:")) // "28:" = bot ids in Teams
    .map((m) => ({ userId: m.id, name: m.name || "Unknown", ...(m.tenantId ? { tenantId: m.tenantId } : {}) }));
}

// Max @mentions per reminder message. Not a documented Teams number we verified; chunking just keeps
// each message small.
const MENTIONS_PER_MESSAGE = 20;

function pollLabel(poll) {
  if (poll.type === "weekly_attendance" && poll.weekStart) return `this week's meal poll (week of ${formatDay(poll.weekStart)})`;
  if (poll.type === "friday_diet" && poll.date) return `the Friday lunch poll (${formatDay(poll.date)})`;
  if (poll.type === "custom") return `the poll "${poll.question}"`;
  return "the meal poll";
}

/**
 * Post a reminder to the target chat.
 * nonVoters = [{ userId, name }] → @mentions them (in chunks of MENTIONS_PER_MESSAGE).
 * nonVoters = null/undefined (member list unavailable) → a general reminder without mentions.
 * nonVoters = [] → nothing is sent.
 */
async function sendReminder(poll, nonVoters, delivery = "group") {
  const { conversationId, api } = requireTarget();
  const closes = poll.closesAt ? ` before ${formatDateTime(poll.closesAt)}` : "";
  const intro = `⏰ Reminder: please vote in ${pollLabel(poll)}${closes}. Vote on the poll card above.`;
  if (delivery === "dm" && Array.isArray(nonVoters)) {
    // Private: one 1:1 message each. Anyone the bot can't reach is @mentioned in the group instead (so nobody is missed).
    const failed = await sendDms(nonVoters, `${intro.replace("above", "in the group chat")}`);
    if (failed.length) await sendReminder(poll, nonVoters.filter((m) => failed.includes(m.name)), "group");
    return { failed };
  }

  if (!Array.isArray(nonVoters)) {
    await api.conversations.createActivity(conversationId, { type: "message", text: `${intro}\nIf you've already voted, thanks!` });
    return { failed: [] };
  }
  if (nonVoters.length === 0) return { failed: [] };

  for (let i = 0; i < nonVoters.length; i += MENTIONS_PER_MESSAGE) {
    const chunk = nonVoters.slice(i, i + MENTIONS_PER_MESSAGE);
    const entities = chunk.map((m) => ({
      type: "mention",
      text: `<at>${m.name}</at>`,
      mentioned: { id: m.userId, name: m.name },
    }));
    const names = entities.map((e) => e.text).join(", ");
    const text = i === 0 ? `${intro}\nNot voted yet: ${names}` : `Not voted yet (cont.): ${names}`;
    await api.conversations.createActivity(conversationId, { type: "message", text, entities });
  }
  return { failed: [] };
}

// True if a card for this poll has been posted (or clicked) since the bot started.
function hasPollCard(pollId) {
  return pollCards.has(scope.key(pollId));
}

// True if that card is in the current target chat (false if it went to an older target).
function hasPollCardInTarget(pollId) {
  const ref = pollCards.get(scope.key(pollId));
  const t = getTargetInfo();
  return !!(ref && t && ref.conversationId === t.conversationId);
}

// All data was cleared (adminReset.js): forget what's in memory too. The API client stays, so the bot can keep replying.
function _reset() {
  target = hrChat = lastTenantId = stateLoaded = dmChats = servers = null;
  pollCards.clear();
  for (const t of refreshTimers.values()) clearTimeout(t);
  refreshTimers.clear();
}

module.exports = {
  _reset,
  apiFor,
  isOurs,
  postPollCard,
  postCard,
  postAnnouncement,
  sendSantaReminder,
  sendDm,
  sendDms,
  rememberPersonal,
  updatePollCard,
  updatePollCardSoon,
  postSummary,
  postMenuPreview,
  postMenuCard,
  sendReminder,
  getMembers,
  hasPollCard,
  hasPollCardInTarget,
  cardMessage,
  // internal helpers for app.js / commands.js (not part of the contract)
  init,
  noteActivity,
  onFirstActivity,
  useThisChat,
  getTargetInfo,
  setTarget,
  rememberPollCard,
};
