const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { Readable } = require("node:stream");
const Module = require("module");

const files = [];
let nextId = 1;
const collection = {
    find(query) {
        const matches = files.filter((file) => Object.entries(query).every(([key, value]) => {
            if (key === "metadata.expiresAt") return file.metadata.expiresAt <= value.$lte;
            return key.split(".").reduce((v, part) => v?.[part], file) === value;
        }));
        return {
            project() { return this; },
            sort() { return this; },
            toArray: async () => matches,
        };
    },
    async findOne(query) {
        return files.filter((file) => file.metadata.messageId === query["metadata.messageId"]
            && file.metadata.botId === query["metadata.botId"])
            .sort((a, b) => b.uploadDate - a.uploadDate)[0] || null;
    },
};

class FakeBucket {
    openUploadStream(_name, options) {
        const stream = new EventEmitter();
        stream.end = (buffer) => {
            files.push({
                _id: nextId++,
                uploadDate: new Date(),
                metadata: options.metadata,
                data: Buffer.from(buffer),
            });
            process.nextTick(() => stream.emit("finish"));
        };
        return stream;
    }
    openDownloadStream(id) {
        const file = files.find((item) => item._id === id);
        return Readable.from([file.data]);
    }
    async delete(id) {
        const index = files.findIndex((item) => item._id === id);
        if (index >= 0) files.splice(index, 1);
    }
}

class FakeMongoClient {
    constructor() {}
    async connect() { return this; }
    db() { return { collection: () => collection }; }
}

const mongodbPath = require.resolve("mongodb");
require.cache[mongodbPath] = { id: mongodbPath, filename: mongodbPath, loaded: true, exports: { MongoClient: FakeMongoClient, GridFSBucket: FakeBucket } };
process.env.MONGODB_URI = "mongodb://mock/gridfs-tests";
process.env.MONGODB_DB = "test";
process.env.BOT_ID = "gridfs-test-bot";
process.env.VIEW_ONCE_TTL_SECONDS = "3600";
const gridFs = require("../mayel/viewOnceGridFs");

 test("GridFS saves and restores received view-once bytes with safe send metadata", async () => {
    const saved = await gridFs.save("MSG-1", {
        buffer: Buffer.from("received-media"),
        type: "imageMessage",
        media: { mimetype: "image/jpeg", caption: "hello", mediaKey: Buffer.from("secret") },
    });
    assert.equal(saved, true);
    assert.equal(files.length, 1);
    assert.equal(files[0].metadata.messageId, "MSG-1");
    assert.equal(files[0].metadata.botId, "gridfs-test-bot");
    assert.equal(files[0].metadata.mediaKey, undefined);

    const loaded = await gridFs.load("MSG-1");
    assert.deepEqual(loaded.buffer, Buffer.from("received-media"));
    assert.equal(loaded.type, "imageMessage");
    assert.equal(loaded.media.mimetype, "image/jpeg");
    assert.equal(loaded.media.caption, "hello");
});

test("empty placeholders are not stored in GridFS", async () => {
    assert.equal(await gridFs.save("EMPTY", { type: "imageMessage", media: {} }), false);
    assert.equal(files.some((file) => file.metadata.messageId === "EMPTY"), false);
});

test("expired GridFS entries are ignored and cleaned up", async () => {
    files[0].metadata.expiresAt = new Date(Date.now() - 1000);
    assert.equal(await gridFs.load("MSG-1"), null);
    assert.equal(files.some((file) => file.metadata.messageId === "MSG-1"), false);
});
