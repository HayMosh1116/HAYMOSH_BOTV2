const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createWaAuthPersistence, encrypt, decrypt, encryptionKey, keyFileName } = require('../mayel/waAuthPersistence');

const key = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const id = 'bot_test';
const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wa-auth-'));
const logger = () => ({ lines: [], errors: [], log(m) { this.lines.push(m); }, warn(m) { this.lines.push(m); }, error(...a) { this.errors.push(a.join(' ')); } });

function fakeCollection() {
  const store = new Map();
  const matches = (d, f) => Object.entries(f).every(([k, v]) => {
    if (v && typeof v === 'object' && '$in' in v) return v.$in.includes(d[k]);
    if (v && typeof v === 'object' && '$exists' in v) return (d[k] !== undefined) === v.$exists;
    return d[k] === v;
  });
  const apply = (doc, update) => {
    Object.assign(doc, structuredClone(update.$set || {}));
    for (const [k, n] of Object.entries(update.$inc || {})) doc[k] = Number(doc[k] || 0) + n;
    for (const k of Object.keys(update.$unset || {})) delete doc[k];
  };
  const c = {
    failWrites: false,
    async findOne(f) { for (const d of store.values()) if (matches(d, f)) return structuredClone(d); return null; },
    find(f) { return { toArray: async () => [...store.values()].filter((d) => matches(d, f)).map((d) => structuredClone(d)) }; },
    async insertOne(d) { if (store.has(d._id)) { const e = new Error('duplicate'); e.code = 11000; throw e; } store.set(d._id, structuredClone(d)); },
    async updateOne(f, update, opts = {}) {
      if (c.failWrites) throw new Error('database unreachable');
      let existing = [...store.values()].find((d) => matches(d, f));
      let inserted = false;
      if (!existing) {
        if (!opts.upsert) return { matchedCount: 0 };
        existing = { _id: f._id, ...structuredClone(update.$setOnInsert || {}) };
        store.set(existing._id, existing);
        inserted = true;
      }
      apply(existing, update);
      return { matchedCount: inserted ? 0 : 1, upsertedCount: inserted ? 1 : 0 };
    },
    async deleteMany(f) { for (const [k, d] of [...store]) if (matches(d, f)) store.delete(k); },
    async bulkWrite(ops) {
      if (c.failWrites) throw new Error('database unreachable');
      for (const op of ops) {
        if (op.updateOne) await c.updateOne(op.updateOne.filter, op.updateOne.update, { upsert: op.updateOne.upsert });
        if (op.deleteOne) for (const [k, d] of [...store]) if (matches(d, op.deleteOne.filter)) store.delete(k);
      }
    },
    async createIndex() {},
    all() { return [...store.values()].map((d) => structuredClone(d)); },
    get(idValue) { const d = store.get(idValue); return d && structuredClone(d); },
  };
  return c;
}

const make = (dir, meta, files, extra = {}) => createWaAuthPersistence({
  authDir: dir, id, mongoUri: 'mongodb://test', encryptionKey: key, collection: meta, filesCollection: files, logger: logger(), ...extra,
});
const put = (dir, relative, value) => {
  const file = path.join(dir, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
};
const read = (dir, relative) => fs.readFileSync(path.join(dir, relative), 'utf8');
const dbFile = (files, relative) => {
  const d = files.get(`${id}:${relative}`);
  return d ? decrypt(d.data, encryptionKey(key), `${id}:${relative}`).toString('utf8') : null;
};
// a key store that behaves like Baileys' multi-file auth state
function diskKeyStore(dir) {
  return {
    async get() { return {}; },
    async set(data) {
      for (const [category, entries] of Object.entries(data)) {
        for (const [keyId, value] of Object.entries(entries)) {
          const file = path.join(dir, keyFileName(category, keyId));
          if (value) await fsp.writeFile(file, JSON.stringify(value));
          else await fsp.rm(file, { force: true });
        }
      }
    },
  };
}
const cleanup = (...dirs) => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true }));

test('AES-GCM files decrypt only with the right key and the right path', () => {
  const k = encryptionKey(key);
  const payload = encrypt(Buffer.from('secret'), k, 'bot:creds.json');
  assert.equal(decrypt(payload, k, 'bot:creds.json').toString(), 'secret');
  assert.throws(() => decrypt(payload, k, 'bot:other.json'), 'a file cannot be swapped for another path');
  assert.throws(() => decrypt({ ...payload, ciphertext: Buffer.from('x').toString('base64') }, k, 'bot:creds.json'));
  assert.ok(!JSON.stringify(payload).includes('secret'));
});

