// Storage layer. Every module that keeps data goes through here, so the backend can change without touching the logic.
//   MONGODB_URI set  → MongoDB (production). Call `await store.init()` once at startup.
//   not set          → JSON files (local dev and the offline tests). Same data layout as before multi-group / MongoDB.
//
// Two shapes, both async:
//   store.col(name, opts)   many records by id:  get(id)  all()  put(id, doc)  remove(id)  update(id, fn)
//   store.doc(name, opts)   one record:          get()  set(doc)  update(fn)
// update(…, fn) is an atomic read-modify-write: fn(current | null) returns the new document, null to delete it,
// or undefined to leave it alone. It never loses a concurrent change (in-process lock, plus a version check in MongoDB),
// which is what keeps votes from being overwritten when many people vote at once.
// opts.global: not tied to a group (groups list, 1:1 chats, feedback ...). Otherwise records belong to the current
// group (see scope.js). Documents must be plain JSON.
const fs = require('fs');
const path = require('path');
const scope = require('./scope');

const SINGLE = '_'; // key used for doc() records

// Everything the bot stores, for clearAll(). A new col() / doc() name must be added here (bot/scripts/testReset.js checks).
const GROUP_DATA = ['polls', 'menus', 'schedule', 'settings', 'announcements', 'santa'];
const GLOBAL_DATA = ['groups', 'tenant', 'dm-conversations', 'chat-servers', 'feedback', 'agent-actions',
  'active-groups', 'target']; // no longer written, but older installs still have them

// One queue per key: updates to the same record run one after another.
const locks = new Map();
function withLock(key, fn) {
  const prev = locks.get(key) || Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.catch(() => {});
  locks.set(key, tail);
  tail.then(() => { if (locks.get(key) === tail) locks.delete(key); });
  return run;
}

// ---------------- JSON files ----------------
const botRoot = () => process.env.BOT_DATA_DIR || path.join(__dirname, '..', 'bot', 'data');
const fileFor = (name, global) => path.join(global ? botRoot() : scope.dir(), `${name}.json`);

function readFile(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return fallback; throw e; }
}
function writeFile(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + '.tmp', JSON.stringify(data, null, 2));
  fs.renameSync(file + '.tmp', file); // atomic replace: no half-written file on a crash
}
// Older files kept some collections as arrays: turn them into {id: doc}.
function asMap(v) {
  if (Array.isArray(v)) return Object.fromEntries(v.map((el, i) => [(el && el.id) || `legacy-${i}`, el]));
  return v && typeof v === 'object' ? v : {};
}

const fileBackend = {
  name: 'files',
  async init() {},
  // Only our own files are deleted, by name; a group's folder goes only when that leaves it empty.
  async clearAll() {
    const deleted = {};
    const drop = (dir, names) => {
      for (const name of names) {
        const file = path.join(dir, `${name}.json`);
        if (!fs.existsSync(file)) continue;
        fs.unlinkSync(file);
        deleted[name] = (deleted[name] || 0) + 1;
      }
    };
    const pollRoot = scope.run(null, () => scope.dir());
    const groupsRoot = path.join(pollRoot, 'groups');
    drop(botRoot(), GLOBAL_DATA);
    drop(pollRoot, GROUP_DATA);
    for (const id of fs.existsSync(groupsRoot) ? fs.readdirSync(groupsRoot) : []) {
      const dir = path.join(groupsRoot, id);
      if (!fs.statSync(dir).isDirectory()) continue;
      drop(dir, GROUP_DATA);
      if (!fs.readdirSync(dir).length) fs.rmdirSync(dir);
    }
    return deleted;
  },
  col(name, { global = false } = {}) {
    const f = () => fileFor(name, global);
    return {
      async get(id) { return asMap(readFile(f(), {}))[id] ?? null; },
      async all() { return Object.values(asMap(readFile(f(), {}))); },
      async put(id, doc) { const m = asMap(readFile(f(), {})); m[id] = doc; writeFile(f(), m); },
      async remove(id) { const m = asMap(readFile(f(), {})); delete m[id]; writeFile(f(), m); },
      // No await between the read and the write, so nothing can interleave.
      async update(id, fn) {
        const m = asMap(readFile(f(), {}));
        const next = fn(m[id] ?? null);
        if (next === undefined) return m[id] ?? null;
        if (next === null) delete m[id]; else m[id] = next;
        writeFile(f(), m);
        return next;
      },
    };
  },
  doc(name, { global = false } = {}) {
    const f = () => fileFor(name, global);
    return {
      async get() { return readFile(f(), null); },
      async set(doc) { writeFile(f(), doc); },
      async update(fn) {
        const next = fn(readFile(f(), null));
        if (next === undefined) return readFile(f(), null);
        if (next === null) { try { fs.unlinkSync(f()); } catch { /* already gone */ } } else writeFile(f(), next);
        return next;
      },
    };
  },
};

