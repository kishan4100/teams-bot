// Decides which attached group an incoming message is about. app.js runs the message inside that group's data scope.
//
//   In a group chat / channel       → that chat's group (if it isn't attached yet, only `use this chat` and `help` work).
//   A card button with a group id   → that group (cards sent while a group is active carry its id, see teamsActions.stampGroup).
//   In a 1:1 chat                   → "… in <group name>" at the end names it; else the group the person last used;
//                                     else the only group; else (employees) the one group they belong to; else a card
//                                     asks "Which group?" and then runs the original message there.
//
// route(context) → { group, text, reply? }   reply = something to say instead of running the message at all.
const { stripMentionsText } = require("@microsoft/teams.api");
const groups = require("./groups");
const actions = require("./teamsActions");
const scope = require("../poll/scope");

const clean = (t) => String(t || "").replace(/<at>[^<]*<\/at>/gi, " ").replace(/\s+/g, " ").trim();
const isHr = (context) => require("./commands").internals.isHr(context);

// Messages that don't need a group (so no "which group?" question): help, group management, greetings and thanks.
const GROUP_FREE = /^(help|use this chat|groups|list groups|show groups|my groups|which group)$/i;
// Free-text talk about the groups themselves ("list all groups", "switch to Team A", "rename Group 2 to Team A"): goes to the agent,
// whose group tools work without a group being chosen.
const GROUP_TALK = /^(?:(?:please|pls|can you|could you|kindly)\s+)?(?:(?:list|show|display|tell me|see|which|what)\b[^?.!]*\bgroups?\b|(?:switch|change)\s+(?:over\s+)?to\b|(?:rename|remove|detach)\b[^?.!]*\bgroup\b)/i;
function groupFree(context, text, hr) {
  if (GROUP_FREE.test(clean(text)) || GROUP_TALK.test(clean(text))) return true;
  try {
    const { examplesFor } = require("./agent");
    return !!require("./smalltalk").reply(clean(text), (context.activity.from || {}).name, hr, examplesFor);
  } catch { return false; }
}

// Is this person in that group's chat? true / false, or null when Teams wouldn't say (then treat as "maybe").
const memberCache = new Map(); // groupId -> { at, ids }
async function isMember(group, userId) {
  const hit = memberCache.get(group.id);
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.ids.has(userId);
  try {
    const members = await scope.run(group, () => actions.getMembers());
    memberCache.set(group.id, { at: Date.now(), ids: new Set(members.map((m) => m.userId)) });
    return memberCache.get(group.id).ids.has(userId);
  } catch {
    return null;
  }
}

function pickCard(candidates, text) {
  return {
    type: "AdaptiveCard", version: "1.5", $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
    body: [
      { type: "TextBlock", text: "Which group is this for?", weight: "Bolder", size: "Medium", wrap: true },
      ...(text ? [{ type: "TextBlock", text: `“${text.length > 120 ? text.slice(0, 117) + "…" : text}”`, isSubtle: true, wrap: true }] : []),
    ],
    actions: candidates.map((g) => ({ type: "Action.Submit", title: g.name, data: { action: "grp_pick", groupId: g.id, text: text.length <= 800 ? text : "" } })),
  };
}

async function route(context) {
  const a = context.activity;
  const conv = a.conversation || {};
  const v = a.value || {};
  const text = (stripMentionsText(a) || "").trim();
  const userId = (a.from || {}).id;

  // Someone pressed a button on the "Which group?" card: remember the choice and run the original message there.
  if (v.action === "grp_pick") {
    const g = await groups.get(v.groupId);
    if (!g) return { group: null, text: "", reply: "That group isn't attached any more." };
    await groups.setActive(userId, g.id);
    try {
      await require("./commands").internals.replaceCard(context, { type: "AdaptiveCard", version: "1.5", body: [{ type: "TextBlock", text: `📍 **${g.name}**`, wrap: true }] });
    } catch { /* the card stays: harmless */ }
    if (!v.text) return { group: null, text: "", reply: `Using **${g.name}**. Send your request again.` };
    return { group: g, text: v.text, asText: true };
  }

  // A button on a card that was sent for a specific group.
  if (v._g) {
    const g = await groups.get(v._g);
    return g ? { group: g, text } : { group: null, text, reply: "That group isn't attached any more, so I can't do that." };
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

  const use = t0.match(/^(?:use group|switch to group|select group|switch to)\s+["“']?(.+?)["”']?$/i);
  if (use) {
    const g = await groups.byName(use[1]);
    if (g) {
      await groups.setActive(userId, g.id);
      return { group: null, text, reply: `📍 Now working on **${g.name}**.` };
    }
    // Not a group name. The exact `use group <x>` forms say so; a looser "switch to ..." goes on to the agent (it may mean something else).
    if (/^(?:use group|switch to group|select group)\b/i.test(t0)) return { group: null, text, reply: `I don't know a group called "${use[1]}". Say \`groups\` to see them.` };
  }

  // "… in Team A" (also "for", "on", "to") at the end of the message names the group for this request.
  // Matching ignores case, spaces and punctuation, so "in group2" finds "Group 2".
  const joints = [...text.matchAll(/\s+(?:in|for|on|to)\s+(?:the\s+)?(?:group\s+)?/gi)].reverse(); // last one first
  for (const m of joints) {
    const name = text.slice(m.index + m[0].length).replace(/^["“']|["”']?\s*[.!?]*$/g, "").trim();
    const g = name && ((await groups.byName(name)) || (await groups.byName(`group ${name}`))); // "in 2" → "Group 2"
    if (g) {
      await groups.setActive(userId, g.id);
      return { group: g, text: text.slice(0, m.index).trim() };
    }
  }

  if (all.length === 0) return { group: null, text };
  if (all.length === 1) return { group: all[0], text };

  // Several groups attached.
  const hr = await isHr(context);
  if (groupFree(context, text, hr)) return { group: null, text };
  const act = await groups.activeFor(userId);
  if (act) return { group: act, text, note: `📍 Using **${act.name}**. (To switch: \`use group <name>\`, or end a request with \`in <group name>\`.)` };
  let candidates = all;
  if (!hr) {
    // Employees: if they belong to exactly one attached group, that's it.
    const inGroup = [];
    for (const g of all) if ((await isMember(g, userId)) !== false) inGroup.push(g);
    if (inGroup.length === 1) return { group: inGroup[0], text };
    if (inGroup.length > 1) candidates = inGroup;
  }
  return { group: null, text, reply: actions.cardMessage(pickCard(candidates, t0)), replyIsCard: true };
}

module.exports = { route, pickCard, _memberCache: memberCache };
