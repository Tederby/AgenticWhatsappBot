import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  convertToGifMp4Async,
  downloadMessageMedia,
  formatMediaDownloadError,
  injectWebpStickerExif,
  inspectMessageContent,
  isPlaceholderMediaUrl
} from "../src/gateway/media-store.js";
import { formatRpcError } from "../src/shared/ipc-protocol.js";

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

test("isPlaceholderMediaUrl identifies WhatsApp Web stub URLs like https://a.whatsapp.net", () => {
  assert.equal(isPlaceholderMediaUrl("https://a.whatsapp.net"), true);
  assert.equal(isPlaceholderMediaUrl("https://a.whatsapp.net/"), true);
  assert.equal(isPlaceholderMediaUrl("https://mmg.whatsapp.net"), true);
  assert.equal(isPlaceholderMediaUrl(""), true);
  assert.equal(isPlaceholderMediaUrl("not-a-url"), true);
  assert.equal(
    isPlaceholderMediaUrl(
      "https://mmg.whatsapp.net/v/t62.15575-24/798438106_n.enc?ccb=11-4&oh=01_abc"
    ),
    false
  );
  assert.equal(
    isPlaceholderMediaUrl(
      "https://media.fcgk10-1.fna.whatsapp.net/v/t62.15575-24/12345_n.enc?oh=01_xyz"
    ),
    false
  );
});

