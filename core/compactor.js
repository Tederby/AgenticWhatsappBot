#!/usr/bin/env node
/**
 * AgenticWhatsappBot - Supervisor agy Compactor & Recovery Process
 *
 * Runs as an isolated child process to update overview.md under strict size limits,
 * or perform emergency recovery when Baileys crashes on an agent branch.
 */

import fs from "node:fs";
import path from "node:path";
import { execSync, spawnSync } from "node:child_process";
import config from "./config.js";
import {
  parseStreamJsonLine,
  registerBotAgySession,
  deleteAgySessionBrain
} from "./agy-runner.js";

function parseArgs() {
  const args = process.argv.slice(2);
  let inputFile = null;
  let mode = "compact";

  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--input" && args[i + 1]) {
      inputFile = args[i + 1];
      i++;
    } else if (args[i] === "--mode" && args[i + 1]) {
      mode = args[i + 1];
      i++;
    }
  }
  return { inputFile, mode };
}

/**
 * Collects deterministic system facts without spending AI tokens.
 */
function gatherDeterministicFacts() {
  let baileysVersion = "unknown";
  try {
    const pkgPath = path.join(config.rootDir, "package.json");
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8"));
      baileysVersion = pkg.dependencies?.["@whiskeysockets/baileys"] || "v7";
    }
  } catch {}

  let gitBranch = "detached";
  let recentCommits = ["(no git repo detected)"];
  try {
    gitBranch = execSync("git rev-parse --abbrev-ref HEAD", {
      cwd: config.rootDir,
      stdio: ["pipe", "pipe", "ignore"],
      encoding: "utf-8"
    }).trim();

    const commitLog = execSync("git log -n 5 --oneline", {
      cwd: config.rootDir,
      stdio: ["pipe", "pipe", "ignore"],
      encoding: "utf-8"
    }).trim();

    if (commitLog) {
      recentCommits = commitLog.split("\n").map((c) => c.trim()).filter(Boolean);
    }
  } catch {}

  let sandboxFolders = [];
  try {
    if (fs.existsSync(config.sandboxDir)) {
      sandboxFolders = fs
        .readdirSync(config.sandboxDir)
        .filter((f) => f !== ".gitkeep" && f !== "payloads");
    }
  } catch {}

  return {
    baileysVersion,
    nodeRuntime: process.version,
    gitBranch,
    recentCommits,
    sandboxFolders: sandboxFolders.length > 0 ? sandboxFolders.join(", ") : "none"
  };
}

/**
 * Handles emergency rollback on crash when requested.
 */
function handleRecovery(inputPayload) {
  console.log("[compactor] Running in --mode recover");
  try {
    let currentBranch = "";
    try {
      currentBranch = execSync("git rev-parse --abbrev-ref HEAD", {
        cwd: config.rootDir,
        stdio: ["pipe", "pipe", "ignore"],
        encoding: "utf-8"
      }).trim();
    } catch {}

    if (config.autoRollbackOnCrash && currentBranch.startsWith("agent/")) {
      console.log(`[compactor] Reverting uncommitted modifications on branch ${currentBranch}...`);
      execSync("git checkout -- whatsapp/", {
        cwd: config.rootDir,
        stdio: "inherit"
      });
      console.log("[compactor] whatsapp/ successfully restored to last clean commit.");
      return true;
    } else {
      console.log("[compactor] AUTO_ROLLBACK_ON_CRASH is disabled or not on an agent/ branch. Skipping auto-rollback.");
      return false;
    }
  } catch (err) {
    console.error("[compactor] Recovery rollback error:", err.message);
    return false;
  }
}

