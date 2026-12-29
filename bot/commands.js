// Text commands (Person A, internal). handleCommand(context, text) → true if it handled the message.
//
// HR-only: every command below except "help". HR is identified by either env var (comma-separated lists):
//   HR_EMAIL   – email / UPN, checked by looking the sender up with getMemberById (result cached per user)
//   HR_USER_ID – Teams user id (activity.from.id) or AAD object id
// If neither is set, everyone counts as HR (that's the Playground setup; real Teams gets HR_EMAIL
// from env/.env.local via m365agents.local.yml).

const actions = require("./teamsActions");
const groups = require("./groups");
const choice = require("./groupChoice"); // several groups: which one is a request about?
const scope = require("../poll/scope");
// Person B's poll logic (merged 2026-11-22; was ./mocks/poll).
const polls = require("../poll/poll");
const kompass = require("./kompass");
const settings = require("../poll/settings");
const { nowInOffice, addDays, dayOfWeek, weeklyWeekStart, fridayOnOrAfter, closesAtFor } = require("./dates");
const { formatDay, formatDateTime } = require("./cards/pollCard");
const { buildMenuPreviewCard, buildMenuInputCard } = require("./cards/menuCards");
const { buildNewPollForm, buildPollPreview, buildPostedCard, buildPollChooser } = require("./cards/customPollCards");

const HELP = [
  "**Meal poll bot commands** (HR only):",
  "- `start weekly poll`: post next week's attendance poll",
  "- `start friday poll`: post the Friday veg / non-veg poll",
  "- `new poll`: create a poll on any topic (question, options, one or several answers, anonymous, optional close time)",
  "- `close poll` (or `close poll weekly` / `close poll friday`): close and post results; with several open polls I'll ask which",
  "- `reopen poll weekly` / `reopen poll friday`: reopen the last closed poll (votes are kept)",
  "- `remind` (or `remind weekly` / `remind friday`): remind people who haven't voted (@mentions them)",
  "- `set menu`: opens a box to paste the vendor's menu → preview → Confirm to post it",
  "- `show schedule`: when polls post, remind and close",
  "- `set schedule <weekly|friday> <post|remind|close> <day> <HH:mm>`: e.g. `set schedule friday close fri 12:30`",
  "- `use this chat`: send this once **in each group, @mentioning me** (e.g. `@Snack Overflow use this chat`). I can serve several groups; each has its own polls, menu, schedule and alerts",
  "- Several groups: in a 1:1 chat end a request with `in <group name>` (e.g. `start weekly poll in Team A`), for that request only. If you don't name one, I'll ask before posting or changing anything, and show all groups when you're just looking. `groups` lists them; `name this group <name>` / `remove this group` are sent inside the group",
  "- `feedback summary`: the main themes from the last 7 days of meal feedback",
  "- Secret Santa (in plain English): *start a secret santa called Office Santa 2026, budget 500* posts a Join card in the group; later *draw the secret santa* draws it and privately messages everyone their person (needs 3+ people)",
  "- Repeating reminders (plain English): *remind everyone at 6:30 pm Mon to Fri to switch off the AC and lights*, or for one day only: *tomorrow at 5 pm tell everyone about the party*; later *show scheduled reminders*, *stop the first scheduled reminder*",
  "- Where reminders go: add *privately* or *in the group* to any reminder (*remind non-voters privately*, *remind everyone at 6:30 pm Mon to Fri in the group …*). Default for automatic poll reminders: *send reminders privately from now on* / *in the group*",
  "- `help`: show this list",
  "",
  "**For everyone:**",
  "- `feedback <comment>`: anonymous meal feedback, e.g. `feedback 👍 loved the biryani`",
  "- `my santa`: who you're Secret Santa for (use it in this 1:1 chat); `santa status`: is a Secret Santa open and how many joined",
  "- Or just ask in plain English: *what's for lunch on Wednesday?*, *did I vote?*, *which polls are open?*, *what's the menu tomorrow?* (HR: *push the friday cutoff to 12:30*, *make a poll about the team outing*, *start a secret santa*, *draw the secret santa*)",
  "",
  "Tip: after `use this chat`, run all other commands in a 1:1 chat with me; only the posts go to the group.",
].join("\n");

let warnedNoHr = false;
const hrLookupCache = new Map(); // Teams user id -> true/false (successful lookups only)
const listEnv = (name) => (process.env[name] || "").split(",").map((s) => s.trim()).filter(Boolean);

