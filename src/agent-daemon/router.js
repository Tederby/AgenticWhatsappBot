import {
  areEquivalentChats,
  isChatInModScope,
  resolveSenderRole
} from "../shared/rbac.js";

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Extracts a built-in command or AI trigger using configurable prefixes (e.g. '!', '.', '/')
 * with strict word boundaries so words like '!air' or '.agentic' never false-match.
 */
export function parsePrefixedCommand(text, prefixes = ["!", ".", "/"]) {
  if (!text || typeof text !== "string") return null;
  const trimmed = text.trim();
  if (!trimmed) return null;

  const sortedPrefixes = [...prefixes].sort((a, b) => b.length - a.length);
  const matchedPrefix = sortedPrefixes.find((p) => trimmed.startsWith(p));
  if (!matchedPrefix) return null;

  const rest = trimmed.slice(matchedPrefix.length);
  const match = rest.match(/^([a-zA-Z0-9_-]+)(?:(?:\s+)([\s\S]*))?$/);
  if (!match) return null;

  return {
    prefix: matchedPrefix,
    command: match[1].toLowerCase(),
    args: (match[2] || "").trim(),
    raw: trimmed
  };
}

const BUILTIN_COMMANDS = new Set([
  "help",
  "status",
  "sessions",
  "usage",
  "end",
  "cancel",
  "model",
  "ttl",
  "mute",
  "block",
  "unmute",
  "unblock",
  "blockuser",
  "unblockuser",
  "access",
  "flush",
  "memory",
  "groupstatus",
  "schedules",
  "trigger",
  "chats",
  "groups",
  "mod",
  "audit",
  "alerts",
  "gate",
  "announcer-save",
  "aktif",
  "vps",
  "monitor",
  "logs",
  "persona"
]);

const OWNER_ONLY_COMMANDS = new Set([
  "model",
  "ttl",
  "access",
  "flush",
  "mod",
  "alerts",
  "gate",
  "vps",
  "monitor",
  "logs"
]);

const MOD_OR_OWNER_COMMANDS = new Set([
  "status",
  "sessions",
  "usage",
  "mute",
  "block",
  "unmute",
  "unblock",
  "blockuser",
  "unblockuser",
  "groupstatus",
  "chats",
  "groups",
  "audit"
]);

/**
 * Pure routing decision engine for incoming WhatsApp messages (v2.2 RBAC).
 *
 * Security Invariants:
 * - Resolves verified Bot Role (`owner` | `mod` | `user`) from immutable .env + SQLite `bot_roles`.
 * - Owner bypasses `user_blocked`, `chat_muted`, and `whitelist` consistently (fixes MED-01).
 * - Non-owner/non-mod users who are blocked, in muted chats, or outside whitelist CANNOT trigger
 *   ANY built-in command (`!help`, `!memory`, `!schedules`, `!trigger`, etc.) (fixes MED-03).
 * - Mod Bot is granted `!eai`/`!eagent` (`sessionTier: "mod_shared"`, 100% locked out of bot kitchen)
 *   and daily moderation commands within their scope, but STRICTLY DENIED `!admin`, `!sadmin`, `!sudo`, `--elevated`.
 * - Reply-to-AI verifies `boundSession.chatJid` matches `msg.chatJid` (via LID<->PN equivalence)
 *   to prevent cross-chat session hijacking (fixes CRIT-03).
 */
