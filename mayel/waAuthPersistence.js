const crypto = require('crypto');
const fs = require('fs/promises');
const path = require('path');
const { MongoClient } = require('mongodb');

const FORMAT_VERSION = 1;
const MAX_SNAPSHOT_BYTES = 32 * 1024 * 1024;
const MARKER = '.wa-auth-db-revision';
const FILES_COLLECTION = 'whatsapp_auth_files';
const LAYOUT = 'files-v1';
const NEWER_LOCAL_MS = 5 * 1000; // a local file this much newer than its database copy is kept
const BATCH = 100;
const LEASE_TTL_MS = 90 * 1000;

function encryptionKey(value = process.env.WA_AUTH_ENCRYPTION_KEY) {
  const input = String(value || '').trim();
  if (/^[a-f0-9]{64}$/i.test(input)) return Buffer.from(input, 'hex');
  const decoded = Buffer.from(input, 'base64');
  if (decoded.length === 32 && decoded.toString('base64').replace(/=+$/, '') === input.replace(/=+$/, '')) return decoded;
  throw new Error('WA_AUTH_ENCRYPTION_KEY must be a dedicated 32-byte key encoded as 64 hex characters or base64.');
}

function encrypt(plaintext, key, aad) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  if (aad) cipher.setAAD(Buffer.from(aad));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return { algorithm: 'aes-256-gcm', iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ciphertext: ciphertext.toString('base64') };
}

function decrypt(payload, key, aad) {
  if (!payload || payload.algorithm !== 'aes-256-gcm') throw new Error('Unsupported WhatsApp auth snapshot format.');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(payload.iv, 'base64'));
  if (aad) decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(Buffer.from(payload.tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(payload.ciphertext, 'base64')), decipher.final()]);
}

function validRelativePath(value) {
  return typeof value === 'string' && value.length > 0 && !path.isAbsolute(value) &&
    value.split(/[\\/]/).every((part) => part && part !== '.' && part !== '..') &&
    value !== MARKER && !value.split(/[\\/]/).some((part) => part.startsWith('.'));
}

