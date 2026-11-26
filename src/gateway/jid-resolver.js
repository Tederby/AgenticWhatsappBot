import fs from "node:fs";

/**
 * Normalizes WhatsApp JIDs by removing device suffixes and standardizing domains.
 * e.g., '628123456:12@s.whatsapp.net' -> '628123456@s.whatsapp.net'
 */
export function normalizeJid(jid) {
  if (!jid || typeof jid !== "string") return null;
  const clean = jid.trim();
  if (!clean.includes("@")) return null;
  const [userPart, domain] = clean.split("@");
  if (!userPart || !domain) return null;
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

/**
 * Extracts raw phone digits from a PN JID or raw phone string.
 */
export function extractDigits(input) {
  if (!input || typeof input !== "string") return "";
  const beforeAt = input.includes("@") ? input.split("@")[0] : input;
  const beforeColon = beforeAt.split(":")[0];
  return beforeColon.replace(/\D/g, "");
}

/**
 * Resolves JID <-> LID bidirectional identities backed by BotDatabase (SQLite),
 * and computes adaptive bot_mode ('self' vs 'dedicated') at runtime.
 */
export class JidResolver {
  constructor({ db = null, ownerJids = [], ownerLids = [], botJids = [], legacyCachePath = null } = {}) {
    this.db = db;
    this.ownerPns = new Set();
    this.ownerLids = new Set();
    this.botPns = new Set();
    this.botLids = new Set();

    this.lidToPn = new Map();
    this.pnToLid = new Map();

    this._loadSeeds({ ownerJids, ownerLids, botJids });
    this._loadFromStorage(legacyCachePath);
  }

  _loadSeeds({ ownerJids, ownerLids, botJids }) {
    for (const raw of ownerJids || []) {
      const norm = normalizeJid(raw);
      if (!norm) continue;
      if (isLid(norm)) this.ownerLids.add(norm);
      else this.ownerPns.add(norm);
    }
    for (const raw of ownerLids || []) {
      const norm = normalizeJid(raw);
      if (norm) this.ownerLids.add(norm);
    }
    for (const raw of botJids || []) {
      const norm = normalizeJid(raw);
      if (!norm) continue;
      if (isLid(norm)) this.botLids.add(norm);
      else this.botPns.add(norm);
    }
  }

  _loadFromStorage(legacyCachePath) {
    let loaded = 0;
    if (this.db) {
      try {
        for (const row of this.db.getAllLidPairs()) {
          const lid = normalizeJid(row.lid);
          const pn = normalizeJid(row.pn);
          if (lid && pn) {
            this.lidToPn.set(lid, pn);
            this.pnToLid.set(pn, lid);
            this._propagateRoles(pn, lid);
            loaded++;
          }
        }
      } catch {}
    }

    // One-time seed import from legacy logs/lid-cache.json if SQLite map is empty
    if (loaded === 0 && legacyCachePath && fs.existsSync(legacyCachePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(legacyCachePath, "utf-8"));
        for (const [lid, pn] of Object.entries(parsed?.lidToPn || {})) {
          this.learnPair(pn, lid);
        }
      } catch {}
    }
  }

  _propagateRoles(pn, lid) {
    if (this.ownerPns.has(pn)) this.ownerLids.add(lid);
    else if (this.ownerLids.has(lid)) this.ownerPns.add(pn);

    if (this.botPns.has(pn)) this.botLids.add(lid);
    else if (this.botLids.has(lid)) this.botPns.add(pn);
  }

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
   * Adaptively determines 'self' vs 'dedicated' mode:
   * - If configuredMode is 'self' or 'dedicated', returns it directly.
   * - If configuredMode is 'auto', checks whether the connected bot account matches any owner PN or LID.
   */
  resolveAdaptiveBotMode(configuredMode = "auto", userObj = null) {
    const mode = String(configuredMode || "auto").toLowerCase();
    if (mode === "self" || mode === "dedicated") {
      return mode;
    }

    if (userObj) {
      this.registerBotUser(userObj);
    }

    const candidateIds = new Set();
    if (userObj?.id) {
      const n = normalizeJid(userObj.id);
      if (n) candidateIds.add(n);
    }
    if (userObj?.lid) {
      const n = normalizeJid(userObj.lid);
      if (n) candidateIds.add(n);
    }
    for (const pn of this.botPns) candidateIds.add(pn);
    for (const lid of this.botLids) candidateIds.add(lid);

    // Expand via known mappings
    for (const id of [...candidateIds]) {
      const mappedPn = this.lidToPn.get(id);
      const mappedLid = this.pnToLid.get(id);
      if (mappedPn) candidateIds.add(mappedPn);
      if (mappedLid) candidateIds.add(mappedLid);
    }

    for (const id of candidateIds) {
      if (this.ownerPns.has(id) || this.ownerLids.has(id)) {
        return "self";
      }
    }

    return "dedicated";
  }

  learnPair(jidA, jidB) {
    const normA = normalizeJid(jidA);
    const normB = normalizeJid(jidB);
    if (!normA || !normB || normA === normB) return false;

    let pn = null;
    let lid = null;
    if (isPn(normA) && isLid(normB)) {
      pn = normA;
      lid = normB;
    } else if (isLid(normA) && isPn(normB)) {
      pn = normB;
      lid = normA;
    }
    if (!pn || !lid) return false;

    const changed = this.pnToLid.get(pn) !== lid || this.lidToPn.get(lid) !== pn;
    if (changed) {
      this.lidToPn.set(lid, pn);
      this.pnToLid.set(pn, lid);
      this._propagateRoles(pn, lid);
      if (this.db) {
        try {
          this.db.upsertLidPair(lid, pn);
        } catch {}
      }
      return true;
    }
    return false;
  }

  learnFromMessage(msg) {
    if (!msg || typeof msg !== "object") return;
    const key = msg.key || {};
    if (key.remoteJid && key.remoteJidAlt) this.learnPair(key.remoteJid, key.remoteJidAlt);
    if (key.participant && key.participantAlt) this.learnPair(key.participant, key.participantAlt);
    if (key.participant && key.senderPn) this.learnPair(key.senderPn, key.participant);
    if (key.participant && key.participantPn) this.learnPair(key.participantPn, key.participant);
    if (key.remoteJid && key.senderPn) this.learnPair(key.senderPn, key.remoteJid);
  }

  attachSocketEvents(sock) {
    if (!sock?.ev) return;

    sock.ev.on("lid-mapping.update", (update) => {
      if (!update) return;
      const pairs = Array.isArray(update) ? update : [update];
      for (const item of pairs) {
        if (item?.pn && item?.lid) this.learnPair(item.pn, item.lid);
      }
    });

    const handleContacts = (contacts) => {
      if (!Array.isArray(contacts)) return;
      for (const c of contacts) {
        if (c?.id && c?.lid) this.learnPair(c.id, c.lid);
      }
    };
    sock.ev.on("contacts.upsert", handleContacts);
    sock.ev.on("contacts.update", handleContacts);
  }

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
        } catch {}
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
        } catch {}
      }
    }

    return {
      raw: rawJid,
      normalized,
      pn: pn || (isPn(normalized) ? normalized : null),
      lid: lid || (isLid(normalized) ? normalized : null)
    };
  }

  isOwner(resolved) {
    if (!resolved) return false;
    const { normalized, pn, lid } = resolved;
    if (pn && this.ownerPns.has(pn)) return true;
    if (lid && this.ownerLids.has(lid)) return true;
    if (normalized && (this.ownerPns.has(normalized) || this.ownerLids.has(normalized))) return true;
    return false;
  }

  async isBotDirectlyMentioned(sock, mentionedJids, effectiveBotMode = "dedicated") {
    if (!Array.isArray(mentionedJids) || mentionedJids.length === 0) return false;
    for (const rawMention of mentionedJids) {
      const resolved = await this.resolve(sock, rawMention);
      const { normalized, pn, lid } = resolved;

      const isBot =
        (pn && this.botPns.has(pn)) ||
        (lid && this.botLids.has(lid)) ||
        (normalized && (this.botPns.has(normalized) || this.botLids.has(normalized)));

      if (isBot) return true;
      if (effectiveBotMode === "self" && this.isOwner(resolved)) return true;
    }
    return false;
  }
}

export default JidResolver;
