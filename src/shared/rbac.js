/**
 * AgenticWhatsappBot v2.2 - Deterministic RBAC & Chat-Scope Policy Engine
 *
 * Hierarchy (Bot Role):
 *   - user  (0): Regular chat participant (sandboxed, locked to active chat)
 *   - mod   (1): Moderator Bot (daily ops & moderation within scope, !eai allowed as mod_shared,
 *                broad RO outside sandbox, 100% DENIED from bot kitchen & !admin & Owner private DM)
 *   - owner (2): Owner Bot (immutable root of trust from .env OWNER_JIDS/OWNER_LIDS)
 *
 * Session Tiers:
 *   - sandboxed    (0): Default !ai / !agent
 *   - mod_shared   (1): !eai / !eagent initiated by Mod Bot (no bot kitchen, write sandbox-only)
 *   - owner_shared (2): !eai / !eagent / !sadmin / !sudo initiated by Owner (dynamic per-turn downgrade!)
 *   - owner_admin  (2): !admin / !agent --elevated (ownerOnly: true)
 *
 * Effective Privilege Formula:
 *   effectiveTier = min(sessionTierLevel, turnSenderRoleLevel)
 */

export const ROLE_LEVEL = {
  user: 0,
  mod: 1,
  owner: 2
};

export const SESSION_TIER_LEVEL = {
  sandboxed: 0,
  announcer_setup: 0,
  announcer_runtime: 0,
  mod_shared: 1,
  owner_shared: 2,
  owner_admin: 2
};

export function normalizeRoleName(role) {
  const r = String(role || "user").trim().toLowerCase();
  if (r === "owner" || r === "mod" || r === "user") return r;
  return "user";
}

export function normalizeSessionTier(tier, { isElevated = false, ownerOnly = false } = {}) {
  const t = String(tier || "").trim().toLowerCase();
  if (
    t === "sandboxed" ||
    t === "announcer_setup" ||
    t === "announcer_runtime" ||
    t === "mod_shared" ||
    t === "owner_shared" ||
    t === "owner_admin"
  ) {
    return t;
  }
  if (!isElevated) return "sandboxed";
  return ownerOnly ? "owner_admin" : "owner_shared";
}

export function normalizeJidLower(raw) {
  if (!raw || typeof raw !== "string") return "";
  const clean = raw.trim();
  if (!clean.includes("@")) return "";
  const [userPart, domain] = clean.split("@");
  if (!userPart || !domain) return "";
  const bare = userPart.split(":")[0].trim().toLowerCase();
  if (!bare) return "";
  return `${bare}@${domain.toLowerCase()}`;
}

export function isValidWhatsAppJid(raw) {
  const norm = normalizeJidLower(raw);
  if (!norm) return false;
  return (
    norm.endsWith("@g.us") ||
    norm.endsWith("@s.whatsapp.net") ||
    norm.endsWith("@lid") ||
    norm.endsWith("@newsletter") ||
    norm.endsWith("@broadcast")
  );
}

/**
 * Expands a list of candidate JIDs using BotDatabase's persisted LID <-> PN table.
 */
export function expandEquivalentJids(jids = [], db = null) {
  const out = new Set();
  const list = Array.isArray(jids) ? jids : [jids];
  for (const item of list) {
    const norm = normalizeJidLower(item);
    if (!norm) continue;
    out.add(norm);
    if (db?.resolveEquivalentChatJids) {
      for (const eq of db.resolveEquivalentChatJids(norm)) {
        if (eq) out.add(String(eq).toLowerCase());
      }
    }
  }
  return out;
}

/**
 * Checks whether a chatJid corresponds to an Owner's private DM (PN or equivalent LID).
 * Mod Bots are strictly prevented from reading, messaging, muting, or discovering Owner's private DM.
 */
export function isOwnerPrivateDm(chatJid, { config = null, db = null } = {}) {
  const norm = normalizeJidLower(chatJid);
  if (!norm || norm.endsWith("@g.us")) return false;
  const ownerSeeds = [
    ...(config?.ownerJids || []),
    ...(config?.ownerLids || [])
  ];
  if (ownerSeeds.length === 0) return false;
  const ownerSet = expandEquivalentJids(ownerSeeds, db);
  const chatSet = expandEquivalentJids([norm], db);
  for (const c of chatSet) {
    if (ownerSet.has(c)) return true;
  }
  return false;
}

/**
 * Returns the set of all known Owner private DM JIDs (PN + equivalent LIDs) for query exclusion.
 */
export function getOwnerPrivateDmJids({ config = null, db = null } = {}) {
  const ownerSeeds = [
    ...(config?.ownerJids || []),
    ...(config?.ownerLids || [])
  ];
  return [...expandEquivalentJids(ownerSeeds, db)].filter((j) => !j.endsWith("@g.us"));
}

