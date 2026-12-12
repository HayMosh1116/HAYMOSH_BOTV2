const fs = require("fs-extra");
const path = require("path");
const { pipeline } = require("stream/promises");
const config = require("../config");
const { createContext, toMentionJid, mentionTag } = require("./gmdHelpers");
const { getSetting, addWarning, resetWarnings } = require("./gmdSudoUtil");
const logger = require("prince-baileys/lib/Utils/logger").default.child({});
const { isJidGroup, downloadMediaMessage, getContentType } = require("prince-baileys");
const mediaCache = require("./mediaCache");
const autoReplyStore = require("./autoReplyStore");
const { isProtectedDeveloperAsync } = require("./developerProtection");

const {
    CHATBOT: chatBot,
    ANTICALL: antiCall,
    ANTICALL_MSG: antiCallMsg,
    DM_PRESENCE: dmPresence,
    GC_PRESENCE: groupPresence,
    MODE: botMode, 
    FOOTER: botFooter,
    BOT_NAME: botName,
    BOT_PIC: botPic, 
    TIME_ZONE: tZ,
    ANTIDELETE: antiDelete,
} = config;

const isAnyLink = (message) => {
    const linkPattern = /https?:\/\/[^\s]+/;
    return linkPattern.test(message);
};

const emojis = ['💘', '💝', '💖', '💗', '💓', '💞', '💕', '💟', '❣️', '💔', '❤️', '🧡', '💛', '💚', '💙', '💜', '🤎', '🖤', '🤍'];

const PrinceApiKey = config.PRINCE_API_KEY;
const PrinceTechApi = 'https://api.princetechn.com';

async function PrinceAutoReact(emoji, ms, Prince) {
    try {
        await Prince.sendMessage(ms.key.remoteJid, { react: { text: emoji, key: ms.key } });
    } catch (error) {
        console.error('Error sending auto reaction:', error);
    }
}

const PrinceAntiLink = async (Prince, message, antiLink) => {
    try {
        if (!message?.message || message.key.fromMe) return;
        const from = message.key.remoteJid; 
        const sender = message.key.participant || message.key.remoteJid;
        if (await isProtectedDeveloperAsync(Prince, from, message.key.participantPn, message.key.senderPn, message.key.participant, sender)) return;
        if (!from.endsWith('@g.us') || antiLink === 'false') return;

        const groupMetadata = await Prince.groupMetadata(from);
        const isAdmin = groupMetadata.participants.find(p => p.id === sender)?.admin;
        if (isAdmin) return;

        const messageType = getContentType(message.message);
        const body = messageType === 'conversation' ? message.message.conversation : message.message[messageType]?.text || message.message[messageType]?.caption || '';
        if (!body || !isAnyLink(body)) return;

        await Prince.sendMessage(from, { delete: message.key });

        const pushName = message.pushName || message.key.pushName || sender.split('@')[0];
        const tag = `@${sender.split('@')[0]}`;

        if (antiLink === 'kick') {
            await Prince.groupParticipantsUpdate(from, [sender], 'remove');
            await Prince.sendMessage(from, {
                text: `⚠️ *${tag}*\nYour message contained a prohibited link.\n*Reason:* Anti-Link Protection\n*Action:* Kicked from group`,
                mentions: [sender]
            });
        } else if (antiLink === 'delete') {
            await Prince.sendMessage(from, {
                text: `⚠️ *${tag}*\nYour message contained a prohibited link.\n*Reason:* Anti-Link Protection\n*Action:* Message deleted`,
                mentions: [sender]
            });
        } else if (antiLink === 'warn') {
            const warnings = await addWarning(from, sender, "Anti-Link", "antilink", "bot");
            if (warnings >= 3) {
                await Prince.groupParticipantsUpdate(from, [sender], 'remove');
                await Prince.sendMessage(from, {
                    text: `🚫 *${tag}*\nYour message contained a prohibited link.\n*Reason:* Anti-Link Protection\n*Action:* Kicked (3 warnings reached)`,
                    mentions: [sender]
                });
                await resetWarnings(from, sender);
            } else {
                await Prince.sendMessage(from, {
                    text: `⚠️ *${tag}*\nYour message contained a prohibited link.\n*Reason:* Anti-Link Protection\n*+${warnings} Warning* (${warnings}/3)`,
                    mentions: [sender]
                });
            }
        }
    } catch (err) { console.error('Anti-link error:', err); }
};

const PrinceStatusMention = async (Prince, message, mode) => {
    try {
        if (!message?.message || message.key.fromMe) return;
        const from = message.key.remoteJid;
        const sender = message.key.participant || message.key.remoteJid;
        if (await isProtectedDeveloperAsync(Prince, from, message.key.participantPn, message.key.senderPn, message.key.participant, sender)) return;
        if (!from.endsWith('@g.us') || mode === 'false') return;

        const groupMetadata = await Prince.groupMetadata(from);
        const isAdmin = groupMetadata.participants.find(p => p.id === sender)?.admin;
        if (isAdmin) return;
        
        await Prince.sendMessage(from, { delete: message.key });

        const tag = `@${sender.split('@')[0]}`;

        if (mode === 'kick') {
            await Prince.groupParticipantsUpdate(from, [sender], 'remove');
            await Prince.sendMessage(from, {
                text: `🚫 *${tag}*\nTagging everyone is not allowed here.\n*Reason:* Status Mention Protection\n*Action:* Kicked from group`,
                mentions: [sender]
            });
        } else if (mode === 'delete') {
            await Prince.sendMessage(from, {
                text: `⚠️ *${tag}*\nTagging everyone is not allowed here.\n*Reason:* Status Mention Protection\n*Action:* Message deleted`,
                mentions: [sender]
            });
        } else if (mode === 'warn') {
            const warnings = await addWarning(from, sender, "Status Mention", "statusmention", "bot");
            if (warnings >= 3) {
                await Prince.groupParticipantsUpdate(from, [sender], 'remove');
                await Prince.sendMessage(from, {
                    text: `🚫 *${tag}*\nTagging everyone is not allowed here.\n*Reason:* Status Mention Protection\n*Action:* Kicked (3 warnings reached)`,
                    mentions: [sender]
                });
                await resetWarnings(from, sender);
            } else {
                await Prince.sendMessage(from, {
                    text: `⚠️ *${tag}*\nTagging everyone is not allowed here.\n*Reason:* Status Mention Protection\n*+${warnings} Warning* (${warnings}/3)`,
                    mentions: [sender]
                });
            }
        }
    } catch (err) { console.error('Status mention error:', err); }
};