async function isHr(context) {
  const ids = listEnv("HR_USER_ID");
  const emails = listEnv("HR_EMAIL").map((e) => e.toLowerCase());
  if (ids.length === 0 && emails.length === 0) {
    if (!warnedNoHr) {
      context.log.warn("HR_EMAIL / HR_USER_ID not set: everyone is treated as HR (OK for Playground only).");
      warnedNoHr = true;
    }
    return true;
  }
  const from = context.activity.from || {};
  if (ids.includes(from.id) || (from.aadObjectId && ids.includes(from.aadObjectId))) return true;
  if (emails.length === 0) return false;
  if (hrLookupCache.has(from.id)) return hrLookupCache.get(from.id);
  try {
    const member = await context.api.conversations.getMemberById(context.activity.conversation.id, from.id);
    // Only our own company's emails count: another company's admin decides which emails their accounts have.
    const ours = actions.isOurs((member && member.tenantId) || (context.activity.conversation || {}).tenantId);
    const ok = ours && [member && member.email, member && member.userPrincipalName]
      .filter(Boolean)
      .some((e) => emails.includes(String(e).toLowerCase()));
    hrLookupCache.set(from.id, ok);
    return ok;
  } catch (err) {
    context.log.warn(`HR check: couldn't look up ${from.id}: ${err.message}`);
    return false; // not cached, so it's retried next time
  }
}

function nowString() {
  const n = nowInOffice();
  return `${n.date}T${n.time}`;
}

// Shared by both "start" commands.
async function startPoll(context, type, args, label) {
  const pollId = `${type}-${args.weekStart || args.date}`;
  const existing = await polls.getPoll(pollId);
  if (existing && existing.status === "closed") {
    await context.send(`The ${label} is already closed. To open it again, send \`reopen poll ${type === "friday_diet" ? "friday" : "weekly"}\`.`);
    return;
  }
  if (existing && actions.hasPollCardInTarget(pollId)) {
    await context.send(`The ${label} is already open in the group. Scroll up there to find its card.`);
    return;
  }
  // Otherwise (card never posted, posted before a restart, or posted to an older target chat):
  // (re-)post it to the current group chat with its existing votes.
  const poll = await polls.createPoll(type, args); // returns the existing poll (votes kept) if it exists
  actions.setTarget(context);
  await actions.postPollCard(poll);
  if (poll.closesAt && poll.closesAt <= nowString()) {
    await context.send(`⚠️ Its close time (${formatDateTime(poll.closesAt)}) has already passed, so the scheduler may close it straight away.`);
  }
}

async function startWeekly(context) {
  const { date } = nowInOffice();
  const weekStart = weeklyWeekStart(date);
  const schedule = await polls.getSchedule();
  await startPoll(context, "weekly_attendance", {
    weekStart,
    weekEnd: addDays(weekStart, 4),
    closesAt: closesAtFor(weekStart, schedule.weekly.close),
  }, `weekly poll for the week of ${formatDay(weekStart)}`);
}

async function startFriday(context) {
  const { date: today } = nowInOffice();
  const date = fridayOnOrAfter(today);
  const schedule = await polls.getSchedule();
  await startPoll(context, "friday_diet", {
    date,
    closesAt: closesAtFor(date, schedule.friday.close),
  }, `Friday poll for ${formatDay(date)}`);
}

async function closePollCmd(context, which) {
  const typeFor = { weekly: "weekly_attendance", friday: "friday_diet" };
  if (which && !typeFor[which]) {
    await context.send("Use `close poll`, `close poll weekly` or `close poll friday`.");
    return;
  }
  let open = await polls.getOpenPolls();
  if (which) open = open.filter((p) => p.type === typeFor[which]);
  if (open.length === 0) {
    await context.send(which ? `There's no open ${which} poll.` : "There are no open polls.");
    return;
  }
  if (open.length > 1) {
    await context.send(actions.cardMessage(buildPollChooser(open, "close")));
    return;
  }
  await closeOne(context, open[0].pollId);
}

// Close one poll and post its results. Returns the closed poll, or null if it was already closed / unknown.
async function closeOne(context, pollId) {
  const poll = await polls.getPoll(pollId);
  if (!poll) {
    await context.send("That poll doesn't exist any more.");
    return null;
  }
  if (poll.status === "closed") {
    await context.send("That poll is already closed.");
    return null;
  }
  actions.setTarget(context);
  const summary = await polls.closePoll(pollId);
  await actions.postSummary(summary); // also flips the original card to "closed"
  return polls.getPoll(pollId);
}

