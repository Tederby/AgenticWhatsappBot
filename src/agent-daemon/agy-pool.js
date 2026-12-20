import crypto from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { normalizeModelSelection } from "../shared/config.js";

export function buildAgySpawnArgs({
  project = null,
  model = null,
  effort = null,
  resumeConversationId = null,
  sandbox = true,
  useOsSandbox = true,
  sandboxRoMode = "broad",
  sandboxReadonlyPaths = []
} = {}) {
  const args = [];
  const { model: effectiveModel, effort: effectiveEffort } = normalizeModelSelection(model, effort);
  if (project) args.push("--project", project);
  if (effectiveModel) args.push("--model", effectiveModel);
  if (effectiveEffort) args.push("--effort", effectiveEffort);
  if (resumeConversationId) args.push("--resume", String(resumeConversationId));
  if (sandbox && useOsSandbox) args.push("--sandbox");
  if (sandbox) {
    // Allow broad read-only file access outside session sandbox while PreToolUse hook enforces Strict Denylist + Sandbox-Only Writes
    args.push("--settings", JSON.stringify({ allowNonWorkspaceAccess: true }));
    if (sandboxRoMode === "curated") {
      for (const dir of sandboxReadonlyPaths) {
        if (dir && fs.existsSync(dir)) {
          args.push("--add-dir", dir);
        }
      }
    }
  }
  args.push("--dangerously-skip-permissions");
  args.push("--input-format", "stream-json", "--output-format", "stream-json");
  return args;
}

