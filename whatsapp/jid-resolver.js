import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CACHE_FILE = path.join(ROOT_DIR, "logs", "lid-cache.json");

/**
 * Normalizes WhatsApp JIDs by removing device suffixes and standardizing domains.
 * e.g., '628123456:12@s.whatsapp.net' -> '628123456@s.whatsapp.net'
 *       '123456:0@lid' -> '123456@lid'
 */
export function normalizeJid(jid) {
  if (!jid || typeof jid !== "string") {
    return null;
  }
  const clean = jid.trim();
  if (!clean.includes("@")) {
    return null;
  }
  const [userPart, domain] = clean.split("@");
  if (!userPart || !domain) {
    return null;
  }
  const userId = userPart.split(":")[0];
  return `${userId}@${domain.toLowerCase()}`;
}

export function isLid(jid) {
  const norm = normalizeJid(jid);
  return norm ? norm.endsWith("@lid") : false;
}

export function isPn(jid) {
  const norm = normalizeJid(jid);
  return norm ? norm.endsWith("@s.whatsapp.net") : false;
}

export class JidResolver {
  constructor(options = {}) {
    this.ownerPns = new Set();
    this.ownerLids = new Set();
    this.botPns = new Set();
    this.botLids = new Set();

    this.lidToPn = new Map();
    this.pnToLid = new Map();

    this._saveTimeout = null;

    // Load initial seeds from parameters or environment
    this._loadSeeds(options);

    // Load persistent cache from logs/lid-cache.json
    this._loadCache();
  }

  _loadSeeds(options) {
    const ownerJids = options.ownerJids || process.env.OWNER_JIDS || "";
    const ownerLids = options.ownerLids || process.env.OWNER_LIDS || "";
    const botJids = options.botJids || process.env.BOT_JIDS || "";

    ownerJids
      .split(",")
      .map((j) => normalizeJid(j))
      .filter(Boolean)
      .forEach((j) => {
        if (isLid(j)) this.ownerLids.add(j);
        else this.ownerPns.add(j);
      });

    ownerLids
      .split(",")
      .map((j) => normalizeJid(j))
      .filter(Boolean)
      .forEach((j) => this.ownerLids.add(j));

    botJids
      .split(",")
      .map((j) => normalizeJid(j))
      .filter(Boolean)
      .forEach((j) => {
        if (isLid(j)) this.botLids.add(j);
        else this.botPns.add(j);
      });
  }

  _loadCache() {
    try {
      if (fs.existsSync(CACHE_FILE)) {
        const raw = fs.readFileSync(CACHE_FILE, "utf-8");
        const data = JSON.parse(raw);
        if (data && typeof data === "object") {
          for (const [lid, pn] of Object.entries(data.lidToPn || {})) {
            const normLid = normalizeJid(lid);
            const normPn = normalizeJid(pn);
            if (normLid && normPn) {
              this.lidToPn.set(normLid, normPn);
              this.pnToLid.set(normPn, normLid);
            }
          }
        }
      }
    } catch (err) {
      console.error("[JidResolver] Failed to load lid-cache.json:", err.message);
    }
  }

  _debouncedSave() {
    if (this._saveTimeout) {
      clearTimeout(this._saveTimeout);
    }
    this._saveTimeout = setTimeout(() => {
      try {
        const logsDir = path.dirname(CACHE_FILE);
        if (!fs.existsSync(logsDir)) {
          fs.mkdirSync(logsDir, { recursive: true });
        }
        const obj = {
          updatedAt: new Date().toISOString(),
          lidToPn: Object.fromEntries(this.lidToPn.entries())
        };
        fs.writeFileSync(CACHE_FILE, JSON.stringify(obj, null, 2), "utf-8");
      } catch (err) {
        console.error("[JidResolver] Failed to save lid-cache.json:", err.message);
      }
    }, 1500);
  }

  /**
   * Registers bot identity once Baileys socket is connected.
   */
  registerBotUser(userObj) {
    if (!userObj) return;
    const normId = normalizeJid(userObj.id);
    const normLid = normalizeJid(userObj.lid);

    if (normId) {
      if (isLid(normId)) this.botLids.add(normId);
      else this.botPns.add(normId);
    }
    if (normLid) {
      this.botLids.add(normLid);
    }
    if (normId && normLid) {
      this.learnPair(normId, normLid);
    }
  }

  /**
   * Learns and stores a bidirectional mapping between a PN and a LID.
   */
  learnPair(jidA, jidB) {
    const normA = normalizeJid(jidA);
    const normB = normalizeJid(jidB);
    if (!normA || !normB || normA === normB) {
      return false;
    }

    let pn = null;
    let lid = null;

    if (isPn(normA) && isLid(normB)) {
      pn = normA;
      lid = normB;
    } else if (isLid(normA) && isPn(normB)) {
      pn = normB;
      lid = normA;
    }

    if (pn && lid) {
      const existingLid = this.pnToLid.get(pn);
      const existingPn = this.lidToPn.get(lid);

      if (existingLid !== lid || existingPn !== pn) {
        this.lidToPn.set(lid, pn);
        this.pnToLid.set(pn, lid);

        // Propagate ownership if either side is an owner
        if (this.ownerPns.has(pn)) {
          this.ownerLids.add(lid);
        } else if (this.ownerLids.has(lid)) {
          this.ownerPns.add(pn);
        }

        // Propagate bot identity if either side is bot
        if (this.botPns.has(pn)) {
          this.botLids.add(lid);
        } else if (this.botLids.has(lid)) {
          this.botPns.add(pn);
        }

        this._debouncedSave();
        return true;
      }
    }
    return false;
  }

