const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const source = fs.readFileSync(require.resolve("../index"), "utf8");
const start = source.indexOf("function getEditInfo(message, fallbackKey) {");
const end = source.indexOf("\nconst {", start);
const { getEditInfo, getEditUpdateInfo } = vm.runInNewContext(
    `${source.slice(start, end)}\n({ getEditInfo, getEditUpdateInfo });`,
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

test("extracts edits merged into messages.upsert by the event buffer", () => {
    const result = getEditInfo(
        { editedMessage: { message: editedText } },
        { id: "ORIGINAL-MERGED", remoteJid: "123@s.whatsapp.net" },
    );
    assert.equal(result.originalId, "ORIGINAL-MERGED");
    assert.equal(result.newMessage, editedText);
});

test("extracts messages.update edits using the protocol key", () => {
    const result = getEditUpdateInfo({
        key: { id: "UPDATE-ID", remoteJid: "wrong@s.whatsapp.net" },
        update: {
            message: {
                protocolMessage: {
                    type: "MESSAGE_EDIT",
                    key: { id: "ORIGINAL-2", remoteJid: "123@g.us", participant: "456@s.whatsapp.net" },
                    editedMessage: { message: editedText },
                },
            },
        },
    });
    assert.equal(result.originalId, "ORIGINAL-2");
    assert.equal(result.chatJid, "123@g.us");
    assert.equal(result.newMessage.conversation, "edited text");
});

test("accepts a direct editedMessage wrapper", () => {
    const result = getEditUpdateInfo({
        update: {
            message: {
                protocolMessage: {
                    type: 14,
                    key: { id: "ORIGINAL-3", remoteJid: "123@s.whatsapp.net" },
                    editedMessage: editedText,
                },
            },
        },
    });
    assert.equal(result.newMessage, editedText);
});

test("extracts the exact Prince-baileys messages.update payload", () => {
    const result = getEditUpdateInfo({
        key: {
            id: "ORIGINAL-4",
            remoteJid: "123@g.us",
            participant: "456@s.whatsapp.net",
        },
        update: {
            message: {
                editedMessage: {
                    message: editedText,
                },
            },
        },
    });
    assert.equal(result.originalId, "ORIGINAL-4");
    assert.equal(result.chatJid, "123@g.us");
    assert.equal(result.newMessage, editedText);
});
