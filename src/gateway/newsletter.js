import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  generateMessageIDV2,
  generateWAMessageFromContent,
  getBinaryNodeChild,
  proto
} from "@whiskeysockets/baileys";
import { unwrapMessageContent } from "./media-store.js";

const S_WHATSAPP_NET = "s.whatsapp.net";

export const NEWSLETTER_SUBSCRIBED_QUERY_ID = "6388546374527196";

const NEWSLETTER_MEDIA_PATH_MAP = {
  image: "/newsletter/newsletter-image",
  video: "/newsletter/newsletter-video",
  audio: "/newsletter/newsletter-audio",
  document: "/newsletter/newsletter-document"
};

/**
 * Detects and extracts WhatsApp Channel Admin Invite (`newsletterAdminInviteMessage`)
 * from an incoming Baileys message protobuf.
 */
export function extractNewsletterAdminInvite(rawMessage) {
  const unwrapped = unwrapMessageContent(rawMessage);
  const inv = unwrapped?.newsletterAdminInviteMessage;
  if (!inv || !inv.newsletterJid) return null;

  const rawExp = inv.inviteExpiration;
  let inviteExpiration = null;
  if (rawExp !== undefined && rawExp !== null) {
    const n = typeof rawExp === "object" && typeof rawExp.toNumber === "function"
      ? rawExp.toNumber()
      : Number(rawExp);
    if (Number.isFinite(n) && n > 0) {
      inviteExpiration = n < 1e12 ? n * 1000 : n;
    }
  }

  return {
    newsletterJid: String(inv.newsletterJid).trim().toLowerCase(),
    newsletterName: String(inv.newsletterName || "").trim() || String(inv.newsletterJid),
    caption: String(inv.caption || "").trim(),
    inviteExpiration
  };
}

/**
 * Normalizes a Baileys/WAMex newsletter metadata object into a consistent summary.
 */
export function normalizeNewsletterMetadata(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = String(raw.id || raw.jid || "").trim().toLowerCase();
  if (!id) return null;

  const thread = raw.thread_metadata || {};
  const viewer = raw.viewer_metadata || {};
  const role = String(viewer.role || raw.role || "GUEST").toUpperCase();
  const name =
    thread?.name?.text ||
    (typeof raw.name === "string" ? raw.name : raw.name?.text) ||
    id;
  const description =
    thread?.description?.text ||
    (typeof raw.description === "string" ? raw.description : raw.description?.text) ||
    "";
  const subscribersRaw = thread?.subscribers_count ?? raw.subscribers ?? null;
  const subscribers = subscribersRaw !== null ? Number.parseInt(String(subscribersRaw), 10) : null;

  return {
    id,
    name: String(name).trim(),
    description: String(description).trim(),
    invite: thread?.invite || raw.invite || null,
    subscribers: Number.isFinite(subscribers) ? subscribers : null,
    verification: thread?.verification || raw.verification || null,
    role,
    isAdmin: role === "ADMIN" || role === "OWNER",
    isOwner: role === "OWNER",
    mute: viewer.mute || raw.mute_state || null
  };
}

/**
 * Executes a custom WhatsApp MEX GraphQL query (`xmlns="w:mex"`).
 */
export async function executeCustomWMexQuery(sock, variables, queryId, dataPath = null) {
  if (!sock || typeof sock.query !== "function") {
    throw new Error("Socket does not expose query()");
  }
  const tag = typeof sock.generateMessageTag === "function"
    ? sock.generateMessageTag()
    : `mex_${Date.now()}_${crypto.randomBytes(2).toString("hex")}`;

  const result = await sock.query({
    tag: "iq",
    attrs: {
      id: tag,
      type: "get",
      to: S_WHATSAPP_NET,
      xmlns: "w:mex"
    },
    content: [
      {
        tag: "query",
        attrs: { query_id: String(queryId) },
        content: Buffer.from(JSON.stringify({ variables: variables || {} }), "utf-8")
      }
    ]
  });

  const child = getBinaryNodeChild(result, "result");
  if (!child?.content) {
    throw new Error("Empty WAMex response");
  }
  const parsed = JSON.parse(child.content.toString("utf-8"));
  if (Array.isArray(parsed.errors) && parsed.errors.length > 0) {
    const msg = parsed.errors.map((e) => e.message || "Unknown MEX error").join("; ");
    const code = parsed.errors[0]?.extensions?.error_code || 400;
    const err = new Error(`WAMex error (${code}): ${msg}`);
    err.statusCode = code;
    err.raw = parsed.errors;
    throw err;
  }
  return dataPath ? parsed?.data?.[dataPath] : parsed?.data;
}

/**
 * Fetches metadata for a WhatsApp Channel via Baileys native `sock.newsletterMetadata`.
 */
export async function fetchNewsletterInfo(sock, key, type = "jid") {
  if (!sock || typeof sock.newsletterMetadata !== "function") {
    throw new Error("Baileys socket does not support newsletterMetadata");
  }
  const raw = await sock.newsletterMetadata(type, key);
  return normalizeNewsletterMetadata(raw);
}

