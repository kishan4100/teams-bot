// Recurring announcements: HR sets "post <text> in the group at <time> on <days>". CommonJS, async like poll.js.
// Data: poll/data/announcements.json. The scheduler calls due() every 30 s and posts what's due.
const crypto = require('crypto');

const store = require('./store'); // JSON files, or MongoDB when MONGODB_URI is set; records belong to the current group
const col = () => store.col('announcements');
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const FULL = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const CATCH_UP_MINUTES = 15; // bot was down at the exact time: still post if it's at most this late, else skip today

// ["mon","Tuesday","weekdays","daily"] → ["mon","tue",...] in week order. Throws a readable error on anything else.
function normalizeDays(input) {
  const out = new Set();
  for (const raw of [].concat(input || [])) {
    const d = String(raw).trim().toLowerCase();
    if (d === 'weekdays' || d === 'weekday') ['mon', 'tue', 'wed', 'thu', 'fri'].forEach((x) => out.add(x));
    else if (d === 'daily' || d === 'everyday' || d === 'every day') DAYS.forEach((x) => out.add(x));
    else if (DAYS.includes(d.slice(0, 3)) && (d.length === 3 || FULL.includes(d))) out.add(d.slice(0, 3));
    else throw new Error(`"${raw}" isn't a day of the week.`);
  }
  if (out.size === 0) throw new Error('Which days should it be posted on?');
  return DAYS.filter((d) => out.has(d)).sort((a, b) => ((DAYS.indexOf(a) + 6) % 7) - ((DAYS.indexOf(b) + 6) % 7)); // Mon..Sun
}

// date (YYYY-MM-DD) makes it a one-time alert on that day (days ignored); without it, it repeats weekly on `days`.
async function add({ text, time, days, date = null, delivery = 'group', createdBy = null } = {}) {
  if (!['group', 'dm'].includes(delivery)) throw new Error('delivery must be "group" or "dm"');
  const t = String(text || '').trim();
  if (!t) throw new Error('The announcement needs some text.');
  if (t.length > 1000) throw new Error('The announcement is too long (max 1000 characters).');
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time || '')) throw new Error('Time must be HH:mm (24-hour).');
  if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('Date must be YYYY-MM-DD.');
  const item = { id: crypto.randomBytes(3).toString('hex'), text: t, time, days: date ? [] : normalizeDays(days), date: date || null, delivery, createdAt: new Date().toISOString(), createdBy, lastSent: null };
  await col().put(item.id, item);
  return item;
}

// In the order they were created.
const list = async () => (await col().all()).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
async function remove(id) {
  const gone = await col().get(id);
  if (!gone) throw new Error('That announcement no longer exists.');
  await col().remove(id);
  return gone;
}

// nowLocal = "YYYY-MM-DDTHH:mm:ss" (office time), dow = 0..6 (Sunday = 0). Marks what it returns as sent for today.
// One-time alerts (a.date) are deleted once posted, or once their day has passed without being posted.
async function due(nowLocal, dow) {
  const date = nowLocal.slice(0, 10), hhmm = nowLocal.slice(11, 16);
  const mins = (s) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));
  const out = [];
  for (const a of await list()) {
    if (a.date ? a.date !== date : !a.days.includes(DAYS[dow])) continue;
    if (a.lastSent === date) continue;
    const late = mins(hhmm) - mins(a.time);
    if (late < 0 || late > CATCH_UP_MINUTES) continue;
    // Marked as sent BEFORE posting, atomically, so a slow or failed post (or a second server) never repeats it.
    let won = false;
    const marked = await col().update(a.id, (cur) => { if (!cur || cur.lastSent === date) return undefined; won = true; cur.lastSent = date; return cur; });
    if (won) out.push(marked);
  }
  // One-time alerts are done once posted, or once their day has passed without being posted.
  for (const a of await list()) if (a.date && (a.lastSent === a.date || a.date < date)) await col().remove(a.id);
  return out;
}

module.exports = { DAYS, normalizeDays, add, list, remove, due, CATCH_UP_MINUTES };
