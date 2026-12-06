/**
 * AgenticWhatsappBot v2.2 - Proactive Owner DM Security & Ops Alert Notifier
 *
 * Sends concise, throttled alerts to the primary Owner DM (config.ownerJids[0])
 * when security-sensitive events occur:
 * - PreToolUse hook blocks an attempted kitchen/secret/escalation violation
 * - Mod Bot performs cross-chat messaging or moderation actions (mute, blockuser, etc.)
 * - Unauthorized escalation attempts (!admin denied, bridge 403)
 *
 * Can be toggled live via `!alerts on|off` (stored in `system_settings`).
 */

export class OwnerAlertNotifier {
  constructor({ config, db, gatewayCall, logger = console }) {
    this.config = config;
    this.db = db;
    this.gatewayCall = gatewayCall;
    this.logger = logger;
    this._lastSentByKey = new Map(); // dedupKey -> timestamp
  }

  isEnabled() {
    if (this.db?.getSystemSetting) {
      const val = this.db.getSystemSetting("owner_alerts_enabled", null);
      if (val !== null && val !== undefined && String(val).trim() !== "") {
        return ["true", "1", "on", "yes"].includes(String(val).trim().toLowerCase());
      }
    }
    return this.config?.ownerAlertsEnabled !== false;
  }

  getPrimaryOwnerJid() {
    const list = this.config?.ownerJids || [];
    if (list.length > 0 && list[0]) return list[0];
    const lids = this.config?.ownerLids || [];
    if (lids.length > 0 && lids[0]) return lids[0];
    return null;
  }

  /**
   * Sends a throttled proactive DM alert to the primary Owner.
   * Never throws; silently skips if alerts are disabled, no owner JID is configured,
   * or the event originated from Owner inside Owner's own DM (avoid echo loops).
   */
  async notify({
    category = "security",
    severity = "warning",
    title,
    actorName = null,
    actorJid = null,
    actorRole = "unknown",
    sourceChatJid = null,
    targetChatJid = null,
    detail = "",
    dedupKey = null
  }) {
    try {
      if (!this.isEnabled() || !this.gatewayCall) return { sent: false, reason: "disabled" };
      const ownerJid = this.getPrimaryOwnerJid();
      if (!ownerJid) return { sent: false, reason: "no_owner_jid" };

      // Avoid noisy echo when Owner is already operating directly from Owner DM
      if (
        actorRole === "owner" &&
        sourceChatJid &&
        String(sourceChatJid).toLowerCase() === String(ownerJid).toLowerCase()
      ) {
        return { sent: false, reason: "owner_self_dm" };
      }

      const key = dedupKey || `${category}:${actorJid || ""}:${targetChatJid || ""}:${title}`;
      const throttleMs = this.config?.ownerAlertThrottleMs ?? 15000;
      const now = Date.now();
      const last = this._lastSentByKey.get(key) || 0;
      if (now - last < throttleMs) {
        return { sent: false, reason: "throttled" };
      }
      this._lastSentByKey.set(key, now);

      // Keep dedup map bounded
      if (this._lastSentByKey.size > 300) {
        const cutoff = now - throttleMs * 4;
        for (const [k, ts] of this._lastSentByKey.entries()) {
          if (ts < cutoff) this._lastSentByKey.delete(k);
        }
      }

      const icon =
        severity === "critical" ? "🚨" : severity === "warning" ? "⚠️" : "🔔";
      const actorStr = actorName
        ? `${actorName} (${actorJid || "?"}) [${actorRole}]`
        : `${actorJid || "unknown"} [${actorRole}]`;

      const lines = [
        `${icon} *Alert ${category.toUpperCase()}: ${title}*`,
        `• *Aktor:* ${actorStr}`
      ];
      if (sourceChatJid) lines.push(`• *Asal:* \`${sourceChatJid}\``);
      if (targetChatJid && targetChatJid !== sourceChatJid) {
        lines.push(`• *Target:* \`${targetChatJid}\``);
      }
      if (detail) {
        lines.push(`• *Detail:* ${String(detail).slice(0, 300)}`);
      }
      lines.push(`_Ketik \`!audit\` untuk detail atau \`!alerts off\` untuk membisukan alert._`);

      await this.gatewayCall("send_message", {
        to: ownerJid,
        text: lines.join("\n"),
        ephemeral: true
      });
      return { sent: true };
    } catch (err) {
      this.logger.warn?.({ err: err?.message }, "[owner-alerts] Failed sending owner DM alert");
      return { sent: false, reason: "send_failed" };
    }
  }

  /**
   * Sends a concise, actionable Approval Gate (!gate) request notification to the primary Owner DM.
   * Each request has a unique numeric ID and always bypasses routine alert throttling/muting
   * so Owner never misses a pending authorization request.
   */
  async notifyApprovalRequest(request, { prefix = "!", now = Date.now(), requesterName = null } = {}) {
    try {
      if (!this.gatewayCall || !request) return { sent: false, reason: "unavailable" };
      const ownerJid = this.getPrimaryOwnerJid();
      if (!ownerJid) return { sent: false, reason: "no_owner_jid" };

      const displayNo = request.slotNo ?? request.id;
      const remainingMs = Math.max(0, Number(request.expiresAt || 0) - Number(now || Date.now()));
      const remainingMin = Math.max(1, Math.ceil(remainingMs / 60000));
      const requesterLabel = requesterName
        ? `${requesterName} (\`${request.requesterJid || "?"}\`) [${request.requesterRole}]`
        : `\`${request.requesterJid || "agent"}\` [${request.requesterRole}]`;

      const lines = [
        `🛂 *Owner Approval Gate — Request #${displayNo}*`,
        `• *Pemohon:* ${requesterLabel}`,
        `• *Chat Asal:* \`${request.sourceChatJid || "-"}\``,
        `• *Tipe Aksi:* \`${request.actionType}\``,
        `• *Ringkasan:* ${String(request.summary || "").slice(0, 260)}`,
        `• *Sisa TTL:* ~${remainingMin} menit`,
        ``,
        `Balas dengan perintah:`,
        `• \`${prefix}gate ${displayNo} grant\` — Setujui & jalankan`,
        `• \`${prefix}gate ${displayNo} veto [alasan]\` — Tolak`,
        `• \`${prefix}gate ${displayNo}\` — Lihat detail snapshot payload`
      ];

      await this.gatewayCall("send_message", {
        to: ownerJid,
        text: lines.join("\n"),
        ephemeral: true
      });
      return { sent: true, to: ownerJid };
    } catch (err) {
      this.logger.warn?.(
        { err: err?.message, requestId: request?.id },
        "[owner-alerts] Failed sending approval gate DM notification"
      );
      return { sent: false, reason: "send_failed" };
    }
  }
}

export default OwnerAlertNotifier;
