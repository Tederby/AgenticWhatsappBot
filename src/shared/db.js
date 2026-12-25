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
        session_tier TEXT NOT NULL DEFAULT 'sandboxed',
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
        persona TEXT,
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

      CREATE TABLE IF NOT EXISTS chats (
        chat_jid TEXT PRIMARY KEY,
        chat_alt TEXT,
        is_group INTEGER NOT NULL DEFAULT 0,
        name TEXT,
        participant_count INTEGER,
        bot_is_admin INTEGER NOT NULL DEFAULT 0,
        last_message_at INTEGER,
        last_sender_name TEXT,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_chats_recent ON chats(is_group, last_message_at DESC);

      CREATE TABLE IF NOT EXISTS bot_roles (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_jid TEXT NOT NULL UNIQUE,
        user_lid TEXT,
        role TEXT NOT NULL DEFAULT 'mod',
        scope_type TEXT NOT NULL DEFAULT 'global',
        allowed_chats_json TEXT,
        permissions_json TEXT,
        added_by TEXT NOT NULL,
        note TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        revoked_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_bot_roles_active ON bot_roles(role, revoked_at);

      CREATE TABLE IF NOT EXISTS audit_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp INTEGER NOT NULL,
        actor_jid TEXT,
        actor_name TEXT,
        actor_role TEXT NOT NULL,
        source_chat_jid TEXT,
        target_chat_jid TEXT,
        channel TEXT NOT NULL,
        action TEXT NOT NULL,
        params_summary TEXT,
        outcome TEXT NOT NULL,
        reason TEXT,
        session_id TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_logs(timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_audit_actor ON audit_logs(actor_jid, timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_audit_target ON audit_logs(target_chat_jid, timestamp DESC);

      CREATE TABLE IF NOT EXISTS approval_requests (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        slot_no INTEGER,
        status TEXT NOT NULL DEFAULT 'pending',
        requester_jid TEXT,
        requester_role TEXT NOT NULL,
        source_chat_jid TEXT,
        source_session_id TEXT,
        action_type TEXT NOT NULL,
        summary TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        veto_reason TEXT,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        resolved_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_approval_status_exp
        ON approval_requests(status, expires_at ASC);
      CREATE INDEX IF NOT EXISTS idx_approval_source_chat
        ON approval_requests(source_chat_jid, status);

      CREATE TABLE IF NOT EXISTS announcer_targets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        owner_jid TEXT NOT NULL,
        owner_lid TEXT,
        target_jid TEXT NOT NULL,
        target_type TEXT NOT NULL DEFAULT 'group',
        name TEXT NOT NULL,
        alias TEXT,
        is_default INTEGER NOT NULL DEFAULT 0,
        is_announcement_only INTEGER NOT NULL DEFAULT 0,
        bot_is_admin INTEGER NOT NULL DEFAULT 0,
        user_is_admin INTEGER NOT NULL DEFAULT 0,
        verification_status TEXT NOT NULL DEFAULT 'verified',
        invite_sender_jid TEXT,
        invite_expires_at INTEGER,
        metadata_json TEXT,
        last_scanned_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(owner_jid, target_jid)
      );
      CREATE INDEX IF NOT EXISTS idx_announcer_targets_owner
        ON announcer_targets(owner_jid, is_default DESC, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_announcer_targets_jid
        ON announcer_targets(target_jid);

      CREATE TABLE IF NOT EXISTS announcer_jobs (
        id TEXT PRIMARY KEY,
        creator_jid TEXT NOT NULL,
        creator_lid TEXT,
        creator_name TEXT,
        title TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'draft',
        setup_session_id TEXT,
        trigger_type TEXT NOT NULL,
        delivery_mode TEXT NOT NULL DEFAULT 'mirror',
        targets_json TEXT NOT NULL DEFAULT '[]',
        persona_prompt TEXT NOT NULL DEFAULT '',
        style_examples_json TEXT NOT NULL DEFAULT '[]',
        topic_instructions TEXT NOT NULL DEFAULT '',
        schedule_config_json TEXT,
        watcher_config_json TEXT,
        quiet_hours_json TEXT,
        cooldown_minutes INTEGER NOT NULL DEFAULT 30,
        allow_media INTEGER NOT NULL DEFAULT 1,
        next_run_at INTEGER,
        last_run_at INTEGER,
        last_error TEXT,
        pending_queue_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_announcer_jobs_status_next
        ON announcer_jobs(status, trigger_type, next_run_at ASC);
      CREATE INDEX IF NOT EXISTS idx_announcer_jobs_creator
        ON announcer_jobs(creator_jid, status);

      CREATE TABLE IF NOT EXISTS announcer_job_targets (
        job_id TEXT NOT NULL,
        target_jid TEXT NOT NULL,
        persona_override TEXT,
        PRIMARY KEY (job_id, target_jid),
        FOREIGN KEY (job_id) REFERENCES announcer_jobs(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_announcer_job_targets_target
        ON announcer_job_targets(target_jid);

      CREATE TABLE IF NOT EXISTS announcer_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_id TEXT,
        target_jid TEXT NOT NULL,
        trigger_type TEXT NOT NULL,
        source_url TEXT,
        item_key TEXT,
        title TEXT,
        summary TEXT NOT NULL,
        message_id TEXT,
        has_media INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_announcer_history_target_ts
        ON announcer_history(target_jid, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_announcer_history_job_key
        ON announcer_history(job_id, item_key);
      CREATE INDEX IF NOT EXISTS idx_announcer_history_target_key
        ON announcer_history(target_jid, item_key);
    `);

    // Idempotent non-destructive migration for existing v2.0 databases
    const chatSettingsCols = this.db.prepare(`PRAGMA table_info(chat_settings)`).all();
    if (!chatSettingsCols.some((c) => c.name === "group_status_policy")) {
      this.db.exec(`ALTER TABLE chat_settings ADD COLUMN group_status_policy TEXT`);
    }
    if (!chatSettingsCols.some((c) => c.name === "persona")) {
      this.db.exec(`ALTER TABLE chat_settings ADD COLUMN persona TEXT`);
    }
    const sessionCols = this.db.prepare(`PRAGMA table_info(sessions)`).all();
    if (!sessionCols.some((c) => c.name === "session_tier")) {
      this.db.exec(`ALTER TABLE sessions ADD COLUMN session_tier TEXT NOT NULL DEFAULT 'sandboxed'`);
    }
    if (!sessionCols.some((c) => c.name === "no_ttl")) {
      this.db.exec(`ALTER TABLE sessions ADD COLUMN no_ttl INTEGER NOT NULL DEFAULT 0`);
    }
    const approvalCols = this.db.prepare(`PRAGMA table_info(approval_requests)`).all();
    if (!approvalCols.some((c) => c.name === "slot_no")) {
      this.db.exec(`ALTER TABLE approval_requests ADD COLUMN slot_no INTEGER`);
    }
    const nowMigrate = Date.now();
    this.db
      .prepare(
        `UPDATE approval_requests
         SET status = 'expired', resolved_at = COALESCE(resolved_at, ?)
         WHERE status = 'pending' AND expires_at <= ?`
      )
      .run(nowMigrate, nowMigrate);
    const activeWithoutSlot = this.db
      .prepare(
        `SELECT id FROM approval_requests
         WHERE status IN ('pending', 'granted') AND slot_no IS NULL
         ORDER BY id ASC`
      )
      .all();
    if (activeWithoutSlot.length > 0) {
      const usedRows = this.db
        .prepare(
          `SELECT slot_no FROM approval_requests
           WHERE status IN ('pending', 'granted') AND slot_no IS NOT NULL`
        )
        .all();
      const usedSlots = new Set(usedRows.map((r) => Number(r.slot_no)));
      let nextSlot = 1;
      const updSlot = this.db.prepare(`UPDATE approval_requests SET slot_no = ? WHERE id = ?`);
      for (const r of activeWithoutSlot) {
        while (usedSlots.has(nextSlot)) nextSlot++;
        updSlot.run(nextSlot, r.id);
        usedSlots.add(nextSlot);
        nextSlot++;
      }
    }
    this.db.exec(`
      UPDATE approval_requests
      SET slot_no = id
      WHERE slot_no IS NULL AND status NOT IN ('pending', 'granted');

      CREATE UNIQUE INDEX IF NOT EXISTS idx_approval_active_slot
        ON approval_requests(slot_no)
        WHERE status IN ('pending', 'granted');
      CREATE INDEX IF NOT EXISTS idx_approval_slot_latest
        ON approval_requests(slot_no, id DESC);
    `);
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

  updateMessageText(messageId, text, rawMsg = null) {
    if (!messageId) return false;
    if (rawMsg !== null) {
      const res = this.db
        .prepare(`UPDATE messages SET text = ?, raw_msg_json = ? WHERE id = ?`)
        .run(String(text || ""), JSON.stringify(rawMsg), String(messageId));
      return Number(res.changes || 0) > 0;
    }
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

  _buildChatMatchClause(chatJid, { chatAlt = null, primaryCol = "chat_jid", altCol = "chat_alt" } = {}) {
    const seeds = [chatJid, chatAlt].filter(Boolean).map((v) => String(v));
    const list = new Set();
    for (const seed of seeds) {
      list.add(seed);
      for (const eq of this.resolveEquivalentChatJids(seed)) {
        if (eq) list.add(eq);
      }
    }
    const values = Array.from(list);
    if (values.length === 0) {
      return { sql: "1 = 0", params: [] };
    }
    const placeholders = values.map(() => "?").join(",");
    const primarySql = values.length === 1 ? `${primaryCol} = ?` : `${primaryCol} IN (${placeholders})`;
    if (!altCol) {
      return { sql: primarySql, params: values };
    }
    const altSql = values.length === 1 ? `${altCol} = ?` : `${altCol} IN (${placeholders})`;
    return {
      sql: `(${primarySql} OR ${altSql})`,
      params: [...values, ...values]
    };
  }

  /**
   * Returns the latest SQLite rowid in `messages` for a chat (matching both `chat_jid` and `chat_alt`
   * across equivalent LID <-> PN JIDs). Used as a lightweight baseline for buried-bubble detection.
   */
  getLatestMessageRowId(chatJid, { chatAlt = null } = {}) {
    if (!chatJid && !chatAlt) return 0;
    const chatClause = this._buildChatMatchClause(chatJid, { chatAlt });
    const row = this.db
      .prepare(`SELECT MAX(rowid) AS max_rowid FROM messages WHERE ${chatClause.sql}`)
      .get(...chatClause.params);
    return Number(row?.max_rowid || 0);
  }

  /**
   * Counts messages inserted in a chat strictly after `afterRowId` (lightweight primary-key range scan),
   * compatible with `chat_jid` / `chat_alt` and LID <-> PN equivalence.
   */
  countMessagesAfterRowId(chatJid, afterRowId = 0, { chatAlt = null, excludeMessageId = null } = {}) {
    if (!chatJid && !chatAlt) return 0;
    const baseline = Math.max(0, Number(afterRowId) || 0);
    const chatClause = this._buildChatMatchClause(chatJid, { chatAlt });
    if (excludeMessageId) {
      const row = this.db
        .prepare(
          `SELECT COUNT(*) AS cnt
           FROM messages
           WHERE rowid > ? AND ${chatClause.sql} AND id != ?`
        )
        .get(baseline, ...chatClause.params, String(excludeMessageId));
      return Number(row?.cnt || 0);
    }
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM messages
         WHERE rowid > ? AND ${chatClause.sql}`
      )
      .get(baseline, ...chatClause.params);
    return Number(row?.cnt || 0);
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
    limit = 10,
    sinceMinutes = null
  }) {
    const safeLimit = Math.max(1, Math.min(Number(limit) || 10, 100));
    const safeBefore = Math.max(0, Math.min(Number(before) || 5, 30));
    const safeAfter = Math.max(0, Math.min(Number(after) || 2, 20));
    const safeSinceMinutes =
      sinceMinutes !== null && sinceMinutes !== undefined && Number(sinceMinutes) > 0
        ? Math.max(1, Math.min(Number(sinceMinutes), 10080))
        : null;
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

    if (safeSinceMinutes) {
      const sinceTs = Date.now() - safeSinceMinutes * 60 * 1000;
      const rows = this.db
        .prepare(
          `SELECT * FROM messages
           WHERE ${chatClause.sql} AND timestamp >= ?
           ORDER BY timestamp DESC, rowid DESC
           LIMIT ?`
        )
        .all(...chatClause.params, sinceTs, safeLimit)
        .reverse();
      return rows.map((r) => this._formatMessageRow(r, false));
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
    const sessionTier =
      session.sessionTier ||
      (session.isElevated ? (session.ownerOnly ? "owner_admin" : "owner_shared") : "sandboxed");
    const noTtl = session.noTtl || sessionTier === "announcer_setup" ? 1 : 0;
    this.db
      .prepare(
        `INSERT INTO sessions (
          session_id, chat_jid, initiator_jid, initiator_name,
          is_owner_initiator, is_elevated, owner_only, session_tier,
          no_ttl, model, effort, agy_conversation_id, sandbox_dir,
          status, turn_count, created_at, last_active_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 0, ?, ?)`
      )
      .run(
        session.sessionId,
        session.chatJid,
        session.initiatorJid,
        session.initiatorName || null,
        session.isOwnerInitiator ? 1 : 0,
        session.isElevated ? 1 : 0,
        session.ownerOnly ? 1 : 0,
        sessionTier,
        noTtl,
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

  markSessionCold(sessionId, { agyConversationId = null } = {}) {
    this.db
      .prepare(
        `UPDATE sessions
         SET status = 'cold',
             agy_conversation_id = COALESCE(?, agy_conversation_id)
         WHERE session_id = ?`
      )
      .run(agyConversationId, String(sessionId));
  }

  markSessionActive(sessionId, { agyConversationId = null } = {}) {
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE sessions
         SET status = 'active',
             last_active_at = ?,
             agy_conversation_id = COALESCE(?, agy_conversation_id)
         WHERE session_id = ?`
      )
      .run(now, agyConversationId, String(sessionId));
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

  listColdSessions() {
    return this.db
      .prepare(`SELECT * FROM sessions WHERE status = 'cold' ORDER BY last_active_at DESC`)
      .all()
      .map((r) => this._formatSessionRow(r));
  }

  listLiveSessions() {
    return this.db
      .prepare(`SELECT * FROM sessions WHERE status IN ('active', 'cold') ORDER BY last_active_at DESC`)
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
   * Sessions marked `no_ttl = 1` (e.g. `announcer_setup`) stay `active` across restarts
   * and automatically re-hydrate when the user replies!
   */
  expireOrphanedActiveSessions() {
    const now = Date.now();
    const res = this.db
      .prepare(
        `UPDATE sessions
         SET status = 'expired_unnotified', expired_at = ?
         WHERE status = 'active' AND COALESCE(no_ttl, 0) = 0`
      )
      .run(now);
    return Number(res.changes || 0);
  }

  /**
   * On daemon startup, transitions previously 'active' sessions with a saved `agy_conversation_id`
   * to 'cold' so they survive restarts seamlessly and auto-resume via `agy --resume`.
   * Active sessions without a conversation ID are marked `expired_unnotified`.
   */
  recoverOrphanedSessionsOnStartup() {
    const now = Date.now();
    const coldRes = this.db
      .prepare(
        `UPDATE sessions
         SET status = 'cold'
         WHERE status = 'active' AND (agy_conversation_id IS NOT NULL AND TRIM(agy_conversation_id) != '')`
      )
      .run();
    const expiredRes = this.db
      .prepare(
        `UPDATE sessions
         SET status = 'expired_unnotified', expired_at = ?
         WHERE status = 'active' AND (agy_conversation_id IS NULL OR TRIM(agy_conversation_id) = '')`
      )
      .run(now);
    return {
      transitionedToCold: Number(coldRes.changes || 0),
      expired: Number(expiredRes.changes || 0)
    };
  }

  findActiveAnnouncerSetupSession(chatJid, initiatorJids = []) {
    if (!chatJid) return null;
    const chatClause = this._buildChatJidClause(chatJid, "chat_jid");
    const rows = this.db
      .prepare(
        `SELECT * FROM sessions
         WHERE ${chatClause.sql} AND session_tier = 'announcer_setup' AND status IN ('active', 'cold')
         ORDER BY last_active_at DESC`
      )
      .all(...chatClause.params);
    if (rows.length === 0) return null;
    const idList = Array.isArray(initiatorJids) ? initiatorJids : [initiatorJids];
    const idSet = new Set();
    for (const id of idList) {
      if (!id) continue;
      for (const eq of this.resolveEquivalentChatJids(id)) idSet.add(eq);
    }
    if (idSet.size === 0) return this._formatSessionRow(rows[0]);
    for (const row of rows) {
      const initSet = this.resolveEquivalentChatJids(row.initiator_jid);
      for (const eq of initSet) {
        if (idSet.has(eq)) return this._formatSessionRow(row);
      }
    }
    return null;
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
      noTtl: Boolean(row.no_ttl),
      sessionTier:
        row.session_tier ||
        (row.is_elevated ? (row.owner_only ? "owner_admin" : "owner_shared") : "sandboxed"),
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
    let row = this.db
      .prepare(`SELECT * FROM chat_settings WHERE lower(chat_jid) = lower(?) LIMIT 1`)
      .get(String(chatJid));
    if (!row) {
      const eq = [...this.resolveEquivalentChatJids(chatJid)];
      if (eq.length > 1) {
        const placeholders = eq.map(() => "?").join(",");
        row = this.db
          .prepare(
            `SELECT * FROM chat_settings WHERE lower(chat_jid) IN (${placeholders}) ORDER BY updated_at DESC LIMIT 1`
          )
          .get(...eq);
      }
    }
    if (!row) {
      return {
        chatJid: String(chatJid),
        muted: false,
        allowed: false,
        model: null,
        effort: null,
        groupStatusPolicy: null,
        persona: null
      };
    }
    return {
      chatJid: row.chat_jid,
      muted: Boolean(row.muted),
      allowed: Boolean(row.allowed),
      model: row.model || null,
      effort: row.effort || null,
      groupStatusPolicy: row.group_status_policy || null,
      persona: row.persona || null,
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
        patch.groupStatusPolicy !== undefined ? patch.groupStatusPolicy : current.groupStatusPolicy,
      persona: patch.persona !== undefined ? patch.persona : current.persona
    };
    this.db
      .prepare(
        `INSERT INTO chat_settings(chat_jid, muted, allowed, model, effort, group_status_policy, persona, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(chat_jid) DO UPDATE SET
           muted = excluded.muted,
           allowed = excluded.allowed,
           model = excluded.model,
           effort = excluded.effort,
           group_status_policy = excluded.group_status_policy,
           persona = excluded.persona,
           updated_at = excluded.updated_at`
      )
      .run(
        String(chatJid),
        next.muted ? 1 : 0,
        next.allowed ? 1 : 0,
        next.model,
        next.effort,
        next.groupStatusPolicy,
        next.persona,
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
    const eq = [...this.resolveEquivalentChatJids(userJid)];
    const targets = eq.length > 0 ? eq : [String(userJid).toLowerCase()];
    const placeholders = targets.map(() => "?").join(",");
    const res = this.db
      .prepare(`DELETE FROM blocked_users WHERE lower(user_jid) IN (${placeholders})`)
      .run(...targets);
    return Number(res.changes || 0) > 0;
  }

  isUserBlocked(jids = []) {
    const rawList = (Array.isArray(jids) ? jids : [jids])
      .filter(Boolean)
      .map((j) => String(j).toLowerCase());
    if (rawList.length === 0) return false;
    const expanded = new Set();
    for (const j of rawList) {
      expanded.add(j);
      for (const eq of this.resolveEquivalentChatJids(j)) {
        expanded.add(eq);
      }
    }
    const list = [...expanded];
    const placeholders = list.map(() => "?").join(",");
    const row = this.db
      .prepare(`SELECT 1 AS hit FROM blocked_users WHERE lower(user_jid) IN (${placeholders}) LIMIT 1`)
      .get(...list);
    return Boolean(row);
  }

  listBlockedUsers(limit = 50) {
    const safeLimit = Math.max(1, Math.min(Number(limit) || 50, 200));
    return this.db
      .prepare(
        `SELECT user_jid AS userJid, reason, created_at AS createdAt
         FROM blocked_users
         ORDER BY created_at DESC
         LIMIT ?`
      )
      .all(safeLimit);
  }

  // ---------------------------------------------------------------------------
  // Chat Directory (Discovery for wa_list_chats / wa_list_groups & Control Plane)
  // ---------------------------------------------------------------------------
  upsertChat({
    chatJid,
    chatAlt = null,
    isGroup = null,
    name = null,
    participantCount = null,
    botIsAdmin = null,
    lastMessageAt = null,
    lastSenderName = null
  }) {
    if (!chatJid) return null;
    const normJid = String(chatJid).trim().toLowerCase();
    if (!normJid) return null;
    const now = Date.now();
    const inferredGroup = isGroup !== null && isGroup !== undefined ? (isGroup ? 1 : 0) : normJid.endsWith("@g.us") ? 1 : 0;

    this.db
      .prepare(
        `INSERT INTO chats (
           chat_jid, chat_alt, is_group, name, participant_count,
           bot_is_admin, last_message_at, last_sender_name, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(chat_jid) DO UPDATE SET
           chat_alt = COALESCE(excluded.chat_alt, chats.chat_alt),
           is_group = excluded.is_group,
           name = COALESCE(NULLIF(excluded.name, ''), chats.name),
           participant_count = COALESCE(excluded.participant_count, chats.participant_count),
           bot_is_admin = CASE WHEN ? IS NOT NULL THEN excluded.bot_is_admin ELSE chats.bot_is_admin END,
           last_message_at = MAX(COALESCE(chats.last_message_at, 0), COALESCE(excluded.last_message_at, 0)),
           last_sender_name = COALESCE(NULLIF(excluded.last_sender_name, ''), chats.last_sender_name),
           updated_at = excluded.updated_at`
      )
      .run(
        normJid,
        chatAlt ? String(chatAlt).trim().toLowerCase() : null,
        inferredGroup,
        name ? String(name).trim() : null,
        participantCount !== null && participantCount !== undefined ? Number(participantCount) : null,
        botIsAdmin ? 1 : 0,
        lastMessageAt ? Number(lastMessageAt) : null,
        lastSenderName ? String(lastSenderName).trim() : null,
        now,
        botIsAdmin !== null && botIsAdmin !== undefined ? 1 : null
      );
    return this.getChat(normJid);
  }

  getChat(chatJid) {
    if (!chatJid) return null;
    const row = this.db
      .prepare(
        `SELECT c.*, cs.muted, cs.allowed, cs.model, cs.effort, cs.group_status_policy
         FROM chats c
         LEFT JOIN chat_settings cs ON lower(cs.chat_jid) = lower(c.chat_jid)
         WHERE lower(c.chat_jid) = lower(?)
         LIMIT 1`
      )
      .get(String(chatJid));
    if (!row) return null;
    return this._formatChatRow(row);
  }

  _formatChatRow(row) {
    return {
      chatJid: row.chat_jid,
      chatAlt: row.chat_alt || null,
      isGroup: Boolean(row.is_group),
      name: row.name || null,
      participantCount: row.participant_count ?? null,
      botIsAdmin: Boolean(row.bot_is_admin),
      lastMessageAt: row.last_message_at || null,
      lastSenderName: row.last_sender_name || null,
      muted: Boolean(row.muted),
      allowed: Boolean(row.allowed),
      model: row.model || null,
      effort: row.effort || null,
      groupStatusPolicy: row.group_status_policy || null,
      updatedAt: row.updated_at
    };
  }

  listChats({
    type = "all",
    query = "",
    onlyMuted = false,
    onlyWhitelisted = false,
    excludeChatJids = [],
    allowedChatJids = null,
    limit = 40
  } = {}) {
    const safeLimit = Math.max(1, Math.min(Number(limit) || 40, 200));

    // Union chats table with distinct chats from messages & chat_settings so legacy DBs work immediately
    const rows = this.db
      .prepare(
        `WITH all_jids AS (
           SELECT lower(chat_jid) AS jid FROM chats
           UNION
           SELECT lower(chat_jid) AS jid FROM messages WHERE chat_jid IS NOT NULL AND chat_jid != ''
           UNION
           SELECT lower(chat_jid) AS jid FROM chat_settings
         )
         SELECT
           a.jid AS chat_jid,
           c.chat_alt AS chat_alt,
           COALESCE(c.is_group, CASE WHEN a.jid LIKE '%@g.us' THEN 1 ELSE 0 END) AS is_group,
           COALESCE(c.name, (
             SELECT m.sender_name FROM messages m
             WHERE lower(m.chat_jid) = a.jid AND m.is_group = 0 AND m.from_me = 0 AND m.sender_name IS NOT NULL
             ORDER BY m.timestamp DESC LIMIT 1
           )) AS name,
           c.participant_count AS participant_count,
           COALESCE(c.bot_is_admin, 0) AS bot_is_admin,
           COALESCE(c.last_message_at, (
             SELECT MAX(m.timestamp) FROM messages m WHERE lower(m.chat_jid) = a.jid
           )) AS last_message_at,
           c.last_sender_name AS last_sender_name,
           COALESCE(cs.muted, 0) AS muted,
           COALESCE(cs.allowed, 0) AS allowed,
           cs.model AS model,
           cs.effort AS effort,
           cs.group_status_policy AS group_status_policy,
           COALESCE(c.updated_at, cs.updated_at, 0) AS updated_at
         FROM all_jids a
         LEFT JOIN chats c ON lower(c.chat_jid) = a.jid
         LEFT JOIN chat_settings cs ON lower(cs.chat_jid) = a.jid
         ORDER BY COALESCE(last_message_at, 0) DESC, a.jid ASC`
      )
      .all();

    const excludeSet = new Set(
      (excludeChatJids || []).flatMap((j) => [...this.resolveEquivalentChatJids(j)])
    );
    const allowSet =
      Array.isArray(allowedChatJids)
        ? new Set(allowedChatJids.flatMap((j) => [...this.resolveEquivalentChatJids(j)]))
        : null;
    const q = String(query || "").trim().toLowerCase();

    const filtered = [];
    for (const r of rows) {
      const formatted = this._formatChatRow(r);
      const eqJids = this.resolveEquivalentChatJids(formatted.chatJid);
      if (formatted.chatAlt) eqJids.add(formatted.chatAlt.toLowerCase());

      if ([...eqJids].some((j) => excludeSet.has(j))) continue;
      if (allowSet && ![...eqJids].some((j) => allowSet.has(j))) continue;
      if (type === "group" && !formatted.isGroup) continue;
      if (type === "dm" && formatted.isGroup) continue;
      if (onlyMuted && !formatted.muted) continue;
      if (onlyWhitelisted && !formatted.allowed) continue;
      if (q) {
        const hay = `${formatted.chatJid} ${formatted.chatAlt || ""} ${formatted.name || ""} ${formatted.lastSenderName || ""}`.toLowerCase();
        if (!hay.includes(q)) continue;
      }
      filtered.push(formatted);
      if (filtered.length >= safeLimit) break;
    }

    return filtered;
  }

  // ---------------------------------------------------------------------------
  // Bot Roles (Mod Bot RBAC Persistence)
  // ---------------------------------------------------------------------------
  _formatBotRoleRow(row) {
    if (!row) return null;
    let allowedChats = [];
    if (row.allowed_chats_json) {
      try {
        const parsed = JSON.parse(row.allowed_chats_json);
        if (Array.isArray(parsed)) allowedChats = parsed;
      } catch {}
    }
    let permissions = null;
    if (row.permissions_json) {
      try {
        permissions = JSON.parse(row.permissions_json);
      } catch {}
    }
    return {
      id: row.id,
      userJid: row.user_jid,
      userLid: row.user_lid || null,
      role: row.role,
      scopeType: row.scope_type || "global",
      allowedChats,
      permissions,
      addedBy: row.added_by,
      note: row.note || null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      revokedAt: row.revoked_at || null
    };
  }

  upsertBotRole({
    userJid,
    userLid = null,
    role = "mod",
    scopeType = "global",
    allowedChats = [],
    permissions = null,
    addedBy = "owner",
    note = null
  }) {
    const normJid = String(userJid || "").trim().toLowerCase();
    if (!normJid) throw new Error("userJid is required");
    const normLid = userLid ? String(userLid).trim().toLowerCase() : null;
    const normScope = scopeType === "chats" ? "chats" : "global";
    const normAllowed = Array.isArray(allowedChats)
      ? [...new Set(allowedChats.map((c) => String(c || "").trim().toLowerCase()).filter(Boolean))]
      : [];
    const now = Date.now();

    this.db
      .prepare(
        `INSERT INTO bot_roles (
           user_jid, user_lid, role, scope_type, allowed_chats_json,
           permissions_json, added_by, note, created_at, updated_at, revoked_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
         ON CONFLICT(user_jid) DO UPDATE SET
           user_lid = COALESCE(excluded.user_lid, bot_roles.user_lid),
           role = excluded.role,
           scope_type = excluded.scope_type,
           allowed_chats_json = excluded.allowed_chats_json,
           permissions_json = COALESCE(excluded.permissions_json, bot_roles.permissions_json),
           added_by = excluded.added_by,
           note = COALESCE(excluded.note, bot_roles.note),
           updated_at = excluded.updated_at,
           revoked_at = NULL`
      )
      .run(
        normJid,
        normLid,
        String(role || "mod").toLowerCase(),
        normScope,
        normAllowed.length > 0 ? JSON.stringify(normAllowed) : null,
        permissions ? JSON.stringify(permissions) : null,
        String(addedBy || "owner"),
        note ? String(note).slice(0, 200) : null,
        now,
        now
      );

    return this.getActiveBotRoleByJids([normJid, normLid].filter(Boolean));
  }

  updateBotRoleScope(userJid, { scopeType = "global", allowedChats = [] } = {}) {
    const eq = [...this.resolveEquivalentChatJids(userJid)];
    const candidates = eq.length > 0 ? eq : [String(userJid || "").trim().toLowerCase()];
    const existing = this.getActiveBotRoleByJids(candidates);
    if (!existing) return null;
    const normScope = scopeType === "chats" ? "chats" : "global";
    const normAllowed = Array.isArray(allowedChats)
      ? [...new Set(allowedChats.map((c) => String(c || "").trim().toLowerCase()).filter(Boolean))]
      : [];
    this.db
      .prepare(
        `UPDATE bot_roles
         SET scope_type = ?, allowed_chats_json = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        normScope,
        normAllowed.length > 0 ? JSON.stringify(normAllowed) : null,
        Date.now(),
        existing.id
      );
    return this.getActiveBotRoleByJids([existing.userJid]);
  }

  revokeBotRole(userJid) {
    const eq = [...this.resolveEquivalentChatJids(userJid)];
    const targets = eq.length > 0 ? eq : [String(userJid || "").trim().toLowerCase()];
    const placeholders = targets.map(() => "?").join(",");
    const now = Date.now();
    const res = this.db
      .prepare(
        `UPDATE bot_roles
         SET revoked_at = ?, updated_at = ?
         WHERE revoked_at IS NULL
           AND (lower(user_jid) IN (${placeholders}) OR lower(COALESCE(user_lid, '')) IN (${placeholders}))`
      )
      .run(now, now, ...targets, ...targets);
    return Number(res.changes || 0) > 0;
  }

  getActiveBotRoleByJids(jids = []) {
    const rawList = (Array.isArray(jids) ? jids : [jids])
      .filter(Boolean)
      .map((j) => String(j).trim().toLowerCase());
    if (rawList.length === 0) return null;

    const expanded = new Set();
    for (const j of rawList) {
      expanded.add(j);
      for (const eq of this.resolveEquivalentChatJids(j)) {
        expanded.add(eq);
      }
    }
    const list = [...expanded];
    const placeholders = list.map(() => "?").join(",");
    const row = this.db
      .prepare(
        `SELECT * FROM bot_roles
         WHERE revoked_at IS NULL
           AND (lower(user_jid) IN (${placeholders}) OR lower(COALESCE(user_lid, '')) IN (${placeholders}))
         ORDER BY updated_at DESC
         LIMIT 1`
      )
      .get(...list, ...list);
    return this._formatBotRoleRow(row);
  }

  listActiveBotRoles(role = null) {
    const rows = role
      ? this.db
          .prepare(`SELECT * FROM bot_roles WHERE revoked_at IS NULL AND role = ? ORDER BY created_at ASC`)
          .all(String(role).toLowerCase())
      : this.db
          .prepare(`SELECT * FROM bot_roles WHERE revoked_at IS NULL ORDER BY created_at ASC`)
          .all();
    return rows.map((r) => this._formatBotRoleRow(r));
  }

  // ---------------------------------------------------------------------------
  // Audit Logs (Cross-Chat, Moderation & Security Enforcement Trail)
  // ---------------------------------------------------------------------------
  recordAuditLog({
    actorJid = null,
    actorName = null,
    actorRole = "user",
    sourceChatJid = null,
    targetChatJid = null,
    channel = "mcp",
    action = "unknown",
    paramsSummary = null,
    outcome = "allowed",
    reason = null,
    sessionId = null
  }) {
    const summaryStr =
      paramsSummary === null || paramsSummary === undefined
        ? null
        : typeof paramsSummary === "string"
        ? paramsSummary.slice(0, 400)
        : JSON.stringify(paramsSummary).slice(0, 400);

    this.db
      .prepare(
        `INSERT INTO audit_logs (
           timestamp, actor_jid, actor_name, actor_role,
           source_chat_jid, target_chat_jid, channel, action,
           params_summary, outcome, reason, session_id
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        Date.now(),
        actorJid ? String(actorJid).toLowerCase() : null,
        actorName ? String(actorName).slice(0, 80) : null,
        String(actorRole || "user").toLowerCase(),
        sourceChatJid ? String(sourceChatJid).toLowerCase() : null,
        targetChatJid ? String(targetChatJid).toLowerCase() : null,
        String(channel || "mcp").toLowerCase(),
        String(action || "unknown").slice(0, 80),
        summaryStr,
        String(outcome || "allowed").toLowerCase(),
        reason ? String(reason).slice(0, 300) : null,
        sessionId || null
      );
  }

  listAuditLogs({
    actorJid = null,
    actorRole = null,
    action = null,
    outcome = null,
    targetChatJid = null,
    limit = 25
  } = {}) {
    const safeLimit = Math.max(1, Math.min(Number(limit) || 25, 100));
    const conditions = [];
    const params = [];

    if (actorJid) {
      const eq = [...this.resolveEquivalentChatJids(actorJid)];
      const list = eq.length > 0 ? eq : [String(actorJid).toLowerCase()];
      conditions.push(`lower(actor_jid) IN (${list.map(() => "?").join(",")})`);
      params.push(...list);
    }
    if (actorRole) {
      conditions.push(`actor_role = ?`);
      params.push(String(actorRole).toLowerCase());
    }
    if (action) {
      conditions.push(`lower(action) LIKE ?`);
      params.push(`%${String(action).toLowerCase()}%`);
    }
    if (outcome) {
      conditions.push(`outcome = ?`);
      params.push(String(outcome).toLowerCase());
    }
    if (targetChatJid) {
      conditions.push(`lower(target_chat_jid) = ?`);
      params.push(String(targetChatJid).toLowerCase());
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    return this.db
      .prepare(
        `SELECT
           id, timestamp, actor_jid AS actorJid, actor_name AS actorName, actor_role AS actorRole,
           source_chat_jid AS sourceChatJid, target_chat_jid AS targetChatJid,
           channel, action, params_summary AS paramsSummary, outcome, reason, session_id AS sessionId
         FROM audit_logs
         ${where}
         ORDER BY timestamp DESC, id DESC
         LIMIT ?`
      )
      .all(...params, safeLimit);
  }

  // ---------------------------------------------------------------------------
  // Owner Approval Gate (`approval_requests`) — Immutable Snapshot & Atomic Claim
  // ---------------------------------------------------------------------------
  _formatApprovalRow(row) {
    if (!row) return null;
    let payload = null;
    if (row.payload_json) {
      try {
        payload = JSON.parse(row.payload_json);
      } catch {}
    }
    return {
      id: Number(row.id),
      slotNo:
        row.slot_no !== null && row.slot_no !== undefined ? Number(row.slot_no) : Number(row.id),
      status: row.status,
      requesterJid: row.requester_jid || null,
      requesterRole: row.requester_role,
      sourceChatJid: row.source_chat_jid || null,
      sourceSessionId: row.source_session_id || null,
      actionType: row.action_type,
      summary: row.summary,
      payloadJson: row.payload_json,
      payload,
      vetoReason: row.veto_reason || null,
      createdAt: Number(row.created_at),
      expiresAt: Number(row.expires_at),
      resolvedAt: row.resolved_at !== null && row.resolved_at !== undefined ? Number(row.resolved_at) : null
    };
  }

  /**
   * Allocates the smallest positive sequential slot number (1, 2, 3...) not currently
   * occupied by any active (`pending` or in-flight `granted`) approval request.
   * Once a request becomes `executed`, `failed`, `vetoed`, or `expired`, its slot is freed.
   */
  _allocateApprovalSlotNo(now = Date.now()) {
    this.expireStaleApprovals(now);
    const rows = this.db
      .prepare(
        `SELECT slot_no FROM approval_requests
         WHERE status IN ('pending', 'granted') AND slot_no IS NOT NULL`
      )
      .all();
    const used = new Set(rows.map((r) => Number(r.slot_no)));
    let slot = 1;
    while (used.has(slot)) slot++;
    return slot;
  }

  createApprovalRequest({
    requesterJid = null,
    requesterRole = "agent",
    sourceChatJid = null,
    sourceSessionId = null,
    actionType,
    summary,
    payload = null,
    payloadJson = null,
    ttlMs = 20 * 60 * 1000,
    now = Date.now(),
    expiresAt = null
  }) {
    const validRoles = new Set(["mod", "user", "agent"]);
    const normRole = String(requesterRole || "agent").trim().toLowerCase();
    if (!validRoles.has(normRole)) {
      throw new Error(`Invalid requester_role: '${requesterRole}'`);
    }
    const cleanActionType = String(actionType || "").trim();
    if (!cleanActionType) {
      throw new Error("actionType is required");
    }
    const cleanSummary = String(summary || "").trim().slice(0, 300);
    if (!cleanSummary) {
      throw new Error("summary is required");
    }
    const serializedPayload =
      typeof payloadJson === "string"
        ? payloadJson
        : JSON.stringify(payload !== null && payload !== undefined ? payload : {});
    const createdAt = Number(now) || Date.now();
    const effectiveExpiresAt =
      expiresAt !== null && expiresAt !== undefined
        ? Number(expiresAt)
        : createdAt + Math.max(1000, Number(ttlMs) || 20 * 60 * 1000);

    const slotNo = this._allocateApprovalSlotNo(createdAt);

    const res = this.db
      .prepare(
        `INSERT INTO approval_requests (
           slot_no, status, requester_jid, requester_role, source_chat_jid, source_session_id,
           action_type, summary, payload_json, veto_reason, created_at, expires_at, resolved_at
         ) VALUES (?, 'pending', ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL)`
      )
      .run(
        slotNo,
        requesterJid ? String(requesterJid).trim().toLowerCase() : null,
        normRole,
        sourceChatJid ? String(sourceChatJid).trim().toLowerCase() : null,
        sourceSessionId ? String(sourceSessionId).trim() : null,
        cleanActionType,
        cleanSummary,
        serializedPayload,
        createdAt,
        effectiveExpiresAt
      );

    return this.getApprovalRequest(Number(res.lastInsertRowid));
  }

  getApprovalRequest(id) {
    const numId = Number.parseInt(String(id), 10);
    if (!Number.isFinite(numId) || numId <= 0) return null;
    const row = this.db
      .prepare(`SELECT * FROM approval_requests WHERE id = ? LIMIT 1`)
      .get(numId);
    return this._formatApprovalRow(row);
  }

  getApprovalRequestBySlot(slotNo) {
    const numSlot = Number.parseInt(String(slotNo), 10);
    if (!Number.isFinite(numSlot) || numSlot <= 0) return null;
    const active = this.db
      .prepare(
        `SELECT * FROM approval_requests
         WHERE slot_no = ? AND status IN ('pending', 'granted')
         ORDER BY id DESC
         LIMIT 1`
      )
      .get(numSlot);
    if (active) return this._formatApprovalRow(active);

    const latest = this.db
      .prepare(
        `SELECT * FROM approval_requests
         WHERE slot_no = ?
         ORDER BY id DESC
         LIMIT 1`
      )
      .get(numSlot);
    return this._formatApprovalRow(latest);
  }

  listPendingApprovals(now = Date.now(), { limit = 50 } = {}) {
    const safeLimit = Math.max(1, Math.min(Number(limit) || 50, 200));
    const nowTs = Number(now) || Date.now();
    const rows = this.db
      .prepare(
        `SELECT * FROM approval_requests
         WHERE status = 'pending' AND expires_at > ?
         ORDER BY COALESCE(slot_no, id) ASC, id ASC
         LIMIT ?`
      )
      .all(nowTs, safeLimit);
    return rows.map((r) => this._formatApprovalRow(r));
  }

  countPendingApprovals({ sourceChatJid = null, requesterJid = null, now = Date.now() } = {}) {
    const nowTs = Number(now) || Date.now();
    const conditions = ["status = 'pending'", "expires_at > ?"];
    const params = [nowTs];
    if (sourceChatJid) {
      conditions.push("lower(source_chat_jid) = ?");
      params.push(String(sourceChatJid).trim().toLowerCase());
    }
    if (requesterJid) {
      conditions.push("lower(requester_jid) = ?");
      params.push(String(requesterJid).trim().toLowerCase());
    }
    const row = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM approval_requests WHERE ${conditions.join(" AND ")}`)
      .get(...params);
    return Number(row?.cnt || 0);
  }

  /**
   * Atomically claims a pending, non-expired approval request by its active sequential slotNo.
   * Prevents double-execution when Owner sends `!gate <no> grant` twice.
   */
  claimApprovalForGrant(slotNo, now = Date.now()) {
    const numSlot = Number.parseInt(String(slotNo), 10);
    if (!Number.isFinite(numSlot) || numSlot <= 0) return null;
    const nowTs = Number(now) || Date.now();
    const row = this.db
      .prepare(
        `UPDATE approval_requests
         SET status = 'granted', resolved_at = ?
         WHERE slot_no = ? AND status = 'pending' AND expires_at > ?
         RETURNING *`
      )
      .get(nowTs, numSlot, nowTs);
    return this._formatApprovalRow(row);
  }

  vetoApprovalRequest(slotNo, reason = null, now = Date.now()) {
    const numSlot = Number.parseInt(String(slotNo), 10);
    if (!Number.isFinite(numSlot) || numSlot <= 0) return null;
    const nowTs = Number(now) || Date.now();
    const cleanReason = reason ? String(reason).trim().slice(0, 300) : null;
    const row = this.db
      .prepare(
        `UPDATE approval_requests
         SET status = 'vetoed', veto_reason = ?, resolved_at = ?
         WHERE slot_no = ? AND status = 'pending' AND expires_at > ?
         RETURNING *`
      )
      .get(cleanReason, nowTs, numSlot, nowTs);
    return this._formatApprovalRow(row);
  }

  markApprovalResult(id, status, now = Date.now()) {
    const numId = Number.parseInt(String(id), 10);
    if (!Number.isFinite(numId) || numId <= 0) return null;
    const normStatus = String(status || "").trim().toLowerCase();
    if (normStatus !== "executed" && normStatus !== "failed") {
      throw new Error(`Invalid terminal approval status: '${status}' (expected 'executed' or 'failed')`);
    }
    const nowTs = Number(now) || Date.now();
    const row = this.db
      .prepare(
        `UPDATE approval_requests
         SET status = ?, resolved_at = ?
         WHERE id = ? AND status = 'granted'
         RETURNING *`
      )
      .get(normStatus, nowTs, numId);
    return this._formatApprovalRow(row);
  }

  expireStaleApprovals(now = Date.now()) {
    const nowTs = Number(now) || Date.now();
    const res = this.db
      .prepare(
        `UPDATE approval_requests
         SET status = 'expired', resolved_at = ?
         WHERE status = 'pending' AND expires_at <= ?`
      )
      .run(nowTs, nowTs);
    return Number(res.changes || 0);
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

  // ---------------------------------------------------------------------------
  // Agentic Announcer: Targets (Savedata), Jobs, Multi-Admin Index & History
  // ---------------------------------------------------------------------------
  _formatAnnouncerTargetRow(row) {
    let metadata = null;
    if (row.metadata_json) {
      try {
        metadata = JSON.parse(row.metadata_json);
      } catch {}
    }
    return {
      id: row.id,
      ownerJid: row.owner_jid,
      ownerLid: row.owner_lid || null,
      targetJid: row.target_jid,
      targetType: row.target_type,
      name: row.name,
      alias: row.alias || null,
      isDefault: Boolean(row.is_default),
      isAnnouncementOnly: Boolean(row.is_announcement_only),
      botIsAdmin: Boolean(row.bot_is_admin),
      userIsAdmin: Boolean(row.user_is_admin),
      verificationStatus: row.verification_status || "verified",
      inviteSenderJid: row.invite_sender_jid || null,
      inviteExpiresAt: row.invite_expires_at || null,
      metadata,
      lastScannedAt: row.last_scanned_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  _expandOwnerClause(ownerJids = [], column = "owner_jid") {
    const raw = Array.isArray(ownerJids) ? ownerJids : [ownerJids];
    const set = new Set();
    for (const j of raw) {
      if (!j) continue;
      const norm = String(j).trim().toLowerCase();
      if (!norm) continue;
      set.add(norm);
      for (const eq of this.resolveEquivalentChatJids(norm)) {
        if (eq) set.add(eq);
      }
    }
    const list = [...set];
    if (list.length === 0) return null;
    return {
      sql: `lower(${column}) IN (${list.map(() => "?").join(",")})`,
      params: list
    };
  }

  upsertAnnouncerTarget({
    ownerJid,
    ownerLid = null,
    targetJid,
    targetType = "group",
    name,
    alias = undefined,
    isDefault = undefined,
    isAnnouncementOnly = false,
    botIsAdmin = false,
    userIsAdmin = false,
    verificationStatus = "verified",
    inviteSenderJid = null,
    inviteExpiresAt = null,
    metadata = null
  }) {
    const normOwner = String(ownerJid || "").trim().toLowerCase();
    const normTarget = String(targetJid || "").trim().toLowerCase();
    if (!normOwner || !normTarget) throw new Error("upsertAnnouncerTarget requires ownerJid and targetJid");
    const now = Date.now();
    const existing = this.db
      .prepare(`SELECT * FROM announcer_targets WHERE lower(owner_jid) = ? AND lower(target_jid) = ? LIMIT 1`)
      .get(normOwner, normTarget);

    const finalAlias = alias !== undefined ? (alias ? String(alias).trim() : null) : existing?.alias ?? null;
    const finalDefault =
      isDefault !== undefined ? (isDefault ? 1 : 0) : existing ? existing.is_default : 0;
    const finalMeta = metadata !== null ? JSON.stringify(metadata) : existing?.metadata_json ?? null;

    if (finalDefault === 1) {
      this.db
        .prepare(`UPDATE announcer_targets SET is_default = 0 WHERE lower(owner_jid) = ? AND lower(target_jid) != ?`)
        .run(normOwner, normTarget);
    }

    if (existing) {
      this.db
        .prepare(
          `UPDATE announcer_targets
           SET owner_lid = COALESCE(?, owner_lid),
               target_type = ?,
               name = ?,
               alias = ?,
               is_default = ?,
               is_announcement_only = ?,
               bot_is_admin = ?,
               user_is_admin = ?,
               verification_status = ?,
               invite_sender_jid = COALESCE(?, invite_sender_jid),
               invite_expires_at = COALESCE(?, invite_expires_at),
               metadata_json = ?,
               last_scanned_at = ?,
               updated_at = ?
           WHERE id = ?`
        )
        .run(
          ownerLid ? String(ownerLid).trim().toLowerCase() : null,
          targetType,
          String(name || existing.name || normTarget).trim(),
          finalAlias,
          finalDefault,
          isAnnouncementOnly ? 1 : 0,
          botIsAdmin ? 1 : 0,
          userIsAdmin ? 1 : 0,
          verificationStatus,
          inviteSenderJid ? String(inviteSenderJid).trim().toLowerCase() : null,
          inviteExpiresAt ? Number(inviteExpiresAt) : null,
          finalMeta,
          now,
          now,
          existing.id
        );
    } else {
      this.db
        .prepare(
          `INSERT INTO announcer_targets (
            owner_jid, owner_lid, target_jid, target_type, name, alias, is_default,
            is_announcement_only, bot_is_admin, user_is_admin, verification_status,
            invite_sender_jid, invite_expires_at, metadata_json, last_scanned_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          normOwner,
          ownerLid ? String(ownerLid).trim().toLowerCase() : null,
          normTarget,
          targetType,
          String(name || normTarget).trim(),
          finalAlias,
          finalDefault,
          isAnnouncementOnly ? 1 : 0,
          botIsAdmin ? 1 : 0,
          userIsAdmin ? 1 : 0,
          verificationStatus,
          inviteSenderJid ? String(inviteSenderJid).trim().toLowerCase() : null,
          inviteExpiresAt ? Number(inviteExpiresAt) : null,
          finalMeta,
          now,
          now,
          now
        );
    }

    return this.getAnnouncerTarget(normOwner, normTarget);
  }

  getAnnouncerTarget(ownerJids, targetJid) {
    const clause = this._expandOwnerClause(ownerJids, "owner_jid");
    const normTarget = String(targetJid || "").trim().toLowerCase();
    if (!clause || !normTarget) return null;
    const row = this.db
      .prepare(`SELECT * FROM announcer_targets WHERE ${clause.sql} AND lower(target_jid) = ? LIMIT 1`)
      .get(...clause.params, normTarget);
    return row ? this._formatAnnouncerTargetRow(row) : null;
  }

  listAnnouncerTargets(ownerJids, { includePending = true, includeRevoked = false } = {}) {
    const clause = this._expandOwnerClause(ownerJids, "owner_jid");
    if (!clause) return [];
    const conds = [clause.sql];
    if (!includeRevoked) conds.push(`verification_status != 'revoked'`);
    if (!includePending) conds.push(`verification_status = 'verified'`);
    const rows = this.db
      .prepare(
        `SELECT * FROM announcer_targets
         WHERE ${conds.join(" AND ")}
         ORDER BY is_default DESC, verification_status DESC, name ASC`
      )
      .all(...clause.params);
    return rows.map((r) => this._formatAnnouncerTargetRow(r));
  }

  updateAnnouncerTargetAliasDefault(ownerJids, targetJid, { alias = undefined, isDefault = undefined } = {}) {
    const existing = this.getAnnouncerTarget(ownerJids, targetJid);
    if (!existing) return null;
    const now = Date.now();
    if (isDefault === true) {
      const clause = this._expandOwnerClause(ownerJids, "owner_jid");
      if (clause) {
        this.db
          .prepare(`UPDATE announcer_targets SET is_default = 0 WHERE ${clause.sql}`)
          .run(...clause.params);
      }
    }
    const nextAlias = alias !== undefined ? (alias ? String(alias).trim() : null) : existing.alias;
    const nextDefault = isDefault !== undefined ? (isDefault ? 1 : 0) : existing.isDefault ? 1 : 0;
    this.db
      .prepare(`UPDATE announcer_targets SET alias = ?, is_default = ?, updated_at = ? WHERE id = ?`)
      .run(nextAlias, nextDefault, now, existing.id);
    return this.getAnnouncerTarget(existing.ownerJid, existing.targetJid);
  }

  setAnnouncerTargetVerification(targetJid, { verificationStatus, botIsAdmin = undefined, name = undefined }) {
    const normTarget = String(targetJid || "").trim().toLowerCase();
    if (!normTarget) return 0;
    const now = Date.now();
    const res = this.db
      .prepare(
        `UPDATE announcer_targets
         SET verification_status = ?,
             bot_is_admin = COALESCE(?, bot_is_admin),
             name = COALESCE(?, name),
             updated_at = ?
         WHERE lower(target_jid) = ?`
      )
      .run(
        verificationStatus,
        botIsAdmin === undefined ? null : botIsAdmin ? 1 : 0,
        name ? String(name).trim() : null,
        now,
        normTarget
      );
    return Number(res.changes || 0);
  }

  listPendingChannelTargets() {
    const rows = this.db
      .prepare(
        `SELECT * FROM announcer_targets
         WHERE target_type = 'channel' AND verification_status = 'pending_accept'
         ORDER BY updated_at DESC`
      )
      .all();
    return rows.map((r) => this._formatAnnouncerTargetRow(r));
  }

  markMissingGroupTargetsRevoked(ownerJids, presentGroupJids = []) {
    const clause = this._expandOwnerClause(ownerJids, "owner_jid");
    if (!clause) return 0;
    const presentSet = new Set(presentGroupJids.map((j) => String(j || "").trim().toLowerCase()).filter(Boolean));
    const rows = this.db
      .prepare(
        `SELECT id, target_jid FROM announcer_targets
         WHERE ${clause.sql} AND target_type IN ('group', 'community_announce')`
      )
      .all(...clause.params);
    const now = Date.now();
    let count = 0;
    const upd = this.db.prepare(
      `UPDATE announcer_targets SET user_is_admin = 0, verification_status = 'revoked', updated_at = ? WHERE id = ?`
    );
    for (const r of rows) {
      if (!presentSet.has(String(r.target_jid).toLowerCase())) {
        upd.run(now, r.id);
        count++;
      }
    }
    return count;
  }

  _formatAnnouncerJobRow(row) {
    const safeJson = (val, fallback) => {
      if (!val) return fallback;
      try {
        return JSON.parse(val);
      } catch {
        return fallback;
      }
    };
    return {
      id: row.id,
      creatorJid: row.creator_jid,
      creatorLid: row.creator_lid || null,
      creatorName: row.creator_name || null,
      title: row.title,
      status: row.status,
      setupSessionId: row.setup_session_id || null,
      triggerType: row.trigger_type,
      deliveryMode: row.delivery_mode || "mirror",
      targets: safeJson(row.targets_json, []),
      personaPrompt: row.persona_prompt || "",
      styleExamples: safeJson(row.style_examples_json, []),
      topicInstructions: row.topic_instructions || "",
      scheduleConfig: safeJson(row.schedule_config_json, null),
      watcherConfig: safeJson(row.watcher_config_json, null),
      quietHours: safeJson(row.quiet_hours_json, null),
      cooldownMinutes: Number(row.cooldown_minutes ?? 30),
      allowMedia: Boolean(row.allow_media),
      nextRunAt: row.next_run_at ?? null,
      lastRunAt: row.last_run_at ?? null,
      lastError: row.last_error || null,
      pendingQueue: safeJson(row.pending_queue_json, []),
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  _syncAnnouncerJobTargets(jobId, targets = []) {
    this.db.prepare(`DELETE FROM announcer_job_targets WHERE job_id = ?`).run(String(jobId));
    const ins = this.db.prepare(
      `INSERT OR REPLACE INTO announcer_job_targets(job_id, target_jid, persona_override) VALUES (?, ?, ?)`
    );
    for (const t of Array.isArray(targets) ? targets : []) {
      const tJid = String(t?.targetJid || t || "").trim().toLowerCase();
      if (!tJid) continue;
      ins.run(String(jobId), tJid, t?.personaOverride ? String(t.personaOverride) : null);
    }
  }

  saveAnnouncerJob(job) {
    const now = Date.now();
    const id = String(job.id);
    const existing = this.getAnnouncerJob(id);
    const targets = Array.isArray(job.targets) ? job.targets : [];
    const normCreator = String(job.creatorJid || existing?.creatorJid || "").trim().toLowerCase();
    const normLid = job.creatorLid
      ? String(job.creatorLid).trim().toLowerCase()
      : existing?.creatorLid || null;

    if (existing) {
      this.db
        .prepare(
          `UPDATE announcer_jobs
           SET title = ?,
               status = ?,
               setup_session_id = ?,
               trigger_type = ?,
               delivery_mode = ?,
               targets_json = ?,
               persona_prompt = ?,
               style_examples_json = ?,
               topic_instructions = ?,
               schedule_config_json = ?,
               watcher_config_json = ?,
               quiet_hours_json = ?,
               cooldown_minutes = ?,
               allow_media = ?,
               next_run_at = ?,
               last_error = ?,
               updated_at = ?
           WHERE id = ?`
        )
        .run(
          String(job.title || existing.title).trim(),
          job.status || existing.status,
          job.setupSessionId !== undefined ? job.setupSessionId : existing.setupSessionId,
          job.triggerType || existing.triggerType,
          job.deliveryMode || existing.deliveryMode || "mirror",
          JSON.stringify(targets),
          job.personaPrompt ?? existing.personaPrompt ?? "",
          JSON.stringify(Array.isArray(job.styleExamples) ? job.styleExamples : existing.styleExamples || []),
          job.topicInstructions ?? existing.topicInstructions ?? "",
          job.scheduleConfig !== undefined
            ? job.scheduleConfig
              ? JSON.stringify(job.scheduleConfig)
              : null
            : existing.scheduleConfig
            ? JSON.stringify(existing.scheduleConfig)
            : null,
          job.watcherConfig !== undefined
            ? job.watcherConfig
              ? JSON.stringify(job.watcherConfig)
              : null
            : existing.watcherConfig
            ? JSON.stringify(existing.watcherConfig)
            : null,
          job.quietHours !== undefined
            ? job.quietHours
              ? JSON.stringify(job.quietHours)
              : null
            : existing.quietHours
            ? JSON.stringify(existing.quietHours)
            : null,
          Number.isFinite(Number(job.cooldownMinutes)) ? Number(job.cooldownMinutes) : existing.cooldownMinutes,
          job.allowMedia !== undefined ? (job.allowMedia ? 1 : 0) : existing.allowMedia ? 1 : 0,
          job.nextRunAt !== undefined ? job.nextRunAt : existing.nextRunAt,
          job.lastError !== undefined ? job.lastError : existing.lastError,
          now,
          id
        );
    } else {
      this.db
        .prepare(
          `INSERT INTO announcer_jobs (
            id, creator_jid, creator_lid, creator_name, title, status, setup_session_id,
            trigger_type, delivery_mode, targets_json, persona_prompt, style_examples_json,
            topic_instructions, schedule_config_json, watcher_config_json, quiet_hours_json,
            cooldown_minutes, allow_media, next_run_at, last_run_at, last_error, pending_queue_json,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, '[]', ?, ?)`
        )
        .run(
          id,
          normCreator,
          normLid,
          job.creatorName || null,
          String(job.title || "Announcer Job").trim(),
          job.status || "draft",
          job.setupSessionId || null,
          job.triggerType || "scheduled",
          job.deliveryMode || "mirror",
          JSON.stringify(targets),
          job.personaPrompt || "",
          JSON.stringify(Array.isArray(job.styleExamples) ? job.styleExamples : []),
          job.topicInstructions || "",
          job.scheduleConfig ? JSON.stringify(job.scheduleConfig) : null,
          job.watcherConfig ? JSON.stringify(job.watcherConfig) : null,
          job.quietHours ? JSON.stringify(job.quietHours) : null,
          Number.isFinite(Number(job.cooldownMinutes)) ? Number(job.cooldownMinutes) : 30,
          job.allowMedia === false ? 0 : 1,
          job.nextRunAt ?? null,
          now,
          now
        );
    }

    this._syncAnnouncerJobTargets(id, targets);
    return this.getAnnouncerJob(id);
  }

  getAnnouncerJob(id) {
    if (!id) return null;
    const row = this.db.prepare(`SELECT * FROM announcer_jobs WHERE id = ? LIMIT 1`).get(String(id));
    return row ? this._formatAnnouncerJobRow(row) : null;
  }

  listAnnouncerJobsByCreator(creatorJids, { includeDraft = true } = {}) {
    const clause = this._expandOwnerClause(creatorJids, "creator_jid");
    if (!clause) return [];
    const statusSql = includeDraft ? "" : " AND status != 'draft'";
    const rows = this.db
      .prepare(`SELECT * FROM announcer_jobs WHERE ${clause.sql}${statusSql} ORDER BY updated_at DESC`)
      .all(...clause.params);
    return rows.map((r) => this._formatAnnouncerJobRow(r));
  }

  listAnnouncerJobsByTarget(targetJid, { statuses = ["active", "paused"] } = {}) {
    const normTarget = String(targetJid || "").trim().toLowerCase();
    if (!normTarget) return [];
    const statusList = Array.isArray(statuses) && statuses.length > 0 ? statuses : ["active"];
    const rows = this.db
      .prepare(
        `SELECT j.*
         FROM announcer_job_targets jt
         JOIN announcer_jobs j ON j.id = jt.job_id
         WHERE lower(jt.target_jid) = ? AND j.status IN (${statusList.map(() => "?").join(",")})
         ORDER BY j.updated_at DESC`
      )
      .all(normTarget, ...statusList);
    return rows.map((r) => this._formatAnnouncerJobRow(r));
  }

  listActiveAnnouncerJobs(triggerType = null) {
    if (triggerType) {
      return this.db
        .prepare(`SELECT * FROM announcer_jobs WHERE status = 'active' AND trigger_type = ? ORDER BY next_run_at ASC`)
        .all(String(triggerType))
        .map((r) => this._formatAnnouncerJobRow(r));
    }
    return this.db
      .prepare(`SELECT * FROM announcer_jobs WHERE status = 'active' ORDER BY next_run_at ASC`)
      .all()
      .map((r) => this._formatAnnouncerJobRow(r));
  }

  listDueAnnouncerJobs(nowMs = Date.now(), limit = 10) {
    return this.db
      .prepare(
        `SELECT * FROM announcer_jobs
         WHERE status = 'active'
           AND trigger_type IN ('scheduled', 'watcher')
           AND (next_run_at IS NULL OR next_run_at <= ?)
         ORDER BY COALESCE(next_run_at, 0) ASC
         LIMIT ?`
      )
      .all(Number(nowMs), Math.max(1, Number(limit) || 10))
      .map((r) => this._formatAnnouncerJobRow(r));
  }

  countActiveAnnouncerJobsByCreator(creatorJids, { includeDraft = false } = {}) {
    const clause = this._expandOwnerClause(creatorJids, "creator_jid");
    if (!clause) return 0;
    const statuses = includeDraft ? `('active', 'draft')` : `('active')`;
    const row = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM announcer_jobs WHERE ${clause.sql} AND status IN ${statuses}`)
      .get(...clause.params);
    return Number(row?.cnt || 0);
  }

  activateDraftAnnouncerJobs({ setupSessionId = null, creatorJids = null, computeNextRunFn = null } = {}) {
    let rows = [];
    if (setupSessionId) {
      rows = this.db
        .prepare(`SELECT * FROM announcer_jobs WHERE setup_session_id = ? AND status = 'draft'`)
        .all(String(setupSessionId));
    }
    if (rows.length === 0 && creatorJids) {
      const clause = this._expandOwnerClause(creatorJids, "creator_jid");
      if (clause) {
        rows = this.db
          .prepare(`SELECT * FROM announcer_jobs WHERE ${clause.sql} AND status = 'draft'`)
          .all(...clause.params);
      }
    }
    const now = Date.now();
    const activated = [];
    const upd = this.db.prepare(
      `UPDATE announcer_jobs SET status = 'active', next_run_at = ?, updated_at = ? WHERE id = ?`
    );
    for (const r of rows) {
      const formatted = this._formatAnnouncerJobRow(r);
      const nextRunAt =
        typeof computeNextRunFn === "function" ? computeNextRunFn(formatted, now) : formatted.nextRunAt ?? now;
      upd.run(nextRunAt, now, formatted.id);
      activated.push(this.getAnnouncerJob(formatted.id));
    }
    return activated;
  }

  setAnnouncerJobStatus(id, status, { lastError = undefined, nextRunAt = undefined } = {}) {
    const existing = this.getAnnouncerJob(id);
    if (!existing) return null;
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE announcer_jobs
         SET status = ?,
             last_error = ?,
             next_run_at = ?,
             updated_at = ?
         WHERE id = ?`
      )
      .run(
        String(status),
        lastError !== undefined ? lastError : existing.lastError,
        nextRunAt !== undefined ? nextRunAt : existing.nextRunAt,
        now,
        String(id)
      );
    return this.getAnnouncerJob(id);
  }

  updateAnnouncerJobRuntimeState(
    id,
    {
      nextRunAt = undefined,
      lastRunAt = undefined,
      lastError = undefined,
      watcherConfig = undefined,
      pendingQueue = undefined
    } = {}
  ) {
    const existing = this.getAnnouncerJob(id);
    if (!existing) return null;
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE announcer_jobs
         SET next_run_at = ?,
             last_run_at = ?,
             last_error = ?,
             watcher_config_json = ?,
             pending_queue_json = ?,
             updated_at = ?
         WHERE id = ?`
      )
      .run(
        nextRunAt !== undefined ? nextRunAt : existing.nextRunAt,
        lastRunAt !== undefined ? lastRunAt : existing.lastRunAt,
        lastError !== undefined ? lastError : existing.lastError,
        watcherConfig !== undefined
          ? watcherConfig
            ? JSON.stringify(watcherConfig)
            : null
          : existing.watcherConfig
          ? JSON.stringify(existing.watcherConfig)
          : null,
        pendingQueue !== undefined
          ? JSON.stringify(Array.isArray(pendingQueue) ? pendingQueue : [])
          : JSON.stringify(existing.pendingQueue || []),
        now,
        String(id)
      );
    return this.getAnnouncerJob(id);
  }

  deleteAnnouncerJob(id) {
    if (!id) return false;
    this.db.prepare(`DELETE FROM announcer_job_targets WHERE job_id = ?`).run(String(id));
    const res = this.db.prepare(`DELETE FROM announcer_jobs WHERE id = ?`).run(String(id));
    return Number(res.changes || 0) > 0;
  }

  recordAnnouncerHistory({
    jobId = null,
    targetJid,
    triggerType = "scheduled",
    sourceUrl = null,
    itemKey = null,
    title = null,
    summary = "",
    messageId = null,
    hasMedia = false,
    createdAt = Date.now()
  }) {
    if (!targetJid) throw new Error("recordAnnouncerHistory requires targetJid");
    const res = this.db
      .prepare(
        `INSERT INTO announcer_history (
          job_id, target_jid, trigger_type, source_url, item_key,
          title, summary, message_id, has_media, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        jobId ? String(jobId) : null,
        String(targetJid).trim().toLowerCase(),
        String(triggerType || "scheduled"),
        sourceUrl ? String(sourceUrl) : null,
        itemKey ? String(itemKey) : null,
        title ? String(title).slice(0, 240) : null,
        String(summary || "").slice(0, 1200),
        messageId ? String(messageId) : null,
        hasMedia ? 1 : 0,
        Number(createdAt) || Date.now()
      );
    return Number(res.lastInsertRowid);
  }

  hasAnnouncerHistoryItemKey({ jobId = null, targetJid = null, itemKey }) {
    if (!itemKey) return false;
    if (jobId) {
      const row = this.db
        .prepare(`SELECT 1 FROM announcer_history WHERE job_id = ? AND item_key = ? LIMIT 1`)
        .get(String(jobId), String(itemKey));
      if (row) return true;
    }
    if (targetJid) {
      const row = this.db
        .prepare(`SELECT 1 FROM announcer_history WHERE lower(target_jid) = ? AND item_key = ? LIMIT 1`)
        .get(String(targetJid).trim().toLowerCase(), String(itemKey));
      if (row) return true;
    }
    return false;
  }

  getRecentAnnouncerHistory(targetJid, { limit = 8, excludeBaseline = true } = {}) {
    const normTarget = String(targetJid || "").trim().toLowerCase();
    if (!normTarget) return [];
    const safeLimit = Math.max(1, Math.min(Number(limit) || 8, 30));
    const filterSql = excludeBaseline ? ` AND trigger_type != 'baseline'` : "";
    return this.db
      .prepare(
        `SELECT * FROM announcer_history
         WHERE lower(target_jid) = ?${filterSql}
         ORDER BY created_at DESC, id DESC
         LIMIT ?`
      )
      .all(normTarget, safeLimit)
      .map((r) => ({
        id: r.id,
        jobId: r.job_id,
        targetJid: r.target_jid,
        triggerType: r.trigger_type,
        sourceUrl: r.source_url,
        itemKey: r.item_key,
        title: r.title,
        summary: r.summary,
        messageId: r.message_id,
        hasMedia: Boolean(r.has_media),
        createdAt: r.created_at
      }));
  }

  getLastPublishTimestampForTarget(targetJid) {
    const normTarget = String(targetJid || "").trim().toLowerCase();
    if (!normTarget) return 0;
    const row = this.db
      .prepare(
        `SELECT MAX(created_at) AS last_ts
         FROM announcer_history
         WHERE lower(target_jid) = ? AND trigger_type != 'baseline'`
      )
      .get(normTarget);
    return Number(row?.last_ts || 0);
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
    const chats = this.db.prepare(`SELECT COUNT(*) AS c FROM chats`).get()?.c || 0;
    const activeMods =
      this.db.prepare(`SELECT COUNT(*) AS c FROM bot_roles WHERE role = 'mod' AND revoked_at IS NULL`).get()?.c || 0;
    const blockedUsers =
      this.db.prepare(`SELECT COUNT(*) AS c FROM blocked_users`).get()?.c || 0;
    const auditLogs =
      this.db.prepare(`SELECT COUNT(*) AS c FROM audit_logs`).get()?.c || 0;
    const pendingApprovals =
      this.db
        .prepare(`SELECT COUNT(*) AS c FROM approval_requests WHERE status = 'pending' AND expires_at > ?`)
        .get(Date.now())?.c || 0;
    const announcerTargets =
      this.db.prepare(`SELECT COUNT(*) AS c FROM announcer_targets WHERE verification_status != 'revoked'`).get()?.c || 0;
    const announcerActiveJobs =
      this.db.prepare(`SELECT COUNT(*) AS c FROM announcer_jobs WHERE status = 'active'`).get()?.c || 0;
    return {
      messages,
      activeSessions,
      expiredWaiting,
      overviews,
      trackedAgy,
      mutedChats,
      memories,
      pendingSchedules,
      chats,
      activeMods,
      blockedUsers,
      auditLogs,
      pendingApprovals,
      announcerTargets,
      announcerActiveJobs
    };
  }
}

export default BotDatabase;
