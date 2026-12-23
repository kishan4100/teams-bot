// POST /api/admin/reset  (header "x-admin-key: <ADMIN_RESET_KEY>")
// Deletes EVERYTHING the bot has stored, for all groups: attached groups, polls and votes, menus, schedules, settings, alerts,
// Secret Santa, feedback, known 1:1 chats, the AI's action log. No undo. Messages already posted in Teams stay there.
//
// Off (404) unless ADMIN_RESET_KEY is set to at least 32 hex characters. Make one with: openssl rand -hex 32
const crypto = require("crypto");
const store = require("../poll/store");

const PATH = "/api/admin/reset";
const isStrong = (key) => /^[0-9a-f]{32,}$/i.test(key || "");

// Hashing first makes both sides the same length, so the comparison takes the same time whatever was sent.
const hash = (s) => crypto.createHash("sha256").update(String(s)).digest();
const sameKey = (given, key) => typeof given === "string" && crypto.timingSafeEqual(hash(given), hash(key));

// What modules remember in memory. Without this the bot would go on using the old groups until a restart.
function forgetAll() {
  require("./groups")._reset();
  require("./teamsActions")._reset();
  require("./agent")._reset();
  require("./santa")._reset();
  require("./groupRouter")._memberCache.clear();
  require("../poll/scheduler")._reset();
}

async function handle({ headers }) {
  const key = process.env.ADMIN_RESET_KEY;
  if (!isStrong(key)) return { status: 404, body: { error: "Not found" } };
  if (!sameKey(headers["x-admin-key"], key)) {
    console.warn("[admin] reset refused: wrong or missing key");
    return { status: 401, body: { error: "Unauthorized" } };
  }
  try {
    const deleted = await store.clearAll();
    forgetAll();
    console.warn(`[admin] ALL DATA CLEARED: ${JSON.stringify(deleted)}`);
    return { status: 200, body: { ok: true, deleted } };
  } catch (err) {
    forgetAll(); // some of it may be gone: reload the rest from storage
    console.error(`[admin] reset failed: ${err.stack || err.message}`);
    return { status: 500, body: { ok: false, error: "Reset failed part-way. Check the log, then run it again." } };
  }
}

function register(app) {
  const key = process.env.ADMIN_RESET_KEY;
  if (!key) return;
  if (!isStrong(key)) return console.warn("[admin] ADMIN_RESET_KEY must be at least 32 hex characters (0-9, a-f): the reset API stays off.");
  app.server.registerRoute("POST", PATH, handle);
  console.log(`[admin] reset API is on: POST ${PATH}`);
}

module.exports = { PATH, handle, register };
