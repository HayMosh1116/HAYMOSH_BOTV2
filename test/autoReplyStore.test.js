const test = require("node:test");
const assert = require("node:assert/strict");

const documents = new Map();
const collection = {
    async createIndex() { return "bot-user-index"; },
    async findOne(query) {
        return documents.get(`${query.botId}:${query.jid}`) || null;
    },
    async updateOne(query, update, options = {}) {
        const key = `${query.botId}:${query.jid}`;
        let document = documents.get(key);
        if (!document && options.upsert) {
            document = { ...(update.$setOnInsert || {}) };
        }
        if (!document) return { matchedCount: 0 };
        Object.assign(document, update.$set || {});
        for (const field of Object.keys(update.$unset || {})) delete document[field];
        documents.set(key, document);
        return { matchedCount: 1, upsertedCount: options.upsert ? 1 : 0 };
    },
};

class FakeMongoClient {
    constructor() {}
    async connect() { return this; }
    db() { return { collection: () => collection }; }
}

const mongodbPath = require.resolve("mongodb");
require.cache[mongodbPath] = {
    id: mongodbPath,
    filename: mongodbPath,
    loaded: true,
    exports: { MongoClient: FakeMongoClient },
};
process.env.MONGODB_URI = "mongodb://mock/auto-reply";
process.env.MONGODB_DB = "test";
process.env.BOT_ID = "auto-reply-test-bot";
const store = require("../mayel/autoReplyStore");

test("stores and loads a per-user message and cooldown timestamp", async () => {
    assert.equal(await store.setUserMessage("2348012345678@s.whatsapp.net", "Custom reply"), true);
    const at = Date.now();
    assert.equal(await store.markReplied("2348012345678@s.whatsapp.net", at), true);
    const user = await store.getUser("2348012345678@s.whatsapp.net");
    assert.equal(user.message, "Custom reply");
    assert.equal(new Date(user.lastRepliedAt).getTime(), at);
});

test("clears only the per-user message while retaining cooldown state", async () => {
    assert.equal(await store.clearUserMessage("2348012345678@s.whatsapp.net"), true);
    const user = await store.getUser("2348012345678@s.whatsapp.net");
    assert.equal(user.message, undefined);
    assert.ok(user.lastRepliedAt);
});
