import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  DEFAULT_CHAT_LINES,
  DEFAULT_FILE_LINES,
  buildLogsReply,
  collectLogs,
  parseLogsArgs,
  parsePinoLine,
  redactSensitiveText
} from "../src/agent-daemon/log-viewer.js";

test("parseLogsArgs handles flexible token ordering and defaults", () => {
  const bare = parseLogsArgs("");
  assert.deepEqual(bare.targets, ["wa-gateway", "agent-daemon"]);
  assert.equal(bare.minLevel, 40); // warn+
  assert.equal(bare.lines, DEFAULT_CHAT_LINES);
  assert.equal(bare.asFile, false);

  const gw = parseLogsArgs("gateway 40 sendMessagesAgain");
  assert.deepEqual(gw.targets, ["wa-gateway"]);
  assert.equal(gw.minLevel, 30); // info+
  assert.equal(gw.lines, 40);
  assert.equal(gw.query, "sendMessagesAgain");

  const dmFile = parseLogsArgs("--file error daemon");
  assert.deepEqual(dmFile.targets, ["agent-daemon"]);
  assert.equal(dmFile.minLevel, 50);
  assert.equal(dmFile.lines, DEFAULT_FILE_LINES);
  assert.equal(dmFile.asFile, true);
});

test("redactSensitiveText scrubs Bearer tokens, secrets, and API keys", () => {
  const raw =
    "Authorization: Bearer abc123.def456 AGY_SESSION_TOKEN=deadbeef1234 key=AIzaSyDummyKeyValue1234567890123";
  const clean = redactSensitiveText(raw);
  assert.ok(!clean.includes("abc123.def456"));
  assert.ok(!clean.includes("deadbeef1234"));
  assert.ok(!clean.includes("AIzaSyDummyKeyValue"));
  assert.ok(clean.includes("Bearer [REDACTED]"));
  assert.ok(clean.includes("AGY_SESSION_TOKEN=[REDACTED]"));
});

test("collectLogs merges, filters, redacts, and builds inline vs .txt file replies", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "awb-logs-test-"));
  try {
    const gwFile = path.join(tmpDir, "wa-gateway.jsonl");
    const dmFile = path.join(tmpDir, "agent-daemon.jsonl");

    fs.writeFileSync(
      gwFile,
      [
        JSON.stringify({
          level: 30,
          time: "2026-12-24T15:20:03.000Z",
          service: "wa-gateway",
          msg: "Connected to WhatsApp"
        }),
        JSON.stringify({
          level: 40,
          time: "2026-12-24T15:20:58.000Z",
          service: "wa-gateway",
          msg: "sendMessagesAgain",
          ids: ["3EB0DA04"],
          token: "Bearer supersecrettoken"
        })
      ].join("\n") + "\n"
    );

    fs.writeFileSync(
      dmFile,
      JSON.stringify({
        level: 50,
        time: "2026-12-24T15:21:00.000Z",
        service: "agent-daemon",
        msg: "Fatal test error",
        err: { message: "boom" }
      }) + "\n"
    );

    const parsed = parseLogsArgs("");
    const res = collectLogs({
      logsDir: tmpDir,
      targets: parsed.targets,
      lines: parsed.lines,
      minLevel: parsed.minLevel,
      query: parsed.query
    });

    // Only warn (gw) + error (daemon), info excluded
    assert.equal(res.entries.length, 2);
    assert.ok(res.text.includes("sendMessagesAgain"));
    assert.ok(res.text.includes("Fatal test error"));
    assert.ok(!res.text.includes("supersecrettoken"));

    const inlineReply = buildLogsReply({ parsedArgs: parsed, result: res, prefix: "!" });
    assert.equal(inlineReply.sendAsFile, false);
    assert.ok(inlineReply.chatText.includes("Logs: wa-gateway + agent-daemon"));

    const fileParsed = parseLogsArgs("--file");
    const fileReply = buildLogsReply({ parsedArgs: fileParsed, result: res, prefix: "!" });
    assert.equal(fileReply.sendAsFile, true);
    assert.ok(fileReply.fileName.endsWith(".txt"));
    assert.ok(fileReply.fileContent.includes("sendMessagesAgain"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("parsePinoLine gracefully handles malformed non-JSON lines", () => {
  const entry = parsePinoLine("plain stderr line with Bearer xyz987", "wa-gateway");
  assert.ok(entry);
  assert.ok(entry.formatted.includes("[gw]"));
  assert.ok(!entry.formatted.includes("xyz987"));
});

test("parseLogsArgs treats bare 'file' as search query and parsePinoLine indexes all extra fields", () => {
  const queryFile = parseLogsArgs("daemon file");
  assert.equal(queryFile.asFile, false);
  assert.equal(queryFile.query, "file");

  const entry = parsePinoLine(
    JSON.stringify({
      level: 30,
      time: "2026-12-24T15:21:00.000Z",
      service: "agent-daemon",
      msg: "Extra fields test",
      k1: "v1",
      k2: "v2",
      k3: "v3",
      k4: "v4",
      k5: "needle_in_fifth_field"
    }),
    "agent-daemon"
  );
  assert.ok(entry.searchBlob.includes("needle_in_fifth_field"));
});
