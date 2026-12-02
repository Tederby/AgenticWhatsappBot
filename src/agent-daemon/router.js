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
  "trigger"
]);

/**
 * Pure routing decision engine for incoming WhatsApp messages.
 * Evaluates built-in commands first, then access policies, then AI triggers (!agent/.ai//agent),
 * and finally reply-to-AI session continuation (including one-shot expired ❌ & owner-only locks).
 */
export function routeIncomingMessage(msg, { config, db }) {
  const text = (msg.text || "").trim();
  const isOwner = Boolean(msg.isOwner);
  const isGroup = Boolean(msg.isGroup);
  const chatJid = msg.chatJid;

  const parsed = parsePrefixedCommand(text, config.commandPrefixes);

  // 1. Built-in commands are ALWAYS evaluated before AI triggers
  //    Owner commands work even in muted chats so Owner can !unmute or inspect !status.
  if (parsed && BUILTIN_COMMANDS.has(parsed.command)) {
    const ownerOnlyCommands = new Set([
      "status",
      "sessions",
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
      "groupstatus"
    ]);
    if (ownerOnlyCommands.has(parsed.command) && !isOwner) {
      return { action: "ignore", reason: "owner_only_command" };
    }
    return {
      action: "command",
      command: parsed.command,
      args: parsed.args,
      prefix: parsed.prefix
    };
  }

  // 2. Access control checks (Open-by-default unless muted/blocked or whitelist mode enabled)
  if (!isOwner && db.isUserBlocked([msg.senderJid, msg.senderLid])) {
    return { action: "ignore", reason: "user_blocked" };
  }

  const chatSettings = db.getChatSettings(chatJid);
  if (chatSettings.muted) {
    return { action: "ignore", reason: "chat_muted" };
  }

  const accessMode = db.getSystemSetting("access_mode", "open");
  if (accessMode === "whitelist" && !chatSettings.allowed && !isOwner) {
    return { action: "ignore", reason: "not_whitelisted" };
  }

  // 3. Explicit AI trigger words (!agent, .agent, /agent, !ai, .ai, /ai, !admin, !eai/!eagent/!sadmin/!sudo)
  const aiWords = new Set(config.aiTriggerWords || ["agent", "ai"]);
  const adminWords = new Set(config.adminTriggerWords || ["admin"]);
  const sharedAdminWords = new Set(config.sharedAdminTriggerWords || ["eai", "eagent", "sadmin", "sudo"]);

  if (parsed && adminWords.has(parsed.command)) {
    if (!isOwner) {
      return { action: "reject_owner_only", reason: "admin_trigger_non_owner" };
    }
    return {
      action: "start_session",
      promptText: parsed.args,
      triggerType: "admin_prefix",
      isElevated: true,
      ownerOnly: true
    };
  }

  if (parsed && sharedAdminWords.has(parsed.command)) {
    if (!isOwner) {
      return { action: "reject_owner_only", reason: "shared_admin_trigger_non_owner" };
    }
    return {
      action: "start_session",
      promptText: parsed.args,
      triggerType: "shared_admin_prefix",
      isElevated: true,
      ownerOnly: false
    };
  }

  if (parsed && aiWords.has(parsed.command)) {
    let promptText = parsed.args;
    let requestedElevated = false;

    // Allow Owner to explicitly request elevated mode anywhere via `--elevated` flag
    const elevatedFlagMatch = promptText.match(/^--elevated(?:\s+([\s\S]*))?$/i);
    if (elevatedFlagMatch) {
      if (!isOwner) {
        return { action: "reject_owner_only", reason: "elevated_flag_non_owner" };
      }
      requestedElevated = true;
      promptText = (elevatedFlagMatch[1] || "").trim();
    }

    // All !agent/!ai sessions (both DM and Group) default to sandboxed.
    // Elevated privilege requires explicit !admin, !eai (shared), or --elevated by Owner.
    const isElevated = isOwner && requestedElevated;
    const ownerOnly = isElevated;

    return {
      action: "start_session",
      promptText,
      triggerType: "prefix",
      isElevated,
      ownerOnly
    };
  }

  // 4. Reply-to-AI continuation check (works for original user or other group members)
  if (msg.quoted?.id) {
    const boundSession = db.findSessionByBotMessageId(msg.quoted.id);
    if (boundSession) {
      if (boundSession.status === "active") {
        if (boundSession.ownerOnly && !isOwner) {
          return {
            action: "reject_owner_only",
            reason: "elevated_session_reply_by_non_owner",
            session: boundSession
          };
        }
        return {
          action: "continue_session",
          session: boundSession,
          promptText: text,
          triggerType: "reply"
        };
      }

      if (boundSession.status === "expired_unnotified") {
        // Atomically unbind ALL message listeners for this expired session so ❌ only fires ONCE!
        db.unbindSession(boundSession.sessionId);
        return {
          action: "expired_once",
          session: boundSession
        };
      }

      return { action: "ignore", reason: "session_already_unbound" };
    }
  }

  // 5. Optional mention trigger (disabled by default per user preference)
  if (config.allowMentionTrigger && msg.isBotMentioned) {
    return {
      action: "start_session",
      promptText: text,
      triggerType: "mention",
      isElevated: false,
      ownerOnly: false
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
      ownerOnly: false
    };
  }

  return { action: "ignore", reason: "no_trigger" };
}

export { escapeRegex };
export default routeIncomingMessage;
