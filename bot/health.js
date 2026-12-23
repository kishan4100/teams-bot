// GET /api/health → 200 {"status":"ok"} while the bot is running. For the host's health check (load balancer, Kubernetes, uptime monitor).
// No login and no details, so it's safe to be public. It doesn't check MongoDB on each call: the bot only starts listening once the
// database is connected (index.js), and a short database outage shouldn't make the host restart the bot.
const PATH = "/api/health";
const register = (app) => app.server.adapter.get(PATH, (req, res) => { res.status(200).json({ status: "ok" }); });
module.exports = { PATH, register };
