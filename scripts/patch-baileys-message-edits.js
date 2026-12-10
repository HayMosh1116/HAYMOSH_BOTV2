"use strict";

const fs = require("node:fs");
const path = require("node:path");

function replaceExactlyOnce(source, before, after, label) {
  const count = source.split(before).length - 1;
  if (count !== 1) {
    if (source.includes(label)) return source;
    throw new Error("Cannot safely patch prince-baileys: expected one " + label + " anchor, found " + count);
  }
  return source.replace(before, after);
}

function patch() {
  const entry = require.resolve("prince-baileys");
  const packageRoot = path.dirname(path.dirname(entry));
  const dependency = require(path.join(packageRoot, "package.json"));
  if (dependency.name !== "gifted-baileys" || dependency.version !== "2.5.8") {
    throw new Error("Expected the pinned gifted-baileys 2.5.8 fork; found " + dependency.name + " " + dependency.version);
  }
  const utilsDir = path.join(packageRoot, "lib", "Utils");
  const socketDir = path.join(packageRoot, "lib", "Socket");
  const processPath = path.join(utilsDir, "process-message.js");
  const chatsPath = path.join(socketDir, "chats.js");
  const decodePath = path.join(utilsDir, "decode-wa-message.js");

  for (const file of [processPath, chatsPath, decodePath]) {
    if (!fs.existsSync(file)) throw new Error("Unsupported prince-baileys layout: " + file);
  }

  // The offline-node queue sets isProcessing=true and only clears it after the loop finishes.
  // One node that throws (for example "No sessions") leaves it true forever, so every later
  // offline node is queued but never processed and WhatsApp events stay held back.
  const recvPath = path.join(socketDir, "messages-recv.js");
  if (!fs.existsSync(recvPath)) throw new Error("Unsupported prince-baileys layout: " + recvPath);
  let recvSource = fs.readFileSync(recvPath, "utf8");
  if (!recvSource.includes("HAYWHY_OFFLINE_QUEUE_RESILIENT")) {
    recvSource = replaceExactlyOnce(
      recvSource,
      "                    await nodeProcessor(node);\n                }\n                isProcessing = false;\n            };\n            promise().catch(error => onUnexpectedError(error, 'processing offline nodes'));",
      "                    try {\n                        await nodeProcessor(node);\n                    }\n                    catch (error) {\n                        onUnexpectedError(error, 'processing offline nodes');\n                    }\n                }\n                isProcessing = false;\n            }; // HAYWHY_OFFLINE_QUEUE_RESILIENT\n            promise().catch(error => { isProcessing = false; onUnexpectedError(error, 'processing offline nodes'); });",
      "offline queue"
    );
    fs.writeFileSync(recvPath, recvSource);
  }

  let processSource = fs.readFileSync(processPath, "utf8");
  if (!processSource.includes("HAYWHY_ENCRYPTED_EDIT_COMPAT")) {
    processSource = replaceExactlyOnce(
      processSource,
      'const crypto_1 = require("./crypto");',
      'const crypto_1 = require("./crypto");\nconst encrypted_edit_1 = require("./encrypted-message-edit"); // HAYWHY_ENCRYPTED_EDIT_COMPAT',
      "process-message crypto import"
    );
    processSource = replaceExactlyOnce(
      processSource,
      '!(normalizedContent === null || normalizedContent === void 0 ? void 0 : normalizedContent.pollUpdateMessage));',
      '!(normalizedContent === null || normalizedContent === void 0 ? void 0 : normalizedContent.pollUpdateMessage) &&\n        !(0, encrypted_edit_1.isEncryptedMessageEdit)(normalizedContent));',
      "real-message filter"
    );
    processSource = replaceExactlyOnce(
      processSource,
      'const processMessage = async (message, { shouldProcessHistoryMsg, placeholderResendCache, ev, creds, keyStore, logger, options }) => {',
      'const processMessage = async (message, { shouldProcessHistoryMsg, placeholderResendCache, ev, creds, keyStore, logger, options, getMessage }) => {',
      "processMessage options"
    );
    processSource = replaceExactlyOnce(
      processSource,
      '    const protocolMsg = content === null || content === void 0 ? void 0 : content.protocolMessage;\n    if (protocolMsg) {',
      '    const protocolMsg = content === null || content === void 0 ? void 0 : content.protocolMessage;\n    if ((0, encrypted_edit_1.isEncryptedMessageEdit)(content)) {\n        try {\n            const update = await (0, encrypted_edit_1.processEncryptedMessageEdit)({ message, envelope: content.secretEncryptedMessage, getMessage, meId, meLid: creds.me?.lid, logger });\n            if (update) ev.emit("messages.update", [update]);\n        }\n        catch (err) {\n            logger?.warn?.({ err }, "encrypted message edit processing failed");\n        }\n    }\n    if (protocolMsg) {',
      "encrypted edit dispatch"
    );
    fs.writeFileSync(processPath, processSource);
  }

  let chatsSource = fs.readFileSync(chatsPath, "utf8");
  if (!chatsSource.includes("HAYWHY_ENCRYPTED_EDIT_COMPAT")) {
    chatsSource = replaceExactlyOnce(
      chatsSource,
      '                options: config.options\n            })',
      '                options: config.options,\n                getMessage: config.getMessage // HAYWHY_ENCRYPTED_EDIT_COMPAT\n            })',
      "process-message getMessage option"
    );
    fs.writeFileSync(chatsPath, chatsSource);
  }

  let decodeSource = fs.readFileSync(decodePath, "utf8");
  if (!decodeSource.includes("HAYWHY_PRESERVE_OUTER_MESSAGE_SECRET")) {
    decodeSource = replaceExactlyOnce(
      decodeSource,
      '                        msg = ((_a = msg.deviceSentMessage) === null || _a === void 0 ? void 0 : _a.message) || msg;',
      '                        const outerMessageContextInfo = msg.messageContextInfo;\n                        msg = ((_a = msg.deviceSentMessage) === null || _a === void 0 ? void 0 : _a.message) || msg;\n                        if (outerMessageContextInfo?.messageSecret && !msg.messageContextInfo?.messageSecret) {\n                            msg.messageContextInfo = { ...msg.messageContextInfo, messageSecret: outerMessageContextInfo.messageSecret };\n                        } // HAYWHY_PRESERVE_OUTER_MESSAGE_SECRET',
      "linked-device message unwrap"
    );
    fs.writeFileSync(decodePath, decodeSource);
  }

  const helperPath = path.join(utilsDir, "encrypted-message-edit.js");
  const helper = path.join(__dirname, "encrypted-message-edit.js");
  fs.copyFileSync(helper, helperPath);
  console.log("[HAYWHY] Encrypted message-edit compatibility patch applied.");
}

try {
  patch();
} catch (err) {
  console.error("[HAYWHY] Failed to patch pinned prince-baileys safely:", err.message);
  process.exitCode = 1;
}
