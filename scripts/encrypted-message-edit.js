"use strict";

// Compatibility port for prince-baileys 51904d2138d1db4bea4d5d66dd5fade76f508a85.
const { proto } = require("../../WAProto");
const { aesDecryptGCM, hmacSign } = require("./crypto");
const { toNumber } = require("./generics");
const { globalLidMapping } = require("./lid-mapping");

const EDIT_TYPE = proto.Message.SecretEncryptedMessage.SecretEncType.MESSAGE_EDIT;

const isEncryptedMessageEdit = (content) =>
  content?.secretEncryptedMessage?.secretEncType === EDIT_TYPE;

function normalizeUserJid(jid) {
  if (typeof jid !== "string" || !jid.includes("@")) return null;
  const [user, server] = jid.split("@");
  if (server !== "s.whatsapp.net" && server !== "lid") return null;
  return user.split(":")[0] + "@" + server;
}

function unique(values) {
  return [...new Set(values.map(normalizeUserJid).filter(Boolean))];
}

function expandJids(values) {
  const candidates = unique(values);
  for (const jid of [...candidates]) {
    try {
      const alternate = jid.endsWith("@lid")
        ? globalLidMapping.getPnFromLid(jid)
        : globalLidMapping.getLidFromPn(jid);
      const normalized = normalizeUserJid(alternate);
      if (normalized && !candidates.includes(normalized)) candidates.push(normalized);
    } catch (_) {
      // Older fork mapping is optional; retain the received addressing form.
    }
  }
  return candidates;
}

function decryptMessageEdit(envelope, context) {
  const { encPayload, encIv } = envelope;
  const { originalMsgId, originalSenderJid, editorJid, messageSecret } = context;
  if (!(messageSecret instanceof Uint8Array) || messageSecret.byteLength !== 32) {
    throw new Error("Invalid original message secret");
  }
  if (!encPayload?.length || encIv?.length !== 12) {
    throw new Error("Invalid encrypted edit payload");
  }

  const info = Buffer.concat([
    Buffer.from(originalMsgId),
    Buffer.from(originalSenderJid),
    Buffer.from(editorJid),
    Buffer.from("Message Edit"),
    Buffer.from([1])
  ]);
  const extractedKey = hmacSign(messageSecret, new Uint8Array(32), "sha256");
  const decryptionKey = hmacSign(info, extractedKey, "sha256");
  const plaintext = aesDecryptGCM(encPayload, decryptionKey, encIv, new Uint8Array(0));
  return proto.Message.decode(plaintext);
}

async function processEncryptedMessageEdit({ message, envelope, getMessage, meId, meLid, logger }) {
  const targetKey = envelope?.targetMessageKey;
  if (
    envelope?.secretEncType !== EDIT_TYPE ||
    !targetKey?.id ||
    !envelope.encPayload?.length ||
    envelope.encIv?.length !== 12 ||
    typeof getMessage !== "function"
  ) return undefined;

  // The sender of an edit is also the author of the original message.
  // Keep the lookup scoped to the current chat and direction; getMessage must
  // return the original message with messageContextInfo.messageSecret intact.
  const remoteJids = expandJids([message.key.remoteJid, message.key.senderLid, message.key.senderPn]);
  const participantValues = [message.key.participant, message.key.participantLid, message.key.participantPn].filter(Boolean);
  const participantJids = participantValues.length ? expandJids(participantValues) : [undefined];
  if (!remoteJids.length) remoteJids.push(message.key.remoteJid);
  if (!participantJids.length) participantJids.push(message.key.participant);

  let original;
  let originalKey;
  for (const remoteJid of remoteJids) {
    for (const participant of participantJids) {
      const candidateKey = {
        ...message.key,
        id: targetKey.id,
        remoteJid,
        ...(participant ? { participant } : {})
      };
      try {
        original = await getMessage(candidateKey);
      } catch (err) {
        logger?.debug?.({ err }, "original-message lookup candidate failed");
      }
      if (original) {
        originalKey = candidateKey;
        break;
      }
    }
    if (original) break;
  }
  if (!original || !originalKey) {
    logger?.debug?.("original message not found for encrypted edit");
    return undefined;
  }

  const messageSecret = original?.messageContextInfo?.messageSecret;
  if (!(messageSecret instanceof Uint8Array) || messageSecret.byteLength !== 32) {
    logger?.debug?.({ foundOriginal: !!original, secretLength: messageSecret?.byteLength },
      "encrypted edit unavailable because original message secret is missing");
    return undefined;
  }

  const editorJids = message.key.fromMe
    ? [meId, meLid]
    : [message.key.participant, message.key.participantLid, message.key.participantPn, message.key.senderLid, message.key.senderPn, message.key.remoteJid];
  const originalSenderJids = targetKey.fromMe
    ? [meId, meLid]
    : [targetKey.participant, targetKey.remoteJid, ...editorJids];
  const editors = expandJids(editorJids);
  const originalSenders = expandJids(originalSenderJids);

  let decoded;
  let lastError;
  for (const sender of originalSenders) {
    for (const editor of editors) {
      try {
        decoded = decryptMessageEdit(envelope, {
          originalMsgId: targetKey.id,
          originalSenderJid: sender,
          editorJid: editor,
          messageSecret
        });
        break;
      } catch (err) {
        lastError = err;
      }
    }
    if (decoded) break;
  }

  if (!decoded) {
    logger?.debug?.({ err: lastError }, "encrypted message edit could not be decrypted");
    return undefined;
  }

  const protocolMessage = decoded.protocolMessage;
  if (
    protocolMessage?.type !== proto.Message.ProtocolMessage.Type.MESSAGE_EDIT ||
    !protocolMessage.editedMessage ||
    (protocolMessage.key?.id && protocolMessage.key.id !== targetKey.id)
  ) {
    logger?.warn?.({ type: protocolMessage?.type, hasEditedMessage: !!protocolMessage?.editedMessage },
      "decrypted encrypted edit contained an invalid protocol message");
    return undefined;
  }

  return {
    key: originalKey,
    update: {
      message: { editedMessage: { message: protocolMessage.editedMessage } },
      messageTimestamp: protocolMessage.timestampMs
        ? Math.floor(toNumber(protocolMessage.timestampMs) / 1000)
        : message.messageTimestamp
    }
  };
}

module.exports = { isEncryptedMessageEdit, decryptMessageEdit, processEncryptedMessageEdit };
