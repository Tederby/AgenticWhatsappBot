import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BufferJSON, initAuthCreds, proto } from "@whiskeysockets/baileys";

const LEGACY_CATEGORIES = [
  "sender-key-memory",
  "app-state-sync-version",
  "app-state-sync-key",
  "account-settings",
  "lid-mapping",
  "device-list",
  "sender-key",
  "pre-key",
  "session",
  "tctoken"
];

export const DEFAULT_MAX_SESSION_CHAINS = 64;
export const DEFAULT_KEEP_SESSION_CHAINS = 32;

function toBase64Key(val) {
  if (!val) return null;
  if (typeof val === "string") return val;
  if (Buffer.isBuffer(val)) return val.toString("base64");
  if (val instanceof Uint8Array) return Buffer.from(val).toString("base64");
  if (typeof val === "object" && val.type === "Buffer" && Array.isArray(val.data)) {
    return Buffer.from(val.data).toString("base64");
  }
  return null;
}

/**
 * Prunes obsolete historical receiving chains from libsignal SessionRecord objects.
 * libsignal never evicts old DH ratchet chains from `_chains`, causing active
 * self/companion sessions to bloat to 10,000+ chains (>1 MB JSON) and trigger OOM.
 * Always preserves the active sending chain, last remote ephemeral receiving chain,
 * any sending chain (chainType === 1), and the most recent `keepChains` entries.
 */
export function pruneSessionRecordChains(
  value,
  maxChains = DEFAULT_MAX_SESSION_CHAINS,
  keepChains = DEFAULT_KEEP_SESSION_CHAINS
) {
  if (!value || typeof value !== "object" || !value._sessions || typeof value._sessions !== "object") {
    return { value, pruned: 0 };
  }

  let totalPruned = 0;
  let clonedSessions = null;

  for (const [sessionKey, sessionEntry] of Object.entries(value._sessions)) {
    const chains = sessionEntry?._chains;
    if (!chains || typeof chains !== "object") continue;

    const chainKeys = Object.keys(chains);
    if (chainKeys.length <= maxChains) continue;

    const protectedKeys = new Set();
    const sendKey = toBase64Key(sessionEntry?.currentRatchet?.ephemeralKeyPair?.pubKey);
    const recvKey = toBase64Key(sessionEntry?.currentRatchet?.lastRemoteEphemeralKey);
    if (sendKey && Object.prototype.hasOwnProperty.call(chains, sendKey)) {
      protectedKeys.add(sendKey);
    }
    if (recvKey && Object.prototype.hasOwnProperty.call(chains, recvKey)) {
      protectedKeys.add(recvKey);
    }

    for (const k of chainKeys) {
      if (chains[k]?.chainType === 1) {
        protectedKeys.add(k);
      }
    }

    const recentSlice = chainKeys.slice(-Math.max(1, keepChains));
    for (const k of recentSlice) {
      protectedKeys.add(k);
    }

    if (protectedKeys.size >= chainKeys.length) continue;

    const prunedChains = {};
    for (const k of chainKeys) {
      if (protectedKeys.has(k)) {
        prunedChains[k] = chains[k];
      }
    }

    totalPruned += chainKeys.length - Object.keys(prunedChains).length;
    if (!clonedSessions) {
      clonedSessions = { ...value._sessions };
    }
    clonedSessions[sessionKey] = { ...sessionEntry, _chains: prunedChains };
  }

  if (!clonedSessions) {
    return { value, pruned: 0 };
  }

  return {
    value: { ...value, _sessions: clonedSessions },
    pruned: totalPruned
  };
}