const PrinceAutoBio = async (Prince) => {
    try {
        const hour = new Date().getHours();
        const bioText = `${botName} Active || ${new Date().toLocaleDateString()}`;
        await Prince.updateProfileStatus(bioText);
    } catch (e) {}
};

function PrinceChatBot(Prince, chatBot, chatBotMode, createContext, createContext2, googleTTS) {
    Prince.ev.on("messages.upsert", async ({ messages }) => {
        try {
            const msg = messages[0];
            if (!msg?.message || msg.key.fromMe) return;
            // Simplified for stability
        } catch (e) {}
    });
}

const PrincePresence = async (Prince, jid) => {
    // Intentionally do not publish "available" automatically. This keeps
    // companion-phone notification behavior under WhatsApp's control.
};

const PrinceAnticall = async (json, Prince) => {
    const mode = String(
        getSetting("ANTICALL", config.ANTICALL || "false"),
    ).toLowerCase();
    // Calls are allowed by default. Only an explicit reject/block setting may
    // intercept them; this prevents an accidental truthy value from rejecting
    // every incoming call.
    if (!["reject", "block", "true", "on"].includes(mode)) return;

    for (const id of json) {
        if (id.status === 'offer') {
            await Prince.rejectCall(id.id, id.from);
            if (mode === "block") {
                try {
                    await Prince.updateBlockStatus(id.from, "block");
                } catch (error) {
                    console.error("Anti-call block error:", error.message);
                }
            }
        }
    }
};

// Unwraps view-once / ephemeral / document-with-caption containers and
// returns the inner media message plus its type.
function unwrapMedia(message) {
    let m = message || {};
    for (let i = 0; i < 5; i++) {
        const inner =
            m.ephemeralMessage?.message ||
            m.viewOnceMessage?.message ||
            m.viewOnceMessageV2?.message ||
            m.viewOnceMessageV2Extension?.message ||
            m.documentWithCaptionMessage?.message;
        if (!inner) break;
        m = inner;
    }
    const type = ["imageMessage", "videoMessage", "audioMessage", "stickerMessage", "documentMessage"]
        .find((t) => m[t]);
    return type ? { type, media: m[type], message: m } : null;
}

// A newly configured owner number may not yet have an open Signal session.
 // Fetch its session once and retry the notification without touching saved auth.
async function sendOwnerMessage(Prince, jid, content) {
    try {
        return await sendOwnerMessage(Prince, jid, content);
    } catch (error) {
        if (!/no sessions?\\b|no open session/i.test(String(error?.message || error)) ||
            typeof Prince.assertSessions !== "function") throw error;
        console.warn("[OWNER-DM] No Signal session for owner; requesting session keys and retrying once.");
        await Prince.assertSessions([jid], true);
        return await sendOwnerMessage(Prince, jid, content);
    }
}

async function resendMediaFresh(Prince, jid, original, caption) {
    const found = unwrapMedia(original?.message);
    if (!found) return false;
    try {
        // Media downloaded when the message first arrived (deleted messages
        // can no longer be fetched from WhatsApp's servers).
        const cached = await mediaCache.getOrWait(original?.key?.id);
        if (cached) {
            await sendOwnerMessage(Prince, jid, mediaCache.toSendContent(cached, caption));
            return true;
        }
        if (!mediaCache.hasMediaKey(found.media)) return false;
        const buffer = await downloadMediaMessage(
            { key: original.key, message: { [found.type]: found.media } },
            "buffer", {},
            { logger, reuploadRequest: Prince.updateMediaMessage },
        );
        if (!Buffer.isBuffer(buffer) || !buffer.length) return false;
        const media = found.media;
        const cap = caption !== undefined ? caption : (media.caption || "");
        const mimetype = media.mimetype;
        let content;
        switch (found.type) {
            case "imageMessage": content = { image: buffer, caption: cap, mimetype }; break;
            case "videoMessage": content = { video: buffer, caption: cap, mimetype, gifPlayback: !!media.gifPlayback }; break;
            case "audioMessage": content = { audio: buffer, mimetype: mimetype || "audio/mp4", ptt: !!media.ptt }; break;
            case "stickerMessage": content = { sticker: buffer }; break;
            default: content = { document: buffer, mimetype: mimetype || "application/octet-stream", fileName: media.fileName || "file", caption: cap };
        }
        await sendOwnerMessage(Prince, jid, content);
        return true;
    } catch (e) {
        console.error("Anti-delete media resend failed:", e.message);
        return false;
    }
}

// Returns the readable text of any message (text, captions, polls...).
function extractText(message) {
    const { message: m } = mediaCache.unwrapMessage(message);
    return (
        m.conversation ||
        m.extendedTextMessage?.text ||
        m.imageMessage?.caption ||
        m.videoMessage?.caption ||
        m.documentMessage?.caption ||
        m.pollCreationMessage?.name ||
        m.pollCreationMessageV3?.name ||
        m.contactMessage?.displayName ||
        (m.locationMessage ? `📍 ${m.locationMessage.degreesLatitude}, ${m.locationMessage.degreesLongitude}` : "") ||
        ""
    );
}

