const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createWaAuthPersistence, encrypt, decrypt, encryptionKey } = require('../mayel/waAuthPersistence');

const key = crypto.randomBytes(32).toString('base64');
const id = 'test-bot';
function tempDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'wa-auth-persist-')); }
function logger() { return { log() {}, warn() {}, error() {} }; }
function fakeCollection(seed = null, failWrite = false) {
  let doc = seed;
  return {
    async findOne() { return doc && structuredClone(doc); },
    async insertOne(value) {
      if (doc) { const error = new Error('duplicate key'); error.code = 11000; throw error; }
      doc = structuredClone(value);
    },
    async findOneAndUpdate(filter, update) {
      if (failWrite) throw new Error('simulated database outage');
      if (!doc || doc.revision !== filter.revision) return null;
      const nextRevision = Number(doc?.revision || 0) + Number(update.$inc?.revision || 0);
      doc = { ...doc, ...structuredClone(update.$set), ...structuredClone(update.$setOnInsert || {}), _id: filter._id, revision: nextRevision };
      for (const k of Object.keys(update.$unset || {})) delete doc[k];
      return structuredClone(doc);
    },
    async updateOne(filter, update, opts = {}) {
      const matches = (d) => Object.entries(filter).every(([k, v]) => {
        if (k === '_id') return d._id === v;
        if (v && typeof v === 'object' && '$exists' in v) return (d[k] !== undefined) === v.$exists;
        return d[k] === v;
      });
      let inserted = false;
      if (!doc) {
        if (!opts.upsert) return { matchedCount: 0 };
        doc = { _id: filter._id, ...structuredClone(update.$setOnInsert || {}) };
        inserted = true;
      } else if (!matches(doc)) {
        return { matchedCount: 0 };
      }
      doc = { ...doc, ...structuredClone(update.$set || {}) };
      for (const [k, n] of Object.entries(update.$inc || {})) doc[k] = Number(doc[k] || 0) + n;
      for (const k of Object.keys(update.$unset || {})) delete doc[k];
      return { matchedCount: inserted ? 0 : 1, upsertedCount: inserted ? 1 : 0 };
    },
    get doc() { return doc && structuredClone(doc); },
  };
}

async function putCredentials(directory, value) {
  await fsp.mkdir(directory, { recursive: true, mode: 0o700 });
  await fsp.writeFile(path.join(directory, 'creds.json'), JSON.stringify(value), { mode: 0o600 });
}

test('AES-GCM encrypted payload decrypts and rejects tampering', () => {
  const secret = encryptionKey(key);
  const encrypted = encrypt(Buffer.from('private auth material'), secret);
  assert.notEqual(encrypted.ciphertext, 'private auth material');
  assert.equal(decrypt(encrypted, secret).toString(), 'private auth material');
  encrypted.tag = Buffer.alloc(16).toString('base64');
  assert.throws(() => decrypt(encrypted, secret));
  assert.throws(() => encryptionKey('not-a-key'), /32-byte key/);
});

