import assert from "node:assert/strict";
import test from "node:test";
import { BotDatabase } from "../src/shared/db.js";
import { JidResolver } from "../src/gateway/jid-resolver.js";

test("Adaptive bot_mode detects 'self' when bot number matches owner (PN or LID)", () => {
  const db = new BotDatabase(":memory:");
  const resolver = new JidResolver({
    db,
    ownerJids: ["6281234567890@s.whatsapp.net"]
  });

  // Same PN -> self
  assert.equal(
    resolver.resolveAdaptiveBotMode("auto", { id: "6281234567890:12@s.whatsapp.net", lid: "111222333444555@lid" }),
    "self"
  );

  // Explicit override still honored
  assert.equal(
    resolver.resolveAdaptiveBotMode("dedicated", { id: "6281234567890:12@s.whatsapp.net" }),
    "dedicated"
  );

  db.close();
});

test("Adaptive bot_mode detects 'dedicated' when bot number differs from owner", () => {
  const db = new BotDatabase(":memory:");
  const resolver = new JidResolver({
    db,
    ownerJids: ["6281234567890@s.whatsapp.net"]
  });

  assert.equal(
    resolver.resolveAdaptiveBotMode("auto", { id: "6289876543210:4@s.whatsapp.net", lid: "999888777666555@lid" }),
    "dedicated"
  );

  db.close();
});