  /**
   * Inspects message metadata for dual-identity pairs.
   */
  learnFromMessage(msg) {
    if (!msg || typeof msg !== "object") return;
    const key = msg.key || {};

    // 1. Remote JID & Alt
    if (key.remoteJid && key.remoteJidAlt) {
      this.learnPair(key.remoteJid, key.remoteJidAlt);
    }

    // 2. Participant & Alt
    if (key.participant && key.participantAlt) {
      this.learnPair(key.participant, key.participantAlt);
    }

    // 3. Sender / Participant PN properties
    if (key.participant && key.senderPn) {
      this.learnPair(key.senderPn, key.participant);
    }
    if (key.participant && key.participantPn) {
      this.learnPair(key.participantPn, key.participant);
    }
    if (key.remoteJid && key.senderPn) {
      this.learnPair(key.senderPn, key.remoteJid);
    }
  }

  /**
   * Attaches listeners to Baileys socket for sync events.
   */
  attachSocketEvents(sock) {
    if (!sock?.ev) return;

    sock.ev.on("lid-mapping.update", (update) => {
      try {
        if (!update) return;
        const pairs = Array.isArray(update) ? update : [update];
        for (const item of pairs) {
          if (item?.pn && item?.lid) {
            this.learnPair(item.pn, item.lid);
          }
        }
      } catch (err) {
        console.error("[JidResolver] Error in lid-mapping.update:", err.message);
      }
    });

    sock.ev.on("contacts.upsert", (contacts) => {
      try {
        if (!Array.isArray(contacts)) return;
        for (const contact of contacts) {
          if (contact?.id && contact?.lid) {
            this.learnPair(contact.id, contact.lid);
          }
        }
      } catch (err) {
        console.error("[JidResolver] Error in contacts.upsert:", err.message);
      }
    });

    sock.ev.on("contacts.update", (updates) => {
      try {
        if (!Array.isArray(updates)) return;
        for (const update of updates) {
          if (update?.id && update?.lid) {
            this.learnPair(update.id, update.lid);
          }
        }
      } catch (err) {
        console.error("[JidResolver] Error in contacts.update:", err.message);
      }
    });
  }

  /**
   * Resolves a raw JID into normalized format with paired PN and LID.
   */
  async resolve(sock, rawJid) {
    const normalized = normalizeJid(rawJid);
    if (!normalized) {
      return { raw: rawJid, normalized: null, pn: null, lid: null };
    }

    let pn = null;
    let lid = null;

    if (isPn(normalized)) {
      pn = normalized;
      lid = this.pnToLid.get(normalized) || null;
      if (!lid && sock?.signalRepository?.lidMapping?.getLIDForPN) {
        try {
          const fetched = await sock.signalRepository.lidMapping.getLIDForPN(pn);
          if (fetched) {
            lid = normalizeJid(fetched);
            this.learnPair(pn, lid);
          }
        } catch {
          // Fallback ignored
        }
      }
    } else if (isLid(normalized)) {
      lid = normalized;
      pn = this.lidToPn.get(normalized) || null;
      if (!pn && sock?.signalRepository?.lidMapping?.getPNForLID) {
        try {
          const fetched = await sock.signalRepository.lidMapping.getPNForLID(lid);
          if (fetched) {
            pn = normalizeJid(fetched);
            this.learnPair(pn, lid);
          }
        } catch {
          // Fallback ignored
        }
      }
    }

    return {
      raw: rawJid,
      normalized,
      pn: pn || (isPn(normalized) ? normalized : null),
      lid: lid || (isLid(normalized) ? normalized : null)
    };
  }

  /**
   * Evaluates if a resolved JID entity belongs to an authenticated owner.
   */
  isOwner(resolved) {
    if (!resolved) return false;
    const { normalized, pn, lid } = resolved;
    if (pn && this.ownerPns.has(pn)) return true;
    if (lid && this.ownerLids.has(lid)) return true;
    if (normalized && (this.ownerPns.has(normalized) || this.ownerLids.has(normalized))) return true;
    return false;
  }

  /**
   * Evaluates if any of the mentioned JIDs match the bot's identity.
   */
  async isBotDirectlyMentioned(sock, mentionedJids, botMode = "self") {
    if (!Array.isArray(mentionedJids) || mentionedJids.length === 0) {
      return false;
    }

    for (const rawMention of mentionedJids) {
      const resolved = await this.resolve(sock, rawMention);
      const { normalized, pn, lid } = resolved;

      if (botMode === "self") {
        // In self mode, bot is owner
        if (
          (pn && this.ownerPns.has(pn)) ||
          (lid && this.ownerLids.has(lid)) ||
          (pn && this.botPns.has(pn)) ||
          (lid && this.botLids.has(lid)) ||
          (normalized && (this.ownerPns.has(normalized) || this.ownerLids.has(normalized)))
        ) {
          return true;
        }
      } else {
        // Dedicated mode
        if (
          (pn && this.botPns.has(pn)) ||
          (lid && this.botLids.has(lid)) ||
          (normalized && (this.botPns.has(normalized) || this.botLids.has(normalized)))
        ) {
          return true;
        }
      }
    }
    return false;
  }
}