test('imports an existing local session into encrypted database without replacing it', async () => {
  const directory = tempDir();
  const collection = fakeCollection();
  try {
    await putCredentials(directory, { registered: true, local: 'keep' });
    await fsp.mkdir(path.join(directory, 'keys'), { mode: 0o700 });
    await fsp.writeFile(path.join(directory, 'keys', 'pre-key-1.json'), '{"key":"present"}', { mode: 0o600 });
    const persistence = createWaAuthPersistence({ authDir: directory, id, mongoUri: 'mongodb://test', encryptionKey: key, collection, logger: logger() });
    const result = await persistence.initialize();
    assert.equal(result.mode, 'local-imported');
    assert.equal(JSON.parse(fs.readFileSync(path.join(directory, 'creds.json'))).local, 'keep');
    assert.ok(collection.doc.payload.ciphertext);
    assert.equal(collection.doc.payload.ciphertext.includes('keep'), false);
    assert.equal(collection.doc.revision, 1);
    assert.equal(fs.statSync(path.join(directory, '.wa-auth-db-revision')).mode & 0o777, 0o600);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('an empty database record permits first-time pairing and later accepts the first credential snapshot', async () => {
  const directory = tempDir();
  const collection = fakeCollection();
  try {
    const persistence = createWaAuthPersistence({ authDir: directory, id, mongoUri: 'mongodb://test', encryptionKey: key, collection, logger: logger() });
    assert.equal((await persistence.initialize()).mode, 'empty');
    await putCredentials(directory, { registered: true });
    assert.equal(await persistence.persist(), true);
    assert.equal(collection.doc.revision, 1);
    assert.ok(collection.doc.payload.ciphertext);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('restores the newest encrypted database snapshot before socket creation', async () => {
  const directory = tempDir();
  const payload = encrypt(Buffer.from(JSON.stringify({ format: 1, entries: {
    'creds.json': Buffer.from('{"registered":true,"version":2}').toString('base64'),
    'keys/signal-key.json': Buffer.from('{"key":"restored"}').toString('base64'),
  } })), encryptionKey(key));
  const collection = fakeCollection({ _id: id, revision: 7, payload, updatedAt: new Date() });
  try {
    const persistence = createWaAuthPersistence({ authDir: directory, id, mongoUri: 'mongodb://test', encryptionKey: key, collection, logger: logger() });
    const result = await persistence.initialize();
    assert.equal(result.mode, 'database-restored');
    assert.equal(JSON.parse(fs.readFileSync(path.join(directory, 'creds.json'))).version, 2);
    assert.equal(JSON.parse(fs.readFileSync(path.join(directory, 'keys', 'signal-key.json'))).key, 'restored');
    assert.equal(fs.readFileSync(path.join(directory, '.wa-auth-db-revision'), 'utf8'), '7');
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('queues persisted Signal-key writes and snapshots their local file result', async () => {
  const directory = tempDir();
  const collection = fakeCollection();
  try {
    await putCredentials(directory, { registered: true });
    const persistence = createWaAuthPersistence({ authDir: directory, id, mongoUri: 'mongodb://test', encryptionKey: key, collection, logger: logger() });
    await persistence.initialize();
    const original = {
      async get(type, ids) { return Object.fromEntries(ids.map((id) => [id, null])); },
      async set(data) {
        await fsp.mkdir(path.join(directory, 'keys'), { recursive: true, mode: 0o700 });
        await fsp.writeFile(path.join(directory, 'keys', 'signal-key.json'), JSON.stringify(data), { mode: 0o600 });
      },
    };
    const wrapped = persistence.wrapKeyStore(original, () => true);
    await wrapped.set({ 'pre-key': { key1: { private: 'private' } } });
    // Snapshots are written in the background so they cannot stall message handling; wait for the queue.
    await persistence.close();
    assert.equal(collection.doc.revision, 2);
    const saved = JSON.parse(decrypt(collection.doc.payload, encryptionKey(key)).toString());
    assert.match(Buffer.from(saved.entries['keys/signal-key.json'], 'base64').toString(), /pre-key/);
    assert.equal(await wrapped.get('pre-key', ['key1']).then((value) => value.key1), null);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('takes a follow-up snapshot when a Signal-key update arrives during a write', async () => {
  const directory = tempDir();
  let releaseWrite;
  let writeStarted = false;
  const writeStartedPromise = new Promise((resolve) => { releaseWrite = resolve; });
  const collection = {
    doc: null,
    async findOne() { return this.doc && structuredClone(this.doc); },
    async insertOne(value) { this.doc = structuredClone(value); },
    async findOneAndUpdate(filter, update) {
      if (this.doc.revision !== filter.revision) return null;
      if (this.doc.revision > 0 && !writeStarted) {
        writeStarted = true;
        await writeStartedPromise;
      }
      this.doc = { ...this.doc, ...structuredClone(update.$set), revision: this.doc.revision + 1 };
      return structuredClone(this.doc);
    },
  };
  try {
    await putCredentials(directory, { registered: true });
    const persistence = createWaAuthPersistence({ authDir: directory, id, mongoUri: 'mongodb://test', encryptionKey: key, collection, logger: logger() });
    await persistence.initialize();
    const original = {
      async get() { return {}; },
      async set(data) {
        await fsp.mkdir(path.join(directory, 'keys'), { recursive: true, mode: 0o700 });
        await fsp.writeFile(path.join(directory, 'keys', 'signal-key.json'), JSON.stringify(data), { mode: 0o600 });
      },
    };
    const wrapped = persistence.wrapKeyStore(original, () => true);
    const first = wrapped.set({ session: { first: { value: 1 } } });
    await new Promise((resolve) => {
      const waitForWrite = () => writeStarted ? resolve() : setImmediate(waitForWrite);
      waitForWrite();
    });
    assert.equal(writeStarted, true);
    const second = wrapped.set({ session: { second: { value: 2 } } });
    releaseWrite();
    await Promise.all([first, second]);
    await persistence.close();
    const saved = JSON.parse(decrypt(collection.doc.payload, encryptionKey(key)).toString());
    const savedKeys = Buffer.from(saved.entries['keys/signal-key.json'], 'base64').toString();
    assert.match(savedKeys, /second/);
    assert.equal(collection.doc.revision, 3);
  } finally {
    releaseWrite?.();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('database write failures keep local credentials intact and do not reject key updates', async () => {
  const directory = tempDir();
  const collection = fakeCollection(null, true);
  try {
    await putCredentials(directory, { registered: true, local: 'safe' });
    const persistence = createWaAuthPersistence({ authDir: directory, id, mongoUri: 'mongodb://test', encryptionKey: key, collection, logger: logger() });
    await persistence.initialize();
    assert.equal(JSON.parse(fs.readFileSync(path.join(directory, 'creds.json'))).local, 'safe');
    const wrapped = persistence.wrapKeyStore({ async get() { return {}; }, async set() { return undefined; } }, () => true);
    await assert.doesNotReject(wrapped.set({ 'session': { key: { value: 1 } } }));
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('compare-and-swap fences a stale worker instead of overwriting a newer revision', async () => {
  const firstDir = tempDir();
  const secondDir = tempDir();
  const collection = fakeCollection();
  try {
    await putCredentials(firstDir, { registered: true, source: 'first' });
    const first = createWaAuthPersistence({ authDir: firstDir, id, mongoUri: 'mongodb://test', encryptionKey: key, collection, logger: logger() });
    await first.initialize();

    await putCredentials(secondDir, { registered: true, source: 'second' });
    const second = createWaAuthPersistence({ authDir: secondDir, id, mongoUri: 'mongodb://test', encryptionKey: key, collection, logger: logger() });
    await second.initialize();
    const newerRevision = collection.doc.revision;
    const newerSnapshot = decrypt(collection.doc.payload, encryptionKey(key)).toString();

    assert.equal(await first.persist(), false);
    assert.equal(collection.doc.revision, newerRevision);
    assert.equal(decrypt(collection.doc.payload, encryptionKey(key)).toString(), newerSnapshot);
  } finally {
    fs.rmSync(firstDir, { recursive: true, force: true });
    fs.rmSync(secondDir, { recursive: true, force: true });
  }
});

test('reset clears local and database login once per token, then allows a fresh pairing', async () => {
  const directory = tempDir();
  const collection = fakeCollection();
  try {
    await putCredentials(directory, { registered: true, old: 'login' });
    const first = createWaAuthPersistence({ authDir: directory, id, mongoUri: 'mongodb://test', encryptionKey: key, collection, logger: logger() });
    await first.initialize();
    assert.ok(collection.doc.payload.ciphertext);

    const again = createWaAuthPersistence({ authDir: directory, id, mongoUri: 'mongodb://test', encryptionKey: key, collection, logger: logger() });
    assert.equal(await again.reset('fresh-1'), true);
    assert.equal(fs.existsSync(path.join(directory, 'creds.json')), false);
    assert.equal(collection.doc.payload, undefined);
    assert.equal(collection.doc.revision, 0);
    assert.equal(collection.doc.resetToken, 'fresh-1');

    const result = await again.initialize();
    assert.equal(result.mode, 'empty');
    await putCredentials(directory, { registered: true, fresh: 'login' });
    assert.equal(await again.persist(), true);
    assert.ok(collection.doc.payload.ciphertext);

    // Same token on the next boot must NOT wipe the newly paired login.
    const nextBoot = createWaAuthPersistence({ authDir: directory, id, mongoUri: 'mongodb://test', encryptionKey: key, collection, logger: logger() });
    assert.equal(await nextBoot.reset('fresh-1'), false);
    assert.equal(JSON.parse(fs.readFileSync(path.join(directory, 'creds.json'))).fresh, 'login');
    assert.ok(collection.doc.payload.ciphertext);

    // A different token wipes again.
    assert.equal(await nextBoot.reset('fresh-2'), true);
    assert.equal(collection.doc.payload, undefined);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function makePersistence(directory, collection) {
  return createWaAuthPersistence({ authDir: directory, id, mongoUri: 'mongodb://test', encryptionKey: key, collection, logger: logger() });
}

test('login lease: a second copy waits, takes over after release, and expired leases are taken', async () => {
  const dirA = tempDir(); const dirB = tempDir();
  const collection = fakeCollection();
  try {
    const a = makePersistence(dirA, collection);
    const b = makePersistence(dirB, collection);
    assert.equal(await a.acquireLease({ pollMs: 5, maxWaitMs: 0 }), true);
    let waitedFor = null;
    assert.equal(await b.acquireLease({ pollMs: 5, maxWaitMs: 30, onWait: (holder) => { waitedFor = holder; } }), false);
    assert.ok(waitedFor, 'the waiting copy is told who holds the login');
    await a.releaseLease();
    assert.equal(await b.acquireLease({ pollMs: 5, maxWaitMs: 0 }), true);
    // b crashed without releasing: its lease expires and a can take over
    await collection.updateOne({ _id: id }, { $set: { leaseUntil: new Date(Date.now() - 1000) } });
    assert.equal(await a.acquireLease({ pollMs: 5, maxWaitMs: 0 }), true);
    await a.releaseLease();
  } finally {
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  }
});

test('login lease: two copies starting at the same moment, exactly one wins', async () => {
  const dirA = tempDir(); const dirB = tempDir();
  const collection = fakeCollection();
  try {
    const a = makePersistence(dirA, collection);
    const b = makePersistence(dirB, collection);
    const results = await Promise.all([a.acquireLease({ maxWaitMs: 0 }), b.acquireLease({ maxWaitMs: 0 })]);
    assert.equal(results.filter(Boolean).length, 1);
  } finally {
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  }
});

test('a copy that was fenced takes over once the other writer has been silent, instead of staying locked out', async () => {
  const firstDir = tempDir(); const secondDir = tempDir();
  const collection = fakeCollection();
  try {
    await putCredentials(firstDir, { registered: true, source: 'first' });
    const first = makePersistence(firstDir, collection);
    await first.initialize();
    await putCredentials(secondDir, { registered: true, source: 'second' });
    const second = makePersistence(secondDir, collection);
    await second.initialize();
    // recent write by the other copy: stay out of its way
    assert.equal(await first.persist(), false);
    // the other copy went quiet a minute ago: take over
    await collection.updateOne({ _id: id }, { $set: { updatedAt: new Date(Date.now() - 60 * 1000) } });
    assert.equal(await first.persist(), true);
    assert.equal(collection.doc.writerId, first.instanceId);
    const saved = JSON.parse(decrypt(collection.doc.payload, encryptionKey(key)).toString());
    assert.equal(JSON.parse(Buffer.from(saved.entries['creds.json'], 'base64').toString()).source, 'first');
  } finally {
    fs.rmSync(firstDir, { recursive: true, force: true });
    fs.rmSync(secondDir, { recursive: true, force: true });
  }
});

test('flush saves the newest key writes before the process stops', async () => {
  const directory = tempDir();
  const collection = fakeCollection();
  try {
    await putCredentials(directory, { registered: true });
    const persistence = makePersistence(directory, collection);
    await persistence.initialize();
    const before = collection.doc.revision;
    const wrapped = persistence.wrapKeyStore({ async get() { return {}; }, async set(data) {
      await fsp.mkdir(path.join(directory, 'keys'), { recursive: true });
      await fsp.writeFile(path.join(directory, 'keys', 'pre-key-9.json'), JSON.stringify(data), { mode: 0o600 });
    } }, () => true);
    await wrapped.set({ 'pre-key': { 9: { private: 'x' } } });
    await persistence.flush();
    assert.ok(collection.doc.revision > before);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function fakeBlobStore() {
  const files = new Map();
  let n = 0;
  return {
    files,
    async put(name, data) { const ref = `blob-${++n}`; files.set(ref, Buffer.from(data)); return ref; },
    async get(ref) { if (!files.has(ref)) throw new Error('missing blob'); return files.get(ref); },
    async delete(ref) { files.delete(ref); },
  };
}

test('snapshots over the inline limit go to blob storage, restore on a fresh host, and old blobs are removed', async () => {
  const collection = fakeCollection();
  const blobStore = fakeBlobStore();
  const first = tempDir();
  const second = tempDir();
  try {
    await putCredentials(first, { me: 'big' });
    await fsp.writeFile(path.join(first, 'session-1.json'), 'x'.repeat(2000));
    const opts = { id, mongoUri: 'mongodb://test', encryptionKey: key, collection, blobStore, inlineLimitBytes: 100, logger: logger() };
    const writer = createWaAuthPersistence({ authDir: first, ...opts });
    await writer.initialize();
    assert.equal(collection.doc.payload, undefined);
    assert.equal(blobStore.files.size, 1);
    await fsp.writeFile(path.join(first, 'session-2.json'), 'y'.repeat(2000));
    await writer.persist();
    assert.equal(collection.doc.revision, 2);
    assert.equal(blobStore.files.size, 1, 'replaced blob is deleted');

    const reader = createWaAuthPersistence({ authDir: second, ...opts });
    const result = await reader.initialize();
    assert.equal(result.mode, 'database-restored');
    assert.equal(await fsp.readFile(path.join(second, 'session-2.json'), 'utf8'), 'y'.repeat(2000));
  } finally {
    await fsp.rm(first, { recursive: true, force: true });
    await fsp.rm(second, { recursive: true, force: true });
  }
});

test('shrinking back under the limit stores inline again and drops the blob', async () => {
  const collection = fakeCollection();
  const blobStore = fakeBlobStore();
  const directory = tempDir();
  try {
    await putCredentials(directory, { me: 'x' });
    await fsp.writeFile(path.join(directory, 'big.json'), 'x'.repeat(2000));
    const p = createWaAuthPersistence({ authDir: directory, id, mongoUri: 'mongodb://test', encryptionKey: key, collection, blobStore, inlineLimitBytes: 1500, logger: logger() });
    await p.initialize();
    assert.equal(blobStore.files.size, 1);
    await fsp.rm(path.join(directory, 'big.json'));
    await p.persist();
    assert.ok(collection.doc.payload.ciphertext);
    assert.equal(collection.doc.payloadRef, undefined);
    assert.equal(blobStore.files.size, 0);
  } finally {
    await fsp.rm(directory, { recursive: true, force: true });
  }
});
