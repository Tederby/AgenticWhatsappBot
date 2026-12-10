import { execFile } from "node:child_process";

const DEFAULT_CACHE_TTL_MS = 30_000;
const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_TIMEZONE = "Asia/Jakarta";

/**
 * Clamps a numeric fraction to [0, 1] and converts to an integer percentage [0, 100].
 */
export function fractionToPercent(fraction) {
  const num = Number(fraction);
  if (!Number.isFinite(num)) return 0;
  const clamped = Math.max(0, Math.min(1, num));
  return Math.round(clamped * 100);
}

/**
 * Returns the visual status color emoji and label for a remaining quota percentage.
 */
export function getQuotaStatusMeta(percent) {
  const pct = Math.max(0, Math.min(100, Math.round(Number(percent) || 0)));
  if (pct === 0) {
    return { block: "🟥", badge: "🚫", label: "Habis", tier: "empty" };
  }
  if (pct < 10) {
    return { block: "🟥", badge: "🚨", label: "Kritis", tier: "critical" };
  }
  if (pct < 25) {
    return { block: "🟧", badge: "⚠️", label: "Rendah", tier: "low" };
  }
  if (pct < 50) {
    return { block: "🟨", badge: "🟡", label: "Menipis", tier: "medium" };
  }
  return { block: "🟩", badge: "", label: "Aman", tier: "healthy" };
}

/**
 * Renders an emoji block progress bar (Option B style) with dynamic color thresholds.
 * Guarantees at least 1 filled block if percent > 0 so near-empty quota doesn't look like 0%.
 */
export function renderEmojiBar(percent, width = 10) {
  const safeWidth = Math.max(4, Math.min(20, Math.floor(Number(width) || 10)));
  const pct = Math.max(0, Math.min(100, Math.round(Number(percent) || 0)));
  const { block } = getQuotaStatusMeta(pct);

  let filled = Math.round((pct / 100) * safeWidth);
  if (pct > 0 && filled === 0) filled = 1;
  if (pct === 0) filled = 0;
  if (pct === 100) filled = safeWidth;

  const empty = Math.max(0, safeWidth - filled);
  return `${block.repeat(filled)}${"⬜".repeat(empty)}`;
}

/**
 * Formats a remaining duration in milliseconds into concise Indonesian units (e.g. "2h 23j lagi", "4j 59m lagi").
 */
export function formatCountdownId(diffMs) {
  if (!Number.isFinite(diffMs)) return "";
  if (diffMs <= 0) return "segera";

  const totalMinutes = Math.floor(diffMs / 60_000);
  if (totalMinutes < 1) return "<1m lagi";

  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;

  const parts = [];
  if (days > 0) parts.push(`${days}h`);
  if (hours > 0) parts.push(`${hours}j`);
  if (days === 0 && minutes > 0) parts.push(`${minutes}m`);
  if (parts.length === 0) return "<1m lagi";
  return `${parts.join(" ")} lagi`;
}

/**
 * Formats an ISO timestamp into WIB (Asia/Jakarta) date/time + human-friendly countdown.
 */
export function formatResetInfo(resetTimeIso, { nowMs = Date.now(), timeZone = DEFAULT_TIMEZONE, percent = 100 } = {}) {
  if (!resetTimeIso || !String(resetTimeIso).trim()) {
    return percent >= 100 ? "_Belum terpakai (penuh)_" : "_Tidak tersedia_";
  }

  const parsedDate = new Date(resetTimeIso);
  if (Number.isNaN(parsedDate.getTime())) {
    return `\`${String(resetTimeIso).trim()}\``;
  }

  const datePart = new Intl.DateTimeFormat("id-ID", {
    timeZone,
    weekday: "short",
    day: "numeric",
    month: "short"
  }).format(parsedDate);

  const timePart = new Intl.DateTimeFormat("id-ID", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  })
    .format(parsedDate)
    .replace(/\./g, ":");

  const countdown = formatCountdownId(parsedDate.getTime() - nowMs);
  return `*${datePart}, ${timePart} WIB*${countdown ? ` _(${countdown})_` : ""}`;
}

/**
 * Formats timestamp for the "Diperbarui" footer in WIB.
 */
function formatTimestampWib(ms, timeZone = DEFAULT_TIMEZONE) {
  const d = new Date(ms);
  const datePart = new Intl.DateTimeFormat("id-ID", {
    timeZone,
    day: "numeric",
    month: "short",
    year: "numeric"
  }).format(d);
  const timePart = new Intl.DateTimeFormat("id-ID", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  })
    .format(d)
    .replace(/\./g, ":");
  return `${datePart}, ${timePart} WIB`;
}

