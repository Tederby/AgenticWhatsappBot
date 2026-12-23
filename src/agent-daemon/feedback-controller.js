export const NORMAL_SESSION_FOOTER = "> Balas chat ini untuk melanjutkan sesi chat";
export const ELEVATED_SESSION_FOOTER = "> 🔒 Sesi Elevated (Owner-only) • Balas chat ini untuk melanjutkan";
export const SHARED_ELEVATED_SESSION_FOOTER = "> 🔓 Sesi Elevated (Terbuka) • Balas chat ini untuk melanjutkan";
export const MOD_SHARED_SESSION_FOOTER = "> 🛡️ Sesi Mod Elevated (Terbuka • Non-Dapur) • Balas chat ini untuk melanjutkan";
export const ANNOUNCER_SETUP_SESSION_FOOTER = "> 📢 Sesi Setup Announcer • Balas untuk lanjut, !announcer-save / !aktif untuk aktifkan, !end untuk batal";

export function getSessionFooter(isElevated = false, ownerOnly = true, sessionTier = null) {
  if (sessionTier === "announcer_setup") return ANNOUNCER_SETUP_SESSION_FOOTER;
  if (sessionTier === "mod_shared") return MOD_SHARED_SESSION_FOOTER;
  if (!isElevated) return NORMAL_SESSION_FOOTER;
  return ownerOnly ? ELEVATED_SESSION_FOOTER : SHARED_ELEVATED_SESSION_FOOTER;
}

export function appendSessionFooter(text, isElevated = false, ownerOnly = true, sessionTier = null) {
  const clean = String(text || "").trim();
  const footer = getSessionFooter(isElevated, ownerOnly, sessionTier);
  if (!clean) return footer;
  if (
    clean.includes(NORMAL_SESSION_FOOTER) ||
    clean.includes(ELEVATED_SESSION_FOOTER) ||
    clean.includes(SHARED_ELEVATED_SESSION_FOOTER) ||
    clean.includes(MOD_SHARED_SESSION_FOOTER) ||
    clean.includes(ANNOUNCER_SETUP_SESSION_FOOTER)
  ) {
    return clean;
  }
  return `${clean}\n\n${footer}`;
}

/**
 * Hybrid WhatsApp UX Feedback Controller for a single turn:
 * - Instant: ⏳ reaction + ref-counted `composing` typing presence (never cut off by intermediate messages).
 * - Fast reply (< thinkingBubbleDelayMs): no status bubble at all -> clean direct reply.
 * - Longer turn / tool execution: 1 throttled live-edited progress bubble.
 * - Completion:
 *   - Pure text output -> edits status bubble in place into final reply + footer (zero clutter).
 *   - Media upload or multi-message MCP output -> DELETES temporary status bubble cleanly
 *     (avoiding impossible text-to-file edit) and ensures footer appears once on final message.
 */
export class TurnFeedbackController {
  constructor({
    gatewayCall,
    db,
    config,
    chatJid,
    chatAlt = null,
    triggerMsgId,
    triggerKey,
    sessionId,
    turnId,
    isElevated = false,
    ownerOnly = isElevated,
    sessionTier = null,
    timeoutMs = 900000,
    inactivityTimeoutMs = 300000,
    nowFn = () => Date.now()
  }) {
    this.gatewayCall = gatewayCall;
    this.db = db;
    this.config = config;
    this.chatJid = chatJid;
    this.chatAlt = chatAlt || null;
    this.triggerMsgId = triggerMsgId;
    this.triggerKey = triggerKey;
    this.sessionId = sessionId;
    this.turnId = turnId;
    this.isElevated = Boolean(isElevated);
    this.ownerOnly = Boolean(ownerOnly);
    this.sessionTier = sessionTier || (this.isElevated ? (this.ownerOnly ? "owner_admin" : "owner_shared") : "sandboxed");
    this.timeoutMs = timeoutMs;
    this.inactivityTimeoutMs = inactivityTimeoutMs;
    this._now = typeof nowFn === "function" ? nowFn : () => Date.now();

    this.statusMsgId = null;
    this.statusBubbleCreatedAt = null;
    this.statusBubbleBaselineRowId = null;
    this.lastStatusText = "";
    this.lastStatusEditAt = 0;
    this.lastPresenceRefreshAt = 0;
    this.pendingLabel = "🧠 *Sedang berpikir...*";
    this.delayTimer = null;
    this.finished = false;
    this._bubbleCreating = null;

    this.mcpMessages = []; // { id, kind, text }
    this.startedAt = this._now();
  }

