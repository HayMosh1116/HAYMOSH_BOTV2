const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const persistedUsers = new Map();
const autoReplyStore = {
    async getUser(jid) { return persistedUsers.get(jid) || null; },
    async markReplied(jid, at) {
        const current = persistedUsers.get(jid) || {};
        persistedUsers.set(jid, { ...current, lastRepliedAt: new Date(at) });
        return true;
    },
};

const source = fs.readFileSync(require.resolve("../mayel/gmdFunctions2"), "utf8");
const start = source.indexOf("const autoReplyState = {");
const end = source.indexOf("\n// ---- end auto reply ----", start);
assert.ok(start >= 0 && end > start, "auto reply implementation must exist");
const { PrinceAutoReply, buildCompanionMessage } = vm.runInNewContext(
    `${source.slice(start, end)}\n({ PrinceAutoReply, buildCompanionMessage });`,
    { console, global: {}, require, autoReplyStore, setTimeout, clearTimeout, Date, Math, Number, String, Object, Array, Set, Map, JSON },
);

const wait = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms));

function createBot(settings = {}) {
    const handlers = new Map();
    const sent = [];
    const Prince = {
        ev: {
            on(event, handler) { handlers.set(event, [...(handlers.get(event) || []), handler]); },
            async emit(event, payload) {
                await Promise.all((handlers.get(event) || []).map((h) => h(payload)));
                await wait(5);
            },
        },
        async sendMessage(jid, content, options) { sent.push({ jid, content, options }); },
    };
    const all = { AUTO_REPLY: "on", AUTO_REPLY_DELAY_SECONDS: "0", AUTO_REPLY_ACTIVE_HOURS: "0", ...settings };
    PrinceAutoReply(Prince, { getSetting: (key, fallback) => all[key] ?? fallback, setSetting: () => true, config: { AUTO_REPLY: "false", CHATBOT: "false" }, getPrefix: () => "." });
    return { Prince, sent, handlers };
}

const message = (id, jid, body, extra = {}) => ({
    key: { id, remoteJid: jid, fromMe: false },
    message: { conversation: body },
    messageTimestamp: Math.floor(Date.now() / 1000),
    ...extra,
});

test("auto-reply answers private DMs only and skips commands", async () => {
    const bot = createBot({ AUTO_REPLY_MESSAGE: "Away" });
    await bot.Prince.ev.emit("messages.upsert", {
        type: "notify",
        messages: [
            message("dm-1", "101@s.whatsapp.net", "hello"),
            message("group-1", "123@g.us", "hello"),
            message("cmd-1", "202@s.whatsapp.net", ".menu"),
        ],
    });
    await wait();
    assert.equal(bot.sent.length, 1);
    assert.equal(bot.sent[0].jid, "101@s.whatsapp.net");
    assert.equal(bot.sent[0].content.text, "Away");
});

test("auto-reply never answers group messages or group-participant messages", async () => {
    const bot = createBot({ AUTO_REPLY_MESSAGE: "Away" });
    await bot.Prince.ev.emit("messages.upsert", {
        type: "notify",
        messages: [
            message("group-message", "123@g.us", "hello"),
            message("participant", "303@s.whatsapp.net", "hello", { key: { id: "participant", remoteJid: "303@s.whatsapp.net", fromMe: false, participant: "9@s.whatsapp.net" } }),
        ],
    });
    await wait();
    assert.equal(bot.sent.length, 0);
});

test("auto-reply does nothing when it is switched off", async () => {
    const bot = createBot({ AUTO_REPLY: "false" });
    await bot.Prince.ev.emit("messages.upsert", { type: "notify", messages: [message("off-1", "404@s.whatsapp.net", "hello")] });
    await wait();
    assert.equal(bot.sent.length, 0);
});

test("auto-reply ignores stale messages delivered late", async () => {
    const bot = createBot();
    const stale = message("stale-1", "505@s.whatsapp.net", "hello", { messageTimestamp: Math.floor(Date.now() / 1000) - 3600 });
    await bot.Prince.ev.emit("messages.upsert", { type: "notify", messages: [stale] });
    await wait();
    assert.equal(bot.sent.length, 0);
});

test("auto-reply answers a batch once and suppresses duplicate events and cooldown spam", async () => {
    const bot = createBot({ AUTO_REPLY_COOLDOWN_HOURS: "6" });
    const first = message("same-id", "606@s.whatsapp.net", "hello");
    await bot.Prince.ev.emit("messages.upsert", { type: "notify", messages: [first, first] });
    await wait();
    await bot.Prince.ev.emit("messages.upsert", { type: "notify", messages: [message("new-id", "606@s.whatsapp.net", "again")] });
    await wait();
    assert.equal(bot.sent.length, 1);
});

test("a message deleted before the reply is sent gets no answer", async () => {
    const bot = createBot({ AUTO_REPLY_DELAY_SECONDS: "0.05" });
    await bot.Prince.ev.emit("messages.upsert", { type: "notify", messages: [message("del-1", "707@s.whatsapp.net", "oops")] });
    await bot.Prince.ev.emit("messages.update", [{ key: { id: "del-1" }, update: { messageStubType: 1 } }]);
    await wait(200);
    assert.equal(bot.sent.length, 0);
});

test("the saved message is first, followed by companion stages two and three", async () => {
    const jid = "808@s.whatsapp.net";
    const bot = createBot({ AUTO_REPLY_FUNC: "on", AUTO_REPLY_FUNC_DELAY_SECONDS: "0", AUTO_REPLY_FUNC_GAP_SECONDS: "0" });
    await bot.Prince.ev.emit("messages.upsert", { type: "notify", messages: [message("c-1", jid, "hello")] });
    await wait();
    assert.equal(bot.sent.length, 1);
    await bot.Prince.ev.emit("messages.upsert", { type: "notify", messages: [message("c-2", jid, "are you there")] });
    await wait();
    assert.equal(bot.sent.length, 2);
    assert.notEqual(bot.sent[1].content.text, bot.sent[0].content.text);
    assert.match(bot.sent[1].content.text, /╭━━━━━━━━━━━/);
    await bot.Prince.ev.emit("messages.upsert", { type: "notify", messages: [message("c-3", jid, "one more thing")] });
    await wait();
    assert.equal(bot.sent.length, 3);
    assert.match(bot.sent[2].content.text, /👋/);
});

test("direct calls get one reply but group calls are ignored", async () => {
    const bot = createBot({ AUTO_REPLY_MESSAGE: "Away" });
    const now = Date.now();
    await bot.Prince.ev.emit("call", [
        { id: "dm-call", status: "offer", from: "909@s.whatsapp.net", date: now },
        { id: "dm-call", status: "offer", from: "909@s.whatsapp.net", date: now },
        { id: "outgoing-call", status: "offer", from: "808@s.whatsapp.net", fromMe: true, date: now },
        { id: "group-call", status: "offer", from: "123@g.us", date: now },
        { id: "stale-call", status: "offer", from: "707@s.whatsapp.net", date: now - 10 * 60 * 1000 },
    ]);
    assert.equal(bot.sent.length, 1);
    assert.equal(bot.sent[0].jid, "909@s.whatsapp.net");
});