test("downloadMessageMedia overrides placeholder a.whatsapp.net host to mmg.whatsapp.net and passes valid logger", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "media-store-test-"));
  try {
    const calls = [];
    const fakeDownloader = async (msg, type, opts, ctx) => {
      calls.push({ type, opts, hasLoggerInfo: typeof ctx?.logger?.info === "function" });
      return Buffer.from("RIFF\x10\x00\x00\x00WEBPVP8 ", "binary");
    };

    const msg = {
      key: { id: "3EB047C3336E6FA5E2D75B", remoteJid: "628111@s.whatsapp.net", fromMe: true },
      message: {
        stickerMessage: {
          url: "https://a.whatsapp.net",
          directPath: "/v/t62.15575-24/944350354_n.enc?ccb=11-4",
          mimetype: "image/webp",
          fileLength: "16"
        }
      }
    };

    const res = await downloadMessageMedia(
      { updateMediaMessage: async (m) => m },
      msg,
      { tempMediaDir: tempDir, rootDir: tempDir, logger: { warn() {}, error() {}, info() {}, debug() {} }, downloader: fakeDownloader }
    );

    assert.equal(calls.length, 1);
    assert.equal(calls[0].opts.host, "mmg.whatsapp.net");
    assert.equal(calls[0].hasLoggerInfo, true);
    assert.equal(res.mediaType, "sticker");
    assert.equal(res.messageId, "3EB047C3336E6FA5E2D75B");
    assert.ok(fs.existsSync(res.absolutePath));
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("downloadMessageMedia retries with mmg.whatsapp.net when non-default host throws fetch failed", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "media-store-retry-"));
  try {
    const attempts = [];
    const fakeDownloader = async (_msg, _type, opts) => {
      attempts.push(opts);
      if (!opts.host) {
        const cause = Object.assign(new Error("getaddrinfo ENOTFOUND media.bad.whatsapp.net"), {
          code: "ENOTFOUND"
        });
        throw new TypeError("fetch failed", { cause });
      }
      return Buffer.from("decrypted-webp-bytes");
    };

    const msg = {
      key: { id: "3EB0RETRY1", remoteJid: "628111@s.whatsapp.net" },
      message: {
        imageMessage: {
          url: "https://media.bad.whatsapp.net/v/t62.7118-24/sample.enc?oh=1",
          directPath: "/v/t62.7118-24/sample.enc?oh=1",
          mimetype: "image/jpeg",
          fileLength: "20"
        }
      }
    };

    const logs = { warn: [], info: [], error: [] };
    const logger = {
      warn: (meta, text) => logs.warn.push({ meta, text }),
      info: (meta, text) => logs.info.push({ meta, text }),
      error: (meta, text) => logs.error.push({ meta, text }),
      debug: () => {}
    };

    const res = await downloadMessageMedia({}, msg, {
      tempMediaDir: tempDir,
      rootDir: tempDir,
      logger,
      downloader: fakeDownloader
    });

    assert.equal(attempts.length, 2);
    assert.equal(attempts[0].host, undefined);
    assert.equal(attempts[1].host, "mmg.whatsapp.net");
    assert.equal(res.sizeBytes, Buffer.byteLength("decrypted-webp-bytes"));
    assert.equal(logs.warn.length, 1);
    assert.ok(logs.warn[0].meta.cause.includes("ENOTFOUND"));
    assert.equal(logs.warn[0].meta.directPath, "/v/t62.7118-24/sample.enc?oh=1");
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("downloadMessageMedia triggers sock.updateMediaMessage on Boom HTTP 404/410 and preserves cause on final failure", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "media-store-reupload-"));
  try {
    let reuploadCalls = 0;
    let downloadCalls = 0;
    const sock = {
      updateMediaMessage: async (m) => {
        reuploadCalls++;
        return {
          ...m,
          message: {
            stickerMessage: {
              ...m.message.stickerMessage,
              url: "https://mmg.whatsapp.net/v/t62.15575-24/refreshed.enc?oh=2",
              directPath: "/v/t62.15575-24/refreshed.enc?oh=2"
            }
          }
        };
      }
    };

    const fakeDownloader = async (m) => {
      downloadCalls++;
      if (downloadCalls === 1) {
        const boomLike = new Error("Failed to fetch stream");
        boomLike.output = { statusCode: 410 };
        throw boomLike;
      }
      assert.equal(m.message.stickerMessage.directPath, "/v/t62.15575-24/refreshed.enc?oh=2");
      return Buffer.from("refreshed-sticker");
    };

    const msg = {
      key: { id: "3EB0REUPLOAD1", remoteJid: "628111@s.whatsapp.net" },
      message: {
        stickerMessage: {
          url: "https://mmg.whatsapp.net/v/t62.15575-24/expired.enc?oh=1",
          directPath: "/v/t62.15575-24/expired.enc?oh=1",
          mimetype: "image/webp"
        }
      }
    };

    const res = await downloadMessageMedia(sock, msg, {
      tempMediaDir: tempDir,
      rootDir: tempDir,
      logger: { warn() {}, info() {}, error() {}, debug() {} },
      downloader: fakeDownloader
    });

    assert.equal(reuploadCalls, 1);
    assert.equal(downloadCalls, 2);
    assert.equal(res.sizeBytes, Buffer.byteLength("refreshed-sticker"));

    // Verify error cause formatting when all retries fail
    const rootCause = Object.assign(new Error("connect ETIMEDOUT 1.2.3.4:443"), { code: "ETIMEDOUT" });
    const fetchErr = new TypeError("fetch failed", { cause: rootCause });
    assert.ok(formatMediaDownloadError(fetchErr).includes("ETIMEDOUT"));
    assert.ok(formatRpcError(fetchErr).includes("ETIMEDOUT"));

    await assert.rejects(
      () =>
        downloadMessageMedia({}, msg, {
          tempMediaDir: tempDir,
          rootDir: tempDir,
          logger: { warn() {}, info() {}, error() {}, debug() {} },
          downloader: async () => {
            throw fetchErr;
          }
        }),
      /fetch failed.*ETIMEDOUT/
    );
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("convertToGifMp4Async converts odd-dimension animated GIF to MP4 and cleans up temp files", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "media-gif-test-"));
  const gifPath = path.join(tempDir, "odd_anim.gif");
  try {
    execFileSync(
      "ffmpeg",
      ["-y", "-f", "lavfi", "-i", "testsrc=duration=0.6:size=101x83:rate=8", gifPath],
      { stdio: "pipe" }
    );
    const mp4Buf = await convertToGifMp4Async(gifPath, tempDir);
    assert.ok(Buffer.isBuffer(mp4Buf));
    assert.ok(mp4Buf.length > 500);
    // MP4 box header contains 'ftyp' within first 12 bytes
    assert.equal(mp4Buf.subarray(4, 8).toString("ascii"), "ftyp");
    // Temporary output mp4 should be cleaned up
    const remainingMp4 = fs.readdirSync(tempDir).filter((f) => f.endsWith(".mp4"));
    assert.equal(remainingMp4.length, 0);

    // inspectMessageContent also surfaces gifPlayback flag on videoMessage
    const inspected = inspectMessageContent({
      videoMessage: { mimetype: "video/mp4", gifPlayback: true, caption: "loop!" }
    });
    assert.equal(inspected.ignored, false);
    assert.equal(inspected.media?.mediaType, "video");
    assert.equal(inspected.media?.gifPlayback, true);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
