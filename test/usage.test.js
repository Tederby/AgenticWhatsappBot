import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig } from "../src/shared/config.js";
import { BotDatabase } from "../src/shared/db.js";
import { routeIncomingMessage } from "../src/agent-daemon/router.js";
import {
  AgyUsageService,
  formatCountdownId,
  formatResetInfo,
  formatUsageMessage,
  fractionToPercent,
  parseAgyUsageOutput,
  parseUsageCommandArgs,
  renderEmojiBar
} from "../src/agent-daemon/usage.js";

const SAMPLE_AGY_JSON = JSON.stringify({
  conversation_id: "",
  status: "SUCCESS",
  response:
    "Gemini Models\tWeekly Limit Remaining\t69%\t2026-12-13T01:05:09Z\nGemini Models\tFive Hour Limit Remaining\t99%\t2026-12-10T06:29:34Z\nClaude and GPT models\tWeekly Limit Remaining\t100%\t\nClaude and GPT models\tFive Hour Limit Remaining\t100%\t\n",
  command: {
    name: "usage",
    data: {
      description: "Quota description",
      groups: [
        {
          name: "Gemini Models",
          description: "Models within this group: Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Hydrogen",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.6882246136665344,
              reset_time: "2026-12-13T01:05:09Z"
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0.9943563342094421,
              reset_time: "2026-12-10T06:29:34Z"
            }
          ]
        },
        {
          name: "Claude and GPT models",
          description: "Models within this group: Claude Opus 5.5, Claude Sonnet 5.5",
          buckets: [
            {
              id: "3p-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 1
            },
            {
              id: "3p-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 1
            }
          ]
        }
      ]
    }
  }
});

test("renderEmojiBar applies color thresholds and edge guarantees", () => {
  assert.equal(renderEmojiBar(100), "🟩🟩🟩🟩🟩🟩🟩🟩🟩🟩");
  assert.equal(renderEmojiBar(69), "🟩🟩🟩🟩🟩🟩🟩⬜⬜⬜");
  assert.equal(renderEmojiBar(40), "🟨🟨🟨🟨⬜⬜⬜⬜⬜⬜");
  assert.equal(renderEmojiBar(20), "🟧🟧⬜⬜⬜⬜⬜⬜⬜⬜");
  assert.equal(renderEmojiBar(3), "🟥⬜⬜⬜⬜⬜⬜⬜⬜⬜");
  assert.equal(renderEmojiBar(0), "⬜⬜⬜⬜⬜⬜⬜⬜⬜⬜");
  assert.equal(fractionToPercent(0.6882), 69);
  assert.equal(fractionToPercent(1.5), 100);
  assert.equal(fractionToPercent(-0.2), 0);
});

test("formatCountdownId and formatResetInfo format WIB timestamps and countdowns accurately", () => {
  assert.equal(formatCountdownId(0), "segera");
  assert.equal(formatCountdownId(30_000), "<1m lagi");
  assert.equal(formatCountdownId(4 * 3600_000 + 59 * 60_000), "4j 59m lagi");
  assert.equal(formatCountdownId(2 * 86400_000 + 23 * 3600_000), "2h 23j lagi");

  const nowMs = Date.parse("2026-12-10T01:30:00Z"); // 08:30 WIB
  const formatted = formatResetInfo("2026-12-10T06:29:34Z", { nowMs }); // 13:29 WIB
  assert.match(formatted, /13:29 WIB/);
  assert.match(formatted, /4j 59m lagi/);

  assert.equal(formatResetInfo(null, { percent: 100 }), "_Belum terpakai (penuh)_");
});

test("parseAgyUsageOutput parses JSON, sorts 5h before weekly, and supports TSV fallback", () => {
  const parsed = parseAgyUsageOutput(SAMPLE_AGY_JSON);
  assert.equal(parsed.source, "json");
  assert.equal(parsed.groups.length, 2);
  assert.equal(parsed.groups[0].name, "Gemini Models");
  // 5h should be sorted ahead of weekly
  assert.equal(parsed.groups[0].buckets[0].window, "5h");
  assert.equal(parsed.groups[0].buckets[0].percent, 99);
  assert.equal(parsed.groups[0].buckets[1].window, "weekly");
  assert.equal(parsed.groups[0].buckets[1].percent, 69);

  // TSV fallback when command.data.groups is absent
  const tsvOnly = parseAgyUsageOutput(
    JSON.stringify({
      status: "SUCCESS",
      response: "Gemini Models\tWeekly Limit Remaining\t50%\t2026-12-13T01:05:09Z\nGemini Models\tFive Hour Limit Remaining\t80%\t2026-12-10T06:29:34Z"
    })
  );
  assert.equal(tsvOnly.source, "tsv");
  assert.equal(tsvOnly.groups[0].buckets[0].percent, 80);
  assert.equal(tsvOnly.groups[0].buckets[1].percent, 50);
});

