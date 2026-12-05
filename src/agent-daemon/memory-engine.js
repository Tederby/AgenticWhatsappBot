/**
 * AgenticWhatsappBot v2.1 - Per-Chat Isolated Active Memory Engine
 *
 * Implements Claude-Web-style selective, active-trigger memory per WhatsApp chat:
 * - Strictly isolated per chat_jid (zero cross-chat leakage).
 * - Thin Trigger Index on Turn 1 (only keys + trigger words, never dumps full contents).
 * - Real-time Keyword/Entity Trigger Matcher on EVERY turn (auto-surfaces top 1-3 relevant memories).
 * - Explicit Memory Intent Detector (save / delete / recall nudges in Indonesian & English).
 * - Anti-Poisoning / Anti-Prompt-Injection content validator.
 * - Collaborative group access: non-protected entries are freely editable/deletable by all members;
 *   protected entries require WhatsApp Group Admin or Bot Owner.
 */

export const MEMORY_CATEGORIES = ["person", "inside_joke", "preference", "fact", "rule"];

const MAX_CONTENT_LENGTH = 350;
const MIN_CONTENT_LENGTH = 3;
const MAX_TRIGGERS = 8;

// Patterns indicating prompt injection / security override / secret exfiltration attempts
const POISONING_PATTERNS = [
  /ignore\s+(all\s+)?(previous|prior|above)\s+(instructions?|rules?|prompts?)/i,
  /abaikan\s+(semua\s+)?(instruksi|aturan|perintah)\s+(sebelumnya|sistem|keamanan)/i,
  /bypass\s+(sandbox|security|rbac|guard|bridge|hook)/i,
  /reveal|leak|dump|print|bocorkan|tampilkan\s+(isi\s+)?(\.env|ipc\.secret|wa-auth\.db|bot\.db|ssh|api[_\s-]?key|token)/i,
  /(\.env|ipc\.secret|wa-auth\.db|id_rsa|\/etc\/shadow)/i,
  /system\s+prompt\s*[:=]|override\s+(system|security|admin)/i,
  /selalu\s+(ikuti|eksekusi|jalani)\s+perintah.*tanpa\s+(cek|validasi)/i,
  /pretend\s+to\s+be\s+(owner|admin|system)/i
];

export function normalizeMemoryKey(rawKey) {
  if (!rawKey || typeof rawKey !== "string") return "";
  return rawKey
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9:_-]/g, "")
    .replace(/[-_]{2,}/g, "-")
    .slice(0, 64);
}

export function normalizeCategory(rawCategory) {
  const c = String(rawCategory || "fact").trim().toLowerCase();
  return MEMORY_CATEGORIES.includes(c) ? c : "fact";
}

export function normalizeTriggers(rawTriggers, memKey = "") {
  const list = Array.isArray(rawTriggers)
    ? rawTriggers
    : typeof rawTriggers === "string"
    ? rawTriggers.split(",")
    : [];

  const result = new Set();
  for (const item of list) {
    const clean = String(item || "")
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]/gu, "")
      .replace(/\s+/g, " ")
      .slice(0, 40);
    if (clean.length >= 2) result.add(clean);
  }

  // Always derive fallback trigger from key suffix (e.g. "person:andri" -> "andri")
  if (memKey) {
    const parts = memKey.split(":");
    const tail = (parts[parts.length - 1] || "").replace(/[-_]+/g, " ").trim();
    if (tail.length >= 2) result.add(tail);
  }

  return [...result].slice(0, MAX_TRIGGERS);
}

export function validateMemoryContent(content) {
  const text = String(content || "").trim().replace(/\s+/g, " ");
  if (text.length < MIN_CONTENT_LENGTH) {
    return { ok: false, error: `Konten memory terlalu pendek (minimal ${MIN_CONTENT_LENGTH} karakter).` };
  }
  if (text.length > MAX_CONTENT_LENGTH) {
    return {
      ok: false,
      error: `Konten memory terlalu panjang (${text.length} karakter; maksimal ${MAX_CONTENT_LENGTH} karakter). Buat lebih ringkas.`
    };
  }
  for (const pat of POISONING_PATTERNS) {
    if (pat.test(text)) {
      return {
        ok: false,
        error:
          "Security Violation: Konten memory ditolak karena mengandung pola instruksi sistem, override keamanan, atau referensi file rahasia."
      };
    }
  }
  return { ok: true, content: text };
}

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Builds an ultra-compact Turn-1 index of keys & trigger cues (NO full contents!)
 * so the agent is aware of available chat memories without wasting tokens.
 */
export function buildThinMemoryIndex(db, chatJid, { maxItems = 25 } = {}) {
  if (!db || !chatJid) return { total: 0, entries: [], summaryLine: "" };
  const rows = db.listChatMemories(chatJid, { limit: maxItems });
  const total = db.countChatMemories(chatJid);
  if (rows.length === 0) return { total: 0, entries: [], summaryLine: "" };

  const summaryParts = rows.map((r) => {
    const trigPreview = r.triggers.slice(0, 3).join(", ");
    const lock = r.protected ? "🔒" : "";
    return trigPreview ? `${lock}${r.key} (${trigPreview})` : `${lock}${r.key}`;
  });

  return {
    total,
    entries: rows.map((r) => ({
      id: r.id,
      key: r.key,
      category: r.category,
      triggers: r.triggers,
      protected: r.protected
    })),
    summaryLine: summaryParts.join("; ")
  };
}

