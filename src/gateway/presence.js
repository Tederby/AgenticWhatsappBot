/**
 * Per-chat WhatsApp presence manager ref-counted by unique `turnId` tokens.
 * Sending intermediate status bubbles or multi-messages never cancels the typing
 * indicator until the owning turn explicitly releases its token.
 */
export class PresenceManager {
  constructor(sendPresenceFn, { heartbeatMs = 10000, defaultTtlMs = 180000 } = {}) {
    this.sendPresenceFn = sendPresenceFn;
    this.heartbeatMs = heartbeatMs;
    this.defaultTtlMs = defaultTtlMs;
    this.chats = new Map(); // chatJid -> { presence, tokens: Map<turnId, timeout>, heartbeat }
  }

  acquire(chatJid, turnId = "default", presence = "composing", ttlMs = this.defaultTtlMs) {
    if (!chatJid) return;
    const safePresence = presence === "recording" ? "recording" : "composing";
    const safeTtl = Math.max(5000, Math.min(Number(ttlMs) || this.defaultTtlMs, 360000));
    const key = String(turnId || "default");

    let entry = this.chats.get(chatJid);
    if (!entry) {
      entry = {
        presence: safePresence,
        tokens: new Map(),
        heartbeat: null
      };
      entry.heartbeat = setInterval(() => {
        const cur = this.chats.get(chatJid);
        if (cur && cur.tokens.size > 0) {
          this._emit(chatJid, cur.presence);
        }
      }, this.heartbeatMs);
      if (entry.heartbeat.unref) entry.heartbeat.unref();
      this.chats.set(chatJid, entry);
    } else {
      entry.presence = safePresence;
    }

    const oldTimer = entry.tokens.get(key);
    if (oldTimer) clearTimeout(oldTimer);

    const expiryTimer = setTimeout(() => {
      this.release(chatJid, key);
    }, safeTtl);
    if (expiryTimer.unref) expiryTimer.unref();

    entry.tokens.set(key, expiryTimer);
    this._emit(chatJid, safePresence);
  }

  release(chatJid, turnId = null) {
    if (!chatJid) return;
    const entry = this.chats.get(chatJid);
    if (!entry) return;

    if (turnId === null || turnId === undefined) {
      // Force clear all turns in this chat
      for (const timer of entry.tokens.values()) clearTimeout(timer);
      entry.tokens.clear();
    } else {
      const key = String(turnId);
      const timer = entry.tokens.get(key);
      if (timer) clearTimeout(timer);
      entry.tokens.delete(key);
    }

    if (entry.tokens.size === 0) {
      if (entry.heartbeat) clearInterval(entry.heartbeat);
      this.chats.delete(chatJid);
      this._emit(chatJid, "paused");
    }
  }

  clearAll() {
    for (const [, entry] of this.chats.entries()) {
      for (const timer of entry.tokens.values()) clearTimeout(timer);
      if (entry.heartbeat) clearInterval(entry.heartbeat);
    }
    this.chats.clear();
  }

  _emit(chatJid, presence) {
    try {
      const res = this.sendPresenceFn(chatJid, presence);
      if (res && typeof res.catch === "function") {
        res.catch(() => {});
      }
    } catch {}
  }
}

export default PresenceManager;