test("formatUsageMessage renders Option B emoji layout with reset time, active model, and raw mode", () => {
  const parsed = parseAgyUsageOutput(SAMPLE_AGY_JSON);
  const nowMs = Date.parse("2026-12-10T01:30:00Z");

  const msg = formatUsageMessage(parsed, {
    prefix: "!",
    activeModel: { model: "gemini-4-neon-high", effort: null, isOverride: false },
    fetchedAtMs: nowMs,
    nowMs,
    fromCache: false,
    rawMode: false
  });

  assert.match(msg, /📊 \*Antigravity Quota Usage\*/);
  assert.match(msg, /🔷 \*Gemini Models\*/);
  assert.match(msg, /• \*5-Hour Limit\* — \*99%\* _\(Terpakai 1%\)_/);
  assert.match(msg, /🟩🟩🟩🟩🟩🟩🟩⬜⬜⬜/);
  assert.match(msg, /⏳ Reset: \*.*13:29 WIB\* _\(4j 59m lagi\)_/);
  assert.match(msg, /⏳ Reset: \*.*08:05 WIB\* _\(2h 23j lagi\)_/);
  assert.match(msg, /🟣 \*Claude and GPT models\*/);
  assert.match(msg, /_Belum terpakai \(penuh\)_/);
  assert.match(msg, /🤖 \*Model Chat Ini:\* `gemini-4-neon-high` _\(default\)_/);
  assert.match(msg, /!usage refresh/);

  const rawMsg = formatUsageMessage(parsed, {
    fetchedAtMs: nowMs,
    nowMs,
    fromCache: true,
    rawMode: true
  });
  assert.match(rawMsg, /Antigravity Quota Usage \(Raw\)/);
  assert.match(rawMsg, /Gemini Models\tWeekly Limit Remaining\t69%/);
});

test("parseUsageCommandArgs detects refresh and raw flags", () => {
  assert.deepEqual(parseUsageCommandArgs(""), { forceRefresh: false, rawMode: false });
  assert.deepEqual(parseUsageCommandArgs("refresh"), { forceRefresh: true, rawMode: false });
  assert.deepEqual(parseUsageCommandArgs("--raw -f"), { forceRefresh: true, rawMode: true });
});

test("AgyUsageService caches responses, deduplicates concurrent calls, and supports forceRefresh", async () => {
  let execCalls = 0;
  let currentNow = Date.parse("2026-12-10T01:30:00Z");

  const service = new AgyUsageService({
    agyBin: "agy",
    cacheTtlMs: 30_000,
    nowFn: () => currentNow,
    execFn: async () => {
      execCalls += 1;
      await new Promise((r) => setTimeout(r, 15));
      return { stdout: SAMPLE_AGY_JSON, stderr: "" };
    }
  });

  // 1. Concurrent calls share single in-flight execution
  const [r1, r2] = await Promise.all([service.fetchUsage(), service.fetchUsage()]);
  assert.equal(execCalls, 1);
  assert.equal(r1.fromCache, false);
  assert.equal(r2.fromCache, false);

  // 2. Subsequent call within TTL hits cache
  currentNow += 10_000;
  const r3 = await service.fetchUsage();
  assert.equal(execCalls, 1);
  assert.equal(r3.fromCache, true);

  // 3. forceRefresh bypasses cache
  const r4 = await service.fetchUsage({ forceRefresh: true });
  assert.equal(execCalls, 2);
  assert.equal(r4.fromCache, false);

  // 4. After TTL expiry, fetches fresh again
  currentNow += 35_000;
  const r5 = await service.fetchUsage();
  assert.equal(execCalls, 3);
  assert.equal(r5.fromCache, false);
});

test("RBAC routing allows !usage for Owner and Mod, denies regular User and blocked Mod", () => {
  const db = new BotDatabase(":memory:");
  const cfg = loadConfig({
    OWNER_JIDS: "628111@s.whatsapp.net",
    COMMAND_PREFIXES: "!,.,/"
  });

  db.upsertBotRole({
    userJid: "628222@s.whatsapp.net",
    role: "mod",
    scopeType: "global",
    allowedChats: [],
    addedBy: "628111@s.whatsapp.net"
  });

  // Owner allowed
  const ownerRes = routeIncomingMessage(
    { id: "u1", chatJid: "groupA@g.us", senderJid: "628111@s.whatsapp.net", isGroup: true, isOwner: true, text: "!usage" },
    { config: cfg, db }
  );
  assert.equal(ownerRes.action, "command");
  assert.equal(ownerRes.command, "usage");

  // Mod allowed (including with alternate prefix & args)
  const modRes = routeIncomingMessage(
    { id: "u2", chatJid: "groupA@g.us", senderJid: "628222@s.whatsapp.net", isGroup: true, isOwner: false, text: ".usage refresh" },
    { config: cfg, db }
  );
  assert.equal(modRes.action, "command");
  assert.equal(modRes.command, "usage");
  assert.equal(modRes.args, "refresh");

  // Regular user ignored
  const userRes = routeIncomingMessage(
    { id: "u3", chatJid: "groupA@g.us", senderJid: "628999@s.whatsapp.net", isGroup: true, isOwner: false, text: "!usage" },
    { config: cfg, db }
  );
  assert.equal(userRes.action, "ignore");
  assert.equal(userRes.reason, "mod_or_owner_only_command");

  // Blocked Mod ignored
  db.blockUser("628222@s.whatsapp.net", "suspended");
  const blockedModRes = routeIncomingMessage(
    { id: "u4", chatJid: "groupA@g.us", senderJid: "628222@s.whatsapp.net", isGroup: true, isOwner: false, text: "!usage" },
    { config: cfg, db }
  );
  assert.equal(blockedModRes.action, "ignore");
  assert.equal(blockedModRes.reason, "user_blocked");

  db.close();
});