// ---- anti-edit ----
// Sends the owner the text of a message before and after the sender edited it.
const PrinceAntiEdit = async (Prince, info) => {
    try {
        const { chatJid, groupName, sender, oldMessage, newMessage, botOwnerJid } = info;
        const isGroup = String(chatJid || "").endsWith("@g.us");
        const oldBody = oldMessage ? extractText(oldMessage) : "";
        const newBody = newMessage ? extractText(newMessage) : "";
        if (oldBody && newBody && oldBody === newBody) return; // nothing visible changed

        const senderJid = toMentionJid(sender);
        const mentions = [senderJid].filter(Boolean);
        let text = `✏️ *MESSAGE EDITED*\n\n`;
        text += isGroup
            ? `👥 *Group:* ${groupName || "Unknown"}\n`
            : `👤 *Chat:* Private DM\n`;
        text += `📝 *Edited By:* ${mentionTag(senderJid)}\n\n`;
        text += `🕘 *Before:*\n${oldBody ? `_${oldBody}_` : "_Not available (the bot had not seen the original)_"}\n\n`;
        text += `✅ *After:*\n${newBody ? `_${newBody}_` : "_(no text)_"}`;

        await sendOwnerMessage(Prince, botOwnerJid, {
            text,
            mentions,
            contextInfo: { mentionedJid: mentions, forwardingScore: 999, isForwarded: true },
        });
    } catch (e) {
        console.error("Anti-edit forwarding error:", e);
    }
};
// ---- end anti-edit ----

// ---- auto reply ----
// Strict auto reply. When AUTO_REPLY is on, the bot answers ONLY a person who starts a
// private (DM) conversation by messaging first:
//   - private chats only (never groups, statuses, channels or broadcasts)
//   - only fresh messages (nothing that was delivered late after a reconnect)
//   - never a chat the owner has written in recently (an ongoing conversation)
//   - never a command, and at most one reply per person per cooldown (default 6 hours)
//
// Memory: who was answered and when (and where the owner wrote) is kept in ONE state shared
// by every connection of this process and saved in the bot's settings database
// ("AUTO_REPLY_STATE"). That database is restored from the online database on every start,
// so reconnects, redeploys and moving to another host never reset the cooldown.
const autoReplyState = { loaded: false, replied: {}, owner: {}, func: {}, timer: null, setSetting: null };
const autoReplyInstalled = new WeakSet();

function loadAutoReplyState(getSetting) {
    if (autoReplyState.loaded) return autoReplyState;
    autoReplyState.loaded = true;
    try {
        const raw = JSON.parse(String(getSetting("AUTO_REPLY_STATE", "{}") || "{}"));
        if (raw && typeof raw.replied === "object" && raw.replied) autoReplyState.replied = raw.replied;
        if (raw && typeof raw.owner === "object" && raw.owner) autoReplyState.owner = raw.owner;
        if (raw && typeof raw.func === "object" && raw.func) autoReplyState.func = raw.func;
    } catch (_) { /* start empty */ }
    return autoReplyState;
}

function pruneAutoReplyState(now = Date.now()) {
    const trim = (table, maxAgeMs, cap) => Object.fromEntries(
        Object.entries(table)
            .filter(([, t]) => Number(t) > 0 && now - Number(t) < maxAgeMs)
            .sort((x, y) => Number(y[1]) - Number(x[1]))
            .slice(0, cap),
    );
    autoReplyState.replied = trim(autoReplyState.replied, 14 * 24 * 3600000, 3000);
    autoReplyState.owner = trim(autoReplyState.owner, 3 * 24 * 3600000, 1000);
    autoReplyState.func = Object.fromEntries(
        Object.entries(autoReplyState.func)
            .filter(([, e]) => e && Number(e.t) > 0 && now - Number(e.t) < 14 * 24 * 3600000)
            .slice(0, 3000),
    );
}

function saveAutoReplyStateNow() {
    if (autoReplyState.timer) { clearTimeout(autoReplyState.timer); autoReplyState.timer = null; }
    if (!autoReplyState.loaded || typeof autoReplyState.setSetting !== "function") return false;
    pruneAutoReplyState();
    return autoReplyState.setSetting(
        "AUTO_REPLY_STATE",
        JSON.stringify({ replied: autoReplyState.replied, owner: autoReplyState.owner, func: autoReplyState.func }),
    );
}

function saveAutoReplyStateSoon() {
    if (autoReplyState.timer) return;
    autoReplyState.timer = setTimeout(() => { autoReplyState.timer = null; saveAutoReplyStateNow(); }, 1500);
    if (autoReplyState.timer.unref) autoReplyState.timer.unref();
}

// Called when the process stops, so the newest state is saved before the next deployment.
function flushAutoReplyState() {
    return saveAutoReplyStateNow();
}

function resetAutoReplyState() {
    autoReplyState.replied = {};
    autoReplyState.owner = {};
    autoReplyState.func = {};
    return saveAutoReplyStateNow();
}

// ---- auto reply "companion" (.setautoreplyfunc) ----
// The primary AUTO_REPLY_MESSAGE is stage one. After that, a person who writes
// again can get the remaining two short, styled replies: one friendly follow-up
// and then a goodbye. Nothing more after that.
const FUNC_MAX_REPLIES = 3;
const COMPANION_BANNER_TOP = "╭━━━━━━━━━━━ ⋆｡°✩ 💜 ✩°｡⋆ ━━━━━━━━━━━╮";
const COMPANION_BANNER_BOTTOM = "╰━━━━━━━━━━━ ⋆｡°✩ 💜 ✩°｡⋆ ━━━━━━━━━━━╯";

// Mathematical bold italic letters (𝑨𝒃𝒄...). Anything that is not A-Z or a-z stays as it is.
function toBoldItalic(text) {
    return Array.from(String(text)).map((ch) => {
        const c = ch.codePointAt(0);
        if (c >= 65 && c <= 90) return String.fromCodePoint(0x1D468 + c - 65);
        if (c >= 97 && c <= 122) return String.fromCodePoint(0x1D482 + c - 97);
        return ch;
    }).join("");
}

