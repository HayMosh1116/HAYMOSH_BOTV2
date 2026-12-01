// Durable view-once media storage backed by MongoDB GridFS.
// This stores media only after WhatsApp has delivered decryptable bytes.
// Empty WhatsApp placeholders cannot be reconstructed from GridFS.

const DEFAULT_TTL_SECONDS = 60 * 60;
const MAX_ITEM_BYTES = 16 * 1024 * 1024;
let clientPromise = null;
let bucket = null;
let filesCollection = null;
let cleanupTimer = null;

function getUri() {
    return String(process.env.MONGODB_URI || "").trim();
}

function getDbName() {
    return String(process.env.MONGODB_DB || "HAYWHYV5").trim();
}

function getBotId() {
    return String(process.env.BOT_ID || process.env.BOT_NAME || "bot").trim();
}

function getTtlMs() {
    const seconds = Number(process.env.VIEW_ONCE_TTL_SECONDS || DEFAULT_TTL_SECONDS);
    return Math.max(60, Number.isFinite(seconds) ? seconds : DEFAULT_TTL_SECONDS) * 1000;
}

async function getStore() {
    const uri = getUri();
    if (!uri) return null;
    if (!clientPromise) {
        let MongoClient;
        let GridFSBucket;
        try {
            ({ MongoClient, GridFSBucket } = require("mongodb"));
        } catch (error) {
            console.warn(`[VIEW-ONCE] MongoDB driver unavailable: ${error.message}`);
            return null;
        }
        const client = new MongoClient(uri, {
            serverSelectionTimeoutMS: 10000,
            connectTimeoutMS: 10000,
        });
        clientPromise = client.connect().then(() => {
            const db = client.db(getDbName());
            bucket = new GridFSBucket(db, {
                bucketName: process.env.VIEW_ONCE_GRIDFS_BUCKET || "view_once_media",
            });
            filesCollection = db.collection(`${process.env.VIEW_ONCE_GRIDFS_BUCKET || "view_once_media"}.files`);
            return { client, db, GridFSBucket };
        }).catch((error) => {
            clientPromise = null;
            console.error(`[VIEW-ONCE] GridFS connection failed: ${error.message}`);
            return null;
        });
    }
    const store = await clientPromise;
    if (!store || !bucket || !filesCollection) return null;
    if (!cleanupTimer) {
        cleanupTimer = setInterval(() => cleanup().catch((error) => {
            console.warn(`[VIEW-ONCE] GridFS cleanup failed: ${error.message}`);
        }), 15 * 60 * 1000);
        cleanupTimer.unref?.();
    }
    return { bucket, filesCollection };
}

function safeMetadata(entry, id, expiresAt) {
    const media = entry?.media || {};
    return {
        messageId: String(id),
        botId: getBotId(),
        type: String(entry.type || ""),
        mimetype: media.mimetype || null,
        caption: typeof media.caption === "string" ? media.caption.slice(0, 4096) : "",
        ptt: Boolean(media.ptt),
        gifPlayback: Boolean(media.gifPlayback),
        fileName: typeof media.fileName === "string" ? media.fileName.slice(0, 512) : "file",
        storedAt: new Date(),
        expiresAt,
    };
}

async function deleteForId(store, id) {
    const docs = await store.filesCollection.find({
        "metadata.messageId": String(id),
        "metadata.botId": getBotId(),
    }).project({ _id: 1 }).toArray();
    for (const doc of docs) {
        try { await store.bucket.delete(doc._id); } catch (error) {
            if (error?.codeName !== "FileNotFound") throw error;
        }
    }
}

function finishUpload(stream, buffer) {
    return new Promise((resolve, reject) => {
        stream.once("finish", resolve);
        stream.once("error", reject);
        stream.end(buffer);
    });
}

async function save(id, entry) {
    if (!id || !entry?.buffer || !Buffer.isBuffer(entry.buffer) || entry.buffer.length > MAX_ITEM_BYTES) return false;
    const store = await getStore();
    if (!store) return false;
    const expiresAt = new Date(Date.now() + getTtlMs());
    await deleteForId(store, id);
    const name = `${getBotId()}-${String(id).replace(/[^a-zA-Z0-9_.-]/g, "_")}`;
    const upload = store.bucket.openUploadStream(name, {
        contentType: entry.media?.mimetype || "application/octet-stream",
        metadata: safeMetadata(entry, id, expiresAt),
    });
    await finishUpload(upload, entry.buffer);
    return true;
}

function readStream(stream) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        stream.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        stream.once("error", reject);
        stream.once("end", () => resolve(Buffer.concat(chunks)));
    });
}

async function load(id) {
    if (!id) return null;
    const store = await getStore();
    if (!store) return null;
    const messageId = String(id);
    const file = await store.filesCollection.findOne({
        "metadata.messageId": messageId,
        "metadata.botId": getBotId(),
    }, { sort: { uploadDate: -1 } });
    if (!file) return null;
    if (file.metadata?.expiresAt && new Date(file.metadata.expiresAt).getTime() <= Date.now()) {
        try { await store.bucket.delete(file._id); } catch (_) {}
        return null;
    }
    const buffer = await readStream(store.bucket.openDownloadStream(file._id));
    if (!buffer.length || buffer.length > MAX_ITEM_BYTES) return null;
    const metadata = file.metadata || {};
    return {
        buffer,
        type: metadata.type,
        media: {
            mimetype: metadata.mimetype || undefined,
            caption: metadata.caption || "",
            ptt: Boolean(metadata.ptt),
            gifPlayback: Boolean(metadata.gifPlayback),
            fileName: metadata.fileName || "file",
        },
        ts: Date.now(),
    };
}

async function cleanup() {
    const store = await getStore();
    if (!store) return 0;
    const expired = await store.filesCollection.find({
        "metadata.botId": getBotId(),
        "metadata.expiresAt": { $lte: new Date() },
    }).project({ _id: 1 }).toArray();
    for (const file of expired) {
        try { await store.bucket.delete(file._id); } catch (_) {}
    }
    return expired.length;
}

module.exports = { save, load, cleanup };
