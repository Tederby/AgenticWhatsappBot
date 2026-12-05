import {
  extractChatFlag,
  isChatInModScope,
  resolveSenderRole
} from "../shared/rbac.js";

export const DEFAULT_WELCOME_TEMPLATE = "Selamat datang {mention} di *{group}*! 👋";
export const DEFAULT_GOODBYE_TEMPLATE = "Sampai jumpa {mention}, semoga sukses selalu! 👋";

function stripDeviceFromJid(jid) {
  const raw = String(jid || "").trim();
  if (!raw) return "";
  const atIdx = raw.indexOf("@");
  if (atIdx < 0) return raw;
  const userPart = raw.slice(0, atIdx).split(":")[0];
  const domain = raw.slice(atIdx + 1).toLowerCase();
  return userPart && domain ? `${userPart}@${domain}` : raw;
}

function normalizeParticipantJid(participant) {
  if (!participant) return "";
  if (typeof participant === "string") return stripDeviceFromJid(participant);
  return stripDeviceFromJid(participant.jid || participant.pn || participant.lid || "");
}

function jidBareNumber(jid) {
  const raw = String(jid || "").trim();
  if (!raw) return "";
  const atIdx = raw.indexOf("@");
  const userPart = atIdx >= 0 ? raw.slice(0, atIdx) : raw;
  const colonIdx = userPart.indexOf(":");
  return colonIdx >= 0 ? userPart.slice(0, colonIdx) : userPart;
}

/**
 * Renders a group trigger template with {mention}/{user}, {group}, and {action} placeholders.
 * Returns the rendered text and the deduplicated JID list for WhatsApp mentions.
 */
export function renderGroupTriggerMessage({
  template,
  groupName = "grup ini",
  participants = [],
  action = "add"
}) {
  const mentions = [];
  const seen = new Set();
  const seenBare = new Set();
  const mentionTokens = [];

  for (const p of participants) {
    const jid = normalizeParticipantJid(p);
    if (!jid || seen.has(jid)) continue;
    const bare = jidBareNumber(jid);
    if (bare && seenBare.has(bare)) continue;
    seen.add(jid);
    if (bare) seenBare.add(bare);
    mentions.push(jid);
    if (bare) mentionTokens.push(`@${bare}`);
  }

  const mentionStr = mentionTokens.join(" ");
  const actionLabel = action === "add" ? "masuk" : action === "remove" ? "keluar" : String(action);
  const safeGroupName = groupName || "grup ini";

  const text = String(template || "")
    .replace(/\{(mention|user)\}/gi, () => mentionStr)
    .replace(/\{group\}/gi, () => safeGroupName)
    .replace(/\{action\}/gi, () => actionLabel)
    .replace(/[ \t]{2,}/g, " ")
    .trim();

  return { text, mentions };
}

function isBotParticipant(participant, botIdentities = []) {
  const botBare = new Set(botIdentities.map((id) => jidBareNumber(id).toLowerCase()).filter(Boolean));
  if (botBare.size === 0) return false;
  const candidates =
    typeof participant === "string"
      ? [participant]
      : [participant?.jid, participant?.pn, participant?.lid];
  return candidates.some((c) => botBare.has(jidBareNumber(c).toLowerCase()));
}

/**
 * Dispatches static welcome/goodbye messages on group-participants.update events.
 */
export async function handleGroupParticipantsUpdate(
  event,
  { db, gatewayCall, getBotIdentities = () => [], logger = console }
) {
  const groupJid = event?.groupJid;
  const action = event?.action;
  if (!groupJid || (action !== "add" && action !== "remove")) return { dispatched: false, reason: "unsupported_action" };

  const chatSettings = db.getChatSettings(groupJid);
  if (chatSettings.muted) return { dispatched: false, reason: "chat_muted" };

  const trigger = db.getGroupTrigger(groupJid);
  if (!trigger) return { dispatched: false, reason: "not_configured" };

  const isWelcome = action === "add";
  const enabled = isWelcome ? trigger.welcomeEnabled : trigger.goodbyeEnabled;
  if (!enabled) return { dispatched: false, reason: "disabled" };

  const botIds = getBotIdentities();
  const rawParticipants = Array.isArray(event?.participants) ? event.participants : [];
  const participants = rawParticipants.filter((p) => !isBotParticipant(p, botIds));

  if (participants.length === 0) {
    return { dispatched: false, reason: "no_eligible_participants" };
  }

  const template =
    (isWelcome ? trigger.welcomeTemplate : trigger.goodbyeTemplate) ||
    (isWelcome ? DEFAULT_WELCOME_TEMPLATE : DEFAULT_GOODBYE_TEMPLATE);

  let groupName = "grup ini";
  if (/\{group\}/i.test(template)) {
    try {
      const info = await gatewayCall("group_info", { groupJid });
      const subject = info?.data?.subject || info?.subject;
      if (subject) groupName = subject;
    } catch {
      // Fallback to default groupName if metadata fetch fails
    }
  }

  const { text, mentions } = renderGroupTriggerMessage({
    template,
    groupName,
    participants,
    action
  });

  if (!text) return { dispatched: false, reason: "empty_text" };

  try {
    await gatewayCall("send_message", {
      to: groupJid,
      text,
      mentions
    });
    return { dispatched: true, action, groupJid, mentions };
  } catch (err) {
    logger.warn({ err, groupJid, action }, "[group-triggers] Failed sending trigger message");
    return { dispatched: false, reason: "send_failed", error: err?.message };
  }
}