test('a login that exists only locally is imported into the database, encrypted', async () => {
  const dir = tempDir(); const meta = fakeCollection(); const files = fakeCollection();
  try {
    put(dir, 'creds.json', { registered: true, me: 'x' }); put(dir, 'session-1.0.json', { s: 1 });
    const p = make(dir, meta, files);
    const result = await p.initialize();
    assert.equal(result.mode, 'local-imported');
    assert.equal(JSON.parse(dbFile(files, 'creds.json')).me, 'x');
    assert.equal(JSON.parse(dbFile(files, 'session-1.0.json')).s, 1);
    assert.ok(!JSON.stringify(files.all()).includes('"me":"x"'), 'nothing is stored in plain text');
  } finally { cleanup(dir); }
});

test('REDEPLOY: an empty host restores every file from the database', async () => {
  const first = tempDir(); const second = tempDir(); const meta = fakeCollection(); const files = fakeCollection();
  try {
    put(first, 'creds.json', { registered: true, id: 'abc' }); put(first, 'session-5.0.json', { chain: 'A' }); put(first, 'sender-key-g__u.json', { k: 'B' });
    await make(first, meta, files).initialize();
    // new container: nothing on disk
    const logs = logger();
    const p = make(second, meta, files, { logger: logs });
    const result = await p.initialize();
    assert.equal(result.mode, 'database-restored');
    assert.equal(read(second, 'creds.json'), read(first, 'creds.json'));
    assert.equal(read(second, 'session-5.0.json'), read(first, 'session-5.0.json'));
    assert.equal(read(second, 'sender-key-g__u.json'), read(first, 'sender-key-g__u.json'));
    assert.ok(logs.lines.some((l) => /Restored encrypted Baileys auth/.test(l)));
  } finally { cleanup(first, second); }
});

test('DURABILITY: a key change is in the database before the write returns', async () => {
  const dir = tempDir(); const meta = fakeCollection(); const files = fakeCollection();
  try {
    put(dir, 'creds.json', { registered: true });
    const p = make(dir, meta, files); await p.initialize();
    const wrapped = p.wrapKeyStore(diskKeyStore(dir), () => true);
    await wrapped.set({ session: { '123.0': { ratchet: 42 } }, 'sender-key': { 'grp::user': { key: 'k' } } });
    // no flush, no waiting: the database already has both files
    assert.equal(JSON.parse(dbFile(files, 'session-123.0.json')).ratchet, 42);
    assert.equal(JSON.parse(dbFile(files, 'sender-key-grp--user.json')).key, 'k');
    // and a restart right now restores exactly that state
    const next = tempDir();
    try {
      const restored = await make(next, meta, files).initialize();
      assert.equal(restored.mode, 'database-restored');
      assert.equal(JSON.parse(read(next, 'session-123.0.json')).ratchet, 42);
    } finally { cleanup(next); }
  } finally { cleanup(dir); }
});

test('a removed key is removed from the database too', async () => {
  const dir = tempDir(); const meta = fakeCollection(); const files = fakeCollection();
  try {
    put(dir, 'creds.json', { registered: true });
    const p = make(dir, meta, files); await p.initialize();
    const wrapped = p.wrapKeyStore(diskKeyStore(dir), () => true);
    await wrapped.set({ 'pre-key': { 7: { k: 1 } } });
    assert.ok(dbFile(files, 'pre-key-7.json'));
    await wrapped.set({ 'pre-key': { 7: null } });
    assert.equal(dbFile(files, 'pre-key-7.json'), null);
    assert.equal(fs.existsSync(path.join(dir, 'pre-key-7.json')), false);
  } finally { cleanup(dir); }
});