  async start() {
    // Smart Read Receipt: mark ONLY the triggering message as read (skip own echoes in self mode)
    if (this.config.enableSmartReadReceipt !== false && !this.triggerKey?.fromMe) {
      this._safeCall("mark_read", {
        to: this.chatJid,
        messageId: this.triggerMsgId,
        key: this.triggerKey
      });
    }

    this._safeCall("send_reaction", {
      to: this.chatJid,
      messageId: this.triggerMsgId,
      key: this.triggerKey,
      emoji: "⏳"
    });

    this.lastPresenceRefreshAt = Date.now();
    this._safeCall("set_presence", {
      to: this.chatJid,
      presence: "composing",
      turnId: this.turnId,
      ttlMs: Math.min(Math.max(this.inactivityTimeoutMs || 300000, 60000), 360000)
    });

    if (this.config.enableLiveStatusBubble) {
      const delay = this.config.thinkingBubbleDelayMs ?? 3000;
      this.delayTimer = setTimeout(() => {
        if (!this.finished && this.mcpMessages.length === 0) {
          this._showOrUpdateBubble(this.pendingLabel, true);
        }
      }, delay);
      if (this.delayTimer.unref) this.delayTimer.unref();
    }
  }

  onProgress(progress) {
    if (this.finished || !progress?.label) return;
    this.pendingLabel = progress.label;

    // Keep typing presence alive on long active turns (>2 min) without spamming gateway
    const now = Date.now();
    if (now - this.lastPresenceRefreshAt >= 120000) {
      this.lastPresenceRefreshAt = now;
      this._safeCall("set_presence", {
        to: this.chatJid,
        presence: "composing",
        turnId: this.turnId,
        ttlMs: 300000
      });
    }

    if (!this.config.enableLiveStatusBubble) return;

    // If agent already sent its own conversational message via MCP, skip redundant status bubble creation
    if (!this.statusMsgId && this.mcpMessages.length > 0) return;

    // If bubble is already visible, throttle-edit it with live tool progress
    if (this.statusMsgId) {
      this._showOrUpdateBubble(progress.label, false);
    } else if (progress.toolName && Date.now() - this.startedAt >= 1500) {
      // Tool call started early -> surface thinking bubble right away
      this._showOrUpdateBubble(progress.label, true);
    }
  }

  recordOutbound(messageIds, { kind = "text", text = null } = {}) {
    const ids = Array.isArray(messageIds) ? messageIds : messageIds ? [messageIds] : [];
    for (const id of ids) {
      if (!id) continue;
      this.mcpMessages.push({ id, kind, text });
      this.db?.bindBotMessageToSession(id, this.sessionId, this.chatJid);
    }
  }

  async _showOrUpdateBubble(newText, force = false) {
    if (this.finished || !newText) return;
    if (!force && newText === this.lastStatusText) return;
    const now = Date.now();
    const throttle = this.config.statusEditThrottleMs ?? 2500;
    if (!force && now - this.lastStatusEditAt < throttle) return;

    this.lastStatusText = newText;
    this.lastStatusEditAt = now;

    if (this._bubbleCreating) {
      await this._bubbleCreating;
    }
    if (this.finished) return;

    try {
      if (!this.statusMsgId) {
        this._bubbleCreating = this.gatewayCall("send_message", {
          to: this.chatJid,
          text: newText,
          quoteMessageId: this.triggerMsgId,
          ephemeral: true
        })
          .then((res) => {
            if (res?.messageId) {
              this.statusMsgId = res.messageId;
              this.statusBubbleCreatedAt = this._now();
              this.statusBubbleBaselineRowId = this._captureLatestMessageRowId();
            }
          })
          .catch(() => {})
          .finally(() => {
            this._bubbleCreating = null;
          });
        await this._bubbleCreating;
      } else {
        await this.gatewayCall("edit_message", {
          to: this.chatJid,
          messageId: this.statusMsgId,
          text: newText
        });
      }
    } catch {}
  }

  _captureLatestMessageRowId() {
    if (typeof this.db?.getLatestMessageRowId !== "function") return null;
    try {
      const rowId = this.db.getLatestMessageRowId(this.chatJid, { chatAlt: this.chatAlt });
      return Number.isFinite(Number(rowId)) ? Number(rowId) : null;
    } catch {
      return null;
    }
  }