export function routeIncomingMessage(msg, { config, db }) {
  const text = (msg.text || "").trim();
  const isGroup = Boolean(msg.isGroup);
  const chatJid = msg.chatJid;

  const roleInfo = resolveSenderRole(msg, { config, db });
  const isOwner = roleInfo.isOwner;
  const isMod = roleInfo.isMod;
  const actorRole = roleInfo.role;

  const parsed = parsePrefixedCommand(text, config.commandPrefixes);
  const chatSettings = db.getChatSettings(chatJid);
  const accessMode = db.getSystemSetting("access_mode", "open");

  const isBlocked = !isOwner && db.isUserBlocked([msg.senderJid, msg.senderLid]);
  const modCanControlThisChat =
    isMod && isChatInModScope(roleInfo, chatJid, { config, db }).ok;

  // 1. Privileged built-in commands (Owner always works even in muted/non-whitelisted chats;
  //    Mod works in muted chats within their scope so Mod can !unmute / inspect !status)
  if (parsed && BUILTIN_COMMANDS.has(parsed.command)) {
    if (OWNER_ONLY_COMMANDS.has(parsed.command)) {
      if (!isOwner) return { action: "ignore", reason: "owner_only_command" };
      return {
        action: "command",
        command: parsed.command,
        args: parsed.args,
        prefix: parsed.prefix,
        actorRole,
        roleInfo
      };
    }

    if (MOD_OR_OWNER_COMMANDS.has(parsed.command)) {
      if (!isOwner && !isMod) return { action: "ignore", reason: "mod_or_owner_only_command" };
      if (isBlocked) return { action: "ignore", reason: "user_blocked" };
      return {
        action: "command",
        command: parsed.command,
        args: parsed.args,
        prefix: parsed.prefix,
        actorRole,
        roleInfo
      };
    }

    // General built-in commands (`help`, `end`, `cancel`, `memory`, `schedules`, `trigger`)
    // MUST obey blocked/muted/whitelist checks for non-owner (except Mod in-scope)!
    if (isBlocked) {
      return { action: "ignore", reason: "user_blocked" };
    }
    if (chatSettings.muted && !isOwner && !modCanControlThisChat) {
      return { action: "ignore", reason: "chat_muted" };
    }
    if (accessMode === "whitelist" && !chatSettings.allowed && !isOwner && !modCanControlThisChat) {
      return { action: "ignore", reason: "not_whitelisted" };
    }

    return {
      action: "command",
      command: parsed.command,
      args: parsed.args,
      prefix: parsed.prefix,
      actorRole,
      roleInfo
    };
  }

  // 2. Access control checks for AI triggers & session replies
  if (isBlocked) {
    return { action: "ignore", reason: "user_blocked" };
  }

  // Owner consistently bypasses chat_muted (just like whitelist mode) so Owner can run !admin/!agent even in muted chats
  if (chatSettings.muted && !isOwner) {
    return { action: "ignore", reason: "chat_muted" };
  }

  if (accessMode === "whitelist" && !chatSettings.allowed && !isOwner) {
    return { action: "ignore", reason: "not_whitelisted" };
  }

  // 3. Explicit AI trigger words
  const aiWords = new Set(config.aiTriggerWords || ["agent", "ai"]);
  const adminWords = new Set(config.adminTriggerWords || ["admin"]);
  const sharedAdminWords = new Set(config.sharedAdminTriggerWords || ["eai", "eagent", "sadmin", "sudo"]);
  const modWords = new Set(config.modTriggerWords || ["eai", "eagent"]);
  const announcerSetupWords = new Set(config.announcerSetupTriggerWords || ["announcer"]);
  const announcerOnDemandWords = new Set(config.announcerOnDemandTriggerWords || ["announce"]);

  // 3.0 !announcer -> dedicated conversational setup session (announcer_setup tier, no TTL)
  if (parsed && announcerSetupWords.has(parsed.command)) {
    return {
      action: "start_session",
      promptText: parsed.args,
      triggerType: "announcer_setup",
      isElevated: false,
      ownerOnly: false,
      sessionTier: "announcer_setup",
      actorRole,
      roleInfo
    };
  }

  // 3.1 !announce -> ephemeral on-demand publisher
  if (parsed && announcerOnDemandWords.has(parsed.command)) {
    return {
      action: "announce_ondemand",
      promptText: parsed.args,
      prefix: parsed.prefix,
      actorRole,
      roleInfo
    };
  }

  // 3a. !admin -> strictly Owner-only (Mod Bot & regular Users DENIED 🔒)
  if (parsed && adminWords.has(parsed.command)) {
    if (!isOwner) {
      return { action: "reject_owner_only", reason: "admin_trigger_non_owner", actorRole };
    }
    return {
      action: "start_session",
      promptText: parsed.args,
      triggerType: "admin_prefix",
      isElevated: true,
      ownerOnly: true,
      sessionTier: "owner_admin",
      actorRole,
      roleInfo
    };
  }

  // 3b. !eai / !eagent / !sadmin / !sudo:
  //     - Owner -> `owner_shared` (full privilege for Owner turns; per-turn downgrade for non-owner turns!)
  //     - Mod Bot -> ONLY `modTriggerWords` (`!eai` / `!eagent`, NEVER `!sadmin` / `!sudo`!) -> `mod_shared` (100% locked out of bot kitchen!)
  //     - User -> rejected 🔒
  if (parsed && sharedAdminWords.has(parsed.command)) {
    if (isOwner) {
      return {
        action: "start_session",
        promptText: parsed.args,
        triggerType: "shared_admin_prefix",
        isElevated: true,
        ownerOnly: false,
        sessionTier: "owner_shared",
        actorRole,
        roleInfo
      };
    }
    if (isMod && modWords.has(parsed.command)) {
      const scopeCheck = isChatInModScope(roleInfo, chatJid, { config, db });
      if (!scopeCheck.ok) {
        return { action: "reject_owner_only", reason: "mod_out_of_scope", actorRole };
      }
      return {
        action: "start_session",
        promptText: parsed.args,
        triggerType: "mod_shared_prefix",
        isElevated: true,
        ownerOnly: false,
        sessionTier: "mod_shared",
        actorRole,
        roleInfo
      };
    }
    return { action: "reject_owner_only", reason: "shared_admin_trigger_non_owner", actorRole };
  }

  // 3c. !agent / !ai (default sandboxed; `--elevated` strictly Owner-only)
  if (parsed && aiWords.has(parsed.command)) {
    let promptText = parsed.args;
    let requestedElevated = false;

    const elevatedFlagMatch = promptText.match(/^--elevated(?:\s+([\s\S]*))?$/i);
    if (elevatedFlagMatch) {
      if (!isOwner) {
        return { action: "reject_owner_only", reason: "elevated_flag_non_owner", actorRole };
      }
      requestedElevated = true;
      promptText = (elevatedFlagMatch[1] || "").trim();
    }

    const isElevated = isOwner && requestedElevated;
    const ownerOnly = isElevated;
    const sessionTier = isElevated ? "owner_admin" : "sandboxed";

    return {
      action: "start_session",
      promptText,
      triggerType: "prefix",
      isElevated,
      ownerOnly,
      sessionTier,
      actorRole,
      roleInfo
    };
  }

  // 4. Reply-to-AI continuation check (enforces same-chat invariant to stop CRIT-03 cross-chat hijacking!)
  if (msg.quoted?.id) {
    const boundSession = db.findSessionByBotMessageId(msg.quoted.id);
    if (boundSession) {
      if (!areEquivalentChats(boundSession.chatJid, chatJid, db)) {
        return { action: "ignore", reason: "cross_chat_session_mismatch" };
      }
      if (boundSession.status === "active" || boundSession.status === "cold") {
        if (boundSession.ownerOnly && !isOwner) {
          return {
            action: "reject_owner_only",
            reason: "elevated_session_reply_by_non_owner",
            session: boundSession,
            actorRole
          };
        }
        return {
          action: "continue_session",
          session: boundSession,
          promptText: text,
          triggerType: "reply",
          actorRole,
          roleInfo
        };
      }

      if (boundSession.status === "expired_unnotified") {
        db.unbindSession(boundSession.sessionId);
        return {
          action: "expired_once",
          session: boundSession
        };
      }

      return { action: "ignore", reason: "session_already_unbound" };
    }
  }

  // 5. Optional mention trigger (disabled by default)
  if (config.allowMentionTrigger && msg.isBotMentioned) {
    return {
      action: "start_session",
      promptText: text,
      triggerType: "mention",
      isElevated: false,
      ownerOnly: false,
      sessionTier: "sandboxed",
      actorRole,
      roleInfo
    };
  }

  // 6. Optional direct DM for Owner in dedicated mode (disabled by default)
  if (
    config.allowOwnerDmDirect &&
    !isGroup &&
    isOwner &&
    msg.effectiveBotMode === "dedicated"
  ) {
    return {
      action: "start_session",
      promptText: text,
      triggerType: "owner_dm",
      isElevated: false,
      ownerOnly: false,
      sessionTier: "sandboxed",
      actorRole,
      roleInfo
    };
  }

  return { action: "ignore", reason: "no_trigger" };
}

export { escapeRegex };
export default routeIncomingMessage;
