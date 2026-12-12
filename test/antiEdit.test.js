const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const source = fs.readFileSync(require.resolve("../index"), "utf8");
const start = source.indexOf("function getEditInfo(message) {");
const end = source.indexOf("\nconst {", start);
const { getEditInfo } = vm.runInNewContext(
    `${source.slice(start, end)}\n({ getEditInfo });`,
);

const editedText = { conversation: "edited text" };

test("extracts protocol edits from the normal upsert shape", () => {
    const result = getEditInfo({
        protocolMessage: {
            type: 14,
            key: { id: "ORIGINAL-1", remoteJid: "123@s.whatsapp.net" },
            editedMessage: editedText,
        },
    });
    assert.equal(result.originalId, "ORIGINAL-1");
    assert.equal(result.newMessage.conversation, "edited text");
});







test("sends a before/after anti-edit notification to the configured owner", async () => {
    const fs = require("node:fs");
    const helperSource = fs.readFileSync(require.resolve("../mayel/gmdFunctions2"), "utf8");
    const start = helperSource.indexOf("const PrinceAntiEdit = async (Prince, info) => {");
    const end = helperSource.indexOf("// ---- end anti-edit ----", start);
    assert.ok(start >= 0 && end > start, "PrinceAntiEdit implementation must exist");
    const implementation = helperSource.slice(start, end);
    const sent = [];
    const sandbox = {
        extractText: (message) => message?.conversation || message?.extendedTextMessage?.text || "",
        toMentionJid: (jid) => jid,
        mentionTag: (jid) => "@" + String(jid || "").split("@")[0],
        sendOwnerMessage: async (Prince, jid, payload) => Prince.sendMessage(jid, payload),
    };
    vm.runInNewContext(implementation + "\nthis.PrinceAntiEdit = PrinceAntiEdit;", sandbox);
    const Prince = {
        sendMessage: async (jid, payload) => sent.push({ jid, payload }),
    };
    await sandbox.PrinceAntiEdit(Prince, {
        chatJid: "123@g.us",
        groupName: "Regression Group",
        sender: "456@s.whatsapp.net",
        oldMessage: { conversation: "before edit" },
        newMessage: { conversation: "after edit" },
        botOwnerJid: "999@s.whatsapp.net",
    });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].jid, "999@s.whatsapp.net");
    assert.match(sent[0].payload.text, /before edit/);
    assert.match(sent[0].payload.text, /after edit/);
});


test("detects an edit protocol with a nested message wrapper", () => {
    const result = getEditInfo({
        protocolMessage: {
            type: 14,
            key: { id: "ORIGINAL-MERGED-PROTOCOL", remoteJid: "123@s.whatsapp.net" },
            editedMessage: { message: editedText },
        },
    });
    assert.equal(result.originalId, "ORIGINAL-MERGED-PROTOCOL");
    assert.equal(result.newMessage.message.conversation, "edited text");
});

test("detects an edit wrapped in editedMessage and ignores ordinary messages", () => {
    const wrapped = getEditInfo({
        editedMessage: { message: { protocolMessage: { type: "MESSAGE_EDIT", key: { id: "WRAPPED-1" }, editedMessage: editedText } } },
    });
    assert.equal(wrapped.originalId, "WRAPPED-1");
    assert.equal(getEditInfo({ conversation: "hello" }), null);
});
