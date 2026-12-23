// Settings that must be present before the bot may serve real users. Only enforced when NODE_ENV=production,
// so local runs and the Playground (no credentials, everyone is HR) keep working.
const has = (env, name) => !!(env[name] || "").split(",").map((s) => s.trim()).filter(Boolean).length;

function problems(env) {
  if (env.NODE_ENV !== "production") return [];
  const out = [];
  if (!has(env, "CLIENT_ID")) out.push("CLIENT_ID is not set (the bot would accept unauthenticated requests)");
  // A managed identity signs in without a secret.
  if (env.BOT_TYPE !== "UserAssignedMsi" && !has(env, "CLIENT_SECRET")) out.push("CLIENT_SECRET is not set (the bot couldn't send messages)");
  if (!has(env, "TENANT_ID")) out.push("TENANT_ID is not set");
  if (!has(env, "HR_EMAIL") && !has(env, "HR_USER_ID")) out.push("set HR_EMAIL or HR_USER_ID (otherwise everyone counts as HR)");
  return out;
}

module.exports = { problems };
