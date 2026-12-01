import test from "node:test";
import assert from "node:assert/strict";
import {
  MODEL_SHORTCUTS,
  formatModelLabel,
  loadConfig,
  normalizeModelSelection,
  parseModelCommandArgs,
  resolveChatModel
} from "../src/shared/config.js";
import { buildAgySpawnArgs } from "../src/agent-daemon/agy-pool.js";

test("loadConfig defaults to gemini-4-hydrogen-medium with no forced --effort", () => {
  const cfg = loadConfig({});
  assert.equal(cfg.defaultModel, "gemini-4-hydrogen-medium");
  assert.equal(cfg.defaultEffort, null);

  // Legacy .env that sets BOTH suffixed DEFAULT_MODEL and DEFAULT_EFFORT must not conflict
  const cfgLegacy = loadConfig({
    DEFAULT_MODEL: "gemini-4-neon-high",
    DEFAULT_EFFORT: "medium"
  });
  assert.equal(cfgLegacy.defaultModel, "gemini-4-neon-high");
  assert.equal(cfgLegacy.defaultEffort, null);

  // Explicit base model + DEFAULT_EFFORT is preserved
  const cfgBase = loadConfig({
    DEFAULT_MODEL: "gemini-4-hydrogen",
    DEFAULT_EFFORT: "medium"
  });
  assert.equal(cfgBase.defaultModel, "gemini-4-hydrogen");
  assert.equal(cfgBase.defaultEffort, "medium");

  // Non-effort model without DEFAULT_EFFORT stays clean
  const cfgOrch = loadConfig({
    DEFAULT_MODEL: "gemini-pro-orchestrator"
  });
  assert.equal(cfgOrch.defaultModel, "gemini-pro-orchestrator");
  assert.equal(cfgOrch.defaultEffort, null);
});

test("parseModelCommandArgs prevents --model / --effort conflicts for all !model inputs", () => {
  // Reported edge case: `!model gemini-4-neon-high`
  assert.deepEqual(parseModelCommandArgs(["gemini-4-neon-high"]), {
    model: "gemini-4-neon-high",
    effort: null
  });

  assert.deepEqual(parseModelCommandArgs(["gemini-4-neon-xhigh"]), {
    model: "gemini-4-neon-xhigh",
    effort: null
  });

  // Model without effort variants
  assert.deepEqual(parseModelCommandArgs(["gemini-pro-orchestrator"]), {
    model: "gemini-pro-orchestrator",
    effort: null
  });

  // Base model without explicit effort
  assert.deepEqual(parseModelCommandArgs(["gemini-4-neon"]), {
    model: "gemini-4-neon",
    effort: null
  });

  // Base model with explicit effort
  assert.deepEqual(parseModelCommandArgs(["gemini-4-neon", "high"]), {
    model: "gemini-4-neon",
    effort: "high"
  });

  // Suffixed model + explicit DIFFERENT effort: strip conflicting suffix to base model
  assert.deepEqual(parseModelCommandArgs(["gemini-4-neon-high", "low"]), {
    model: "gemini-4-neon",
    effort: "low"
  });

  // Suffixed model + explicit SAME effort: omit redundant --effort
  assert.deepEqual(parseModelCommandArgs(["gemini-4-neon-high", "high"]), {
    model: "gemini-4-neon-high",
    effort: null
  });

  // Suffixed model + unrecognized second arg
  assert.deepEqual(parseModelCommandArgs(["gemini-4-neon-high", "unknown"]), {
    model: "gemini-4-neon-high",
    effort: null
  });
});

test("resolveChatModel isolates per-chat overrides from global defaultEffort and heals legacy DB rows", () => {
  const cfgWithBaseDefault = loadConfig({
    DEFAULT_MODEL: "gemini-4-hydrogen",
    DEFAULT_EFFORT: "medium"
  });

  // Chat without override inherits global default
  assert.deepEqual(resolveChatModel({ model: null, effort: null }, cfgWithBaseDefault), {
    model: "gemini-4-hydrogen",
    effort: "medium",
    isOverride: false
  });

  // Chat with override must NOT inherit global defaultEffort
  assert.deepEqual(
    resolveChatModel({ model: "gemini-4-neon-high", effort: null }, cfgWithBaseDefault),
    {
      model: "gemini-4-neon-high",
      effort: null,
      isOverride: true
    }
  );

  // Corrupted/legacy DB row with conflicting effort is healed safely
  assert.deepEqual(
    resolveChatModel({ model: "gemini-4-neon-high", effort: "medium" }, cfgWithBaseDefault),
    {
      model: "gemini-4-neon-high",
      effort: null,
      isOverride: true
    }
  );

  // Legacy DB row with base model + effort stays intact
  assert.deepEqual(
    resolveChatModel({ model: "gemini-4-neon", effort: "medium" }, cfgWithBaseDefault),
    {
      model: "gemini-4-neon",
      effort: "medium",
      isOverride: true
    }
  );
});

test("buildAgySpawnArgs never emits conflicting --effort alongside suffixed --model", () => {
  const suffixedArgs = buildAgySpawnArgs({
    project: "whatsapp-bot",
    model: "gemini-4-neon-high",
    effort: "medium",
    sandbox: false
  });
  assert.ok(suffixedArgs.includes("--model"));
  assert.equal(suffixedArgs[suffixedArgs.indexOf("--model") + 1], "gemini-4-neon-high");
  assert.equal(suffixedArgs.includes("--effort"), false);

  const baseArgs = buildAgySpawnArgs({
    project: "whatsapp-bot",
    model: "gemini-4-neon",
    effort: "high",
    sandbox: false
  });
  assert.equal(baseArgs[baseArgs.indexOf("--model") + 1], "gemini-4-neon");
  assert.equal(baseArgs[baseArgs.indexOf("--effort") + 1], "high");

  const orchArgs = buildAgySpawnArgs({
    project: "whatsapp-bot",
    model: "gemini-pro-orchestrator",
    effort: null,
    sandbox: false
  });
  assert.equal(orchArgs[orchArgs.indexOf("--model") + 1], "gemini-pro-orchestrator");
  assert.equal(orchArgs.includes("--effort"), false);
});

test("MODEL_SHORTCUTS and formatModelLabel stay clean and conflict-free", () => {
  assert.deepEqual(MODEL_SHORTCUTS.low, { model: "gemini-4-hydrogen-low", effort: null });
  assert.deepEqual(MODEL_SHORTCUTS.medium, { model: "gemini-4-hydrogen-medium", effort: null });
  assert.deepEqual(MODEL_SHORTCUTS.high, { model: "gemini-4-hydrogen-high", effort: null });

  assert.equal(formatModelLabel("gemini-4-hydrogen-medium", "medium"), "gemini-4-hydrogen-medium");
  assert.equal(formatModelLabel("gemini-4-neon", "high"), "gemini-4-neon (effort: high)");
  assert.equal(formatModelLabel("gemini-pro-orchestrator", null), "gemini-pro-orchestrator");

  assert.deepEqual(normalizeModelSelection("claude-sonnet-5-5-medium", "medium"), {
    model: "claude-sonnet-5-5-medium",
    effort: null
  });
});
