// Small per-group settings. Currently: where reminders go by default ("group" or "dm").
const store = require('./store'); // JSON files, or MongoDB when MONGODB_URI is set; per group
const doc = () => store.doc('settings');
const DELIVERY = ['group', 'dm'];

// Where reminders/alerts go when HR didn't say: "group" (the meal-poll chat) or "dm" (a private 1:1 message to each person).
async function getDelivery() { const d = ((await doc().get()) || {}).reminderDelivery; return DELIVERY.includes(d) ? d : 'group'; }
async function setDelivery(d) {
  if (!DELIVERY.includes(d)) throw new Error('delivery must be "group" or "dm"');
  await doc().update((s) => ({ ...(s || {}), reminderDelivery: d }));
  return d;
}
module.exports = { DELIVERY, getDelivery, setDelivery };
