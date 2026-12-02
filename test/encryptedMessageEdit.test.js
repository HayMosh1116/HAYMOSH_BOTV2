"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const path = require("node:path");

const packageRoot = path.dirname(path.dirname(require.resolve("prince-baileys")));
const { proto } = require(path.join(packageRoot, "WAProto"));
const { globalLidMapping } = require(path.join(packageRoot, "lib", "Utils", "lid-mapping"));
const {
  decryptMessageEdit,
  processEncryptedMessageEdit
} = require(path.join(packageRoot, "lib", "Utils", "encrypted-message-edit"));

function encryptEdit(protocolMessage, secret, originalMsgId, senderJid, editorJid) {
  const info = Buffer.concat([
    Buffer.from(originalMsgId),
    Buffer.from(senderJid),
    Buffer.from(editorJid),
    Buffer.from("Message Edit"),
    Buffer.from([1])
  ]);
  const key0 = crypto.createHmac("sha256", Buffer.alloc(32)).update(secret).digest();
  const key = crypto.createHmac("sha256", key0).update(info).digest();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.alloc(0));
  const plain = proto.Message.encode({ protocolMessage }).finish();
  const encrypted = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
  return { encPayload: encrypted, encIv: iv };
}

test("decrypts a valid encrypted MESSAGE_EDIT envelope", () => {
  const secret = Buffer.alloc(32, 9);
  const jid = "2348012345678@s.whatsapp.net";
  const originalId = "ORIGINAL-EDIT-1";
  const editedMessage = { conversation: "updated text" };
  const protocolMessage = {
    type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
    key: { id: originalId },
    editedMessage,
    timestampMs: 1800000000000
  };
  const envelope = encryptEdit(protocolMessage, secret, originalId, jid, jid);
  const decoded = decryptMessageEdit(envelope, {
    originalMsgId: originalId,
    originalSenderJid: jid,
    editorJid: jid,
    messageSecret: secret
  });
  assert.equal(decoded.protocolMessage.editedMessage.conversation, "updated text");
});

test("emits the normal messages.update shape for an encrypted edit", async () => {
  const secret = Buffer.alloc(32, 5);
  const jid = "2348012345678@s.whatsapp.net";
  const originalId = "ORIGINAL-EDIT-2";
  const protocolMessage = {
    type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
    key: { id: originalId },
    editedMessage: { conversation: "new version" },
    timestampMs: 1800000000000
  };
  const envelope = {
    ...encryptEdit(protocolMessage, secret, originalId, jid, jid),
    secretEncType: proto.Message.SecretEncryptedMessage.SecretEncType.MESSAGE_EDIT,
    targetMessageKey: { id: originalId, remoteJid: jid, fromMe: false }
  };
  const message = {
    key: { id: "EDIT-ENVELOPE", remoteJid: jid, fromMe: false },
    messageTimestamp: 1800000000
  };
  const update = await processEncryptedMessageEdit({
    message,
    envelope,
    getMessage: async (key) => {
      assert.equal(key.id, originalId);
      assert.equal(key.remoteJid, jid);
      assert.equal(key.fromMe, false);
      return { messageContextInfo: { messageSecret: secret } };
    },
    meId: "2348999999999@s.whatsapp.net"
  });
  assert.equal(update.key.id, originalId);
  assert.equal(update.update.message.editedMessage.message.conversation, "new version");
});

test("gracefully skips an encrypted edit when the original secret is unavailable", async () => {
  const secret = Buffer.alloc(32, 2);
  const jid = "2348012345678@s.whatsapp.net";
  const originalId = "ORIGINAL-EDIT-3";
  const protocolMessage = {
    type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
    key: { id: originalId },
    editedMessage: { conversation: "cannot recover" }
  };
  const envelope = {
    ...encryptEdit(protocolMessage, secret, originalId, jid, jid),
    secretEncType: proto.Message.SecretEncryptedMessage.SecretEncType.MESSAGE_EDIT,
    targetMessageKey: { id: originalId }
  };
  const result = await processEncryptedMessageEdit({
    message: { key: { id: "EDIT-3", remoteJid: jid, fromMe: false } },
    envelope,
    getMessage: async () => ({ conversation: "old text" }),
    meId: "2348999999999@s.whatsapp.net"
  });
  assert.equal(result, undefined);
});


test("uses the pinned fork's PN/LID mapping for scoped original-message lookup", async () => {
  const secret = Buffer.alloc(32, 7);
  const lid = "123456789012345@lid";
  const pn = "2348012345678@s.whatsapp.net";
  const originalId = "ORIGINAL-EDIT-LID";
  globalLidMapping.set(lid, pn);
  try {
    const protocolMessage = {
      type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
      key: { id: originalId },
      editedMessage: { conversation: "LID addressed edit" },
      timestampMs: 1800000000000
    };
    const envelope = {
      ...encryptEdit(protocolMessage, secret, originalId, lid, lid),
      secretEncType: proto.Message.SecretEncryptedMessage.SecretEncType.MESSAGE_EDIT,
      targetMessageKey: { id: originalId, remoteJid: lid, fromMe: false }
    };
    const lookedUp = [];
    const update = await processEncryptedMessageEdit({
      message: {
        key: {
          id: "EDIT-ENVELOPE-LID",
          remoteJid: lid,
          senderLid: lid,
          senderPn: pn,
          fromMe: false
        },
        messageTimestamp: 1800000000
      },
      envelope,
      getMessage: async (key) => {
        lookedUp.push(key.remoteJid);
        return key.remoteJid === pn
          ? { messageContextInfo: { messageSecret: secret } }
          : undefined;
      },
      meId: "2348999999999@s.whatsapp.net"
    });
    assert.ok(lookedUp.includes(pn));
    assert.equal(update.key.remoteJid, pn);
    assert.equal(update.update.message.editedMessage.message.conversation, "LID addressed edit");
  } finally {
    globalLidMapping.clear();
  }
});