function getGroupIcon(name = "") {
  const low = String(name).toLowerCase();
  if (low.includes("gemini")) return "🔷";
  if (low.includes("claude") || low.includes("gpt") || low.includes("3p")) return "🟣";
  return "💠";
}

function getBucketLabel(bucket) {
  const win = String(bucket?.window || "").toLowerCase();
  const rawName = String(bucket?.name || "").trim();
  if (win === "5h" || /five\s*hour/i.test(rawName)) return "5-Hour Limit";
  if (win === "weekly" || /weekly/i.test(rawName)) return "Weekly Limit";
  return rawName.replace(/\s+remaining$/i, "") || "Quota Limit";
}

function bucketSortWeight(bucket) {
  const win = String(bucket?.window || "").toLowerCase();
  const rawName = String(bucket?.name || "").toLowerCase();
  if (win === "5h" || rawName.includes("five hour")) return 0;
  if (win === "weekly" || rawName.includes("weekly")) return 1;
  return 2;
}

function cleanGroupDescription(description = "") {
  return String(description || "")
    .replace(/^Models within this group:\s*/i, "")
    .trim();
}

/**
 * Extracts JSON payload from `agy usage --json` stdout (handles optional leading spinner/log noise).
 */
function extractJsonPayload(stdout = "") {
  const text = String(stdout || "").trim();
  if (!text) return null;

  try {
    return JSON.parse(text);
  } catch {
    // Attempt to locate the final top-level JSON object line/block
    const firstBrace = text.indexOf("{");
    const lastBrace = text.lastIndexOf("}");
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      try {
        return JSON.parse(text.slice(firstBrace, lastBrace + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

/**
 * Parses `agy usage --json` output into a normalized structure.
 * Supports fallback parsing of TSV lines in `response` or plain text `agy usage` output.
 */
export function parseAgyUsageOutput(stdout = "", stderr = "") {
  const payload = extractJsonPayload(stdout);

  if (payload && typeof payload === "object") {
    if (payload.status && String(payload.status).toUpperCase() !== "SUCCESS") {
      throw new Error(payload.error || payload.response || `agy usage status: ${payload.status}`);
    }

    const rawGroups = payload?.command?.data?.groups;
    if (Array.isArray(rawGroups) && rawGroups.length > 0) {
      const groups = rawGroups.map((g) => {
        const buckets = (Array.isArray(g.buckets) ? g.buckets : [])
          .map((b) => ({
            id: b.id || "",
            name: b.name || "",
            window: b.window || "",
            description: b.description || "",
            remainingFraction: Number.isFinite(Number(b.remaining_fraction)) ? Number(b.remaining_fraction) : 0,
            percent: fractionToPercent(b.remaining_fraction),
            resetTime: b.reset_time || null
          }))
          .sort((a, b) => bucketSortWeight(a) - bucketSortWeight(b));

        return {
          name: g.name || "Unknown Group",
          description: g.description || "",
          buckets
        };
      });

      return {
        source: "json",
        description: payload?.command?.data?.description || "",
        rawResponse: typeof payload.response === "string" ? payload.response.trim() : "",
        groups
      };
    }

    // Fallback: parse TSV in payload.response if `command.data.groups` is missing
    if (typeof payload.response === "string" && payload.response.trim()) {
      return parseTsvUsageFallback(payload.response.trim());
    }
  }

  // Last-resort fallback: plain text output (strip ANSI / carriage-return spinner frames)
  const cleaned = String(stdout || "")
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "")
    .split("\n")
    .map((line) => {
      const parts = line.split("\r");
      return parts[parts.length - 1].trimEnd();
    })
    .filter((line) => line.trim() && !/Fetching usage/i.test(line))
    .join("\n")
    .trim();

  if (cleaned) {
    return {
      source: "text",
      description: "",
      rawResponse: cleaned,
      groups: []
    };
  }

  const errText = String(stderr || "").trim();
  throw new Error(errText ? `Output agy usage kosong: ${errText.slice(0, 200)}` : "Output agy usage kosong.");
}

function parseTsvUsageFallback(tsvText) {
  const groupMap = new Map();
  const lines = tsvText.split("\n").map((l) => l.trim()).filter(Boolean);

  for (const line of lines) {
    const cols = line.split("\t");
    if (cols.length < 3) continue;
    const [groupName, bucketName, pctStr, resetTime] = cols;
    const pct = Math.max(0, Math.min(100, Number.parseInt(String(pctStr).replace("%", ""), 10) || 0));
    const window = /five\s*hour|5h/i.test(bucketName) ? "5h" : /weekly/i.test(bucketName) ? "weekly" : "";

    if (!groupMap.has(groupName)) {
      groupMap.set(groupName, { name: groupName, description: "", buckets: [] });
    }
    groupMap.get(groupName).buckets.push({
      id: "",
      name: bucketName,
      window,
      description: "",
      remainingFraction: pct / 100,
      percent: pct,
      resetTime: resetTime ? resetTime.trim() : null
    });
  }

  const groups = [...groupMap.values()].map((g) => ({
    ...g,
    buckets: g.buckets.sort((a, b) => bucketSortWeight(a) - bucketSortWeight(b))
  }));

  return {
    source: "tsv",
    description: "",
    rawResponse: tsvText,
    groups
  };
}

/**
 * Formats parsed usage data into a polished, informative WhatsApp message using Option B emoji block bars.
 */
export function formatUsageMessage(
  parsed,
  {
    prefix = "!",
    activeModel = null,
    fetchedAtMs = Date.now(),
    nowMs = Date.now(),
    fromCache = false,
    rawMode = false,
    timeZone = DEFAULT_TIMEZONE
  } = {}
) {
  if (rawMode) {
    const rawBlock = parsed.rawResponse || buildRawTableFallback(parsed, { timeZone });
    const cacheTag = fromCache
      ? `cache ${Math.max(1, Math.round((nowMs - fetchedAtMs) / 1000))}d lalu`
      : "live";
    return [
      `📊 *Antigravity Quota Usage (Raw)*`,
      `\`\`\`\n${rawBlock}\n\`\`\``,
      `🕒 _Diperbarui: ${formatTimestampWib(fetchedAtMs, timeZone)} (${cacheTag})_`
    ].join("\n");
  }

  // If parser only got raw text (future CLI schema change), show clean monospace fallback
  if (!Array.isArray(parsed.groups) || parsed.groups.length === 0) {
    return [
      `📊 *Antigravity Quota Usage*`,
      `\`\`\`\n${parsed.rawResponse || "(tidak ada data kuota)"}\n\`\`\``,
      `🕒 _Diperbarui: ${formatTimestampWib(fetchedAtMs, timeZone)}_`
    ].join("\n");
  }

  const divider = "━━━━━━━━━━━━━━━━━━━━━━━━━━";
  const lines = [`📊 *Antigravity Quota Usage*`, divider];

  parsed.groups.forEach((group, idx) => {
    if (idx > 0) {
      lines.push(``);
      lines.push(divider);
    }

    const icon = getGroupIcon(group.name);
    lines.push(`${icon} *${group.name}*`);

    const modelList = cleanGroupDescription(group.description);
    if (modelList) {
      lines.push(`_${modelList}_`);
    }

    for (const bucket of group.buckets) {
      const pct = bucket.percent;
      const usedPct = Math.max(0, 100 - pct);
      const label = getBucketLabel(bucket);
      const meta = getQuotaStatusMeta(pct);
      const bar = renderEmojiBar(pct, 10);
      const resetStr = formatResetInfo(bucket.resetTime, { nowMs, timeZone, percent: pct });

      const badgePrefix = meta.badge ? `${meta.badge} ` : "";
      const usedNote =
        pct >= 100
          ? "_(Penuh)_"
          : pct === 0
          ? "_(Habis — tunggu reset)_"
          : `_(Terpakai ${usedPct}%)_`;

      lines.push(``);
      lines.push(`• ${badgePrefix}*${label}* — *${pct}%* ${usedNote}`);
      lines.push(`  ${bar}`);
      lines.push(`  ⏳ Reset: ${resetStr}`);
    }
  });

  lines.push(``);
  lines.push(divider);

  if (activeModel?.model) {
    const effortPart = activeModel.effort ? ` _(effort: ${activeModel.effort})_` : "";
    const srcPart = activeModel.isOverride ? " _(override chat)_" : " _(default)_";
    lines.push(`🤖 *Model Chat Ini:* \`${activeModel.model}\`${effortPart}${srcPart}`);
  }

  const ageSec = Math.max(0, Math.round((nowMs - fetchedAtMs) / 1000));
  const freshness = fromCache ? `cache ${ageSec}d lalu` : "live";
  lines.push(`🕒 *Diperbarui:* ${formatTimestampWib(fetchedAtMs, timeZone)} _(${freshness})_`);
  lines.push(`💡 _Gunakan \`${prefix}usage refresh\` (paksa live) atau \`${prefix}usage raw\` (tabel CLI)._`);

  return lines.join("\n");
}

function buildRawTableFallback(parsed, { timeZone = DEFAULT_TIMEZONE } = {}) {
  const rows = [];
  for (const g of parsed.groups || []) {
    for (const b of g.buckets || []) {
      const reset = b.resetTime ? formatResetInfo(b.resetTime, { timeZone, percent: b.percent }).replace(/[*_]/g, "") : "";
      rows.push(`${g.name} | ${b.name} | ${b.percent}%${reset ? ` | ${reset}` : ""}`);
    }
  }
  return rows.join("\n") || "(tidak ada data)";
}

/**
 * Parses `!usage` command arguments (`refresh`, `--refresh`, `fresh`, `raw`, `--raw`).
 */
export function parseUsageCommandArgs(rawArgs = "") {
  const tokens = String(rawArgs || "")
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);

  let forceRefresh = false;
  let rawMode = false;

  for (const t of tokens) {
    if (["refresh", "--refresh", "fresh", "--fresh", "-f", "live"].includes(t)) {
      forceRefresh = true;
    } else if (["raw", "--raw", "cli", "text", "plain"].includes(t)) {
      rawMode = true;
    }
  }

  return { forceRefresh, rawMode };
}

/**
 * Non-blocking `agy usage --json` service with short-lived caching and in-flight deduplication.
 */
export class AgyUsageService {
  constructor({
    agyBin = "agy",
    cacheTtlMs = DEFAULT_CACHE_TTL_MS,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    execFn = null,
    nowFn = () => Date.now(),
    logger = null
  } = {}) {
    this.agyBin = agyBin;
    this.cacheTtlMs = cacheTtlMs;
    this.timeoutMs = timeoutMs;
    this.nowFn = nowFn;
    this.logger = logger;
    this.execFn =
      execFn ||
      ((bin, args, opts) =>
        new Promise((resolve, reject) => {
          execFile(bin, args, opts, (err, stdout, stderr) => {
            if (err) {
              err.stdout = stdout;
              err.stderr = stderr;
              reject(err);
              return;
            }
            resolve({ stdout, stderr });
          });
        }));

    this._cache = null; // { data, fetchedAtMs }
    this._inFlight = null;
  }

  clearCache() {
    this._cache = null;
  }

  async fetchUsage({ forceRefresh = false } = {}) {
    const now = this.nowFn();

    if (!forceRefresh && this._cache && now - this._cache.fetchedAtMs < this.cacheTtlMs) {
      return {
        data: this._cache.data,
        fetchedAtMs: this._cache.fetchedAtMs,
        fromCache: true
      };
    }

    if (this._inFlight) {
      const shared = await this._inFlight;
      return {
        data: shared.data,
        fetchedAtMs: shared.fetchedAtMs,
        fromCache: false
      };
    }

    const run = (async () => {
      try {
        const { stdout, stderr } = await this.execFn(this.agyBin, ["usage", "--json"], {
          encoding: "utf-8",
          timeout: this.timeoutMs,
          maxBuffer: 1024 * 1024
        });
        const parsed = parseAgyUsageOutput(stdout, stderr);
        const fetchedAtMs = this.nowFn();
        this._cache = { data: parsed, fetchedAtMs };
        return { data: parsed, fetchedAtMs };
      } catch (err) {
        // If command exited non-zero but still printed valid JSON, try parsing stdout first
        if (err?.stdout) {
          try {
            const parsed = parseAgyUsageOutput(err.stdout, err.stderr);
            const fetchedAtMs = this.nowFn();
            this._cache = { data: parsed, fetchedAtMs };
            return { data: parsed, fetchedAtMs };
          } catch {}
        }
        this.logger?.warn({ err: err?.message }, "[usage] Failed to fetch agy usage");
        throw err;
      } finally {
        this._inFlight = null;
      }
    })();

    this._inFlight = run;
    const result = await run;
    return {
      data: result.data,
      fetchedAtMs: result.fetchedAtMs,
      fromCache: false
    };
  }
}

export default AgyUsageService;
