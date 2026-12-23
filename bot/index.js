require("./proxy");
const app = require("./app");

// Node 20 stops the process on an unhandled promise rejection. A bot should log it and keep serving everyone else.
process.on("unhandledRejection", (reason) => console.error("[unhandled rejection]", reason && reason.stack ? reason.stack : reason));
const actions = require("./teamsActions");
const groups = require("./groups");
const { startScheduler } = require("../poll/scheduler");

// Start the application
(async () => {
  // In production, refuse to start with settings that would leave the bot open (see startupCheck.js).
  const problems = require("./startupCheck").problems(process.env);
  if (problems.length) {
    for (const p of problems) console.error(`[config] can't start: ${p}`);
    process.exit(1);
  }
  // Storage first: MongoDB (when MONGODB_URI is set) or JSON files. A bot that can't reach its database must not start serving.
  const store = require("../poll/store");
  try {
    console.log(`[store] using ${await store.init()}${process.env.MONGODB_URI ? ` (database ${process.env.MONGODB_DB || "snackoverflow"})` : ""}`);
  } catch (err) {
    console.error(`[store] can't start: ${err.message}`);
    process.exit(1);
  }
  for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => store.close().finally(() => process.exit(0)));
  require("./adminReset").register(app); // POST /api/admin/reset, only when ADMIN_RESET_KEY is set
  require("./health").register(app); // GET /api/health
  await app.start();
  console.log(`\nBot started, app listening to`, process.env.PORT || process.env.port || 3978);

  // Groups are called what they're called in Teams: read at startup and once an hour (and when a chat is attached or `groups` is used).
  if (process.env.CLIENT_ID) {
    groups.setNameSource(groups.graphNames(app));
    groups.refreshNames();
    setInterval(() => groups.refreshNames(), 60 * 60 * 1000).unref();
  }

  // Person B's scheduler runs inside the bot process and calls these bot functions.
  // Normal mode checks every 30 s; POLL_DEMO=1 (+ POLL_DEMO_STEP_SECONDS) runs post → remind → close quickly.
  // Set POLL_SCHEDULER=off to disable it (e.g. while testing manual commands only).
  if (process.env.POLL_SCHEDULER !== "off") {
    const { postPollCard, postSummary, postMenuCard, sendReminder, getMembers, postAnnouncement } = actions;
    // listGroups: the scheduler checks each attached group on its own (separate polls, schedule, menu, alerts).
    // With no groups attached yet it falls back to the old single saved chat.
    const listGroups = async () => { const l = await groups.list(); return l.length ? l : [null]; };
    const start = () => startScheduler({ postPollCard, postSummary, postMenuCard, sendReminder, getMembers, postAnnouncement, listGroups });
    if (process.env.CLIENT_ID) {
      start(); // real Teams: the bot can post proactively right away
    } else {
      // Playground (no bot credentials): the bot can only send once a message has arrived, so wait for one.
      console.log("[scheduler] waiting for the first message (Playground mode), then starting");
      actions.onFirstActivity(start);
    }
  }
})();
