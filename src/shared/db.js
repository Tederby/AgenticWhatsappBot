import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * Safely tokenizes user search query into FTS5 MATCH syntax so punctuation
 * or SQLite FTS operators never trigger syntax errors.
 */
export function buildSafeFtsQuery(rawQuery) {
  if (!rawQuery || typeof rawQuery !== "string") return "";
  const tokens = rawQuery
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/["'()*^:]/g, "").trim())
    .filter(Boolean);
  if (tokens.length === 0) return "";
  return tokens.map((t) => `"${t}"`).join(" AND ");
}

/**
 * Unified SQLite persistence layer (Node 24 native `node:sqlite`) shared safely
 * in WAL mode by wa-gateway and agent-daemon.
 */
export class BotDatabase {
  constructor(dbPath = ":memory:") {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      const dir = path.dirname(dbPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
    }

    this.db = new DatabaseSync(dbPath);
    this._configurePragmas();
    this._initSchema();
  }

  _configurePragmas() {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
    `);
  }

  _initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS messages (
        rowid INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        chat_jid TEXT NOT NULL,
        chat_alt TEXT,
        sender_jid TEXT,
        sender_lid TEXT,
        sender_name TEXT,
        from_me INTEGER NOT NULL DEFAULT 0,
        is_group INTEGER NOT NULL DEFAULT 0,
        text TEXT NOT NULL DEFAULT '',
        quoted_id TEXT,
        quoted_sender TEXT,
        quoted_text TEXT,
        media_type TEXT,
        media_mimetype TEXT,
        media_path TEXT,
        media_filename TEXT,
        media_size INTEGER,
        raw_key_json TEXT,
        raw_msg_json TEXT,
        timestamp INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_messages_chat_ts
        ON messages(chat_jid, timestamp DESC, rowid DESC);
      CREATE INDEX IF NOT EXISTS idx_messages_chat_sender
        ON messages(chat_jid, sender_jid);

      CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
        text,
        quoted_text,
        sender_name,
        media_filename,
        content='messages',
        content_rowid='rowid',
        tokenize='unicode61 remove_diacritics 2'
      );

      CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
        INSERT INTO messages_fts(rowid, text, quoted_text, sender_name, media_filename)
        VALUES (new.rowid, COALESCE(new.text, ''), COALESCE(new.quoted_text, ''), COALESCE(new.sender_name, ''), COALESCE(new.media_filename, ''));
      END;

      CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
        INSERT INTO messages_fts(messages_fts, rowid, text, quoted_text, sender_name, media_filename)
        VALUES ('delete', old.rowid, COALESCE(old.text, ''), COALESCE(old.quoted_text, ''), COALESCE(old.sender_name, ''), COALESCE(old.media_filename, ''));
      END;

      CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE ON messages BEGIN
        INSERT INTO messages_fts(messages_fts, rowid, text, quoted_text, sender_name, media_filename)
        VALUES ('delete', old.rowid, COALESCE(old.text, ''), COALESCE(old.quoted_text, ''), COALESCE(old.sender_name, ''), COALESCE(old.media_filename, ''));
        INSERT INTO messages_fts(rowid, text, quoted_text, sender_name, media_filename)
        VALUES (new.rowid, COALESCE(new.text, ''), COALESCE(new.quoted_text, ''), COALESCE(new.sender_name, ''), COALESCE(new.media_filename, ''));
      END;

      CREATE TABLE IF NOT EXISTS lid_map (
        lid TEXT PRIMARY KEY,
        pn TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_lid_map_pn ON lid_map(pn);

      CREATE TABLE IF NOT EXISTS sessions (
        session_id TEXT PRIMARY KEY,
        chat_jid TEXT NOT NULL,
        initiator_jid TEXT NOT NULL,
        initiator_name TEXT,
        is_owner_initiator INTEGER NOT NULL DEFAULT 0,
        is_elevated INTEGER NOT NULL DEFAULT 0,
        owner_only INTEGER NOT NULL DEFAULT 0,
        model TEXT,
        effort TEXT,
        agy_conversation_id TEXT,
        sandbox_dir TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        turn_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        last_active_at INTEGER NOT NULL,
        expired_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_sessions_status ON sessions(status, last_active_at);
      CREATE INDEX IF NOT EXISTS idx_sessions_chat ON sessions(chat_jid, status);

      CREATE TABLE IF NOT EXISTS session_messages (
        wa_msg_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        chat_jid TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_session_messages_sid ON session_messages(session_id);

      CREATE TABLE IF NOT EXISTS session_overviews (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        chat_jid TEXT NOT NULL,
        topic TEXT,
        summary TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_overviews_chat_ts ON session_overviews(chat_jid, created_at DESC);

      CREATE TABLE IF NOT EXISTS chat_settings (
        chat_jid TEXT PRIMARY KEY,
        muted INTEGER NOT NULL DEFAULT 0,
        allowed INTEGER NOT NULL DEFAULT 0,
        model TEXT,
        effort TEXT,
        group_status_policy TEXT,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS group_status_audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_jid TEXT NOT NULL,
        sender_jid TEXT NOT NULL,
        wa_msg_id TEXT,
        media_type TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_group_status_audit_chat
        ON group_status_audit(chat_jid, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_group_status_audit_sender
        ON group_status_audit(chat_jid, sender_jid, created_at DESC);

      CREATE TABLE IF NOT EXISTS chat_memories (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_jid TEXT NOT NULL,
        mem_key TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT 'fact',
        triggers TEXT NOT NULL DEFAULT '',
        content TEXT NOT NULL,
        created_by_jid TEXT,
        created_by_name TEXT,
        protected INTEGER NOT NULL DEFAULT 0,
        access_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_accessed_at INTEGER,
        UNIQUE(chat_jid, mem_key)
      );
      CREATE INDEX IF NOT EXISTS idx_chat_memories_chat
        ON chat_memories(chat_jid, updated_at DESC);

      CREATE VIRTUAL TABLE IF NOT EXISTS chat_memories_fts USING fts5(
        mem_key,
        category,
        triggers,
        content,
        content='chat_memories',
        content_rowid='id',
        tokenize='unicode61 remove_diacritics 2'
      );

      CREATE TRIGGER IF NOT EXISTS chat_memories_ai AFTER INSERT ON chat_memories BEGIN
        INSERT INTO chat_memories_fts(rowid, mem_key, category, triggers, content)
        VALUES (new.id, COALESCE(new.mem_key, ''), COALESCE(new.category, ''), COALESCE(new.triggers, ''), COALESCE(new.content, ''));
      END;

      CREATE TRIGGER IF NOT EXISTS chat_memories_ad AFTER DELETE ON chat_memories BEGIN
        INSERT INTO chat_memories_fts(chat_memories_fts, rowid, mem_key, category, triggers, content)
        VALUES ('delete', old.id, COALESCE(old.mem_key, ''), COALESCE(old.category, ''), COALESCE(old.triggers, ''), COALESCE(old.content, ''));
      END;

      CREATE TRIGGER IF NOT EXISTS chat_memories_au AFTER UPDATE ON chat_memories BEGIN
        INSERT INTO chat_memories_fts(chat_memories_fts, rowid, mem_key, category, triggers, content)
        VALUES ('delete', old.id, COALESCE(old.mem_key, ''), COALESCE(old.category, ''), COALESCE(old.triggers, ''), COALESCE(old.content, ''));
        INSERT INTO chat_memories_fts(rowid, mem_key, category, triggers, content)
        VALUES (new.id, COALESCE(new.mem_key, ''), COALESCE(new.category, ''), COALESCE(new.triggers, ''), COALESCE(new.content, ''));
      END;

      CREATE TABLE IF NOT EXISTS scheduled_messages (
        id TEXT PRIMARY KEY,
        chat_jid TEXT NOT NULL,
        created_by_jid TEXT NOT NULL,
        created_by_name TEXT,
        text TEXT NOT NULL,
        mentions_json TEXT,
        run_at INTEGER NOT NULL,
        recurrence TEXT NOT NULL DEFAULT 'once',
        status TEXT NOT NULL DEFAULT 'pending',
        last_error TEXT,
        created_at INTEGER NOT NULL,
        sent_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_scheduled_due
        ON scheduled_messages(status, run_at ASC);
      CREATE INDEX IF NOT EXISTS idx_scheduled_chat
        ON scheduled_messages(chat_jid, status, run_at ASC);

      CREATE TABLE IF NOT EXISTS blocked_users (
        user_jid TEXT PRIMARY KEY,
        reason TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS system_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS group_triggers (
        chat_jid TEXT PRIMARY KEY,
        welcome_enabled INTEGER NOT NULL DEFAULT 0,
        welcome_template TEXT NOT NULL DEFAULT '',
        goodbye_enabled INTEGER NOT NULL DEFAULT 0,
        goodbye_template TEXT NOT NULL DEFAULT '',
        updated_by TEXT,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS bot_agy_sessions (
        conversation_id TEXT PRIMARY KEY,
        role TEXT NOT NULL DEFAULT 'session',
        session_id TEXT,
        chat_jid TEXT,
        created_at INTEGER NOT NULL,
        last_used_at INTEGER NOT NULL,
        cleaned_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_bot_agy_cleaned ON bot_agy_sessions(cleaned_at, last_used_at);
    `);

    // Idempotent non-destructive migration for existing v2.0 databases
    const chatSettingsCols = this.db.prepare(`PRAGMA table_info(chat_settings)`).all();
    if (!chatSettingsCols.some((c) => c.name === "group_status_policy")) {
      this.db.exec(`ALTER TABLE chat_settings ADD COLUMN group_status_policy TEXT`);
    }
  }

  close() {
    try {
      this.db.close();
    } catch {}
  }

  // ---------------------------------------------------------------------------
  // Messages & FTS5 Chat Context Recall
  // ---------------------------------------------------------------------------
  insertMessage(record) {
    const stmt = this.db.prepare(`
      INSERT OR REPLACE INTO messages (
        id, chat_jid, chat_alt, sender_jid, sender_lid, sender_name,
        from_me, is_group, text, quoted_id, quoted_sender, quoted_text,
        media_type, media_mimetype, media_path, media_filename, media_size,
        raw_key_json, raw_msg_json, timestamp
      ) VALUES (
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?
      )
    `);
    stmt.run(
      String(record.id),
      String(record.chatJid || ""),
      record.chatAlt || null,
      record.senderJid || null,
      record.senderLid || null,
      record.senderName || null,
      record.fromMe ? 1 : 0,
      record.isGroup ? 1 : 0,
      record.text || "",
      record.quotedId || null,
      record.quotedSender || null,
      record.quotedText || null,
      record.mediaType || null,
      record.mediaMimetype || null,
      record.mediaPath || null,
      record.mediaFilename || null,
      record.mediaSize ?? null,
      record.rawKey ? JSON.stringify(record.rawKey) : null,
      record.rawMsg ? JSON.stringify(record.rawMsg) : null,
      Number(record.timestamp) || Date.now()
    );
  }

  updateMessageMediaPath(messageId, mediaPath, mediaSize = null) {
    const stmt = this.db.prepare(`
      UPDATE messages
      SET media_path = ?, media_size = COALESCE(?, media_size)
      WHERE id = ?
    `);
    stmt.run(mediaPath, mediaSize, String(messageId));
  }

  updateMessageText(messageId, text) {
    if (!messageId) return false;
    const res = this.db
      .prepare(`UPDATE messages SET text = ? WHERE id = ?`)
      .run(String(text || ""), String(messageId));
    return Number(res.changes || 0) > 0;
  }

  deleteMessageById(messageId) {
    if (!messageId) return false;
    const res = this.db.prepare(`DELETE FROM messages WHERE id = ?`).run(String(messageId));
    return Number(res.changes || 0) > 0;
  }

  getMessageById(messageId) {
    if (!messageId) return null;
    const row = this.db
      .prepare(`SELECT * FROM messages WHERE id = ? LIMIT 1`)
      .get(String(messageId));
    return row ? this._formatMessageRow(row) : null;
  }

  /**
   * Prunes heavy Baileys raw protobuf payloads (`raw_msg_json`, `raw_key_json`) on messages
   * older than `retentionMs` (default 14 days) while preserving 100% of text, metadata, and FTS5 index.
   */
  pruneOldRawPayloads(retentionMs = 14 * 24 * 60 * 60 * 1000) {
    const cutoff = Date.now() - Math.max(60000, Number(retentionMs) || 14 * 24 * 60 * 60 * 1000);
    const res = this.db
      .prepare(
        `UPDATE messages
         SET raw_msg_json = NULL, raw_key_json = NULL
         WHERE timestamp < ? AND (raw_msg_json IS NOT NULL OR raw_key_json IS NOT NULL)`
      )
      .run(cutoff);
    return Number(res.changes || 0);
  }

  _buildChatJidClause(chatJid, column = "chat_jid") {
    const eq = this.resolveEquivalentChatJids(chatJid);
    // Preserve original casing + lowercase equivalent JIDs so index lookups match exact stored rows
    const list = Array.from(new Set([String(chatJid), ...eq].filter(Boolean)));
    if (list.length <= 1) {
      return { sql: `${column} = ?`, params: [String(chatJid)] };
    }
    return {
      sql: `${column} IN (${list.map(() => "?").join(",")})`,
      params: list
    };
  }

  /**
   * Pull-based context recall (like git log):
   * - If aroundMessageId is provided: fetches `before` messages before + anchor + `after` messages after.
   * - Else if beforeMessageId is provided: fetches `limit` messages strictly older than beforeMessageId.
   * - Else: fetches the latest `limit` messages in the chat.
   * Always returns messages in chronological order (oldest -> newest).
   */
  getChatContext({
    chatJid,
    aroundMessageId = null,
    beforeMessageId = null,
    before = 5,
    after = 2,
    limit = 10
  }) {
    const safeLimit = Math.max(1, Math.min(Number(limit) || 10, 50));
    const safeBefore = Math.max(0, Math.min(Number(before) || 5, 30));
    const safeAfter = Math.max(0, Math.min(Number(after) || 2, 20));
    const chatClause = this._buildChatJidClause(chatJid, "chat_jid");

    if (aroundMessageId) {
      const anchor = this.db
        .prepare(`SELECT * FROM messages WHERE id = ? AND ${chatClause.sql} LIMIT 1`)
        .get(String(aroundMessageId), ...chatClause.params);

      if (anchor) {
        const beforeRows = this.db
          .prepare(
            `SELECT * FROM messages
             WHERE ${chatClause.sql} AND (timestamp < ? OR (timestamp = ? AND rowid < ?))
             ORDER BY timestamp DESC, rowid DESC
             LIMIT ?`
          )
          .all(...chatClause.params, anchor.timestamp, anchor.timestamp, anchor.rowid, safeBefore)
          .reverse();

        const afterRows = this.db
          .prepare(
            `SELECT * FROM messages
             WHERE ${chatClause.sql} AND (timestamp > ? OR (timestamp = ? AND rowid > ?))
             ORDER BY timestamp ASC, rowid ASC
             LIMIT ?`
          )
          .all(...chatClause.params, anchor.timestamp, anchor.timestamp, anchor.rowid, safeAfter);

        return [...beforeRows, anchor, ...afterRows].map((r) => this._formatMessageRow(r, false));
      }
    }

    if (beforeMessageId) {
      const anchor = this.db
        .prepare(`SELECT timestamp, rowid FROM messages WHERE id = ? AND ${chatClause.sql} LIMIT 1`)
        .get(String(beforeMessageId), ...chatClause.params);

      if (anchor) {
        const rows = this.db
          .prepare(
            `SELECT * FROM messages
             WHERE ${chatClause.sql} AND (timestamp < ? OR (timestamp = ? AND rowid < ?))
             ORDER BY timestamp DESC, rowid DESC
             LIMIT ?`
          )
          .all(...chatClause.params, anchor.timestamp, anchor.timestamp, anchor.rowid, safeLimit)
          .reverse();
        return rows.map((r) => this._formatMessageRow(r, false));
      }
    }

    const rows = this.db
      .prepare(
        `SELECT * FROM messages
         WHERE ${chatClause.sql}
         ORDER BY timestamp DESC, rowid DESC
         LIMIT ?`
      )
      .all(...chatClause.params, safeLimit)
      .reverse();

    return rows.map((r) => this._formatMessageRow(r, false));
  }

  /**
   * Full-text search across chat messages using SQLite FTS5, with optional sender/media/date filters.
   */
  searchMessages({
    chatJid = null,
    query = "",
    sender = null,
    mediaType = null,
    sinceTs = null,
    limit = 20
  }) {
    const safeLimit = Math.max(1, Math.min(Number(limit) || 20, 50));
    const ftsQuery = buildSafeFtsQuery(query);

    const conditions = [];
    const params = [];

    if (chatJid) {
      const chatClause = this._buildChatJidClause(chatJid, "m.chat_jid");
      conditions.push(chatClause.sql);
      params.push(...chatClause.params);
    }
    if (sender) {
      conditions.push("(LOWER(COALESCE(m.sender_name, '')) LIKE ? OR LOWER(COALESCE(m.sender_jid, '')) LIKE ?)");
      const like = `%${String(sender).toLowerCase()}%`;
      params.push(like, like);
    }
    if (mediaType) {
      conditions.push("m.media_type = ?");
      params.push(String(mediaType).toLowerCase());
    }
    if (sinceTs) {
      conditions.push("m.timestamp >= ?");
      params.push(Number(sinceTs));
    }

    if (ftsQuery) {
      conditions.push("messages_fts MATCH ?");
      params.push(ftsQuery);
      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
      const rows = this.db
        .prepare(
          `SELECT m.*
           FROM messages_fts
           JOIN messages m ON m.rowid = messages_fts.rowid
           ${whereClause}
           ORDER BY m.timestamp DESC
           LIMIT ?`
        )
        .all(...params, safeLimit);

      if (rows.length > 0) {
        return rows.reverse().map((r) => this._formatMessageRow(r, false));
      }

      // Fallback LIKE search for partial substrings (e.g. "vocal" inside "vocaloid")
      const fallbackConds = conditions.slice(0, -1);
      const fallbackParams = params.slice(0, -1);
      fallbackConds.push(
        "(LOWER(m.text) LIKE ? OR LOWER(COALESCE(m.quoted_text, '')) LIKE ? OR LOWER(COALESCE(m.media_filename, '')) LIKE ?)"
      );
      const likeQ = `%${String(query).trim().toLowerCase()}%`;
      fallbackParams.push(likeQ, likeQ, likeQ);

      const fallbackRows = this.db
        .prepare(
          `SELECT m.* FROM messages m
           WHERE ${fallbackConds.join(" AND ")}
           ORDER BY m.timestamp DESC
           LIMIT ?`
        )
        .all(...fallbackParams, safeLimit);
      return fallbackRows.reverse().map((r) => this._formatMessageRow(r, false));
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = this.db
      .prepare(
        `SELECT m.* FROM messages m
         ${whereClause}
         ORDER BY m.timestamp DESC
         LIMIT ?`
      )
      .all(...params, safeLimit);
    return rows.reverse().map((r) => this._formatMessageRow(r, false));
  }

  _formatMessageRow(row, includeRaw = true) {
    const out = {
      id: row.id,
      chatJid: row.chat_jid,
      chatAlt: row.chat_alt,
      senderJid: row.sender_jid,
      senderLid: row.sender_lid,
      senderName: row.sender_name,
      fromMe: Boolean(row.from_me),
      isGroup: Boolean(row.is_group),
      text: row.text,
      quoted: row.quoted_id
        ? {
            id: row.quoted_id,
            senderJid: row.quoted_sender,
            text: row.quoted_text
          }
        : null,
      media: row.media_type
        ? {
            mediaType: row.media_type,
            mimetype: row.media_mimetype,
            filePath: row.media_path,
            fileName: row.media_filename,
            sizeBytes: row.media_size
          }
        : null,
      timestamp: row.timestamp
    };
    if (includeRaw) {
      if (row.raw_key_json) {
        try {
          out.rawKey = JSON.parse(row.raw_key_json);
        } catch {}
      }
      if (row.raw_msg_json) {
        try {
          out.rawMsg = JSON.parse(row.raw_msg_json);
        } catch {}
      }
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // LID <-> PN Mapping
  // ---------------------------------------------------------------------------
  upsertLidPair(lid, pn) {
    this.db
      .prepare(
        `INSERT INTO lid_map(lid, pn, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(lid) DO UPDATE SET pn = excluded.pn, updated_at = excluded.updated_at`
      )
      .run(String(lid), String(pn), Date.now());
  }

  getAllLidPairs() {
    return this.db.prepare(`SELECT lid, pn FROM lid_map`).all();
  }

  /**
   * Returns a lowercase Set of all equivalent chat JIDs for a given JID
   * using the persisted LID <-> PN table (prevents DM scope false positives).
   */
  resolveEquivalentChatJids(chatJid) {
    const set = new Set();
    if (!chatJid) return set;
    const norm = String(chatJid).trim().toLowerCase();
    if (!norm) return set;
    set.add(norm);
    try {
      const rows = this.db
        .prepare(`SELECT lid, pn FROM lid_map WHERE lower(lid) = ? OR lower(pn) = ?`)
        .all(norm, norm);
      for (const r of rows) {
        if (r.lid) set.add(String(r.lid).trim().toLowerCase());
        if (r.pn) set.add(String(r.pn).trim().toLowerCase());
      }
    } catch {}
    return set;
  }

  // ---------------------------------------------------------------------------
  // Sessions & One-Shot Expired Listener Lifecycle
  // ---------------------------------------------------------------------------
  createSession(session) {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO sessions (
          session_id, chat_jid, initiator_jid, initiator_name,
          is_owner_initiator, is_elevated, owner_only,
          model, effort, agy_conversation_id, sandbox_dir,
          status, turn_count, created_at, last_active_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 0, ?, ?)`
      )
      .run(
        session.sessionId,
        session.chatJid,
        session.initiatorJid,
        session.initiatorName || null,
        session.isOwnerInitiator ? 1 : 0,
        session.isElevated ? 1 : 0,
        session.ownerOnly ? 1 : 0,
        session.model || null,
        session.effort || null,
        session.agyConversationId || null,
        session.sandboxDir || null,
        now,
        now
      );
  }

  getSession(sessionId) {
    const row = this.db
      .prepare(`SELECT * FROM sessions WHERE session_id = ? LIMIT 1`)
      .get(String(sessionId));
    return row ? this._formatSessionRow(row) : null;
  }

  touchSession(sessionId, { incrementTurn = false, agyConversationId = null } = {}) {
    const now = Date.now();
    if (incrementTurn) {
      this.db
        .prepare(
          `UPDATE sessions
           SET last_active_at = ?,
               turn_count = turn_count + 1,
               agy_conversation_id = COALESCE(?, agy_conversation_id)
           WHERE session_id = ?`
        )
        .run(now, agyConversationId, String(sessionId));
    } else {
      this.db
        .prepare(
          `UPDATE sessions
           SET last_active_at = ?,
               agy_conversation_id = COALESCE(?, agy_conversation_id)
           WHERE session_id = ?`
        )
        .run(now, agyConversationId, String(sessionId));
    }
  }

  markSessionExpiredUnnotified(sessionId) {
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE sessions
         SET status = 'expired_unnotified', expired_at = ?
         WHERE session_id = ?`
      )
      .run(now, String(sessionId));
  }

  /**
   * Marks session as fully unbound and removes ALL wa_msg_id listeners for it
   * so any subsequent replies to that dead session are completely ignored (zero spam).
   */
  unbindSession(sessionId) {
    const now = Date.now();
    this.db.prepare(`DELETE FROM session_messages WHERE session_id = ?`).run(String(sessionId));
    this.db
      .prepare(
        `UPDATE sessions
         SET status = 'unbound', expired_at = COALESCE(expired_at, ?)
         WHERE session_id = ?`
      )
      .run(now, String(sessionId));
  }

  bindBotMessageToSession(waMsgId, sessionId, chatJid) {
    if (!waMsgId || !sessionId) return;
    this.db
      .prepare(
        `INSERT OR REPLACE INTO session_messages(wa_msg_id, session_id, chat_jid, created_at)
         VALUES (?, ?, ?, ?)`
      )
      .run(String(waMsgId), String(sessionId), String(chatJid), Date.now());
  }

  findSessionByBotMessageId(waMsgId) {
    if (!waMsgId) return null;
    const row = this.db
      .prepare(
        `SELECT s.*
         FROM session_messages sm
         JOIN sessions s ON s.session_id = sm.session_id
         WHERE sm.wa_msg_id = ?
         LIMIT 1`
      )
      .get(String(waMsgId));
    return row ? this._formatSessionRow(row) : null;
  }

  listActiveSessions() {
    return this.db
      .prepare(`SELECT * FROM sessions WHERE status = 'active' ORDER BY last_active_at DESC`)
      .all()
      .map((r) => this._formatSessionRow(r));
  }

  /**
   * Finds expired_unnotified sessions older than retentionMs and unbinds them automatically.
   */
  gcExpiredSessions(retentionMs) {
    const cutoff = Date.now() - retentionMs;
    const rows = this.db
      .prepare(
        `SELECT session_id FROM sessions
         WHERE status = 'expired_unnotified' AND COALESCE(expired_at, last_active_at) < ?`
      )
      .all(cutoff);
    for (const r of rows) {
      this.unbindSession(r.session_id);
    }
    return rows.length;
  }

  /**
   * On daemon startup, any previously 'active' sessions whose in-memory agy processes
   * are gone transition cleanly to 'expired_unnotified' so stale replies get 1x ❌.
   */
  expireOrphanedActiveSessions() {
    const now = Date.now();
    const res = this.db
      .prepare(
        `UPDATE sessions
         SET status = 'expired_unnotified', expired_at = ?
         WHERE status = 'active'`
      )
      .run(now);
    return Number(res.changes || 0);
  }

  _formatSessionRow(row) {
    return {
      sessionId: row.session_id,
      chatJid: row.chat_jid,
      initiatorJid: row.initiator_jid,
      initiatorName: row.initiator_name,
      isOwnerInitiator: Boolean(row.is_owner_initiator),
      isElevated: Boolean(row.is_elevated),
      ownerOnly: Boolean(row.owner_only),
      model: row.model,
      effort: row.effort,
      agyConversationId: row.agy_conversation_id,
      sandboxDir: row.sandbox_dir,
      status: row.status,
      turnCount: row.turn_count,
      createdAt: row.created_at,
      lastActiveAt: row.last_active_at,
      expiredAt: row.expired_at
    };
  }

  // ---------------------------------------------------------------------------
  // Compact Session Overviews (Low-Token Context Continuity)
  // ---------------------------------------------------------------------------
  saveSessionOverview({ sessionId, chatJid, topic = null, summary }) {
    const trimmed = String(summary || "").trim().slice(0, 400);
    if (!trimmed) return;
    this.db
      .prepare(
        `INSERT INTO session_overviews(session_id, chat_jid, topic, summary, created_at)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(String(sessionId), String(chatJid), topic ? String(topic).slice(0, 100) : null, trimmed, Date.now());

    // Keep only the latest 10 overviews per chat to stay compact
    this.db
      .prepare(
        `DELETE FROM session_overviews
         WHERE chat_jid = ? AND id NOT IN (
           SELECT id FROM session_overviews WHERE chat_jid = ? ORDER BY created_at DESC LIMIT 10
         )`
      )
      .run(String(chatJid), String(chatJid));
  }

  getRecentOverviews(chatJid, limit = 5, maxAgeMs = null) {
    const safeLimit = Math.max(1, Math.min(Number(limit) || 5, 10));
    if (maxAgeMs) {
      const cutoff = Date.now() - maxAgeMs;
      return this.db
        .prepare(
          `SELECT id, session_id AS sessionId, chat_jid AS chatJid, topic, summary, created_at AS createdAt
           FROM session_overviews
           WHERE chat_jid = ? AND created_at >= ?
           ORDER BY created_at DESC
           LIMIT ?`
        )
        .all(String(chatJid), cutoff, safeLimit);
    }
    return this.db
      .prepare(
        `SELECT id, session_id AS sessionId, chat_jid AS chatJid, topic, summary, created_at AS createdAt
         FROM session_overviews
         WHERE chat_jid = ?
         ORDER BY created_at DESC
         LIMIT ?`
      )
      .all(String(chatJid), safeLimit);
  }

  // ---------------------------------------------------------------------------
  // Per-Chat Settings (Mute/Block, Whitelist, Per-Chat Model) & System Settings
  // ---------------------------------------------------------------------------
  getChatSettings(chatJid) {
    const row = this.db
      .prepare(`SELECT * FROM chat_settings WHERE chat_jid = ? LIMIT 1`)
      .get(String(chatJid));
    if (!row) {
      return {
        chatJid: String(chatJid),
        muted: false,
        allowed: false,
        model: null,
        effort: null,
        groupStatusPolicy: null
      };
    }
    return {
      chatJid: row.chat_jid,
      muted: Boolean(row.muted),
      allowed: Boolean(row.allowed),
      model: row.model || null,
      effort: row.effort || null,
      groupStatusPolicy: row.group_status_policy || null,
      updatedAt: row.updated_at
    };
  }

  upsertChatSettings(chatJid, patch) {
    const current = this.getChatSettings(chatJid);
    const next = {
      muted: patch.muted !== undefined ? Boolean(patch.muted) : current.muted,
      allowed: patch.allowed !== undefined ? Boolean(patch.allowed) : current.allowed,
      model: patch.model !== undefined ? patch.model : current.model,
      effort: patch.effort !== undefined ? patch.effort : current.effort,
      groupStatusPolicy:
        patch.groupStatusPolicy !== undefined ? patch.groupStatusPolicy : current.groupStatusPolicy
    };
    this.db
      .prepare(
        `INSERT INTO chat_settings(chat_jid, muted, allowed, model, effort, group_status_policy, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(chat_jid) DO UPDATE SET
           muted = excluded.muted,
           allowed = excluded.allowed,
           model = excluded.model,
           effort = excluded.effort,
           group_status_policy = excluded.group_status_policy,
           updated_at = excluded.updated_at`
      )
      .run(
        String(chatJid),
        next.muted ? 1 : 0,
        next.allowed ? 1 : 0,
        next.model,
        next.effort,
        next.groupStatusPolicy,
        Date.now()
      );
    return this.getChatSettings(chatJid);
  }

  // ---------------------------------------------------------------------------
  // Group Status Audit & Anti-Spam Rate Limiting
  // ---------------------------------------------------------------------------
  recordGroupStatusPost({ chatJid, senderJid, waMsgId = null, mediaType = "text" }) {
    this.db
      .prepare(
        `INSERT INTO group_status_audit(chat_jid, sender_jid, wa_msg_id, media_type, created_at)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(String(chatJid), String(senderJid || "unknown").toLowerCase(), waMsgId, mediaType, Date.now());
  }

  getGroupStatusRateState({
    chatJid,
    senderJid,
    userCooldownMs = 180000,
    chatWindowMs = 3600000
  }) {
    const now = Date.now();
    const chatCutoff = now - chatWindowMs;
    const chatRow = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt, MIN(created_at) AS oldestTs
         FROM group_status_audit
         WHERE chat_jid = ? AND created_at >= ?`
      )
      .get(String(chatJid), chatCutoff);

    let userCooldownRemainingMs = 0;
    if (senderJid && userCooldownMs > 0) {
      const userRow = this.db
        .prepare(
          `SELECT created_at AS lastTs
           FROM group_status_audit
           WHERE chat_jid = ? AND sender_jid = ?
           ORDER BY created_at DESC
           LIMIT 1`
        )
        .get(String(chatJid), String(senderJid).toLowerCase());
      if (userRow?.lastTs) {
        const elapsed = now - Number(userRow.lastTs);
        if (elapsed < userCooldownMs) {
          userCooldownRemainingMs = userCooldownMs - elapsed;
        }
      }
    }

    return {
      userCooldownRemainingMs,
      chatCountInWindow: Number(chatRow?.cnt || 0),
      oldestInWindowMs: chatRow?.oldestTs ? Number(chatRow.oldestTs) : null
    };
  }

  // ---------------------------------------------------------------------------
  // Per-Chat Isolated Active Memories (FTS5)
  // ---------------------------------------------------------------------------
  _formatMemoryRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      chatJid: row.chat_jid,
      key: row.mem_key,
      category: row.category,
      triggers: row.triggers
        ? String(row.triggers)
            .split(",")
            .map((t) => t.trim())
            .filter(Boolean)
        : [],
      content: row.content,
      createdByJid: row.created_by_jid,
      createdByName: row.created_by_name,
      protected: Boolean(row.protected),
      accessCount: Number(row.access_count || 0),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      lastAccessedAt: row.last_accessed_at
    };
  }

  upsertChatMemory({
    chatJid,
    key,
    category = "fact",
    triggers = [],
    content,
    createdByJid = null,
    createdByName = null,
    protectedFlag = false
  }) {
    const now = Date.now();
    const triggersStr = Array.isArray(triggers)
      ? triggers.map((t) => String(t).trim().toLowerCase()).filter(Boolean).join(",")
      : String(triggers || "").trim().toLowerCase();

    this.db
      .prepare(
        `INSERT INTO chat_memories (
          chat_jid, mem_key, category, triggers, content,
          created_by_jid, created_by_name, protected,
          access_count, created_at, updated_at, last_accessed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, NULL)
        ON CONFLICT(chat_jid, mem_key) DO UPDATE SET
          category = excluded.category,
          triggers = excluded.triggers,
          content = excluded.content,
          protected = excluded.protected,
          updated_at = excluded.updated_at`
      )
      .run(
        String(chatJid),
        String(key),
        String(category || "fact"),
        triggersStr,
        String(content),
        createdByJid ? String(createdByJid).toLowerCase() : null,
        createdByName || null,
        protectedFlag ? 1 : 0,
        now,
        now
      );

    return this.getChatMemoryByKey(chatJid, key);
  }

  getChatMemoryByKey(chatJid, key) {
    if (!chatJid || !key) return null;
    const row = this.db
      .prepare(`SELECT * FROM chat_memories WHERE chat_jid = ? AND mem_key = ? LIMIT 1`)
      .get(String(chatJid), String(key));
    return this._formatMemoryRow(row);
  }

  getChatMemoryById(chatJid, id) {
    if (!chatJid || !id) return null;
    const row = this.db
      .prepare(`SELECT * FROM chat_memories WHERE chat_jid = ? AND id = ? LIMIT 1`)
      .get(String(chatJid), Number(id));
    return this._formatMemoryRow(row);
  }

  getChatMemoriesByKeys(chatJid, keys = []) {
    const list = (Array.isArray(keys) ? keys : [keys]).map((k) => String(k || "").trim()).filter(Boolean);
    if (!chatJid || list.length === 0) return [];
    const placeholders = list.map(() => "?").join(",");
    const rows = this.db
      .prepare(
        `SELECT * FROM chat_memories
         WHERE chat_jid = ? AND mem_key IN (${placeholders})
         ORDER BY updated_at DESC`
      )
      .all(String(chatJid), ...list);
    return rows.map((r) => this._formatMemoryRow(r));
  }

  listChatMemories(chatJid, { limit = 60 } = {}) {
    const safeLimit = Math.max(1, Math.min(Number(limit) || 60, 200));
    const rows = this.db
      .prepare(
        `SELECT * FROM chat_memories
         WHERE chat_jid = ?
         ORDER BY protected DESC, access_count DESC, updated_at DESC
         LIMIT ?`
      )
      .all(String(chatJid), safeLimit);
    return rows.map((r) => this._formatMemoryRow(r));
  }

  countChatMemories(chatJid) {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM chat_memories WHERE chat_jid = ?`)
      .get(String(chatJid));
    return Number(row?.cnt || 0);
  }

  searchChatMemories({ chatJid, query = "", category = null, limit = 10 }) {
    if (!chatJid) return [];
    const safeLimit = Math.max(1, Math.min(Number(limit) || 10, 50));
    const ftsQuery = buildSafeFtsQuery(query);

    const conditions = ["cm.chat_jid = ?"];
    const params = [String(chatJid)];

    if (category) {
      conditions.push("cm.category = ?");
      params.push(String(category).toLowerCase());
    }

    if (ftsQuery) {
      conditions.push("chat_memories_fts MATCH ?");
      params.push(ftsQuery);
      const rows = this.db
        .prepare(
          `SELECT cm.*
           FROM chat_memories_fts
           JOIN chat_memories cm ON cm.id = chat_memories_fts.rowid
           WHERE ${conditions.join(" AND ")}
           ORDER BY cm.access_count DESC, cm.updated_at DESC
           LIMIT ?`
        )
        .all(...params, safeLimit);

      if (rows.length > 0) {
        return rows.map((r) => this._formatMemoryRow(r));
      }

      // Fallback LIKE search for partial substrings
      const fbConds = conditions.slice(0, -1);
      const fbParams = params.slice(0, -1);
      fbConds.push(
        "(LOWER(cm.mem_key) LIKE ? OR LOWER(cm.triggers) LIKE ? OR LOWER(cm.content) LIKE ?)"
      );
      const likeQ = `%${String(query).trim().toLowerCase()}%`;
      fbParams.push(likeQ, likeQ, likeQ);

      const fbRows = this.db
        .prepare(
          `SELECT cm.* FROM chat_memories cm
           WHERE ${fbConds.join(" AND ")}
           ORDER BY cm.access_count DESC, cm.updated_at DESC
           LIMIT ?`
        )
        .all(...fbParams, safeLimit);
      return fbRows.map((r) => this._formatMemoryRow(r));
    }

    const rows = this.db
      .prepare(
        `SELECT cm.* FROM chat_memories cm
         WHERE ${conditions.join(" AND ")}
         ORDER BY cm.access_count DESC, cm.updated_at DESC
         LIMIT ?`
      )
      .all(...params, safeLimit);
    return rows.map((r) => this._formatMemoryRow(r));
  }

  touchChatMemoriesAccessed(chatJid, ids = []) {
    const validIds = (Array.isArray(ids) ? ids : [ids]).map(Number).filter(Number.isFinite);
    if (!chatJid || validIds.length === 0) return;
    const now = Date.now();
    const placeholders = validIds.map(() => "?").join(",");
    this.db
      .prepare(
        `UPDATE chat_memories
         SET access_count = access_count + 1, last_accessed_at = ?
         WHERE chat_jid = ? AND id IN (${placeholders})`
      )
      .run(now, String(chatJid), ...validIds);
  }

  deleteChatMemory({ chatJid, key = null, id = null }) {
    if (!chatJid) return false;
    if (key) {
      const res = this.db
        .prepare(`DELETE FROM chat_memories WHERE chat_jid = ? AND mem_key = ?`)
        .run(String(chatJid), String(key));
      return Number(res.changes || 0) > 0;
    }
    if (id !== null && id !== undefined) {
      const res = this.db
        .prepare(`DELETE FROM chat_memories WHERE chat_jid = ? AND id = ?`)
        .run(String(chatJid), Number(id));
      return Number(res.changes || 0) > 0;
    }
    return false;
  }

  clearChatMemories(chatJid) {
    if (!chatJid) return 0;
    const res = this.db.prepare(`DELETE FROM chat_memories WHERE chat_jid = ?`).run(String(chatJid));
    return Number(res.changes || 0);
  }

  // ---------------------------------------------------------------------------
  // Scheduled Reminders & Delayed Messages (24/7 Daemon Scheduler)
  // ---------------------------------------------------------------------------
  _formatScheduleRow(row) {
    if (!row) return null;
    let mentions = [];
    if (row.mentions_json) {
      try {
        const parsed = JSON.parse(row.mentions_json);
        if (Array.isArray(parsed)) mentions = parsed;
      } catch {}
    }
    return {
      id: row.id,
      chatJid: row.chat_jid,
      createdByJid: row.created_by_jid,
      createdByName: row.created_by_name,
      text: row.text,
      mentions,
      runAt: row.run_at,
      recurrence: row.recurrence,
      status: row.status,
      lastError: row.last_error,
      createdAt: row.created_at,
      sentAt: row.sent_at
    };
  }

  createScheduledMessage({
    id,
    chatJid,
    createdByJid,
    createdByName = null,
    text,
    mentions = [],
    runAt,
    recurrence = "once"
  }) {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO scheduled_messages (
          id, chat_jid, created_by_jid, created_by_name,
          text, mentions_json, run_at, recurrence, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`
      )
      .run(
        String(id),
        String(chatJid),
        String(createdByJid).toLowerCase(),
        createdByName || null,
        String(text),
        mentions?.length ? JSON.stringify(mentions) : null,
        Number(runAt),
        String(recurrence || "once"),
        now
      );
    return this.getScheduledMessage(id);
  }

  getScheduledMessage(id) {
    if (!id) return null;
    const row = this.db
      .prepare(`SELECT * FROM scheduled_messages WHERE id = ? LIMIT 1`)
      .get(String(id));
    return this._formatScheduleRow(row);
  }

  listScheduledMessages(chatJid = null, { status = "pending", limit = 30 } = {}) {
    const safeLimit = Math.max(1, Math.min(Number(limit) || 30, 100));
    const conditions = [];
    const params = [];
    if (chatJid) {
      conditions.push("chat_jid = ?");
      params.push(String(chatJid));
    }
    if (status) {
      conditions.push("status = ?");
      params.push(String(status));
    }
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = this.db
      .prepare(
        `SELECT * FROM scheduled_messages
         ${whereClause}
         ORDER BY run_at ASC
         LIMIT ?`
      )
      .all(...params, safeLimit);
    return rows.map((r) => this._formatScheduleRow(r));
  }

  countPendingSchedules({ chatJid = null, createdByJid = null } = {}) {
    const conditions = ["status = 'pending'"];
    const params = [];
    if (chatJid) {
      conditions.push("chat_jid = ?");
      params.push(String(chatJid));
    }
    if (createdByJid) {
      conditions.push("created_by_jid = ?");
      params.push(String(createdByJid).toLowerCase());
    }
    const row = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM scheduled_messages WHERE ${conditions.join(" AND ")}`)
      .get(...params);
    return Number(row?.cnt || 0);
  }

  cancelScheduledMessage(id, chatJid = null) {
    if (!id) return false;
    if (chatJid) {
      const res = this.db
        .prepare(
          `UPDATE scheduled_messages SET status = 'cancelled'
           WHERE id = ? AND chat_jid = ? AND status = 'pending'`
        )
        .run(String(id), String(chatJid));
      return Number(res.changes || 0) > 0;
    }
    const res = this.db
      .prepare(`UPDATE scheduled_messages SET status = 'cancelled' WHERE id = ? AND status = 'pending'`)
      .run(String(id));
    return Number(res.changes || 0) > 0;
  }

  getDueScheduledMessages(nowMs = Date.now(), limit = 20) {
    const rows = this.db
      .prepare(
        `SELECT * FROM scheduled_messages
         WHERE status = 'pending' AND run_at <= ?
         ORDER BY run_at ASC
         LIMIT ?`
      )
      .all(Number(nowMs), limit);
    return rows.map((r) => this._formatScheduleRow(r));
  }

  markScheduledMessageSent(id, nextRunAt = null) {
    const now = Date.now();
    if (nextRunAt) {
      this.db
        .prepare(
          `UPDATE scheduled_messages
           SET run_at = ?, sent_at = ?, last_error = NULL
           WHERE id = ?`
        )
        .run(Number(nextRunAt), now, String(id));
    } else {
      this.db
        .prepare(
          `UPDATE scheduled_messages
           SET status = 'sent', sent_at = ?, last_error = NULL
           WHERE id = ?`
        )
        .run(now, String(id));
    }
  }

  markScheduledMessageFailed(id, errorMessage) {
    this.db
      .prepare(
        `UPDATE scheduled_messages
         SET status = 'failed', last_error = ?
         WHERE id = ?`
      )
      .run(String(errorMessage || "Unknown error").slice(0, 300), String(id));
  }

  getGroupTrigger(chatJid) {
    if (!chatJid) return null;
    const row = this.db
      .prepare(`SELECT * FROM group_triggers WHERE chat_jid = ? LIMIT 1`)
      .get(String(chatJid).toLowerCase());
    if (!row) return null;
    return {
      chatJid: row.chat_jid,
      welcomeEnabled: Boolean(row.welcome_enabled),
      welcomeTemplate: row.welcome_template || "",
      goodbyeEnabled: Boolean(row.goodbye_enabled),
      goodbyeTemplate: row.goodbye_template || "",
      updatedBy: row.updated_by || null,
      updatedAt: row.updated_at
    };
  }

  setGroupTrigger(
    chatJid,
    { welcomeEnabled, welcomeTemplate, goodbyeEnabled, goodbyeTemplate, updatedBy = null } = {}
  ) {
    const normalizedJid = String(chatJid).toLowerCase();
    const existing = this.getGroupTrigger(normalizedJid);
    const nextWelcomeEnabled =
      welcomeEnabled !== undefined ? (welcomeEnabled ? 1 : 0) : existing?.welcomeEnabled ? 1 : 0;
    const nextWelcomeTemplate =
      welcomeTemplate !== undefined ? String(welcomeTemplate) : existing?.welcomeTemplate || "";
    const nextGoodbyeEnabled =
      goodbyeEnabled !== undefined ? (goodbyeEnabled ? 1 : 0) : existing?.goodbyeEnabled ? 1 : 0;
    const nextGoodbyeTemplate =
      goodbyeTemplate !== undefined ? String(goodbyeTemplate) : existing?.goodbyeTemplate || "";
    const now = Date.now();

    this.db
      .prepare(
        `INSERT INTO group_triggers (
           chat_jid, welcome_enabled, welcome_template, goodbye_enabled, goodbye_template, updated_by, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(chat_jid) DO UPDATE SET
           welcome_enabled = excluded.welcome_enabled,
           welcome_template = excluded.welcome_template,
           goodbye_enabled = excluded.goodbye_enabled,
           goodbye_template = excluded.goodbye_template,
           updated_by = excluded.updated_by,
           updated_at = excluded.updated_at`
      )
      .run(
        normalizedJid,
        nextWelcomeEnabled,
        nextWelcomeTemplate,
        nextGoodbyeEnabled,
        nextGoodbyeTemplate,
        updatedBy ? String(updatedBy) : null,
        now
      );

    return this.getGroupTrigger(normalizedJid);
  }

  deleteGroupTrigger(chatJid) {
    const res = this.db
      .prepare(`DELETE FROM group_triggers WHERE chat_jid = ?`)
      .run(String(chatJid).toLowerCase());
    return Number(res.changes || 0) > 0;
  }

  blockUser(userJid, reason = null) {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO blocked_users(user_jid, reason, created_at) VALUES (?, ?, ?)`
      )
      .run(String(userJid).toLowerCase(), reason, Date.now());
  }

  unblockUser(userJid) {
    const res = this.db
      .prepare(`DELETE FROM blocked_users WHERE user_jid = ?`)
      .run(String(userJid).toLowerCase());
    return Number(res.changes || 0) > 0;
  }

  isUserBlocked(jids = []) {
    const list = (Array.isArray(jids) ? jids : [jids])
      .filter(Boolean)
      .map((j) => String(j).toLowerCase());
    if (list.length === 0) return false;
    const placeholders = list.map(() => "?").join(",");
    const row = this.db
      .prepare(`SELECT 1 AS hit FROM blocked_users WHERE user_jid IN (${placeholders}) LIMIT 1`)
      .get(...list);
    return Boolean(row);
  }

  getSystemSetting(key, defaultValue = null) {
    const row = this.db
      .prepare(`SELECT value FROM system_settings WHERE key = ? LIMIT 1`)
      .get(String(key));
    return row ? row.value : defaultValue;
  }

  setSystemSetting(key, value) {
    this.db
      .prepare(
        `INSERT INTO system_settings(key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      )
      .run(String(key), String(value), Date.now());
  }

  deleteSystemSetting(key) {
    const res = this.db.prepare(`DELETE FROM system_settings WHERE key = ?`).run(String(key));
    return Number(res.changes || 0) > 0;
  }

  // ---------------------------------------------------------------------------
  // Bot-Owned Agy Sessions Registry (Safe History Cleaner)
  // ---------------------------------------------------------------------------
  registerBotAgySession(conversationId, { role = "session", sessionId = null, chatJid = null } = {}) {
    if (!conversationId) return;
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO bot_agy_sessions(conversation_id, role, session_id, chat_jid, created_at, last_used_at, cleaned_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL)
         ON CONFLICT(conversation_id) DO UPDATE SET
           role = excluded.role,
           session_id = COALESCE(excluded.session_id, bot_agy_sessions.session_id),
           chat_jid = COALESCE(excluded.chat_jid, bot_agy_sessions.chat_jid),
           last_used_at = excluded.last_used_at,
           cleaned_at = NULL`
      )
      .run(String(conversationId), String(role), sessionId, chatJid, now, now);
  }

  markBotAgySessionCleaned(conversationId) {
    this.db
      .prepare(`UPDATE bot_agy_sessions SET cleaned_at = ? WHERE conversation_id = ?`)
      .run(Date.now(), String(conversationId));
  }

  listUncleanedBotAgySessions({ olderThanMs = null } = {}) {
    if (olderThanMs !== null) {
      const cutoff = Date.now() - olderThanMs;
      return this.db
        .prepare(
          `SELECT conversation_id AS conversationId, role, session_id AS sessionId, chat_jid AS chatJid, created_at AS createdAt, last_used_at AS lastUsedAt
           FROM bot_agy_sessions
           WHERE cleaned_at IS NULL AND last_used_at < ?`
        )
        .all(cutoff);
    }
    return this.db
      .prepare(
        `SELECT conversation_id AS conversationId, role, session_id AS sessionId, chat_jid AS chatJid, created_at AS createdAt, last_used_at AS lastUsedAt
         FROM bot_agy_sessions
         WHERE cleaned_at IS NULL`
      )
      .all();
  }

  countUncleanedBotAgySessions() {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM bot_agy_sessions WHERE cleaned_at IS NULL`)
      .get();
    return Number(row?.cnt || 0);
  }

  getStats() {
    const messages = this.db.prepare(`SELECT COUNT(*) AS c FROM messages`).get()?.c || 0;
    const activeSessions =
      this.db.prepare(`SELECT COUNT(*) AS c FROM sessions WHERE status = 'active'`).get()?.c || 0;
    const expiredWaiting =
      this.db.prepare(`SELECT COUNT(*) AS c FROM sessions WHERE status = 'expired_unnotified'`).get()?.c || 0;
    const overviews = this.db.prepare(`SELECT COUNT(*) AS c FROM session_overviews`).get()?.c || 0;
    const trackedAgy = this.countUncleanedBotAgySessions();
    const mutedChats =
      this.db.prepare(`SELECT COUNT(*) AS c FROM chat_settings WHERE muted = 1`).get()?.c || 0;
    const memories = this.db.prepare(`SELECT COUNT(*) AS c FROM chat_memories`).get()?.c || 0;
    const pendingSchedules =
      this.db.prepare(`SELECT COUNT(*) AS c FROM scheduled_messages WHERE status = 'pending'`).get()?.c || 0;
    return {
      messages,
      activeSessions,
      expiredWaiting,
      overviews,
      trackedAgy,
      mutedChats,
      memories,
      pendingSchedules
    };
  }
}

export default BotDatabase;