// Teams may deliver pasted multi-line text as HTML (<p>, <br>, entities). Turn it back into plain lines.
// (Not verified for every Teams client; Playground sends plain text.)
function htmlToText(s) {
  if (!/<[a-z][^>]*>/i.test(s)) return s;
  return s
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

async function setMenuCmd(context, rawText) {
  if (!rawText.trim()) {
    // No text yet: show a card with a multi-line box (keeps line breaks when pasting).
    await context.send(actions.cardMessage(buildMenuInputCard()));
    return;
  }
  let menu = await polls.parseMenu(rawText);
  if (menu.warnings.length && kompass.enabled()) {
    try {
      menu = aiMenu(await kompass.extract("menu", rawText, nowInOffice().date), rawText);
    } catch (err) {
      context.log.warn(`AI menu parse failed, using the regular parser: ${err.message}`);
    }
  }
  actions.setTarget(context);
  await actions.postMenuPreview(menu);
}

// Kompass menu JSON → the same menu shape parseMenu returns. Throws if the output isn't usable.
const DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"];
const strings = (a) => (Array.isArray(a) ? a.map(String).map((s) => s.trim()).filter(Boolean) : []);
function aiMenu(ai, rawText) {
  if (!ai || !Array.isArray(ai.days) || ai.days.length !== 5) throw new Error("unexpected menu reader output");
  const ok = typeof ai.weekStart === "string" && /^\d{4}-\d{2}-\d{2}$/.test(ai.weekStart) && dayOfWeek(ai.weekStart) === 1;
  const weekStart = ok ? ai.weekStart : null; // null → preview shows the week picker
  return {
    weekStart,
    weekEnd: weekStart && addDays(weekStart, 4),
    rawText,
    days: DAYS.map((day, i) => ({
      day,
      date: weekStart && addDays(weekStart, i),
      breakfast: strings(ai.days[i].breakfast),
      lunch: strings(ai.days[i].lunch),
    })),
    warnings: ["The menu wasn't in the usual format, so please check each day before posting.", ...strings(ai.warnings)],
  };
}

// Edit the preview card the button was clicked on.
async function updatePreview(context, menu, opts) {
  const { activity } = context;
  if (!activity.replyToId) return;
  try {
    await context.api.conversations.updateActivity(
      activity.conversation.id, activity.replyToId, actions.cardMessage(buildMenuPreviewCard(menu, opts))
    );
  } catch (err) {
    context.log.warn(`Could not update menu preview: ${err.message}`);
  }
}

// Buttons on the menu preview card: menu_setweek / menu_confirm / menu_cancel.
async function handleMenuAction(context) {
  if (!(await isHr(context))) {
    await context.send("Sorry, only HR can do that.");
    return;
  }
  const { action, menu, weekStart, menuText } = context.activity.value;
  try {
    if (action === "menu_text") {
      if (!menuText || !menuText.trim()) {
        await context.send("The box is empty. Paste the menu into it, then press Preview.");
        return;
      }
      await setMenuCmd(context, menuText);
    } else if (action === "menu_cancel") {
      await updatePreview(context, menu, { status: "cancelled" });
    } else if (action === "menu_setweek") {
      if (!weekStart) {
        await context.send("Please pick a date first.");
        return;
      }
      const dated = await polls.setMenuWeek(menu, weekStart); // throws if not YYYY-MM-DD
      await updatePreview(context, dated, {});
    } else if (action === "menu_confirm") {
      await polls.saveMenu(menu);
      await actions.postMenuCard(menu);
      await updatePreview(context, menu, { status: "posted" });
    }
  } catch (err) {
    context.log.error(`Menu action ${action} failed: ${err.stack || err.message}`);
    await context.send(`Sorry, that didn't work: ${err.message}`);
  }
}

async function useThisChatCmd(context) {
  const { group, created } = await actions.useThisChat(context);
  const personal = (context.activity.conversation.conversationType || "") === "personal";
  const n = (await groups.list()).length;
  if (personal) {
    await context.send("OK, I'll post polls, results and the menu **in this 1:1 chat**. (For the real setup, send `use this chat` in the group instead.)");
    return;
  }
  await context.send(
    (created ? `✅ Got it. This chat is attached as **${group.name}**. ` : `✅ This chat is already attached as **${group.name}**. `) +
      "Polls, results and the menu for it are posted **here**, and it has its own schedule, menu and alerts." +
      (created && n > 1 ? ` I now serve ${n} groups: in a 1:1 chat, end a request with \`in ${group.name}\`. Rename it with \`name this group <new name>\`.` : " HR can run the other commands from a 1:1 chat with me.") +
      (created && !group.nameFrom ? " I couldn't read this chat's name, so I gave it that one: change it with `name this group <name>`." : "")
  );
}

// `groups`: every attached group.
async function groupsCmd(context) {
  await groups.refreshNames(); // a chat may have been renamed in Teams
  const all = await groups.list();
  if (!all.length) return context.send("No group is attached yet. Open a group chat, mention me and send `use this chat`.");
  await context.send(["**Attached groups:**", ...all.map((g) => `- **${g.name}**`), "", "In a 1:1 chat, end a request with `in <group name>`. If you don't, I'll ask."].join("\n"));
}

function inGroupOnly(context) {
  const g = scope.current();
  if (!g || (context.activity.conversation.conversationType || "") === "personal") {
    context.send("Send that inside the group chat itself (mention me there).");
    return null;
  }
  return g;
}
async function nameGroupCmd(context, m) {
  const g = inGroupOnly(context);
  if (!g) return;
  const renamed = await groups.rename(g.id, m[1]);
  await context.send(`✅ This group is now called **${renamed.name}**.`);
}
async function removeGroupCmd(context) {
  const g = inGroupOnly(context);
  if (!g) return;
  await groups.remove(g.id);
  await context.send(`✅ **${g.name}** is detached: I won't post here any more. Its polls and settings are kept; \`use this chat\` here brings them back.`);
}

// Pick the single open poll (optionally of one type). Replies to HR and returns null if ambiguous/none.
async function pickOpenPoll(context, which, verb) {
  const typeFor = { weekly: "weekly_attendance", friday: "friday_diet" };
  if (which && !typeFor[which]) {
    await context.send(`Use \`${verb}\`, \`${verb} weekly\` or \`${verb} friday\`.`);
    return null;
  }
  let open = await polls.getOpenPolls();
  if (which) open = open.filter((p) => p.type === typeFor[which]);
  if (open.length === 0) {
    await context.send(which ? `There's no open ${which} poll.` : "There are no open polls.");
    return null;
  }
  if (open.length > 1) {
    await context.send(actions.cardMessage(buildPollChooser(open, verb)));
    return null;
  }
  return open[0];
}

async function remindCmd(context, which, delivery) {
  const poll = await pickOpenPoll(context, which, "remind");
  if (!poll) return;
  await remindPoll(context, poll, delivery);
}

// delivery: "group" (@mention in the group chat) or "dm" (private message to each person); default = HR's saved setting.
async function remindPoll(context, poll, delivery) {
  if (poll.status !== "open") {
    await context.send("That poll is closed, so there's nothing to remind about.");
    return;
  }
  actions.setTarget(context);
  let members = null;
  try {
    members = await actions.getMembers();
  } catch (err) {
    context.log.warn(`getMembers failed, sending a general reminder: ${err.message}`);
  }
  if (!members) {
    await actions.sendReminder(poll, null);
    await context.send("I couldn't get the member list, so I posted a general reminder (no @mentions).");
    return;
  }
  const nonVoters = await polls.getNonVoters(poll.pollId, members);
  if (nonVoters.length === 0) {
    await context.send("Everyone has voted already 🎉 No reminder sent.");
    return;
  }
  const how = delivery || (await settings.getDelivery());
  const { failed } = (await actions.sendReminder(poll, nonVoters, how)) || { failed: [] };
  await context.send(
    `Reminder ${how === "dm" ? "sent privately" : "posted in the group"}. ${nonVoters.length} of ${members.length} people haven't voted: ${nonVoters.map((m) => m.name).join(", ")}.` +
      (failed.length ? ` I couldn't message ${failed.join(", ")} privately, so I @mentioned them in the group.` : "")
  );
}

function scheduleText(sch) {
  const row = (label, e) => `- ${label}: **${e.day} ${e.time}**`;
  return [
    "**Schedule** (Asia/Kolkata):",
    "",
    "**Weekly attendance poll**",
    row("Post", sch.weekly.post),
    row("Reminders start", sch.weekly.remind),
    row("Close", sch.weekly.close),
    "",
    "**Friday lunch poll**",
    row("Post", sch.friday.post),
    row("Reminders start", sch.friday.remind),
    row("Close", sch.friday.close),
    "",
    `Reminders repeat every ${sch.remindEveryMinutes} min to people who haven't voted (weekly: only 09:00–21:00).`,
    "Change with e.g. `set schedule weekly post sat 10:00`.",
  ].join("\n");
}

async function showScheduleCmd(context) {
  await context.send(scheduleText(await polls.getSchedule()));
}

// reopen poll <weekly|friday>: latest closed poll of that kind, votes kept. Close time from the schedule;
// if that has already passed, no auto-close (HR closes it with `close poll`).
async function reopenPollCmd(context, which) {
  const typeFor = { weekly: "weekly_attendance", friday: "friday_diet" };
  if (!typeFor[which]) {
    await context.send("Say `reopen poll weekly` or `reopen poll friday`.");
    return;
  }
  const schedule = await polls.getSchedule();
  const poll = await polls.reopenLatestPoll(typeFor[which], (p) => {
    const closesAt = closesAtFor(p.weekStart || p.date, schedule[which].close);
    return closesAt > nowString() ? closesAt : null;
  });
  if (!poll) {
    await context.send(`There's no closed ${which} poll to reopen (the latest one is still open, or none exists).`);
    return;
  }
  actions.setTarget(context);
  try {
    await actions.updatePollCard(poll); // flip the existing card back to open
  } catch {
    await actions.postPollCard(poll); // card unknown (e.g. after a restart): post a fresh one
  }
  const votes = Object.keys(poll.responses).length;
  await context.send(
    `✅ Reopened the ${which} poll (${votes} vote${votes === 1 ? "" : "s"} kept). ` +
      (poll.closesAt
        ? `It closes ${formatDateTime(poll.closesAt)}.`
        : `Its scheduled close time has passed, so it stays open until you send \`close poll ${which}\`.`)
  );
}

// A new close time also applies to the open poll of that kind (same rule as when it was created). Returns lines for HR.
async function moveOpenCloseTimes(context, kind, closeEntry) {
  const type = { weekly: "weekly_attendance", friday: "friday_diet" }[kind];
  const lines = [];
  for (const open of (await polls.getOpenPolls()).filter((p) => p.type === type)) {
    const poll = await polls.setCloseTime(open.pollId, closesAtFor(open.weekStart || open.date, closeEntry));
    try {
      await actions.updatePollCard(poll); // shows the new "Closes:" time on the card
    } catch (err) {
      context.log.warn(`Could not refresh poll card ${poll.pollId}: ${err.message}`);
    }
    const passed = poll.closesAt <= nowString() ? " That time has already passed, so it will close in a moment." : "";
    lines.push(`The open ${kind} poll now closes ${formatDateTime(poll.closesAt)}.${passed}`);
  }
  return lines;
}

async function setScheduleCmd(context, m) {
  const [, kind, event, day, time] = m;
  try {
    const k = kind.toLowerCase();
    const sch = await polls.setSchedule(k, event.toLowerCase(), day, time);
    const moved = event.toLowerCase() === "close" ? await moveOpenCloseTimes(context, k, sch[k].close) : [];
    await context.send([`✅ Updated. ${scheduleText(sch)}`, ...moved].join("\n\n"));
  } catch (err) {
    // setSchedule throws readable messages on bad input (agreed in v3.2), so show them as-is.
    await context.send(`That didn't work: ${err.message}\nFormat: \`set schedule <weekly|friday> <post|remind|close> <day> <HH:mm>\``);
  }
}

// ---------- Meal feedback (anonymous: only date + text are stored) ----------
const feedbackCol = () => require("../poll/store").col("feedback", { global: true }); // shared by all groups; no user ids stored
const loadFeedback = async () => (await feedbackCol().all()).sort((a, b) => String(a.date).localeCompare(String(b.date)));

async function feedbackCmd(context, m) {
  const id = `${Date.now().toString(36)}-${require("crypto").randomBytes(3).toString("hex")}`;
  await feedbackCol().put(id, { date: nowInOffice().date, text: m[1].slice(0, 500) });
  await context.send("Thanks! Your feedback was saved anonymously. 🙏");
}

async function feedbackSummaryCmd(context) {
  const { date } = nowInOffice();
  const recent = (await loadFeedback()).filter((f) => f.date >= addDays(date, -7)).map((f) => f.text);
  if (recent.length === 0) {
    await context.send("No feedback in the last 7 days.");
    return;
  }
  if (!kompass.enabled()) {
    await context.send(`**Feedback, last 7 days** (${recent.length}):\n\n${recent.map((t) => `- ${t}`).join("\n")}`);
    return;
  }
  const out = await kompass.extract("feedback", recent.join("\n"), date);
  const icon = { positive: "👍", negative: "👎" };
  const themes = ((out && out.themes) || []).map(
    (t) => `- ${icon[t.sentiment] || "↔️"} **${t.theme}** (${t.count}): _"${t.example}"_`
  );
  await context.send([`**Feedback, last 7 days** (${recent.length} comments)`, "", out && out.summary, "", ...themes].join("\n"));
}

// ---------- Plain-English messages (Kompass Chat workflow) ----------
// Date, current time and weekday from the bot's own clock, so "in 30 minutes" / "tomorrow" / "this Friday" resolve correctly.
function officeNow() {
  const { date, time } = nowInOffice();
  return `${date} ${time.slice(0, 5)} (${["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][dayOfWeek(date)]}, Asia/Kolkata)`;
}

// Sends the user's own votes and this/next week's menu as context. Never sends other people's names or votes.
// choices (several possible groups): everything labelled by group, for those groups only.
async function chatContext(context, choices) {
  if (choices) {
    const menus = {}, votes = [];
    for (const g of choices) {
      const c = await scope.run(g, () => chatContext(context));
      if (c.menu) menus[g.name] = JSON.parse(c.menu);
      if (c.my_votes) votes.push(...c.my_votes.split("\n").map((l) => `[${g.name}] ${l}`));
    }
    return { today: officeNow(), menu: Object.keys(menus).length ? JSON.stringify(menus) : "", my_votes: votes.join("\n") };
  }
  const { date } = nowInOffice(); // server clock, office time zone (Asia/Kolkata)
  const monday = addDays(date, -((dayOfWeek(date) + 6) % 7));
  const menus = (await Promise.all([monday, addDays(monday, 7)].map((d) => polls.getMenu(d))))
    .filter(Boolean)
    .map((m) => ({ weekStart: m.weekStart, days: m.days.map(({ day, date: d, breakfast, lunch }) => ({ day, date: d, breakfast, lunch })) }));

  const userId = context.activity.from.id;
  // The user's own choice in a poll, as text. Handles single and several answers (custom polls can allow several).
  const choiceOf = (p) => {
    const r = p.responses[userId];
    if (!r) return "not voted yet";
    const ids = r.optionIds || [r.optionId];
    const labels = ids.map((id) => (p.options.find((o) => o.id === id) || {}).label).filter(Boolean);
    return labels.length ? labels.join(", ") : "voted";
  };
  const ids = [`weekly_attendance-${monday}`, `weekly_attendance-${addDays(monday, 7)}`, `friday_diet-${addDays(monday, 4)}`];
  const meal = (await Promise.all(ids.map((id) => polls.getPoll(id)))).filter(Boolean);
  const custom = (await polls.getOpenPolls()).filter((p) => p.type === "custom"); // any-topic polls that are open now
  const votes = [...meal, ...custom].map((p) => {
    const title = p.type === "custom" ? `Poll "${p.question}"` : p.type === "friday_diet" ? `Friday lunch poll for ${p.date}` : `Weekly poll for week of ${p.weekStart}`;
    return `${title} (${p.status}): ${choiceOf(p)}`;
  });

  return {
    today: officeNow(),
    menu: menus.length ? JSON.stringify(menus) : "",
    my_votes: votes.join("\n"),
  };
}

// Fallback for anything that isn't an exact command. Returns nothing; always replies.
async function aiChat(context, text, choices) {
  // Greetings, thanks, "what can you do?": answered in code first (instant, works without the AI).
  const hr = await isHr(context);
  const { examplesFor } = require("./agent");
  const small = require("./smalltalk").reply(text, (context.activity.from || {}).name, hr, examplesFor);
  if (small) {
    await context.send(small);
    return;
  }
  // Nothing matched: say so kindly and show a few things that would work for this person.
  const sorry = `Hmm, I didn't quite get that. 🤔 Try something like:\n${examplesFor(hr, 3).map((e) => `- ${e}`).join("\n")}\n\nSay *what can you do?* for the full list, or \`help\`.`;
  if (!text || !kompass.enabled()) {
    await context.send(sorry);
    return;
  }
  // General agent first (opt-in via KOMPASS_AGENT_FLOW_ID); it returns false to fall through to the Chat flow below.
  if (kompass.agentEnabled() && (await require("./agent").handleMessage(context, text, choices))) return;
  let out;
  try {
    out = await kompass.chat({ message: text.slice(0, 1000), is_hr: String(await isHr(context)), ...(await chatContext(context, choices)) });
  } catch (err) {
    context.log.warn(`AI chat failed: ${err.message}`);
    await context.send(sorry);
    return;
  }
  if (out && out.type === "command" && typeof out.command === "string") {
    await context.send(`On it: \`${out.command}\``);
    // Goes through the normal command path, so the HR check still applies; no AI call again from here.
    if (!(await handleCommand(context, out.command, choices))) await context.send(sorry);
  } else if (out && out.type === "answer" && out.text) {
    await context.send(out.text);
  } else {
    await context.send(sorry);
  }
}

// ---------- Custom (any-topic) polls ----------
async function newPollCmd(context) {
  await context.send(actions.cardMessage(buildNewPollForm()));
}

// Always worked out from the date and the time. Don't read a draft's closesAt back from a card: a full date-time in a card's data came
// back from Teams in another format, and the poll couldn't be posted.
const draftClosesAt = (d) => (d.closeDate ? `${d.closeDate}T${(d.closeTime || "18:00").slice(0, 5)}:00` : null);

// Card inputs → draft. Returns { draft } or { error, draft } (draft is kept so the form can be re-shown filled in).
function parseDraft(v) {
  const draft = {
    question: String(v.q || "").trim(),
    options: String(v.opts || "").split(/\r?\n/).map((o) => o.trim()).filter(Boolean),
    multi: v.multi === "true",
    anonymous: v.anonymous === "true",
    closeDate: v.closeDate || "",
    closeTime: v.closeTime || "",
    closesAt: null,
  };
  if (!draft.question) return { draft, error: "Please enter a question." };
  if (draft.options.length < 2) return { draft, error: "Please enter at least 2 options, one per line." };
  if (draft.options.length > 10) return { draft, error: "At most 10 options, please." };
  if (new Set(draft.options.map((o) => o.toLowerCase())).size !== draft.options.length) return { draft, error: "Two options are the same." };
  if (draft.closeTime && !draft.closeDate) return { draft, error: "Pick a close date too (or clear the time)." };
  if (draft.closeDate) {
    draft.closeTime = draft.closeTime || "18:00"; // date without a time → 18:00 (shown in the preview)
    draft.closesAt = draftClosesAt(draft);
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00$/.test(draft.closesAt)) return { draft, error: "That close date/time doesn't look right." };
    if (draft.closesAt <= nowString()) return { draft, error: "The close time is in the past." };
  }
  draft.draftId = require("crypto").randomBytes(6).toString("hex");
  return { draft };
}

