import fs from "node:fs";
import http from "node:http";
import path from "node:path";

/**
 * Checks that `targetPath` strictly resides inside one of the allowed base directories
 * (enforcing path.sep boundary to prevent prefix bypass like `sandbox_evil/`).
 */
export function isPathInsideAny(targetPath, allowedBases, rootDir) {
  const resolved = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(rootDir, targetPath);

  for (const base of allowedBases) {
    if (!base) continue;
    const resolvedBase = path.resolve(base);
    if (resolved === resolvedBase || resolved.startsWith(resolvedBase + path.sep)) {
      return resolved;
    }
  }
  return null;
}

/**
 * Authenticated Loopback HTTP Bridge hosted by agent-daemon for wa-mcp-server.js.
 * Every agy process receives a unique Bearer token whose security scope
 * (sessionId, chatJid, isElevated, sandboxDir) is enforced strictly server-side.
 */
export class BridgeServer {
  constructor({ config, db, gatewayCall, getDaemonStatus, logger = console }) {
    this.config = config;
    this.db = db;
    this.gatewayCall = gatewayCall;
    this.getDaemonStatus = getDaemonStatus;
    this.logger = logger;

    this.tokens = new Map(); // token -> { bound, sessionId, chatJid, isOwner, isElevated, sandboxDir, activeFeedback, disabled }
    this.server = null;
  }

  registerToken(token, meta = {}) {
    this.tokens.set(token, {
      bound: Boolean(meta.bound),
      sessionId: meta.sessionId || null,
      chatJid: meta.chatJid || null,
      isOwner: Boolean(meta.isOwner),
      isElevated: Boolean(meta.isElevated),
      sandboxDir: meta.sandboxDir || null,
      activeFeedback: meta.activeFeedback || null,
      turnSender: null,
      disabled: Boolean(meta.disabled)
    });
  }

  bindToken(token, scope) {
    const existing = this.tokens.get(token) || {};
    this.tokens.set(token, {
      ...existing,
      bound: true,
      disabled: false,
      sessionId: scope.sessionId,
      chatJid: scope.chatJid,
      isOwner: Boolean(scope.isOwner),
      isElevated: Boolean(scope.isElevated),
      sandboxDir: scope.sandboxDir || existing.sandboxDir || null
    });
  }

  setTokenFeedback(token, feedbackController) {
    const entry = this.tokens.get(token);
    if (entry) entry.activeFeedback = feedbackController;
  }

  /**
   * Binds the verified sender identity of the CURRENT turn (critical for collaborative group sessions
   * so a non-admin replying to an admin's session can NEVER inherit group admin rights!).
   */
  setTokenTurnSender(token, senderMeta) {
    const entry = this.tokens.get(token);
    if (entry) entry.turnSender = senderMeta || null;
  }

  setTokenDisabled(token, disabled) {
    const entry = this.tokens.get(token);
    if (entry) entry.disabled = Boolean(disabled);
  }

  revokeToken(token) {
    this.tokens.delete(token);
  }

  _authenticate(req) {
    const authHeader = String(req.headers["authorization"] || "").trim();
    if (!authHeader.toLowerCase().startsWith("bearer ")) {
      return { ok: false, status: 401, error: "Unauthorized: Missing Bearer token" };
    }
    const token = authHeader.slice(7).trim();
    const ctx = this.tokens.get(token);
    if (!ctx) {
      return { ok: false, status: 401, error: "Unauthorized: Invalid or revoked session token" };
    }
    if (!ctx.bound) {
      return { ok: false, status: 403, error: "Forbidden: Standby token is not bound to an active session" };
    }
    return { ok: true, ctx };
  }

  _checkChatScope(ctx, targetJid) {
    if (ctx.isElevated) return null;
    if (!ctx.chatJid) return "Forbidden: Sandboxed session missing chat scope";
    const normTarget = String(targetJid || "").trim().toLowerCase();
    const normAllowed = String(ctx.chatJid).trim().toLowerCase();
    if (normTarget !== normAllowed) {
      return `Security Violation: Sandboxed session is strictly locked to chat '${ctx.chatJid}'.`;
    }
    return null;
  }

  _resolveAllowedMediaPath(ctx, filePath) {
    const allowedBases = ctx.isElevated
      ? [this.config.sandboxDir, this.config.tempMediaDir]
      : [ctx.sandboxDir, this.config.tempMediaDir];

    const baseRoot = ctx.isElevated ? this.config.rootDir : ctx.sandboxDir || this.config.sandboxDir;
    const candidate = isPathInsideAny(filePath, allowedBases, baseRoot);
    if (candidate) return candidate;

    // Also allow relative paths rooted at repo root (e.g. "temp/media/..." or "sandbox/sessions/...")
    return isPathInsideAny(filePath, allowedBases, this.config.rootDir);
  }

