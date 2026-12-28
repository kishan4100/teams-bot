// Decides which attached group an incoming message is about. app.js runs the message inside that group's data scope.
//
//   In a group chat / channel       → that chat's group (if it isn't attached yet, only `use this chat` and `help` work).
//   A button on a card              → the group chosen in the card's dropdown, else the group the card was sent for (`_g`, see
//                                     teamsActions.stampGroup).
//   In a 1:1 chat                   → "… in <group name>" at the end names it, for THIS request only; else the only group; else
//                                     (employees) the one group they belong to; else `choices` (see groupChoice.js).
// No group is remembered between requests, so nothing can go to a group chosen earlier and forgotten.
//
// route(context) → { group, text, choices?, asText?, reply? }   reply = something to say instead of running the message at all.
const { stripMentionsText } = require("@microsoft/teams.api");
const groups = require("./groups");
const actions = require("./teamsActions");
const scope = require("../poll/scope");

const clean = (t) => String(t || "").replace(/<at>[^<]*<\/at>/gi, " ").replace(/\s+/g, " ").trim();
const isHr = (context) => require("./commands").internals.isHr(context);
const GONE = "That group isn't attached any more, so I can't do that.";
const HAS_DROPDOWN = ["agent_confirm", "cpoll_post"]; // cards whose dropdown (groupId) decides the group

// Is this person in that group's chat? false also when Teams wouldn't say: never show someone a group they may not be in.
const memberCache = new Map(); // groupId -> { at, ids }
async function isMember(group, userId) {
  const hit = memberCache.get(group.id);
  if (hit && Date.now() - hit.at < (hit.ids.has(userId) ? 10 : 1) * 60 * 1000) return hit.ids.has(userId); // someone just added is seen within a minute
  try {
    const members = await scope.run(group, () => actions.getMembers());
    memberCache.set(group.id, { at: Date.now(), ids: new Set(members.map((m) => m.userId)) });
    return memberCache.get(group.id).ids.has(userId);
  } catch {
    return false;
  }
}

async function route(context) {
  const a = context.activity;
  const conv = a.conversation || {};
  const v = a.value || {};
  const text = (stripMentionsText(a) || "").trim();
  const userId = (a.from || {}).id;

  // The "Which group?" card: run the original message in the chosen group.
  if (v.action === "grp_pick") {
    const g = await groups.get(v.groupId);
    if (!g) return { group: null, text: "", reply: v.groupId ? GONE : "Pick a group first." };
    if (!(await isHr(context)) && !(await isMember(g, userId))) return { group: null, text: "", reply: "You're not in that group." };
    try {
      await require("./commands").internals.replaceCard(context, { type: "AdaptiveCard", version: "1.5", body: [{ type: "TextBlock", text: `📍 **${g.name}**`, wrap: true }] });
    } catch { /* the card stays: harmless */ }
    if (!v.text) return { group: null, text: "", reply: "Please send your request again." };
    return { group: g, text: v.text, asText: true };
  }

  // A button on a card about a specific group.
  const cardGroup = (HAS_DROPDOWN.includes(v.action) && v.groupId) || v._g;
  if (cardGroup) {
    const g = await groups.get(cardGroup);
    return g ? { group: g, text } : { group: null, text, reply: GONE };
  }

  // Group chat or channel.
  if ((conv.conversationType || "") !== "personal") {
    const g = await groups.byConversation(conv.id);
    if (g) return { group: g, text };
    if (/^(use this chat|help)$/i.test(clean(text))) return { group: null, text };
    return { group: null, text, reply: "This chat isn't set up for Snack Overflow yet. HR: mention me and send `use this chat` here to attach it." };
  }

  // 1:1 chat.
  const all = await groups.list();
  const t0 = clean(text);

  // Someone from another company (their admin installed the app too): only for groups they're in, even when there's just one.
  const hr = await isHr(context);
  let mine = null;
  if (!hr && !actions.isOurs(conv.tenantId)) {
    mine = [];
    for (const g of all) if (await isMember(g, userId)) mine.push(g);
    if (!mine.length) return { group: null, text, reply: "I can only help people who are in a group chat I'm set up for. Ask your contact to add you to it, then try again." };
  }

  // There used to be a selected group. Anyone still trying to switch learns the new way.
  const use = t0.match(/^(use group|switch to group|select group|switch to)\s+["“']?(.+?)["”']?$/i);
  if (use) {
    const g = await groups.byName(use[2]);
    if (g) return { group: null, text, reply: `No need to switch: just end a request with \`in ${g.name}\`. If you don't name a group, I'll ask.` };
    if (!/^switch to$/i.test(use[1])) return { group: null, text, reply: `I don't know a group called "${use[2]}". Say \`groups\` to see them.` };
  }

  // "… in Team A" (also "for", "on", "to") at the end of the message names the group for this request.
  // Matching ignores case, spaces and punctuation, so "in group2" finds "Group 2". Not for "rename Group 1 to X": X is the new name.
  const joints = /^(?:(?:please|pls|can you|could you)\s+)?rename\b/i.test(t0) ? [] : [...text.matchAll(/\s+(?:in|for|on|to)\s+(?:the\s+)?(?:group\s+)?/gi)].reverse(); // last one first
  for (const m of joints) {
    const name = text.slice(m.index + m[0].length).replace(/^["“']|["”']?\s*[.!?]*$/g, "").trim();
    const g = name && ((await groups.byName(name)) || (await groups.byName(`group ${name}`))); // "in 2" → "Group 2"
    if (g && !hr && !(await isMember(g, userId))) return { group: null, text, reply: "You're not in that group." };
    if (g) return { group: g, text: text.slice(0, m.index).trim() };
  }

  if (all.length === 0) return { group: null, text };
  if (all.length === 1) return { group: all[0], text };

  // Several groups attached and none named.
  if (hr) return { group: null, text, choices: all };
  if (!mine) {
    mine = [];
    for (const g of all) if (await isMember(g, userId)) mine.push(g);
  }
  return mine.length === 1 ? { group: mine[0], text } : { group: null, text, choices: mine };
}

module.exports = { route, _memberCache: memberCache };