/**
 * Resolves the verified Bot Role for an incoming message or sender metadata.
 * Priority:
 *  1. Owner (.env OWNER_JIDS / OWNER_LIDS or msg.isOwner === true) -> immutable root of trust
 *  2. Mod Bot (SQLite bot_roles active row or .env MOD_JIDS / MOD_LIDS)
 *  3. Regular User
 */
export function resolveSenderRole(sender, { config = null, db = null } = {}) {
  if (!sender || typeof sender !== "object") {
    return {
      role: "user",
      isOwner: false,
      isMod: false,
      scopeType: "none",
      allowedChats: [],
      modRecord: null
    };
  }

  const candidateJids = [...expandEquivalentJids([sender.senderJid, sender.senderLid], db)];

  // 1. Immutable Owner check
  let isOwner = Boolean(sender.isOwner);
  if (!isOwner && config) {
    const ownerSet = expandEquivalentJids(
      [...(config.ownerJids || []), ...(config.ownerLids || [])],
      db
    );
    if (candidateJids.some((id) => ownerSet.has(id))) {
      isOwner = true;
    }
  }

  if (isOwner) {
    return {
      role: "owner",
      isOwner: true,
      isMod: false,
      scopeType: "global",
      allowedChats: [],
      modRecord: null
    };
  }

  // 2. Mod Bot check (DB first so scope overrides work, then .env seed fallback)
  let modRecord = null;
  if (db?.getActiveBotRoleByJids && candidateJids.length > 0) {
    modRecord = db.getActiveBotRoleByJids(candidateJids);
  }

  if (modRecord && modRecord.role === "mod") {
    return {
      role: "mod",
      isOwner: false,
      isMod: true,
      scopeType: modRecord.scopeType === "chats" ? "chats" : "global",
      allowedChats: Array.isArray(modRecord.allowedChats) ? modRecord.allowedChats : [],
      modRecord
    };
  }

  if (config) {
    const modSeedSet = expandEquivalentJids(
      [...(config.modJids || []), ...(config.modLids || [])],
      db
    );
    if (candidateJids.some((id) => modSeedSet.has(id))) {
      return {
        role: "mod",
        isOwner: false,
        isMod: true,
        scopeType: "global",
        allowedChats: [],
        modRecord: null
      };
    }
  }

  // 3. Explicit role hint from caller if pre-resolved (e.g. unit tests)
  if (sender.botRole === "mod" || sender.isMod === true) {
    const scope = sender.modScope || {};
    return {
      role: "mod",
      isOwner: false,
      isMod: true,
      scopeType: scope.scopeType === "chats" ? "chats" : "global",
      allowedChats: Array.isArray(scope.allowedChats) ? scope.allowedChats : [],
      modRecord: null
    };
  }

  return {
    role: "user",
    isOwner: false,
    isMod: false,
    scopeType: "none",
    allowedChats: [],
    modRecord: null
  };
}

/**
 * Computes effective execution tier for a single turn:
 * effectiveTier = min(sessionTier, turnRole).
 * Guarantees non-owner turns in Owner's !eai session ALWAYS downgrade to sandboxed (or mod).
 */
export function computeEffectiveTier(sessionTier, turnRole) {
  const sTier = normalizeSessionTier(sessionTier);
  if (sTier === "announcer_setup") return "announcer_setup";
  if (sTier === "announcer_runtime") return "announcer_runtime";
  const tRole = normalizeRoleName(turnRole);
  const sLvl = SESSION_TIER_LEVEL[sTier] ?? 0;
  const tLvl = ROLE_LEVEL[tRole] ?? 0;
  const eff = Math.min(sLvl, tLvl);
  if (eff >= 2) return "owner";
  if (eff === 1) return "mod";
  return "sandboxed";
}

/**
 * Checks if two chat JIDs are equivalent (handling exact match + DM LID <-> PN mapping).
 */
export function areEquivalentChats(chatA, chatB, db = null) {
  const normA = normalizeJidLower(chatA);
  const normB = normalizeJidLower(chatB);
  if (!normA || !normB) return false;
  if (normA === normB) return true;
  if (!db?.resolveEquivalentChatJids) return false;
  const setA = db.resolveEquivalentChatJids(normA);
  return setA.has(normB);
}

/**
 * Checks whether a Mod Bot is allowed to target/monitor a specific chatJid.
 * - Owner's private DM is ALWAYS forbidden for Mod Bot.
 * - If scopeType === 'global', all other chats/groups are permitted.
 * - If scopeType === 'chats', targetChatJid must be in allowedChats (or match equivalent JID).
 */
export function isChatInModScope(modInfo, targetChatJid, { config = null, db = null } = {}) {
  const normTarget = normalizeJidLower(targetChatJid);
  if (!normTarget) return { ok: false, reason: "Target chat JID tidak valid." };

  if (isOwnerPrivateDm(normTarget, { config, db })) {
    return {
      ok: false,
      reason: "Security Violation: Mod Bot tidak diizinkan mengakses atau mengelola DM pribadi Owner Bot."
    };
  }

  const scopeType = modInfo?.scopeType || "global";
  if (scopeType === "global") {
    return { ok: true };
  }

  const allowedList = Array.isArray(modInfo?.allowedChats) ? modInfo.allowedChats : [];
  for (const allowed of allowedList) {
    if (areEquivalentChats(allowed, normTarget, db)) {
      return { ok: true };
    }
  }

  return {
    ok: false,
    reason: `Security Violation: Chat '${targetChatJid}' berada di luar scope Mod Bot.`
  };
}

