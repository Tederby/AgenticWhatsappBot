/**
 * Agentic Announcer — Pure Policy & Scheduling Engine
 *
 * Covers:
 * - WIB (Asia/Jakarta, UTC+7) Quiet Hours evaluation & wake-up timestamp calculation
 * - Scheduled job nextRunAt calculation (`daily`, `weekly`, `interval`)
 * - Per-target cooldown enforcement
 * - Watcher burst protection (maxPostsPerCycle / digest merge)
 * - Multi-target resolution for `!announce` (4-step deterministic cascade)
 */

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const WIB_OFFSET_MS = 7 * HOUR_MS;

/**
 * Converts a UTC epoch ms into Asia/Jakarta (WIB, UTC+7) calendar components.
 * Using fixed UTC+7 offset avoids DST bugs (Indonesia has no DST) and stays 100% deterministic in tests.
 */
export function getWibComponents(tsMs = Date.now()) {
  const shifted = new Date(Number(tsMs) + WIB_OFFSET_MS);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth(), // 0-11
    day: shifted.getUTCDate(),
    dayOfWeek: shifted.getUTCDay(), // 0=Sun..6=Sat
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
    second: shifted.getUTCSeconds()
  };
}

export function wibToUtcMs({ year, month, day, hour = 0, minute = 0, second = 0 }) {
  return Date.UTC(year, month, day, hour, minute, second) - WIB_OFFSET_MS;
}

/**
 * Checks whether `nowMs` falls inside configured Quiet Hours (WIB).
 * Handles both overnight ranges (e.g. 22:00 -> 06:00) and same-day ranges (e.g. 13:00 -> 15:00).
 */
export function isInQuietHours(quietHours, nowMs = Date.now()) {
  if (!quietHours || quietHours.enabled === false) return false;
  const startH = Number(quietHours.startHour);
  const startM = Number(quietHours.startMinute || 0);
  const endH = Number(quietHours.endHour);
  const endM = Number(quietHours.endMinute || 0);
  if (!Number.isFinite(startH) || !Number.isFinite(endH)) return false;

  const startMin = startH * 60 + startM;
  const endMin = endH * 60 + endM;
  if (startMin === endMin) return false;

  const wib = getWibComponents(nowMs);
  const currentMin = wib.hour * 60 + wib.minute;

  if (startMin < endMin) {
    return currentMin >= startMin && currentMin < endMin;
  }
  // Overnight quiet hours (e.g. 22:00 to 06:00)
  return currentMin >= startMin || currentMin < endMin;
}

/**
 * Computes the next UTC epoch ms when Quiet Hours end (wake-up time in WIB).
 */
export function getQuietHoursWakeTime(quietHours, nowMs = Date.now()) {
  if (!isInQuietHours(quietHours, nowMs)) return nowMs;
  const endH = Number(quietHours.endHour);
  const endM = Number(quietHours.endMinute || 0);
  const wib = getWibComponents(nowMs);
  const currentMin = wib.hour * 60 + wib.minute;
  const endMin = endH * 60 + endM;

  let targetDayOffset = 0;
  if (currentMin >= endMin) {
    targetDayOffset = 1;
  }
  const base = wibToUtcMs({
    year: wib.year,
    month: wib.month,
    day: wib.day + targetDayOffset,
    hour: endH,
    minute: endM,
    second: 0
  });
  return base > nowMs ? base : base + DAY_MS;
}

/**
 * Computes next run timestamp (UTC ms) for an announcer job (`scheduled` or `watcher`).
 */
export function computeNextAnnouncerRunAt(job, nowMs = Date.now()) {
  if (!job) return null;

  if (job.triggerType === "watcher") {
    const mins = Math.max(1, Number(job.watcherConfig?.pollIntervalMinutes) || 30);
    return nowMs + mins * MINUTE_MS;
  }

  if (job.triggerType !== "scheduled") {
    return null;
  }

  const sc = job.scheduleConfig || {};
  const kind = String(sc.kind || "daily").toLowerCase();

  if (kind === "interval") {
    const everyMinutes = Math.max(
      5,
      Number(sc.intervalMinutes) || (Number(sc.intervalHours) ? Number(sc.intervalHours) * 60 : 360)
    );
    return nowMs + everyMinutes * MINUTE_MS;
  }

  const hour = Math.max(0, Math.min(23, Number(sc.hour ?? 8)));
  const minute = Math.max(0, Math.min(59, Number(sc.minute ?? 0)));
  const wib = getWibComponents(nowMs);

  if (kind === "weekly") {
    const rawDays = Array.isArray(sc.daysOfWeek) && sc.daysOfWeek.length > 0 ? sc.daysOfWeek : [1];
    const daysSet = new Set(
      rawDays.map((d) => Number(d)).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
    );
    if (daysSet.size === 0) daysSet.add(1);

    for (let offset = 0; offset <= 7; offset++) {
      const candidateTs = wibToUtcMs({
        year: wib.year,
        month: wib.month,
        day: wib.day + offset,
        hour,
        minute,
        second: 0
      });
      if (candidateTs <= nowMs) continue;
      const candWib = getWibComponents(candidateTs);
      if (daysSet.has(candWib.dayOfWeek)) {
        return candidateTs;
      }
    }
    return nowMs + 7 * DAY_MS;
  }

  // Default: daily at HH:MM WIB
  let candidate = wibToUtcMs({
    year: wib.year,
    month: wib.month,
    day: wib.day,
    hour,
    minute,
    second: 0
  });
  if (candidate <= nowMs) {
    candidate = wibToUtcMs({
      year: wib.year,
      month: wib.month,
      day: wib.day + 1,
      hour,
      minute,
      second: 0
    });
  }
  return candidate;
}

