import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfig } from "../src/shared/config.js";
import { BotDatabase } from "../src/shared/db.js";
import { AgyHistoryCleaner } from "../src/agent-daemon/history-cleaner.js";

test("AgyHistoryCleaner deletes ONLY bot-tracked sessions and never touches personal agy chats", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-clean-test-"));
  const agyDataDir = path.join(tmpDir, "agy-data");
  const cfg = loadConfig({}, tmpDir);

  const createFakeConv = (id) => {
    fs.mkdirSync(path.join(agyDataDir, "brain", id), { recursive: true });
    fs.writeFileSync(path.join(agyDataDir, "brain", id, "notes.md"), "data");
    fs.mkdirSync(path.join(agyDataDir, "conversations"), { recursive: true });
    fs.writeFileSync(path.join(agyDataDir, "conversations", `${id}.pb`), "bin");
    fs.mkdirSync(path.join(agyDataDir, "annotations"), { recursive: true });
    fs.writeFileSync(path.join(agyDataDir, "annotations", `${id}.pbtxt`), "ann");
  };

  const db = new BotDatabase(":memory:");
  const cleaner = new AgyHistoryCleaner({ db, config: cfg, agyDataDir });

  try {
    createFakeConv("bot_conv_old");
    createFakeConv("bot_conv_active");
    createFakeConv("personal_owner_chat");

    cleaner.registerConversation("bot_conv_old", { role: "sandboxed" });
    cleaner.registerConversation("bot_conv_active", { role: "elevated" });
    // personal_owner_chat is NEVER registered in bot_agy_sessions

    const stats = cleaner.flushAll({ excludeConversationIds: ["bot_conv_active"] });
    assert.equal(stats.flushedSessions, 1);
    assert.equal(stats.skippedActive, 1);
    assert.equal(stats.removedArtifacts, 3);

    // Old bot session removed completely
    assert.equal(fs.existsSync(path.join(agyDataDir, "brain", "bot_conv_old")), false);
    assert.equal(fs.existsSync(path.join(agyDataDir, "conversations", "bot_conv_old.pb")), false);

    // Active bot session preserved
    assert.equal(fs.existsSync(path.join(agyDataDir, "brain", "bot_conv_active")), true);

    // Owner personal agy chat 100% untouched!
    assert.equal(fs.existsSync(path.join(agyDataDir, "brain", "personal_owner_chat")), true);
    assert.equal(fs.existsSync(path.join(agyDataDir, "conversations", "personal_owner_chat.pb")), true);
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
