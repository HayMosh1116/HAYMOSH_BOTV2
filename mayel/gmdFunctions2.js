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

async function resendMediaFresh(Prince, jid, original, caption) {
    const found = unwrapMedia(original?.message);
    if (!found) return false;
    try {
        // Media downloaded when the message first arrived (deleted messages
        // can no longer be fetched from WhatsApp's servers).
        const cached = await mediaCache.getOrWait(original?.key?.id);
        if (cached) {
            await Prince.sendMessage(jid, mediaCache.toSendContent(cached, caption));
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
        await Prince.sendMessage(jid, content);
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

        await Prince.sendMessage(botOwnerJid, {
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
// When AUTO_REPLY is on, answers private messages with a fixed message,
// at most once per sender per cooldown (default 6 hours).
const autoReplyInstalled = new WeakSet();
const autoReplyLastReply = new Map(); // sender jid -> successful reply time
const autoReplyInFlight = new Set(); // sender jid -> currently sending
const autoReplyHandledMessages = new Map(); // message id -> timestamp
function PrinceAutoReply(Prince, { getSetting, config, getPrefix }) {
    if (!Prince?.ev?.on || autoReplyInstalled.has(Prince)) return;
    autoReplyInstalled.add(Prince);
    const MESSAGE_DEDUPE_MS = 10 * 60 * 1000;

    const on = (v) => ["true", "on"].includes(String(v).toLowerCase());
    const isPrivateChat = (jid) => jid && !jid.endsWith("@g.us")
        && !jid.endsWith("@broadcast") && !jid.endsWith("@newsletter")
        && jid !== "status@broadcast";
    const prune = (now) => {
        for (const [id, timestamp] of autoReplyHandledMessages) {
            if (now - timestamp > MESSAGE_DEDUPE_MS) autoReplyHandledMessages.delete(id);
            else break;
        }
        if (autoReplyHandledMessages.size > 2000) {
            const oldest = autoReplyHandledMessages.keys().next().value;
            if (oldest) autoReplyHandledMessages.delete(oldest);
        }
    };

    const sendAutoReply = async (jid, quoted, dedupeId) => {
        // Auto-reply is deliberately DM-only. Never reply to group members,
        // even when a group event or group-originated call contains a caller.
        if (!isPrivateChat(jid)) return false;
        if (!on(getSetting("AUTO_REPLY", config.AUTO_REPLY || "false"))) return false;
        if (["true", "on", "audio"].includes(String(getSetting("CHATBOT", config.CHATBOT || "false")).toLowerCase())) return false;

        const now = Date.now();
        prune(now);
        if (dedupeId && autoReplyHandledMessages.has(dedupeId)) return false;
        if (dedupeId) autoReplyHandledMessages.set(dedupeId, now);

        const stored = await autoReplyStore.getUser(jid);
        const hours = Math.max(1, Number(getSetting("AUTO_REPLY_COOLDOWN_HOURS", "6")) || 6);
        const storedLastReply = stored?.lastRepliedAt ? new Date(stored.lastRepliedAt).getTime() : 0;
        const lastReplyAt = Math.max(autoReplyLastReply.get(jid) || 0, storedLastReply || 0);
        if (now - lastReplyAt < hours * 3600000 || autoReplyInFlight.has(jid)) return false;

        const custom = String(stored?.message || getSetting("AUTO_REPLY_MESSAGE", "") || "").trim();
        const text = custom || "Hello! I'm not available right now. I'll reply as soon as I can.";
        autoReplyInFlight.add(jid);
        try {
            await Prince.sendMessage(jid, { text }, quoted ? { quoted } : undefined);
            const sentAt = Date.now();
            autoReplyLastReply.set(jid, sentAt);
            autoReplyStore.markReplied(jid, sentAt).catch((error) => {
                console.warn(`[AUTO-REPLY] Cooldown persistence failed: ${error.message}`);
            });
            return true;
        } finally {
            autoReplyInFlight.delete(jid);
        }
    };

    Prince.ev.on("messages.upsert", async ({ messages = [], type }) => {
        if (type !== "notify") return;
        for (const m of messages) {
            try {
                if (!m?.message || m.key?.fromMe) continue;
                const jid = m.key?.remoteJid;
                if (!isPrivateChat(jid)) continue;

                const content = m.message;
                if (content.protocolMessage || content.reactionMessage || content.senderKeyDistributionMessage) continue;
                const body = mediaCache.getText(content).trim();
                const prefix = String((getPrefix && getPrefix()) || "");
                if (prefix && body.startsWith(prefix)) continue; // a command, not a chat
                const messageId = m.key?.id;
                await sendAutoReply(jid, m, messageId);
            } catch (e) {
                console.error("Auto-reply error:", e.message);
            }
        }
    });

    Prince.ev.on("call", async (calls = []) => {
        for (const call of calls || []) {
            try {
                if (call?.status !== "offer") continue;
                const jid = call.from || call.chatId || call.remoteJid;
                // A call from a group must never trigger an auto-reply.
                if (!isPrivateChat(jid)) continue;
                await sendAutoReply(jid, null, `call:${call.id || `${jid}:${call.timestamp || Date.now()}`}`);
            } catch (e) {
                console.error("Auto-reply call error:", e.message);
            }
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
            await Prince.sendMessage(botOwnerJid, { text, mentions, contextInfo });
            return;
        }

        const label = `${viewOnce ? 'view-once ' : ''}${mediaType.replace('Message', '')}`;
        text += `_Sent a ${label}_`;
        if (body) text += `\n\n📝 *Caption:* _${body}_`;
        await Prince.sendMessage(botOwnerJid, { text, mentions, contextInfo });

        // Send the recovered media as a brand-new message. Forwarding the
        // original makes WhatsApp show "Waiting for this message".
        const sentFresh = await resendMediaFresh(Prince, botOwnerJid, deletedMsg);
        if (!sentFresh) {
            await Prince.sendMessage(botOwnerJid, {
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
    Prince.ev.on("messages.upsert", async ({ messages, type: upsertType }) => {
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
                    // Ask the primary phone to resend ciphertext placeholders. Include
                    // group messages too; their key must retain participant.
                    const needsResend = Number(ms.messageStubType) === 2
                        || /absent from node|bad mac|no session found|cannot decrypt/i.test(detail)
                        || (!detail && (upsertType === "notify" || !upsertType));
                    const jid = ms.key.remoteJid || "";
                    if (needsResend && jid && !jid.endsWith("@broadcast")
                        && !jid.endsWith("@newsletter") && jid !== "status@broadcast") {
                        const result = await mediaCache.requestPlaceholderResend(Prince, ms.key);
                        if (result.requested) console.log(`[VIEWONCE] phone resend request sent for ${ms.key.id}`);
                        else if (result.alreadyPending) console.log(`[VIEWONCE] phone resend already pending for ${ms.key.id}; waiting for the library's request`);
                        else if (result.error) console.warn(`[VIEWONCE] placeholder resend failed for ${ms.key.id}: ${result.error.message || result.error}`);
                        else console.warn(`[VIEWONCE] phone resend was not sent for ${ms.key.id}`);
                    }
                    if (Date.now() - lastDecryptLogAt > 10000) {
                        lastDecryptLogAt = Date.now();
                        console.warn(`[DECRYPT] could not read message ${ms.key.id} in ${ms.key.remoteJid}: ${detail || "no detail"}`);
                    }
                    continue;
                }
                if (!ms?.message || !ms.key?.id) continue;
                // A phone resend may arrive without the View Once wrapper. If this
                // stanza ID has an active placeholder-resend request, cache the
                // recovered image/video/audio anyway so .vv can pick it up.
                if (mediaCache.isResendPending(ms.key.id)) {
                    const recovered = mediaCache.unwrapMessage(ms.message);
                    if (["imageMessage", "videoMessage", "audioMessage"].includes(recovered.type)) {
                        await mediaCache.prefetch(Prince, ms);
                    }
                }
                cacheViewOnce(Prince, ms);
                if (mediaCache.unwrapMessage(ms.message).message?.reactionMessage) await handleReaction(Prince, ms);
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
    const reaction = mediaCache.unwrapMessage(ms.message).message.reactionMessage;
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
    const text = mediaCache.getText(ms.message).trim().toLowerCase();
    if (!["wow", "lol", "wow2", "lol2"].includes(text)) return;
    if (!isOwnerMsg(Prince, ms)) return;

    const ctx = mediaCache.getContextInfo(ms.message)
        || mediaCache.getContextInfo(ms.message?.extendedTextMessage?.contextInfo)
        || {};
    const quotedKey = ctx?.stanzaId || ctx?.messageId || ctx?.quotedMessage?.key?.id;
    if (!quotedKey) return;

    let fallback = null;
    if (ctx.quotedMessage) {
        const q = mediaCache.unwrapMessage(ctx.quotedMessage);
        if (q.type && q.viewOnce) fallback = { type: q.type, media: q.media, from: ms.key.remoteJid, key: { participant: ctx.participant } };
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
        if (ownerDM) await Prince.sendMessage(ownerDM, { text: mediaCache.VIEW_ONCE_UNAVAILABLE });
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
    PrinceStatusMention, PrinceAutoBio, PrinceChatBot, PrinceAutoReply, PrincePresence, PrinceAntiDelete, PrinceAntiEdit,
    PrinceAnticall, PrinceViewOnce, getViewOnceContent,
};
