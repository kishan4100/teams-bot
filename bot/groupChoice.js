// Several groups attached and the user is in a 1:1 chat: which group is a request about? Nothing is remembered between requests.
// groupRouter.js hands over either ONE group (the scope is set) or `choices`: the groups this person may mean. Then, per command / tool:
//   group "none": doesn't concern a group (help, feedback, list of groups)
//   group "all" : only shows something, so show it for every group, labelled
//   group "one" : changes or posts something, so it needs exactly one: narrowed with `relevant` (e.g. only groups with an open poll),
//                 and if several are left the user picks on a card (dropdown on the confirm card, or "Which group is this for?")
// choices: null = already resolved (or only one group attached); [] = this person isn't in any attached group.
const groups = require("./groups");
const scope = require("../poll/scope");
const polls = require("../poll/poll");
const actions = require("./teamsActions");

const NO_GROUP = "I couldn't find a group that you're in. Try asking me in the group chat itself.";
const isPersonal = (context) => ((context.activity.conversation || {}).conversationType || "") === "personal";

// ---------- Which groups does this apply to? Each runs inside a group's scope and returns true / false. ----------
const TYPES = { weekly: "weekly_attendance", friday: "friday_diet" };
const relevant = {
  openPoll: async (which) => (await polls.getOpenPolls()).some((p) => !which || p.type === TYPES[which]),
  santaJoining: async () => ((await require("../poll/santa").getCurrentEvent()) || {}).status === "joining",
  santaAny: async () => !!(await require("../poll/santa").getCurrentEvent()),
};
async function narrow(choices, test) {
  if (!test) return choices;
  const out = [];
  for (const g of choices) if (await scope.run(g, test)) out.push(g);
  return out;
}

// ---------- Cards ----------
const groupInput = (options, value, label = "Group") => ({
  type: "Input.ChoiceSet", id: "groupId", label, style: "compact", isRequired: true, errorMessage: "Pick a group first.", placeholder: "Choose a group",
  choices: options.map((g) => ({ title: g.name, value: g.id })), ...(value ? { value } : {}),
});

// What a confirm / preview card shows about the group: a dropdown (the named group already chosen), or just its name when there's
// no choice. [] when only one group is attached, or in a group chat (it's always that group).
async function cardItems(context, choices, { test, fixed, label } = {}) {
  const all = await groups.list();
  if (all.length < 2 || !isPersonal(context)) return [];
  const cur = scope.current();
  const options = fixed && cur ? [cur] : await narrow(choices || all, test);
  if (options.length > 1) return [groupInput(options, cur && options.some((g) => g.id === cur.id) ? cur.id : null, label)];
  const only = options[0] || cur;
  return only ? [{ type: "TextBlock", text: `📍 **${only.name}**`, wrap: true }] : [];
}

const MAX_CARRIED = 15000; // Teams limits the size of a card, and the original message travels in it
// "Which group is this for?": choosing one runs the original message there (groupRouter: grp_pick).
function pickCard(options, text) {
  const shown = text.replace(/\s+/g, " ").trim();
  const body = [
    { type: "TextBlock", text: "Which group is this for?", weight: "Bolder", size: "Medium", wrap: true },
    ...(shown ? [{ type: "TextBlock", text: `“${shown.length > 120 ? shown.slice(0, 117) + "…" : shown}”`, isSubtle: true, wrap: true }] : []),
  ];
  // One tap when it's short; a long text (a pasted menu) is put in the card only once, so it uses a dropdown.
  const buttons = options.length <= 5 && text.length <= 800;
  if (!buttons) body.push(groupInput(options));
  return {
    type: "AdaptiveCard", version: "1.5", $schema: "http://adaptivecards.io/schemas/adaptive-card.json", body,
    actions: buttons
      ? options.map((g) => ({ type: "Action.Submit", title: g.name, data: { action: "grp_pick", groupId: g.id, text } }))
      : [{ type: "Action.Submit", title: "Continue", data: { action: "grp_pick", text } }],
  };
}
async function ask(context, options, text) {
  if (text.length > MAX_CARRIED) return context.send("That message is too long for me to ask about the group. Please send it again with `in <group name>` at the end.");
  await context.send(actions.cardMessage(pickCard(options, text)));
}

// ---------- Running something ----------
// Show something for every group: texts are combined into one message (groups with the same answer share a label), cards follow.
// Groups where `test` fails are left out; if it fails everywhere, one plain answer ("There are no open polls right now.").
async function runAll(context, choices, fn, test) {
  if (!choices.length) return context.send(NO_GROUP);
  const shown = await narrow(choices, test);
  const byText = new Map(); // text -> group names
  const cards = [];
  for (const g of shown.length ? shown : choices.slice(0, 1)) {
    const texts = [];
    const capture = { activity: context.activity, api: context.api, log: context.log, send: async (m) => { (typeof m === "string" ? texts : cards).push(m); } };
    await scope.run(g, () => fn(capture));
    if (texts.length) byText.set(texts.join("\n\n"), [...(byText.get(texts.join("\n\n")) || []), g.name]);
  }
  if (byText.size) await context.send([...byText].map(([text, names]) => (shown.length ? `📍 **${names.join(", ")}**\n\n${text}` : text)).join("\n\n"));
  for (const c of cards) await context.send(c);
}

// Do something in one group. onPick(options): several groups are possible (default: the "Which group?" card with the original text).
async function runOne(context, choices, { test, none, text, note = true, onPick }, fn) {
  if (!choices.length) return context.send(NO_GROUP);
  const options = await narrow(choices, test);
  if (!options.length) return context.send(none);
  if (options.length > 1) return onPick ? onPick(options) : ask(context, options, text);
  if (note) await context.send(`📍 **${options[0].name}**`); // nobody named it, so say which one it is
  return scope.run(options[0], fn);
}

module.exports = { NO_GROUP, isPersonal, relevant, narrow, cardItems, pickCard, runAll, runOne };