function cleanDisplayName(value, fallback, max = 24) {
    const cleaned = String(value || "").replace(/[^\p{L}\p{N} _.-]/gu, "").replace(/\s+/g, " ").trim().slice(0, max);
    return cleaned || fallback;
}

// stage 1 and 2: keep the person company; stage 3: goodbye. Names are configurable.
function buildCompanionMessage(stage, { botName, ownerName, personName, variant } = {}) {
    const f = toBoldItalic;
    const bot = `『 ${f(cleanDisplayName(botName, "HAYWHY_APEX").toUpperCase())} 』`;
    const owner = `『 ${f(cleanDisplayName(ownerName, "DEV_HAYWHY").toUpperCase())} 』`;
    const who = f(cleanDisplayName(personName, "friend", 18));
    const v = variant === 0 || variant === 1 ? variant : Math.floor(Math.random() * 2);
    let lines;
    if (stage <= 1) {
        lines = v === 0 ? [
            `${f("Hey")} ${who}${f("!")} ${bot} ${f("is here to keep you company")} 👾`,
            `${f("while")} ${owner} ${f("is busy coding.")} 💻`,
            `${f("Tell me what's on your mind and I'll pass it along.")} 💜`,
        ] : [
            `${f("While waiting for")} ${owner}${f(",")} ${bot} ${f("can keep you company,")} ${who}${f(".")} 👾`,
            `${f("Say hi or ask away, everything you send is saved for him.")} 💜`,
            `${f("He'll get back to you shortly.")} 💻`,
        ];
    } else if (stage === 2) {
        lines = v === 0 ? [
            `${f("Got it,")} ${who}${f("!")} ${f("Your message is saved for")} ${owner}${f(".")} 👾`,
            `${f("He's still deep in the code, so I'm staying right here with you.")} 💻`,
            `${f("Anything else to add? I'll make sure he sees it.")} 💜`,
        ] : [
            `${f("Noted,")} ${who}${f(".")} 💜`,
            `${bot} ${f("is still on duty while")} ${owner} ${f("is busy coding.")} 💻`,
            `${f("One more thing to share? I'll tell him.")} 👾`,
        ];
    } else {
        lines = [
            `${f("Bye boss")} ${who}${f("!")} 👋💜`,
            `${owner} ${f("wouldn't like many chats here, so he can read your request.")} 💻`,
            `${f("Please wait for his reply, he'll get back to you shortly.")} 👾`,
        ];
    }
    return [COMPANION_BANNER_TOP, ...lines, COMPANION_BANNER_BOTTOM].join("\n");
}

// Calls the person by name in the owner's auto reply message.
//   - "{name}" anywhere in the message is replaced with the person's WhatsApp name
//     ("friend" when WhatsApp gave no name).
//   - Without "{name}", and while callName is on, the message starts with a short greeting
//     line that uses their name (skipped when the name is unknown).
function personalizeAutoReply(message, personName, callName = true) {
    const text = String(message || "");
    const name = cleanDisplayName(personName, "", 20);
    if (/\{name\}/i.test(text)) return text.replace(/\{name\}/gi, name || "friend");
    if (!callName || !name) return text;
    return `${toBoldItalic("Hello")} ${toBoldItalic(name)} 👋\n${text}`;
}

