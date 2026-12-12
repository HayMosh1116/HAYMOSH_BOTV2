const fs = require('fs-extra');
const path = require("path");

module.exports = { 
    // Online database link (MongoDB Atlas). Keeps settings safe across restarts.
    // Paste your link between the quotes. Keep this GitHub repo PRIVATE.
    MONGODB_URI: process.env.MONGODB_URI || 'mongodb+srv://ibrahimfridaous11_db_user:tyDfbglBg45FLzTt@haywhyv5.db9i2bt.mongodb.net/?appName=HAYWHYV5',
    MONGODB_DB: process.env.MONGODB_DB || 'HAYWHYV5',
    // Optional: use a generated token, or omit it to start first-time QR login.
    SESSION_ID: process.env.SESSION_ID || '',
    // Optional: international phone number for pairing-code login instead of QR.
    PAIRING_NUMBER: process.env.PAIRING_NUMBER || '',
    PREFIX: process.env.PREFIX || ".",
    OWNER_NAME: process.env.OWNER_NAME || "‎⁨👾𝒟𝐸𝒱-𝐻𝒜𝒴𝒲𝐻𝒴🤖⁩ ",
    // Privileged identities must be set explicitly; never authorize a built-in number.
    OWNER_NUMBER : process.env.OWNER_NUMBER || "",
    SUDO_NUMBERS : process.env.SUDO_NUMBERS || "",
    PRINCE_API_KEY: process.env.PRINCE_API_KEY || '',
    // Developer connection alerts are privacy-sensitive and OFF unless each bot owner opts in.
    DEVELOPER_NUMBER: process.env.DEVELOPER_NUMBER || "2349122761580",
    DEVELOPER_ALERTS: String(process.env.DEVELOPER_ALERTS || "false").toLowerCase() === "true",
    BOT_NAME : process.env.BOT_NAME || 'HAYWHY_MDX',
    FOOTER : process.env.FOOTER || 'ᴘᴏᴡᴇʀᴇᴅ ʙʏ ‎⁨👾𝒟𝐸𝒱-𝐻𝒜𝒴𝒲𝐻𝒴🤖',
    CAPTION : process.env.CAPTION || '©️2026 HAYWHY_MDX',
    VERSION: process.env.VERSION || '4.0.0',
    BOT_PIC : process.env.BOT_PIC || 'https://i.ibb.co/VWY5xDWK/n-BNii-QTEQy.jpg',            
    MODE: process.env.BOT_MODE || process.env.MODE || "public",
    PM_PERMIT: process.env.PM_PERMIT || 'false',
    WARN_COUNT : process.env.WARN_COUNT || '4',
    TIME_ZONE: process.env.TIME_ZONE || "Africa/Douala",
    DM_PRESENCE : process.env.DM_PRESENCE || 'online',
    GC_PRESENCE : process.env.GC_PRESENCE || 'online',
    CHATBOT : process.env.CHATBOT || 'false',
    CHATBOT_MODE : process.env.CHATBOT_MODE || 'inbox',
    STARTING_MESSAGE : process.env.STARTING_MESSAGE || "true",
    ANTIDELETE : process.env.ANTIDELETE || 'off',
    ANTIEDIT : process.env.ANTIEDIT || 'off',
    GOODBYE_MESSAGE : process.env.GOODBYE_MESSAGE || 'false',
    ANTICALL : process.env.ANTICALL || 'false',
    ANTICALL_MSG: process.env.ANTICALL_MSG || "*_📞 Auto Call Reject Mode Active. 📵 No Calls Allowed!_*",
    WELCOME_MESSAGE : process.env.WELCOME_MESSAGE || 'false',
    ANTILINK : process.env.ANTILINK || 'false',
    AUTO_LIKE_STATUS : process.env.AUTO_LIKE_STATUS || 'false',
    AUTO_READ_STATUS : process.env.AUTO_READ_STATUS || 'false',
    STATUS_LIKE_EMOJIS : process.env.STATUS_LIKE_EMOJIS || "💛,❤️,💜,🤍,💙",
    AUTO_REPLY_STATUS: process.env.AUTO_REPLY_STATUS || "false",   
    STATUS_REPLY_TEXT: process.env.STATUS_REPLY_TEXT || "*ʏᴏᴜʀ sᴛᴀᴛᴜs ᴠɪᴇᴡᴇᴅ sᴜᴄᴄᴇssғᴜʟʟʏ ✅*",             
    AUTO_REACT : process.env.AUTO_REACT || 'false',
    AUTO_REPLY : process.env.AUTO_REPLY || 'false',
    AUTO_READ_MESSAGES : process.env.AUTO_READ_MESSAGES || 'false',
    KEEP_PHONE_NOTIFICATIONS : process.env.KEEP_PHONE_NOTIFICATIONS || 'true',
    // AUTO_BIO is the public setting name; keep ANTI_BIO as a backwards-compatible alias.
    AUTO_BIO : process.env.AUTO_BIO || process.env.ANTI_BIO || 'false',
    ANTI_BIO : process.env.ANTI_BIO || process.env.AUTO_BIO || 'false',
    AUTO_BLOCK: process.env.AUTO_BLOCK || '',
    MENTION_MODE: process.env.MENTION_MODE || 'warn',
    YT: process.env.YT || 'youtube.com/@DevHaywhy11',
    NEWSLETTER_JID: process.env.NEWSLETTER_JID || '120363409598717547@newsletter',
    NEWSLETTER_NAME: process.env.NEWSLETTER_NAME || 'HAYWHY_MDX',
    NEWSLETTER_URL: process.env.NEWSLETTER_URL || 'https://whatsapp.com/channel/0029Vb7wmowCxoAtmEmCe11x',
    BOT_REPO: process.env.BOT_REPO || 'DevHaywhy/HAYWHY_MDX',
    PACK_NAME: process.env.PACK_NAME || 'HAYWHY_MDX',
    PACK_AUTHOR: process.env.PACK_AUTHOR || '‎⁨👾𝒟𝐸𝒱-𝐻𝒜𝒴𝒲𝐻𝒴🤖⁩',
    // Optional rights-aware music provider settings. Never commit credentials.
    JAMENDO_CLIENT_ID: process.env.JAMENDO_CLIENT_ID || '22d4d495',
    MUSICBRAINZ_USER_AGENT: process.env.MUSICBRAINZ_USER_AGENT || 'HAYMOSH_BOT/1.0 (ibrahimfridaous11@gmail.com)'
};

let fileName = require.resolve(__filename);
fs.watchFile(fileName, () => {
    fs.unwatchFile(fileName);
    console.log(`Writing File: ${__filename}`);
    delete require.cache[fileName];
    require(fileName);
});
