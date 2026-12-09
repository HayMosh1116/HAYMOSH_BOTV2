const crypto = require('crypto');
const fs = require('fs/promises');
const path = require('path');
const { MongoClient } = require('mongodb');

const FORMAT_VERSION = 1;
const MAX_SNAPSHOT_BYTES = 32 * 1024 * 1024;
const MARKER = '.wa-auth-db-revision';
const FENCE_QUIET_MS = 45 * 1000; // another writer silent this long is treated as gone
const LEASE_TTL_MS = 90 * 1000;

function encryptionKey(value = process.env.WA_AUTH_ENCRYPTION_KEY) {
  const input = String(value || '').trim();
  if (/^[a-f0-9]{64}$/i.test(input)) return Buffer.from(input, 'hex');
  const decoded = Buffer.from(input, 'base64');
  if (decoded.length === 32 && decoded.toString('base64').replace(/=+$/, '') === input.replace(/=+$/, '')) return decoded;
  throw new Error('WA_AUTH_ENCRYPTION_KEY must be a dedicated 32-byte key encoded as 64 hex characters or base64.');
}

function encrypt(plaintext, key) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return { algorithm: 'aes-256-gcm', iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ciphertext: ciphertext.toString('base64') };
}

function decrypt(payload, key) {
  if (!payload || payload.algorithm !== 'aes-256-gcm') throw new Error('Unsupported WhatsApp auth snapshot format.');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(payload.iv, 'base64'));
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

