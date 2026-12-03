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
    async setUserMessage(jid, message) {
        persistedUsers.set(jid, { ...(persistedUsers.get(jid) || {}), message });
        return true;
    },
};

const source = fs.readFileSync(require.resolve("../mayel/gmdFunctions2"), "utf8");
const start = source.indexOf("const autoReplyInstalled = new WeakSet();");
const end = source.indexOf("\n// ---- end auto reply ----", start);
const PrinceAutoReply = vm.runInNewContext(`${source.slice(start, end)}\nPrinceAutoReply;`, {
    console,
    mediaCache: {
        getText(message) {
            return message?.conversation || message?.extendedTextMessage?.text || "";
        },
    },
    autoReplyStore,
});

function createBot(settings = {}) {
    const handlers = new Map();
    const sent = [];
    const Prince = {
        ev: {
            on(event, handler) {
                handlers.set(event, [...(handlers.get(event) || []), handler]);
            },
            async emit(event, payload) {
                await Promise.all((handlers.get(event) || []).map((handler) => handler(payload)));
            },
        },
        async sendMessage(jid, content, options) {
            sent.push({ jid, content, options });
        },
    };
    const getSetting = (key, fallback) => settings[key] ?? fallback;
    PrinceAutoReply(Prince, { getSetting, config: { AUTO_REPLY: "false", CHATBOT: "false" }, getPrefix: () => "." });
    return { Prince, sent, handlers };
}

const message = (id, jid, body, extra = {}) => ({
    key: { id, remoteJid: jid, fromMe: false },
    message: body === undefined ? { imageMessage: { mimetype: "image/jpeg" } } : { conversation: body },
    ...extra,
});

 test("auto-reply answers private DMs only and skips commands", async () => {
    const bot = createBot({ AUTO_REPLY: "on", AUTO_REPLY_MESSAGE: "Away" });
    await bot.Prince.ev.emit("messages.upsert", {
        type: "notify",
        messages: [
            message("dm-1", "101@s.whatsapp.net", "hello"),
            message("group-1", "123@g.us", "hello"),
            message("cmd-1", "202@s.whatsapp.net", ".menu"),
        ],
    });
    assert.equal(bot.sent.length, 1);
    assert.equal(bot.sent[0].jid, "101@s.whatsapp.net");
    assert.equal(bot.sent[0].content.text, "Away");
});

test("auto-reply never answers group messages or group calls", async () => {
    const bot = createBot({ AUTO_REPLY: "on", AUTO_REPLY_MESSAGE: "Away" });
    await bot.Prince.ev.emit("messages.upsert", {
        type: "notify",
        messages: [message("group-message", "123@g.us", "hello")],
    });
    await bot.Prince.ev.emit("call", [
        { id: "group-call", status: "offer", from: "123@g.us" },
    ]);
    assert.equal(bot.sent.length, 0);
});

test("auto-reply answers a direct DM call but not a group-originated call", async () => {
    const bot = createBot({ AUTO_REPLY: "on", AUTO_REPLY_MESSAGE: "Away" });
    await bot.Prince.ev.emit("call", [
        { id: "dm-call", status: "offer", from: "707@s.whatsapp.net" },
        { id: "group-call", status: "offer", from: "456@g.us" },
    ]);
    assert.equal(bot.sent.length, 1);
    assert.equal(bot.sent[0].jid, "707@s.whatsapp.net");
    assert.equal(bot.sent[0].content.text, "Away");
});

test("auto-reply processes a batch once and suppresses duplicate events and cooldown spam", async () => {
    const bot = createBot({ AUTO_REPLY: "true", AUTO_REPLY_COOLDOWN_HOURS: "6" });
    const first = message("same-id", "303@s.whatsapp.net", "hello");
    await bot.Prince.ev.emit("messages.upsert", { type: "notify", messages: [first, first] });
    await bot.Prince.ev.emit("messages.upsert", { type: "notify", messages: [message("new-id", "303@s.whatsapp.net", "again")] });
    assert.equal(bot.sent.length, 1);
});

test("a failed send does not permanently consume the sender cooldown", async () => {
    const bot = createBot({ AUTO_REPLY: "on" });
    let attempts = 0;
    bot.Prince.sendMessage = async (jid, content, options) => {
        attempts += 1;
        if (attempts === 1) throw new Error("temporary failure");
        bot.sent.push({ jid, content, options });
    };
    await bot.Prince.ev.emit("messages.upsert", { type: "notify", messages: [message("fail-1", "404@s.whatsapp.net", "hello")] });
    await bot.Prince.ev.emit("messages.upsert", { type: "notify", messages: [message("retry-1", "404@s.whatsapp.net", "hello again")] });
    assert.equal(attempts, 2);
    assert.equal(bot.sent.length, 1);
});

test("calling the installer twice on the same socket does not add a second listener", async () => {
    const bot = createBot({ AUTO_REPLY: "on" });
    const settings = { AUTO_REPLY: "on", CHATBOT: "false" };
    PrinceAutoReply(bot.Prince, { getSetting: (key, fallback) => settings[key] ?? fallback, config: {}, getPrefix: () => "." });
    await bot.Prince.ev.emit("messages.upsert", { type: "notify", messages: [message("one", "505@s.whatsapp.net", "hello")] });
    assert.equal(bot.sent.length, 1);
});

test("a persisted per-user message overrides the global message", async () => {
    await autoReplyStore.setUserMessage("606@s.whatsapp.net", "VIP message");
    const bot = createBot({ AUTO_REPLY: "on", AUTO_REPLY_MESSAGE: "Global message" });
    await bot.Prince.ev.emit("messages.upsert", {
        type: "notify",
        messages: [message("user-message-1", "606@s.whatsapp.net", "hello")],
    });
    assert.equal(bot.sent[0].content.text, "VIP message");
});
