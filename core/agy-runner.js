import { spawn } from "node:child_process";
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
 * Runs a Worker agy process with abort signal, timeout, and session management.
 */
export async function runWorkerAgy({
  prompt,
  continueSession = false,
  sessionId = null,
  timeoutMs = config.workerTimeoutMs,
  signal = null,
  cwd = config.rootDir,
  project = "whatsapp-bot",
  model = config.agyModel,
  effort = config.agyEffort
}) {
  const args = [];

  // Isolate sessions under dedicated project to avoid polluting personal CLI history
  if (project) {
    args.push("--project", project);
  }

  // Fast & responsive model and reasoning effort settings
  if (model) {
    args.push("--model", model);
  }
  if (effort) {
    args.push("--effort", effort);
  }

  // Auto-approve tool calls for headless non-interactive execution
  args.push("--dangerously-skip-permissions");

  // Build CLI arguments according to session continuity
  if (sessionId) {
    args.push("-r", sessionId, "-p", prompt);
  } else if (continueSession) {
    args.push("-c", "-p", prompt);
  } else {
    // Guaranteed fresh session (first turn or post-purge)
    args.push("-p", prompt);
  }

  const executable = resolveAgyBin();
  const env = { ...process.env, AGY_ROLE: "worker", DISABLE_WA_MESSAGING: "false" };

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

    // Handle AbortSignal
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

    // Handle hard execution timeout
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

      // Attempt to extract session / conversation ID from output if present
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
 * Builds a structured, high-signal prompt for Worker agy.
 */
export function buildWorkerPrompt(msgData, options = {}) {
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
    `[INCOMING WHATSAPP MESSAGE]`,
    `- Message ID: ${id}`,
    `- Chat JID (Target Recipient for replies): ${remoteJid}`,
    `- Sender JID: ${senderJid}`,
    `- Sender Name: ${senderName || "WhatsApp User"}`,
    `- Role: ${isOwner ? "Owner (Full Authorization)" : "User"}`,
    `- Chat Type: ${isGroup ? "Group Chat" : "Direct Message (1-on-1)"}`,
    `- Trigger Type: ${triggerType || "Direct"}`
  ];

  if (quoted) {
    lines.push(`- Quoted Context:`);
    lines.push(`  ID: ${quoted.id}`);
    lines.push(`  Sender: ${quoted.senderJid}`);
    lines.push(`  Text: "${quoted.text}"`);
  }

  if (mediaInfo) {
    lines.push(`- Attached Inbound Media:`);
    lines.push(`  Type: ${mediaInfo.mediaType}`);
    lines.push(`  MIME: ${mediaInfo.mimetype}`);
    lines.push(`  File Path: ${mediaInfo.filePath}`);
    lines.push(`  Size: ${mediaInfo.sizeBytes} bytes`);
  }

  lines.push(``);
  lines.push(`User Request / Prompt:`);
  lines.push(`"""`);
  lines.push(promptText || text);
  lines.push(`"""`);
  lines.push(``);
  lines.push(`AUTONOMOUS AGENT INSTRUCTIONS:`);
  lines.push(`1. YOU ARE AN AUTONOMOUS AGENTIC AI ASSISTANT on WhatsApp. You think independently and decide which tools and calls to execute to fulfill the user's directive.`);
  lines.push(`2. REAL-TIME PROGRESSIVE CHAT UPDATES (MULTI-STEP MESSAGING):`);
  lines.push(`   - WhatsApp users dislike long silent pauses! When performing multi-step operations (like downloading videos, running code, analyzing data):`);
  lines.push(`   - Immediately call 'wa_send_message' to acknowledge receipt (e.g., "⏳ Sedang memproses dan mengunduh video..."). This reassures the user instantly in chat!`);
  lines.push(`   - You can call 'wa_send_message' MULTIPLE TIMES during your turn to report progress between tool executions.`);
  lines.push(`   - Then perform the background work (bash / yt-dlp / script) and deliver the final result via 'wa_send_media' or 'wa_send_message'.`);
  lines.push(`3. Handling Media Downloads & Code Tasks:`);
  lines.push(`   - If the user asks to download a video or audio (e.g. TikTok, YouTube, Reddit, Instagram, Twitter/X, URL):`);
  lines.push(`     * Step 1: Immediately send a quick status via 'wa_send_message' (e.g. "Sedang mengunduh video dari tautan...").`);
  lines.push(`     * Step 2: Use bash to run: yt-dlp -o "sandbox/%(title)s.%(ext)s" "<url>"`);
  lines.push(`     * Step 3: Once downloaded, dispatch the media file via 'wa_send_media' with a caption.`);
  lines.push(`   - If the user asks for code execution, calculations, or data processing, execute scripts strictly inside 'sandbox/'.`);
  lines.push(`4. Available Tool Calls:`);
  lines.push(`   - 'wa_send_message': Send text messages (can be called multiple times during one turn!).`);
  lines.push(`   - 'wa_send_media': Send media files from sandbox/ or temp/media/ (video, image, audio, doc).`);
  lines.push(`   - 'wa_read_logs': If you need further chat context or historical messages from this group/DM, call wa_read_logs({ chatJid: "${remoteJid}", limit: 20 }).`);
  lines.push(`   - 'wa_react': Send an emoji reaction to a message.`);
  lines.push(`5. Communication & Speed:`);
  lines.push(`   - Be fast, concise, and helpful (reply in Indonesian).`);
  lines.push(`   - Keep sandbox writes strictly within 'sandbox/'. Never read or expose .env or server secrets.`);

  return lines.join("\n");
}

export default {
  runWorkerAgy,
  buildWorkerPrompt
};