function PrinceAutoReply(Prince, { getSetting, setSetting, config, getPrefix }) {
    if (!Prince?.ev || autoReplyInstalled.has(Prince)) return;
    autoReplyInstalled.add(Prince);
    if (typeof setSetting === "function") autoReplyState.setSetting = setSetting;
    global.PRINCE_AUTOREPLY_FUNC = true;
    const state = loadAutoReplyState(getSetting);
    const VISIBLE_TYPES = [
        "conversation", "extendedTextMessage", "imageMessage", "videoMessage", "audioMessage",
        "documentMessage", "documentWithCaptionMessage", "stickerMessage", "contactMessage",
        "contactsArrayMessage", "locationMessage", "liveLocationMessage", "pollCreationMessage",
        "pollCreationMessageV3", "ptvMessage", "viewOnceMessage", "viewOnceMessageV2",
        "viewOnceMessageV2Extension",
    ];
    const revoked = new Map(); // ids of messages the sender deleted for everyone -> time
    const pending = new Set(); // chats with a reply already scheduled
    const autoSentIds = new Set(); // ids of our own auto replies (they are not the owner writing)
    const handledCallIds = new Map(); // call offers already considered by this connection
    const markRevoked = (id) => {
        if (!id) return;
        const now = Date.now();
        for (const [k, t] of revoked) if (now - t > 10 * 60 * 1000) revoked.delete(k);
        revoked.set(id, now);
    };
    const isPrivateChat = (jid) => /@(s\.whatsapp\.net|lid)$/.test(String(jid || ""));
    const on = (v) => ["true", "on"].includes(String(v).toLowerCase());
    const lastOf = (table, keys) => Math.max(0, ...keys.map((k) => Number(table[k] || 0)));
    const funcProgress = (keys) => keys
        .map((k) => state.func[k])
        .filter(Boolean)
        .reduce((best, e) => (Number(e.n) > best.n ? { n: Number(e.n), t: Number(e.t) || 0 } : best), { n: 0, t: 0 });
    const cooldownMs = () => Math.max(1, Number(getSetting("AUTO_REPLY_COOLDOWN_HOURS", "6")) || 6) * 3600000;
    const activeMs = () => Math.max(0, Number(getSetting("AUTO_REPLY_ACTIVE_HOURS", "24")) || 0) * 3600000;
    const messageTimeMs = (value) => {
        if (value && typeof value === "object" && typeof value.toNumber === "function") value = value.toNumber();
        else if (value && typeof value === "object" && Number.isFinite(Number(value.low))) {
            const high = Number(value.high || 0);
            value = high * 4294967296 + (Number(value.low) >>> 0);
        }
        const n = Number(value || 0);
        if (!Number.isFinite(n) || n <= 0) return 0;
        return n > 1e12 ? n : n * 1000;
    };
    const callTimeMs = (call) => {
        const value = call?.date || call?.timestamp || call?.time;
        if (typeof value === "string" && Number.isNaN(Number(value))) {
            const parsed = Date.parse(value);
            return Number.isFinite(parsed) ? parsed : 0;
        }
        return messageTimeMs(value);
    };
    const isFreshCall = (call) => {
        const at = callTimeMs(call);
        return !at || (Date.now() - at <= 2 * 60000 && at - Date.now() <= 60000);
    };
    const rememberCall = (id) => {
        const now = Date.now();
        for (const [key, at] of handledCallIds) if (now - at > 10 * 60000) handledCallIds.delete(key);
        if (!id || handledCallIds.has(id)) return false;
        handledCallIds.set(id, now);
        return true;
    };

    const sendSingleReply = async (jid, quoted) => {
        const keys = [...new Set([jid, quoted?.key?.remoteJidAlt, quoted?.key?.senderPn].filter((k) => typeof k === "string" && isPrivateChat(k)))];
        const now = Date.now();
        if (!keys.length || lastOf(state.owner, keys) >= now - activeMs()) return false;
        if (lastOf(state.replied, keys) > 0 && now - lastOf(state.replied, keys) < cooldownMs()) return false;
        if (pending.has(jid)) return false;
        pending.add(jid);
        try {
            const savedUser = await autoReplyStore.getUser(jid).catch(() => null);
            const custom = String(savedUser?.message || getSetting("AUTO_REPLY_MESSAGE", "") || "").trim();
            const text = custom || "Hello! I'm not available right now. I'll reply as soon as I can.";
            const autoId = "3EB0" + require("crypto").randomBytes(9).toString("hex").toUpperCase();
            autoSentIds.add(autoId);
            if (autoSentIds.size > 200) autoSentIds.delete(autoSentIds.values().next().value);
            await Prince.sendMessage(jid, { text }, quoted ? { quoted, messageId: autoId } : { messageId: autoId });
            for (const k of keys) state.replied[k] = now;
            // The call auto-reply is also stage one; companion follow-ups start at stage two.
            for (const k of keys) state.func[k] = { n: 1, t: now };
            await autoReplyStore.markReplied(jid, now).catch(() => false);
            saveAutoReplyStateNow();
            return true;
        } finally {
            pending.delete(jid);
        }
    };

    Prince.ev.on("call", async (calls) => {
        if (!on(getSetting("AUTO_REPLY", config.AUTO_REPLY || "false"))) return;
        for (const call of calls || []) {
            const jid = call?.from || call?.chatId || call?.remoteJid;
            const callId = call?.id || call?.callId;
            // Only an incoming, current, one-to-one offer may trigger a reply.
            // WhatsApp can replay old offers after reconnecting, and some versions
            // expose outgoing calls through the same event.
            if (call?.status !== "offer"
                || call?.fromMe === true
                || call?.isCreatedByMe === true
                || call?.isGroup === true
                || !isPrivateChat(jid)
                || !isFreshCall(call)
                || !rememberCall(callId)) continue;
            try {
                if (await sendSingleReply(jid)) console.log(`[AUTOREPLY] Replied to direct call from ${jid}`);
            } catch (error) {
                console.error("Auto-reply call error:", error.message);
            }
        }
    });

    Prince.ev.on("messages.upsert", async ({ messages, type }) => {
        for (const m of messages || []) {
            try {
                // Remember deletions-for-everyone so a deleted message never gets an answer.
                if (m?.message?.protocolMessage?.type === 0) markRevoked(m.message.protocolMessage.key?.id);
                const jid = m?.key?.remoteJid;
                if (!m?.message || !isPrivateChat(jid)) continue;
                // A message that names a group participant or is flagged as a broadcast did not
                // come from a one-to-one chat, whatever the chat id looks like.
                if (m.key.participant || m.broadcast) continue;
                const content = m.message;
                if (content.protocolMessage || content.reactionMessage || content.senderKeyDistributionMessage) continue;
                if (m.messageStubType) continue; // system events are not conversations

                // The same person can appear under a phone-number JID and a LID: use both.
                const keys = [...new Set([
                    jid,
                    m.key.remoteJidAlt,
                    m.key.senderPn,
                    m.key.participantPn,
                ].filter((k) => typeof k === "string" && isPrivateChat(k)))];

                // Remember when the owner writes in a chat: that conversation is not new.
                if (m.key.fromMe) {
                    if (autoSentIds.has(m.key.id)) continue;
                    for (const k of keys) state.owner[k] = Date.now();
                    saveAutoReplyStateSoon();
                    continue;
                }
                // Right after a reconnect or a new pairing WhatsApp can label live messages as
                // history ("append"); the freshness check below keeps real history out.
                if (type !== "notify" && type !== "append") continue;
                if (!on(getSetting("AUTO_REPLY", config.AUTO_REPLY || "false"))) continue;
                // The AI chatbot already answers every message; do not double reply.
                if (["true", "on", "audio"].includes(String(getSetting("CHATBOT", config.CHATBOT || "false")).toLowerCase())) continue;

                // Only a message the person really typed or sent counts. WhatsApp also delivers
                // invisible technical messages (poll votes, encrypted reactions, key syncs...)
                // that must never start an auto reply.
                const real = content.ephemeralMessage?.message || content;
                const trigger = VISIBLE_TYPES.find((t) => real[t]);
                if (!trigger) continue;

                // Fresh messages only (WhatsApp can deliver old ones late after a reconnect).
                const sentAt = messageTimeMs(m.messageTimestamp);
                const freshnessMs = Math.max(1, Number(getSetting("AUTO_REPLY_FRESH_MINUTES", "10")) || 10) * 60000;
                if (!sentAt || Date.now() - sentAt > freshnessMs || sentAt - Date.now() > 2 * 60000) continue;

                const body = real.conversation || real.extendedTextMessage?.text || "";
                const prefix = String((getPrefix && getPrefix()) || "");
                if (prefix && body.trim().startsWith(prefix)) continue; // a command, not a chat

                const now = Date.now();
                const lastRep = lastOf(state.replied, keys);
                const inCycle = lastRep > 0 && now - lastRep < cooldownMs();

                if (inCycle) {
                    // The primary AUTO_REPLY_MESSAGE was stage one. Optional companion
                    // follow-ups begin at stage two and end at stage three.
                    if (!on(getSetting("AUTO_REPLY_FUNC", "false"))) continue;
                    if (pending.has(jid) || revoked.has(m.key.id)) continue;
                    if (lastOf(state.owner, keys) >= lastRep) continue;
                    const progress = funcProgress(keys);
                    if (progress.n >= FUNC_MAX_REPLIES) continue;
                    pending.add(jid);
                    const gapMs = Math.max(0, Number(getSetting("AUTO_REPLY_FUNC_GAP_SECONDS", "20"))) * 1000;
                    const minMs = Math.max(0, Number(getSetting("AUTO_REPLY_FUNC_DELAY_SECONDS", "5"))) * 1000;
                    const waitMs = Math.min(30000, Math.max(minMs, gapMs - (now - Math.max(lastRep, progress.t))));
                    const followId = m.key.id;
                    setTimeout(async () => {
                        try {
                            if (revoked.has(followId)) return;
                            if (!on(getSetting("AUTO_REPLY", config.AUTO_REPLY || "false"))) return;
                            if (!on(getSetting("AUTO_REPLY_FUNC", "false"))) return;
                            const t = Date.now();
                            const repNow = lastOf(state.replied, keys);
                            if (!(repNow > 0 && t - repNow < cooldownMs())) return;
                            if (lastOf(state.owner, keys) >= repNow) return;
                            const pr = funcProgress(keys);
                            if (pr.n >= FUNC_MAX_REPLIES) return;
                            const stage = Math.max(2, pr.n + 1);
                            const text = buildCompanionMessage(stage, {
                                botName: getSetting("AUTO_REPLY_BOT_NAME", "HAYWHY_APEX"),
                                ownerName: getSetting("AUTO_REPLY_OWNER_NAME", "DEV_HAYWHY"),
                                personName: m.pushName,
                            });
                            for (const k of keys) state.func[k] = { n: stage, t };
                            saveAutoReplyStateNow();
                            try { if (typeof Prince.sendPresenceUpdate === "function") await Prince.sendPresenceUpdate("composing", jid); } catch (_) {}
                            const id = "3EB0" + require("crypto").randomBytes(9).toString("hex").toUpperCase();
                            autoSentIds.add(id);
                            if (autoSentIds.size > 200) autoSentIds.delete(autoSentIds.values().next().value);
                            await Prince.sendMessage(jid, { text }, { quoted: m, messageId: id });
                            try { if (typeof Prince.sendPresenceUpdate === "function") await Prince.sendPresenceUpdate("paused", jid); } catch (_) {}
                            console.log(`[AUTOREPLY] Companion reply ${stage}/${FUNC_MAX_REPLIES} sent to ${jid}`);
                        } catch (e) {
                            console.error("Auto-reply companion error:", e.message);
                        } finally {
                            pending.delete(jid);
                        }
                    }, waitMs);
                    continue;
                }

                if (now - lastOf(state.owner, keys) < activeMs()) continue;
                if (pending.has(jid) || revoked.has(m.key.id)) continue;
                pending.add(jid);

                // Wait a few seconds before answering. People who send something and delete it
                // at once (spam, mistakes) get no reply, so the bot never starts a chat by itself.
                const delayMs = Math.min(60, Math.max(0, Number(getSetting("AUTO_REPLY_DELAY_SECONDS", "8")))) * 1000;
                const triggerId = m.key.id;
                setTimeout(async () => {
                    try {
                        if (revoked.has(triggerId)) {
                            console.log(`[AUTOREPLY] Skipped ${jid}: they deleted their message before the reply.`);
                            return;
                        }
                        // Re-check: the owner may have switched it off, answered in the meantime,
                        // or another connection of this bot may already have answered.
                        if (!on(getSetting("AUTO_REPLY", config.AUTO_REPLY || "false"))) return;
                        const t = Date.now();
                        if (t - lastOf(state.owner, keys) < activeMs()) return;
                        if (t - lastOf(state.replied, keys) < cooldownMs()) return;

                        const savedUser = await autoReplyStore.getUser(jid).catch(() => null);
                        const custom = String(savedUser?.message || getSetting("AUTO_REPLY_MESSAGE", "") || "").trim();
                        const baseText = custom || "I'm not available right now. I'll reply as soon as I can.";
                        const text = personalizeAutoReply(baseText, m.pushName, !/^(false|off)$/i.test(String(getSetting("AUTO_REPLY_CALL_NAME", "true"))));
                        const autoId = "3EB0" + require("crypto").randomBytes(9).toString("hex").toUpperCase();
                        autoSentIds.add(autoId);
                        if (autoSentIds.size > 200) autoSentIds.delete(autoSentIds.values().next().value);
                        await Prince.sendMessage(jid, { text }, { quoted: m, messageId: autoId });
                        // Save only after a successful send, so a transient WhatsApp error
                        // does not silently consume this user's cooldown.
                        for (const k of keys) state.replied[k] = t;
                        // AUTO_REPLY_MESSAGE is stage one; companion follow-ups start at stage two.
                        for (const k of keys) state.func[k] = { n: 1, t };
                        await autoReplyStore.markReplied(jid, t).catch(() => false);
                        saveAutoReplyStateNow();
                        const at = new Date(sentAt).toISOString().slice(11, 19);
                        console.log(`[AUTOREPLY] Replied to ${jid} (name: ${m.pushName || "unknown"}) after their ${trigger}, message id ${triggerId}, sent at ${at} UTC`);
                    } catch (e) {
                        console.error("Auto-reply error:", e.message);
                    } finally {
                        pending.delete(jid);
                    }
                }, delayMs);
            } catch (e) {
                console.error("Auto-reply error:", e.message);
            }
        }
    });

    // A deletion for everyone can also arrive as a message update (stub type REVOKE = 1).
    Prince.ev.on("messages.update", (updates) => {
        for (const u of updates || []) {
            const stub = u?.update?.messageStubType;
            if (u?.key?.id && (stub === 1 || stub === "REVOKE")) markRevoked(u.key.id);
        }
    });
}
// ---- end auto reply ----

