// Startup checks: production must not start without a bot login and an HR setting. Run: node scripts/testStartup.js
const assert = require("assert");
const { problems } = require("../startupCheck");

const good = { NODE_ENV: "production", CLIENT_ID: "id", CLIENT_SECRET: "s", TENANT_ID: "t", HR_EMAIL: "hr@example.com" };
const without = (...names) => Object.fromEntries(Object.entries(good).filter(([k]) => !names.includes(k)));

assert.deepStrictEqual(problems({}), [], "not production: no checks");
assert.deepStrictEqual(problems(good), []);
for (const n of ["CLIENT_ID", "CLIENT_SECRET", "TENANT_ID", "HR_EMAIL"]) {
  const p = problems(without(n));
  assert.strictEqual(p.length, 1, n);
  assert.ok(p[0].includes(n), n);
}
assert.deepStrictEqual(problems({ ...without("HR_EMAIL"), HR_USER_ID: "u1" }), [], "HR_USER_ID is enough");
assert.strictEqual(problems({ ...good, HR_EMAIL: " , " }).length, 1, "blank list counts as not set");
assert.deepStrictEqual(problems({ ...without("CLIENT_SECRET"), BOT_TYPE: "UserAssignedMsi" }), [], "managed identity needs no secret");
console.log("testStartup OK");