async function main() {
  const { inputFile, mode } = parseArgs();

  let inputData = null;
  if (inputFile && fs.existsSync(inputFile)) {
    try {
      inputData = JSON.parse(fs.readFileSync(inputFile, "utf-8"));
    } catch (err) {
      console.error("[compactor] Warning: Failed to parse input file:", err.message);
    }
  }

  if (mode === "recover") {
    handleRecovery(inputData);
    if (inputFile && fs.existsSync(inputFile)) {
      try {
        fs.unlinkSync(inputFile);
      } catch {}
    }
    process.exit(0);
  }

  // Step 1: Gather deterministic facts
  const facts = gatherDeterministicFacts();

  // Read current overview.md if available
  let previousOverview = "";
  if (fs.existsSync(config.overviewPath)) {
    previousOverview = fs.readFileSync(config.overviewPath, "utf-8");
  }

  const sessionSummary = inputData?.sessionLog || [];

  // Step 2: Formulate Supervisor agy prompt
  const supervisorPrompt = `[ROLE ISOLATION: SUPERVISOR COMPACTOR INSTANCE]
You are the dedicated offline Supervisor AI running a compaction cycle for AgenticWhatsappBot.
CRITICAL CONSTRAINT: You are strictly an offline summarization agent. You DO NOT have access to WhatsApp messaging tools and you MUST NEVER attempt to communicate with WhatsApp users or send messages. Your ONLY purpose is to produce the updated Markdown for overview.md.
Follow '.agents/skills/compact-overview/SKILL.md' strictly.

TASK:
Synthesize an authoritative, updated 'overview.md' that merges:
1. Current Deterministic Runtime Facts
2. Previous Overview context
3. Recent Owner Session summaries

STRICT REQUIREMENTS:
- Output ONLY the final raw Markdown document to stdout. No greetings, no explanations.
- TOTAL OUTPUT LENGTH MUST BE UNDER ${config.overviewMaxChars} CHARACTERS.
- Strip all non-owner content or untrusted payload discussions completely.
- Preserve deterministic runtime facts accurately.
- Follow the exact structure:
  # AgenticWhatsappBot System Overview & Context

  ## Deterministic Runtime Facts
  - Baileys Version: ${facts.baileysVersion}
  - Node Runtime: ${facts.nodeRuntime}
  - Active Sandbox Folders: ${facts.sandboxFolders}
  - Recent Git Commits:
${facts.recentCommits.map((c) => `    - ${c}`).join("\n")}

  ## Active Owner Context & Pending Tasks
  <!-- UPDATED ONLY BY SUPERVISOR AGY COMPACTOR. DO NOT MANUAL EDIT. MAX FILE SIZE 2000 CHARS. -->
  (Synthesize current progress, owner preferences, and pending tasks here)

  ## Known WhatsApp / Baileys Notes
  (Record brief factual notes on socket health, JID/LID mapping, or patches)

CURRENT DETERMINISTIC FACTS:
Baileys: ${facts.baileysVersion}
Node: ${facts.nodeRuntime}
Git: ${facts.gitBranch}
Commits: ${JSON.stringify(facts.recentCommits)}
Sandbox: ${facts.sandboxFolders}

PREVIOUS OVERVIEW:
"""
${previousOverview}
"""

RECENT OWNER SESSION LOGS:
"""
${JSON.stringify(sessionSummary, null, 2)}
"""`;

  let finalMarkdown = "";

  // Attempt fresh 1-shot agy execution
  const bin =
    process.platform === "win32" && !config.agyBin.endsWith(".cmd")
      ? `${config.agyBin}.cmd`
      : config.agyBin;

  const env = {
    ...process.env,
    AGY_ROLE: "compactor",
    DISABLE_WA_MESSAGING: "true"
  };

  try {
    const compactorArgs = [
      "--project",
      "whatsapp-bot-compactor",
      "--model",
      config.supervisorModel,
      "--effort",
      config.supervisorEffort,
      "--dangerously-skip-permissions",
      "--output-format",
      "stream-json",
      "-p",
      supervisorPrompt
    ];

    const res = spawnSync(bin, compactorArgs, {
      cwd: config.rootDir,
      env,
      encoding: "utf-8",
      shell: process.platform === "win32",
      timeout: 120000
    });

    let compactorSessionId = null;
    let extractedResponse = "";
    if (res.stdout) {
      for (const line of res.stdout.split("\n")) {
        const parsed = parseStreamJsonLine(line);
        if (!parsed) continue;
        if (parsed.event === "init" && parsed.conversation_id) {
          compactorSessionId = parsed.conversation_id;
        } else if (parsed.event === "result" && parsed.result) {
          compactorSessionId = parsed.result.conversation_id || compactorSessionId;
          if (typeof parsed.result.response === "string") {
            extractedResponse = parsed.result.response.trim();
          }
        }
      }
      if (!extractedResponse && !res.stdout.trim().startsWith("{")) {
        extractedResponse = res.stdout.trim();
      }
    }

    if (compactorSessionId) {
      registerBotAgySession(compactorSessionId, { role: "compactor" });
      if (config.cleanupAgyHistory && config.agyHistoryMode === "auto") {
        deleteAgySessionBrain(compactorSessionId);
      }
    }

    if (res.status === 0 && extractedResponse.length > 50) {
      finalMarkdown = extractedResponse;
    } else {
      console.warn("[compactor] agy compactor produced empty or failed output, falling back to deterministic synthesis.");
    }
  } catch (err) {
    console.warn("[compactor] agy execution failed:", err.message, "Using fallback.");
  }

  // Fallback synthesis if AI was unavailable
  if (!finalMarkdown) {
    const ownerNotes = previousOverview.includes("## Active Owner Context & Pending Tasks")
      ? previousOverview.split("## Active Owner Context & Pending Tasks")[1].split("## Known WhatsApp / Baileys Notes")[0].trim()
      : "- Initialized Stage 1 skeleton. No active background tasks.";

    const waNotes = previousOverview.includes("## Known WhatsApp / Baileys Notes")
      ? previousOverview.split("## Known WhatsApp / Baileys Notes")[1].trim()
      : "- Session Mode: self (anti-loop ID filtering enabled).\n- JID/LID Resolver: Active.\n- Disconnect Behavior: DisconnectReason.loggedOut requires manual re-pairing (hard stop).";

    finalMarkdown = `# AgenticWhatsappBot System Overview & Context

## Deterministic Runtime Facts
- Baileys Version: ${facts.baileysVersion}
- Node Runtime: ${facts.nodeRuntime}
- Active Sandbox Folders: ${facts.sandboxFolders}
- Recent Git Commits:
${facts.recentCommits.map((c) => `  - ${c}`).join("\n")}

## Active Owner Context & Pending Tasks
<!-- UPDATED ONLY BY SUPERVISOR AGY COMPACTOR. DO NOT MANUAL EDIT. MAX FILE SIZE 2000 CHARS. -->
${ownerNotes}

## Known WhatsApp / Baileys Notes
${waNotes}`;
  }

  // Step 3: Enforce hard character cap & atomic write
  if (finalMarkdown.length > config.overviewMaxChars) {
    finalMarkdown = finalMarkdown.slice(0, config.overviewMaxChars - 3) + "...";
  }

  const tmpPath = `${config.overviewPath}.tmp`;
  fs.writeFileSync(tmpPath, finalMarkdown, "utf-8");
  fs.renameSync(tmpPath, config.overviewPath);
  console.log(`[compactor] overview.md updated successfully (${finalMarkdown.length} chars).`);

  // Clean up handoff file
  if (inputFile && fs.existsSync(inputFile)) {
    try {
      fs.unlinkSync(inputFile);
    } catch {}
  }

  process.exit(0);
}

main().catch((err) => {
  console.error("[compactor] Fatal error in compactor:", err);
  process.exit(1);
});