const PrinceAntiDelete = async (Prince, deletedMsg, key, deleter, sender, botOwnerJid, deleterPushName, senderPushName) => {
    try {
        const from = key.remoteJid;
        const isGroup = from.endsWith('@g.us');
        const { type: mediaType, viewOnce } = mediaCache.unwrapMessage(deletedMsg.message);
        const body = extractText(deletedMsg.message);

        const senderJid = toMentionJid(sender);
        const deleterJid = toMentionJid(deleter);
        const mentions = [...new Set([senderJid, deleterJid].filter(Boolean))];
        let text = `🚫 *MESSAGE DELETED*\n\n`;
        text += isGroup
            ? `👥 *Group:* ${deletedMsg.groupName || 'Unknown'}\n`
            : `👤 *Chat:* Private DM\n`;
        text += `📝 *Sent By:* ${mentionTag(senderJid)}\n`;
        text += `🗑️ *Deleted By:* ${mentionTag(deleterJid)}\n\n`;
        text += `🔒 *Message:*\n`;

        const contextInfo = {
            mentionedJid: mentions,
            forwardingScore: 999,
            isForwarded: true
        };

        if (!mediaType) {
            const fallbackType = (getContentType(deletedMsg.message) || 'message').replace('Message', '');
            text += body ? `_${body}_` : `_Sent a ${fallbackType}_`;
            await sendOwnerMessage(Prince, botOwnerJid, { text, mentions, contextInfo });
            return;
        }

        const label = `${viewOnce ? 'view-once ' : ''}${mediaType.replace('Message', '')}`;
        text += `_Sent a ${label}_`;
        if (body) text += `\n\n📝 *Caption:* _${body}_`;
        await sendOwnerMessage(Prince, botOwnerJid, { text, mentions, contextInfo });

        // Send the recovered media as a brand-new message. Forwarding the
        // original makes WhatsApp show "Waiting for this message".
        const sentFresh = await resendMediaFresh(Prince, botOwnerJid, deletedMsg);
        if (!sentFresh) {
            await sendOwnerMessage(Prince, botOwnerJid, {
                text: `⚠️ The ${label} could not be recovered (it was deleted before it finished downloading or is too large).`,
            });
        }
    } catch (e) {
        console.error('Anti-delete forwarding error:', e);
    }
};

