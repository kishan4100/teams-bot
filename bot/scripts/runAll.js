// Runs every offline test and prints a summary. Run: npm test   (live Kompass calls are not included)
const { spawnSync } = require("child_process");
const path = require("path");
const bot = path.join(__dirname, "..");
const poll = path.join(__dirname, "..", "..", "poll");
const suites = [
  ...["test", "test-menu", "test-scheduler", "test-custom", "test-announce", "test-santa", "test-store"].map((n) => [`poll/${n}`, poll, `${n}.js`]),
  ...["testDates", "testPollCard", "testCustomPoll", "testKompass", "testAgent", "testSanta", "testDelivery", "testLoad", "testSmallTalk", "testGroups", "testReset", "testStartup", "testHealth", "testCompanies"].map((n) => [`bot/${n}`, bot, `scripts/${n}.js`]),
];
let failed = 0;
function runPass(title, extraEnv) {
  console.log(title);
  for (const [name, cwd, file] of suites) {
    const r = spawnSync("node", [file], { cwd, encoding: "utf8", env: { ...process.env, ...(extraEnv ? extraEnv(name) : {}) } });
    const ok = r.status === 0;
    if (!ok) failed++;
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}`);
    if (!ok) console.log((r.stdout + r.stderr).split("\n").slice(-12).join("\n"));
  }
}
runPass("JSON files:", () => ({ MONGODB_URI: "" })); // bot/.env may set MONGODB_URI; the file pass must never use it
// With MONGODB_URI_TEST set (e.g. mongodb://localhost:27017 after `docker compose up -d`), every suite runs again on MongoDB,
// each in its own throwaway database.
if (process.env.MONGODB_URI_TEST) {
  const dbs = [];
  runPass("\nMongoDB:", (name) => {
    const db = "snack_t_" + name.replace(/\W/g, "_") + "_" + Math.random().toString(36).slice(2, 6);
    dbs.push(db);
    return { MONGODB_URI: process.env.MONGODB_URI_TEST, MONGODB_DB: db, SNACK_TEST_MONGO: "1" };
  });
  const drop = spawnSync("node", ["-e", `
    const { MongoClient } = require("mongodb");
    (async () => { const c = new MongoClient(process.env.U); await c.connect();
      for (const d of JSON.parse(process.env.D)) await c.db(d).dropDatabase(); await c.close(); })();`],
    { cwd: bot, env: { ...process.env, U: process.env.MONGODB_URI_TEST, D: JSON.stringify(dbs) } });
  if (drop.status !== 0) console.log("(couldn't drop the test databases: " + String(drop.stderr).slice(0, 200) + ")");
}
console.log(failed ? `\n${failed} suite(s) failed` : `\nAll suites passed`);
process.exit(failed ? 1 : 0);
