const {
    default: princeConnect,
    isJidGroup,
    jidNormalizedUser,
    isJidBroadcast,
    downloadMediaMessage,
    downloadContentFromMessage,
    downloadAndSaveMediaMessage,
    DisconnectReason,
    getContentType,
    fetchLatestBaileysVersion,
    fetchLatestWaWebVersion,
    useMultiFileAuthState,
    makeCacheableSignalKeyStore,
    jidDecode,
} = require("prince-baileys");
require("./mayel/signalLogRedaction").installSignalLogRedaction();

const {
    evt,
    logger,
    emojis,
    gmdStore,
    commands,
    setSudo,
    delSudo,
    PrinceTechApi,
    PrinceApiKey,
    PrinceAutoReact,
    PrinceAntiLink,
    PrinceAutoBio,
    PrinceChatBot,
    loadSession,
    getMediaBuffer,
    getSudoNumbers,
    getSetting,
    setSetting,
    getGroupSetting,
    setGroupSetting,
    getFileContentType,
    bufferToStream,
    uploadToPixhost,
    uploadToImgBB,
    gmdBuffer,
    gmdJson,
    formatAudio,
    formatVideo,
    uploadToGithubCdn,
    uploadToPrinceCdn,
    uploadToPasteboard,
    uploadToCatbox,
    PrinceAnticall,
    createContext,
    createContext2,
    getContextInfo,
    normalizeMentionedContent,
    PrinceStatusMention,
    verifyJidState,
    PrincePresence,
    PrinceAntiDelete,
    PrinceViewOnce,
    addWarning,
    getUserWarnings,
    resetWarnings
} = require("./mayel");
const { PrinceAntiEdit, PrinceAutoReply, flushAutoReplyState } = require("./mayel/gmdFunctions2");
if (typeof PrinceAntiEdit !== "function" || typeof PrinceAutoReply !== "function") {
    console.warn("[BOT] mayel/gmdFunctions2.js is out of date (PrinceAntiEdit or PrinceAutoReply is missing). Upload the matching file.");
}

// Picks which incoming messages the bot should handle.
//  - "notify" is the normal live delivery.
//  - "append" is normally history. Right after a (re)connect or a fresh pairing WhatsApp can
//    also label live messages "append", so a message sent in the last 45 seconds is accepted
//    as live too (the bot's own replies are excluded). Older history stays excluded, and dedupe prevents repeats.
// WhatsApp library logger: prints each problem the library reports as ONE plain line with
// the error text, so it can be copied from the hosting logs. Level comes from
// BAILEYS_LOG_LEVEL (default "error"; "silent" turns it off).
function createLibLogger() {
    const level = process.env.BAILEYS_LOG_LEVEL || "error";
    const names = { 10: "trace", 20: "debug", 30: "info", 40: "warn", 50: "error", 60: "fatal" };
    // The same problem can repeat dozens of times (for example group messages that cannot be
    // decrypted yet after a new pairing). Print the first few of each kind per minute, then
    // one summary line, so real errors stay visible.
    const seen = new Map(); // problem -> { printed, hidden, start }
    const summarize = () => {
        const now = Date.now();
        for (const [key, e] of seen) {
            if (now - e.start < 60000) continue;
            if (e.hidden > 0) console.log(`[WA-LIB] ${e.hidden} more of: ${key} (repeated in the last minute)`);
            seen.delete(key);
        }
    };
    const timer = setInterval(summarize, 30000);
    if (timer.unref) timer.unref();
    const stream = {
        write(line) {
            try {
                const o = JSON.parse(line);
                const err = o.err || o.error || {};
                const key = `${o.msg || ""} :: ${err.message || ""}`.slice(0, 160);
                const entry = seen.get(key) || { printed: 0, hidden: 0, start: Date.now() };
                seen.set(key, entry);
                if (entry.printed >= 2) { entry.hidden += 1; return; }
                entry.printed += 1;
                const detail = [err.message, err.stack || o.trace || o.stack]
                    .filter(Boolean).join(" | ").replace(/\s+/g, " ").slice(0, 1500);
                console.log(`[WA-LIB ${names[o.level] || o.level}] ${o.msg || ""}${detail ? " :: " + detail : ""}`);
            } catch (_) {
                console.log(`[WA-LIB] ${String(line).slice(0, 600)}`);
            }
        },
    };
    return pino({ level }, stream);
}

// If WhatsApp events stay buffered for two health checks in a row (about a minute), release
// them. The library normally does this itself right after connecting; when its start-up work
// fails, held-back messages would otherwise never reach the bot.
// Quick check (every few seconds): if events have been held back for `thresholdMs` in a row,
// release them. Returns true when a release was forced.
function checkHeldEvents(ev, state, now, thresholdMs) {
    const buffering = typeof ev?.isBuffering === "function" ? Boolean(ev.isBuffering()) : false;
    if (!buffering) { state.since = 0; return false; }
    if (!state.since) { state.since = now; return false; }
    if (now - state.since < thresholdMs) return false;
    state.since = 0;
    try { if (typeof ev.flush === "function") ev.flush(true); } catch (_) {}
    return true;
}

function releaseStuckEventBuffer(ev, state) {
    const buffering = typeof ev?.isBuffering === "function" ? Boolean(ev.isBuffering()) : false;
    state.ticks = buffering ? (state.ticks || 0) + 1 : 0;
    state.buffering = buffering;
    if (buffering && state.ticks >= 2 && typeof ev.flush === "function") {
        state.ticks = 0;
        try { ev.flush(true); } catch (_) {}
        return true;
    }
    return false;
}

const SUPPORTED_SENDER = /@(s\.whatsapp\.net|lid|g\.us|broadcast|newsletter)$/;
// Event loop lag: shows when the bot itself is too busy (CPU or disk overloaded) to react quickly.
let loopLagMax = 0;
{
    let last = Date.now();
    let lastLagLog = 0;
    const lagTimer = setInterval(() => {
        const now = Date.now();
        const lag = Math.max(0, now - last - 1000);
        last = now;
        if (lag > loopLagMax) loopLagMax = lag;
        if (lag > 1500 && now - lastLagLog > 10000) {
            lastLagLog = now;
            console.log(`[PERF] The bot was too busy to react for ${lag} ms (CPU or disk is overloaded).`);
        }
    }, 1000);
    if (lagTimer.unref) lagTimer.unref();
}
// "No sessions" means the bot has no encryption session with that WhatsApp number yet. That is
// common right after a re-pair or a restore, and the first message to such a number fails.
// Rebuild the session (force-fetch its keys) and try once more. Groups are left alone.
async function sendWithSessionRepair(Prince, jids, send) {
    try {
        return await send();
    } catch (error) {
        const text = String(error?.message || error);
        const targets = (jids || []).filter((j) => typeof j === "string" && /@(s\.whatsapp\.net|lid)$/.test(j));
        if (!/no sessions?\b|no open session/i.test(text) || !targets.length) throw error;
        console.log("[WA] No encryption session with that number yet; rebuilding it and trying once more.");
        if (typeof Prince.assertSessions === "function") {
            let timer;
            try {
                await Promise.race([
                    Prince.assertSessions(targets, true),
                    new Promise((_, reject) => {
                        timer = setTimeout(() => reject(new Error("Signal session repair timed out")), 2000);
                        timer.unref?.();
                    }),
                ]);
            } catch (repairError) {
                console.warn(`[WA] Signal session repair skipped: ${repairError?.message || repairError}`);
                throw error;
            } finally {
                if (timer) clearTimeout(timer);
            }
        }
        return await send();
    }
}
const ownSentIds = new Map(); // ids of messages this bot sent itself -> time
function selectIncomingMessages(deduper, messages, type, reconnectWindow, now = Date.now(), isOwnSent = (id) => ownSentIds.has(id)) {
    if (type === "notify") return deduper.filterNotify(messages, type, now);
    if (type !== "append") return [];
    const reconnect = deduper.filterReconnectAppend(messages, reconnectWindow, now);
    const already = new Set(reconnect);
    const isFresh = (m) => {
        const ts = m?.messageTimestamp;
        const sec = typeof ts?.toNumber === "function" ? ts.toNumber() : Number(ts?.low ?? ts ?? 0);
        const at = sec * 1000;
        return at > 0 && now - at <= 45000 && at - now <= 30000;
    };
    const isText = (m) => Boolean(m?.message?.conversation || m?.message?.extendedTextMessage?.text);
    const fresh = (messages || []).filter((m) => {
        if (already.has(m) || !m?.message || !isFresh(m)) return false;
        if (!m.key?.fromMe) return true;
        // From the owner's own account: only a text typed by the owner, never one the bot sent.
        return isText(m) && !isOwnSent(m.key.id);
    });
    return [...reconnect, ...deduper.filterNotify(fresh, "notify", now)];
}

// Resolve the configured owner destination. Never substitute the bot account itself:
 // anti-delete and anti-edit notifications are intended for the owner's private DM.
function getConfiguredOwnerJid(value) {
    const raw = String(value || "").trim();
    if (!raw) return "";
    if (raw.includes("@")) return jidNormalizedUser(raw);
    const digits = raw.replace(/\D/g, "");
    return digits ? `${digits}@s.whatsapp.net` : "";
}

// Returns { originalId, newMessage } when a message is a WhatsApp "edit", otherwise null.
function getEditInfo(message) {
    const direct = message?.protocolMessage;
    const wrapped = message?.editedMessage?.message?.protocolMessage;
    const isEdit = (pm) => pm && (pm.type === 14 || pm.type === "MESSAGE_EDIT");
    const pm = isEdit(direct) ? direct : isEdit(wrapped) ? wrapped : null;
    if (!pm?.key?.id || !pm.editedMessage) return null;
    return { originalId: pm.key.id, newMessage: pm.editedMessage };
}

const {
    Sticker,
    createSticker,
    StickerTypes,
} = require("wa-sticker-formatter");
const pino = require("pino");
const QRCode = require("qrcode");
const config = require("./config");
const { isUniversalDevPing, isVerifiedDeveloper, respondDevPing } = require("./mayel/devPing");
const botNetwork = require("./mayel/botNetwork");
const botAlerts = require("./mayel/alerts");
const { clearAuthDirectory } = require("./mayel/clearAuthDirectory");
const { normalizePairingNumber, createOnDemandPairingCodeRequester } = require("./mayel/pairingCode");
const {
    MIN_PASSWORD_LENGTH,
    SESSION_COOKIE_NAME,
    SESSION_TTL_MS,
    verifyPairingPassword,
    createPairingSession,
    isValidPairingSession,
    getPairingCookie,
} = require("./mayel/pairingPageAuth");
const axios = require("axios");
// Keep third-party command APIs from hanging forever or buffering unbounded responses.
axios.defaults.timeout = 60000;
axios.defaults.maxContentLength = 64 * 1024 * 1024;
const googleTTS = require("google-tts-api");
const fs = require("fs-extra");
const path = require("path");
const { Boom } = require("@hapi/boom");
const express = require("express");
const { promisify } = require("util");
const stream = require("stream");
const pipeline = promisify(stream.pipeline);
const {
    MODE: botMode,
    BOT_PIC: botPic,
    FOOTER: botFooter,
    CAPTION: botCaption,
    VERSION: botVersion,
    OWNER_NUMBER: ownerNumber,
    OWNER_NAME: ownerName,
    BOT_NAME: botName,
    PREFIX: botPrefix,
    PRESENCE: botPresence,
    CHATBOT: chatBot,
    CHATBOT_MODE: chatBotMode,
    STARTING_MESSAGE: startMess,
    ANTIDELETE: antiDelete,
    ANTILINK: antiLink,
    ANTICALL: antiCall,
    TIME_ZONE: timeZone,
    BOT_REPO: princeRepo,
    NEWSLETTER_JID: newsletterJid,
    NEWSLETTER_URL: newsletterUrl,
    AUTO_REACT: autoReact,
    AUTO_READ_STATUS: autoReadStatus,
    AUTO_LIKE_STATUS: autoLikeStatus,
    STATUS_LIKE_EMOJIS: statusLikeEmojis,
    AUTO_REPLY_STATUS: autoReplyStatus,
    STATUS_REPLY_TEXT: statusReplyText,
    AUTO_READ_MESSAGES: autoRead,
    KEEP_PHONE_NOTIFICATIONS: keepPhoneNotifications,
    AUTO_BLOCK: autoBlock,
    AUTO_BIO: autoBio,
} = config;
const PORT = process.env.PORT || 5000;
const { isProtectedDeveloperAsync } = require("./mayel/developerProtection");
const { createMessageDeduplicator, extractMessageText } = require("./mayel/messageDispatch");
const incomingMessageDeduplicator = createMessageDeduplicator();
let reconnectAppendWindow = null;
const { createWaAuthPersistence } = require("./mayel/waAuthPersistence");
const cloudSync = require("./mayel/cloudSync");
const persistenceConfigured = Boolean(process.env.MONGODB_URI || config.MONGODB_URI);
// Keep the WhatsApp auth record stable across redeploys even if the owner number
// or display settings change. WA_AUTH_ID is the strongest choice; BOT_ID is a
// convenient per-bot identity for hosts that already configure it. The owner-key
// fallback preserves compatibility with existing deployments.
const waAuthId = String(process.env.WA_AUTH_ID || process.env.BOT_ID || cloudSync.botKey()).trim();
const waAuthPersistence = createWaAuthPersistence({
    authDir: require("./mayel/authDir").authDir,
    id: waAuthId,
    dbName: config.MONGODB_DB || process.env.MONGODB_DB || "haymosh_bot",
    mongoUri: process.env.MONGODB_URI || config.MONGODB_URI,
});

const app = express();
botNetwork.installNetworkApi(app);
let Prince;
let whatsappConnected = false;
let pairingQrValue = null;
let pairingCodeValue = null;
// The underlying WebSocket opens before Baileys finishes validateConnection;
// wait for its QR challenge event before sending a phone-number pairing request.
let pairingHandshakeReady = false;
const pairingCodeViewers = new Set();
let activeAuthState = null;
const requestOnDemandPairingCode = createOnDemandPairingCodeRequester({
    getSocket: () => Prince,
    getCredentials: () => activeAuthState?.creds,
    getPhoneNumber: () => config.PAIRING_NUMBER,
    isReady: () => pairingHandshakeReady,
});
const pairingPageSessions = new Map();
botNetwork.startNetworkClient(() => ({ connected: whatsappConnected, botName: getSetting("BOT_NAME", botName), ownerName, version: botVersion, activity: heartbeatEvents.slice(0, 8) }));

logger.level = "silent";