async function isSenderGroupAdmin(msg, targetGroupJid, gatewayCall) {
  if (msg.isOwner) return true;
  try {
    const roleRes = await gatewayCall("group_roles", {
      groupJid: targetGroupJid,
      senderJid: msg.senderJid,
      senderLid: msg.senderLid,
      forceRefresh: true
    });
    if (roleRes?.data && typeof roleRes.data.senderIsGroupAdmin === "boolean") {
      return roleRes.data.senderIsGroupAdmin;
    }
  } catch {
    // Fallback to group_info lookup below
  }

  try {
    const info = await gatewayCall("group_info", { groupJid: targetGroupJid });
    const senderBare = new Set(
      [msg.senderJid, msg.senderLid].map((j) => jidBareNumber(j).toLowerCase()).filter(Boolean)
    );
    const participants = Array.isArray(info?.data?.participants)
      ? info.data.participants
      : Array.isArray(info?.participants)
      ? info.participants
      : [];
    return participants.some((p) => {
      const pBare = [p.id, p.jid, p.pn, p.phoneNumber, p.lid]
        .map((j) => jidBareNumber(j).toLowerCase())
        .filter(Boolean);
      const matches = pBare.some((b) => senderBare.has(b));
      const isAdmin = Boolean(p.isAdmin || p.isSuperAdmin || p.admin === "admin" || p.admin === "superadmin");
      return matches && isAdmin;
    });
  } catch {
    return false;
  }
}

function formatTriggerStatus(trigger, prefix) {
  const wStatus = trigger?.welcomeEnabled ? "✅ Aktif" : "⚪ Nonaktif";
  const gStatus = trigger?.goodbyeEnabled ? "✅ Aktif" : "⚪ Nonaktif";
  const wTpl = trigger?.welcomeTemplate || DEFAULT_WELCOME_TEMPLATE;
  const gTpl = trigger?.goodbyeTemplate || DEFAULT_GOODBYE_TEMPLATE;

  return [
    `*🔔 Trigger Member Grup (Opsi A — Template)*`,
    `• *Masuk (Welcome):* ${wStatus}`,
    `  _"${wTpl}"_`,
    `• *Keluar (Goodbye):* ${gStatus}`,
    `  _"${gTpl}"_`,
    ``,
    `*Cara atur:*`,
    `• \`${prefix}trigger welcome <teks>\` — Set pesan masuk & aktifkan`,
    `• \`${prefix}trigger goodbye <teks>\` — Set pesan keluar & aktifkan`,
    `• \`${prefix}trigger welcome on|off\` / \`goodbye on|off\``,
    `• \`${prefix}trigger reset\` — Matikan & hapus pengaturan`,
    `_Placeholder: \`{mention}\` (tag member), \`{group}\` (nama grup)_`
  ].join("\n");
}

/**
 * Handles !trigger / .trigger / /trigger built-in command in groups,
 * OR cross-group from DM via `--chat <groupJid>` for Owner Bot / Mod Bot (within scope).
 */