test('a database outage never breaks key writes, and the keys are uploaded once it is back', async () => {
  const dir = tempDir(); const meta = fakeCollection(); const files = fakeCollection();
  try {
    put(dir, 'creds.json', { registered: true });
    const logs = logger();
    const p = make(dir, meta, files, { logger: logs }); await p.initialize();
    const wrapped = p.wrapKeyStore(diskKeyStore(dir), () => true);
    files.failWrites = true;
    await wrapped.set({ session: { '9.0': { v: 'new' } } });   // must not throw
    assert.equal(JSON.parse(read(dir, 'session-9.0.json')).v, 'new', 'the local copy is intact');
    assert.ok(logs.errors.some((e) => /Could not save keys/.test(e)));
    files.failWrites = false;
    await p.persist();                                          // the periodic safety net
    assert.equal(JSON.parse(dbFile(files, 'session-9.0.json')).v, 'new');
  } finally { cleanup(dir); }
});

test('a local file newer than its database copy is kept (database was down), not overwritten', async () => {
  const first = tempDir(); const second = tempDir(); const meta = fakeCollection(); const files = fakeCollection();
  try {
    put(first, 'creds.json', { registered: true }); put(first, 'session-1.0.json', { v: 'old' });
    await make(first, meta, files).initialize();
    // make the database copy look old
    const doc = files.get(`${id}:session-1.0.json`);
    await files.updateOne({ _id: doc._id }, { $set: { updatedAt: new Date(Date.now() - 3600 * 1000) } });
    // a persistent disk holds a newer local version
    put(second, 'creds.json', { registered: true }); put(second, 'session-1.0.json', { v: 'newer-local' });
    const p = make(second, meta, files);
    await p.initialize();
    assert.equal(JSON.parse(read(second, 'session-1.0.json')).v, 'newer-local');
    assert.equal(JSON.parse(dbFile(files, 'session-1.0.json')).v, 'newer-local', 'and it is uploaded again');
  } finally { cleanup(first, second); }
});

test('an unfinished or corrupt creds.json never replaces the last good copy in the database', async () => {
  const dir = tempDir(); const meta = fakeCollection(); const files = fakeCollection();
  try {
    put(dir, 'creds.json', { registered: true, good: true });
    const logs = logger();
    const p = make(dir, meta, files, { logger: logs }); await p.initialize();
    put(dir, 'creds.json', '{"registered": tru');               // a write cut off by a kill
    await p.persist();
    assert.equal(JSON.parse(dbFile(files, 'creds.json')).good, true);
    assert.ok(logs.errors.some((e) => /creds\.json is not valid/.test(e)));
  } finally { cleanup(dir); }
});

test('flush uploads changes made outside the key store (safety net at shutdown)', async () => {
  const dir = tempDir(); const meta = fakeCollection(); const files = fakeCollection();
  try {
    put(dir, 'creds.json', { registered: true });
    const p = make(dir, meta, files); await p.initialize();
    put(dir, 'creds.json', { registered: true, updated: 1 }); put(dir, 'app-state-sync-key-A.json', { a: 1 });
    await p.flush();
    assert.equal(JSON.parse(dbFile(files, 'creds.json')).updated, 1);
    assert.ok(dbFile(files, 'app-state-sync-key-A.json'));
  } finally { cleanup(dir); }
});

test('MIGRATION: an older single-snapshot login is converted to per-file storage', async () => {
  const dir = tempDir(); const next = tempDir(); const meta = fakeCollection(); const files = fakeCollection();
  try {
    const entries = {
      'creds.json': Buffer.from(JSON.stringify({ registered: true, legacy: true })).toString('base64'),
      'session-3.0.json': Buffer.from(JSON.stringify({ s: 3 })).toString('base64'),
    };
    const payload = encrypt(Buffer.from(JSON.stringify({ format: 1, entries })), encryptionKey(key));
    await meta.insertOne({ _id: id, revision: 7, payload, createdAt: new Date() });
    const result = await make(dir, meta, files).initialize();
    assert.equal(result.mode, 'migrated');
    assert.equal(JSON.parse(read(dir, 'creds.json')).legacy, true);
    assert.equal(JSON.parse(dbFile(files, 'session-3.0.json')).s, 3);
    assert.equal(meta.get(id).layout, 'files-v1');
    // the next boot uses the per-file copy
    const again = await make(next, meta, files).initialize();
    assert.equal(again.mode, 'database-restored');
    assert.equal(JSON.parse(read(next, 'creds.json')).legacy, true);
  } finally { cleanup(dir, next); }
});