// ---------------- MongoDB ----------------
const mongoBackend = {
  name: 'mongodb',
  db: null,
  client: null,
  indexed: new Set(),
  connecting: null,
  // Connects once (also on first use if init() wasn't called). Startup calls init() so a bad URI fails fast.
  init() {
    return (this.connecting ||= (async () => {
      // The driver is installed with the bot (bot/package.json); poll/ has no node_modules of its own.
      const { MongoClient } = require(require.resolve('mongodb', { paths: [__dirname, path.join(__dirname, '..', 'bot')] }));
      const client = new MongoClient(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 8000 });
      await client.connect();
      const db = client.db(process.env.MONGODB_DB || 'snackoverflow');
      await db.command({ ping: 1 });
      this.client = client; this.db = db;
    })().catch((e) => { this.connecting = null; throw e; }));
  },
  async close() { const c = this.client; this.client = this.db = this.connecting = null; this.indexed.clear(); if (c) await c.close(); },
  // Empties our collections (all groups). Collections and indexes stay, so it needs no more than readWrite.
  async clearAll() {
    if (!this.db) await this.init();
    const deleted = {};
    for (const name of [...GROUP_DATA, ...GLOBAL_DATA]) {
      const { deletedCount } = await this.db.collection(name).deleteMany({});
      if (deletedCount) deleted[name] = deletedCount;
    }
    return deleted;
  },
  async coll(name) {
    if (!this.db) await this.init();
    const c = this.db.collection(name);
    if (!this.indexed.has(name)) { await c.createIndex({ g: 1 }); this.indexed.add(name); }
    return c;
  },
  col(name, { global = false } = {}) {
    const self = this;
    const g = () => (global ? '' : scope.gkey());
    const idOf = (id) => `${g()}|${id}`;
    return {
      async get(id) { const r = await (await self.coll(name)).findOne({ _id: idOf(id) }); return r ? r.d : null; },
      async all() { return (await (await self.coll(name)).find({ g: g() }).toArray()).map((r) => r.d); },
      async put(id, doc) {
        await (await self.coll(name)).updateOne({ _id: idOf(id) }, { $set: { g: g(), k: id, d: doc }, $inc: { v: 1 } }, { upsert: true });
      },
      async remove(id) { await (await self.coll(name)).deleteOne({ _id: idOf(id) }); },
      update(id, fn) {
        const _id = idOf(id), gk = g();
        return withLock(`${name}|${_id}`, async () => {
          const c = await self.coll(name);
          for (let attempt = 0; attempt < 40; attempt++) { // a second server writing at the same time only costs a retry
            if (attempt) await new Promise((r) => setTimeout(r, Math.random() * Math.min(5 * attempt, 60))); // random pause so competing servers don't collide in lockstep
            const cur = await c.findOne({ _id });
            const next = fn(cur ? cur.d : null);
            if (next === undefined) return cur ? cur.d : null;
            if (next === null) { if (cur) await c.deleteOne({ _id, v: cur.v }); return null; }
            if (!cur) {
              try { await c.insertOne({ _id, g: gk, k: id, v: 1, d: next }); return next; } catch (e) { if (e.code === 11000) continue; throw e; }
            }
            const res = await c.replaceOne({ _id, v: cur.v }, { g: gk, k: id, v: cur.v + 1, d: next });
            if (res.matchedCount === 1) return next;
          }
          throw new Error(`Could not save ${name}/${id}: too many concurrent changes`);
        });
      },
    };
  },
  doc(name, opts) {
    const c = this.col(name, opts);
    return { get: () => c.get(SINGLE), set: (d) => c.put(SINGLE, d), update: (fn) => c.update(SINGLE, fn) };
  },
};

// ---------------- chooser ----------------
let backend = null;
function pick() {
  if (!backend) backend = process.env.MONGODB_URI ? mongoBackend : fileBackend;
  return backend;
}
// Connect (MongoDB) once at startup. A no-op for files.
async function init() { await pick().init(); return pick().name; }
const col = (name, opts) => pick().col(name, opts);
const doc = (name, opts) => pick().doc(name, opts);
const kind = () => pick().name;
// Deletes all stored data of all groups. Returns { name: how many } (records in MongoDB, files in file mode). No undo.
const clearAll = () => pick().clearAll();
async function close() { if (backend && backend.close) await backend.close(); backend = null; }
// For tests: the raw MongoDB database (null in file mode).
const rawDb = async () => { if (pick() !== mongoBackend) return null; await mongoBackend.init(); return mongoBackend.db; };

module.exports = { init, col, doc, kind, clearAll, close, rawDb, SINGLE, GROUP_DATA, GLOBAL_DATA };