// Replace the card the button was clicked on (falls back to sending a new one).
async function replaceCard(context, cardJson) {
  const { activity } = context;
  const msg = actions.cardMessage(cardJson);
  if (activity.replyToId) {
    try {
      await context.api.conversations.updateActivity(activity.conversation.id, activity.replyToId, msg);
      return;
    } catch (err) {
      context.log.warn(`Could not update card, sending a new one: ${err.message}`);
    }
  }
  await context.send(msg);
}

// "📍 Team A" for a card in a 1:1 chat when several groups are attached, else null.
async function groupLine(context) {
  const g = scope.current();
  return g && choice.isPersonal(context) && (await groups.list()).length > 1 ? `📍 ${g.name}` : null;
}

const postedDrafts = new Set(); // guards against a double-click on "Post" creating two polls

async function handleCustomPollAction(context, choices) {
  if (!(await isHr(context))) {
    await context.send("Sorry, only HR can do that.");
    return;
  }
  const v = context.activity.value;
  try {
    if (v.action === "cpoll_cancel") {
      await replaceCard(context, { type: "AdaptiveCard", version: "1.5", body: [{ type: "TextBlock", text: "❌ Poll cancelled. Nothing was posted." }] });
    } else if (v.action === "cpoll_preview") {
      const { draft, error } = parseDraft(v);
      await replaceCard(context, error ? buildNewPollForm(draft, error) : buildPollPreview(draft, await choice.cardItems(context, choices, { label: "Post to" })));
    } else if (v.action === "cpoll_edit") {
      await replaceCard(context, buildNewPollForm(v.draft || {}));
    } else if (v.action === "cpoll_post") {
      if (choices) {
        await context.send("Pick a group on the card first, then press Post.");
        return;
      }
      const d = v.draft || {};
      if (d.draftId && postedDrafts.has(d.draftId)) {
        await context.send("This poll was already posted.");
        return;
      }
      if (!actions.getTargetInfo()) {
        await context.send("No group chat set yet. Open the group chat and send `@Snack Overflow use this chat` there first.");
        return;
      }
      const from = context.activity.from || {};
      const poll = await polls.createCustomPoll({
        question: d.question, options: d.options, multi: d.multi, anonymous: d.anonymous, closesAt: draftClosesAt(d),
        createdBy: { userId: from.id, name: from.name || null },
      });
      if (d.draftId) postedDrafts.add(d.draftId);
      actions.setTarget(context);
      await actions.postPollCard(poll);
      await replaceCard(context, buildPostedCard(poll, await groupLine(context)));
    } else if (v.action === "cpoll_remind") {
      const poll = await polls.getPoll(v.pollId);
      if (!poll) {
        await context.send("That poll doesn't exist any more.");
        return;
      }
      await remindPoll(context, poll);
    } else if (v.action === "cpoll_close") {
      const closed = await closeOne(context, v.pollId);
      if (closed && v.from === "posted") await replaceCard(context, buildPostedCard(closed, await groupLine(context)));
      else if (closed) await context.send("Closed. The results are posted in the group.");
    }
  } catch (err) {
    context.log.error(`Custom poll action ${v.action} failed: ${err.stack || err.message}`);
    await context.send(`Sorry, that didn't work: ${err.message}`);
  }
}

