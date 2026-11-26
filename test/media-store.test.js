import assert from "node:assert/strict";
import test from "node:test";
import { inspectMessageContent } from "../src/gateway/media-store.js";

test("inspectMessageContent preserves first-time group messages piggybacking senderKeyDistributionMessage", () => {
  // 1. Plain conversation + senderKeyDistributionMessage (typical 1st group message from a new user)
  const firstConv = inspectMessageContent({
    conversation: "!agent halo pertama kali",
    senderKeyDistributionMessage: {
      groupId: "123456@g.us",
      axolotlSenderKeyDistributionMessage: Buffer.from("key")
    },
    messageContextInfo: {}
  });
  assert.equal(firstConv.ignored, false);
  assert.equal(firstConv.text, "!agent halo pertama kali");

  // 2. extendedTextMessage (with quote) + senderKeyDistributionMessage
  const firstExt = inspectMessageContent({
    extendedTextMessage: {
      text: "!ai cek ini dong",
      contextInfo: { stanzaId: "Q123", participant: "628111@s.whatsapp.net" }
    },
    senderKeyDistributionMessage: { groupId: "123456@g.us" }
  });
  assert.equal(firstExt.ignored, false);
  assert.equal(firstExt.text, "!ai cek ini dong");
  assert.equal(firstExt.contextInfo?.stanzaId, "Q123");

  // 3. imageMessage + senderKeyDistributionMessage
  const firstImg = inspectMessageContent({
    imageMessage: { caption: "!agent analisa gambar ini", mimetype: "image/jpeg", fileLength: 2048 },
    senderKeyDistributionMessage: { groupId: "123456@g.us" }
  });
  assert.equal(firstImg.ignored, false);
  assert.equal(firstImg.text, "!agent analisa gambar ini");
  assert.equal(firstImg.media?.mediaType, "image");
});

test("inspectMessageContent still ignores pure key-distribution, protocol, and reaction stanzas", () => {
  assert.equal(
    inspectMessageContent({
      senderKeyDistributionMessage: { groupId: "123456@g.us" }
    }).ignored,
    true
  );
  assert.equal(
    inspectMessageContent({
      protocolMessage: { type: 0 }
    }).ignored,
    true
  );
  assert.equal(
    inspectMessageContent({
      reactionMessage: { text: "👍" }
    }).ignored,
    true
  );
});

test("inspectMessageContent unwraps deviceSentMessage from linked devices", () => {
  const res = inspectMessageContent({
    deviceSentMessage: {
      destinationJid: "123456@g.us",
      message: {
        conversation: "!agent dari device lain"
      }
    }
  });
  assert.equal(res.ignored, false);
  assert.equal(res.text, "!agent dari device lain");
});