test('first-time pairing: empty everywhere, then the new login is saved', async () => {
  const dir = tempDir(); const meta = fakeCollection(); const files = fakeCollection();
  try {
    const p = make(dir, meta, files);
    assert.equal((await p.initialize()).mode, 'empty');
    put(dir, 'creds.json', { registered: true, fresh: true });
    assert.equal(await p.persist(), true);
    assert.equal(JSON.parse(dbFile(files, 'creds.json')).fresh, true);
  } finally { cleanup(dir); }
});

test('without a database the login stays local and nothing throws', async () => {
  const dir = tempDir();
  try {
    put(dir, 'creds.json', { registered: true });
    const p = createWaAuthPersistence({ authDir: dir, id, mongoUri: '', logger: logger() });
    assert.equal((await p.initialize()).mode, 'local');
    const wrapped = p.wrapKeyStore(diskKeyStore(dir), () => true);
    await wrapped.set({ session: { '1.0': { a: 1 } } });
    assert.equal(await p.persist(), false);
    assert.equal(await p.flush(), false);
  } finally { cleanup(dir); }
});

test('reset clears local and database login once per token, then allows a fresh pairing', async () => {
  const dir = tempDir(); const meta = fakeCollection(); const files = fakeCollection();
  try {
    put(dir, 'creds.json', { registered: true, old: true });
    const p = make(dir, meta, files); await p.initialize();
    assert.ok(dbFile(files, 'creds.json'));
    assert.equal(await p.reset('fresh-1'), true);
    assert.equal(fs.existsSync(path.join(dir, 'creds.json')), false);
    assert.equal(files.all().length, 0);
    assert.equal(meta.get(id).resetToken, 'fresh-1');
    assert.equal((await p.initialize()).mode, 'empty');
    put(dir, 'creds.json', { registered: true, fresh: true });
    await p.persist();
    const next = make(dir, meta, files);
    assert.equal(await next.reset('fresh-1'), false, 'the same token does not wipe the new login');
    assert.equal(JSON.parse(read(dir, 'creds.json')).fresh, true);
    assert.equal(await next.reset('fresh-2'), true);
    assert.equal(files.all().length, 0);
  } finally { cleanup(dir); }
});

test('login lease: a second copy waits, takes over after release, and expired leases are taken', async () => {
  const dirA = tempDir(); const dirB = tempDir(); const meta = fakeCollection(); const files = fakeCollection();
  try {
    const a = make(dirA, meta, files); const b = make(dirB, meta, files);
    assert.equal(await a.acquireLease({ pollMs: 5, maxWaitMs: 0 }), true);
    let waitedFor = null;
    assert.equal(await b.acquireLease({ pollMs: 5, maxWaitMs: 30, onWait: (h) => { waitedFor = h; } }), false);
    assert.ok(waitedFor);
    await a.releaseLease();
    assert.equal(await b.acquireLease({ pollMs: 5, maxWaitMs: 0 }), true);
    await meta.updateOne({ _id: id }, { $set: { leaseUntil: new Date(Date.now() - 1000) } });
    assert.equal(await a.acquireLease({ pollMs: 5, maxWaitMs: 0 }), true);
    await a.releaseLease();
  } finally { cleanup(dirA, dirB); }
});

test('login lease: two copies starting at the same moment, exactly one wins', async () => {
  const dirA = tempDir(); const dirB = tempDir(); const meta = fakeCollection(); const files = fakeCollection();
  try {
    const a = make(dirA, meta, files); const b = make(dirB, meta, files);
    const results = await Promise.all([a.acquireLease({ maxWaitMs: 0 }), b.acquireLease({ maxWaitMs: 0 })]);
    assert.equal(results.filter(Boolean).length, 1);
  } finally { cleanup(dirA, dirB); }
});

test('the lease record never disturbs restoring the login (lease first, then restore)', async () => {
  const first = tempDir(); const second = tempDir(); const meta = fakeCollection(); const files = fakeCollection();
  try {
    put(first, 'creds.json', { registered: true, id: 'keep' });
    await make(first, meta, files).initialize();
    const p = make(second, meta, files);
    assert.equal(await p.acquireLease({ maxWaitMs: 0 }), true);
    assert.equal((await p.initialize()).mode, 'database-restored');
    assert.equal(JSON.parse(read(second, 'creds.json')).id, 'keep');
    await p.releaseLease();
  } finally { cleanup(first, second); }
});