const { openPoll, santaAny } = choice.relevant;
const word = (m) => m[1] && m[1].toLowerCase();
// group: how a command behaves when several groups are possible: "none" | "all" | "one" (default), see groupChoice.js.
// test(m): is the command relevant in the current group? none: what to say if it isn't in any.
const COMMANDS = [
  { re: /^help$/i, group: "none", hrOnly: false, run: (ctx) => ctx.send(HELP) },
  { re: /^feedback summary$/i, group: "none", hrOnly: true, run: feedbackSummaryCmd },
  { re: /^feedback (.+)$/i, group: "none", hrOnly: false, run: feedbackCmd },
  { re: /^use this chat$/i, group: "none", hrOnly: true, run: useThisChatCmd },
  { re: /^(?:groups|list groups|show groups|my groups|which group)$/i, group: "none", hrOnly: true, run: groupsCmd },
  { re: /^name this group (.+)$/i, group: "none", hrOnly: true, run: nameGroupCmd },
  { re: /^(?:remove|detach) this group$/i, group: "none", hrOnly: true, run: removeGroupCmd },
  { re: /^show schedule$/i, group: "all", hrOnly: true, run: showScheduleCmd },
  { re: /^set schedule (\S+) (\S+) (\S+) (\S+)$/i, hrOnly: true, run: setScheduleCmd },
  {
    re: /^set schedule\b.*$/i,
    group: "none",
    hrOnly: true,
    run: (ctx) => ctx.send("Format: `set schedule <weekly|friday> <post|remind|close> <day> <HH:mm>`, e.g. `set schedule friday close fri 12:30`"),
  },
  { re: /^my santa$/i, group: "all", test: () => santaAny, hrOnly: false, run: (ctx) => require("./santa").mySanta(ctx) },
  { re: /^santa status$/i, group: "all", test: () => santaAny, hrOnly: false, run: (ctx) => require("./santa").santaStatus(ctx) },
  { re: /^new poll$/i, group: "none", hrOnly: true, run: newPollCmd },
  { re: /^start weekly poll$/i, hrOnly: true, run: startWeekly },
  { re: /^start friday poll$/i, hrOnly: true, run: startFriday },
  { re: /^remind(?:\s+(\w+))?$/i, hrOnly: true, test: (m) => () => openPoll(word(m)), none: "There's no open poll like that in any group.", run: (ctx, m) => remindCmd(ctx, word(m)) },
  { re: /^close poll(?:\s+(\w+))?$/i, hrOnly: true, test: (m) => () => openPoll(word(m)), none: "There's no open poll like that in any group.", run: (ctx, m) => closePollCmd(ctx, word(m)) },
  { re: /^reopen poll(?:\s+(\w+))?$/i, hrOnly: true, run: (ctx, m) => reopenPollCmd(ctx, word(m)) },
];