/**
 * Lists all WhatsApp Channels the bot account currently follows/manages via WAMex.
 */
export async function listSubscribedNewsletters(sock) {
  const rawList = await executeCustomWMexQuery(
    sock,
    {},
    NEWSLETTER_SUBSCRIBED_QUERY_ID,
    "xwa2_newsletter_subscribed"
  );
  if (!Array.isArray(rawList)) return [];
  return rawList.map((item) => normalizeNewsletterMetadata(item)).filter(Boolean);
}

/**
 * Attempts to accept a WhatsApp Channel Admin Invite programmatically via IQ stanza.
 * WhatsApp often restricts accepting channel admin invites to the primary mobile device;
 * this function tries the known IQ stanza safely, then verifies via `newsletterMetadata`.
 * Never throws ungracefully — returns `{ accepted, verifiedAdmin, role, reason, metadata }`.
 */
export async function tryAcceptNewsletterAdminInvite(sock, newsletterJid) {
  const jid = String(newsletterJid || "").trim().toLowerCase();
  if (!jid.endsWith("@newsletter")) {
    return { accepted: false, verifiedAdmin: false, role: "UNKNOWN", reason: "Invalid newsletter JID" };
  }

  // First check if bot is already ADMIN or OWNER
  try {
    const existing = await fetchNewsletterInfo(sock, jid, "jid");
    if (existing?.isAdmin) {
      return {
        accepted: true,
        verifiedAdmin: true,
        role: existing.role,
        alreadyAdmin: true,
        metadata: existing
      };
    }
  } catch {}

  const attempts = [];

  // Attempt 1: Native IQ `xmlns="newsletter"` admin_invite accept stanza (bounded 4s timeout)
  try {
    const tag = typeof sock.generateMessageTag === "function"
      ? sock.generateMessageTag()
      : `nl_acc_${Date.now()}`;
    await Promise.race([
      sock.query({
        tag: "iq",
        attrs: {
          id: tag,
          type: "set",
          xmlns: "newsletter",
          to: jid
        },
        content: [
          {
            tag: "admin_invite",
            attrs: { action: "accept" }
          }
        ]
      }),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("IQ accept_admin_invite timeout (4s)")), 4000)
      )
    ]);
    attempts.push({ method: "iq_admin_invite_accept", ok: true });
  } catch (err) {
    attempts.push({
      method: "iq_admin_invite_accept",
      ok: false,
      error: err?.message || String(err)
    });
  }

  // Verify actual resulting role via authoritative newsletterMetadata
  try {
    const after = await fetchNewsletterInfo(sock, jid, "jid");
    if (after?.isAdmin) {
      return {
        accepted: true,
        verifiedAdmin: true,
        role: after.role,
        attempts,
        metadata: after
      };
    }
    return {
      accepted: false,
      verifiedAdmin: false,
      role: after?.role || "GUEST",
      reason: "WhatsApp memerlukan konfirmasi klik 'Terima' langsung di HP utama akun bot.",
      attempts,
      metadata: after
    };
  } catch (err) {
    return {
      accepted: false,
      verifiedAdmin: false,
      role: "UNKNOWN",
      reason: err?.message || "Gagal memverifikasi status admin Channel.",
      attempts,
      metadata: null
    };
  }
}

function encodeBase64UrlToken(b64) {
  return String(b64).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * Uploads plaintext media directly to WhatsApp's `/newsletter/newsletter-<type>` CDN
 * endpoint (avoiding Baileys v7.0.0-rc14's `/mms/*` bug for newsletter media).
 */
async function uploadRawNewsletterMedia(sock, buffer, mediaKind) {
  if (typeof sock?.refreshMediaConn !== "function") {
    throw new Error("Socket missing refreshMediaConn");
  }
  const mediaPath = NEWSLETTER_MEDIA_PATH_MAP[mediaKind];
  if (!mediaPath) {
    throw new Error(`Unsupported newsletter media kind: ${mediaKind}`);
  }

  const sha256 = crypto.createHash("sha256").update(buffer).digest();
  const token = encodeBase64UrlToken(sha256.toString("base64"));

  const conn = await sock.refreshMediaConn(false);
  const hosts = Array.isArray(conn?.hosts) ? conn.hosts : [];
  if (hosts.length === 0) {
    throw new Error("No WhatsApp media upload hosts available");
  }

  let lastErr = null;
  for (const { hostname } of hosts) {
    const auth = encodeURIComponent(conn.auth);
    const url = `https://${hostname}${mediaPath}/${token}?auth=${auth}&token=${token}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 25000);
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/octet-stream",
          Origin: "https://web.whatsapp.com"
        },
        body: buffer,
        signal: controller.signal
      });
      clearTimeout(timer);
      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {}
      if (res.ok && (json?.direct_path || json?.url || json?.handle)) {
        return {
          mediaUrl: json.url || (json.direct_path ? `https://mmg.whatsapp.net${json.direct_path}` : null),
          directPath: json.direct_path || null,
          handle: json.handle || null,
          fileSha256: sha256,
          fileLength: buffer.length
        };
      }
      lastErr = new Error(`Upload HTTP ${res.status}: ${text.slice(0, 200)}`);
    } catch (err) {
      clearTimeout(timer);
      lastErr = err;
    }
  }

  throw lastErr || new Error("Newsletter media upload failed on all hosts");
}

