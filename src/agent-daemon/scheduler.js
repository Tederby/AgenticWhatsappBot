import crypto from "node:crypto";

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;
const MIN_DELAY_MS = 10 * 1000; // 10 seconds minimum
const MAX_HORIZON_MS = 90 * DAY_MS; // 90 days maximum ahead

export const VALID_RECURRENCES = new Set(["once", "daily", "weekly"]);

export function computeNextRunAt(currentRunAt, recurrence) {
  if (recurrence === "daily") {
    let next = Number(currentRunAt) + DAY_MS;
    const now = Date.now();
    while (next <= now) next += DAY_MS;
    return next;
  }
  if (recurrence === "weekly") {
    let next = Number(currentRunAt) + WEEK_MS;
    const now = Date.now();
    while (next <= now) next += WEEK_MS;
    return next;
  }
  return null;
}

export function resolveScheduleRunAt({ runAt = null, delaySeconds = null, nowMs = Date.now() }) {
  let targetTs = null;
  if (delaySeconds !== null && delaySeconds !== undefined) {
    const sec = Number(delaySeconds);
    if (!Number.isFinite(sec) || sec <= 0) {
      return { ok: false, error: "delaySeconds harus berupa angka positif (minimal 10 detik)." };
    }
    targetTs = nowMs + Math.round(sec * 1000);
  } else if (runAt) {
    const parsed = typeof runAt === "number" ? runAt : Date.parse(String(runAt));
    if (!Number.isFinite(parsed)) {
      return {
        ok: false,
        error: `Format runAt tidak valid: '${runAt}' (gunakan ISO-8601, mis. 2026-11-27T19:30:00+07:00).`
      };
    }
    targetTs = parsed;
  } else {
    return { ok: false, error: "Sertakan salah satu dari 'runAt' (ISO-8601) atau 'delaySeconds'." };
  }

  const diff = targetTs - nowMs;
  if (diff < MIN_DELAY_MS) {
    return { ok: false, error: "Waktu jadwal terlalu dekat/sudah lewat (minimal 10 detik dari sekarang)." };
  }
  if (diff > MAX_HORIZON_MS) {
    return { ok: false, error: "Waktu jadwal terlalu jauh (maksimal 90 hari ke depan)." };
  }
  return { ok: true, runAt: targetTs };
}

/**
 * 24/7 Persistent Scheduled Message & Reminder Engine running inside agent-daemon.
 * Pause-safe: holds deliveries when wa-gateway is disconnected/logged_out and dispatches
 * automatically as soon as gateway reconnects.
 */
export class MessageScheduler {
  constructor({ db, config, gatewayCall, isPausedFn, logger = console, tickIntervalMs = 15000 }) {
    this.db = db;
    this.config = config;
    this.gatewayCall = gatewayCall;
    this.isPausedFn = isPausedFn || (() => false);
    this.logger = logger;
    this.tickIntervalMs = tickIntervalMs;

    this._timer = null;
    this._ticking = false;
  }

  start() {
    if (this._timer) return;
    this._timer = setInterval(() => {
      this.tick().catch(() => {});
    }, this.tickIntervalMs);
    if (this._timer.unref) this._timer.unref();
  }