// Runs a matched command in the right group(s).
function runCommand(context, cmd, m, text, choices) {
  if (!choices || cmd.group === "none") return cmd.run(context, m);
  const test = cmd.test && cmd.test(m);
  if (cmd.group === "all") return choice.runAll(context, choices, (ctx) => cmd.run(ctx, m), test);
  return choice.runOne(context, choices, { test, none: cmd.none, text }, () => cmd.run(context, m));
}

async function handleCommand(context, rawText, choices = null) {
  // Drop any leftover "<at>Bot</at>" mention text (stripMentionsText only removes mentions listed in entities).
  const text = htmlToText((rawText || "").replace(/<at>[^<]*<\/at>/gi, " ")).trim();
  // "set menu" keeps its line breaks, so it's matched before whitespace is collapsed.
  const menuMatch = text.match(/^\s*set menu\b[ \t]*\r?\n?([\s\S]*)$/i);
  if (menuMatch) {
    if (!(await isHr(context))) {
      await context.send("Sorry, only HR can use that command.");
      return true;
    }
    try {
      if (choices) await choice.runOne(context, choices, { text }, () => setMenuCmd(context, menuMatch[1]));
      else await setMenuCmd(context, menuMatch[1]);
    } catch (err) {
      context.log.error(`set menu failed: ${err.stack || err.message}`);
      await context.send(`Sorry, that didn't work: ${err.message}`);
    }
    return true;
  }

  const clean = text.replace(/\s+/g, " ").trim();
  for (const cmd of COMMANDS) {
    const m = clean.match(cmd.re);
    if (!m) continue;
    if (cmd.hrOnly && !(await isHr(context))) {
      await context.send("Sorry, only HR can use that command.");
      return true;
    }
    try {
      await runCommand(context, cmd, m, clean, choices);
    } catch (err) {
      context.log.error(`Command "${clean}" failed: ${err.stack || err.message}`);
      await context.send(`Sorry, that didn't work: ${err.message}`);
    }
    return true;
  }
  return false;
}

// Pieces the agent's tools wrap (kept here so the existing commands stay the single implementation).
const internals = {
  isHr, chatContext, replaceCard, nowString, groupsCmd,
  closePollCmd, reopenPollCmd, remindCmd, startWeekly, startFriday, showScheduleCmd, setScheduleCmd, feedbackCmd, feedbackSummaryCmd,
};

module.exports = { internals, handleCommand, handleMenuAction, handleCustomPollAction, parseDraft, htmlToText, aiChat, aiMenu };