async function readSnapshot(directory) {
  const entries = {};
  let total = 0;
  async function walk(current, prefix = '') {
    for (const entry of await fs.readdir(current, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (!validRelativePath(relative)) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(full, relative);
      else if (entry.isFile()) {
        const data = await fs.readFile(full);
        total += data.length;
        if (total > MAX_SNAPSHOT_BYTES) throw new Error('WhatsApp auth snapshot exceeds the configured safety limit.');
        entries[relative] = data.toString('base64');
      }
    }
  }
  await walk(directory);
  return entries;
}

async function writeSnapshot(directory, entries) {
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) throw new Error('Invalid WhatsApp auth snapshot.');
  const targets = Object.keys(entries);
  let total = 0;
  for (const relative of targets) {
    if (!validRelativePath(relative) || typeof entries[relative] !== 'string') throw new Error('Invalid path or data in WhatsApp auth snapshot.');
    total += Buffer.byteLength(entries[relative], 'base64');
    if (total > MAX_SNAPSHOT_BYTES) throw new Error('WhatsApp auth snapshot exceeds the configured safety limit.');
  }

  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  await fs.chmod(directory, 0o700);
  const previous = new Map();
  const written = [];
  try {
    for (const relative of targets) {
      const destination = path.join(directory, relative);
      const resolved = path.resolve(destination);
      if (!resolved.startsWith(`${path.resolve(directory)}${path.sep}`)) throw new Error('Invalid path in WhatsApp auth snapshot.');
      await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
      try { previous.set(relative, await fs.readFile(destination)); } catch (error) { if (error.code !== 'ENOENT') throw error; previous.set(relative, null); }
      const temporary = `${destination}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
      await fs.writeFile(temporary, Buffer.from(entries[relative], 'base64'), { mode: 0o600 });
      await fs.rename(temporary, destination);
      written.push(relative);
    }
  } catch (error) {
    for (const relative of written.reverse()) {
      const destination = path.join(directory, relative);
      const old = previous.get(relative);
      if (old === null) await fs.rm(destination, { force: true }).catch(() => {});
      else if (old) await fs.writeFile(destination, old, { mode: 0o600 }).catch(() => {});
    }
    throw error;
  }
}

function keyFileName(category, keyId) {
  // Same naming as Baileys' multi-file auth state.
  return `${category}-${keyId}.json`.replace(/\//g, '__').replace(/:/g, '-');
}

function sha1(buffer) {
  return crypto.createHash('sha1').update(buffer).digest('hex');
}

// ---------------------------------------------------------------------------------------------
// Persistent WhatsApp login.
//
// Every auth file (creds.json, session-*, sender-key-*, pre-key-*, app-state-*, ...) is stored as
// its OWN encrypted document in MongoDB. A key change is confirmed saved in the database BEFORE
// the bot continues, because WhatsApp's encryption moves forward with every message: if the saved
// copy were behind, a restart or redeploy would restore old keys and the bot could no longer
// read messages ("No sessions", "Bad MAC", held-back events). Saving one small changed file is
// cheap, unlike re-saving the whole login on every key change.
//
// The database is the source of truth. A new host or a redeploy restores every file from it.
// ---------------------------------------------------------------------------------------------
function createWaAuthPersistence(options = {}) {
  const authDir = path.resolve(options.authDir);
  const mongoUri = String(options.mongoUri || process.env.MONGODB_URI || '').trim();
  const dbName = String(options.dbName || process.env.MONGODB_DB || 'haymosh_bot');
  const id = String(options.id || 'bot_default');
  const logger = options.logger || console;
  let client;
  let metaCollection;
  let filesCollection;
  let queue = Promise.resolve();
  let revision = 0;
  const saved = new Map(); // relative path -> { mtimeMs, size, hash } of what the database holds
  const instanceId = crypto.randomUUID();
  const hostLabel = String(process.env.RAILWAY_SERVICE_NAME || process.env.DYNO || process.env.HOSTNAME || require('os').hostname() || 'unknown').slice(0, 60);
  let leaseTimer = null;
  let reconcileTimer = null;
  let lastMetaTouch = 0;

  async function getMeta() {
    if (!mongoUri) return null;
    if (options.collection) return options.collection;
    if (!metaCollection) {
      client = new MongoClient(mongoUri, { serverSelectionTimeoutMS: 10000, connectTimeoutMS: 10000 });
      await client.connect();
      metaCollection = client.db(dbName).collection('whatsapp_auth_sessions');
      filesCollection = client.db(dbName).collection(FILES_COLLECTION);
    }
    return metaCollection;
  }

  async function getFiles() {
    if (!mongoUri) return null;
    if (options.filesCollection) return options.filesCollection;
    await getMeta();
    return filesCollection;
  }

  const aad = (relative) => `${id}:${relative}`;
  const docId = (relative) => `${id}:${relative}`;
  const key = () => encryptionKey(options.encryptionKey);

  // Run database writes one after another so they never interleave.
  function enqueue(task) {
    const next = queue.then(task, task);
    queue = next.catch(() => {});
    return next;
  }

  async function listLocalFiles() {
    const found = new Map();
    async function walk(current, prefix = '') {
      let entries;
      try { entries = await fs.readdir(current, { withFileTypes: true }); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
      for (const entry of entries) {
        const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (!validRelativePath(relative)) continue;
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) await walk(full, relative);
        else if (entry.isFile()) found.set(relative, full);
      }
    }
    await walk(authDir);
    return found;
  }

  // Bring the database in line with the given local files (missing file = deleted key).
  async function syncPaths(relatives) {
    const files = await getFiles();
    const operations = [];
    const commit = [];
    for (const relative of new Set(relatives)) {
      if (!validRelativePath(relative)) continue;
      const full = path.join(authDir, relative);
      let stat;
      try { stat = await fs.stat(full); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (!stat || !stat.isFile()) {
        if (saved.has(relative) || relatives.length < 50) {
          operations.push({ deleteOne: { filter: { _id: docId(relative) } } });
          commit.push(() => saved.delete(relative));
        }
        continue;
      }
      const previous = saved.get(relative);
      if (previous && previous.mtimeMs === stat.mtimeMs && previous.size === stat.size) continue;
      const data = await fs.readFile(full);
      const hash = sha1(data);
      if (previous && previous.hash === hash) {
        commit.push(() => saved.set(relative, { mtimeMs: stat.mtimeMs, size: stat.size, hash }));
        continue;
      }
      if (relative === 'creds.json') {
        try { JSON.parse(data.toString('utf8')); } catch (_) {
          logger.error?.('[WA-AUTH] creds.json is not valid right now; keeping the last good copy in the database.');
          continue;
        }
      }
      operations.push({
        updateOne: {
          filter: { _id: docId(relative) },
          update: { $set: { botId: id, path: relative, data: encrypt(data, key(), aad(relative)), size: data.length, updatedAt: new Date() } },
          upsert: true,
        },
      });
      commit.push(() => saved.set(relative, { mtimeMs: stat.mtimeMs, size: stat.size, hash }));
    }
    for (let i = 0; i < operations.length; i += BATCH) {
      await files.bulkWrite(operations.slice(i, i + BATCH), { ordered: false });
    }
    commit.forEach((apply) => apply());
    if (operations.length) revision += 1;
    return operations.length;
  }

  async function touchMeta(force = false) {
    if (!force && Date.now() - lastMetaTouch < 30000) return;
    lastMetaTouch = Date.now();
    const meta = await getMeta();
    await meta.updateOne({ _id: id }, { $set: { revision, layout: LAYOUT, updatedAt: new Date(), writerId: instanceId } });
  }

  // Compare everything on disk with what the database holds (safety net behind the per-key saves).
  async function reconcile() {
    const local = await listLocalFiles();
    const changed = await syncPaths([...local.keys(), ...saved.keys()]);
    if (changed) await touchMeta();
    return true;
  }

  async function persist(isCurrent = () => true) {
    if (!mongoUri || !isCurrent()) return false;
    try {
      return await enqueue(reconcile);
    } catch (error) {
      logger.error?.('[WA-AUTH] Database save failed; local Baileys auth remains intact:', error?.message || error);
      return false;
    }
  }

  // Wrap the Signal key store: a key change is saved in the database before it returns.
  function wrapKeyStore(keyStore, isCurrent = () => true) {
    return {
      get: (...args) => keyStore.get(...args),
      set: async (data) => {
        await keyStore.set(data);
        if (!mongoUri || !isCurrent()) return;
        const relatives = [];
        for (const category of Object.keys(data || {})) {
          for (const keyId of Object.keys(data[category] || {})) relatives.push(keyFileName(category, keyId));
        }
        if (!relatives.length) return;
        try {
          await enqueue(async () => { await syncPaths(relatives); });
        } catch (error) {
          // A database problem must never break message handling; the periodic check retries.
          logger.error?.('[WA-AUTH] Could not save keys to the database yet (will retry):', error?.message || error);
        }
      },
    };
  }

  async function writeLocalFile(relative, buffer) {
    const destination = path.join(authDir, relative);
    if (!path.resolve(destination).startsWith(`${authDir}${path.sep}`)) throw new Error('Invalid path in WhatsApp auth data.');
    await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
    const temporary = `${destination}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    await fs.writeFile(temporary, buffer, { mode: 0o600 });
    await fs.rename(temporary, destination);
    return destination;
  }

  async function hasLocalCreds() {
    return fs.access(path.join(authDir, 'creds.json')).then(() => true, () => false);
  }

  // One-time wipe of the saved WhatsApp login (local files AND the database copy) so the
  // bot can be paired again from a clean slate. It runs once per token.
  async function reset(token) {
    const value = String(token || '').trim();
    if (!value) return false;
    const markerFile = path.join(path.dirname(authDir), `.wa-reset-${path.basename(authDir)}`);
    const meta = mongoUri ? await getMeta() : null;
    const doc = meta ? await meta.findOne({ _id: id }) : null;
    const lastToken = meta
      ? (doc ? doc.resetToken : null)
      : await fs.readFile(markerFile, 'utf8').then((t) => t.trim(), () => null);
    if (lastToken === value) return false;
    await fs.rm(authDir, { recursive: true, force: true });
    await fs.mkdir(authDir, { recursive: true, mode: 0o700 });
    saved.clear();
    if (meta) {
      const files = await getFiles();
      await files.deleteMany({ botId: id });
      await meta.updateOne(
        { _id: id },
        { $set: { revision: 0, layout: LAYOUT, resetToken: value, updatedAt: new Date() }, $unset: { payload: '' } },
        { upsert: true },
      );
    } else {
      await fs.writeFile(markerFile, value, { mode: 0o600 });
    }
    revision = 0;
    return true;
  }

  // ---- login lease: only one copy of the bot may use a WhatsApp login at a time ----
  async function tryAcquireLease(ttlMs) {
    const c = await getMeta();
    await c.updateOne({ _id: id }, { $setOnInsert: { revision: 0, createdAt: new Date() } }, { upsert: true });
    const doc = await c.findOne({ _id: id });
    const now = Date.now();
    const heldByOther = doc && doc.leaseOwner && doc.leaseOwner !== instanceId
      && new Date(doc.leaseUntil || 0).getTime() > now;
    if (heldByOther) return { ok: false, holder: doc.leaseHost || doc.leaseOwner };
    const versionFilter = doc && doc.leaseVersion !== undefined
      ? { leaseVersion: doc.leaseVersion }
      : { leaseVersion: { $exists: false } };
    const res = await c.updateOne(
      { _id: id, ...versionFilter },
      { $set: { leaseOwner: instanceId, leaseHost: hostLabel, leaseUntil: new Date(now + ttlMs) }, $inc: { leaseVersion: 1 } },
    );
    return res && res.matchedCount ? { ok: true } : { ok: false, holder: 'another copy' };
  }

  async function acquireLease({ ttlMs = LEASE_TTL_MS, pollMs = 5000, maxWaitMs = Infinity, onWait } = {}) {
    if (!mongoUri) return true;
    const started = Date.now();
    let lastNotice = 0;
    for (;;) {
      const attempt = await tryAcquireLease(ttlMs);
      if (attempt.ok) return true;
      if (Date.now() - started >= maxWaitMs) return false;
      if (Date.now() - lastNotice >= 15000) { lastNotice = Date.now(); onWait?.(attempt.holder); }
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }

  function startLeaseRenewal({ intervalMs = 20000, ttlMs = LEASE_TTL_MS, onLost } = {}) {
    if (!mongoUri) return;
    if (leaseTimer) clearInterval(leaseTimer);
    leaseTimer = setInterval(async () => {
      try {
        const c = await getMeta();
        const res = await c.updateOne({ _id: id, leaseOwner: instanceId }, { $set: { leaseUntil: new Date(Date.now() + ttlMs) } });
        if (!res || !res.matchedCount) onLost?.();
      } catch (error) {
        logger.warn?.('[WA-AUTH] Lease renewal failed (will retry):', error?.message || error);
      }
    }, intervalMs);
    leaseTimer.unref?.();
  }

  async function releaseLease() {
    if (leaseTimer) { clearInterval(leaseTimer); leaseTimer = null; }
    if (!mongoUri) return;
    try {
      const c = await getMeta();
      await c.updateOne({ _id: id, leaseOwner: instanceId }, { $set: { leaseUntil: new Date(0) } });
    } catch (_) { /* best effort */ }
  }

  // Save everything that is still unsaved right now (used when the process is stopping).
  async function flush() {
    if (!mongoUri) return false;
    try { await enqueue(async () => { await reconcile(); await touchMeta(true); }); } catch (_) { /* logged by caller paths */ }
    await queue;
    return true;
  }

  async function initialize() {
    await fs.mkdir(authDir, { recursive: true, mode: 0o700 });
    await fs.chmod(authDir, 0o700);
    if (!mongoUri) {
      logger.warn?.('[WA-AUTH] MONGODB_URI is not configured; WhatsApp auth remains local-only.');
      return { mode: 'local', revision: 0 };
    }
    // Validate encryption configuration before touching the database or local session.
    const encKey = key();
    const meta = await getMeta();
    const files = await getFiles();
    try { await files.createIndex?.({ botId: 1 }); } catch (_) { /* index is an optimisation */ }

    let doc = await meta.findOne({ _id: id });
    if (!doc) {
      try { await meta.insertOne({ _id: id, revision: 0, createdAt: new Date() }); }
      catch (error) { if (error?.code !== 11000) throw error; }
      doc = await meta.findOne({ _id: id });
    }
    revision = Number((doc && doc.revision) || 0);

    const docs = await files.find({ botId: id }).toArray();
    const hasCredsInDb = docs.some((d) => d.path === 'creds.json');
    const localCreds = await hasLocalCreds();

    // ---- 1) the database holds the login: restore it (redeploy, reconnect on a new host) ----
    if (hasCredsInDb) {
      let restored = 0;
      let keptLocal = 0;
      for (const d of docs) {
        if (!validRelativePath(d.path)) continue;
        const destination = path.join(authDir, d.path);
        let stat = null;
        try { stat = await fs.stat(destination); } catch (_) { /* not there yet */ }
        const dbTime = new Date(d.updatedAt || 0).getTime();
        // A local file clearly newer than its database copy means the database was unreachable
        // for a while earlier: keep the local file, it is uploaded again below.
        if (stat && stat.mtimeMs > dbTime + NEWER_LOCAL_MS) { keptLocal += 1; continue; }
        const data = decrypt(d.data, encKey, aad(d.path));
        await writeLocalFile(d.path, data);
        const written = await fs.stat(destination);
        saved.set(d.path, { mtimeMs: written.mtimeMs, size: data.length, hash: sha1(data) });
        restored += 1;
      }
      await enqueue(reconcile).catch(() => {});
      logger.log?.(`[WA-AUTH] Restored encrypted Baileys auth snapshot revision ${revision} (${restored} files${keptLocal ? `, ${keptLocal} newer local files kept` : ''}).`);
      return { mode: 'database-restored', revision, files: restored };
    }

    // ---- 2) an older single-snapshot copy exists: migrate it to the per-file layout ----
    if (doc.payload && doc.layout !== LAYOUT) {
      const decrypted = JSON.parse(decrypt(doc.payload, encKey).toString('utf8'));
      if (decrypted.format !== FORMAT_VERSION || !decrypted.entries || typeof decrypted.entries !== 'object') {
        throw new Error('Invalid encrypted WhatsApp auth snapshot payload.');
      }
      if (!localCreds) await writeSnapshot(authDir, decrypted.entries);
      await enqueue(async () => { await reconcile(); await touchMeta(true); });
      logger.log?.(`[WA-AUTH] Migrated the saved WhatsApp login to per-file storage (${saved.size} files).`);
      return { mode: 'migrated', revision, files: saved.size };
    }

    // ---- 3) a local session exists but the database has none: upload it ----
    if (localCreds) {
      await enqueue(async () => { await reconcile(); await touchMeta(true); });
      logger.log?.('[WA-AUTH] Existing local Baileys session imported into encrypted database storage.');
      return { mode: 'local-imported', revision };
    }

    // ---- 4) nothing anywhere: first-time pairing ----
    return { mode: 'empty', revision: 0 };
  }

  async function close() {
    if (leaseTimer) { clearInterval(leaseTimer); leaseTimer = null; }
    if (reconcileTimer) { clearInterval(reconcileTimer); reconcileTimer = null; }
    await queue;
    if (client) await client.close();
  }

  // Safety net: every minute, upload anything the per-key saves may have missed.
  function startReconcileTimer(intervalMs = 60000) {
    if (!mongoUri || reconcileTimer) return;
    reconcileTimer = setInterval(() => { persist().catch(() => {}); }, intervalMs);
    reconcileTimer.unref?.();
  }

  return {
    initialize, reset, flush, acquireLease, startLeaseRenewal, releaseLease, startReconcileTimer,
    persist, wrapKeyStore, close,
    get instanceId() { return instanceId; },
    get revision() { return revision; },
  };
}

module.exports = { createWaAuthPersistence, encryptionKey, encrypt, decrypt, readSnapshot, writeSnapshot, keyFileName };