export async function handleTriggerCommand({ args, prefix, msg, db, config = null, gatewayCall, reply }) {
  const roleInfo = resolveSenderRole(msg, { config, db });
  if (!roleInfo.isOwner && db?.isUserBlocked?.([msg.senderJid, msg.senderLid])) {
    return;
  }

  const { targetChatJid, restArgs, invalidChatArg } = extractChatFlag(args);
  if (invalidChatArg) {
    await reply(`ℹ️ Format \`--chat\` tidak valid: \`${invalidChatArg}\`. Gunakan JID grup \`<id>@g.us\`.`);
    return;
  }

  let effectiveGroupJid = msg.isGroup ? msg.chatJid : null;
  if (targetChatJid) {
    if (!roleInfo.isOwner && !roleInfo.isMod) {
      await reply(`🔒 Pengelolaan trigger lintas-grup hanya diizinkan untuk Mod Bot atau Owner Bot.`);
      return;
    }
    if (!targetChatJid.endsWith("@g.us")) {
      await reply(`ℹ️ Target \`--chat\` untuk trigger harus berupa JID grup (\`@g.us\`).`);
      return;
    }
    if (roleInfo.isMod) {
      const sc = isChatInModScope(roleInfo, targetChatJid, { config, db });
      if (!sc.ok) {
        await reply(`🔒 ${sc.reason}`);
        return;
      }
    }
    effectiveGroupJid = targetChatJid;
  }

  if (!effectiveGroupJid) {
    await reply(
      `ℹ️ Perintah \`${prefix}trigger\` hanya bisa digunakan di dalam grup${
        roleInfo.isOwner || roleInfo.isMod
          ? `, atau dari DM dengan \`${prefix}trigger --chat <groupJid> <subcommand>\``
          : ""
      }.`
    );
    return;
  }

  const allowed =
    roleInfo.isOwner ||
    (roleInfo.isMod && isChatInModScope(roleInfo, effectiveGroupJid, { config, db }).ok) ||
    (await isSenderGroupAdmin(msg, effectiveGroupJid, gatewayCall));

  if (!allowed) {
    await reply(`🔒 Hanya Admin Grup, Mod Bot, atau Owner Bot yang dapat mengatur trigger grup.`);
    return;
  }

  const targetNote =
    effectiveGroupJid !== msg.chatJid ? `\n_(Target grup: \`${effectiveGroupJid}\`)_` : "";

  const trimmed = String(restArgs || "").trim();
  if (!trimmed || trimmed.toLowerCase() === "status") {
    const current = db.getGroupTrigger(effectiveGroupJid);
    await reply(formatTriggerStatus(current, prefix) + targetNote);
    return;
  }

  const match = trimmed.match(/^(\S+)(?:\s+([\s\S]+))?$/);
  const sub = (match?.[1] || "").toLowerCase();
  const rest = (match?.[2] || "").trim();

  if (sub === "reset" || sub === "clear") {
    db.deleteGroupTrigger(effectiveGroupJid);
    db.recordAuditLog?.({
      actorJid: msg.senderJid,
      actorName: msg.senderName,
      actorRole: roleInfo.role,
      sourceChatJid: msg.chatJid,
      targetChatJid: effectiveGroupJid,
      channel: "command",
      action: "trigger_reset",
      outcome: "allowed"
    });
    await reply(`🧹 Trigger masuk/keluar grup telah direset dan dinonaktifkan.${targetNote}`);
    return;
  }

  if (sub === "welcome" || sub === "join" || sub === "masuk") {
    if (!rest) {
      await reply(`ℹ️ Contoh: \`${prefix}trigger welcome Selamat datang {mention} di {group}!\` atau \`${prefix}trigger welcome on|off\``);
      return;
    }
    const lowerRest = rest.toLowerCase();
    if (lowerRest === "on") {
      const updated = db.setGroupTrigger(effectiveGroupJid, {
        welcomeEnabled: true,
        updatedBy: msg.senderJid
      });
      const tpl = updated.welcomeTemplate || DEFAULT_WELCOME_TEMPLATE;
      await reply(`✅ Trigger *masuk* diaktifkan.\nTemplate: _"${tpl}"_${targetNote}`);
      return;
    }
    if (lowerRest === "off") {
      db.setGroupTrigger(effectiveGroupJid, {
        welcomeEnabled: false,
        updatedBy: msg.senderJid
      });
      await reply(`🔕 Trigger *masuk* dinonaktifkan.${targetNote}`);
      return;
    }
    db.setGroupTrigger(effectiveGroupJid, {
      welcomeEnabled: true,
      welcomeTemplate: rest,
      updatedBy: msg.senderJid
    });
    await reply(`✅ Trigger *masuk* disimpan & diaktifkan:\n_"${rest}"_${targetNote}`);
    return;
  }

  if (sub === "goodbye" || sub === "leave" || sub === "keluar") {
    if (!rest) {
      await reply(`ℹ️ Contoh: \`${prefix}trigger goodbye Dadah {mention}!\` atau \`${prefix}trigger goodbye on|off\``);
      return;
    }
    const lowerRest = rest.toLowerCase();
    if (lowerRest === "on") {
      const updated = db.setGroupTrigger(effectiveGroupJid, {
        goodbyeEnabled: true,
        updatedBy: msg.senderJid
      });
      const tpl = updated.goodbyeTemplate || DEFAULT_GOODBYE_TEMPLATE;
      await reply(`✅ Trigger *keluar* diaktifkan.\nTemplate: _"${tpl}"_${targetNote}`);
      return;
    }
    if (lowerRest === "off") {
      db.setGroupTrigger(effectiveGroupJid, {
        goodbyeEnabled: false,
        updatedBy: msg.senderJid
      });
      await reply(`🔕 Trigger *keluar* dinonaktifkan.${targetNote}`);
      return;
    }
    db.setGroupTrigger(effectiveGroupJid, {
      goodbyeEnabled: true,
      goodbyeTemplate: rest,
      updatedBy: msg.senderJid
    });
    await reply(`✅ Trigger *keluar* disimpan & diaktifkan:\n_"${rest}"_${targetNote}`);
    return;
  }

  await reply(formatTriggerStatus(db.getGroupTrigger(effectiveGroupJid), prefix) + targetNote);
}
