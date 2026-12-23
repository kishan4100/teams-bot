// Group scope: lets every poll module read and write the data of ONE group without changing any function signature.
//   scope.run(group, fn)  runs fn (and everything it awaits) "inside" that group.
//   scope.dir()           the data folder for the current group (the base folder when no group is active).
//   scope.key(id)         an id made unique per group, for in-memory maps (e.g. poll id -> card).
// A group is a plain object: { id, dir, conversationId, ... }. dir is relative to the base data folder;
// "" means the base folder itself (used for the first group, so data saved before multi-group keeps working).
// Uses AsyncLocalStorage, so the scope follows awaits and timers started inside fn.
const { AsyncLocalStorage } = require('async_hooks');
const path = require('path');

const als = new AsyncLocalStorage();
const base = () => process.env.POLL_DATA_DIR || path.join(__dirname, 'data');

const current = () => als.getStore() || null;
const run = (group, fn) => als.run(group || null, fn);
const dir = () => { const g = als.getStore(); return g && g.dir ? path.join(base(), g.dir) : base(); };
const file = (name) => path.join(dir(), name);
// Which group's records to use: '' for the base group (and when none is active), else the group id. Matches dir().
const gkey = () => { const g = als.getStore(); return g && g.dir ? g.id : ''; };
const key = (id) => { const g = als.getStore(); return g && g.id ? `${g.id}:${id}` : id; };

module.exports = { run, current, dir, file, key, gkey };