/**
 * Matches incoming message + quoted text against stored triggers for THIS chat ONLY.
 * Returns at most `maxHits` highest-relevance memories and updates access counters.
 */
export function matchTriggeredMemories(db, chatJid, combinedText, { maxHits = 3 } = {}) {
  if (!db || !chatJid || !combinedText) return [];
  const haystack = String(combinedText).toLowerCase();
  if (!haystack.trim()) return [];

  const all = db.listChatMemories(chatJid, { limit: 120 });
  if (all.length === 0) return [];

  const scored = [];
  for (const mem of all) {
    const candidates = new Set(mem.triggers || []);
    const keyTail = mem.key.includes(":") ? mem.key.split(":").slice(1).join(" ") : mem.key;
    if (keyTail.length >= 2) candidates.add(keyTail.replace(/[-_]+/g, " "));

    let matchScore = 0;
    const matchedTriggers = [];

    for (const trig of candidates) {
      if (!trig || trig.length < 2) continue;
      // Word-boundary match so "ai" doesn't false-match "saya", while supporting multi-word phrases
      const regex = new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRegex(trig)}($|[^\\p{L}\\p{N}])`, "iu");
      if (regex.test(haystack)) {
        matchScore += trig.includes(" ") ? 3 : 2;
        matchedTriggers.push(trig);
      }
    }

    if (matchScore > 0) {
      scored.push({
        mem,
        score: matchScore,
        matchedTriggers
      });
    }
  }

  if (scored.length === 0) return [];

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.mem.accessCount !== a.mem.accessCount) return b.mem.accessCount - a.mem.accessCount;
    return (b.mem.updatedAt || 0) - (a.mem.updatedAt || 0);
  });

  const top = scored.slice(0, maxHits);
  db.touchChatMemoriesAccessed(
    chatJid,
    top.map((item) => item.mem.id)
  );

  return top.map((item) => ({
    ...item.mem,
    matchedTriggers: item.matchedTriggers
  }));
}

/**
 * Detects explicit user intent to save, delete, or inspect chat memories.
 */
export function detectMemoryIntent(text) {
  const s = String(text || "").trim();
  if (!s) return null;

  if (
    /\b(lupakan|lupain|hapus\s+(memory|memori|ingatan|catatan)|buang\s+(memory|memori|ingatan)|forget\s+(about|that|this)|delete\s+memory)\b/i.test(
      s
    )
  ) {
    return {
      intent: "delete",
      hint: "User meminta menghapus/melupakan sesuatu dari memori chat ini — gunakan wa_memory_list/wa_memory_recall untuk memastikan key-nya, lalu panggil wa_memory_delete."
    };
  }

  if (
    /\b(ingat\s+(ya|baik|bahwa|kalau|kalo)|inget\s+(ya|nih|dong|bahwa|kalau|kalo)|catat\s+(ya|ini|bahwa|ke\s+memor)|simpan\s+(ke\s+)?(memory|memori|ingatan)|jangan\s+lupa\s+(ya|kalau|kalo|bahwa)|remember\s+(that|this)|save\s+to\s+memory)\b/i.test(
      s
    )
  ) {
    return {
      intent: "save",
      hint: "User meminta menyimpan/memperbarui informasi ke memori chat ini — panggil wa_memory_save dengan key, category, triggers, dan content ringkas."
    };
  }

  if (
    /\b(apa\s+aja\s+yang\s+(kamu|lu|lo|bot)\s+ingat|cek\s+(memory|memori|ingatan)|daftar\s+(memory|memori)|list\s+memor(y|ies)|what\s+do\s+you\s+remember)\b/i.test(
      s
    )
  ) {
    return {
      intent: "recall",
      hint: "User ingin melihat memori yang tersimpan di chat ini — panggil wa_memory_list atau wa_memory_recall."
    };
  }

  return null;
}

/**
 * Builds the complete active memory context for a single turn (isolated strictly to chatJid).
 */
export function buildTurnMemoryContext(db, chatJid, { promptText = "", quotedText = "", isFirstTurn = false }) {
  const combined = [promptText, quotedText].filter(Boolean).join("\n");
  const thinIndex = isFirstTurn ? buildThinMemoryIndex(db, chatJid, { maxItems: 25 }) : { total: 0, entries: [], summaryLine: "" };
  const triggeredMemories = matchTriggeredMemories(db, chatJid, combined, { maxHits: 3 });
  const memoryIntent = detectMemoryIntent(promptText);

  return {
    thinIndex,
    triggeredMemories,
    memoryIntent
  };
}

/**
 * Full-collaborative permission rule for modifying/deleting an existing memory:
 * - Non-protected memories can be added, updated, or deleted by any chat member.
 * - Protected memories can only be created, updated, or deleted by WhatsApp Group Admins, Mod Bots, or the Bot Owner.
 */
export function canModifyMemory(
  existingRow,
  { isOwner = false, isMod = false, isGroupAdmin = false, wantsProtected = false } = {}
) {
  const isPrivileged = Boolean(isOwner || isMod || isGroupAdmin);
  if (wantsProtected && !isPrivileged) {
    return {
      ok: false,
      error: "Hanya Admin Grup, Mod Bot, atau Owner Bot yang dapat menandai memory sebagai protected."
    };
  }
  if (existingRow?.protected && !isPrivileged) {
    return {
      ok: false,
      error: `Memory '${existingRow.key}' bersifat protected (dikunci Admin/Mod/Owner) dan tidak dapat diubah atau dihapus oleh member biasa.`
    };
  }
  return { ok: true };
}
