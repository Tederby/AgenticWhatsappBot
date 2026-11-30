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

async function isSenderGroupAdmin(msg, gatewayCall) {
  if (msg.isOwner) return true;
  try {
    const roleRes = await gatewayCall("group_roles", {
      groupJid: msg.chatJid,
      senderJid: msg.senderJid,
      senderLid: msg.senderLid
    });
    if (roleRes?.data && typeof roleRes.data.senderIsGroupAdmin === "boolean") {
      return roleRes.data.senderIsGroupAdmin;
    }
  } catch {
    // Fallback to group_info lookup below
  }

  try {
    const info = await gatewayCall("group_info", { groupJid: msg.chatJid });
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
 * Handles !trigger / .trigger / /trigger built-in command in groups.
 */
export async function handleTriggerCommand({ args, prefix, msg, db, gatewayCall, reply }) {
  if (!msg.isOwner && db?.isUserBlocked?.([msg.senderJid, msg.senderLid])) {
    return;
  }
  if (!msg.isGroup) {
    await reply(`ℹ️ Perintah \`${prefix}trigger\` hanya bisa digunakan di dalam grup.`);
    return;
  }

  const allowed = await isSenderGroupAdmin(msg, gatewayCall);
  if (!allowed) {
    await reply(`🔒 Hanya Admin Grup atau Owner Bot yang dapat mengatur trigger grup.`);
    return;
  }

  const trimmed = String(args || "").trim();
  if (!trimmed || trimmed.toLowerCase() === "status") {
    const current = db.getGroupTrigger(msg.chatJid);
    await reply(formatTriggerStatus(current, prefix));
    return;
  }

  const match = trimmed.match(/^(\S+)(?:\s+([\s\S]+))?$/);
  const sub = (match?.[1] || "").toLowerCase();
  const rest = (match?.[2] || "").trim();

  if (sub === "reset" || sub === "clear") {
    db.deleteGroupTrigger(msg.chatJid);
    await reply(`🧹 Trigger masuk/keluar grup ini telah direset dan dinonaktifkan.`);
    return;
  }

  if (sub === "welcome" || sub === "join" || sub === "masuk") {
    if (!rest) {
      await reply(`ℹ️ Contoh: \`${prefix}trigger welcome Selamat datang {mention} di {group}!\` atau \`${prefix}trigger welcome on|off\``);
      return;
    }
    const lowerRest = rest.toLowerCase();
    if (lowerRest === "on") {
      const updated = db.setGroupTrigger(msg.chatJid, {
        welcomeEnabled: true,
        updatedBy: msg.senderJid
      });
      const tpl = updated.welcomeTemplate || DEFAULT_WELCOME_TEMPLATE;
      await reply(`✅ Trigger *masuk* diaktifkan.\nTemplate: _"${tpl}"_`);
      return;
    }
    if (lowerRest === "off") {
      db.setGroupTrigger(msg.chatJid, {
        welcomeEnabled: false,
        updatedBy: msg.senderJid
      });
      await reply(`🔕 Trigger *masuk* dinonaktifkan.`);
      return;
    }
    db.setGroupTrigger(msg.chatJid, {
      welcomeEnabled: true,
      welcomeTemplate: rest,
      updatedBy: msg.senderJid
    });
    await reply(`✅ Trigger *masuk* disimpan & diaktifkan:\n_"${rest}"_`);
    return;
  }

  if (sub === "goodbye" || sub === "leave" || sub === "keluar") {
    if (!rest) {
      await reply(`ℹ️ Contoh: \`${prefix}trigger goodbye Dadah {mention}!\` atau \`${prefix}trigger goodbye on|off\``);
      return;
    }
    const lowerRest = rest.toLowerCase();
    if (lowerRest === "on") {
      const updated = db.setGroupTrigger(msg.chatJid, {
        goodbyeEnabled: true,
        updatedBy: msg.senderJid
      });
      const tpl = updated.goodbyeTemplate || DEFAULT_GOODBYE_TEMPLATE;
      await reply(`✅ Trigger *keluar* diaktifkan.\nTemplate: _"${tpl}"_`);
      return;
    }
    if (lowerRest === "off") {
      db.setGroupTrigger(msg.chatJid, {
        goodbyeEnabled: false,
        updatedBy: msg.senderJid
      });
      await reply(`🔕 Trigger *keluar* dinonaktifkan.`);
      return;
    }
    db.setGroupTrigger(msg.chatJid, {
      goodbyeEnabled: true,
      goodbyeTemplate: rest,
      updatedBy: msg.senderJid
    });
    await reply(`✅ Trigger *keluar* disimpan & diaktifkan:\n_"${rest}"_`);
    return;
  }

  await reply(formatTriggerStatus(db.getGroupTrigger(msg.chatJid), prefix));
}
