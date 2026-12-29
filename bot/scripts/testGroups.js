// Several attached groups: registry, separate data per group, scheduler loop, posting target, message routing.
// Fake Teams API, temp data folders. Run: node scripts/testGroups.js
// Tests never touch a real database: bot/.env sets MONGODB_URI for the bot, so switch it off here (runAll's MongoDB pass sets SNACK_TEST_MONGO).
if (!process.env.SNACK_TEST_MONGO) process.env.MONGODB_URI = '';
const assert = require("assert"), os = require("os"), path = require("path"), fs = require("fs");
process.env.BOT_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "grp-bot-"));
process.env.POLL_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "grp-poll-"));
process.env.HR_USER_ID = "hr1";
// A single saved chat from before multi-group: must become the first group.
fs.writeFileSync(path.join(process.env.BOT_DATA_DIR, "target.json"), JSON.stringify({ conversationId: "convA", conversationType: "groupChat", setAt: "2026-11-01T00:00:00Z" }));

const groups = require("../groups");
const scope = require("../../poll/scope");
const polls = require("../../poll/poll");
const announce = require("../../poll/announce");
const santa = require("../../poll/santa");
const settings = require("../../poll/settings");
const scheduler = require("../../poll/scheduler");
const actions = require("../teamsActions");
const router = require("../groupRouter");

const sent = []; // { cid, text, card }
const api = { conversations: {
  getMembers: async (cid) => (cid === "convA" ? [{ id: "u1", name: "U1" }, { id: "u2", name: "U2" }] : [{ id: "u2", name: "U2" }, { id: "u3", name: "U3" }]),
  createActivity: async (cid, m) => { sent.push({ cid, text: m.text, card: m.attachments && m.attachments[0].content }); return { id: "act" + sent.length }; },
  updateActivity: async () => ({}),
} };
const mk = (convId, type, from, text, value) => ({ activity: { text, value, from: { id: from, name: from }, conversation: { id: convId, conversationType: type, tenantId: "t" }, entities: [] }, api, log: { warn() {}, error() {} }, send: async () => {} });