/**
 * Checks whether a target_jid is currently on cooldown based on its last publish timestamp.
 */
export function evaluateTargetCooldown({ lastPublishTs = 0, cooldownMinutes = 30, nowMs = Date.now() }) {
  const cdMin = Math.max(0, Number(cooldownMinutes) || 0);
  if (cdMin === 0 || !lastPublishTs) {
    return { onCooldown: false, remainingMs: 0, readyAt: nowMs };
  }
  const cdMs = cdMin * MINUTE_MS;
  const elapsed = nowMs - Number(lastPublishTs);
  if (elapsed >= cdMs) {
    return { onCooldown: false, remainingMs: 0, readyAt: nowMs };
  }
  return {
    onCooldown: true,
    remainingMs: cdMs - elapsed,
    readyAt: Number(lastPublishTs) + cdMs
  };
}

/**
 * Applies watcher burst protection to a batch of newly discovered items:
 * - If items <= maxPostsPerCycle: publishes individually (each item is its own batch or 1 batch).
 * - If items > maxPostsPerCycle:
 *   - If digestOnBurst is true: merges up to 6 items into a single digest bundle (`mode: "digest"`)
 *     and keeps overflow (if any) capped so old floods never spam.
 *   - If digestOnBurst is false: takes the newest `maxPostsPerCycle` items (`mode: "capped"`).
 */
export function applyBurstProtection(items = [], { maxPostsPerCycle = 1, digestOnBurst = true } = {}) {
  const list = Array.isArray(items) ? items : [];
  const cap = Math.max(1, Math.min(Number(maxPostsPerCycle) || 1, 5));
  if (list.length === 0) {
    return { mode: "empty", publishItems: [], deferredItems: [], droppedCount: 0 };
  }
  if (list.length <= cap) {
    return { mode: "single", publishItems: list, deferredItems: [], droppedCount: 0 };
  }
  if (digestOnBurst) {
    const digestItems = list.slice(0, 6);
    const droppedCount = Math.max(0, list.length - digestItems.length);
    return { mode: "digest", publishItems: digestItems, deferredItems: [], droppedCount };
  }
  return {
    mode: "capped",
    publishItems: list.slice(0, cap),
    deferredItems: list.slice(cap, cap + 5),
    droppedCount: Math.max(0, list.length - (cap + 5))
  };
}

function normalizeMatchToken(str) {
  return String(str || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s_-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * 4-step deterministic target resolution for `!announce`:
 * 1. Detect natural mention of target alias, target name, or JID inside prompt text.
 * 2. If invoked inside one of the user's verified target groups, use that group directly.
 * 3. Use user's default target (`isDefault === true`), or the sole verified target if user only has 1.
 * 4. If ambiguous (>1 verified targets and no match/default), return `{ status: "ambiguous", candidates }`.
 */
export function resolveOnDemandTargets({
  targets = [],
  promptText = "",
  currentChatJid = "",
  isGroup = false
}) {
  const verified = (Array.isArray(targets) ? targets : []).filter(
    (t) => t && t.verificationStatus === "verified" && t.botIsAdmin
  );

  if (verified.length === 0) {
    return { status: "none", targets: [], reason: "no_verified_targets" };
  }

  const rawPrompt = String(promptText || "");
  const lowerPrompt = rawPrompt.toLowerCase();
  const normPrompt = normalizeMatchToken(rawPrompt);

  // Step 1: Natural target detection in prompt (exact JID, alias, or full/significant name)
  const matched = [];
  for (const t of verified) {
    const tJid = String(t.targetJid || "").toLowerCase();
    const alias = normalizeMatchToken(t.alias || "");
    const name = normalizeMatchToken(t.name || "");

    const byJid = tJid && lowerPrompt.includes(tJid);
    const byAlias =
      alias.length >= 2 &&
      new RegExp(`(^|\\s)${alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\s|$)`, "i").test(normPrompt);
    const byName =
      name.length >= 3 &&
      normPrompt.includes(name);

    if (byJid || byAlias || byName) {
      matched.push(t);
    }
  }
  if (matched.length > 0) {
    return { status: "resolved", resolutionStep: "prompt_mention", targets: matched };
  }

  // Step 2: If called inside one of the user's target groups, use that group directly
  if (isGroup && currentChatJid) {
    const normChat = String(currentChatJid).trim().toLowerCase();
    const inGroup = verified.find((t) => String(t.targetJid || "").toLowerCase() === normChat);
    if (inGroup) {
      return { status: "resolved", resolutionStep: "current_group", targets: [inGroup] };
    }
  }

  // Step 3: Sole target OR explicit default target
  if (verified.length === 1) {
    return { status: "resolved", resolutionStep: "single_target", targets: [verified[0]] };
  }
  const defaultTarget = verified.find((t) => t.isDefault);
  if (defaultTarget) {
    return { status: "resolved", resolutionStep: "default_target", targets: [defaultTarget] };
  }

  // Step 4: Ambiguous -> ask user briefly 1x before publishing
  return {
    status: "ambiguous",
    resolutionStep: "ask_user",
    targets: [],
    candidates: verified
  };
}

export default {
  getWibComponents,
  wibToUtcMs,
  isInQuietHours,
  getQuietHoursWakeTime,
  computeNextAnnouncerRunAt,
  evaluateTargetCooldown,
  applyBurstProtection,
  resolveOnDemandTargets
};