  /**
   * Hybrid buried-bubble detector:
   * 1. Primary trigger: count of newer messages in this chat after bubble creation >= threshold (default 3).
   * 2. Time safety net: bubble age >= maxEditAgeMs (default 60000 ms / 1 minute).
   * Fail-safe: DB helper missing or throwing falls back cleanly to time check / normal edit.
   */
  _isStatusBubbleBuried() {
    if (!this.statusMsgId) return false;

    const rawThreshold = this.config?.statusBubbleBuriedThreshold;
    const minMessages =
      rawThreshold === undefined || rawThreshold === null ? 3 : Number(rawThreshold);
    const rawMaxAge = this.config?.statusBubbleMaxEditAgeMs;
    const maxAgeMs =
      rawMaxAge === undefined || rawMaxAge === null ? 60000 : Number(rawMaxAge);

    if (
      Number.isFinite(minMessages) &&
      minMessages > 0 &&
      this.statusBubbleBaselineRowId !== null &&
      typeof this.db?.countMessagesAfterRowId === "function"
    ) {
      try {
        const newerCount = this.db.countMessagesAfterRowId(
          this.chatJid,
          this.statusBubbleBaselineRowId,
          { chatAlt: this.chatAlt, excludeMessageId: this.statusMsgId }
        );
        if (Number(newerCount) >= minMessages) {
          return true;
        }
      } catch {
        // Fail-safe: continue to time safety net without crashing
      }
    }

    if (
      Number.isFinite(maxAgeMs) &&
      maxAgeMs > 0 &&
      typeof this.statusBubbleCreatedAt === "number"
    ) {
      const ageMs = this._now() - this.statusBubbleCreatedAt;
      if (ageMs >= maxAgeMs) {
        return true;
      }
    }

    return false;
  }

  async _deleteBubbleIfPresent() {
    if (this._bubbleCreating) {
      await this._bubbleCreating;
    }
    if (!this.statusMsgId) return;
    const idToDelete = this.statusMsgId;
    this.statusMsgId = null;
    this.statusBubbleCreatedAt = null;
    this.statusBubbleBaselineRowId = null;
    try {
      await this.gatewayCall("delete_message", {
        to: this.chatJid,
        messageId: idToDelete
      });
    } catch {}
  }