/**
 * Sends media (image/video/audio) to a WhatsApp Channel (`@newsletter`):
 * 1. Uploads plaintext media to `/newsletter/newsletter-<type>` and relays with `mediatype` + `media_id` attrs.
 * 2. Falls back to standard Baileys `sock.sendMessage(to, mediaPayload)` if needed.
 * Throws if both fail so caller can fall back to text cleanly.
 */
export async function sendNewsletterMedia(
  sock,
  {
    to,
    filePath,
    buffer: providedBuffer = null,
    caption = "",
    mimetype = "image/jpeg",
    fileName = null,
    mediaKind = "image",
    gifPlayback = false
  }
) {
  const buffer = Buffer.isBuffer(providedBuffer) ? providedBuffer : fs.readFileSync(filePath);
  const userJid = sock.user?.id;
  const cleanCaption = String(caption || "").trim() || undefined;
  const isGifVideo = mediaKind === "video" && Boolean(gifPlayback);

  // Strategy 1: Dedicated `/newsletter/newsletter-<type>` plaintext upload + explicit mediatype relay
  try {
    const uploaded = await uploadRawNewsletterMedia(sock, buffer, mediaKind);
    let msgContent;
    if (mediaKind === "image") {
      msgContent = {
        imageMessage: proto.Message.ImageMessage.fromObject({
          url: uploaded.mediaUrl,
          directPath: uploaded.directPath,
          mimetype,
          caption: cleanCaption,
          fileSha256: uploaded.fileSha256,
          fileLength: uploaded.fileLength
        })
      };
    } else if (mediaKind === "video") {
      msgContent = {
        videoMessage: proto.Message.VideoMessage.fromObject({
          url: uploaded.mediaUrl,
          directPath: uploaded.directPath,
          mimetype,
          caption: cleanCaption,
          fileSha256: uploaded.fileSha256,
          fileLength: uploaded.fileLength,
          ...(isGifVideo ? { gifPlayback: true } : {})
        })
      };
    } else if (mediaKind === "audio") {
      msgContent = {
        audioMessage: proto.Message.AudioMessage.fromObject({
          url: uploaded.mediaUrl,
          directPath: uploaded.directPath,
          mimetype,
          fileSha256: uploaded.fileSha256,
          fileLength: uploaded.fileLength
        })
      };
    } else {
      msgContent = {
        documentMessage: proto.Message.DocumentMessage.fromObject({
          url: uploaded.mediaUrl,
          directPath: uploaded.directPath,
          mimetype,
          fileName: fileName || path.basename(filePath),
          caption: cleanCaption,
          fileSha256: uploaded.fileSha256,
          fileLength: uploaded.fileLength
        })
      };
    }

    const messageId = generateMessageIDV2(userJid);
    const fullMsg = generateWAMessageFromContent(to, msgContent, { userJid, messageId });
    const additionalAttributes = {
      mediatype: isGifVideo ? "gif" : mediaKind
    };
    if (uploaded.handle) {
      additionalAttributes.media_id = String(uploaded.handle);
    }

    await sock.relayMessage(to, fullMsg.message, {
      messageId: fullMsg.key.id,
      additionalAttributes
    });
    return {
      ok: true,
      sent: fullMsg,
      method: "newsletter_raw_cdn",
      handle: uploaded.handle || null
    };
  } catch (primaryErr) {
    // Strategy 2: Standard Baileys sendMessage fallback
    const mediaPayload =
      mediaKind === "image"
        ? { image: buffer, caption: cleanCaption, mimetype }
        : mediaKind === "video"
        ? { video: buffer, caption: cleanCaption, mimetype, ...(isGifVideo ? { gifPlayback: true } : {}) }
        : mediaKind === "audio"
        ? { audio: buffer, mimetype }
        : { document: buffer, fileName: fileName || path.basename(filePath), caption: cleanCaption, mimetype };

    try {
      const sent = await sock.sendMessage(to, mediaPayload);
      return {
        ok: true,
        sent,
        method: "baileys_default_fallback",
        primaryError: primaryErr?.message || String(primaryErr)
      };
    } catch (fallbackErr) {
      throw new Error(
        `Newsletter media send failed (primary: ${primaryErr?.message || primaryErr}; fallback: ${fallbackErr?.message || fallbackErr})`
      );
    }
  }
}

export default {
  NEWSLETTER_SUBSCRIBED_QUERY_ID,
  extractNewsletterAdminInvite,
  normalizeNewsletterMetadata,
  executeCustomWMexQuery,
  fetchNewsletterInfo,
  listSubscribedNewsletters,
  tryAcceptNewsletterAdminInvite,
  sendNewsletterMedia
};
