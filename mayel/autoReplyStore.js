// Optional durable state for auto-reply cooldowns and per-user messages.
// Without MONGODB_URI, callers continue using their in-memory fallback.

const MAX_MESSAGE_LENGTH = 1000;
let collectionPromise = null;

function databaseUri() {
    return String(process.env.MONGODB_URI || "").trim();
}

function botId() {
    return String(
        process.env.BOT_ID
        || process.env.OWNER_NUMBER
        || process.env.SESSION_ID
        || "default",
    ).trim().replace(/[^a-zA-Z0-9_.:@-]/g, "_");
}

async function collection() {
    if (!databaseUri()) return null;
    if (!collectionPromise) {
        collectionPromise = (async () => {
            try {
                const { MongoClient } = require("mongodb");
                const client = new MongoClient(databaseUri(), {
                    serverSelectionTimeoutMS: 10000,
                    connectTimeoutMS: 10000,
                });
                await client.connect();
                const db = client.db(String(process.env.MONGODB_DB || "HAYWHYV5"));
                const coll = db.collection("auto_reply_users");
                await coll.createIndex({ botId: 1, jid: 1 }, { unique: true });
                return coll;
            } catch (error) {
                collectionPromise = null;
                console.warn(`[AUTO-REPLY] MongoDB store unavailable: ${error.message}`);
                return null;
            }
        })();
    }
    return collectionPromise;
}

async function getUser(jid) {
    if (!jid) return null;
    const coll = await collection();
    if (!coll) return null;
    try {
        return await coll.findOne({ botId: botId(), jid: String(jid) });
    } catch (error) {
        console.warn(`[AUTO-REPLY] Could not load ${jid}: ${error.message}`);
        return null;
    }
}

async function markReplied(jid, at = Date.now()) {
    if (!jid) return false;
    const coll = await collection();
    if (!coll) return false;
    try {
        const now = new Date(at);
        await coll.updateOne(
            { botId: botId(), jid: String(jid) },
            {
                $set: { lastRepliedAt: now, updatedAt: new Date() },
                $setOnInsert: { botId: botId(), jid: String(jid) },
            },
            { upsert: true },
        );
        return true;
    } catch (error) {
        console.warn(`[AUTO-REPLY] Could not save cooldown for ${jid}: ${error.message}`);
        return false;
    }
}

async function setUserMessage(jid, message) {
    const text = String(message || "").trim();
    if (!jid || !text || text.length > MAX_MESSAGE_LENGTH) return false;
    const coll = await collection();
    if (!coll) return false;
    try {
        await coll.updateOne(
            { botId: botId(), jid: String(jid) },
            {
                $set: { message: text, updatedAt: new Date() },
                $setOnInsert: { botId: botId(), jid: String(jid) },
            },
            { upsert: true },
        );
        return true;
    } catch (error) {
        console.warn(`[AUTO-REPLY] Could not save user message for ${jid}: ${error.message}`);
        return false;
    }
}

async function clearUserMessage(jid) {
    if (!jid) return false;
    const coll = await collection();
    if (!coll) return false;
    try {
        await coll.updateOne(
            { botId: botId(), jid: String(jid) },
            { $unset: { message: "" }, $set: { updatedAt: new Date() } },
        );
        return true;
    } catch (error) {
        console.warn(`[AUTO-REPLY] Could not clear user message for ${jid}: ${error.message}`);
        return false;
    }
}

module.exports = { getUser, markReplied, setUserMessage, clearUserMessage, MAX_MESSAGE_LENGTH };