  async finish({
    ok = false,
    stdout = "",
    aborted = false,
    timedOut = false,
    timeoutReason = null,
    errorMessage = null
  } = {}) {
    if (this.finished) return;
    this.finished = true;

    if (this.delayTimer) {
      clearTimeout(this.delayTimer);
      this.delayTimer = null;
    }
    if (this._bubbleCreating) {
      await this._bubbleCreating;
    }

    // Release typing indicator for this turnId
    this._safeCall("set_presence", {
      to: this.chatJid,
      presence: "paused",
      turnId: this.turnId
    });

    const cleanStdout = String(stdout || "").trim();

    if (aborted) {
      if (this.statusMsgId) {
        await this.gatewayCall("edit_message", {
          to: this.chatJid,
          messageId: this.statusMsgId,
          text: "🚫 *Proses dibatalkan.*"
        }).catch(() => {});
      }
      this._safeCall("send_reaction", {
        to: this.chatJid,
        messageId: this.triggerMsgId,
        key: this.triggerKey,
        emoji: "🚫"
      });
      return;
    }

    if (!ok) {
      let errText;
      if (timedOut && timeoutReason === "inactivity") {
        const stallSec = Math.round((this.inactivityTimeoutMs || 300000) / 1000);
        errText = `⏱️ *Timeout (Tidak Ada Progres):* Agen tidak menunjukkan aktivitas selama ${stallSec} detik. Silakan coba lagi atau pecah tugas jadi lebih ringkas.`;
      } else if (timedOut) {
        const capMin = Math.max(1, Math.round((this.timeoutMs || 900000) / 60000));
        errText = `⏱️ *Timeout:* Tugas melebihi batas waktu maksimum (${capMin} menit). Coba pecah tugas jadi langkah lebih kecil.`;
      } else {
        errText = `❌ *Terjadi kendala saat memproses permintaan.*${errorMessage ? `\n_${String(errorMessage).slice(0, 180)}_` : ""}`;
      }

      const bubbleBuried = this._isStatusBubbleBuried();
      if (this.statusMsgId && this.mcpMessages.length === 0 && !bubbleBuried) {
        const edited = await this.gatewayCall("edit_message", {
          to: this.chatJid,
          messageId: this.statusMsgId,
          text: errText
        }).catch(() => null);
        if (edited?.ok) {
          this.db?.bindBotMessageToSession(this.statusMsgId, this.sessionId, this.chatJid);
        } else {
          await this._deleteBubbleIfPresent();
          const sent = await this.gatewayCall("send_message", {
            to: this.chatJid,
            text: errText,
            quoteMessageId: this.triggerMsgId
          }).catch(() => null);
          this._bindResultIds(sent);
        }
      } else {
        await this._deleteBubbleIfPresent();
        const sent = await this.gatewayCall("send_message", {
          to: this.chatJid,
          text: errText,
          quoteMessageId: this.triggerMsgId
        }).catch(() => null);
        this._bindResultIds(sent);
      }

      this._safeCall("send_reaction", {
        to: this.chatJid,
        messageId: this.triggerMsgId,
        key: this.triggerKey,
        emoji: "❌"
      });
      return;
    }

    // SUCCESS CASE A: Agent did NOT send outbound messages via MCP -> deliver stdout cleanly
    if (this.mcpMessages.length === 0) {
      if (cleanStdout) {
        const finalText = appendSessionFooter(cleanStdout, this.isElevated, this.ownerOnly, this.sessionTier);
        const bubbleBuried = this._isStatusBubbleBuried();
        if (this.statusMsgId && finalText.length <= 3600 && !bubbleBuried) {
          // Seamless in-place edit of thinking bubble into final answer!
          const edited = await this.gatewayCall("edit_message", {
            to: this.chatJid,
            messageId: this.statusMsgId,
            text: finalText,
            promoteToIndexed: true
          }).catch(() => null);

          if (edited?.ok) {
            this.db?.bindBotMessageToSession(this.statusMsgId, this.sessionId, this.chatJid);
          } else {
            await this._deleteBubbleIfPresent();
            const sent = await this.gatewayCall("send_message", {
              to: this.chatJid,
              text: finalText,
              quoteMessageId: this.triggerMsgId
            }).catch(() => null);
            this._bindResultIds(sent);
          }
        } else {
          // Too long for single edit, buried by newer chats/age, or no bubble ->
          // delete bubble if present & send fresh quoted reply + re-bind session
          await this._deleteBubbleIfPresent();
          const sent = await this.gatewayCall("send_message", {
            to: this.chatJid,
            text: finalText,
            quoteMessageId: this.triggerMsgId
          }).catch(() => null);
          this._bindResultIds(sent);
        }
      } else {
        await this._deleteBubbleIfPresent();
      }
    } else {
      // SUCCESS CASE B: Agent sent media/files or multi-messages via MCP tools!
      // Always DELETE temporary thinking bubble so chat stays spotless.
      await this._deleteBubbleIfPresent();

      const lastMsg = this.mcpMessages[this.mcpMessages.length - 1];
      if (cleanStdout && !this._isDuplicateOfLastText(cleanStdout, lastMsg)) {
        // Agent sent intermediate messages or media and returned a concluding summary in stdout
        const finalText = appendSessionFooter(cleanStdout, this.isElevated, this.ownerOnly, this.sessionTier);
        const sent = await this.gatewayCall("send_message", {
          to: this.chatJid,
          text: finalText,
          quoteMessageId: this.triggerMsgId
        }).catch(() => null);
        this._bindResultIds(sent);
      } else if (lastMsg?.kind === "text" && lastMsg.text) {
        // Append footer cleanly to the agent's final MCP text message via edit
        const updatedText = appendSessionFooter(lastMsg.text, this.isElevated, this.ownerOnly, this.sessionTier);
        if (updatedText !== lastMsg.text && updatedText.length <= 3800) {
          await this.gatewayCall("edit_message", {
            to: this.chatJid,
            messageId: lastMsg.id,
            text: updatedText
          }).catch(() => {});
        }
      } else {
        // Agent only sent media/sticker/poll with no trailing text -> send minimal 1-line continuation cue
        const sent = await this.gatewayCall("send_message", {
          to: this.chatJid,
          text: getSessionFooter(this.isElevated, this.ownerOnly, this.sessionTier)
        }).catch(() => null);
        this._bindResultIds(sent);
      }
    }

    this._safeCall("send_reaction", {
      to: this.chatJid,
      messageId: this.triggerMsgId,
      key: this.triggerKey,
      emoji: "✅"
    });
  }

  _isDuplicateOfLastText(stdout, lastMsg) {
    if (!lastMsg || lastMsg.kind !== "text" || !lastMsg.text) return false;
    const normA = stdout.replace(/\s+/g, " ").trim().toLowerCase();
    const normB = lastMsg.text.replace(/\s+/g, " ").trim().toLowerCase();
    return normA === normB || normB.includes(normA);
  }

  _bindResultIds(sent) {
    if (!sent) return;
    const ids = Array.isArray(sent.messageIds) && sent.messageIds.length > 0
      ? sent.messageIds
      : sent.messageId
      ? [sent.messageId]
      : [];
    for (const id of ids) {
      this.db?.bindBotMessageToSession(id, this.sessionId, this.chatJid);
    }
  }

  _safeCall(method, params) {
    Promise.resolve()
      .then(() => this.gatewayCall(method, params))
      .catch(() => {});
  }
}

export default TurnFeedbackController;