function createWaAuthPersistence(options = {}) {
  const authDir = path.resolve(options.authDir);
  const mongoUri = String(options.mongoUri || process.env.MONGODB_URI || '').trim();
  const dbName = String(options.dbName || process.env.MONGODB_DB || 'haymosh_bot');
  const id = String(options.id || 'bot_default');
  const logger = options.logger || console;
  let client;
  let collection;
  let queue = Promise.resolve();
  let revision = 0;
  let writerFenced = false;
  const instanceId = crypto.randomUUID();
  const hostLabel = String(process.env.RAILWAY_SERVICE_NAME || process.env.DYNO || process.env.HOSTNAME || require('os').hostname() || 'unknown').slice(0, 60);
  let leaseTimer = null;
  // A snapshot re-reads, encrypts and uploads EVERY saved login file, and WhatsApp updates keys
  // many times a minute. Doing that after every key write keeps the bot's CPU and disk busy and
  // slows its replies, so key-driven snapshots run at most once per interval (the newest state
  // is always saved on the next run, at shutdown, and whenever credentials change).
  const SNAPSHOT_INTERVAL_MS = Math.max(0, Number(process.env.WA_AUTH_SNAPSHOT_INTERVAL_SECONDS || 20) * 1000);
  let lastKeySnapshotAt = 0;
  let trailing = null;

  async function getCollection() {
    if (!mongoUri) return null;
    if (options.collection) return options.collection;
    if (!collection) {
      client = new MongoClient(mongoUri, { serverSelectionTimeoutMS: 10000, connectTimeoutMS: 10000 });
      await client.connect();
      collection = client.db(dbName).collection('whatsapp_auth_sessions');
    }
    return collection;
  }

  async function localRevision() {
    try {
      const value = Number((await fs.readFile(path.join(authDir, MARKER), 'utf8')).trim());
      return Number.isSafeInteger(value) && value >= 0 ? value : null;
    } catch (_) { return null; }
  }

  async function saveMarker(value) {
    const file = path.join(authDir, MARKER);
    const temp = `${file}.${process.pid}.tmp`;
    await fs.writeFile(temp, String(value), { mode: 0o600 });
    await fs.rename(temp, file);
  }

  async function persistNow(isCurrent = () => true) {
    if (!mongoUri || !isCurrent()) return false;
    const c = await getCollection();
    const entries = await readSnapshot(authDir);
    if (!Object.hasOwn(entries, 'creds.json')) return false;
    const payload = encrypt(Buffer.from(JSON.stringify({ format: FORMAT_VERSION, entries })), encryptionKey(options.encryptionKey));
    if (!isCurrent()) return false;
    const write = () => c.findOneAndUpdate(
      { _id: id, revision },
      { $set: { payload, updatedAt: new Date(), writerId: instanceId }, $inc: { revision: 1 } },
      { returnDocument: 'after', includeResultMetadata: false },
    );
    let result = await write();
    if (!result) {
      // Someone else saved a newer revision. If they saved a moment ago they are still alive,
      // so skip this attempt (never overwrite a live writer). If they have been silent for a
      // while (an old deployment that stopped), take over instead of staying locked out
      // forever, which would leave the next restart restoring a stale login.
      const current = await c.findOne({ _id: id });
      const lastWrite = current && current.updatedAt ? new Date(current.updatedAt).getTime() : 0;
      const quiet = current && (current.writerId === instanceId || Date.now() - lastWrite > FENCE_QUIET_MS);
      if (quiet) {
        revision = Number(current.revision || 0);
        result = await write();
      }
      if (!result) {
        logger.error?.('[WA-AUTH] Skipped saving the login: another copy of the bot saved it a moment ago. Make sure only one copy runs.');
        return false;
      }
    }
    revision = Number(result.revision || revision + 1);
    await saveMarker(revision);
    return true;
  }

  let pendingPersist = null;
  function schedulePersist(isCurrent = () => true) {
    if (!mongoUri) return Promise.resolve(false);
    // Coalesce bursts: a run that has not started yet will snapshot the newest files anyway.
    if (pendingPersist) return pendingPersist;
    const next = queue.then(() => { pendingPersist = null; return persistNow(isCurrent); });
    pendingPersist = next;
    queue = next.catch((error) => {
      logger.error?.('[WA-AUTH] Database snapshot save failed; local Baileys auth remains intact:', error?.message || error);
      return false;
    });
    return queue;
  }

  // One-time wipe of the saved WhatsApp login (local files AND the database copy) so the
  // bot can be paired again from a clean slate. It runs once per token: the token is stored
  // with the database record, so leaving the variable set does not wipe the login again on
  // the next restart. Use a new token value to reset again.
  async function reset(token) {
    const value = String(token || '').trim();
    if (!value) return false;
    const markerFile = path.join(path.dirname(authDir), `.wa-reset-${path.basename(authDir)}`);
    const c = mongoUri ? await getCollection() : null;
    const doc = c ? await c.findOne({ _id: id }) : null;
    const lastToken = c
      ? (doc ? doc.resetToken : null)
      : await fs.readFile(markerFile, 'utf8').then((t) => t.trim(), () => null);
    if (lastToken === value) return false;
    await fs.rm(authDir, { recursive: true, force: true });
    await fs.mkdir(authDir, { recursive: true, mode: 0o700 });
    if (c) {
      await c.updateOne(
        { _id: id },
        { $set: { revision: 0, resetToken: value, updatedAt: new Date() }, $unset: { payload: '' } },
        { upsert: true },
      );
    } else {
      await fs.writeFile(markerFile, value, { mode: 0o600 });
    }
    revision = 0;
    return true;
  }

  // ---- login lease: only one copy of the bot may use a WhatsApp login at a time ----
  // Two copies (an old deployment still running, the same bot on two hosts) make WhatsApp
  // throw one of them off and leave a bot that looks online but never answers. The lease
  // makes a second copy wait, and say so in its log, until the first one stops.
  async function tryAcquireLease(ttlMs) {
    const c = await getCollection();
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
        const c = await getCollection();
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
      const c = await getCollection();
      await c.updateOne({ _id: id, leaseOwner: instanceId }, { $set: { leaseUntil: new Date(0) } });
    } catch (_) { /* best effort */ }
  }

  function runTrailing() {
    if (!trailing) return Promise.resolve(false);
    const current = trailing;
    trailing = null;
    clearTimeout(current.timer);
    lastKeySnapshotAt = Date.now();
    return schedulePersist(current.isCurrent).then(current.resolve, () => current.resolve(false));
  }

  function scheduleKeyPersist(isCurrent = () => true) {
    if (!mongoUri) return Promise.resolve(false);
    const wait = Math.max(0, lastKeySnapshotAt + SNAPSHOT_INTERVAL_MS - Date.now());
    if (wait === 0) {
      lastKeySnapshotAt = Date.now();
      return schedulePersist(isCurrent);
    }
    if (!trailing) {
      let resolveFn;
      const promise = new Promise((resolve) => { resolveFn = resolve; });
      const timer = setTimeout(() => { runTrailing(); }, wait);
      if (timer.unref) timer.unref();
      trailing = { timer, promise, resolve: resolveFn, isCurrent };
    }
    return trailing.promise;
  }

  // Save the newest login right now and wait for it (used when the process is stopping).
  async function flush() {
    if (!mongoUri) return false;
    try {
      if (trailing) await runTrailing();
      else await schedulePersist();
    } catch (_) { /* logged inside */ }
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
    const key = encryptionKey(options.encryptionKey);
    const c = await getCollection();
    let doc = await c.findOne({ _id: id });
    if (!doc) {
      try { await c.insertOne({ _id: id, revision: 0, createdAt: new Date() }); }
      catch (error) { if (error?.code !== 11000) throw error; }
      doc = await c.findOne({ _id: id });
    }
    if (!doc) {
      if (await fs.access(path.join(authDir, 'creds.json')).then(() => true, () => false)) {
        await schedulePersist();
        logger.log?.('[WA-AUTH] Existing local Baileys session imported into encrypted database storage.');
        return { mode: 'local-imported', revision };
      }
      return { mode: 'empty', revision: 0 };
    }

    if (!doc.payload) {
      const hasLocalSession = await fs.access(path.join(authDir, 'creds.json')).then(() => true, () => false);
      if (hasLocalSession && Number(doc.revision || 0) === 0) {
        revision = 0;
        await schedulePersist();
        logger.log?.('[WA-AUTH] Existing local Baileys session imported into encrypted database storage.');
        return { mode: 'local-imported', revision };
      }
      // A reset or an interrupted cleanup can leave revision metadata behind
      // after the encrypted payload has been removed. With no local creds there
      // is no login to restore, so this is a clean first-pairing state rather
      // than a fatal database error. The next key/credential save will create a
      // fresh encrypted snapshot.
      logger.log?.('[WA-AUTH] No stored login and no local session: waiting for a fresh pairing.');
      return { mode: 'empty', revision: Number(doc.revision || 0) };
    }

    const marker = await localRevision();
    const hasLocalCreds = await fs.access(path.join(authDir, 'creds.json')).then(() => true, () => false);
    // A pre-feature local session has no marker and is treated as the migration
    // source of truth. Never replace it with a possibly older remote copy.
    if (hasLocalCreds && marker === null) {
      revision = Number(doc.revision || 0);
      await schedulePersist();
      logger.log?.('[WA-AUTH] Preserved and imported the pre-existing local Baileys session.');
      return { mode: 'local-imported', revision };
    }

    const decrypted = JSON.parse(decrypt(doc.payload, key).toString('utf8'));
    if (decrypted.format !== FORMAT_VERSION || !decrypted.entries || typeof decrypted.entries !== 'object') throw new Error('Invalid encrypted WhatsApp auth snapshot payload.');
    const remoteRevision = Number(doc.revision || 0);
    if (!hasLocalCreds || marker < remoteRevision) {
      await writeSnapshot(authDir, decrypted.entries);
      await saveMarker(remoteRevision);
      revision = remoteRevision;
      logger.log?.(`[WA-AUTH] Restored encrypted Baileys auth snapshot revision ${remoteRevision}.`);
      return { mode: 'database-restored', revision };
    }
    revision = marker;
    await schedulePersist();
    return { mode: 'local-newer', revision };
  }

  function wrapKeyStore(keyStore, isCurrent) {
    return {
      get: (...args) => keyStore.get(...args),
      set: async (data) => {
        await keyStore.set(data);
        // Do not block Baileys' message pipeline on a full-snapshot database write;
        // a slow or unreachable database must never stall incoming messages.
        scheduleKeyPersist(isCurrent).catch(() => {});
      },
    };
  }

  async function close() {
    if (leaseTimer) { clearInterval(leaseTimer); leaseTimer = null; }
    if (trailing) await runTrailing();
    await queue;
    if (client) await client.close().catch(() => {});
    client = null;
    collection = null;
  }

  return { initialize, reset, flush, acquireLease, startLeaseRenewal, releaseLease, persist: schedulePersist, wrapKeyStore, close, get instanceId() { return instanceId; }, get revision() { return revision; } };
}

module.exports = { createWaAuthPersistence, encrypt, decrypt, encryptionKey, readSnapshot, writeSnapshot };
