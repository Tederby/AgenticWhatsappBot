import assert from "node:assert/strict";
import test from "node:test";
import { injectWebpStickerExif, inspectMessageContent } from "../src/gateway/media-store.js";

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

test("injectWebpStickerExif injects VP8X + EXIF packName/author metadata cleanly into WebP", () => {
  // Construct minimal valid lossless VP8L RIFF/WebP container (512x512)
  const vp8lPayload = Buffer.alloc(6);
  vp8lPayload[0] = 0x2f; // VP8L signature
  const wMinus1 = 511;
  const hMinus1 = 511;
  vp8lPayload.writeUInt32LE((wMinus1 & 0x3fff) | ((hMinus1 & 0x3fff) << 14), 1);

  const vp8lHeader = Buffer.alloc(8);
  vp8lHeader.write("VP8L", 0, 4, "ascii");
  vp8lHeader.writeUInt32LE(vp8lPayload.length, 4);

  const body = Buffer.concat([Buffer.from("WEBP", "ascii"), vp8lHeader, vp8lPayload]);
  const riff = Buffer.alloc(8);
  riff.write("RIFF", 0, 4, "ascii");
  riff.writeUInt32LE(body.length, 4);
  const minimalWebp = Buffer.concat([riff, body]);

  const enriched = injectWebpStickerExif(minimalWebp, {
    packName: "Grup Keren",
    author: "Andri",
    emojis: ["🔥"]
  });

  assert.equal(enriched.toString("ascii", 0, 4), "RIFF");
  assert.equal(enriched.toString("ascii", 8, 12), "WEBP");
  assert.equal(enriched.readUInt32LE(4), enriched.length - 8);
  // First chunk should now be VP8X with EXIF bit (0x08) set
  assert.equal(enriched.toString("ascii", 12, 16), "VP8X");
  assert.ok((enriched[20] & 0x08) !== 0);
  // EXIF JSON metadata should be embedded intact
  const asUtf8 = enriched.toString("utf-8");
  assert.ok(asUtf8.includes('"sticker-pack-name":"Grup Keren"'));
  assert.ok(asUtf8.includes('"sticker-pack-publisher":"Andri"'));
});