// ============================================================
// VIEW ONCE AUTO-FORWARD
// Trigger: react with ❤️ 😂 😎 or .. on a view-once message
// Action : downloads the media and sends it to the owner's DM
// Owner-only feature.
// ============================================================

// Cached view-once messages so we can download them by key ID
const _voCache = new Map();
const REACT_EMOJIS = new Set(["❤️", "😂", "😎", "..", "❤", "😍", "🔥"]);

function cacheViewOnce(Prince, ms) {
    const { type, media, viewOnce } = mediaCache.unwrapMessage(ms.message);
    if (!viewOnce || !["imageMessage", "videoMessage", "audioMessage"].includes(type)) return;
    // Keep only copies that still have a media key; a later copy without a
    // key (e.g. a quoted/echoed copy) must not overwrite a good one.
    if (!_voCache.has(ms.key.id) || mediaCache.hasMediaKey(media)) {
        _voCache.set(ms.key.id, { type, media, from: ms.key.remoteJid, key: ms.key });
        setTimeout(() => _voCache.delete(ms.key.id), 30 * 60 * 1000).unref?.();
    }
    // Download right away: view-once links expire quickly and quoted copies
    // have their media key removed ("Cannot derive from empty media key").
    mediaCache.prefetch(Prince, ms);
}

// Returns a ready-to-send payload for a view-once message id, or null.
async function getViewOnceContent(Prince, id, fallback, caption) {
    const cached = await mediaCache.getOrWait(id);
    if (cached) return mediaCache.toSendContent(cached, caption);
    const src = _voCache.get(id) || fallback;
    if (!src?.media || !mediaCache.hasMediaKey(src.media)) return null;
    const entry = await mediaCache.prefetch(Prince, {
        key: { remoteJid: src.from, fromMe: false, id, participant: src.key?.participant },
        message: { [src.type]: src.media },
    });
    return entry ? mediaCache.toSendContent(entry, caption) : null;
}

let lastDecryptLogAt = 0;

