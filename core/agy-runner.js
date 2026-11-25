import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import config from "./config.js";

/**
 * Resolves the executable name across platforms (e.g. agy.cmd on Windows).
 */
function resolveAgyBin() {
  const bin = config.agyBin || "agy";
  if (process.platform === "win32" && !bin.endsWith(".cmd") && !bin.endsWith(".exe")) {
    return `${bin}.cmd`;
  }
  return bin;
}

/**
 * Base executor for spawning an agy process with timeout, abort signal, and env controls.
 */
async function executeAgy({
  prompt,
  continueSession = false,
  sessionId = null,
  timeoutMs = 120000,
  signal = null,
  cwd = config.rootDir,
  project = "whatsapp-bot",
  model = config.agyModel,
  effort = config.agyEffort,
  extraEnv = {}
}) {
  const args = [];

  // Isolate sessions under dedicated project
  if (project) {
    args.push("--project", project);
  }

  // Model & reasoning effort
  if (model) {
    args.push("--model", model);
  }
  if (effort) {
    args.push("--effort", effort);
  }

  // Headless execution: auto-approve tools
  args.push("--dangerously-skip-permissions");

  // Session flags
  if (sessionId) {
    args.push("-r", sessionId, "-p", prompt);
  } else if (continueSession) {
    args.push("-c", "-p", prompt);
  } else {
    args.push("-p", prompt);
  }

  const executable = resolveAgyBin();
  const env = {
    ...process.env,
    ...extraEnv
  };

  return new Promise((resolve) => {
    let stdoutData = "";
    let stderrData = "";
    let timedOut = false;
    let aborted = false;
    let timeoutTimer = null;
    let killTimer = null;

    let child = null;
    try {
      child = spawn(executable, args, {
        cwd,
        env,
        shell: process.platform === "win32"
      });
    } catch (err) {
      return resolve({
        ok: false,
        code: 1,
        stdout: "",
        stderr: `Failed to spawn agy process: ${err.message}`,
        sessionId: null,
        aborted: false,
        timedOut: false
      });
    }

    if (signal) {
      if (signal.aborted) {
        try {
          child.kill("SIGKILL");
        } catch {}
        return resolve({
          ok: false,
          code: 1,
          stdout: "",
          stderr: "Aborted before start",
          sessionId: null,
          aborted: true,
          timedOut: false
        });
      }
      signal.addEventListener(
        "abort",
        () => {
          aborted = true;
          try {
            child.kill("SIGTERM");
            killTimer = setTimeout(() => {
              try {
                child.kill("SIGKILL");
              } catch {}
            }, 3000);
            if (killTimer.unref) killTimer.unref();
          } catch {}
        },
        { once: true }
      );
    }

    if (timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill("SIGTERM");
          killTimer = setTimeout(() => {
            try {
              child.kill("SIGKILL");
            } catch {}
          }, 3000);
          if (killTimer.unref) killTimer.unref();
        } catch {}
      }, timeoutMs);
      if (timeoutTimer.unref) timeoutTimer.unref();
    }

    child.stdout?.on("data", (chunk) => {
      stdoutData += chunk.toString();
    });

    child.stderr?.on("data", (chunk) => {
      stderrData += chunk.toString();
    });

    child.on("error", (err) => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      resolve({
        ok: false,
        code: 1,
        stdout: stdoutData,
        stderr: `${stderrData}\nProcess Error: ${err.message}`,
        sessionId: null,
        aborted,
        timedOut
      });
    });

    child.on("close", (code) => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);

      let extractedSessionId = null;
      const sessionMatch = stdoutData.match(/Session ID:\s*([a-zA-Z0-9_-]+)/i);
      if (sessionMatch) {
        extractedSessionId = sessionMatch[1];
      }

      resolve({
        ok: code === 0 && !aborted && !timedOut,
        code: code ?? 1,
        stdout: stdoutData,
        stderr: stderrData,
        sessionId: extractedSessionId || sessionId,
        aborted,
        timedOut
      });
    });
  });
}

/**
 * TIER 1: Fast Interactive Dispatcher
 * Instant latency, acknowledges the user on WhatsApp, answers simple questions directly,
 * or formulates a structured task for the Tier 2 Worker AI.
 */
export async function runDispatcherAgy({
  prompt,
  continueSession = false,
  sessionId = null,
  timeoutMs = config.dispatcherTimeoutMs,
  signal = null,
  cwd = config.rootDir,
  project = "whatsapp-bot"
}) {
  return executeAgy({
    prompt,
    continueSession,
    sessionId,
    timeoutMs,
    signal,
    cwd,
    project,
    model: config.dispatcherModel,
    effort: config.dispatcherEffort,
    extraEnv: {
      AGY_ROLE: "dispatcher",
      DISABLE_WA_MESSAGING: "false"
    }
  });
}