function fixLegacyFileName(name) {
  return String(name || "").replace(/\//g, "__").replace(/:/g, "-");
}

function openAuthDb(dbPath) {
  if (dbPath !== ":memory:") {
    const dir = path.dirname(dbPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS auth_creds (
      id TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS auth_keys (
      category TEXT NOT NULL,
      key_id TEXT NOT NULL,
      value TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (category, key_id)
    );
  `);
  return db;
}

/**
 * SQLite-backed Baileys v7 AuthenticationState using Node 24 native `node:sqlite`.
 * Replaces thousands of loose JSON files in auth_info/ with a single transactional DB.
 */
export async function useSqliteAuthState(dbPath) {
  const db = openAuthDb(dbPath);

  const readCreds = () => {
    const row = db.prepare(`SELECT value FROM auth_creds WHERE id = 'creds' LIMIT 1`).get();
    if (!row) return null;
    return JSON.parse(row.value, BufferJSON.reviver);
  };

  const writeCreds = (credsObj) => {
    const serialized = JSON.stringify(credsObj, BufferJSON.replacer);
    db.prepare(
      `INSERT INTO auth_creds(id, value, updated_at) VALUES ('creds', ?, ?)
       ON CONFLICT(id) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    ).run(serialized, Date.now());
  };

  const selectKeyStmt = db.prepare(
    `SELECT value FROM auth_keys WHERE category = ? AND key_id = ? LIMIT 1`
  );
  const upsertKeyStmt = db.prepare(
    `INSERT INTO auth_keys(category, key_id, value, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(category, key_id) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  );
  const deleteKeyStmt = db.prepare(`DELETE FROM auth_keys WHERE category = ? AND key_id = ?`);

  const creds = readCreds() || initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data = {};
          for (const id of ids) {
            let row = selectKeyStmt.get(type, id);
            // Fallback for keys imported from legacy multi-file store whose colons became dashes
            if (!row) {
              const legacyId = fixLegacyFileName(id);
              if (legacyId !== id) {
                row = selectKeyStmt.get(type, legacyId);
              }
            }
            if (row) {
              let value = JSON.parse(row.value, BufferJSON.reviver);
              if (type === "app-state-sync-key" && value) {
                value = proto.Message.AppStateSyncKeyData.fromObject(value);
              } else if (type === "session" && value) {
                const res = pruneSessionRecordChains(value);
                value = res.value;
              }
              data[id] = value;
            } else {
              data[id] = null;
            }
          }
          return data;
        },
        set: async (data) => {
          const now = Date.now();
          db.exec("BEGIN");
          try {
            for (const category of Object.keys(data)) {
              const entries = data[category];
              for (const id of Object.keys(entries)) {
                let value = entries[id];
                if (value) {
                  if (category === "session") {
                    value = pruneSessionRecordChains(value).value;
                  }
                  upsertKeyStmt.run(category, id, JSON.stringify(value, BufferJSON.replacer), now);
                } else {
                  deleteKeyStmt.run(category, id);
                  const legacyId = fixLegacyFileName(id);
                  if (legacyId !== id) deleteKeyStmt.run(category, legacyId);
                }
              }
            }
            db.exec("COMMIT");
          } catch (err) {
            try {
              db.exec("ROLLBACK");
            } catch {}
            throw err;
          }
        }
      }
    },
    saveCreds: async () => {
      writeCreds(creds);
    },
    close: () => {
      try {
        db.close();
      } catch {}
    }
  };
}

/**
 * One-time non-destructive migration from legacy multi-file `auth_info/` into `data/wa-auth.db`.
 * Only runs when `wa-auth.db` does not yet contain `creds`.
 */
export function importFromMultiFileAuth(legacyDir, dbPath) {
  const credsPath = path.join(legacyDir, "creds.json");
  if (!fs.existsSync(credsPath)) {
    return { imported: false, keysImported: 0 };
  }

  const db = openAuthDb(dbPath);
  try {
    const existing = db.prepare(`SELECT 1 AS hit FROM auth_creds WHERE id = 'creds' LIMIT 1`).get();
    if (existing) {
      return { imported: false, keysImported: 0 };
    }

    const credsRaw = fs.readFileSync(credsPath, "utf-8");
    // Validate JSON parses cleanly before committing
    JSON.parse(credsRaw, BufferJSON.reviver);

    const now = Date.now();
    const upsertKeyStmt = db.prepare(
      `INSERT OR REPLACE INTO auth_keys(category, key_id, value, updated_at) VALUES (?, ?, ?, ?)`
    );

    let keysImported = 0;
    db.exec("BEGIN");
    try {
      db.prepare(`INSERT OR REPLACE INTO auth_creds(id, value, updated_at) VALUES ('creds', ?, ?)`).run(
        credsRaw,
        now
      );

      const files = fs.readdirSync(legacyDir);
      for (const file of files) {
        if (file === "creds.json" || !file.endsWith(".json")) continue;
        const matchedCategory = LEGACY_CATEGORIES.find((cat) => file.startsWith(`${cat}-`));
        if (!matchedCategory) continue;

        const keyId = file.slice(matchedCategory.length + 1, -5);
        if (!keyId) continue;

        try {
          const raw = fs.readFileSync(path.join(legacyDir, file), "utf-8");
          upsertKeyStmt.run(matchedCategory, keyId, raw, now);
          keysImported++;
        } catch {}
      }
      db.exec("COMMIT");
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {}
      throw err;
    }

    return { imported: true, keysImported };
  } finally {
    try {
      db.close();
    } catch {}
  }
}

/**
 * Scans `auth_keys` for bloated `session` rows and prunes obsolete ratchet chains in-place.
 */
export function pruneBloatedSessionsInDb(
  dbPath,
  { maxChains = DEFAULT_MAX_SESSION_CHAINS, keepChains = DEFAULT_KEEP_SESSION_CHAINS } = {}
) {
  if (!dbPath || (dbPath !== ":memory:" && !fs.existsSync(dbPath))) {
    return { scanned: 0, updated: 0, chainsPruned: 0, bytesSaved: 0 };
  }

  const db = openAuthDb(dbPath);
  try {
    const rows = db
      .prepare(`SELECT key_id, value FROM auth_keys WHERE category = 'session'`)
      .all();
    const updateStmt = db.prepare(
      `UPDATE auth_keys SET value = ?, updated_at = ? WHERE category = 'session' AND key_id = ?`
    );

    let updated = 0;
    let chainsPruned = 0;
    let bytesSaved = 0;
    const now = Date.now();

    db.exec("BEGIN");
    try {
      for (const row of rows) {
        let parsed;
        try {
          parsed = JSON.parse(row.value);
        } catch {
          continue;
        }
        const { value: prunedVal, pruned } = pruneSessionRecordChains(parsed, maxChains, keepChains);
        if (pruned > 0) {
          const serialized = JSON.stringify(prunedVal);
          updateStmt.run(serialized, now, row.key_id);
          updated++;
          chainsPruned += pruned;
          bytesSaved += Math.max(0, row.value.length - serialized.length);
        }
      }
      db.exec("COMMIT");
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {}
      throw err;
    }

    return { scanned: rows.length, updated, chainsPruned, bytesSaved };
  } finally {
    try {
      db.close();
    } catch {}
  }
}

/**
 * Overwrites / wipes the SQLite auth store cleanly for fast `npm run relogin`.
 */
export function wipeSqliteAuthStore(dbPath) {
  const targets = [dbPath, `${dbPath}-wal`, `${dbPath}-shm`];
  let removed = 0;
  for (const file of targets) {
    if (fs.existsSync(file)) {
      fs.unlinkSync(file);
      removed++;
    }
  }
  return removed;
}