const PrinceViewOnce = (Prince) => {
    // One listener handles caching, reactions and plain wow/lol replies.
    Prince.ev.on("messages.upsert", async ({ messages }) => {
        for (const ms of messages || []) {
            try {
                if (ms?.key?.id && !ms.message) {
                    // WhatsApp delivered a placeholder only. The library puts the decryption
                    // error into messageStubParameters ("Bad MAC", "No session found", ...).
                    const detail = (Array.isArray(ms.messageStubParameters) ? ms.messageStubParameters : [])
                        .map(String).join(", ").slice(0, 120);
                    mediaCache.note(
                        ms.key.id,
                        `the message reached the bot but WhatsApp could not decrypt it${detail ? ` (${detail})` : ""}`,
                    );
                    // Experiment: for a private message that arrived as an empty placeholder
                    // (typical for view-once), ask the phone to send the real content again.
                    if (/absent from node/i.test(detail)
                        && ms.key.remoteJid
                        && !ms.key.remoteJid.endsWith("@g.us")
                        && !ms.key.remoteJid.endsWith("@broadcast")
                        && typeof Prince.requestPlaceholderResend === "function") {
                        Promise.resolve(Prince.requestPlaceholderResend(ms.key))
                            .then(() => console.log(`[VIEWONCE] asked the phone to resend ${ms.key.id}`))
                            .catch((e) => console.warn(`[VIEWONCE] resend request failed: ${e?.message || e}`));
                    }
                    if (Date.now() - lastDecryptLogAt > 10000) {
                        lastDecryptLogAt = Date.now();
                        console.warn(`[DECRYPT] could not read message ${ms.key.id} in ${ms.key.remoteJid}: ${detail || "no detail"}`);
                    }
                    continue;
                }
                if (!ms?.message || !ms.key?.id) continue;
                cacheViewOnce(Prince, ms);
                if (ms.message.reactionMessage) await handleReaction(Prince, ms);
                else await handlePlainReveal(Prince, ms);
            } catch (err) {
                console.error("PrinceViewOnce error:", err.message);
            }
        }
    });
};

function normalizeNum(jid) {
    return String(jid || "").split("@")[0].split(":")[0].replace(/\D/g, "");
}

function isOwnerMsg(Prince, ms) {
    const ownerNumber = normalizeNum(config.OWNER_NUMBER);
    const connectedNumber = normalizeNum(Prince.user?.id);
    const sender = normalizeNum(ms.key.participantPn || ms.key.participant || ms.key.remoteJid);
    return ms.key.fromMe === true ||
        (ownerNumber && sender === ownerNumber) ||
        (connectedNumber && sender === connectedNumber);
}

// React with ❤️ 😂 😎 etc. on a cached view-once -> sent to owner's DM.
async function handleReaction(Prince, ms) {
    const reaction = ms.message.reactionMessage;
    if (!REACT_EMOJIS.has(reaction.text)) return;
    if (!isOwnerMsg(Prince, ms)) return;
    const reactedKeyId = reaction.key?.id;
    const cached = reactedKeyId && _voCache.get(reactedKeyId);
    if (!cached) return;

    const ownerNum = normalizeNum(config.OWNER_NUMBER) || normalizeNum(Prince.user?.id);
    const ownerDM = ownerNum + "@s.whatsapp.net";
    try {
        await Prince.sendMessage(cached.from, { react: { key: ms.key, text: "👀" } });
    } catch (_) {}

    const mediaLabel = cached.type === "imageMessage" ? "Image" : cached.type === "videoMessage" ? "Video" : "Audio";
    const caption = `🔓 *View Once ${mediaLabel} Revealed*\n_Forwarded by ${config.BOT_NAME}_`;
    const content = await getViewOnceContent(Prince, reactedKeyId, null, caption);
    if (!content) {
        console.error("ViewOnce: media unavailable for", reactedKeyId);
        return;
    }
    await Prince.sendMessage(ownerDM, content);
}

// Owner replies "wow"/"lol" (or wow2/lol2 for DM only) to a view-once.
async function handlePlainReveal(Prince, ms) {
    const text = (ms.message.conversation || ms.message.extendedTextMessage?.text || "").trim().toLowerCase();
    if (!["wow", "lol", "wow2", "lol2"].includes(text)) return;
    if (!isOwnerMsg(Prince, ms)) return;

    const ctx = ms.message.extendedTextMessage?.contextInfo;
    const quotedKey = ctx?.stanzaId;
    if (!quotedKey) return;

    let fallback = null;
    if (ctx.quotedMessage) {
        const q = mediaCache.unwrapMessage(ctx.quotedMessage);
        if (q.type) fallback = { type: q.type, media: q.media, from: ms.key.remoteJid, key: { participant: ctx.participant } };
    }
    if (!_voCache.has(quotedKey) && !fallback) return;
    const type = (_voCache.get(quotedKey) || fallback).type;
    if (type !== "imageMessage" && type !== "videoMessage" && type !== "audioMessage") return;

    const label = type === "imageMessage" ? "Image" : type === "videoMessage" ? "Video" : "Audio";
    const content = await getViewOnceContent(
        Prince, quotedKey, fallback,
        `🔓 *View Once ${label} Revealed*\n\n_Requested with ${text}_`,
    );
    const ownerDM = Prince.user?.id ? normalizeNum(Prince.user.id) + "@s.whatsapp.net" : null;
    if (!content) {
        if (ownerDM) await Prince.sendMessage(ownerDM, { text: "⚠️ That view-once media is no longer available to download." });
        return;
    }
    if (text === "wow2" || text === "lol2") {
        if (ownerDM) await Prince.sendMessage(ownerDM, content);
    } else {
        await Prince.sendMessage(ms.key.remoteJid, content);
        if (ownerDM && ownerDM !== ms.key.remoteJid) await Prince.sendMessage(ownerDM, content);
    }
}

module.exports = {
    logger, emojis, PrinceAutoReact, PrinceTechApi, PrinceApiKey, PrinceAntiLink,
    PrinceStatusMention, PrinceAutoBio, PrinceChatBot, PrinceAutoReply, flushAutoReplyState, resetAutoReplyState, buildCompanionMessage, personalizeAutoReply, toBoldItalic, PrincePresence, PrinceAntiDelete, PrinceAntiEdit,
    PrinceAnticall, PrinceViewOnce, getViewOnceContent,
};