  _readJsonBody(req) {
    return new Promise((resolve, reject) => {
      let raw = "";
      req.on("data", (chunk) => {
        raw += chunk;
        if (raw.length > 2 * 1024 * 1024) {
          reject(new Error("Request body too large"));
          req.destroy();
        }
      });
      req.on("end", () => {
        try {
          resolve(raw ? JSON.parse(raw) : {});
        } catch {
          reject(new Error("Invalid JSON body"));
        }
      });
      req.on("error", reject);
    });
  }

  _json(res, status, data) {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(data));
  }

  async _handleRequest(req, res) {
    const remoteIp = req.socket.remoteAddress;
    if (remoteIp !== "127.0.0.1" && remoteIp !== "::1" && remoteIp !== "::ffff:127.0.0.1") {
      return this._json(res, 403, { error: "Access Denied: Localhost only" });
    }

    const auth = this._authenticate(req);
    if (!auth.ok) {
      return this._json(res, auth.status, { error: auth.error });
    }
    const { ctx } = auth;
    const { method, url } = req;

    try {
      if (method === "GET" && url === "/status") {
        const status = this.getDaemonStatus ? await this.getDaemonStatus() : { ok: true };
        return this._json(res, 200, status);
      }

      if (method !== "POST") {
        return this._json(res, 404, { error: "Not found" });
      }

      const body = await this._readJsonBody(req);

      const outboundWriteRoutes = new Set([
        "/send-message",
        "/send-media",
        "/send-sticker",
        "/edit-message",
        "/delete-message",
        "/send-poll",
        "/set-presence",
        "/send-reaction",
        "/send-event",
        "/send-location",
        "/send-contact",
        "/pin-message",
        "/forward-message",
        "/send-group-status",
        "/group-admin"
      ]);

      if (ctx.disabled && outboundWriteRoutes.has(url)) {
        return this._json(res, 403, {
          error: "Forbidden: Outbound WhatsApp messaging is disabled during internal summary."
        });
      }

      if (url === "/send-message") {
        const { to, text, quoteMessageId, mentions } = body;
        if (!to || !text) return this._json(res, 400, { error: "Missing required fields: to, text" });
        const deny = this._checkChatScope(ctx, to);
        if (deny) return this._json(res, 403, { error: deny });

        const result = await this.gatewayCall("send_message", { to, text, quoteMessageId, mentions });
        const ids = result?.messageIds?.length ? result.messageIds : result?.messageId ? [result.messageId] : [];
        if (ctx.activeFeedback) {
          ctx.activeFeedback.recordOutbound(ids, { kind: "text", text });
        } else {
          for (const id of ids) this.db?.bindBotMessageToSession(id, ctx.sessionId, to);
        }
        return this._json(res, 200, result);
      }

      if (url === "/send-media") {
        const { to, filePath, caption, mimetype, fileName, asDocument, ptt, quoteMessageId } = body;
        if (!to || !filePath) return this._json(res, 400, { error: "Missing required fields: to, filePath" });
        const deny = this._checkChatScope(ctx, to);
        if (deny) return this._json(res, 403, { error: deny });

        const safePath = this._resolveAllowedMediaPath(ctx, filePath);
        if (!safePath) {
          return this._json(res, 403, {
            error: "Security Violation: Media path is outside allowed sandbox/ or temp/media/ boundary."
          });
        }

        const result = await this.gatewayCall("send_media", {
          to,
          filePath: safePath,
          caption,
          mimetype,
          fileName,
          asDocument,
          ptt,
          quoteMessageId
        });
        if (result?.messageId) {
          if (ctx.activeFeedback) {
            ctx.activeFeedback.recordOutbound(result.messageId, { kind: "media", text: caption || null });
          } else {
            this.db?.bindBotMessageToSession(result.messageId, ctx.sessionId, to);
          }
        }
        return this._json(res, 200, result);
      }

      if (url === "/send-sticker") {
        const { to, filePath, quoteMessageId } = body;
        if (!to || !filePath) return this._json(res, 400, { error: "Missing required fields: to, filePath" });
        const deny = this._checkChatScope(ctx, to);
        if (deny) return this._json(res, 403, { error: deny });

        const safePath = this._resolveAllowedMediaPath(ctx, filePath);
        if (!safePath) {
          return this._json(res, 403, {
            error: "Security Violation: Sticker path is outside allowed sandbox/ or temp/media/ boundary."
          });
        }

        const result = await this.gatewayCall("send_sticker", { to, filePath: safePath, quoteMessageId });
        if (result?.messageId) {
          if (ctx.activeFeedback) {
            ctx.activeFeedback.recordOutbound(result.messageId, { kind: "sticker" });
          } else {
            this.db?.bindBotMessageToSession(result.messageId, ctx.sessionId, to);
          }
        }
        return this._json(res, 200, result);
      }

      if (url === "/edit-message") {
        const { to, messageId, text, mentions } = body;
        if (!to || !messageId || !text) {
          return this._json(res, 400, { error: "Missing required fields: to, messageId, text" });
        }
        const deny = this._checkChatScope(ctx, to);
        if (deny) return this._json(res, 403, { error: deny });
        const result = await this.gatewayCall("edit_message", { to, messageId, text, mentions });
        return this._json(res, 200, result);
      }

      if (url === "/delete-message") {
        const { to, messageId } = body;
        if (!to || !messageId) return this._json(res, 400, { error: "Missing required fields: to, messageId" });
        const deny = this._checkChatScope(ctx, to);
        if (deny) return this._json(res, 403, { error: deny });
        const result = await this.gatewayCall("delete_message", { to, messageId });
        return this._json(res, 200, result);
      }

      if (url === "/send-poll") {
        const { to, name, values, selectableCount } = body;
        if (!to || !name || !Array.isArray(values) || values.length < 2) {
          return this._json(res, 400, { error: "Missing required fields: to, name, values (>=2)" });
        }
        const deny = this._checkChatScope(ctx, to);
        if (deny) return this._json(res, 403, { error: deny });
        const result = await this.gatewayCall("send_poll", { to, name, values, selectableCount });
        if (result?.messageId) {
          if (ctx.activeFeedback) {
            ctx.activeFeedback.recordOutbound(result.messageId, { kind: "poll" });
          } else {
            this.db?.bindBotMessageToSession(result.messageId, ctx.sessionId, to);
          }
        }
        return this._json(res, 200, result);
      }

      if (url === "/set-presence") {
        const { to, presence, ttlMs } = body;
        if (!to || !presence) return this._json(res, 400, { error: "Missing required fields: to, presence" });
        const deny = this._checkChatScope(ctx, to);
        if (deny) return this._json(res, 403, { error: deny });
        const result = await this.gatewayCall("set_presence", {
          to,
          presence,
          turnId: ctx.activeFeedback?.turnId || ctx.sessionId,
          ttlMs
        });
        return this._json(res, 200, result);
      }

      if (url === "/send-reaction") {
        const { to, messageId, emoji, key } = body;
        const target = to || key?.remoteJid;
        if (!target) return this._json(res, 400, { error: "Missing required field: to" });
        const deny = this._checkChatScope(ctx, target);
        if (deny) return this._json(res, 403, { error: deny });
        const result = await this.gatewayCall("send_reaction", { to: target, messageId, emoji, key });
        return this._json(res, 200, result);
      }

      if (url === "/group-info") {
        const { groupJid } = body;
        if (!groupJid) return this._json(res, 400, { error: "Missing required field: groupJid" });
        const deny = this._checkChatScope(ctx, groupJid);
        if (deny) return this._json(res, 403, { error: deny });
        const result = await this.gatewayCall("group_info", { groupJid });
        return this._json(res, 200, result);
      }

      if (url === "/check-number") {
        const { phone, includeProfile = true } = body;
        if (!phone) return this._json(res, 400, { error: "Missing required field: phone" });
        const result = await this.gatewayCall("check_number", { phone, includeProfile });
        return this._json(res, 200, result);
      }

      if (url === "/chat-context") {
        const requestedChat = body.chatJid || ctx.chatJid;
        const effectiveChat = ctx.isElevated ? requestedChat : ctx.chatJid;
        if (!effectiveChat) return this._json(res, 400, { error: "Missing chatJid" });
        const rows = this.db.getChatContext({
          chatJid: effectiveChat,
          aroundMessageId: body.aroundMessageId || null,
          beforeMessageId: body.beforeMessageId || null,
          before: body.before ?? 5,
          after: body.after ?? 2,
          limit: body.limit ?? 10
        });
        return this._json(res, 200, { ok: true, chatJid: effectiveChat, count: rows.length, messages: rows });
      }

      if (url === "/search-messages") {
        const requestedChat = body.chatJid || ctx.chatJid;
        const effectiveChat = ctx.isElevated ? requestedChat : ctx.chatJid;
        const rows = this.db.searchMessages({
          chatJid: effectiveChat,
          query: body.query || "",
          sender: body.sender || null,
          mediaType: body.mediaType || null,
          sinceTs: body.sinceTs || null,
          limit: body.limit ?? 20
        });
        return this._json(res, 200, { ok: true, chatJid: effectiveChat, count: rows.length, messages: rows });
      }

      if (url === "/get-media") {
        const { messageId } = body;
        if (!messageId) return this._json(res, 400, { error: "Missing required field: messageId" });

        // Enforce chat scope for sandboxed sessions before triggering gateway download
        if (!ctx.isElevated) {
          const msgRow = this.db.getMessageById(messageId);
          if (msgRow && msgRow.chatJid.toLowerCase() !== String(ctx.chatJid).toLowerCase()) {
            return this._json(res, 403, {
              error: "Security Violation: Cannot download media from another chat in sandboxed mode."
            });
          }
        }

        const result = await this.gatewayCall("download_media", { messageId });
        if (result?.ok && result.data && ctx.sandboxDir) {
          const srcAbs = result.data.absolutePath
            ? result.data.absolutePath
            : result.data.filePath
            ? path.isAbsolute(result.data.filePath)
              ? result.data.filePath
              : path.resolve(this.config.rootDir, result.data.filePath)
            : null;
          if (srcAbs && fs.existsSync(srcAbs)) {
            try {
              const inboxDir = path.join(path.resolve(ctx.sandboxDir), "inbox");
              if (!fs.existsSync(inboxDir)) fs.mkdirSync(inboxDir, { recursive: true });
              const destAbs = path.join(inboxDir, path.basename(srcAbs));
              if (!fs.existsSync(destAbs)) fs.copyFileSync(srcAbs, destAbs);
              result.data = {
                ...result.data,
                filePath: destAbs,
                absolutePath: destAbs,
                relativeSandboxPath: path.join("inbox", path.basename(srcAbs)).replace(/\\/g, "/")
              };
            } catch {}
          }
        }
        return this._json(res, 200, result);
      }

      if (url === "/session-history") {
        const requestedChat = body.chatJid || ctx.chatJid;
        const effectiveChat = ctx.isElevated ? requestedChat : ctx.chatJid;
        const overviews = this.db.getRecentOverviews(effectiveChat, body.limit ?? 5);
        return this._json(res, 200, { ok: true, chatJid: effectiveChat, overviews });
      }

      if (url === "/send-event") {
        const { to, name, description, startDate, endDate, location, call, extraGuestsAllowed } = body;
        if (!to || !name || !startDate) {
          return this._json(res, 400, { error: "Missing required fields: to, name, startDate" });
        }
        const deny = this._checkChatScope(ctx, to);
        if (deny) return this._json(res, 403, { error: deny });
        const result = await this.gatewayCall("send_event", {
          to,
          name,
          description,
          startDate,
          endDate,
          location,
          call,
          extraGuestsAllowed
        });
        if (result?.messageId) {
          if (ctx.activeFeedback) ctx.activeFeedback.recordOutbound(result.messageId, { kind: "event" });
          else this.db?.bindBotMessageToSession(result.messageId, ctx.sessionId, to);
        }
        return this._json(res, 200, result);
      }

      if (url === "/send-location") {
        const { to, latitude, longitude, name, address, quoteMessageId } = body;
        if (!to || latitude === undefined || longitude === undefined) {
          return this._json(res, 400, { error: "Missing required fields: to, latitude, longitude" });
        }
        const deny = this._checkChatScope(ctx, to);
        if (deny) return this._json(res, 403, { error: deny });
        const result = await this.gatewayCall("send_location", {
          to,
          latitude,
          longitude,
          name,
          address,
          quoteMessageId
        });
        if (result?.messageId) {
          if (ctx.activeFeedback) ctx.activeFeedback.recordOutbound(result.messageId, { kind: "location" });
          else this.db?.bindBotMessageToSession(result.messageId, ctx.sessionId, to);
        }
        return this._json(res, 200, result);
      }

      if (url === "/send-contact") {
        const { to, fullName, phone, organization, quoteMessageId } = body;
        if (!to || !fullName || !phone) {
          return this._json(res, 400, { error: "Missing required fields: to, fullName, phone" });
        }
        const deny = this._checkChatScope(ctx, to);
        if (deny) return this._json(res, 403, { error: deny });
        const result = await this.gatewayCall("send_contact", {
          to,
          fullName,
          phone,
          organization,
          quoteMessageId
        });
        if (result?.messageId) {
          if (ctx.activeFeedback) ctx.activeFeedback.recordOutbound(result.messageId, { kind: "contact" });
          else this.db?.bindBotMessageToSession(result.messageId, ctx.sessionId, to);
        }
        return this._json(res, 200, result);
      }

      if (url === "/get-profile-picture") {
        const { target, highRes = true } = body;
        if (!target) return this._json(res, 400, { error: "Missing required field: target" });
        const result = await this.gatewayCall("get_profile_picture", { target, highRes });
        if (result?.ok && result.data?.hasProfilePicture && ctx.sandboxDir) {
          const srcAbs = result.data.absolutePath;
          if (srcAbs && fs.existsSync(srcAbs)) {
            try {
              const inboxDir = path.join(path.resolve(ctx.sandboxDir), "inbox");
              if (!fs.existsSync(inboxDir)) fs.mkdirSync(inboxDir, { recursive: true });
              const destAbs = path.join(inboxDir, path.basename(srcAbs));
              if (!fs.existsSync(destAbs)) fs.copyFileSync(srcAbs, destAbs);
              result.data = {
                ...result.data,
                filePath: destAbs,
                absolutePath: destAbs,
                relativeSandboxPath: path.join("inbox", path.basename(srcAbs)).replace(/\\/g, "/")
              };
            } catch {}
          }
        }
        return this._json(res, 200, result);
      }

      if (url === "/forward-message") {
        const { to, messageId, force = false } = body;
        if (!to || !messageId) {
          return this._json(res, 400, { error: "Missing required fields: to, messageId" });
        }
        const deny = this._checkChatScope(ctx, to);
        if (deny) return this._json(res, 403, { error: deny });

        if (!ctx.isElevated) {
          const msgRow = this.db.getMessageById(messageId);
          if (msgRow && msgRow.chatJid.toLowerCase() !== String(ctx.chatJid).toLowerCase()) {
            return this._json(res, 403, {
              error: "Security Violation: Cannot forward messages from another chat in sandboxed mode."
            });
          }
        }

        const result = await this.gatewayCall("forward_message", { to, messageId, force });
        if (result?.messageId) {
          if (ctx.activeFeedback) ctx.activeFeedback.recordOutbound(result.messageId, { kind: "forward" });
          else this.db?.bindBotMessageToSession(result.messageId, ctx.sessionId, to);
        }
        return this._json(res, 200, result);
      }

      if (url === "/pin-message") {
        const { to, messageId, action = "pin", durationSeconds = 604800 } = body;
        if (!to || !messageId) {
          return this._json(res, 400, { error: "Missing required fields: to, messageId" });
        }
        const deny = this._checkChatScope(ctx, to);
        if (deny) return this._json(res, 403, { error: deny });

        // In group chats, enforce live WhatsApp Group Admin RBAC (even Owner must be group admin!)
        if (String(to).endsWith("@g.us")) {
          const sender = ctx.turnSender;
          if (!sender?.senderJid && !sender?.senderLid) {
            return this._json(res, 403, {
              error: "Security Violation: Missing verified sender identity for group pin."
            });
          }
          const roleRes = await this.gatewayCall("group_roles", {
            groupJid: to,
            senderJid: sender.senderJid,
            senderLid: sender.senderLid,
            forceRefresh: true
          });
          if (!roleRes?.data?.senderIsGroupAdmin) {
            return this._json(res, 403, {
              error: "Security Violation: Hanya Admin Grup WhatsApp yang dapat menyematkan (pin/unpin) pesan di grup."
            });
          }
        }

        const result = await this.gatewayCall("pin_message", { to, messageId, action, durationSeconds });
        return this._json(res, 200, result);
      }

      if (url === "/send-group-status") {
        const { to, text, filePath, mimetype, backgroundColor, font, mentions } = body;
        if (!to || !String(to).endsWith("@g.us")) {
          return this._json(res, 400, { error: "Missing or invalid group JID (must end with @g.us)" });
        }
        if (!text && !filePath) {
          return this._json(res, 400, { error: "Missing required fields: text or filePath" });
        }
        const deny = this._checkChatScope(ctx, to);
        if (deny) return this._json(res, 403, { error: deny });

        // Strict Group Admin RBAC for official Group Status Stories
        const sender = ctx.turnSender;
        if (!sender?.senderJid && !sender?.senderLid) {
          return this._json(res, 403, { error: "Security Violation: Missing verified sender identity." });
        }
        const roleRes = await this.gatewayCall("group_roles", {
          groupJid: to,
          senderJid: sender.senderJid,
          senderLid: sender.senderLid,
          forceRefresh: true
        });
        if (!roleRes?.data?.senderIsGroupAdmin) {
          return this._json(res, 403, {
            error: "Security Violation: Hanya Admin Grup WhatsApp yang berhak memposting Story Grup."
          });
        }

        let safePath = null;
        if (filePath) {
          safePath = this._resolveAllowedMediaPath(ctx, filePath);
          if (!safePath) {
            return this._json(res, 403, {
              error: "Security Violation: Group status media path is outside allowed sandbox/ or temp/media/ boundary."
            });
          }
        }

        const result = await this.gatewayCall("send_group_status", {
          to,
          text,
          filePath: safePath,
          mimetype,
          backgroundColor,
          font,
          mentions
        });
        if (result?.messageId) {
          if (ctx.activeFeedback) ctx.activeFeedback.recordOutbound(result.messageId, { kind: "group_status" });
          else this.db?.bindBotMessageToSession(result.messageId, ctx.sessionId, to);
        }
        return this._json(res, 200, result);
      }

      if (url === "/group-admin") {
        const { groupJid, action, participants, subject, description, enabled, messageId } = body;
        if (!groupJid || !String(groupJid).endsWith("@g.us")) {
          return this._json(res, 400, { error: "Missing or invalid groupJid (must end with @g.us)" });
        }
        if (!action) return this._json(res, 400, { error: "Missing required field: action" });

        // Strictly lock group moderation to the CURRENT group chat — never cross-group!
        if (String(groupJid).toLowerCase() !== String(ctx.chatJid || "").toLowerCase()) {
          return this._json(res, 403, {
            error: "Security Violation: Moderasi grup hanya boleh dijalankan dari dalam grup yang bersangkutan."
          });
        }

        // Strict Separation of Duties:
        // Verify LIVE against WhatsApp groupMetadata that CURRENT turn sender is a Group Admin
        // AND the bot itself is a Group Admin. Bot Owner who is NOT a group admin is DENIED!
        const sender = ctx.turnSender;
        if (!sender?.senderJid && !sender?.senderLid) {
          return this._json(res, 403, { error: "Security Violation: Missing verified sender identity." });
        }
        const roleRes = await this.gatewayCall("group_roles", {
          groupJid,
          senderJid: sender.senderJid,
          senderLid: sender.senderLid,
          forceRefresh: true
        });
        const roles = roleRes?.data;
        if (!roles?.senderIsGroupAdmin) {
          return this._json(res, 403, {
            error:
              "Security Violation: Hanya Admin Grup WhatsApp yang berhak melakukan moderasi grup (Owner bot yang bukan admin grup tidak diizinkan)."
          });
        }
        if (!roles?.botIsGroupAdmin) {
          return this._json(res, 403, {
            error: "Action Denied: Bot belum menjadi Admin di grup ini sehingga tidak dapat melakukan moderasi."
          });
        }

        const result = await this.gatewayCall("group_admin", {
          groupJid,
          action,
          participants,
          subject,
          description,
          enabled,
          messageId,
          superadminIds: roles.superadminIds || []
        });
        return this._json(res, 200, result);
      }

      return this._json(res, 404, { error: `Unknown bridge endpoint: ${url}` });
    } catch (err) {
      this.logger.error?.({ err, url }, "[bridge-server] Request error");
      return this._json(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  }

  async start(port = this.config.internalBridgePort) {
    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => {
        this._handleRequest(req, res).catch((err) => {
          this._json(res, 500, { error: err.message });
        });
      });
      this.server.on("error", reject);
      this.server.listen(port, "127.0.0.1", () => {
        const addr = this.server.address();
        this.port = typeof addr === "object" && addr ? addr.port : port;
        this.logger.info?.({ port: this.port }, "[bridge-server] Loopback authenticated bridge active");
        resolve(this.port);
      });
    });
  }

  async close() {
    if (!this.server) return;
    await new Promise((resolve) => {
      try {
        this.server.close(() => resolve());
      } catch {
        resolve();
      }
    });
    this.server = null;
  }
}

export default BridgeServer;