(async () => {
  // --- registry ---
  let list = await groups.list();
  assert.strictEqual(list.length, 1); assert.strictEqual(list[0].conversationId, "convA"); assert.strictEqual(list[0].dir, ""); // migrated, keeps the base data folder
  const ctxB = mk("convB", "groupChat", "hr1", "use this chat");
  await actions.noteActivity(ctxB);
  const addB = await actions.useThisChat(ctxB);
  assert.ok(addB.created && addB.group.dir.startsWith("groups/")); // later groups get their own folder
  assert.strictEqual((await actions.useThisChat(ctxB)).created, false); // attaching twice changes nothing
  const A = await groups.byConversation("convA"), B = await groups.byConversation("convB");
  assert.notStrictEqual(A.name, B.name);
  await groups.rename(B.id, "Team B");
  await groups.rename(A.id, "Team B"); // name taken: made unique
  assert.notStrictEqual((await groups.get(A.id)).name, "Team B");
  await groups.rename(A.id, "Team A");
  assert.strictEqual((await groups.byName("team a")).id, A.id);

  // --- data is separate per group ---
  const opts = { weekStart: "2026-11-30", weekEnd: "2026-12-04", closesAt: "2026-11-30T10:00:00" };
  await scope.run(A, async () => { await polls.createPoll("weekly_attendance", opts); await polls.recordVote("weekly_attendance-2026-11-30", "u1", "U1", "bf_lunch"); await announce.add({ text: "A only", time: "10:00", days: ["mon"] }); await settings.setDelivery("dm"); await polls.setSchedule("weekly", "close", "Tuesday", "11:00"); });
  await scope.run(B, async () => { await polls.createPoll("weekly_attendance", opts); });
  const votesIn = async (g) => scope.run(g, async () => Object.keys((await polls.getPoll("weekly_attendance-2026-11-30")).responses));
  assert.deepStrictEqual(await votesIn(A), ["u1"]);
  assert.deepStrictEqual(await votesIn(B), []); // same poll id, other group: no votes
  assert.strictEqual((await scope.run(B, () => announce.list())).length, 0);
  assert.strictEqual(await scope.run(B, () => settings.getDelivery()), "group");
  assert.strictEqual((await scope.run(B, () => polls.getSchedule())).weekly.close.day, "Monday"); // B keeps the default
  assert.strictEqual((await scope.run(A, () => polls.getSchedule())).weekly.close.day, "Tuesday");
  await scope.run(B, () => santa.createEvent({ title: "B santa", createdBy: { userId: "hr1" } }));
  assert.strictEqual(await scope.run(A, () => santa.getCurrentEvent()), null);
  if (require("../../poll/store").kind() === "files") assert.ok(fs.existsSync(path.join(process.env.POLL_DATA_DIR, "polls.json")) && fs.existsSync(path.join(process.env.POLL_DATA_DIR, B.dir, "polls.json"))); // files mode: one folder per group

  // --- posting goes to the right chat, buttons carry the group ---
  sent.length = 0;
  const pa = await scope.run(A, () => polls.getPoll("weekly_attendance-2026-11-30"));
  await scope.run(A, () => actions.postPollCard(pa));
  await scope.run(B, () => actions.postPollCard(pa));
  assert.deepStrictEqual(sent.map((s) => s.cid), ["convA", "convB"]);
  const stamped = JSON.stringify(sent[1].card);
  assert.ok(stamped.includes(`"_g":"${B.id}"`) && !stamped.includes(`"_g":"${A.id}"`));
  assert.ok(scope.run(A, () => actions.hasPollCardInTarget(pa.pollId)) && scope.run(B, () => actions.hasPollCardInTarget(pa.pollId))); // same poll id, separate cards
  assert.deepStrictEqual((await scope.run(B, () => actions.getMembers())).map((m) => m.userId), ["u2", "u3"]);

  // --- scheduler checks each group on its own ---
  const posts = [];
  const bot = {
    listGroups: () => groups.list(),
    postPollCard: async (p) => { posts.push({ g: scope.current() && scope.current().id, id: p.pollId }); },
    postSummary: async () => {}, postMenuCard: async () => {}, sendReminder: async () => {}, getMembers: async () => [],
  };
  const sat = Date.parse("2026-12-05T10:05:00+05:30"); // Saturday 10:05 IST: weekly poll due in every group
  await scope.run(A, () => polls.setSchedule("weekly", "post", "Saturday", "10:00"));
  await scheduler.tick(bot, sat);
  assert.deepStrictEqual(posts.map((p) => p.g).sort(), [A.id, B.id].sort());
  assert.ok(posts.every((p) => p.id === "weekly_attendance-2026-12-07"));
  posts.length = 0;
  await scheduler.tick(bot, sat + 30000); // already exists in both: nothing more
  assert.strictEqual(posts.length, 0);
  // a failing group doesn't stop the others
  const bad = { ...bot, listGroups: () => groups.list(), postPollCard: async () => { throw new Error("x"); } };
  await scheduler.tick(bad, Date.parse("2026-12-12T10:05:00+05:30")); // must not throw
  // without a registry the old single-chat behaviour is unchanged
  await scheduler.tick({ ...bot, listGroups: undefined }, Date.parse("2026-12-19T10:05:00+05:30"));
  assert.strictEqual(posts.length, 1); assert.ok(!posts[0].g);

  // --- routing ---
  const r = (ctx) => router.route(ctx);
  // group chat: attached → its group; not attached → only `use this chat`
  assert.strictEqual((await r(mk("convA", "groupChat", "u1", "did I vote?"))).group.id, A.id);
  assert.ok((await r(mk("convZ", "groupChat", "u1", "did I vote?"))).reply);
  assert.strictEqual((await r(mk("convZ", "groupChat", "hr1", "use this chat"))).reply, undefined);
  // a card button that carries a group id
  assert.strictEqual((await r(mk("dm-hr", "personal", "hr1", "", { action: "agent_confirm", _g: B.id }))).group.id, B.id);
  assert.ok((await r(mk("dm-hr", "personal", "hr1", "", { _g: "gone" }))).reply);
  // 1:1, HR, two groups: "in <name>" names it (and is stripped)
  let res = await r(mk("dm-hr", "personal", "hr1", "start weekly poll in Team B"));
  assert.strictEqual(res.group.id, B.id); assert.strictEqual(res.text, "start weekly poll");
  // names match loosely: spaces, case and punctuation don't matter, "in group 2" / "in 2" work too
  await groups.rename(A.id, "Group 2");
  for (const form of ["in group2", "in Group 2", "in GROUP-2", "in group 2.", "in the group Group 2", "for group2"]) {
    res = await r(mk("dm-hr", "personal", "hr1", `add a poll yes or no for outing today ${form}`));
    assert.strictEqual(res.group && res.group.id, A.id, form); assert.strictEqual(res.text, "add a poll yes or no for outing today", form);
  }
  res = await r(mk("dm-hr", "personal", "hr1", "add a poll for outing today in 2")); assert.strictEqual(res.group.id, A.id); assert.strictEqual(res.text, "add a poll for outing today");
  assert.notStrictEqual((await r(mk("dm-hr", "personal", "hr1", "remind for lunch"))).text, "remind"); // "lunch" isn't a group: text kept whole
  await groups.rename(A.id, "Team A");
  // naming a group counts for that request only: the next one has no group again
  await r(mk("dm-hr", "personal", "hr1", "start weekly poll in Team B"));
  const ids = (x) => x.choices.map((g) => g.id).sort();
  for (const t of ["remind", "close poll", "list all groups", "help", "thanks", "rename Group 1 to Team B"]) {
    res = await r(mk("dm-hr", "personal", "hr1", t));
    assert.ok(!res.group && !res.reply, t); assert.deepStrictEqual(ids(res), [A.id, B.id].sort(), t); assert.strictEqual(res.text, t);
  }
  // the old way of switching explains the new one, and changes nothing
  res = await r(mk("dm-hr", "personal", "hr1", "use group team a")); assert.ok(/No need to switch/.test(res.reply));
  assert.ok((await r(mk("dm-hr", "personal", "hr1", "close poll"))).choices);
  // the dropdown on a confirm / preview card wins over the group the card was sent for; other cards ignore it
  assert.strictEqual((await r(mk("dm-hr", "personal", "hr1", "", { action: "agent_confirm", _g: A.id, groupId: B.id }))).group.id, B.id);
  assert.strictEqual((await r(mk("dm-hr", "personal", "hr1", "", { action: "cpoll_close", _g: A.id, groupId: B.id }))).group.id, A.id);
  // pressing a button on that card runs the original message in that group
  res = await r(mk("dm-hr", "personal", "hr1", "", { action: "grp_pick", groupId: B.id, text: "close poll" }));
  assert.strictEqual(res.group.id, B.id); assert.strictEqual(res.text, "close poll"); assert.ok(res.asText);
  // employees: the one group they belong to is used (u1 is only in Team A), no question asked
  res = await r(mk("dm-u1", "personal", "u1", "did I vote?"));
  assert.strictEqual(res.group.id, A.id); assert.ok(!res.reply);
  // an employee in both groups gets both; one in neither gets none, and can't pick a group they're not in
  assert.deepStrictEqual(ids(await r(mk("dm-u2", "personal", "u2", "did I vote?"))), [A.id, B.id].sort());
  assert.deepStrictEqual(ids(await r(mk("dm-u9", "personal", "u9", "did I vote?"))), []);
  assert.ok((await r(mk("dm-u1", "personal", "u1", "", { action: "grp_pick", groupId: B.id, text: "did I vote?" }))).reply);

  // --- commands end to end: route, then run as app.js does ---
  const cmds = require("../commands");
  const say = async (from, text, value) => {
    const c = mk("dm-" + from, "personal", from, text, value); c.sent = []; c.send = async (m) => { c.sent.push(m); }; c.log.info = () => {};
    const x = await router.route(c);
    if (x.reply) { c.sent.push(x.reply); return c.sent; }
    await scope.run(x.group, async () => {
      if (value && !x.asText && /^cpoll_/.test(value.action)) return cmds.handleCustomPollAction(c, x.choices);
      if (value && !x.asText && /^agent_/.test(value.action)) return require("../agent").handleAction(c, x.choices);
      assert.ok(await cmds.handleCommand(c, x.text, x.choices), text);
    });
    return c.sent;
  };
  const cardOf = (m) => m.attachments[0].content;
  const openIn = (g) => scope.run(g, async () => (await polls.getOpenPolls()).map((p) => p.pollId));
  for (const g of [A, B]) await scope.run(g, async () => { for (const p of await polls.getOpenPolls()) await polls.closePoll(p.pollId); });
  // nothing open anywhere: one plain answer
  assert.deepStrictEqual(await say("hr1", "close poll"), ["There's no open poll like that in any group."]);
  // open in one group only: no question, but it says which group
  const mkPoll = (g, q) => scope.run(g, () => polls.createCustomPoll({ question: q, options: ["Yes", "No"], createdBy: { userId: "hr1" } }));
  await mkPoll(B, "Only in B?"); sent.length = 0;
  let out = await say("hr1", "close poll");
  assert.strictEqual(out[0], "📍 **Team B**"); assert.deepStrictEqual(await openIn(B), []); assert.ok(sent.length && sent.every((x) => x.cid === "convB"));
  // open in both: asks, touches nothing; the button closes it there only
  await mkPoll(A, "In A?"); await mkPoll(B, "In B?");
  out = await say("hr1", "close poll"); const card = cardOf(out[0]);
  assert.deepStrictEqual(card.actions.map((a) => a.title).sort(), ["Team A", "Team B"]); assert.strictEqual((await openIn(A)).length + (await openIn(B)).length, 2);
  await say("hr1", "", card.actions.find((a) => a.title === "Team A").data);
  assert.strictEqual((await openIn(A)).length, 0); assert.strictEqual((await openIn(B)).length, 1);
  // just looking: every group, labelled
  out = await say("hr1", "show schedule"); assert.strictEqual(out.length, 1); assert.ok(out[0].includes("Team A") && out[0].includes("Team B"));
  out = await say("u2", "santa status"); assert.ok(out[0].includes("Team B") && !out[0].includes("Team A") && out[0].includes("B santa")); // only B has one
  out = await say("u9", "santa status"); assert.ok(/couldn't find a group/.test(out[0]) && !/B santa/.test(out[0])); // not in any group: sees nothing
  // a pasted menu keeps its line breaks and is carried by the card, even a long one
  const menuText = "set menu\nMonday\n" + "Dal rice\n".repeat(150);
  out = await say("hr1", menuText); const mc = cardOf(out[0]);
  assert.strictEqual(mc.actions.length, 1); assert.ok(mc.actions[0].data.text.includes("Dal rice\nDal rice")); assert.ok(mc.body.some((b) => b.id === "groupId"));
  assert.ok(/too long/.test((await say("hr1", "set menu\n" + "x".repeat(16000)))[0]));
  // new poll: the preview has the dropdown; posting without a choice does nothing, with one it goes there
  out = await say("hr1", "", { action: "cpoll_preview", q: "Outing?", opts: "Yes\nNo" });
  const prev = cardOf(out[0]), dd = prev.body.find((b) => b.id === "groupId"); assert.strictEqual(dd.choices.length, 2); assert.ok(dd.isRequired && !dd.value);
  const post = prev.actions.find((a) => a.data.action === "cpoll_post").data; sent.length = 0;
  out = await say("hr1", "", post); assert.ok(/Pick a group/.test(out[0])); assert.strictEqual(sent.length, 0);
  await say("hr1", "", { ...post, groupId: A.id }); assert.deepStrictEqual(sent.map((x) => x.cid), ["convA"]); assert.strictEqual((await openIn(A)).length, 1);
  // the closing time survives Teams changing the full date-time in the card's data
  for (const changed of ["12/29/2099 16:00:00", "2099-12-29T16:00:00Z", "2099-12-29T16:00:00.000Z", undefined]) {
    out = await say("hr1", "", { action: "cpoll_preview", q: `Party ${changed}?`, opts: "Yes\nNo", closeDate: "2099-12-29", closeTime: "16:00" });
    const p = cardOf(out[0]).actions.find((a) => a.data.action === "cpoll_post").data;
    await say("hr1", "", { ...p, draft: { ...p.draft, closesAt: changed }, groupId: A.id });
    const P = require("../../poll/poll"), made = (await scope.run(A, () => P.getOpenPolls())).find((x) => x.question === `Party ${changed}?`);
    assert.ok(made, `not posted when closesAt comes back as ${changed}`); assert.strictEqual(made.closesAt, "2099-12-29T16:00:00");
    await scope.run(A, () => P.closePoll(made.pollId));
  }
  // agent confirm card: same rule
  sent.length = 0;
  const yes = { action: "agent_confirm", tool: "set_reminder_delivery", args: { delivery: "dm" } };
  assert.strictEqual(await scope.run(B, () => settings.getDelivery()), "group");
  out = await say("hr1", "", yes); assert.ok(/Pick a group/.test(out[0])); assert.strictEqual(await scope.run(B, () => settings.getDelivery()), "group");
  await say("hr1", "", { ...yes, groupId: B.id }); assert.strictEqual(await scope.run(B, () => settings.getDelivery()), "dm");
  // what the AI is told: every possible group's data, labelled, and nothing for someone in no group
  const ctxAll = await cmds.internals.chatContext(mk("dm-hr", "personal", "hr1", ""), await groups.list()); assert.ok(/\[Team A\]/.test(ctxAll.my_votes) && /\[Team B\]/.test(ctxAll.my_votes));
  assert.strictEqual((await cmds.internals.chatContext(mk("dm-u9", "personal", "u9", ""), [])).my_votes, "");

  // --- detach and re-attach keeps the data ---
  await groups.remove(B.id);
  assert.strictEqual((await groups.list()).length, 1); assert.ok(!(await groups.byConversation("convB")));
  const again = await groups.add(mk("convB", "groupChat", "hr1", "x").activity);
  assert.strictEqual(again.group.id, B.id); assert.strictEqual(again.group.dir, B.dir);
  // one group left: everything goes to it without questions
  await groups.remove(B.id);
  assert.strictEqual((await r(mk("dm-hr", "personal", "hr1", "close poll"))).group.id, A.id);

  // --- names come from Teams ---
  groups._reset();
  const topics = { convN: "Design & Ops 🎨", convM: "Design & Ops 🎨", convU: null }; let calls = 0;
  groups.setNameSource(async (cid) => { calls++; if (!(cid in topics)) throw new Error("403"); return topics[cid]; });
  const attach = async (cid) => { const c = mk(cid, "groupChat", "hr1", "use this chat"); const said = []; c.send = async (m) => said.push(m); await cmds.handleCommand(c, "use this chat"); return { g: await groups.byConversation(cid), said: said.join() }; };
  const N = await attach("convN"); assert.strictEqual(N.g.name, "Design & Ops 🎨"); assert.ok(N.said.includes("Design & Ops") && !/couldn't read/.test(N.said));
  assert.strictEqual((await attach("convM")).g.name, "Design & Ops 🎨 2"); // same name twice: still tell them apart
  const U = await attach("convU"); assert.ok(/^Group \d+$/.test(U.g.name) && /name this group/.test(U.said)); // the chat has no name in Teams
  const F = await attach("convF"); assert.ok(/^Group \d+$/.test(F.g.name) && /couldn't read/.test(F.said)); // no permission: still attached
  assert.strictEqual((await r(mk("dm-hr", "personal", "hr1", "start weekly poll in design & ops"))).group.id, N.g.id); // usable without the emoji
  // renamed in Teams: followed. Named by HR: kept.
  topics.convN = "Design in Pune"; topics.convM = "Something else"; await groups.rename((await groups.byConversation("convM")).id, "HR's name");
  await groups.refreshNames();
  assert.strictEqual((await groups.get(N.g.id)).name, "Design in Pune"); assert.strictEqual((await groups.byConversation("convM")).name, "HR's name");
  res = await r(mk("dm-hr", "personal", "hr1", "close poll in Design in Pune")); assert.strictEqual(res.group.id, N.g.id); assert.strictEqual(res.text, "close poll");
  // a group saved before this feature as "Group N" gets its real name; saved, so it survives a restart
  await require("../../poll/store").col("groups", { global: true }).update(U.g.id, (g) => { const { nameFrom, ...old } = g; return { ...old, name: "Group 1" }; });
  topics.convU = "Old Chat"; groups._reset(); await groups.refreshNames(); groups._reset();
  assert.strictEqual((await groups.get(U.g.id)).name, "Old Chat"); assert.strictEqual((await groups.get(U.g.id)).nameFrom, "teams");
  // the real Graph request
  let asked; assert.strictEqual(await groups.graphNames({ graph: { http: { get: async (u) => { asked = u; return { data: { topic: "T" } }; } } } })("19:a@thread.v2"), "T");
  assert.strictEqual(asked, "/chats/19%3Aa%40thread.v2?$select=topic");
  console.log("groups tests passed");
})().then(() => require("../../poll/store").close()).catch((e) => { console.error(e); process.exit(1); });