  stop() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }

  schedule({
    chatJid,
    createdByJid,
    createdByName = null,
    text,
    mentions = [],
    runAt = null,
    delaySeconds = null,
    recurrence = "once",
    isOwner = false
  }) {
    const cleanText = String(text || "").trim();
    if (!cleanText) return { ok: false, status: 400, error: "Teks pengingat tidak boleh kosong." };
    if (cleanText.length > 2000) {
      return { ok: false, status: 400, error: "Teks pengingat terlalu panjang (maksimal 2000 karakter)." };
    }

    const rec = String(recurrence || "once").trim().toLowerCase();
    if (!VALID_RECURRENCES.has(rec)) {
      return { ok: false, status: 400, error: "recurrence harus 'once', 'daily', atau 'weekly'." };
    }

    const timeCheck = resolveScheduleRunAt({ runAt, delaySeconds });
    if (!timeCheck.ok) {
      return { ok: false, status: 400, error: timeCheck.error };
    }

    // Anti-spam quotas (Owner exempt from per-user limit, still respects reasonable chat limit)
    const maxPerChat = this.config?.maxSchedulesPerChat ?? 15;
    const maxPerUser = this.config?.maxSchedulesPerUser ?? 5;

    const chatCount = this.db.countPendingSchedules({ chatJid });
    if (chatCount >= maxPerChat) {
      return {
        ok: false,
        status: 429,
        error: `Kuota pengingat aktif untuk chat ini sudah penuh (${chatCount}/${maxPerChat}). Batalkan jadwal lama terlebih dahulu.`
      };
    }

    if (!isOwner && createdByJid) {
      const userCount = this.db.countPendingSchedules({ chatJid, createdByJid });
      if (userCount >= maxPerUser) {
        return {
          ok: false,
          status: 429,
          error: `Kamu sudah memiliki ${userCount}/${maxPerUser} pengingat aktif di chat ini.`
        };
      }
    }

    const id = `sch_${Date.now().toString(36)}_${crypto.randomBytes(2).toString("hex")}`;
    const record = this.db.createScheduledMessage({
      id,
      chatJid,
      createdByJid: createdByJid || "unknown",
      createdByName,
      text: cleanText,
      mentions: Array.isArray(mentions) ? mentions : [],
      runAt: timeCheck.runAt,
      recurrence: rec
    });

    return { ok: true, status: 200, schedule: record };
  }

  async tick(nowMs = Date.now()) {
    if (this._ticking || this.isPausedFn()) return { dispatched: 0, skippedPaused: this.isPausedFn() };
    this._ticking = true;
    let dispatched = 0;

    try {
      const due = this.db.getDueScheduledMessages(nowMs, 10);
      for (const item of due) {
        if (this.isPausedFn()) break;
        try {
          // Enforce mute & blocked-user invariants at dispatch time (MED-04)
          const chatSettings = this.db.getChatSettings?.(item.chatJid);
          if (chatSettings?.muted) {
            this.db.cancelScheduledMessage(item.id, item.chatJid);
            this.logger.info?.(
              { scheduleId: item.id, chatJid: item.chatJid },
              "[scheduler] Cancelled scheduled message because target chat is muted"
            );
            continue;
          }
          if (item.createdByJid && this.db.isUserBlocked?.(item.createdByJid)) {
            this.db.cancelScheduledMessage(item.id, item.chatJid);
            this.logger.info?.(
              { scheduleId: item.id, chatJid: item.chatJid, createdByJid: item.createdByJid },
              "[scheduler] Cancelled scheduled message because creator is blocked"
            );
            continue;
          }

          await this.gatewayCall("send_message", {
            to: item.chatJid,
            text: item.text,
            mentions: item.mentions || []
          });
          const nextRunAt = computeNextRunAt(item.runAt, item.recurrence);
          this.db.markScheduledMessageSent(item.id, nextRunAt);
          dispatched++;
          this.logger.info?.(
            { scheduleId: item.id, chatJid: item.chatJid, recurrence: item.recurrence, nextRunAt },
            "[scheduler] Dispatched scheduled message"
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          // If gateway just went offline mid-tick, leave pending for retry after reconnect
          if (/offline|disconnected|not connected/i.test(msg)) {
            this.logger.warn?.({ scheduleId: item.id, err: msg }, "[scheduler] Gateway offline; deferring schedule");
            break;
          }
          this.db.markScheduledMessageFailed(item.id, msg);
          this.logger.error?.({ scheduleId: item.id, err: msg }, "[scheduler] Failed dispatching scheduled message");
        }
      }
    } finally {
      this._ticking = false;
    }

    return { dispatched, skippedPaused: false };
  }
}

export default MessageScheduler;
