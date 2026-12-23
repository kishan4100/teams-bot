// Storage contract: runs against JSON files always, and against MongoDB too when MONGODB_URI_TEST is set
// (e.g. mongodb://localhost:27017 with `docker compose up -d`). Run: node poll/test-store.js
const assert = require('assert'), os = require('os'), path = require('path'), fs = require('fs'), { spawnSync } = require('child_process');
const MONGO = process.env.MONGODB_URI_TEST;

if (process.argv[2] === 'worker') { // child process for the "several servers" check (MongoDB only)
  process.env.MONGODB_URI = MONGO; process.env.MONGODB_DB = process.argv[3];
  const store = require('./store');
  (async () => {
    const c = store.col('counters', { global: true });
    await Promise.all(Array.from({ length: 30 }, () => c.update('n', (cur) => ({ n: (cur ? cur.n : 0) + 1 }))));
    await store.close();
  })().catch((e) => { console.error(e); process.exit(1); });
  return;
}

async function contract(label) {
  const store = require('./store'), scope = require('./scope'), polls = require('./poll');
  const A = { id: 'gA', dir: 'groups/gA' }, B = { id: 'gB', dir: 'groups/gB' };
  const col = store.col('things'), glob = store.col('globals', { global: true });

  // basic records
  assert.strictEqual(await col.get('x'), null);
  await col.put('x', { id: 'x', v: 1 });
  assert.deepStrictEqual(await col.get('x'), { id: 'x', v: 1 });
  assert.deepStrictEqual(await col.all(), [{ id: 'x', v: 1 }]);
  // update: change, no change (undefined), create, delete (null)
  assert.deepStrictEqual(await col.update('x', (c) => ({ ...c, v: 2 })), { id: 'x', v: 2 });
  assert.deepStrictEqual(await col.update('x', () => undefined), { id: 'x', v: 2 });
  assert.deepStrictEqual(await col.update('new', (c) => { assert.strictEqual(c, null); return { id: 'new' }; }), { id: 'new' });
  await assert.rejects(() => col.update('x', () => { throw new Error('boom'); }), /boom/);
  assert.strictEqual((await col.get('x')).v, 2); // a throwing update changes nothing
  assert.strictEqual(await col.update('new', () => null), null);
  assert.strictEqual(await col.get('new'), null);
  await col.remove('x'); assert.deepStrictEqual(await col.all(), []);
  // single documents
  const d = store.doc('single');
  assert.strictEqual(await d.get(), null);
  await d.set({ a: 1 }); assert.deepStrictEqual(await d.get(), { a: 1 });
  assert.deepStrictEqual(await d.update((c) => ({ ...c, b: 2 })), { a: 1, b: 2 });
  // arrays are fine as documents (the agent keeps a list per user)
  await glob.put('u1', [{ tool: 'close_poll' }]); assert.deepStrictEqual(await glob.get('u1'), [{ tool: 'close_poll' }]);
  // awkward keys (Teams ids contain ':' and could contain '.')
  await col.put('k', { responses: { '29:abc-def': 1, 'a.b.c': 2 } });
  assert.deepStrictEqual((await col.get('k')).responses, { '29:abc-def': 1, 'a.b.c': 2 });
  await col.remove('k');

  // groups are separate; global records are shared
  await scope.run(A, () => col.put('same', { g: 'A' }));
  await scope.run(B, () => col.put('same', { g: 'B' }));
  assert.strictEqual((await scope.run(A, () => col.get('same'))).g, 'A');
  assert.strictEqual((await scope.run(B, () => col.get('same'))).g, 'B');
  assert.strictEqual(await col.get('same'), null); // the base group sees neither
  await scope.run(A, () => glob.put('shared', { yes: 1 }));
  assert.deepStrictEqual(await scope.run(B, () => glob.get('shared')), { yes: 1 });

  // many people voting at once: nobody's vote is lost
  await polls.createPoll('weekly_attendance', { weekStart: '2026-12-07', weekEnd: '2026-12-11', closesAt: '2026-12-07T10:00:00' });
  const id = 'weekly_attendance-2026-12-07';
  await Promise.all(Array.from({ length: 40 }, (_, i) => polls.recordVote(id, `29:user.${i}`, `User ${i}`, ['bf_lunch', 'lunch_only', 'none'][i % 3])));
  assert.strictEqual(Object.keys((await polls.getPoll(id)).responses).length, 40);
  const closed = await Promise.all([polls.closePoll(id), polls.closePoll(id)]);
  assert.strictEqual(closed[0].totalVotes, 40);
  console.log(`  ${label}: ok`);
}

(async () => {
  console.log('store tests');
  process.env.POLL_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'store-poll-'));
  process.env.BOT_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'store-bot-'));
  delete process.env.MONGODB_URI;
  await contract('json files');
  // old file formats still load (array collections, plain-object documents)
  fs.writeFileSync(path.join(process.env.POLL_DATA_DIR, 'announcements.json'), JSON.stringify([{ id: 'a1', text: 'hi', createdAt: '2026-01-01' }]));
  assert.strictEqual((await require('./announce').list())[0].id, 'a1');

  if (!MONGO) { console.log('  mongodb: skipped (set MONGODB_URI_TEST to run it)'); console.log('store tests passed'); return; }
  const dbName = 'snack_test_' + Math.random().toString(36).slice(2, 8);
  process.env.MONGODB_URI = MONGO; process.env.MONGODB_DB = dbName;
  for (const k of Object.keys(require.cache)) if (/\/poll\/(store|poll|scope)\.js$/.test(k)) delete require.cache[k];
  const store = require('./store');
  try {
    assert.strictEqual(store.kind(), 'mongodb');
    await contract('mongodb');
    // three server processes updating the same record at once: no lost updates
    const procs = [1, 2, 3].map(() => new Promise((res) => { const p = require('child_process').spawn('node', [__filename, 'worker', dbName], { env: process.env, stdio: 'inherit' }); p.on('exit', res); }));
    const codes = await Promise.all(procs); assert.deepStrictEqual(codes, [0, 0, 0]);
    assert.strictEqual((await store.col('counters', { global: true }).get('n')).n, 90);
    console.log('  mongodb, 3 processes: ok');
  } finally {
    const db = await store.rawDb(); if (db) await db.dropDatabase();
    await store.close();
  }
  console.log('store tests passed');
})().catch((e) => { console.error(e); process.exit(1); });
