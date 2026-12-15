import fs from "node:fs";
import path from "node:path";

const SESSION_ID_PATTERN = /^[a-zA-Z0-9_-]+$/;

export function getDefaultAgyDataDir(env = process.env) {
  const home = env.HOME || "/root";
  return path.join(home, ".gemini", "antigravity-cli");
}

/**
 * 24/7 Bot-Owned Agy Session & Sandbox Cleaner.
 * Strictly removes ONLY conversation IDs recorded in SQLite `bot_agy_sessions`
 * so the owner's personal agy chats are never touched.
 */
export class AgyHistoryCleaner {
  constructor({ db, config, agyDataDir = null, logger = console }) {
    this.db = db;
    this.config = config;
    this.agyDataDir = agyDataDir || getDefaultAgyDataDir();
    this.logger = logger;
  }

  registerConversation(conversationId, meta = {}) {
    if (!conversationId || !SESSION_ID_PATTERN.test(conversationId)) return false;
    this.db.registerBotAgySession(conversationId, meta);
    return true;
  }

  deleteConversationArtifacts(conversationId) {
    if (!conversationId || !SESSION_ID_PATTERN.test(conversationId)) {
      return { deleted: false, removedPaths: [] };
    }

    const removedPaths = [];
    try {
      const brainDir = path.join(this.agyDataDir, "brain", conversationId);
      if (fs.existsSync(brainDir)) {
        fs.rmSync(brainDir, { recursive: true, force: true });
        removedPaths.push(brainDir);
      }

      for (const sub of ["conversations", "annotations"]) {
        const dirPath = path.join(this.agyDataDir, sub);
        if (!fs.existsSync(dirPath)) continue;
        for (const entry of fs.readdirSync(dirPath)) {
          if (entry === conversationId || entry.startsWith(`${conversationId}.`)) {
            const fullPath = path.join(dirPath, entry);
            fs.rmSync(fullPath, { recursive: true, force: true });
            removedPaths.push(fullPath);
          }
        }
      }

      this.db.markBotAgySessionCleaned(conversationId);
      if (removedPaths.length > 0) {
        this.logger.info?.(
          { conversationId, removedCount: removedPaths.length },
          "[history-cleaner] Removed bot agy artifacts"
        );
      }
      return { deleted: removedPaths.length > 0, removedPaths };
    } catch (err) {
      this.logger.warn?.({ err, conversationId }, "[history-cleaner] Cleanup warning");
      return { deleted: false, removedPaths, error: err.message };
    }
  }

  /**
   * Flushes all uncleaned bot-owned agy sessions except those currently active.
   */
  flushAll({ excludeConversationIds = [] } = {}) {
    const exclude = new Set(excludeConversationIds.filter(Boolean));
    const tracked = this.db.listUncleanedBotAgySessions();

    let flushedSessions = 0;
    let removedArtifacts = 0;
    let skippedActive = 0;

    for (const row of tracked) {
      if (exclude.has(row.conversationId)) {
        skippedActive++;
        continue;
      }
      const res = this.deleteConversationArtifacts(row.conversationId);
      flushedSessions++;
      removedArtifacts += res.removedPaths.length;
    }

    return {
      flushedSessions,
      removedArtifacts,
      skippedActive,
      remainingTracked: this.db.countUncleanedBotAgySessions()
    };
  }

  /**
   * Periodic reaper: cleans orphaned bot agy sessions older than retention window.
   */
  pruneExpired({ excludeConversationIds = [], maxAgeHours = null } = {}) {
    const exclude = new Set(excludeConversationIds.filter(Boolean));
    const hours = maxAgeHours ?? this.config.historyRetentionHours ?? 24;
    const rows = this.db.listUncleanedBotAgySessions({ olderThanMs: hours * 60 * 60 * 1000 });

    let prunedCount = 0;
    for (const row of rows) {
      if (exclude.has(row.conversationId)) continue;
      this.deleteConversationArtifacts(row.conversationId);
      prunedCount++;
    }
    return { prunedCount };
  }

  cleanupSandboxDir(dirPath) {
    if (!dirPath || typeof dirPath !== "string") return false;
    const resolved = path.resolve(dirPath);
    const allowedRoots = [
      this.config.sessionsDir,
      this.config.announcerSessionsDir,
      this.config.announcerRuntimeDir
    ]
      .filter(Boolean)
      .map((r) => path.resolve(r));
    if (!allowedRoots.some((root) => resolved.startsWith(root + path.sep))) {
      return false;
    }
    if (path.basename(resolved) === ".gitkeep") return false;
    try {
      if (fs.existsSync(resolved)) {
        fs.rmSync(resolved, { recursive: true, force: true });
        return true;
      }
    } catch (err) {
      this.logger.warn?.({ err, dirPath: resolved }, "[history-cleaner] Sandbox dir cleanup warning");
    }
    return false;
  }

  cleanupStaleSessionDirs(activeSandboxDirs = []) {
    const active = new Set(activeSandboxDirs.map((d) => path.resolve(d)));
    const roots = [
      this.config.sessionsDir,
      this.config.announcerSessionsDir,
      this.config.announcerRuntimeDir
    ].filter(Boolean);

    let removed = 0;
    for (const root of roots) {
      const resolvedRoot = path.resolve(root);
      if (!fs.existsSync(resolvedRoot)) continue;
      for (const entry of fs.readdirSync(resolvedRoot)) {
        if (entry === ".gitkeep") continue;
        const fullPath = path.join(resolvedRoot, entry);
        if (active.has(path.resolve(fullPath))) continue;
        try {
          fs.rmSync(fullPath, { recursive: true, force: true });
          removed++;
        } catch {}
      }
    }
    return removed;
  }
}

export default AgyHistoryCleaner;