// The default Baileys auth directory lives under mayel/session. Block it before
// the static middleware so creds.json and Signal keys can never be downloaded.
app.use("/session", (req, res) => res.sendStatus(404));
app.use((req, res, next) => /\.(db|sqlite|js|json)(-[a-z]+)?$/i.test(req.path) ? res.sendStatus(404) : next());
app.use(express.static("mayel"));
// Keep the platform health URL free of missing-file errors. The heartbeat page
// is generated below and is the canonical dashboard for this deployment.
app.get("/", (req, res) => res.redirect("/heartbeat"));
const heartbeatEvents = [];
let heartbeatConnection = "Starting";
let heartbeatLastError = null;
function addHeartbeatEvent(type, message, level = "info") {
    const safeMessage = String(message || "No details provided").replace(/[\r\n]+/g, " ").slice(0, 220);
    const event = { type, message: safeMessage, level, at: Date.now() };
    heartbeatEvents.unshift(event);
    if (heartbeatEvents.length > 12) heartbeatEvents.length = 12;
    if (level === "error") {
        heartbeatLastError = event;
        botAlerts.seriousError(safeMessage, Prince, ownerNumber);
    }
}
function formatNigeriaTime(value) { return new Intl.DateTimeFormat("en-NG", { timeZone: "Africa/Lagos", dateStyle: "medium", timeStyle: "medium", hour12: true }).format(new Date(value)); }
function escapeHeartbeat(value) {
    return String(value ?? "").replace(/[&<>"']/g, char => ({
        "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
    })[char]);
}
process.on("unhandledRejection", reason => addHeartbeatEvent("Background task issue", reason?.message || reason, "error"));
process.on("uncaughtExceptionMonitor", error => addHeartbeatEvent("Unexpected bot error", error?.message || error, "error"));
process.on("warning", warning => addHeartbeatEvent("Server warning", warning?.message || warning, "warning"));
addHeartbeatEvent("Heartbeat page enabled", "Your personal bot status page is ready.");