/**
 * TIER 2: Deep Sandbox Worker Specialist
 * Runs with high reasoning effort in an EPHEMERAL task session (isolated from multi-turn chat history),
 * executing bash commands, media processing, or deep code analysis inside sandbox/.
 */
export async function runWorkerAgy({
  prompt,
  timeoutMs = config.workerTimeoutMs,
  signal = null,
  cwd = config.rootDir,
  project = "whatsapp-bot-worker"
}) {
  // Always run ephemeral without session resume (-p only) to prevent token bloat
  return executeAgy({
    prompt,
    continueSession: false,
    sessionId: null,
    timeoutMs,
    signal,
    cwd,
    project,
    model: config.workerModel,
    effort: config.workerEffort,
    extraEnv: {
      AGY_ROLE: "worker",
      DISABLE_WA_MESSAGING: "false"
    }
  });
}

/**
 * Builds the prompt for Tier 1: Fast Dispatcher.
 */
export function buildDispatcherPrompt(msgData) {
  const {
    id,
    remoteJid,
    senderJid,
    senderName,
    isOwner,
    isGroup,
    triggerType,
    text,
    promptText,
    quoted,
    mediaInfo
  } = msgData;

  const lines = [
    `[TIER 1: INTERACTIVE WHATSAPP DISPATCHER]`,
    `- Message ID: ${id}`,
    `- Recipient Chat JID: ${remoteJid}`,
    `- Sender: ${senderName || "User"} (${senderJid})`,
    `- Role: ${isOwner ? "Owner (Full Privilege)" : "User"}`,
    `- Chat Type: ${isGroup ? "Group Chat" : "Direct Message"}`,
    `- Trigger: ${triggerType || "Direct"}`
  ];

  if (quoted) {
    lines.push(`- Quoted Context: ID ${quoted.id} from ${quoted.senderJid}: "${quoted.text}"`);
  }

  if (mediaInfo) {
    lines.push(`- Attached Media: ${mediaInfo.mediaType} (${mediaInfo.mimetype}, ${mediaInfo.filePath})`);
  }

  lines.push(``);
  lines.push(`User Message:`);
  lines.push(`"""`);
  lines.push(promptText || text);
  lines.push(`"""`);
  lines.push(``);
  lines.push(`DISPATCHER DIRECTIVES:`);
  lines.push(`1. INSTANT ACKNOWLEDGEMENT / FAST ACTION: WhatsApp users dislike delays. Be snappy and responsive!`);
  lines.push(`2. TASK TRIAGE & TOOLS:`);
  lines.push(`   - Case A: Simple chat, greeting, tag/mention someone, send sticker, group check, or direct question.`);
  lines.push(`     -> Execute DIRECTLY! You have local tools: 'wa_send_message' (supports mentions array or @phone in text), 'wa_send_sticker' (sends/converts stickers), 'wa_group_info' (lists group members), and 'wa_react'. DO NOT delegate to Deep Worker if you can do it directly!`);
  lines.push(`   - Case B: The request requires heavy research (e.g. AniList search, scraping, checking recent news), bash execution, video/audio download (yt-dlp), complex code generation/execution, or file analysis in sandbox.`);
  lines.push(`     -> First send a quick ack via 'wa_send_message' ("Tunggu sebentar, aku coba cek..."), then output a structured task directive block for Tier 2 Worker:`);
  lines.push(`        <<<DEEP_WORKER_TASK>>>`);
  lines.push(`        [Detailed description of what the Tier 2 Worker must research, execute, or download]`);
  lines.push(`        <<<END_DEEP_WORKER_TASK>>>`);
  lines.push(`3. Language: Always communicate naturally in Indonesian.`);

  return lines.join("\n");
}

/**
 * Builds the prompt for Tier 2: Deep Sandbox Specialist.
 */