export function parseStreamJsonLine(line) {
  if (!line || typeof line !== "string") return null;
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

export function formatStreamInputUserMessage(prompt) {
  return (
    JSON.stringify({
      event: "user",
      message: {
        role: "user",
        content: String(prompt ?? "")
      }
    }) + "\n"
  );
}

export function describeStepProgress(stepUpdate) {
  if (!stepUpdate || typeof stepUpdate !== "object") return null;
  const stepType = String(stepUpdate.step_type || "").toLowerCase();
  const toolName = String(
    stepUpdate.tool_name || stepUpdate.tool || stepUpdate.name || stepUpdate.tool_call?.name || ""
  ).toLowerCase();

  if (stepType === "user_input") return null;

  if (toolName) {
    if (toolName.includes("wa_search_messages") || toolName.includes("wa_chat_context")) {
      return { phase: "recall", toolName, label: "🔎 *Menarik konteks obrolan...*" };
    }
    if (toolName.includes("wa_check_number")) {
      return { phase: "check_number", toolName, label: "📱 *Memeriksa nomor di WhatsApp...*" };
    }
    if (toolName.includes("wa_send_media") || toolName.includes("wa_send_sticker") || toolName.includes("wa_send_album")) {
      return { phase: "dispatch_media", toolName, label: "📤 *Mengirim media ke WhatsApp...*" };
    }
    if (toolName.includes("wa_get_media")) {
      return { phase: "download_media", toolName, label: "📥 *Mengunduh & memeriksa media...*" };
    }
    if (toolName.includes("wa_memory_")) {
      return { phase: "memory", toolName, label: "🧠 *Mengakses memori chat...*" };
    }
    if (toolName.includes("wa_schedule") || toolName.includes("schedules")) {
      return { phase: "schedule", toolName, label: "⏰ *Mengelola pengingat terjadwal...*" };
    }
    if (toolName.includes("wa_send_group_status")) {
      return { phase: "group_status", toolName, label: "📢 *Mengunggah story grup...*" };
    }
    if (toolName.includes("wa_")) {
      return { phase: "whatsapp_tool", toolName, label: "💬 *Berinteraksi dengan WhatsApp...*" };
    }
    if (toolName.includes("search_web") || toolName.includes("url") || toolName.includes("browser")) {
      return { phase: "research", toolName, label: "🌐 *Mencari informasi di internet...*" };
    }
    if (toolName.includes("run_command") || toolName.includes("shell") || toolName.includes("bash")) {
      return { phase: "command", toolName, label: "⚙️ *Menjalankan perintah di sandbox...*" };
    }
    if (toolName.includes("write") || toolName.includes("edit") || toolName.includes("replace")) {
      return { phase: "write", toolName, label: "📝 *Menyusun file & dokumen...*" };
    }
    if (toolName.includes("read") || toolName.includes("view") || toolName.includes("grep") || toolName.includes("find")) {
      return { phase: "inspect", toolName, label: "🔍 *Membaca & menganalisis file...*" };
    }
    return { phase: "tool", toolName, label: `🔧 *Menggunakan tool ${toolName}...*` };
  }

  if (stepType.includes("think") || stepType.includes("reason")) {
    return { phase: "thinking", toolName: null, label: "🧠 *Sedang berpikir...*" };
  }
  if (stepType.includes("tool") || stepType.includes("command") || stepType.includes("call")) {
    return { phase: "tool", toolName: stepType, label: "⚙️ *Memproses tugas di sandbox...*" };
  }
  if (stepType === "agent_response" && stepUpdate.state === "ACTIVE") {
    return { phase: "responding", toolName: null, label: "✍️ *Menyusun jawaban...*" };
  }
  return null;
}

/**
 * Builds a scrubbed environment for non-owner worker processes (`sandboxed` and `mod_elevated`)
 * so host `.env` secrets (IPC_SHARED_SECRET, TELEGRAM_BOT_TOKEN, ALERT_WEBHOOK_URL, OWNER_JIDS, etc.)
 * are NEVER leaked into child processes.
 */
export function buildScrubbedWorkerEnv(baseEnv = process.env, extraEnv = {}) {
  const allowExact = new Set([
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "SHELL",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TZ",
    "TERM",
    "COLORTERM",
    "NODE_ENV",
    "NO_COLOR",
    "FORCE_COLOR",
    "XDG_CONFIG_HOME",
    "XDG_CACHE_HOME",
    "XDG_DATA_HOME",
    "XDG_RUNTIME_DIR",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "no_proxy",
    "SSL_CERT_FILE",
    "NODE_EXTRA_CA_CERTS"
  ]);

  const safe = {};
  for (const [k, v] of Object.entries(baseEnv || {})) {
    if (v === undefined || v === null) continue;
    if (allowExact.has(k) || k.startsWith("LC_") || k.startsWith("NVM_")) {
      safe[k] = v;
    }
  }
  return { ...safe, ...extraEnv };
}

/**
 * Persistent warm `agy` process speaking `--input-format stream-json --output-format stream-json`.
 * Each process gets its own unique `processToken` (bound to bridge-server upon claim)
 * and isolated sandbox working directory when sandboxed or mod_elevated.
 */
export class WarmAgyProcess {
  constructor({
    agyBin = "agy",
    project = "whatsapp-bot",
    model,
    effort,
    resumeConversationId = null,
    cwd,
    sandbox = true,
    sessionMode = null,
    useOsSandbox = true,
    workerUid = null,
    workerGid = null,
    botRoot = null,
    sandboxRoMode = "broad",
    sandboxReadonlyPaths = [],
    processToken,
    bridgePort,
    onConversationInit = null,
    onDisposed = null
  }) {
    this.agyBin = process.platform === "win32" && !agyBin.endsWith(".cmd") ? `${agyBin}.cmd` : agyBin;
    this.project = project;
    const normalized = normalizeModelSelection(model, effort ?? null);
    this.model = normalized.model;
    this.effort = normalized.effort;
    this.resumeConversationId = resumeConversationId || null;
    this.cwd = cwd;
    this.sandbox = sandbox;
    this.sessionMode = sessionMode || (sandbox ? "sandboxed" : "elevated");
    this.useOsSandbox = useOsSandbox;
    this.workerUid = workerUid;
    this.workerGid = workerGid;
    this.botRoot = botRoot;
    this.sandboxRoMode = sandboxRoMode;
    this.sandboxReadonlyPaths = Array.isArray(sandboxReadonlyPaths) ? sandboxReadonlyPaths : [];
    this.processToken = processToken;
    this.bridgePort = bridgePort;
    this.onConversationInit = onConversationInit;
    this.onDisposed = onDisposed;

    this.child = null;
    this.conversationId = this.resumeConversationId || null;
    this.preserveHistoryOnDispose = false;
    this.ready = false;
    this.closed = false;
    this.busy = false;
    this.turnsCompleted = 0;
    this.spawnedAt = Date.now();
    this.lastUsedAt = Date.now();

    this._lineBuffer = "";
    this._stderrBuffer = "";
    this._readyPromise = null;
    this._resolveReady = null;
    this._rejectReady = null;
    this._activeTurn = null;

    this._start();
  }

  _start() {
    if (this.cwd && !fs.existsSync(this.cwd)) {
      fs.mkdirSync(this.cwd, { recursive: true });
    }

    const args = buildAgySpawnArgs({
      project: this.project,
      model: this.model,
      effort: this.effort,
      resumeConversationId: this.resumeConversationId,
      sandbox: this.sandbox,
      useOsSandbox: this.useOsSandbox,
      sandboxRoMode: this.sandboxRoMode,
      sandboxReadonlyPaths: this.sandboxReadonlyPaths
    });

    let sandboxTmpDir = null;
    if (this.sandbox && this.cwd) {
      sandboxTmpDir = path.join(path.resolve(this.cwd), "tmp");
      if (!fs.existsSync(sandboxTmpDir)) {
        fs.mkdirSync(sandboxTmpDir, { recursive: true });
      }
    }

    const workerExtraEnv = {
      INTERNAL_BRIDGE_PORT: String(this.bridgePort),
      AGY_SESSION_TOKEN: this.processToken,
      AGY_ROLE: "session",
      AGY_SESSION_MODE: this.sessionMode,
      AGY_SANDBOX_DIR: this.cwd ? path.resolve(this.cwd) : "",
      AGY_BOT_ROOT: this.botRoot ? path.resolve(this.botRoot) : "",
      AGY_RO_MODE: this.sandboxRoMode || "broad",
      AGY_RO_PATHS: this.sandboxReadonlyPaths.join(","),
      ...(sandboxTmpDir ? { TMPDIR: sandboxTmpDir, TEMP: sandboxTmpDir, TMP: sandboxTmpDir } : {})
    };

    const env =
      this.sessionMode === "elevated"
        ? { ...process.env, ...workerExtraEnv }
        : buildScrubbedWorkerEnv(process.env, workerExtraEnv);

    this._readyPromise = new Promise((resolve, reject) => {
      this._resolveReady = resolve;
      this._rejectReady = reject;
    });

    const bootTimer = setTimeout(() => {
      if (!this.ready && !this.closed) {
        this._rejectReady?.(new Error("Warm agy process timed out waiting for init event"));
        this.dispose();
      }
    }, 40000);
    if (bootTimer.unref) bootTimer.unref();

    const spawnOpts = {
      cwd: this.cwd,
      env,
      shell: process.platform === "win32",
      stdio: ["pipe", "pipe", "pipe"]
    };
    if (this.sessionMode !== "elevated" && process.platform !== "win32") {
      if (Number.isInteger(this.workerUid)) spawnOpts.uid = this.workerUid;
      if (Number.isInteger(this.workerGid)) spawnOpts.gid = this.workerGid;
    }

    try {
      this.child = spawn(this.agyBin, args, spawnOpts);
    } catch (err) {
      clearTimeout(bootTimer);
      this.closed = true;
      this._rejectReady?.(err);
      return;
    }

    this.child.stdout?.on("data", (chunk) => {
      this._lineBuffer += chunk.toString("utf-8");
      let idx;
      while ((idx = this._lineBuffer.indexOf("\n")) !== -1) {
        const line = this._lineBuffer.slice(0, idx);
        this._lineBuffer = this._lineBuffer.slice(idx + 1);
        this._handleLine(line, bootTimer);
      }
    });

    this.child.stderr?.on("data", (chunk) => {
      this._stderrBuffer += chunk.toString("utf-8");
      if (this._stderrBuffer.length > 8000) {
        this._stderrBuffer = this._stderrBuffer.slice(-4000);
      }
    });

    this.child.on("error", (err) => {
      clearTimeout(bootTimer);
      this._handleTermination(1, `Process error: ${err.message}`);
    });

    this.child.on("close", (code) => {
      clearTimeout(bootTimer);
      this._handleTermination(code ?? 1, this._stderrBuffer.trim() || `Exited with code ${code}`);
    });
  }

  _handleLine(line, bootTimer) {
    const parsed = parseStreamJsonLine(line);
    if (!parsed) return;

    if (parsed.event === "init") {
      this.conversationId = parsed.conversation_id || parsed.init?.conversation_id || this.conversationId;
      if (this.conversationId) {
        try {
          this.onConversationInit?.(this.conversationId, this);
        } catch {}
      }
      if (!this.ready) {
        this.ready = true;
        clearTimeout(bootTimer);
        this._resolveReady?.(this.conversationId);
      }
      return;
    }

    const turn = this._activeTurn;
    if (!turn) return;

    if (!turn.firstEventAt) turn.firstEventAt = Date.now();

    if (parsed.event === "step_update" && parsed.step_update) {
      const su = parsed.step_update;
      this._resetInactivityTimer(turn);
      if (su.conversation_id) this.conversationId = su.conversation_id;
      if (typeof su.text_delta === "string" && su.step_type === "agent_response") {
        turn.accumulatedText += su.text_delta;
      }
      if (typeof turn.onProgress === "function") {
        const progress = describeStepProgress(su);
        if (progress) {
          try {
            turn.onProgress(progress);
          } catch {}
        }
      }
      return;
    }

    if (parsed.event === "result" && parsed.result) {
      const res = parsed.result;
      if (res.conversation_id) this.conversationId = res.conversation_id;
      const ok =
        String(res.status || "").toUpperCase() === "SUCCESS" && !turn.timedOut && !turn.aborted;
      const responseText =
        typeof res.response === "string" && res.response.length > 0
          ? res.response
          : turn.accumulatedText;

      this._finishTurn({
        ok,
        code: ok ? 0 : 1,
        stdout: responseText,
        stderr: res.error || this._stderrBuffer,
        conversationId: this.conversationId,
        aborted: Boolean(turn.aborted),
        timedOut: Boolean(turn.timedOut),
        timeoutReason: turn.timeoutReason || null,
        metrics: {
          waitReadyMs: turn.readyAt - turn.startedAt,
          firstEventMs: turn.firstEventAt ? turn.firstEventAt - turn.sentAt : null,
          totalMs: Date.now() - turn.startedAt,
          modelDurationSec: typeof res.duration_seconds === "number" ? res.duration_seconds : null,
          usage: res.usage || null
        }
      });
    }
  }

  _resetInactivityTimer(turn) {
    if (!turn || !turn.inactivityTimeoutMs || turn.inactivityTimeoutMs <= 0) return;
    if (turn.inactivityTimer) clearTimeout(turn.inactivityTimer);
    turn.inactivityTimer = setTimeout(() => {
      if (this._activeTurn !== turn) return;
      turn.timedOut = true;
      turn.timeoutReason = "inactivity";
      this.dispose();
    }, turn.inactivityTimeoutMs);
    if (turn.inactivityTimer.unref) turn.inactivityTimer.unref();
  }

  _finishTurn(result) {
    const turn = this._activeTurn;
    if (!turn) return;
    this._activeTurn = null;
    this.busy = false;
    this.lastUsedAt = Date.now();
    if (result.ok) this.turnsCompleted++;
    if (turn.timeoutTimer) clearTimeout(turn.timeoutTimer);
    if (turn.inactivityTimer) clearTimeout(turn.inactivityTimer);
    if (turn.abortListener && turn.signal) {
      turn.signal.removeEventListener("abort", turn.abortListener);
    }
    turn.resolve(result);
  }

  _handleTermination(code, reason) {
    this.closed = true;
    this.ready = false;
    this.busy = false;
    if (this._rejectReady) {
      this._rejectReady(new Error(reason || "Warm agy process exited before init"));
      this._rejectReady = null;
    }
    if (this._activeTurn) {
      this._finishTurn({
        ok: false,
        code,
        stdout: this._activeTurn.accumulatedText || "",
        stderr: reason,
        conversationId: this.conversationId,
        aborted: this._activeTurn.aborted,
        timedOut: this._activeTurn.timedOut,
        timeoutReason: this._activeTurn.timeoutReason || null
      });
    }
  }

  async waitUntilReady() {
    if (this.closed) throw new Error("Warm agy process is closed");
    if (this.ready) return this.conversationId;
    return this._readyPromise;
  }

  async sendTurn(
    prompt,
    { timeoutMs = 900000, inactivityTimeoutMs = 300000, signal = null, onProgress = null } = {}
  ) {
    if (this.closed) throw new Error("Warm agy process is closed");
    if (this.busy) throw new Error("Warm agy process is already busy");

    this.busy = true;
    const startedAt = Date.now();

    try {
      await this.waitUntilReady();
    } catch (err) {
      this.busy = false;
      throw err;
    }

    if (signal?.aborted) {
      this.busy = false;
      return {
        ok: false,
        code: 1,
        stdout: "",
        stderr: "Aborted before start",
        conversationId: this.conversationId,
        aborted: true,
        timedOut: false,
        timeoutReason: null
      };
    }

    const readyAt = Date.now();
    const sentAt = Date.now();

    return new Promise((resolve) => {
      const turn = {
        startedAt,
        readyAt,
        sentAt,
        firstEventAt: null,
        accumulatedText: "",
        onProgress,
        signal,
        abortListener: null,
        timeoutTimer: null,
        inactivityTimer: null,
        inactivityTimeoutMs: Number(inactivityTimeoutMs) || 0,
        aborted: false,
        timedOut: false,
        timeoutReason: null,
        resolve
      };
      this._activeTurn = turn;

      if (signal) {
        turn.abortListener = () => {
          turn.aborted = true;
          this.dispose();
        };
        signal.addEventListener("abort", turn.abortListener, { once: true });
      }

      if (timeoutMs > 0) {
        turn.timeoutTimer = setTimeout(() => {
          if (this._activeTurn !== turn) return;
          turn.timedOut = true;
          turn.timeoutReason = "hard_cap";
          this.dispose();
        }, timeoutMs);
        if (turn.timeoutTimer.unref) turn.timeoutTimer.unref();
      }

      this._resetInactivityTimer(turn);

      try {
        this.child.stdin.write(formatStreamInputUserMessage(prompt));
      } catch (err) {
        this._finishTurn({
          ok: false,
          code: 1,
          stdout: "",
          stderr: `Failed writing to agy stdin: ${err.message}`,
          conversationId: this.conversationId,
          aborted: false,
          timedOut: false
        });
        this.dispose();
      }
    });
  }

  dispose({ preserveHistory = false } = {}) {
    if (preserveHistory) this.preserveHistoryOnDispose = true;
    if (this.closed) return;
    this.closed = true;
    this.ready = false;
    const convId = this.conversationId;
    try {
      this.child?.stdin?.end();
    } catch {}
    try {
      this.child?.kill("SIGTERM");
      const killTimer = setTimeout(() => {
        try {
          this.child?.kill("SIGKILL");
        } catch {}
        try {
          this.onDisposed?.(convId, this);
        } catch {}
      }, 1500);
      if (killTimer.unref) killTimer.unref();
    } catch {}
  }
}

/**
 * Manages pre-warmed standby `agy` processes (1 sandboxed + 1 elevated for default model)
 * so new `!agent` sessions start with near-zero cold-start latency while preserving
 * strict per-session sandbox directories and per-session Bearer bridge tokens.
 */
export class AgyProcessPool {
  constructor({ config, bridgeServer, historyCleaner, logger = console }) {
    this.config = config;
    this.bridgeServer = bridgeServer;
    this.historyCleaner = historyCleaner;
    this.logger = logger;

    this.standby = {
      sandboxed: null,
      mod_elevated: null,
      elevated: null
    };
    this._replenishing = {
      sandboxed: false,
      mod_elevated: false,
      elevated: false
    };
  }

  _spawnProcess({ profile = null, isElevated = false, model, effort, sandboxDir, resumeConversationId = null }) {
    const resolvedProfile = profile || (isElevated ? "elevated" : "sandboxed");
    const isOwnerElevated = resolvedProfile === "elevated";
    const isModElevated = resolvedProfile === "mod_elevated";

    const processToken = crypto.randomBytes(24).toString("hex");
    // Register token unbound until claimed by a real session
    this.bridgeServer.registerToken(processToken, { bound: false });

    // Owner elevated runs in botRoot; BOTH sandboxed & mod_elevated run strictly inside sandboxDir!
    const cwd = isOwnerElevated ? this.config.rootDir : sandboxDir;
    const proc = new WarmAgyProcess({
      agyBin: this.config.agyBin,
      project: isOwnerElevated
        ? "whatsapp-bot-owner"
        : isModElevated
        ? "whatsapp-bot-mod"
        : resolvedProfile === "announcer_setup" || resolvedProfile === "announcer_runtime"
        ? "whatsapp-bot-announcer"
        : "whatsapp-bot",
      model,
      effort,
      resumeConversationId,
      cwd,
      sandbox: !isOwnerElevated,
      sessionMode: resolvedProfile,
      useOsSandbox: this.config.sandboxUseOsSandbox !== false,
      workerUid: this.config.workerUid ?? null,
      workerGid: this.config.workerGid ?? null,
      botRoot: this.config.rootDir,
      sandboxRoMode: this.config.sandboxRoMode || "broad",
      sandboxReadonlyPaths: this.config.sandboxReadonlyPaths || [],
      processToken,
      bridgePort: this.config.internalBridgePort,
      onConversationInit: (convId) => {
        this.historyCleaner.registerConversation(convId, {
          role: resolvedProfile
        });
      },
      onDisposed: (convId, disposedProc) => {
        this.bridgeServer.revokeToken(processToken);
        if (
          convId &&
          !disposedProc?.preserveHistoryOnDispose &&
          this.config.cleanupAgyHistory &&
          this.config.agyHistoryMode === "auto"
        ) {
          this.historyCleaner.deleteConversationArtifacts(convId);
        }
      }
    });
    proc.sandboxDir = sandboxDir;
    proc.profile = resolvedProfile;
    return proc;
  }

  prewarm(profile = "both") {
    if (profile === "both" || profile === "all" || profile === "sandboxed") {
      this._prewarmProfile("sandboxed");
    }
    if (profile === "both" || profile === "all" || profile === "elevated") {
      this._prewarmProfile("elevated");
    }
    if (profile === "both" || profile === "all" || profile === "mod_elevated") {
      this._prewarmProfile("mod_elevated");
    }
  }

  _prewarmProfile(profile) {
    const enabled =
      profile === "elevated"
        ? this.config.prewarmOwner
        : profile === "mod_elevated"
        ? Boolean(this.config.prewarmMod)
        : this.config.prewarmSandboxed;
    if (!enabled) return;
    if (this.standby[profile] && !this.standby[profile].closed) return;
    if (this._replenishing[profile]) return;

    this._replenishing[profile] = true;
    const sandboxDir = path.join(
      this.config.sessionsDir,
      `sb_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`
    );
    fs.mkdirSync(sandboxDir, { recursive: true });

    try {
      const defaultSel = normalizeModelSelection(this.config.defaultModel, this.config.defaultEffort ?? null);
      const candidate = this._spawnProcess({
        profile,
        isElevated: profile === "elevated",
        model: defaultSel.model,
        effort: defaultSel.effort,
        sandboxDir
      });
      this.standby[profile] = candidate;
      candidate
        .waitUntilReady()
        .then(() => {
          this.logger.info?.(
            { profile, model: defaultSel.model, effort: defaultSel.effort },
            "[agy-pool] Standby warm agy process ready"
          );
        })
        .catch((err) => {
          this.logger.warn?.({ profile, err: err.message }, "[agy-pool] Standby prewarm failed");
          if (this.standby[profile] === candidate) {
            this.standby[profile] = null;
          }
          this.historyCleaner.cleanupSandboxDir(sandboxDir);
        })
        .finally(() => {
          this._replenishing[profile] = false;
        });
    } catch {
      this._replenishing[profile] = false;
      this.historyCleaner.cleanupSandboxDir(sandboxDir);
    }
  }

  /**
   * Claims a pre-warmed standby process if profile + (model, effort) match,
   * otherwise spawns a fresh warm process tailored to this session's tier, model & sandbox dir.
   */
  claim({
    sessionId,
    chatJid,
    isOwner,
    isElevated,
    sessionTier = null,
    ownerOnly = false,
    model,
    effort,
    resumeConversationId = null,
    existingSandboxDir = null
  }) {
    const resolvedTier =
      sessionTier ||
      (isElevated ? (ownerOnly ? "owner_admin" : "owner_shared") : "sandboxed");
    const profile =
      resolvedTier === "owner_admin" || resolvedTier === "owner_shared"
        ? "elevated"
        : resolvedTier === "mod_shared"
        ? "mod_elevated"
        : resolvedTier === "announcer_setup"
        ? "announcer_setup"
        : resolvedTier === "announcer_runtime"
        ? "announcer_runtime"
        : "sandboxed";

    const defaultSel = normalizeModelSelection(this.config.defaultModel, this.config.defaultEffort ?? null);
    const desiredSel = model
      ? normalizeModelSelection(model, effort ?? null)
      : defaultSel;

    let proc = null;
    const candidate = this.standby[profile] || null;
    const matchesDefault =
      !resumeConversationId &&
      desiredSel.model === defaultSel.model &&
      desiredSel.effort === defaultSel.effort;

    if (matchesDefault && candidate && !candidate.closed && !candidate.busy) {
      proc = candidate;
      this.standby[profile] = null;
      setImmediate(() => this._prewarmProfile(profile));
    } else {
      const baseSessionsDir =
        resolvedTier === "announcer_setup"
          ? this.config.announcerSessionsDir
          : resolvedTier === "announcer_runtime"
          ? this.config.announcerRuntimeDir
          : this.config.sessionsDir;
      const sandboxDir = existingSandboxDir || path.join(baseSessionsDir, sessionId);
      fs.mkdirSync(sandboxDir, { recursive: true });
      proc = this._spawnProcess({
        profile,
        isElevated: profile === "elevated",
        model: desiredSel.model,
        effort: desiredSel.effort,
        sandboxDir,
        resumeConversationId
      });
    }

    // Bind processToken strictly to this session's security scope & tier
    this.bridgeServer.bindToken(proc.processToken, {
      sessionId,
      chatJid,
      isOwner: Boolean(isOwner),
      isElevated: Boolean(isElevated || profile === "elevated" || profile === "mod_elevated"),
      ownerOnly: Boolean(ownerOnly),
      sessionTier: resolvedTier,
      sandboxDir: proc.sandboxDir
    });

    return proc;
  }

  /**
   * Spawns a dedicated ephemeral throwaway worker (never touches standby pool)
   * for stateless runtime tasks such as Agentic Announcer publishing.
   */
  spawnEphemeral({
    sessionId,
    chatJid,
    sessionTier = "announcer_runtime",
    model = null,
    effort = null,
    sandboxDir,
    announcerContext = null
  }) {
    const resolvedModel = normalizeModelSelection(
      model || this.config.announcerPublishModel || this.config.defaultModel,
      effort ?? null
    );
    fs.mkdirSync(sandboxDir, { recursive: true });
    const proc = this._spawnProcess({
      profile: sessionTier,
      isElevated: false,
      model: resolvedModel.model,
      effort: resolvedModel.effort,
      sandboxDir
    });
    this.bridgeServer.bindToken(proc.processToken, {
      sessionId,
      chatJid,
      isOwner: false,
      isElevated: false,
      ownerOnly: false,
      sessionTier,
      sandboxDir,
      announcerContext
    });
    return proc;
  }

  disposeStandby() {
    let count = 0;
    for (const profile of ["sandboxed", "mod_elevated", "elevated"]) {
      const proc = this.standby[profile];
      if (proc) {
        const dir = proc.sandboxDir;
        this.standby[profile] = null;
        proc.dispose();
        if (dir) this.historyCleaner.cleanupSandboxDir(dir);
        count++;
      }
    }
    return count;
  }

  getStandbyConversationIds() {
    const ids = [];
    for (const profile of ["sandboxed", "mod_elevated", "elevated"]) {
      const proc = this.standby[profile];
      if (proc?.conversationId && !proc.closed) ids.push(proc.conversationId);
    }
    return ids;
  }

  getStats() {
    return {
      sandboxedStandbyReady: Boolean(this.standby.sandboxed?.ready && !this.standby.sandboxed?.closed),
      modStandbyReady: Boolean(this.standby.mod_elevated?.ready && !this.standby.mod_elevated?.closed),
      elevatedStandbyReady: Boolean(this.standby.elevated?.ready && !this.standby.elevated?.closed)
    };
  }
}

export default AgyProcessPool;