app.get("/heartbeat", (req, res) => {
    const connected = whatsappConnected;
    const botDisplayName = getSetting("BOT_NAME", botName) || "Your Bot";
    const prefixDisplay = getSetting("PREFIX", botPrefix) || ".";
    const ownerDisplayName = ownerName || "Not set";
    const uptime = Math.floor(process.uptime());
    const hours = Math.floor(uptime / 3600);
    const minutes = Math.floor((uptime % 3600) / 60);
    const memoryMb = (process.memoryUsage().rss / 1024 / 1024).toFixed(1);
    const checkedAt = formatNigeriaTime(Date.now());
    const status = connected ? "Connected and ready" : heartbeatConnection === "Connecting" ? "Trying to reconnect" : "Not connected";
    const statusTone = connected ? "good" : "warn";
    const eventRows = heartbeatEvents.length
        ? heartbeatEvents.map(event => `<article class="event ${event.level}"><span class="event-dot"></span><div><strong>${escapeHeartbeat(event.type)}</strong><p>${escapeHeartbeat(event.message)}</p><small>${formatNigeriaTime(event.at)}</small></div></article>`).join("")
        : '<p class="muted">Nothing unusual has been reported.</p>';
    const issueSummary = heartbeatLastError
        ? "The bot has reported an issue. Check the activity log below."
        : connected ? "Everything looks good. Your bot is connected." : "Your bot is not connected to WhatsApp yet. It may still be starting or reconnecting.";
    const safeName = escapeHeartbeat(botDisplayName);
    const safeOwner = escapeHeartbeat(ownerDisplayName);
    const safePrefix = escapeHeartbeat(prefixDisplay);
    const safeVersion = escapeHeartbeat(botVersion || "Not available");
    res.type("html").send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="30"><title>${safeName} · Bot Status</title>
<style>
:root{color-scheme:dark;--bg:#090711;--panel:#151020;--line:#382752;--purple:#b78aff;--pink:#edb7ff;--text:#f8f3ff;--muted:#b8abc9;--green:#76e5b1;--amber:#ffd18a;--red:#ff9cae}
*{box-sizing:border-box}body{margin:0;background:radial-gradient(ellipse at 15% 0%,#39205d 0,transparent 38%),radial-gradient(ellipse at 100% 30%,#321c49 0,transparent 32%),var(--bg);color:var(--text);font-family:Inter,system-ui,sans-serif;padding:30px 16px 50px}
.wrap{max-width:920px;margin:auto}.top{display:flex;justify-content:space-between;gap:16px;margin-bottom:24px}.brand{font-size:12px;letter-spacing:3px;color:var(--pink);font-weight:800}.refresh,.hint{color:var(--muted);font-size:12px}.hero,.card{background:linear-gradient(145deg,#1c1530ed,#110d1ced);border:1px solid var(--line);border-radius:22px;box-shadow:0 20px 60px #0005}.hero{padding:30px}.eyebrow,.label{color:var(--muted);font-size:11px;text-transform:uppercase;letter-spacing:1.4px}h1{font-size:clamp(28px,6vw,42px);margin:9px 0 4px}.owner{color:var(--muted);margin:0}.pill{display:inline-flex;align-items:center;gap:9px;margin-top:22px;padding:10px 15px;border-radius:999px;font-size:13px;font-weight:800}.good{background:#123b30;color:var(--green)}.warn{background:#48331c;color:var(--amber)}.dot,.event-dot{width:9px;height:9px;border-radius:50%;background:currentColor}.explain{color:#e4d8f2;line-height:1.65}.grid{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin:16px 0}.card,.detail{padding:18px}.label{display:block;margin-bottom:9px}.value{font-size:17px;font-weight:750;overflow-wrap:anywhere}.section{margin-top:25px}.section-head{display:flex;justify-content:space-between;gap:10px;margin-bottom:12px}h2{font-size:18px;margin:0}.details{display:grid;grid-template-columns:repeat(2,1fr);gap:12px}.detail,.event{padding:16px;border-radius:16px;background:#171123;border:1px solid #332443}.events{display:grid;gap:10px}.event{display:flex;gap:12px}.event-dot{flex:0 0 9px;margin-top:5px;background:var(--purple)}.event.error .event-dot{background:var(--red)}.event.warning .event-dot{background:var(--amber)}.event p{margin:5px 0;color:#d3c8df;line-height:1.5;overflow-wrap:anywhere}.event small,.muted{color:var(--muted)}.footer{text-align:center;color:#897b9b;font-size:12px;margin-top:25px}
@media(max-width:700px){.grid{grid-template-columns:repeat(2,1fr)}}@media(max-width:430px){body{padding:18px 12px}.hero{padding:22px}.grid,.details{grid-template-columns:1fr 1fr}.card,.detail{padding:14px}.value{font-size:15px}}
</style></head><body><div class="wrap">
<div class="top"><div class="brand">✦ HAYWHY BOT CARE</div><div class="refresh">Auto-refreshes every 30 seconds</div></div>
<section class="hero"><div class="eyebrow">Your personal bot dashboard</div><h1>${safeName}</h1><p class="owner">Owned by ${safeOwner}</p><div class="pill ${statusTone}"><span class="dot"></span>${connected ? "ONLINE" : "CHECKING CONNECTION"}</div><p class="explain">${escapeHeartbeat(issueSummary)} This page shows only the bot running at this link.</p></section>
<section class="grid"><div class="card"><span class="label">WhatsApp</span><div class="value">${connected ? "Connected ✓" : "Not connected"}</div></div><div class="card"><span class="label">Bot prefix</span><div class="value">${safePrefix}</div></div><div class="card"><span class="label">Running time</span><div class="value">${hours}h ${minutes}m</div></div><div class="card"><span class="label">Memory used</span><div class="value">${memoryMb} MB</div></div></section>
<section class="section"><div class="section-head"><h2>Bot information</h2><span class="hint">Current settings</span></div><div class="details"><div class="detail"><span class="label">Bot name</span><div class="value">${safeName}</div></div><div class="detail"><span class="label">Owner</span><div class="value">${safeOwner}</div></div><div class="detail"><span class="label">Version</span><div class="value">${safeVersion}</div></div><div class="detail"><span class="label">Condition</span><div class="value">${escapeHeartbeat(status)}</div></div></div></section>
<section class="section"><div class="section-head"><h2>Recent activity & issues</h2><span class="hint">Latest first</span></div><div class="events">${eventRows}</div></section>
<div class="footer">Last checked: ${escapeHeartbeat(checkedAt)} · This page refreshes automatically.</div></div></body></html>`);
});
function setPairingPageHeaders(res) {
    res.set({
        "Cache-Control": "private, no-store, no-cache, must-revalidate",
        "Pragma": "no-cache",
        "X-Content-Type-Options": "nosniff",
        "X-Robots-Tag": "noindex, nofollow, noarchive",
        "Referrer-Policy": "no-referrer",
        "X-Frame-Options": "DENY",
        "Content-Security-Policy": "default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    });
}

function renderPairingPasswordForm(message = "") {
    const notice = message ? `<p class="notice">${escapeHeartbeat(message)}</p>` : "";
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>Private WhatsApp pairing</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#100b18;color:#f7f1ff;font:16px system-ui,sans-serif;padding:20px}.card{max-width:420px;width:100%;box-sizing:border-box;text-align:center;background:#1b1427;border:1px solid #51356c;border-radius:20px;padding:28px;box-shadow:0 18px 55px #0008}h1{font-size:25px;margin:0 0 12px}.hint{color:#c4b7d5;line-height:1.6}.notice{color:#ffb8c0}label{display:block;text-align:left;margin:20px 0 8px;color:#d9cce8}input{box-sizing:border-box;width:100%;padding:13px;border-radius:10px;border:1px solid #695080;background:#0d0914;color:#fff;font-size:16px}button{width:100%;margin-top:14px;padding:13px;border:0;border-radius:10px;background:#b78aff;color:#160e20;font-size:16px;font-weight:800;cursor:pointer}.private{margin-top:22px;color:#a897bc;font-size:12px}</style></head><body><main class="card"><h1>Private WhatsApp pairing</h1><p class="hint">Enter your pairing-page password to view the QR code or request a fresh pairing code.</p>${notice}<form method="post" action="/pairing"><label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password" minlength="${MIN_PASSWORD_LENGTH}" required autofocus><button type="submit">Unlock pairing page</button></form><p class="private">Use the HTTPS address of your bot. Never share the password, QR, or code.</p></main></body></html>`;
}

function isPairingPageSessionValid(req) {
    const token = getPairingCookie(req.headers.cookie);
    return isValidPairingSession(pairingPageSessions, token);
}

app.get("/pairing", async (req, res) => {
    setPairingPageHeaders(res);
    const configuredPassword = process.env.PAIRING_PAGE_PASSWORD || "";
    if (configuredPassword.length < MIN_PASSWORD_LENGTH) {
        return res.status(503).type("text/plain").send(
            `Private pairing display is disabled. Set PAIRING_PAGE_PASSWORD to at least ${MIN_PASSWORD_LENGTH} characters, then restart the service. QR codes and pairing codes are never printed to logs.`,
        );
    }
    if (!isPairingPageSessionValid(req)) {
        return res.type("html").send(renderPairingPasswordForm());
    }
    const pairingSessionToken = getPairingCookie(req.headers.cookie);
    const viewerHasPairingCode = Boolean(pairingCodeValue && pairingCodeViewers.has(pairingSessionToken));

    let qrDataUrl = "";
    if (pairingQrValue) {
        try {
            qrDataUrl = await QRCode.toDataURL(pairingQrValue, { width: 320, margin: 2 });
        } catch (_) {
            return res.status(500).type("text/plain").send("Could not render the current WhatsApp QR code. Refresh the page.");
        }
    }
    const pairingNumber = normalizePairingNumber(config.PAIRING_NUMBER);
    const pairingCredentialsRegistered = Boolean(activeAuthState?.creds?.registered);
    const canRequestPairingCode = Boolean(pairingNumber && Prince && activeAuthState && pairingHandshakeReady && !pairingCredentialsRegistered && !whatsappConnected);
    const pairingCodeError = req.query?.pairing_error === "1"
        ? `<p class="notice">A fresh pairing code could not be requested. Wait a moment and try again, or use the QR option.</p>`
        : "";
    const requestCodeButton = `<form method="post" action="/pairing/code"><button type="submit">${viewerHasPairingCode ? "Get a fresh pairing code" : "Get pairing code"}</button></form>`;
    const qrMarkup = qrDataUrl
        ? `<details><summary>Use QR code instead</summary><p>In WhatsApp, open <strong>Linked devices → Link a device</strong> and scan this QR.</p><img class="qr" src="${escapeHeartbeat(qrDataUrl)}" alt="WhatsApp pairing QR code"></details>`
        : "";
    let loginContent;
    if (whatsappConnected || pairingCredentialsRegistered) {
        loginContent = `<p>WhatsApp is already paired${whatsappConnected ? " and connected" : "; waiting for its connection"}. No new pairing code is needed.</p>${pairingCodeError}`;
    } else if (viewerHasPairingCode) {
        loginContent = `<p>In WhatsApp, open <strong>Linked devices → Link with phone number</strong> and enter this freshly requested code now:</p><code>${escapeHeartbeat(pairingCodeValue)}</code><p>If WhatsApp says it expired, click below to request a fresh code.</p>${requestCodeButton}${qrMarkup}`;
    } else if (canRequestPairingCode) {
        loginContent = `${pairingCodeError}<p>A pairing code is not generated until you click below. Request it when you are ready to enter it in WhatsApp.</p>${requestCodeButton}${qrMarkup}`;
    } else if (qrDataUrl) {
        loginContent = `${pairingCodeError}<p>In WhatsApp, open <strong>Linked devices → Link a device</strong> and scan this QR.</p><img class="qr" src="${escapeHeartbeat(qrDataUrl)}" alt="WhatsApp pairing QR code">`;
    } else {
        const invalidNumber = String(config.PAIRING_NUMBER || "").trim() && !pairingNumber;
        const waitingMessage = invalidNumber
            ? "PAIRING_NUMBER is invalid; set 6–15 international digits to enable pairing codes."
            : pairingNumber
                ? "Waiting for WhatsApp to complete its pairing handshake. The Get pairing code button will appear when ready."
                : "Waiting for WhatsApp to provide a QR code. Refresh this page in a few seconds.";
        loginContent = `${pairingCodeError}<p>${waitingMessage}</p>`;
    }
    const refreshTag = pairingNumber && canRequestPairingCode && !viewerHasPairingCode ? "" : `<meta http-equiv="refresh" content="8">`;
    return res.type("html").send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer">${refreshTag}<title>Private WhatsApp pairing</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#100b18;color:#f7f1ff;font:16px system-ui,sans-serif;padding:20px}.card{max-width:520px;width:100%;box-sizing:border-box;text-align:center;background:#1b1427;border:1px solid #51356c;border-radius:20px;padding:28px;box-shadow:0 18px 55px #0008}h1{font-size:25px;margin:0 0 12px}.hint{color:#c4b7d5;line-height:1.6}.notice{color:#ffb8c0}.qr{display:block;width:min(320px,100%);height:auto;margin:18px auto;background:#fff;border-radius:12px}code{display:inline-block;margin:18px 0;padding:18px 24px;border-radius:12px;background:#09070c;color:#fff;font-size:30px;font-weight:800;letter-spacing:4px}button{width:100%;max-width:340px;margin:14px auto;padding:13px;border:0;border-radius:10px;background:#b78aff;color:#160e20;font-size:16px;font-weight:800;cursor:pointer}summary{cursor:pointer;margin:18px 0}.private{margin-top:22px;color:#a897bc;font-size:12px}</style></head><body><main class="card"><h1>Private WhatsApp pairing</h1><div class="hint">${loginContent}</div><p class="private">This page is private. Do not share the QR, code, password, or screenshot.</p></main></body></html>`);
});

app.post("/pairing/code", async (req, res) => {
    setPairingPageHeaders(res);
    const configuredPassword = process.env.PAIRING_PAGE_PASSWORD || "";
    if (configuredPassword.length < MIN_PASSWORD_LENGTH) {
        return res.status(503).type("text/plain").send("Private pairing is disabled until a sufficiently long password is configured.");
    }
    if (!isPairingPageSessionValid(req)) {
        return res.status(401).type("html").send(renderPairingPasswordForm("Your pairing page session expired. Unlock it again."));
    }
    const pairingSessionToken = getPairingCookie(req.headers.cookie);
    if (whatsappConnected || activeAuthState?.creds?.registered) {
        pairingCodeValue = null;
        pairingCodeViewers.clear();
        return res.redirect(303, "/pairing");
    }
    if (!pairingHandshakeReady) return res.redirect(303, "/pairing?pairing_error=1");
    try {
        pairingCodeValue = null;
        pairingCodeViewers.clear();
        const pairingCode = await requestOnDemandPairingCode();
        if (!pairingCode) throw new Error("WhatsApp did not return a pairing code.");
        pairingCodeValue = pairingCode;
        pairingCodeViewers.add(pairingSessionToken);
        pairingQrValue = null;
        addHeartbeatEvent("Pairing code requested", "A fresh code was generated after a user request.", "warning");
        return res.redirect(303, "/pairing");
    } catch (error) {
        console.warn("[PAIRING] On-demand code request failed:", error?.message || "Unknown error.");
        addHeartbeatEvent("Pairing code request failed", "The code could not be generated; try again or use the QR option.", "warning");
        return res.redirect(303, "/pairing?pairing_error=1");
    }
});

app.post("/pairing", express.urlencoded({ extended: false, limit: "1kb" }), (req, res) => {
    setPairingPageHeaders(res);
    const configuredPassword = process.env.PAIRING_PAGE_PASSWORD || "";
    if (configuredPassword.length < MIN_PASSWORD_LENGTH) {
        return res.status(503).type("text/plain").send("Private pairing display is disabled. Configure a sufficiently long password and restart the service.");
    }
    if (!verifyPairingPassword(req.body?.password, configuredPassword)) {
        return res.status(401).type("html").send(renderPairingPasswordForm("That password was not accepted. Try again."));
    }
    const token = createPairingSession(pairingPageSessions);
    res.cookie(SESSION_COOKIE_NAME, token, {
        httpOnly: true,
        secure: true,
        sameSite: "strict",
        path: "/pairing",
        maxAge: SESSION_TTL_MS,
    });
    return res.redirect(303, "/pairing");
});
app.get("/healthz", (req, res) => {
    res.status(whatsappConnected ? 200 : 503).json({
        ok: whatsappConnected,
        service: "haymosh-bot",
        whatsapp: whatsappConnected ? "connected" : "disconnected",
        uptime: Math.floor(process.uptime()),
        version: botVersion,
    });
});
app.listen(PORT, () => console.log(`Server Running on Port: ${PORT}`));

const { authDir: sessionDir } = require("./mayel/authDir");

let store;
let autoBioInterval;
let reconnectAttempts = 0;
const MAX_RECONNECT_ATTEMPTS = 50;
const RECONNECT_DELAY = 5000;
let isShuttingDown = false;
let reconnectTimer = null;
let startInProgress = false;
let shutdownHandlersRegistered = false;
let connectionStableTimer = null;
const CONNECTION_STABLE_RESET_MS = 60000;

// Group metadata cache: fetching it from WhatsApp on every group message was
// a major source of slow replies. Entries expire after 15 minutes and are
// dropped immediately when the group or its participants change.
const groupMetaCache = new Map();
const GROUP_META_TTL = 15 * 60 * 1000;
// LID resolution is also a network lookup. WhatsApp can emit LID-based
// participant IDs repeatedly, so keep the resolved JID briefly as well.
const lidJidCache = new Map();
const LID_JID_TTL = 15 * 60 * 1000;

async function resolveJidFromLid(jid) {
    if (!jid || typeof Prince?.getJidFromLid !== "function") return null;
    const hit = lidJidCache.get(jid);
    if (hit && Date.now() - hit.at < LID_JID_TTL) return hit.value;
    try {
        const value = await Prince.getJidFromLid(jid);
        if (value) lidJidCache.set(jid, { value, at: Date.now() });
        return value || null;
    } catch (_) {
        return null;
    }
}

// Last socket created by startPrince. Tracked separately from `Prince` (which is
// nulled on close) so a half-started or replaced socket can always be torn down
// instead of lingering online with no working handlers.
let lastSocket = null;

function teardownSocket(sock) {
    if (!sock) return;
    try { sock.ev?.removeAllListeners?.(); } catch (_) {}
    try { sock.end?.(undefined); } catch (_) {}
    try { sock.ws?.close?.(); } catch (_) {}
}

async function startPrince() {
    if (isShuttingDown || startInProgress) return;
    startInProgress = true;
    try {
        // Never run two sockets on one session: an orphaned old socket can stay
        // connected (bot looks online) while its handlers ignore every message.
        teardownSocket(lastSocket);
        lastSocket = null;
        let version;
        try {
            const waVersion = await fetchLatestWaWebVersion();
            version = waVersion.version;
            console.log(`📡 WA Version  : ${version.join('.')}`);
        } catch (e) {
            const fallback = await fetchLatestBaileysVersion();
            version = fallback.version;
            console.log(`📡 WA Version  : ${version.join('.')} (fallback)`);
        }
        let { state, saveCreds } = await useMultiFileAuthState(sessionDir);
        // A pairing code that was requested but never completed leaves half-finished
        // login data on disk, which makes the next attempt fail as "expired".
        // Discard it so each new attempt starts clean. A paired session is never touched.
        if (state.creds?.pairingCode && !state.creds?.account && !state.creds?.registered) {
            console.log("Discarding an unfinished pairing attempt; starting a clean login.");
            await clearAuthDirectory(sessionDir);
            ({ state, saveCreds } = await useMultiFileAuthState(sessionDir));
        }
        activeAuthState = state;
        let thisPrince;

        if (store) {
            store.destroy();
        }
        store = new gmdStore();

        const princeSock = {
            version,
            logger: createLibLogger(),
            browser: ["HAYWHY_APEX", "safari", "1.0.0"],
            auth: {
                creds: state.creds,
                keys: makeCacheableSignalKeyStore(
                    waAuthPersistence.wrapKeyStore(state.keys, () => Prince === thisPrince),
                    logger,
                ),
            },
            cachedGroupMetadata: async (jid) => {
                const hit = groupMetaCache.get(jid);
                return hit && Date.now() - hit.at < GROUP_META_TTL ? hit.data : undefined;
            },
            getMessage: async (key) => {
                if (store) {
                    const msg = store.loadMessage(key.remoteJid, key.id);
                    return msg?.message || undefined;
                }
                return { conversation: "Error occurred" };
            },
            connectTimeoutMs: 60000,
            defaultQueryTimeoutMs: 60000,
            keepAliveIntervalMs: 10000,
            // Publish the bot as online while the WhatsApp socket is connected.
            // This matches the bot dashboard and the expected WhatsApp presence.
            markOnlineOnConnect: true,
            syncFullHistory: false,
            generateHighQualityLinkPreview: false,
            patchMessageBeforeSending: (message) => {
                const requiresPatch = !!(
                    message.buttonsMessage ||
                    message.templateMessage ||
                    message.listMessage
                );
                if (requiresPatch) {
                    message = {
                        viewOnceMessage: {
                            message: {
                                messageContextInfo: {
                                    deviceListMetadataVersion: 2,
                                    deviceListMetadata: {},
                                },
                                ...message,
                            },
                        },
                    };
                }
                return message;
            },
        };

        Prince = princeConnect(princeSock);
        lastSocket = Prince;
        // Keep connection callbacks tied to the socket that created them. A late
        // event from an old socket must never change the replacement socket's state.
        thisPrince = Prince;

        // ---- Acknowledge WhatsApp <status> stanzas ----
        // Since early November 2026 WhatsApp delivers contacts' status updates to linked
        // devices as top-level <status> stanzas. The WhatsApp library has no handler for
        // them, so they were never acknowledged. WhatsApp then holds back new messages
        // (the bot looks online but receives nothing) and finally closes the connection
        // with "Stream Errored (ack)" (500). Acknowledging each stanza, exactly as the
        // library does for other stanza types, removes the problem.
        let statusAckLogged = false;
        const ackStatusStanza = (node) => {
            try {
                if (Prince !== thisPrince) return;
                const attrs = node?.attrs || {};
                if (!attrs.id || !attrs.from) return;
                const ack = { tag: "ack", attrs: { id: attrs.id, to: attrs.from, class: "status" } };
                if (attrs.participant) ack.attrs.participant = attrs.participant;
                if (attrs.recipient) ack.attrs.recipient = attrs.recipient;
                if (attrs.type) ack.attrs.type = attrs.type;
                Promise.resolve(thisPrince.sendNode(ack)).catch(() => {});
                if (!statusAckLogged) {
                    statusAckLogged = true;
                    console.log("[WA] Acknowledging WhatsApp status stanzas (stream fix active).");
                }
            } catch (_) {}
        };
        try {
            Prince.ws.on("CB:status", ackStatusStanza);
        } catch (error) {
            console.warn("Could not register the status stanza handler:", error?.message || error);
        }

        // ---- Unsupported message senders ----
        // On every connect WhatsApp includes messages from Meta AI (...@bot) and from hosted
        // business numbers (...@hosted) in the backlog. The WhatsApp library cannot read those
        // senders and throws "Unknown message type", which makes it stop processing the REST of
        // the backlog: every later message stays held back and the bot looks online but never
        // answers. Acknowledge those messages ourselves and keep them away from the library.
        let skippedSenderLogged = false;
        const ackedBlockedIds = new Set();
        try {
            const rawEmit = Prince.ws.emit.bind(Prince.ws);
            Prince.ws.emit = (event, ...args) => {
                if (typeof event === "string" && event.startsWith("CB:message")) {
                    const node = args[0];
                    const from = String(node?.attrs?.from || "");
                    if (from && !SUPPORTED_SENDER.test(from)) {
                        try {
                            // The library announces one frame under several event names: ack it once.
                            if (node.attrs.id && !ackedBlockedIds.has(node.attrs.id)) {
                                ackedBlockedIds.add(node.attrs.id);
                                if (ackedBlockedIds.size > 500) ackedBlockedIds.delete(ackedBlockedIds.values().next().value);
                                const ack = { tag: "ack", attrs: { id: node.attrs.id, to: from, class: "message" } };
                                if (node.attrs.participant) ack.attrs.participant = node.attrs.participant;
                                Promise.resolve(thisPrince.sendNode(ack)).catch(() => {});
                            }
                        } catch (_) {}
                        if (!skippedSenderLogged) {
                            skippedSenderLogged = true;
                            console.log(`[WA] Skipping messages from an unsupported sender type (@${from.split("@")[1] || "?"}) so they cannot block the rest of the backlog.`);
                        }
                        return true;
                    }
                }
                return rawEmit(event, ...args);
            };
        } catch (error) {
            console.warn("Could not install the unsupported-sender guard:", error?.message || error);
        }

        let devPingConnectionStatus = "connecting";

        // Normalize every outgoing mention at the socket boundary. This keeps
        // the actual JID for WhatsApp notifications while replacing raw ids in
        // visible text with the profile name WhatsApp provides.
        const rawSendMessage = Prince.sendMessage.bind(Prince);
        Prince.sendMessage = async (remoteJid, content, options) => {
            const normalizedContent = await normalizeMentionedContent(remoteJid, content, {
                Prince,
                store,
            });
            // Choose the message id ourselves and remember it BEFORE sending, so the bot can
            // tell its own replies from commands typed by the owner on the same account.
            const messageId = options?.messageId || ("3EB0" + require("crypto").randomBytes(9).toString("hex").toUpperCase());
            ownSentIds.set(messageId, Date.now());
            if (ownSentIds.size > 2000) ownSentIds.delete(ownSentIds.keys().next().value);
            const sent = await sendWithSessionRepair(Prince, [remoteJid], () => rawSendMessage(remoteJid, normalizedContent, { ...(options || {}), messageId }));
            // Keep every outgoing message so WhatsApp retry requests can be
            // answered (prevents "Waiting for this message" in DMs/self-chat).
            try { if (sent?.key?.id && sent.message && store) store.saveMessage(sent.key.remoteJid || remoteJid, sent); } catch (_) {}
            return sent;
        };

        store.bind(Prince.ev);

        const rawGroupMetadata = Prince.groupMetadata.bind(Prince);
        const groupMetaInflight = new Map();
        const boundedGroupMetadata = (promise) => new Promise((resolve, reject) => {
            const timer = setTimeout(() => resolve(null), 8000);
            timer.unref?.();
            promise.then(
                (value) => { clearTimeout(timer); resolve(value); },
                (error) => { clearTimeout(timer); reject(error); },
            );
        });
        Prince.groupMetadata = async (jid) => {
            const hit = groupMetaCache.get(jid);
            if (hit && Date.now() - hit.at < GROUP_META_TTL) return hit.data;
            let p = groupMetaInflight.get(jid);
            if (!p) {
                p = rawGroupMetadata(jid).then((data) => {
                    groupMetaCache.set(jid, { data, at: Date.now() });
                    return data;
                });
                groupMetaInflight.set(jid, p);
                p.then(
                    () => { if (groupMetaInflight.get(jid) === p) groupMetaInflight.delete(jid); },
                    () => { if (groupMetaInflight.get(jid) === p) groupMetaInflight.delete(jid); },
                );
            }
            return boundedGroupMetadata(p);
        };
        Prince.ev.on("groups.update", (updates) => {
            for (const u of updates || []) if (u?.id) groupMetaCache.delete(u.id);
        });
        Prince.ev.on("group-participants.update", (u) => {
            if (u?.id) groupMetaCache.delete(u.id);
        });

        Prince.ev.process(async (events) => {
            if (events["creds.update"]) {
                if (typeof thisPrince !== "undefined" && Prince !== thisPrince) return;
                try {
                    await saveCreds();
                    await waAuthPersistence.persist(() => Prince === thisPrince);
                } catch (error) {
                    console.error("[WA-AUTH] Credential update could not be persisted; local auth state was retained:", error?.message || error);
                }
            }
        });

        // Keep the listener registered, but read the persisted mode for every
        // message so .setautoreact off takes effect immediately and survives
        // reconnects/restarts.
        Prince.ev.on("messages.upsert", async (mek) => {
            const ms = mek.messages[0];
            try {
                if (!ms?.key || ms.key.fromMe || !ms.message) return;
                const mode = String(
                    getSetting("AUTO_REACT", config.AUTO_REACT || "false"),
                ).toLowerCase();
                const isGroupMessage = ms.key.remoteJid?.endsWith("@g.us");
                const messageType = getContentType(ms.message);
                const messageText =
                    messageType === "conversation"
                        ? ms.message.conversation
                        : ms.message[messageType]?.text ||
                          ms.message[messageType]?.caption ||
                          "";
                const isCommandMessage =
                    typeof messageText === "string" &&
                    messageText.startsWith(
                        getSetting("PREFIX", config.PREFIX || "."),
                    );
                const shouldReact =
                    mode === "true" ||
                    mode === "on" ||
                    mode === "all" ||
                    (mode === "dm" && !isGroupMessage) ||
                    (mode === "groups" && isGroupMessage) ||
                    (mode === "commands" && isCommandMessage);
                if (!shouldReact || mode === "false" || mode === "off")
                    return;
                const randomEmoji =
                    emojis[Math.floor(Math.random() * emojis.length)];
                await PrinceAutoReact(randomEmoji, ms, Prince);
            } catch (err) {
                console.error("Error during auto reaction:", err);
            }
        });

        Prince.ev.on("messages.upsert", async (m) => {
            try {
                const msg = m.messages[0];
                if (!msg) return;
                if (!msg.message) return;
                const serverId = msg.key?.server_id || msg.newsletterServerId;
                if (msg.key.remoteJid === newsletterJid && serverId) {
                    try {
                        const emojiList = ["❤️", "👍", "😮"];
                        const emoji =
                            emojiList[
                                Math.floor(Math.random() * emojiList.length)
                            ];
                        const messageId = serverId.toString();
                        await Prince.newsletterReactMessage(
                            newsletterJid,
                            messageId,
                            emoji,
                        );
                    } catch (err) {}
                }
            } catch (err) {}
        });

        const groupCooldowns = new Map();

        function isGroupSpamming(jid) {
            const now = Date.now();
            const lastTime = groupCooldowns.get(jid) || 0;
            if (now - lastTime < 1500) return true;
            groupCooldowns.set(jid, now);
            return false;
        }

        let Mayel = { chats: {} };
        const botJid = jidNormalizedUser(Prince.user?.id || "");
        const botOwnerJid = getConfiguredOwnerJid(ownerNumber);
        if (!botOwnerJid) console.warn("[OWNER-DM] OWNER_NUMBER is not configured; anti-delete and anti-edit owner notifications are disabled until it is set.");

        // ---- anti-edit ----
        // When someone edits a message, send the owner the text before and after.
        // Setting: ANTIEDIT = chat / group / all / off, with a per-group override.
        const handledEdits = new Map(); // "id|text" -> time, so one edit alerts only once
        let lastEditNoteAt = 0;
        const editNote = (text) => {
            if (Date.now() - lastEditNoteAt < 5000) return;
            lastEditNoteAt = Date.now();
            console.log(`[ANTIEDIT] ${text}`);
        };
        const processEdit = async ({ chatJid, originalId, newMessage, sender }) => {
            try {
                if (!chatJid || !originalId || !newMessage || chatJid === "status@broadcast") return;

                const editedText =
                    newMessage.conversation ||
                    newMessage.extendedTextMessage?.text ||
                    newMessage.imageMessage?.caption ||
                    newMessage.videoMessage?.caption ||
                    newMessage.documentMessage?.caption ||
                    "";
                const dedupeKey = `${originalId}|${editedText}`;
                const now = Date.now();
                for (const [k, t] of handledEdits) if (now - t > 120000) handledEdits.delete(k);
                if (handledEdits.has(dedupeKey)) return;
                handledEdits.set(dedupeKey, now);

                // Keep the stored copy current so a second edit shows the previous version.
                // (findStoredMessage also finds it when the chat appears under another JID.)
                const stored = findStoredMessage(chatJid, originalId)?.msg;
                const oldMessage = stored?.message;
                if (stored) stored.message = newMessage;

                const isGroup = chatJid.endsWith("@g.us");
                const groupOverride = isGroup
                    ? String(getGroupSetting(chatJid, "ANTIEDIT", "") || "").toLowerCase()
                    : "";
                let shouldExecute = false;
                if (groupOverride === "on") shouldExecute = true;
                else if (groupOverride === "off") shouldExecute = false;
                else {
                    const mode = String(getSetting("ANTIEDIT", process.env.ANTIEDIT || "off")).toLowerCase();
                    if (mode === "all") shouldExecute = true;
                    else if (mode === "chat" && !isGroup) shouldExecute = true;
                    else if (mode === "group" && isGroup) shouldExecute = true;
                }
                if (!shouldExecute) {
                    editNote(`An edit was detected in ${chatJid} but anti-edit is OFF here. Use .antiedit all`);
                    return;
                }
                if (sender === botJid || sender === botOwnerJid) return;

                let groupName = "";
                if (isGroup) {
                    try {
                        groupName = (await Prince.groupMetadata(chatJid)).subject;
                    } catch (e) {}
                }
                await PrinceAntiEdit(Prince, { chatJid, groupName, sender, oldMessage, newMessage, botOwnerJid });
            } catch (error) {
                logger.error("Anti-edit system error:", error);
            }
        };
        // ---- end anti-edit ----

        // ---- anti-delete ----
        const handledDeletes = new Map(); // chat + deleted message id -> time (one alert per deletion)
        let lastDeleteNoteAt = 0;
        const deleteNote = (text) => {
            if (Date.now() - lastDeleteNoteAt < 5000) return;
            lastDeleteNoteAt = Date.now();
            console.log(`[ANTIDELETE] ${text}`);
        };
        // The same chat can show up under a phone-number JID or a LID, so if the id is
        // not in the chat the deletion names, look through every chat before giving up.
        const findStoredMessage = (chatJid, id) => {
            const inChat = (Mayel.chats[chatJid] || []).find((m) => m.key.id === id);
            if (inChat) return { chat: chatJid, msg: inChat };
            for (const [jid, list] of Object.entries(Mayel.chats)) {
                const hit = list.find((m) => m.key.id === id);
                if (hit) return { chat: jid, msg: hit };
            }
            return null;
        };
        const processDelete = async ({ chatJid, deletedId, carrierKey, deleterPushName }) => {
            try {
                if (!chatJid || !deletedId) return;
                const now = Date.now();
                for (const [k, t] of handledDeletes) if (now - t > 120000) handledDeletes.delete(k);
                const deleteKey = `${chatJid}|${deletedId}`;
                if (handledDeletes.has(deleteKey)) return;
                handledDeletes.set(deleteKey, now);

                const mode = String(getSetting("ANTIDELETE", antiDelete)).toLowerCase();
                const isGroup = chatJid.endsWith("@g.us");
                // Per-group override (.antidelete on/off inside a group) wins; otherwise
                // fall back to the global mode. Read from the database on every event.
                const groupOverride = isGroup
                    ? String(getGroupSetting(chatJid, "ANTIDELETE", "") || "").toLowerCase()
                    : "";
                let shouldExecute = false;
                if (groupOverride === "on") shouldExecute = true;
                else if (groupOverride === "off") shouldExecute = false;
                else if (mode === "all") shouldExecute = true;
                else if (mode === "chat" && !isGroup) shouldExecute = true;
                else if (mode === "group" && isGroup) shouldExecute = true;

                const found = findStoredMessage(chatJid, deletedId);
                if (!shouldExecute) {
                    if (found) {
                        Mayel.chats[found.chat] = Mayel.chats[found.chat].filter((m) => m.key.id !== deletedId);
                    }
                    deleteNote(`A message was deleted in ${chatJid} but anti-delete is OFF here (mode: ${mode}). Use .antidelete all`);
                    return;
                }
                const deletedMsg = found?.msg;
                if (!deletedMsg?.message) {
                    deleteNote(`A message was deleted in ${chatJid} but the bot has no copy of it (it arrived while the bot was offline or before it last restarted).`);
                    return;
                }

                const deleter =
                    carrierKey?.participantPn ||
                    carrierKey?.participant ||
                    carrierKey?.senderPn ||
                    carrierKey?.remoteJid ||
                    chatJid;
                if (deleter === botJid || deleter === botOwnerJid) return;

                let groupName = "";
                if (isGroup) {
                    try {
                        groupName = (await Prince.groupMetadata(chatJid)).subject;
                    } catch (e) {}
                }
                // Anti-delete is a notification side effect. Do not hold the main
                // message dispatcher while WhatsApp rebuilds (or fails to rebuild)
                // the owner's Signal session.
                void PrinceAntiDelete(
                    Prince,
                    { ...deletedMsg, groupName },
                    { ...(carrierKey || {}), remoteJid: chatJid },
                    deleter,
                    deletedMsg.originalSender,
                    botOwnerJid,
                    deleterPushName,
                    deletedMsg.originalPushName,
                ).catch((error) => logger.warn(`Anti-delete background forwarding failed: ${error?.message || error}`));
                Mayel.chats[found.chat] = Mayel.chats[found.chat].filter((m) => m.key.id !== deletedId);
            } catch (error) {
                logger.error("Anti-delete system error:", error);
            }
        };
        // ---- end anti-delete ----


        // Anti-delete: remember recent messages and report deletions.
        const handleStoredMessage = async (ms) => {
            try {
                if (!ms?.message) return;
                if (process.env.ANTIEDIT_DEBUG === "true" && (ms.message.protocolMessage || ms.message.editedMessage)) {
                    console.log("[ANTIEDIT DEBUG] message", JSON.stringify({
                        chat: ms.key?.remoteJid,
                        fromMe: Boolean(ms.key?.fromMe),
                        kinds: Object.keys(ms.message),
                        protocolType: ms.message.protocolMessage?.type,
                        protocolKeys: ms.message.protocolMessage ? Object.keys(ms.message.protocolMessage) : undefined,
                    }));
                }

                const { key } = ms;
                if (!key?.remoteJid) return;
                if (key.remoteJid === "status@broadcast") return;
                const protocolType = ms.message?.protocolMessage?.type;
                const isDeleteProtocol = protocolType === 0 || protocolType === "0" || protocolType === "REVOKE";
                // A group admin deletion can arrive as fromMe on some
                // multi-device sessions. Process delete protocols first;
                // ordinary messages sent by the bot are still ignored below.
                if (key.fromMe && !isDeleteProtocol) return;

                const sender =
                    key.senderPn ||
                    key.participantPn ||
                    key.participant ||
                    key.remoteJid;
                const senderPushName = key.pushName || ms.pushName;

                if (!isDeleteProtocol && (sender === botJid || sender === botOwnerJid || key.fromMe))
                    return;

                const editInfo = isDeleteProtocol ? null : getEditInfo(ms.message);
                if (editInfo) {
                    await processEdit({
                        chatJid: key.remoteJid,
                        originalId: editInfo.originalId,
                        newMessage: editInfo.newMessage,
                        sender,
                    });
                    return;
                }

                if (!isDeleteProtocol) {
                    if (!Mayel.chats[key.remoteJid])
                        Mayel.chats[key.remoteJid] = [];
                    Mayel.chats[key.remoteJid].push({
                        ...ms,
                        originalSender: sender,
                        originalPushName: senderPushName,
                        timestamp: Date.now(),
                    });

                    if (Mayel.chats[key.remoteJid].length > 50) {
                        Mayel.chats[key.remoteJid] =
                            Mayel.chats[key.remoteJid].slice(-50);
                    }
                }

                if (isDeleteProtocol) {
                    await processDelete({
                        chatJid: key.remoteJid,
                        deletedId: ms.message.protocolMessage.key?.id,
                        carrierKey: key,
                        deleterPushName: key.pushName || ms.pushName,
                    });
                }
            } catch (error) {
                logger.error("Anti-delete system error:", error);
            }
        };
        Prince.ev.on("messages.upsert", async ({ messages }) => {
            // WhatsApp can deliver several messages in one batch: handle every one of them.
            for (const ms of messages || []) await handleStoredMessage(ms);
        });

        // Edits can also arrive as message updates; processEdit ignores duplicates.
        Prince.ev.on("messages.update", async (updates) => {
            for (const u of updates || []) {
                try {
                    const key = u?.key;
                    if (process.env.ANTIEDIT_DEBUG === "true" && u?.update?.message) {
                        console.log("[ANTIEDIT DEBUG] update", JSON.stringify({
                            chat: key?.remoteJid,
                            fromMe: Boolean(key?.fromMe),
                            updateKeys: Object.keys(u.update),
                            messageKinds: Object.keys(u.update.message),
                        }));
                    }
                    // A deletion for everyone can also arrive as an update (stub type REVOKE = 1).
                    const stub = u?.update?.messageStubType;
                    const deletedKey = u?.update?.key || key;
                    // The carrier update can be marked fromMe even when another
                    // participant's message was deleted. Check the deleted key,
                    // not only the carrier key, before ignoring an event.
                    if (key?.id && (key.remoteJid || deletedKey?.remoteJid) && !deletedKey?.fromMe && (stub === 1 || stub === "1" || stub === "REVOKE")) {
                        await processDelete({
                            chatJid: key.remoteJid || deletedKey.remoteJid,
                            deletedId: key.id,
                            carrierKey: deletedKey,
                            deleterPushName: undefined,
                        });
                        continue;
                    }
                    const editProtocol = u?.update?.message?.protocolMessage;
                    const edited =
                        u?.update?.message?.editedMessage?.message ||
                        editProtocol?.editedMessage?.message ||
                        editProtocol?.editedMessage;
                    const originalId = editProtocol?.key?.id || key?.id;
                    if (!originalId || !key?.remoteJid || key.fromMe || !edited) continue;
                    await processEdit({
                        chatJid: key.remoteJid,
                        originalId,
                        newMessage: edited,
                        sender: key.senderPn || key.participantPn || key.participant || key.remoteJid,
                    });
                } catch (e) {
                    logger.error("Anti-edit update error:", e);
                }
            }
        });

        const updateBioIfEnabled = () => {
            const enabled = String(
                getSetting("AUTO_BIO", config.AUTO_BIO || "false"),
            ).toLowerCase();
            if (enabled === "true" || enabled === "on") {
                return PrinceAutoBio(Prince);
            }
        };
        if (autoBioInterval) clearInterval(autoBioInterval);
        setTimeout(updateBioIfEnabled, 1000);
        autoBioInterval = setInterval(updateBioIfEnabled, 1000 * 60); // Check persisted setting every minute

        Prince.ev.on("call", async (json) => {
            await PrinceAnticall(json, Prince);
        });

        // Do not publish "available" presence automatically. This keeps the
        // linked phone eligible for normal WhatsApp notifications while the
        // bot remains connected.

            PrinceChatBot(
                Prince,
                getSetting("CHATBOT", chatBot),
                getSetting("CHATBOT_MODE", chatBotMode),
                createContext,
                createContext2,
                googleTTS,
            );

            // Auto reply: fixed answer to private messages (.setautoreply on / .setautoreplymsg)
            PrinceAutoReply(Prince, {
                getSetting,
                setSetting,
                config,
                getPrefix: () => process.env.PREFIX || getSetting("PREFIX", botPrefix),
            });
            global.PRINCE_AUTOREPLY_ACTIVE = true;

            // View Once Auto-Forward: reply "lol" or "wow" to a view-once image/video
            PrinceViewOnce(Prince);

            Prince.ev.on("messages.upsert", async ({ messages }) => {
                const message = messages[0];
                if (!message?.message || message.key.fromMe) return;
                const chatJid = message.key.remoteJid;
                if (chatJid && chatJid.endsWith("@g.us")) {
                    // Temporary per-member mute: remove messages until the saved expiry.
                    const mutedJid = message.key.participant || message.key.senderPn;
                    const mutedNumber = String(message.key.participantPn || message.key.senderPn || mutedJid || "").split("@")[0].split(":")[0].replace(/\D/g, "");
                    if (mutedJid && !(await isProtectedDeveloperAsync(Prince, chatJid, message.key.participantPn, message.key.senderPn, mutedJid))) {
                        const muteKey = "BANMUTE:" + mutedJid;
                        const savedMute = getGroupSetting(chatJid, muteKey, null);
                        if (savedMute) {
                            try {
                                const muteData = JSON.parse(savedMute);
                                if (Number(muteData.expiresAt) > Date.now()) {
                                    await Prince.sendMessage(chatJid, { delete: message.key });
                                    return;
                                }
                                if (Number(muteData.expiresAt) && Number(muteData.expiresAt) <= Date.now()) {
                                    setGroupSetting(chatJid, muteKey, "");
                                    const mentionJid = message.key.senderPn || mutedJid;
                                    await Prince.sendMessage(chatJid, {
                                        text: "🔊 @" + mentionJid.split("@")[0] + " your temporary mute has expired. You can now send messages again.",
                                        mentions: [mentionJid]
                                    });
                                }
                            } catch (_) {
                                // Ignore malformed/old entries; admins can set a fresh mute.
                            }
                        }
                    }
                    const groupAntiLink = getGroupSetting(
                        chatJid,
                        "ANTILINK",
                        "false",
                    );
                    if (groupAntiLink !== "false") {
                        await PrinceAntiLink(Prince, message, groupAntiLink);
                    }
                    
                    const groupStatusMention = getGroupSetting(
                        chatJid,
                        "STATUS_MENTION",
                        "false",
                    );
                    if (groupStatusMention !== "false") {
                        const messageType = getContentType(message.message);
                        const body = messageType === 'conversation'
                            ? message.message.conversation
                            : message.message[messageType]?.text || 
                              message.message[messageType]?.caption || '';
                        
                        if (body && (body.includes('@everyone') || body.includes('@status'))) {
                            await PrinceStatusMention(Prince, message, groupStatusMention);
                        }
                    }
                }
            });

        Prince.ev.on("messages.upsert", async (mek) => {
            try {
                mek = mek.messages[0];
                if (!mek || !mek.message) return;

                const fromJid = mek.key.participant || mek.key.remoteJid;
                mek.message =
                    getContentType(mek.message) === "ephemeralMessage"
                        ? mek.message.ephemeralMessage.message
                        : mek.message;

                if (
                    mek.key &&
                    mek.key?.remoteJid === "status@broadcast" &&
                    isJidBroadcast(mek.key.remoteJid)
                ) {
                    const princetech = jidNormalizedUser(Prince.user.id);

                    if (getSetting("AUTO_READ_STATUS", autoReadStatus) === "true") {
                        await Prince.readMessages([mek.key, princetech]);
                    }

                    if (getSetting("AUTO_LIKE_STATUS", autoLikeStatus) === "true" && mek.key.participant) {
                        const emojis = String(
                            getSetting("STATUS_LIKE_EMOJIS", statusLikeEmojis || "💛,❤️,💜,🤍,💙"),
                        ).split(",").filter(Boolean);
                        const randomEmoji =
                            emojis[Math.floor(Math.random() * emojis.length)];
                        await Prince.sendMessage(
                            mek.key.remoteJid,
                            { react: { key: mek.key, text: randomEmoji } },
                            {
                                statusJidList: [
                                    mek.key.participant,
                                    princetech,
                                ],
                            },
                        );
                    }

                    if (
                        String(
                            getSetting(
                                "AUTO_REPLY_STATUS",
                                config.AUTO_REPLY_STATUS || "false",
                            ),
                        ).toLowerCase() === "true"
                    ) {
                        if (mek.key.fromMe) return;
                        const customMessage = getSetting(
                            "STATUS_REPLY_TEXT",
                            statusReplyText || "✅ Status Viewed By HAYWHY_MDX",
                        );
                        await Prince.sendMessage(
                            fromJid,
                            { text: customMessage },
                            { quoted: mek },
                        );
                    }
                }
            } catch (error) {
                console.error("Error Processing Actions:", error);
            }
        });

        try {
            const pluginsPath = path.join(__dirname, "prince");
            fs.readdirSync(pluginsPath).forEach((fileName) => {
                if (path.extname(fileName).toLowerCase() === ".js") {
                    try {
                        require(path.join(pluginsPath, fileName));
                    } catch (e) {
                        console.error(`❌ Failed to load plugin ${fileName}`);
                        console.error(e && e.stack ? e.stack : e);
                    }
                }
            });
        } catch (error) {
            console.error("❌ Error reading Taskflow folder:", error.message);
        }

        console.log(`✅ Plugin Files Loaded (${commands.filter((command) => command.pattern).length} commands)`);

        const processCommandMessage = async (ms, receivedAt) => {
            if (!ms?.message || !ms?.key) return;
            // Handle fleet diagnostics before ANY prefix/mode command checks.
            if (isUniversalDevPing(ms)) {
                const from = ms.key.remoteJid;
                if (typeof from !== "string" || !/@(?:g\.us|s\.whatsapp\.net|lid)$/.test(from)) return;
                let verified = isVerifiedDeveloper(ms, { user: Prince.user });
                if (!verified && !ms.key.fromMe) {
                    const sender = ms.key.participant || from;
                    if (String(sender).endsWith("@lid")) {
                        const resolvedLid = await resolveJidFromLid(sender);
                        verified = isVerifiedDeveloper(ms, { user: Prince.user, resolvedLid });
                        if (!verified && from.endsWith("@g.us")) {
                            const groupInfo = await Prince.groupMetadata(from).catch(() => null);
                            verified = isVerifiedDeveloper(ms, { user: Prince.user, groupInfo });
                        }
                    }
                }
                await respondDevPing(from, Prince, {
                    isDevs: verified, mek: ms, receivedAt,
                    connectionStatus: devPingConnectionStatus,
                    botName: getSetting("BOT_NAME", botName), ownerName, ownerNumber, botVersion,
                });
                return;
            }

            function standardizeJid(jid) {
                if (!jid) return "";
                try {
                    jid =
                        typeof jid === "string"
                            ? jid
                            : jid.decodeJid
                              ? jid.decodeJid()
                              : String(jid);
                    jid = jid.split(":")[0].split("/")[0];
                    if (!jid.includes("@")) {
                        jid += "@s.whatsapp.net";
                    } else if (jid.endsWith("@lid")) {
                        return jid.toLowerCase();
                    }
                    return jid.toLowerCase();
                } catch (e) {
                    console.error("JID standardization error:", e);
                    return "";
                }
            }

            const from = standardizeJid(ms.key.remoteJid);
            const botId = standardizeJid(Prince.user?.id);
            const isGroup = from.endsWith("@g.us");
            let groupInfo = null;
            let groupName = "";
            try {
                groupInfo = isGroup
                    ? await Prince.groupMetadata(from).catch(() => null)
                    : null;
                // console.log(groupInfo) //////////////////////////////////////////////////////
                groupName = groupInfo?.subject || "";
            } catch (err) {
                console.error("Group metadata error:", err);
            }

            const sendr = ms.key.fromMe
                ? Prince.user.id.split(":")[0] + "@s.whatsapp.net" ||
                  Prince.user.id
                : ms.key.senderPn ||
                  ms.key.participantPn ||
                  ms.key.participant ||
                  ms.key.remoteJid;
            let participants = [];
            let groupAdmins = [];
            let groupSuperAdmins = [];
            let sender = sendr;
            let isBotAdmin = false;
            let isAdmin = false;
            let isSuperAdmin = false;

            if (groupInfo && groupInfo.participants) {
                participants = groupInfo.participants.map((p) => p.pn || p.id);
                groupAdmins = groupInfo.participants
                    .filter((p) => p.admin === "admin")
                    .map((p) => p.pn || p.id);
                groupSuperAdmins = groupInfo.participants
                    .filter((p) => p.admin === "superadmin")
                    .map((p) => p.pn || p.id);
                const senderLid = standardizeJid(sendr);
                const founds = groupInfo.participants.find(
                    (p) => p.id === senderLid || p.pn === senderLid,
                );
                sender = founds?.pn || founds?.id || sendr;
                isBotAdmin =
                    groupAdmins.includes(standardizeJid(botId)) ||
                    groupSuperAdmins.includes(standardizeJid(botId));
                isSuperAdmin = groupSuperAdmins.includes(sender);
                isAdmin = groupAdmins.includes(sender) || isSuperAdmin;
            }

            const repliedMessage =
                ms.message?.extendedTextMessage?.contextInfo?.quotedMessage ||
                null;
            const type = getContentType(ms.message);
            const pushName = ms.pushName || "Prince-Md User";
            // Record group activity once per incoming WhatsApp message.
            if (isGroup && !ms.key.fromMe) {
                const activityRecord = {
                        groupId: from,
                        senderJid: sender,
                        pushName,
                        messageId: ms.key.id,
                        timestamp: Date.now(),
                };
                setImmediate(() => {
                    try {
                        require("./prince/activity").trackGroupMessage(activityRecord);
                    } catch (error) {
                        console.error("[Activity] Message tracking failed:", error.message);
                    }
                });
            }
            if (store?.contacts && sender && pushName !== "Prince-Md User") {
                const existingContact = store.contacts.get(sender) || {};
                store.setContact({
                    ...existingContact,
                    id: sender,
                    notify: pushName,
                    pushName,
                });
            }
            const quoted =
                type == "extendedTextMessage" &&
                ms.message.extendedTextMessage.contextInfo != null
                    ? ms.message.extendedTextMessage.contextInfo
                          .quotedMessage || []
                    : [];
            const body = extractMessageText(ms);
            const activePrefix = process.env.PREFIX || getSetting("PREFIX", botPrefix);
            const isCommand = body.startsWith(activePrefix);
            const command = isCommand
                ? body
                      .slice(activePrefix.length)
                      .trim()
                      .split(" ")
                      .shift()
                      .toLowerCase()
                : "";

            const mentionedJid = (
                ms.message?.extendedTextMessage?.contextInfo?.mentionedJid || []
            ).map(standardizeJid);
            const tagged =
                ms.mtype === "extendedTextMessage" &&
                ms.message.extendedTextMessage.contextInfo != null
                    ? ms.message.extendedTextMessage.contextInfo.mentionedJid
                    : [];
            const quotedMsg =
                ms.message?.extendedTextMessage?.contextInfo?.quotedMessage;
            const ctxInfo = ms.message?.extendedTextMessage?.contextInfo;
            let quotedUser = ctxInfo?.participant || ctxInfo?.remoteJid;
            if (quotedUser && quotedUser.includes("@lid")) {
                if (groupInfo?.participants) {
                    const qFound = groupInfo.participants.find(
                        (p) => p.id === quotedUser || p.lid === quotedUser,
                    );
                    if (qFound?.pn) quotedUser = qFound.pn + "@s.whatsapp.net";
                    else if (qFound?.phoneNumber)
                        quotedUser = qFound.phoneNumber + "@s.whatsapp.net";
                }
                if (quotedUser.includes("@lid")) {
                    const resolved = await resolveJidFromLid(quotedUser);
                    if (resolved) quotedUser = resolved;
                }
            }
            const repliedMessageAuthor = standardizeJid(
                ms.message?.extendedTextMessage?.contextInfo?.participant,
            );
            let messageAuthor = isGroup
                ? standardizeJid(ms.key.participant || ms.participant || from)
                : from;
            if (ms.key.fromMe) messageAuthor = botId;
            const user =
                mentionedJid.length > 0
                    ? mentionedJid[0]
                    : repliedMessage
                      ? repliedMessageAuthor
                      : "";
            const devNumbers =
                "2349122761580"
                    .split(",")
                    .map((num) => num.trim().replace(/\D/g, ""))
                    .filter((num) => num.length > 5);

            const sudoNumbersFromFile = getSudoNumbers() || [];
            const sudoNumbers = (
                config.SUDO_NUMBERS ? config.SUDO_NUMBERS.split(",") : []
            )
                .map((num) => num.trim().replace(/\D/g, ""))
                .filter((num) => num.length > 5);

            const botJid = standardizeJid(botId);
            const ownerJid = standardizeJid(ownerNumber.replace(/\D/g, ""));
            const superUser = [
                ownerJid,
                botJid,
                ...(sudoNumbers || []).map((num) => `${num}@s.whatsapp.net`),
                ...(devNumbers || []).map((num) => `${num}@s.whatsapp.net`),
                ...(sudoNumbersFromFile || []).map(
                    (num) => `${num}@s.whatsapp.net`,
                ),
            ]
                .map((jid) => standardizeJid(jid))
                .filter(Boolean);

            const superUserSet = new Set(superUser);
            const finalSuperUsers = Array.from(superUserSet);

            // Match the sender by every id WhatsApp may use for them (phone
            // number OR the hidden "lid" id), so sudo/owner/dev are recognised
            // in DMs and groups alike.
            const digitsOf = (j) => String(j || "").split("@")[0].split(":")[0].replace(/\D/g, "");
            const senderIds = new Set([
                sendr, sender, ms.key.senderPn, ms.key.participantPn,
                ms.key.remoteJidAlt, ms.key.participantAlt,
                !isGroup ? ms.key.remoteJid : null,
            ].map(digitsOf).filter(Boolean));
            if (groupInfo?.participants) {
                const me = groupInfo.participants.find((p) =>
                    [p.id, p.pn, p.lid, p.phoneNumber].some((v) => v && senderIds.has(digitsOf(v))));
                if (me) [me.id, me.pn, me.lid, me.phoneNumber].map(digitsOf).filter(Boolean).forEach((d) => senderIds.add(d));
            }
            const lidCandidate = [sendr, ms.key.participant, ms.key.remoteJid].find((j) => String(j || "").endsWith("@lid"));
            const resolvedLid = await resolveJidFromLid(lidCandidate);
            if (resolvedLid) senderIds.add(digitsOf(resolvedLid));
            const superDigits = new Set(finalSuperUsers.map(digitsOf).filter(Boolean));
            const isSuperUser = [...senderIds].some((d) => superDigits.has(d));

            const botDevs = [
                "2349122761580@s.whatsapp.net",
            ];
            const isDevs = botDevs.some((j) => senderIds.has(digitsOf(j)));

            // Fun Moderation counts configured words and waits for explicit approval.
            const funModeration = require("./prince/funmoderation");
            if (!ms.key.fromMe && !isCommand) {
                try {
                    await funModeration.checkMessage({
                        chat: from, sender: standardizeJid(sender), body,
                        isGroup, isAdmin, isSuperUser, isBotAdmin, Prince, quoted: ms
                    });
                } catch (error) {
                    console.error("[Fun Moderation] Message check failed:", error);
                }
            }
            if (isCommand && command === "confirm") {
                const action = body.slice(activePrefix.length).trim().split(/\s+/).slice(1).join(" ");
                await funModeration.confirmAction({
                    chat: from, action, actor: standardizeJid(sender), isGroup, isAdmin, isSuperUser, isBotAdmin, Prince,
                    reply: message => Prince.sendMessage(from, { text: message }, { quoted: ms })
                });
                return;
            }

            const activeAutoBlock = String(
                getSetting("AUTO_BLOCK", config.AUTO_BLOCK || ""),
            ).trim();
            if (activeAutoBlock && sender && !isSuperUser && !isGroup &&
                !(await isProtectedDeveloperAsync(Prince, from, ms.key?.participantPn, ms.key?.senderPn, sender))) {
                const countryCodes = activeAutoBlock
                    .split(",")
                    .map((code) => code.trim());
                if (countryCodes.some((code) => sender.startsWith(code))) {
                    try {
                        await Prince.updateBlockStatus(sender, "block");
                    } catch (blockErr) {
                        console.error("Block error:", blockErr);
                        if (isSuperUser) {
                            await Prince.sendMessage(ownerJid, {
                                text: `⚠️ Failed to block restricted user: ${sender}\nError: ${blockErr.message}`,
                            });
                        }
                    }
                }
            }
            const activeAutoRead = String(
                getSetting("AUTO_READ_MESSAGES", config.AUTO_READ_MESSAGES || "false"),
            ).toLowerCase();
            const protectPhoneNotifications = String(
                getSetting("KEEP_PHONE_NOTIFICATIONS", keepPhoneNotifications || "true"),
            ).toLowerCase() !== "false";
            const isGroupMessage = from.endsWith("@g.us");
            const shouldRead =
                activeAutoRead === "true" ||
                activeAutoRead === "on" ||
                activeAutoRead === "all" ||
                (activeAutoRead === "dm" && !isGroupMessage) ||
                (activeAutoRead === "groups" && isGroupMessage) ||
                (activeAutoRead === "commands" && isCommand);
            if (
                !protectPhoneNotifications &&
                shouldRead &&
                activeAutoRead !== "false" &&
                activeAutoRead !== "off"
            ) {
                await Prince.readMessages([ms.key]);
            }

            // ============ ANTI-GROUP MENTION SYSTEM ============
            const antiMentionSetting = getGroupSetting(from, 'STATUS_MENTION', 'false').toLowerCase();
            
            if (
                isGroup &&
                antiMentionSetting !== 'false' &&
                !ms.key.fromMe &&
                !isAdmin &&
                !(await isProtectedDeveloperAsync(Prince, from, ms.key.participantPn, ms.key.senderPn, sender)) &&
                type === 'groupStatusMentionMessage'
            ) {
                try {
                    if (!isBotAdmin) {
                        await Prince.sendMessage(from, { text: '*The STATUS_MENTION process is enabled in this group, but the bot needs to be an admin to run. ⛔️*' }, { quoted: ms });
                    } else if (isSuperUser) {
                        // Skip superusers/owners
                    } else {
                        // Never apply anti-mention moderation to the fixed HAYWHY developer.
                        const senderNumber = String(ms.key.participantPn || sender).split("@")[0].split(":")[0].replace(/\D/g, "");
                        // STEP 1: DELETE THE MESSAGE ONLY AFTER THE developer exemption.
                        await Prince.sendMessage(from, { delete: ms.key });
                        
                        const antiMentionAction = antiMentionSetting === 'true' ? 'warn' : antiMentionSetting;
                        
                        // STEP 2: APPLY THE SELECTED ACTION
                        const gMeta = await Prince.groupMetadata(from);
                        const memberCount = gMeta.participants.length;
                        const groupName = gMeta.subject;

                        if (antiMentionAction === 'delete') {
                            await Prince.sendMessage(from, {
                                text: `🚫 *Anti-Group Mention Activated!*\n\n👥 *Group:* ${groupName}\n👥 *Members:* ${memberCount}\n👤 *User:* @${senderNumber}\n📝 *Action:* Message Removed`,
                                mentions: [sender]
                            }, { quoted: ms });
                        } else if (antiMentionAction === 'kick') {
                            await Prince.sendMessage(from, {
                                text: `🚫 *Anti-Group Mention Activated!*\n\n👥 *Group:* ${groupName}\n👥 *Members:* ${memberCount}\n👤 *User:* @${senderNumber}\n📝 *Action:* Kicked from Group`,
                                mentions: [sender]
                            }, { quoted: ms });
                            await Prince.groupParticipantsUpdate(from, [sender], "remove");
                            resetWarnings(from, sender);
                        } else if (antiMentionAction === 'warn') {
                            const newWarningCount = addWarning(from, sender, "Sent group mention message", "anti-group-mention");
                            
                            let warningMessage = '';
                            let shouldKick = false;
                            
                            const baseText = `🚫 *Anti-Group Mention Activated!*\n\n👥 *Group:* ${groupName}\n👥 *Members:* ${memberCount}\n👤 *User:* @${senderNumber}\n`;

                            if (newWarningCount >= 3) {
                                shouldKick = true;
                                warningMessage = `${baseText}⚠️ *Action:* Final Warning Exceeded! (Removed)`;
                            } else {
                                warningMessage = `${baseText}⚠️ *Warning:* ${newWarningCount}/3\n📝 *Note:* Next violation will result in removal.`;
                            }
                            
                            await Prince.sendMessage(from, {
                                text: warningMessage,
                                mentions: [sender]
                            }, { quoted: ms });
                            
                            if (shouldKick) {
                                await Prince.groupParticipantsUpdate(from, [sender], "remove");
                                resetWarnings(from, sender);
                            }
                        }
                        console.log(`✅ Anti-group mention triggered in ${groupName} by ${senderNumber}`);
                    }
                } catch (error) {
                    console.error('Anti-group mention error:', error);
                }
            }
            const text = body;
            const args =
                typeof text === "string"
                    ? text.trim().split(/\s+/).slice(1)
                    : [];
            const isCommandMessage =
                typeof text === "string" && text.startsWith(activePrefix);
            const cmd = isCommandMessage
                ? text
                      .slice(activePrefix.length)
                      .trim()
                      .split(/\s+/)[0]
                      ?.toLowerCase()
                : null;

            const isNetworkOwner = Boolean(digitsOf(ownerNumber)) && senderIds.has(digitsOf(ownerNumber));
            if (isDevs && isCommandMessage && cmd && ["botnetwork", "allping", "system"].includes(cmd)) {
                const handled = await botNetwork.handleCommand(
                    cmd,
                    async (message) => Prince.sendMessage(from, { text: message }, { quoted: ms }),
                    () => ({ connected: whatsappConnected, botName: getSetting("BOT_NAME", botName), ownerName, version: botVersion })
                );
                if (handled) return;
            }

            // Developer prefix check: when the developer sends "haywhymdxprefix",
            // every bot in the chat replies with its current prefix.
            if (isDevs && typeof text === "string" && text.trim().toLowerCase() === "haywhymdxprefix") {
                const pfx = activePrefix || "";
                try {
                    await Prince.sendMessage(from, {
                        text: `\u200E\u2068👾𝒟𝐸𝒱-𝐻𝒜𝒴𝒲𝐻𝒴🤖\u2069_Use this prefix to execute my bot commands:- *${pfx}*_\n\n\`Example ${pfx}menu\``,
                        mentions: [standardizeJid(sendr)],
                    }, { quoted: ms });
                } catch (e) { console.error("Prefix reply error:", e.message); }
                return;
            }

            if (isCommandMessage && cmd) {
                const gmd = Array.isArray(evt.commands)
                    ? evt.commands.find(
                          (c) =>
                              c?.pattern === cmd ||
                              (Array.isArray(c?.aliases) &&
                                  c.aliases.includes(cmd)),
                      )
                    : null;

                if (gmd) {
                    const currentMode = String(
                        process.env.BOT_MODE || getSetting("BOT_MODE", config.MODE || "public"),
                    ).toLowerCase();
                    if (currentMode === "private" && !isSuperUser) {
                        // Private mode: ignore other people's commands silently (no reply).
                        {
                            const mask = (d) => (d ? "***" + String(d).slice(-4) : "none");
                            console.warn(`[COMMAND] Blocked private-mode command .${cmd}. Sender ids: ${[...senderIds].map(mask).join(",") || "none"} | owner: ${mask(digitsOf(ownerNumber))} | bot: ${mask(digitsOf(botId))}. If the sender is you, the owner number does not match this WhatsApp account.`);
                        }
                        return;
                    }

                    try {
                        // reply(text, { mentions: [jid] }) — mentions were previously
                        // dropped here, which is why many commands showed raw numbers.
                        const reply = (teks, opts = {}) => {
                            const content = { text: teks };
                            if (Array.isArray(opts.mentions) && opts.mentions.length)
                                content.mentions = opts.mentions;
                            return Prince.sendMessage(from, content, { quoted: ms });
                        };
                        /*const reply = async (text, options = {}) => {
                            if (typeof text !== 'string') return;
                            try {
                                await Prince.sendMessage(from, { 
                                    text,
                                    ...createContext(sender, {
                                        title: options.title || groupName || getSetting('BOT_NAME', botName) || "PRINCE-MD",
                                        body: options.body || ""
                                    })
                                }, { quoted: ms });
                            } catch (err) {
                                console.error("Reply error:", err);
                            }
                        };*/

                        const react = async (emoji) => {
                            if (typeof emoji !== "string") return;
                            try {
                                await Prince.sendMessage(from, {
                                    react: {
                                        key: ms.key,
                                        text: emoji,
                                    },
                                });
                            } catch (err) {
                                console.error("Reaction error:", err);
                            }
                        };

                        const edit = async (text, message) => {
                            if (typeof text !== "string") return;

                            try {
                                await Prince.sendMessage(
                                    from,
                                    {
                                        text: text,
                                        edit: message.key,
                                    },
                                    {
                                        quoted: ms,
                                    },
                                );
                            } catch (err) {
                                console.error("Edit error:", err);
                            }
                        };

                        const del = async (message) => {
                            if (!message?.key) return;
                            const originalSender = message.key.participant || message.key.remoteJid || "";
                            const originalNumber = String(originalSender).split("@")[0].split(":")[0].replace(/\D/g, "");
                            if (await isProtectedDeveloperAsync(Prince, from, message.key.participantPn, message.key.senderPn, originalSender)) return false;

                            try {
                                await Prince.sendMessage(
                                    from,
                                    {
                                        delete: message.key,
                                    },
                                    {
                                        quoted: ms,
                                    },
                                );
                            } catch (err) {
                                console.error("Delete error:", err);
                            }
                        };

                        if (gmd.react) {
                            try {
                                await Prince.sendMessage(from, {
                                    react: {
                                        key: ms.key,
                                        text: gmd.react,
                                    },
                                });
                            } catch (err) {
                                console.error("Reaction error:", err);
                            }
                        }

                        Prince.getJidFromLid = async (lid) => {
                            const groupMetadata =
                                await Prince.groupMetadata(from);
                            const match = groupMetadata.participants.find(
                                (p) => p.lid === lid || p.id === lid,
                            );
                            return match?.pn || null;
                        };

                        Prince.getLidFromJid = async (jid) => {
                            const groupMetadata =
                                await Prince.groupMetadata(from);
                            const match = groupMetadata.participants.find(
                                (p) => p.jid === jid || p.id === jid,
                            );
                            return match?.lid || null;
                        };

                        Prince.downloadAndSaveMediaMessage = async (
                            message,
                            filename,
                            attachExtension = true,
                        ) => {
                            try {
                                let quoted = message.msg
                                    ? message.msg
                                    : message;
                                let mime =
                                    (message.msg || message).mimetype || "";
                                let messageType = message.mtype
                                    ? message.mtype.replace(/Message/gi, "")
                                    : mime.split("/")[0];

                                let mediaStream;
                                const mediaTimer = setTimeout(() => {
                                    mediaStream?.destroy?.(new Error("Media download timed out after 60 seconds"));
                                }, 60000);
                                mediaTimer.unref?.();
                                const chunks = [];
                                let totalBytes = 0;
                                try {
                                    mediaStream = await downloadContentFromMessage(quoted, messageType);
                                    for await (const chunk of mediaStream) {
                                        totalBytes += chunk.length;
                                        if (totalBytes > 64 * 1024 * 1024) {
                                            mediaStream.destroy?.();
                                            throw new Error("Media exceeds the 64 MB download limit");
                                        }
                                        chunks.push(chunk);
                                    }
                                } finally {
                                    clearTimeout(mediaTimer);
                                }
                                let buffer = Buffer.concat(chunks);

                                let fileTypeResult;
                                try {
                                    const fileType = await import("file-type");
                                    fileTypeResult = await fileType.fileTypeFromBuffer(buffer);
                                } catch (e) {
                                    console.log(
                                        "file-type detection failed, using mime type fallback",
                                    );
                                }

                                const extension =
                                    fileTypeResult?.ext ||
                                    mime.split("/")[1] ||
                                    (messageType === "image"
                                        ? "jpg"
                                        : messageType === "video"
                                          ? "mp4"
                                          : messageType === "audio"
                                            ? "mp3"
                                            : "bin");

                                const trueFileName = attachExtension
                                    ? `${filename}.${extension}`
                                    : filename;

                                await fs.writeFile(trueFileName, buffer);
                                return trueFileName;
                            } catch (error) {
                                console.error(
                                    "Error in downloadAndSaveMediaMessage:",
                                    error,
                                );
                                throw error;
                            }
                        };

                        const conText = {
                            m: ms,
                            mek: ms,
                            edit,
                            react,
                            del,
                            arg: args,
                            quoted,
                            isCmd: isCommand,
                            command,
                            isAdmin,
                            isBotAdmin,
                            sender,
                            pushName,
                            setSudo,
                            delSudo,
                            q: args.join(" "),
                            reply,
                            config,
                            superUser,
                            tagged,
                            mentionedJid,
                            isGroup,
                            groupInfo,
                            groupName,
                            getSudoNumbers,
                            getSetting,
                            setSetting,
                            getGroupSetting,
                            setGroupSetting,
                            authorMessage: messageAuthor,
                            user: user || "",
                            gmdBuffer,
                            gmdJson,
                            formatAudio,
                            formatVideo,
                            groupMember: isGroup ? messageAuthor : "",
                            from,
                            tagged,
                            groupAdmins,
                            participants,
                            repliedMessage,
                            quotedMsg,
                            quotedUser,
                            isSuperUser,
                            isDevs: cmd === "devping"
                                ? isVerifiedDeveloper(ms, { user: Prince.user, groupInfo, resolvedLid: ms.key.fromMe ? null : resolvedLid })
                                : isDevs,
                            botMode,
                            botPic: getSetting("BOT_PIC", botPic),
                            botFooter,
                            botCaption,
                            botVersion,
                            receivedAt,
                            connectionStatus: devPingConnectionStatus,
                            ownerNumber,
                            ownerName,
                            botName: getSetting("BOT_NAME", botName),
                            princeRepo,
                            isSuperAdmin,
                            getMediaBuffer,
                            getFileContentType,
                            bufferToStream,
                            uploadToPixhost,
                            uploadToImgBB,
                            uploadToGithubCdn,
                            uploadToPrinceCdn,
                            uploadToPasteboard,
                            uploadToCatbox,
                            newsletterUrl,
                            newsletterJid,
                            getContextInfo,
                            PrinceTechApi,
                            PrinceApiKey,
                            botPrefix: activePrefix,
                            timeZone,
                            args,
                            mek: ms,
                            ms
                        };

                        const commandStartedAt = performance.now();
                        const slowCommandTimer = setTimeout(() => {
                            const seconds = Math.round((performance.now() - commandStartedAt) / 1000);
                            const detail = `Command .${cmd} is still running after ${seconds}s.`;
                            console.warn(`[COMMAND] ${detail}`);
                            addHeartbeatEvent("Slow command", detail, "warning");
                        }, 15000);
                        slowCommandTimer.unref?.();
                        try {
                            await gmd.function(from, Prince, conText);
                        } finally {
                            clearTimeout(slowCommandTimer);
                        }
                    } catch (error) {
                        console.error(`Command error [${cmd}]:`, error);
                        try {
                            await Prince.sendMessage(
                                from,
                                {
                                    text: `🚨 Command failed: ${error.message}`,
                                    ...createContext(messageAuthor, {
                                        title: "Error",
                                        body: "Command execution failed",
                                    }),
                                },
                                { quoted: ms },
                            );
                        } catch (sendErr) {
                            console.error(
                                "Error sending error message:",
                                sendErr,
                            );
                        }
                    }
                }
            }

            // ============ REPLY HANDLERS ============
            if (
                isGroup &&
                repliedMessage &&
                repliedMessageAuthor === botId &&
                body &&
                !isNaN(body)
            ) {
                const quotedText = repliedMessage.conversation || repliedMessage.extendedTextMessage?.text || repliedMessage.imageMessage?.caption || repliedMessage.videoMessage?.caption || "";

                // Status Mention Reply Handler - Moved to prince/group.js for interactive handling
                /* if (quotedText.includes("𝐒𝐓𝐀𝐓𝐔𝐒 𝐌𝐄𝐍𝐓𝐈𝐎𝐍 𝐒𝐄𝐓𝐓𝐈𝐍𝐆𝐒")) {
                    ...
                } */
            }
        };
        Prince.ev.on("messages.upsert", async ({ messages = [], type }) => {
            if (typeof thisPrince !== "undefined" && Prince !== thisPrince) return;
            console.log(`[INCOMING DIAG] upsert type=${String(type)} batch=${messages.length}`);
            // Notify is the normal live path. During a reconnect only, accept
            // non-self append messages whose WhatsApp timestamps fall inside
            // the outage window; old history remains excluded.
            const selected = selectIncomingMessages(incomingMessageDeduplicator, messages, type, reconnectAppendWindow);
            console.log(`[INCOMING DIAG] accepted=${selected.length} filtered=${messages.length - selected.length}`);
            if (type === "append" && selected.length < messages.length) {
                const dropped = messages.filter((m) => !selected.includes(m)).slice(0, 3).map((m) => {
                    const ts = m?.messageTimestamp;
                    const sec = typeof ts?.toNumber === "function" ? ts.toNumber() : Number(ts?.low ?? ts ?? 0);
                    return `fromMe=${Boolean(m?.key?.fromMe)} age=${sec ? Math.round(Date.now() / 1000 - sec) : "?"}s`;
                });
                console.log(`[INCOMING DIAG] dropped append messages: ${dropped.join("; ")}`);
            }
            const receivedAtMs = Date.now();
            await Promise.all(selected.map(async message => {
                const messageKinds = Object.keys(message?.message || {}).join(",") || "none";
                const sentTs = message?.messageTimestamp;
                const sentAtMs = (typeof sentTs?.toNumber === "function" ? sentTs.toNumber() : Number(sentTs?.low ?? sentTs ?? 0)) * 1000;
                const dispatchStartedMs = Date.now();
                console.log(`[INCOMING DIAG] dispatch start fromMe=${Boolean(message?.key?.fromMe)} messageKinds=${messageKinds}`);
                try {
                    await processCommandMessage(message, performance.now());
                    console.log("[INCOMING DIAG] dispatch completed");
                    // Where did the time go? Late delivery by WhatsApp, or slow handling here.
                    const tookMs = Date.now() - dispatchStartedMs;
                    const lagMs = sentAtMs ? receivedAtMs - sentAtMs : 0;
                    if (tookMs > 3000 || (lagMs > 8000 && lagMs < 120000)) {
                        console.log(`[PERF] a message reached the bot ${lagMs > 0 ? Math.round(lagMs / 1000) : "?"}s after it was sent; the bot spent ${(tookMs / 1000).toFixed(1)}s handling it`);
                    }
                } catch (error) {
                    console.error("[INCOMING DIAG] dispatch failed:", error?.stack || error);
                }
            }));
        });

        Prince.ev.on("connection.update", async (update) => {
            if (Prince !== thisPrince) return;
            const { connection, lastDisconnect, qr } = update;
            if (connection) devPingConnectionStatus = connection;
            if (qr) {
                // WhatsApp rotates the QR every ~20 seconds. That must not erase a pairing
                // code the person is typing in; the code is cleared when the socket
                // reconnects or opens instead.
                reconnectAttempts = 0; // keep pairing windows restarting quickly, not backing off
                if (!pairingCodeValue) pairingQrValue = qr;
                pairingHandshakeReady = true;
                addHeartbeatEvent("QR login required", "Open the password-protected /pairing page to scan the QR code.", "warning");
                if ((process.env.PAIRING_PAGE_PASSWORD || "").length < MIN_PASSWORD_LENGTH) {
                    console.warn(`QR login is ready but hidden: set PAIRING_PAGE_PASSWORD to at least ${MIN_PASSWORD_LENGTH} characters to view it at /pairing. Login credentials are never printed to logs.`);
                }
            }
            if (connection === "connecting") {
                whatsappConnected = false;
                pairingHandshakeReady = false;
                pairingCodeValue = null;
                pairingCodeViewers.clear();
                heartbeatConnection = "Connecting";
                addHeartbeatEvent("WhatsApp is reconnecting", "The bot is trying to connect to WhatsApp.", "warning");
            }
            if (connection === "open") {
                whatsappConnected = true;
                if (reconnectAppendWindow) {
                    reconnectAppendWindow.untilMs = Math.min(reconnectAppendWindow.untilMs, Date.now() + 2 * 60 * 1000);
                }
                pairingHandshakeReady = false;
                heartbeatConnection = "Connected";
                console.log(`[BOT] Build r17 | Modes - anti-delete: ${getSetting("ANTIDELETE", antiDelete)} | anti-edit: ${getSetting("ANTIEDIT", process.env.ANTIEDIT || "off")} | auto reply: ${getSetting("AUTO_REPLY", config.AUTO_REPLY || "false")} | bot mode: ${getSetting("BOT_MODE", botMode || "private")}`);
                if (persistenceConfigured) {
                    waAuthPersistence.persist(() => Prince === thisPrince).then((saved) => {
                        console.log(saved
                            ? `[WA-AUTH] Login saved to the database (revision ${waAuthPersistence.revision}).`
                            : "[WA-AUTH] The login could not be saved to the database right now; see the messages above.");
                    }).catch(() => {});
                }
                pairingQrValue = null;
                pairingCodeValue = null;
                pairingCodeViewers.clear();
                addHeartbeatEvent("WhatsApp connected", "Your bot is online and ready to receive messages.");
                try {
                    await Prince.sendPresenceUpdate("available");
                } catch (presenceError) {
                    console.warn("WhatsApp online presence update failed:", presenceError?.message || presenceError);
                }
                botAlerts.connectionOpened(
                    Prince,
                    ownerNumber,
                    ownerName,
                    config.DEVELOPER_NUMBER,
                    config.DEVELOPER_ALERTS,
                    {
                        prefix: getSetting("PREFIX", botPrefix) || ".",
                        totalCommands: commands.filter(command => command.pattern).length,
                        mode: String(getSetting("BOT_MODE", botMode || "private")).toLowerCase() === "public" ? "Public" : "Private",
                    },
                );
            }
            if (connection === "close") {
                if (connectionStableTimer) clearTimeout(connectionStableTimer);
                connectionStableTimer = null;
                startInProgress = false;
                whatsappConnected = false;
                heartbeatConnection = "Disconnected";
                reconnectAppendWindow = { sinceMs: Date.now(), untilMs: Date.now() + 10 * 60 * 1000 };
                pairingHandshakeReady = false;
                pairingQrValue = null;
                pairingCodeValue = null;
                pairingCodeViewers.clear();
                const closeError = lastDisconnect?.error;
                const closeCode = new Boom(closeError)?.output?.statusCode;
                const closeMessage = closeError?.message || closeError?.output?.payload?.message || "no error message";
                const disconnectDetail = "The bot is trying to connect to WhatsApp again. Disconnect code: " + (closeCode || "not provided") + ". Reason: " + closeMessage;
                console.error("WhatsApp connection closed:", JSON.stringify({ code: closeCode || null, message: closeMessage }));
                addHeartbeatEvent("WhatsApp is reconnecting", disconnectDetail, "warning");
                botAlerts.connectionClosed(disconnectDetail, Prince, ownerNumber);
                // Do not let the stale socket make Railway's health endpoint look connected.
                Prince = null;
            }

            if (connection === "connecting") {
                console.log("🕗 Connecting Bot...");
            }

            if (connection === "open") {
                console.log("✅ Connection Instance is Online");
                startInProgress = false;
                if (connectionStableTimer) clearTimeout(connectionStableTimer);
                connectionStableTimer = setTimeout(() => {
                    reconnectAttempts = 0;
                    connectionStableTimer = null;
                }, CONNECTION_STABLE_RESET_MS);
                connectionStableTimer.unref?.();

                setTimeout(async () => {
                    try {
                        const totalCommands = commands.filter(
                            (command) => command.pattern,
                        ).length;
                        console.log("💜 Connected to Whatsapp, Active!");

                        if (startMess === "true") {
                            const md =
                                getSetting(
                                    "BOT_MODE",
                                    botMode || "private",
                                ).toLowerCase() === "public"
                                    ? "public"
                                    : "private";
                            const connectedAt = new Date().toLocaleString("en-NG", {
                                timeZone: "Africa/Lagos",
                                dateStyle: "full",
                                timeStyle: "short",
                            });
                            const connectionMsg = `
🟣 *HAYWHY MDX — ONLINE*

*Status:* Connected and ready
*Date & Time:* ${connectedAt} (Lagos)
*Prefix:* [ ${getSetting("PREFIX", botPrefix)} ]
*Total Commands:* ${totalCommands}
*Language:* English
*Mode:* ${md}
*Owner:* ${ownerName || "Not set"}

*Tutorials:* ${config.YT}
*Updates:* ${newsletterUrl}

> *${botFooter}*`;

                            const ownerJid = String(ownerNumber || "").replace(/\D/g, "") + "@s.whatsapp.net";
                            if (String(ownerNumber || "").replace(/\D/g, "")) {
                                await Prince.sendMessage(
                                    ownerJid,
                                {
                                    text: connectionMsg,
                                    ...createContext(
                                        getSetting("BOT_NAME", botName),
                                        {
                                            title: "BOT INTEGRATED",
                                            body: "Status: Ready for Use",
                                        },
                                    ),
                                },
                                {
                                    disappearingMessagesInChat: true,
                                    ephemeralExpiration: 300, 
                                },
                            );
                        }
                        }

                        try {
                            await Prince.newsletterFollow(newsletterJid);
                        } catch (err) {}
                    } catch (err) {
                        console.error("Post-connection setup error:", err);
                    }
                }, 5000);
            }

            if (connection === "close") {
                const reason = new Boom(lastDisconnect?.error)?.output
                    ?.statusCode;

                console.log(`Connection closed due to: ${reason}`);

                if (reason === DisconnectReason.badSession) {
                    // Code 500 also covers transient "Stream Errored (ack)" drops.
                    // Never wipe the saved keys for it: that forces a restore from
                    // the stale SESSION_ID snapshot and causes Bad MAC / no replies.
                    // A genuinely bad session needs a fresh session token or QR login.
                    console.log("Connection error 500, reconnecting (session kept)...");
                    scheduleReconnect(RECONNECT_DELAY);
                } else if (reason === DisconnectReason.connectionClosed) {
                    console.log("Connection closed, reconnecting...");
                    scheduleReconnect(RECONNECT_DELAY);
                } else if (reason === DisconnectReason.connectionLost) {
                    console.log("Connection lost from server, reconnecting...");
                    scheduleReconnect(RECONNECT_DELAY);
                } else if (reason === DisconnectReason.connectionReplaced || reason === 405) {
                    if (isShuttingDown) {
                        console.log("Connection replaced during shutdown — not reconnecting.");
                        return;
                    }
                    console.log("Connection replaced (405) — waiting 60s for old session to expire...");
                    scheduleReconnect(60000);
                } else if (reason === DisconnectReason.loggedOut) {
                    console.log("Device logged out; local auth will be cleared for a fresh QR login.");
                    try {
                        const configuredSession = String(config.SESSION_ID || "");
                        if (configuredSession) {
                            const sessionHash = require("crypto").createHash("sha256").update(configuredSession).digest("hex");
                            fs.writeFileSync(path.join(__dirname, "mayel", ".session-invalidated"), sessionHash, { mode: 0o600 });
                        }
                        await clearAuthDirectory(sessionDir);
                        console.log("Auth files cleared; persistent volume directory preserved for fresh pairing.");
                    } catch (e) {
                        console.error("Failed to remove session:", e);
                    }
                    scheduleReconnect(RECONNECT_DELAY);
                } else if (reason === DisconnectReason.restartRequired) {
                    console.log("Restart required, restarting...");
                    scheduleReconnect(RECONNECT_DELAY);
                } else if (reason === DisconnectReason.timedOut) {
                    const qrExpired = /QR refs attempts ended|qr.*attempt/i.test(String(lastDisconnect?.error?.message || ""));
                    if (qrExpired) {
                        console.log("Pairing QR expired before it was scanned; starting a fresh QR pairing window...");
                        addHeartbeatEvent("Pairing QR expired", "The QR code was not scanned in time. A fresh QR code will be generated.", "warning");
                        scheduleReconnect(RECONNECT_DELAY);
                    } else {
                        console.log("Connection timed out, reconnecting...");
                        scheduleReconnect(RECONNECT_DELAY * 2);
                    }
                } else {
                    console.log(
                        `Unknown disconnect reason: ${reason}, attempting reconnection...`,
                    );
                    scheduleReconnect(RECONNECT_DELAY);
                }
            }
        });

        // ---- WhatsApp event monitor ----
        // Once a minute, logs which WhatsApp events actually arrived. If the bot looks
        // online but never answers, this shows whether WhatsApp is delivering anything.
        // Optional: set DEAF_RESTART_MINUTES (for example 15) to reconnect automatically
        // when no WhatsApp event of any kind arrives for that long. Off by default.
        const eventCounts = {};
        const frameCounts = {};
        let lastEventAt = Date.now();
        const bufferState = { ticks: 0, buffering: false };
        // Raw stanza types WhatsApp sends us (message, receipt, notification, status, ack...).
        // Shows whether anything reaches the bot at all, even when no event fires.
        try {
            Prince.ws.on("frame", (frame) => {
                if (frame && typeof frame.tag === "string") frameCounts[frame.tag] = (frameCounts[frame.tag] || 0) + 1;
            });
        } catch (_) {}
        Prince.ev.process(async (events) => {
            for (const name of Object.keys(events)) eventCounts[name] = (eventCounts[name] || 0) + 1;
            lastEventAt = Date.now();
        });
        const DEAF_RESTART_MS = Math.max(0, Number(process.env.DEAF_RESTART_MINUTES || 0)) * 60 * 1000;
        const healthTimer = setInterval(() => {
            if (Prince !== thisPrince) { clearInterval(healthTimer); return; }
            if (!whatsappConnected) return;
            const names = Object.keys(eventCounts);
            const summary = names.length ? names.map((n) => `${n}=${eventCounts[n]}`).join(" ") : "NONE";
            names.forEach((n) => delete eventCounts[n]);
            const quietMin = Math.round((Date.now() - lastEventAt) / 60000);
            const frameNames = Object.keys(frameCounts);
            const frameSummary = frameNames.length ? frameNames.map((n) => `${n}=${frameCounts[n]}`).join(" ") : "NONE";
            frameNames.forEach((n) => delete frameCounts[n]);
            const released = releaseStuckEventBuffer(Prince.ev, bufferState);
            console.log(`[WA-HEALTH] events in the last minute: ${summary} | stanzas: ${frameSummary} | held back: ${bufferState.buffering ? "yes" : "no"} | busiest moment: ${loopLagMax} ms | quiet for ${quietMin} min`);
            loopLagMax = 0;
            if (released) console.warn("[WA-HEALTH] WhatsApp events had been held back for over a minute; released them now.");
            if (DEAF_RESTART_MS && Date.now() - lastEventAt > DEAF_RESTART_MS) {
                console.warn(`[WA-HEALTH] No WhatsApp events for ${quietMin} min; restarting the connection.`);
                clearInterval(healthTimer);
                whatsappConnected = false;
                heartbeatConnection = "Disconnected";
                reconnectAppendWindow = { sinceMs: Date.now(), untilMs: Date.now() + 10 * 60 * 1000 };
                const stale = Prince;
                Prince = null;
                teardownSocket(stale);
                lastSocket = null;
                scheduleReconnect(RECONNECT_DELAY);
            }
        }, 60000);
        healthTimer.unref?.();
        // Faster safety release: right after connecting, held-back messages (including your
        // commands) should not wait for the once-a-minute check above.
        const heldSeconds = Math.max(10, Number(process.env.RELEASE_HELD_EVENTS_SECONDS || 30) || 30);
        const heldState = { since: 0 };
        const heldTimer = setInterval(() => {
            if (Prince !== thisPrince) { clearInterval(heldTimer); return; }
            if (!whatsappConnected) { heldState.since = 0; return; }
            if (checkHeldEvents(Prince.ev, heldState, Date.now(), heldSeconds * 1000)) {
                console.warn(`[WA-HEALTH] WhatsApp events were held back for ${heldSeconds} seconds; released them now.`);
            }
        }, 5000);
        heldTimer.unref?.();

        if (String(config.PAIRING_NUMBER || "").trim() && !normalizePairingNumber(config.PAIRING_NUMBER)) {
            console.warn("PAIRING_NUMBER is invalid; QR login remains available. Use 6–15 international digits.");
        }

        Prince.ev.on("group-participants.update", async (update) => {
            try {
                const { id, participants, action } = update;
                if (!id || !participants || !participants.length) return;

                const welcomeEnabled = getGroupSetting(
                    id,
                    "WELCOME_MESSAGE",
                    "false",
                );
                const goodbyeEnabled = getGroupSetting(
                    id,
                    "GOODBYE_MESSAGE",
                    "false",
                );

                const isWelcomeOn =
                    welcomeEnabled === "true" || welcomeEnabled === "on";
                const isGoodbyeOn =
                    goodbyeEnabled === "true" || goodbyeEnabled === "on";

                if (action === "add" && isWelcomeOn) {
                    let groupMeta;
                    try {
                        groupMeta = await Prince.groupMetadata(id);
                    } catch (e) {
                        console.error(
                            "Welcome: Failed to get group metadata:",
                            e,
                        );
                        return;
                    }

                    const groupName = groupMeta.subject || "Group";
                    const groupDesc = groupMeta.desc || "No description";
                    const memberCount = groupMeta.participants?.length || 0;

                    for (const participant of participants) {
                        const userMention = `@${participant.split("@")[0]}`;
                        const customText = getGroupSetting(
                            id,
                            "WELCOME_TEXT",
                            "",
                        );

                        let welcomeMsg;
                        if (customText) {
                            let processed = customText
                                .replace(/{user}/gi, userMention)
                                .replace(/{group}/gi, groupName)
                                .replace(/{desc}/gi, groupDesc);
                            if (!processed.startsWith(userMention)) {
                                processed = `${userMention}\n${processed}`;
                            }
                            welcomeMsg = processed;
                        } else {
                            welcomeMsg = `👋 *Welcome to ${groupName}!*

Hey ${userMention}, welcome to the group!

📍 *Group:* ${groupName}
👥 *Members:* ${memberCount}
📝 *Description:* ${groupDesc}

_Enjoy your stay!_`;
                        }

                        let ppUrl;
                        try {
                            ppUrl = await Prince.profilePictureUrl(
                                participant,
                                "image",
                            );
                        } catch (e) {
                            ppUrl = null;
                        }

                        const welcomeCtx = {
                            ...getContextInfo(),
                            mentionedJid: [participant],
                        };

                        if (ppUrl) {
                            await Prince.sendMessage(id, {
                                image: { url: ppUrl },
                                caption: welcomeMsg,
                                mentions: [participant],
                                contextInfo: welcomeCtx,
                            });
                        } else {
                            await Prince.sendMessage(id, {
                                text: welcomeMsg,
                                mentions: [participant],
                                contextInfo: welcomeCtx,
                            });
                        }
                    }
                }

                if (action === "remove" && isGoodbyeOn) {
                    let groupMeta;
                    try {
                        groupMeta = await Prince.groupMetadata(id);
                    } catch (e) {
                        console.error(
                            "Goodbye: Failed to get group metadata:",
                            e,
                        );
                        return;
                    }

                    const groupName = groupMeta.subject || "Group";
                    const groupDesc = groupMeta.desc || "No description";
                    const memberCount = groupMeta.participants?.length || 0;

                    for (const participant of participants) {
                        const userMention = `@${participant.split("@")[0]}`;
                        const customText = getGroupSetting(
                            id,
                            "GOODBYE_TEXT",
                            "",
                        );

                        let goodbyeMsg;
                        if (customText) {
                            let processed = customText
                                .replace(/{user}/gi, userMention)
                                .replace(/{group}/gi, groupName)
                                .replace(/{desc}/gi, groupDesc);
                            if (!processed.startsWith(userMention)) {
                                processed = `${userMention}\n${processed}`;
                            }
                            goodbyeMsg = processed;
                        } else {
                            goodbyeMsg = `👋 *Goodbye!*

${userMention} has left *${groupName}*

👥 *Members remaining:* ${memberCount}

_We'll miss you!_`;
                        }

                        const goodbyeCtx = {
                            ...getContextInfo(),
                            mentionedJid: [participant],
                        };

                        await Prince.sendMessage(id, {
                            text: goodbyeMsg,
                            mentions: [participant],
                            contextInfo: goodbyeCtx,
                        });
                    }
                }
            } catch (err) {
                console.error("Group participants update error:", err);
            }
        });

        const cleanup = async () => {
            if (isShuttingDown) return;
            isShuttingDown = true;
            if (connectionStableTimer) clearTimeout(connectionStableTimer);
            connectionStableTimer = null;
            console.log("🛑 Shutdown signal — closing WhatsApp socket cleanly...");
            try { await Prince.end(); } catch (_) {}
            // Save the newest login and hand the lease over before the process exits, so the
            // next deployment starts from exactly this state.
            try {
                await Promise.race([
                    (async () => {
                        // Save the auto-reply memory and push the settings online before stopping.
                        try { if (typeof flushAutoReplyState === "function") flushAutoReplyState(); } catch (_) {}
                        try { await require("./mayel/cloudSync").pushNow(); } catch (_) {}
                        await waAuthPersistence.flush();
                        await waAuthPersistence.releaseLease();
                    })(),
                    new Promise((resolve) => setTimeout(resolve, 4000)),
                ]);
            } catch (_) {}
            if (store) store.destroy();
            setTimeout(() => process.exit(0), 500);
        };

        if (!shutdownHandlersRegistered) {
            process.on("SIGINT", cleanup);
            process.on("SIGTERM", cleanup);
            shutdownHandlersRegistered = true;
        }
    } catch (error) {
        startInProgress = false;
        // A socket created before the failure would otherwise stay connected with
        // incomplete handlers and block the replacement from working.
        teardownSocket(lastSocket);
        lastSocket = null;
        Prince = null;
        addHeartbeatEvent("Bot startup failed", error?.message || error, "error");
        console.error("Socket initialization error:", error);
        scheduleReconnect(RECONNECT_DELAY);
    }
}

function scheduleReconnect(requestedDelay = RECONNECT_DELAY) {
    if (isShuttingDown || reconnectTimer || startInProgress) return;
    if (reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
        console.error("Max reconnection attempts reached. Exiting...");
        process.exit(1);
    }

    reconnectAttempts++;
    const delay = Math.min(
        Math.max(requestedDelay, RECONNECT_DELAY) * Math.pow(2, reconnectAttempts - 1),
        300000,
    );

    console.log(
        `Reconnection attempt ${reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS} in ${delay}ms...`,
    );

    reconnectTimer = setTimeout(async () => {
        reconnectTimer = null;
        try {
            await startPrince();
        } catch (error) {
            console.error("Reconnection failed:", error);
            scheduleReconnect(RECONNECT_DELAY);
        }
    }, delay);
}

setTimeout(async () => {
    try {
        await loadSession();
    } catch (error) {
        console.error("WhatsApp auth initialization failed; check WA_AUTH_DIR and SESSION_ID if configured:", error?.message || error);
        return;
    }
    // Persistent login: one copy at a time. A second copy of the bot (an old deployment,
    // another hosting platform) waits here instead of fighting the first one for the login.
    // WA_LEASE=off disables this check.
    if (persistenceConfigured && String(process.env.WA_LEASE || "").toLowerCase() !== "off") {
        try {
            await waAuthPersistence.acquireLease({
                onWait: (holder) => console.log(`[WA-AUTH] Another copy of this bot (${holder}) is already using this WhatsApp login. Stop it, or wait: this copy starts when it stops.`),
            });
            waAuthPersistence.startLeaseRenewal({
                onLost: () => {
                    console.error("[WA-AUTH] Another copy took over this WhatsApp login. Stopping this copy so two bots do not fight over one login.");
                    process.exit(1);
                },
            });
            console.log("[WA-AUTH] Login lease acquired: this is the only copy using this WhatsApp login.");
        } catch (error) {
            console.error("[WA-AUTH] Login lease check unavailable, continuing without it:", error?.message || error);
        }
    }
    try {
        // RESET_WA_SESSION=<any text>: one-time clean slate. Clears the saved WhatsApp login
        // (local files and the database copy) so the bot can be paired again. It runs once
        // per value, so it is safe to leave the variable in place; use a new value to repeat.
        if (String(process.env.RESET_WA_SESSION || "").trim()) {
            try {
                const done = await waAuthPersistence.reset(process.env.RESET_WA_SESSION);
                console.log(done
                    ? "[WA-AUTH] RESET_WA_SESSION applied: the saved WhatsApp login was cleared. Pair the bot again now."
                    : "[WA-AUTH] RESET_WA_SESSION was already applied for this value; the saved login was kept.");
            } catch (error) {
                console.error("[WA-AUTH] RESET_WA_SESSION failed:", error?.message || error);
            }
        }
        const authResult = await waAuthPersistence.initialize();
        console.log(`[WA-AUTH] Auth storage identity: ${waAuthId}; mode: ${authResult?.mode || "unknown"}; revision: ${authResult?.revision ?? 0}.`);
        waAuthPersistence.startReconcileTimer();
    } catch (error) {
        const localCredsExist = await require("fs/promises").access(require("path").join(sessionDir, "creds.json")).then(() => true, () => false);
        console.error("[WA-AUTH] Encrypted database restore unavailable:", error?.message || error);
        if (!localCredsExist) {
            console.error("[WA-AUTH] No local auth copy is available; refusing to start a new pairing session.");
            console.error("[WA-AUTH] To keep the WhatsApp login across redeploys and hosts, set the SAME MONGODB_URI, MONGODB_DB, OWNER_NUMBER and WA_AUTH_ENCRYPTION_KEY on every host.");
            console.error("[WA-AUTH] Create a key once with:  node -e \"console.log(require('crypto').randomBytes(32).toString('hex'))\"  and never change it afterwards.");
            return;
        }
        console.warn("[WA-AUTH] Continuing with the preserved local auth copy; no database restore was applied.");
    }
    if (!persistenceConfigured) {
        console.warn("[WA-AUTH] WARNING: MONGODB_URI is not set. The WhatsApp login is stored only on this host's disk and is LOST on every redeploy or restart on hosts without a persistent volume. Set MONGODB_URI and WA_AUTH_ENCRYPTION_KEY.");
    }
    try { await cloudSync.restore(require("./mayel/gmdSudoUtil").db); } catch (e) { console.error("[CLOUD]", e.message); }
    startPrince().catch((err) => {
        console.error("Initialization error:", err);
        scheduleReconnect(RECONNECT_DELAY);
    });
}, 5000);