export function buildWorkerPrompt(msgData, workerTask, taskSandboxDir = null) {
  const {
    id,
    remoteJid,
    senderJid,
    senderName,
    isOwner,
    isGroup,
    text,
    promptText,
    mediaInfo
  } = msgData;

  const lines = [
    `[TIER 2: DEEP SANDBOX WORKER SPECIALIST]`,
    `- Target WhatsApp Chat JID: ${remoteJid}`,
    `- User: ${senderName || "User"} (${senderJid}) [${isOwner ? "Owner" : "User"}]`,
    `- Chat Type: ${isGroup ? "Group" : "DM"}`,
    `- Message ID: ${id}`
  ];

  if (taskSandboxDir) {
    lines.push(`- Dedicated Task Sandbox: ${taskSandboxDir}`);
  }

  if (mediaInfo) {
    lines.push(`- Inbound File: ${mediaInfo.filePath} (${mediaInfo.mediaType})`);
  }

  lines.push(``);
  lines.push(`Original User Prompt: "${promptText || text}"`);
  lines.push(``);
  lines.push(`Assigned Task Objective:`);
  lines.push(`"""`);
  lines.push(workerTask || promptText || text);
  lines.push(`"""`);
  lines.push(``);
  lines.push(`SPECIALIST INSTRUCTIONS:`);
  lines.push(`1. You have access to bash, tools, and an isolated ephemeral sub-sandbox workspace.`);
  if (taskSandboxDir) {
    lines.push(`   - Your working directory is: ${taskSandboxDir}`);
    lines.push(`   - All code execution, downloads (yt-dlp), scripts, and temporary files MUST be created inside this workspace directory or 'sandbox/'.`);
  } else {
    lines.push(`   - All code execution, downloads (yt-dlp), and temporary file creation MUST take place inside 'sandbox/'.`);
  }
  lines.push(`2. For research tasks (like AniList, Anime season, or web queries): use curl, python scripts, or web endpoints to retrieve authentic, high-quality data.`);
  lines.push(`3. Deliberately check and verify your results before completing.`);
  lines.push(`4. Deliver your results using the appropriate WhatsApp tools:`);
  lines.push(`   - 'wa_send_message': Send text with optional mentions (array of JIDs or @phone in text).`);
  lines.push(`   - 'wa_send_sticker': Send an image/video as a native WhatsApp sticker (auto-converts via ffmpeg).`);
  lines.push(`   - 'wa_send_media': Send media files (video, audio, image, doc) from sandbox/ or temp/media/.`);
  lines.push(`   - 'wa_group_info': Retrieve group members, participant list, and admin roles.`);
  lines.push(`   - 'wa_react': Send an emoji reaction.`);
  lines.push(`   - Or print your clean answer in your final output so orchestrator can deliver it.`);
  lines.push(`5. Language: Indonesian. Never access .env or secret server files.`);

  return lines.join("\n");
}

/**
 * Safe cleanup of agy-cli brain transcripts and conversation files on the VPS to prevent disk bloat.
 */
export function pruneAgyBrainHistory({ maxAgeHours = 24, excludeSessionIds = [] } = {}) {
  try {
    const home = process.env.HOME || "/root";
    const brainDir = path.join(home, ".gemini", "antigravity-cli", "brain");
    if (!fs.existsSync(brainDir)) return { prunedCount: 0 };

    const now = Date.now();
    const maxAgeMs = maxAgeHours * 60 * 60 * 1000;
    const entries = fs.readdirSync(brainDir, { withFileTypes: true });
    let prunedCount = 0;

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (excludeSessionIds.includes(entry.name)) continue;

      const entryPath = path.join(brainDir, entry.name);
      try {
        const stat = fs.statSync(entryPath);
        if (now - stat.mtimeMs > maxAgeMs) {
          fs.rmSync(entryPath, { recursive: true, force: true });
          prunedCount++;
          console.log(`[history-cleaner] Pruned expired agy brain directory: ${entry.name}`);
        }
      } catch {}
    }

    return { prunedCount };
  } catch (err) {
    console.warn(`[history-cleaner] Warning during brain history pruning: ${err.message}`);
    return { prunedCount: 0, error: err.message };
  }
}

/**
 * Deletes a specific purged agy session brain directory.
 */
export function deleteAgySessionBrain(sessionId) {
  if (!sessionId || typeof sessionId !== "string") return false;
  // Strictly validate ID shape to prevent directory traversal
  if (!/^[a-zA-Z0-9_-]+$/.test(sessionId)) return false;

  try {
    const home = process.env.HOME || "/root";
    const targetDir = path.join(home, ".gemini", "antigravity-cli", "brain", sessionId);
    if (fs.existsSync(targetDir)) {
      fs.rmSync(targetDir, { recursive: true, force: true });
      console.log(`[history-cleaner] Deleted purged agy session: ${sessionId}`);
      return true;
    }
  } catch (err) {
    console.warn(`[history-cleaner] Failed to delete session brain ${sessionId}: ${err.message}`);
  }
  return false;
}

/**
 * Safe cleanup of an ephemeral task run directory in sandbox/runs/<taskId>.
 */
export function cleanupTaskRunDir(taskDir) {
  if (!taskDir || typeof taskDir !== "string") return false;
  try {
    if (fs.existsSync(taskDir)) {
      fs.rmSync(taskDir, { recursive: true, force: true });
      console.log(`[sandbox-cleaner] Cleaned up ephemeral task directory: ${path.basename(taskDir)}`);
      return true;
    }
  } catch (err) {
    console.warn(`[sandbox-cleaner] Warning: Failed to cleanup task directory ${taskDir}: ${err.message}`);
  }
  return false;
}

export default {
  runDispatcherAgy,
  runWorkerAgy,
  buildDispatcherPrompt,
  buildWorkerPrompt,
  pruneAgyBrainHistory,
  deleteAgySessionBrain,
  cleanupTaskRunDir
};