/**
 * Unified chat-access check used by BridgeServer & Built-in Commands.
 */
export function canAccessTargetChat({
  effectiveTier,
  sessionChatJid,
  targetChatJid,
  modScope = null,
  config = null,
  db = null
}) {
  const normTarget = normalizeJidLower(targetChatJid);
  if (!normTarget) {
    return { ok: false, reason: "Missing or invalid target chat JID." };
  }

  if (effectiveTier === "owner") {
    return { ok: true };
  }

  if (effectiveTier === "mod") {
    // Mod can always operate on their own active chat (unless somehow Owner private DM, which is already guarded)
    if (sessionChatJid && areEquivalentChats(sessionChatJid, normTarget, db)) {
      if (isOwnerPrivateDm(normTarget, { config, db })) {
        return {
          ok: false,
          reason: "Security Violation: Mod Bot tidak diizinkan mengakses DM pribadi Owner Bot."
        };
      }
      return { ok: true };
    }
    return isChatInModScope(modScope || { scopeType: "global", allowedChats: [] }, normTarget, {
      config,
      db
    });
  }

  // Sandboxed (user) -> strictly locked to sessionChatJid
  if (!sessionChatJid) {
    return { ok: false, reason: "Forbidden: Sandboxed session missing chat scope" };
  }
  if (!areEquivalentChats(sessionChatJid, normTarget, db)) {
    return {
      ok: false,
      reason: `Security Violation: Sandboxed session is strictly locked to chat '${sessionChatJid}'.`
    };
  }
  return { ok: true };
}

/**
 * Extracts an optional explicit `--chat <jid>` (or `-c <jid>`) flag from built-in command args.
 * Prevents typos like `!mute berisik` from corrupting chat_settings with invalid chat_jids.
 */
export function extractChatFlag(rawArgs = "") {
  const text = String(rawArgs || "").trim();
  if (!text) return { targetChatJid: null, restArgs: "", invalidChatArg: null };

  // Match `--chat <val>` or `-c <val>` anywhere at start or end
  const flagMatch = text.match(/(?:^|\s)(?:--chat|-c)\s+(\S+)(?=\s|$)/i);
  if (flagMatch) {
    const candidate = flagMatch[1].trim();
    const rest = (text.slice(0, flagMatch.index) + " " + text.slice(flagMatch.index + flagMatch[0].length))
      .replace(/\s+/g, " ")
      .trim();
    if (!isValidWhatsAppJid(candidate)) {
      return { targetChatJid: null, restArgs: rest, invalidChatArg: candidate };
    }
    return {
      targetChatJid: normalizeJidLower(candidate),
      restArgs: rest,
      invalidChatArg: null
    };
  }

  return { targetChatJid: null, restArgs: text, invalidChatArg: null };
}

/**
 * Resolves a raw target argument for commands that accept an optional direct JID or `--chat <jid>`
 * (e.g. `!mute`, `!unmute`, `!access allow <jid>`).
 * Returns `{ targetChatJid, invalidArg, isExplicit }`.
 */
export function resolveExplicitOrCurrentChat(rawArgs, currentChatJid) {
  const { targetChatJid, restArgs, invalidChatArg } = extractChatFlag(rawArgs);
  if (invalidChatArg) {
    return { targetChatJid: null, invalidArg: invalidChatArg, isExplicit: true, restArgs };
  }
  if (targetChatJid) {
    return { targetChatJid, invalidArg: null, isExplicit: true, restArgs };
  }
  const trimmed = String(restArgs || "").trim();
  if (!trimmed) {
    return {
      targetChatJid: normalizeJidLower(currentChatJid) || currentChatJid,
      invalidArg: null,
      isExplicit: false,
      restArgs: ""
    };
  }
  if (isValidWhatsAppJid(trimmed)) {
    return {
      targetChatJid: normalizeJidLower(trimmed),
      invalidArg: null,
      isExplicit: true,
      restArgs: ""
    };
  }
  return {
    targetChatJid: null,
    invalidArg: trimmed,
    isExplicit: true,
    restArgs: trimmed
  };
}

export default {
  ROLE_LEVEL,
  SESSION_TIER_LEVEL,
  normalizeRoleName,
  normalizeSessionTier,
  normalizeJidLower,
  isValidWhatsAppJid,
  expandEquivalentJids,
  isOwnerPrivateDm,
  getOwnerPrivateDmJids,
  resolveSenderRole,
  computeEffectiveTier,
  areEquivalentChats,
  isChatInModScope,
  canAccessTargetChat,
  extractChatFlag,
  resolveExplicitOrCurrentChat
};
