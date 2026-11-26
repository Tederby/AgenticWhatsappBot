/**
 * Builds clean, token-frugal prompts for Unified Warm Agy Sessions:
 * - Turn 1: Minimal metadata + special quoted context instructions + 1-line recent overview index + clean user prompt.
 * - Follow-up turns: Ultra-compact sender identity + message text (leverages warm native conversation memory).
 */
export function buildInitialSessionPrompt({
  msg,
  promptText,
  session,
  attachedMedia = null,
  quotedMedia = null,
  groupRoles = null,
  recentOverviews = [],
  projectsDir = null
}) {
  const senderLabel = msg.senderName
    ? `${msg.senderName} (${msg.senderJid})`
    : msg.senderJid;

  const lines = [
    `[WHATSAPP AGY SESSION]`,
    `- Session ID: ${session.sessionId}`,
    `- Chat JID: ${msg.chatJid} (${msg.isGroup ? "Group Chat" : "Direct Message"})`,
    `- Message ID: ${msg.id}`,
    `- Pengirim: ${senderLabel}`,
    `- Role Bot: ${msg.isOwner ? "Owner Bot" : "User"}`,
    `- Mode Sesi: ${session.isElevated ? "Elevated (Owner-Only Full Privilege)" : "Sandboxed (Isolated)"}`,
    `- Direktori Kerja Sandbox Sesi: ${session.sandboxDir}`
  ];

  if (groupRoles) {
    lines.push(
      `- Status Pengirim di Grup: ${groupRoles.senderIsGroupAdmin ? `Admin Grup (${groupRoles.senderRole})` : "Member Biasa (BUKAN Admin Grup)"}`
    );
    lines.push(
      `- Status Bot di Grup: ${groupRoles.botIsGroupAdmin ? `Admin Grup (${groupRoles.botRole})` : "Bukan Admin Grup"}`
    );
  }

  if (session.isElevated && projectsDir) {
    lines.push(`- Owner Persistent Projects Dir: ${projectsDir}`);
  }

  if (attachedMedia) {
    lines.push(
      `- Lampiran Media Pesan Ini: ${attachedMedia.mediaType} (${attachedMedia.mimetype}, path: ${attachedMedia.filePath}${attachedMedia.fileName ? `, nama: ${attachedMedia.fileName}` : ""}) — gunakan tool read_file pada path ini untuk melihat/mendengar/membaca isinya.`
    );
  }

  // Special handling for quoted/replied messages (high probability of primary context)
  if (msg.quoted) {
    lines.push(``);
    lines.push(`[QUOTED MESSAGE - KONTEKS UTAMA]`);
    lines.push(`- Quoted Message ID: ${msg.quoted.id}`);
    if (msg.quoted.senderJid) lines.push(`- Quoted Pengirim: ${msg.quoted.senderJid}`);
    if (msg.quoted.text) lines.push(`- Quoted Teks: """${msg.quoted.text}"""`);
    if (quotedMedia) {
      lines.push(
        `- Quoted Media (sudah diunduh): ${quotedMedia.mediaType} (${quotedMedia.mimetype}, path: ${quotedMedia.filePath}${quotedMedia.fileName ? `, nama: ${quotedMedia.fileName}` : ""}) — gunakan tool read_file pada path ini untuk melihat/mendengar/membaca isinya.`
      );
    } else if (msg.quoted.hasMedia) {
      lines.push(
        `- Quoted Media: ${msg.quoted.mediaType} (${msg.quoted.mimetype || "unknown"}) — panggil wa_get_media(messageId: "${msg.quoted.id}") bila perlu mengunduhnya.`
      );
    }
    lines.push(
      `- Petunjuk Konteks Quote: Pesan yang di-quote di atas kemungkinan besar adalah konteks utama. Tarik 5–7 pesan di sekitar pesan ini dengan wa_chat_context(aroundMessageId: "${msg.quoted.id}", before: 5, after: 2) jika butuh latar belakang percakapan. Jika tidak ada chat sekitar yang relevan dengan prompt utama, cukup berhenti; jika obrolan sebelumnya ternyata berhubungan erat, tarik mundur lagi dengan beforeMessageId.`
    );
  }

  // Ultra-compact 1-line index of recent past sessions in this chat (lazy detail recall)
  if (Array.isArray(recentOverviews) && recentOverviews.length > 0) {
    const topics = recentOverviews
      .slice(0, 3)
      .map((o) => `"${(o.topic || o.summary).replace(/\s+/g, " ").slice(0, 50)}"`)
      .join(", ");
    lines.push(
      `- Riwayat Sesi Sebelumnya di Chat Ini: ${topics} (panggil wa_session_history hanya jika relevan).`
    );
  }

  lines.push(``);
  lines.push(`Prompt User:`);
  lines.push(`"""`);
  lines.push(promptText || "(tidak ada teks tambahan; lihat lampiran/quote)");
  lines.push(`"""`);

  lines.push(``);
  lines.push(`PANDUAN OPERASIONAL:`);
  lines.push(`1. Kamu adalah agent 'agy' yang berjalan native di WhatsApp via Baileys v7.`);
  lines.push(
    `2. Pull-Based Context: Prompt ini sengaja bersih agar hemat token. Jika butuh konteks obrolan sebelumnya, panggil wa_chat_context atau wa_search_messages (SQLite FTS5) — jangan menebak.`
  );
  lines.push(
    `3. Multi-Pesan & Feedback Natural: Untuk tugas lama (riset web, eksekusi kode, membuat file), kamu boleh mengirim pesan singkat dulu via wa_send_message (misal "Sebentar, aku cek dulu..."), lalu lanjut bekerja dan kirim hasilnya.`
  );
  lines.push(
    `4. Kemampuan Baileys Native: Selain pesan & media (asDocument/ptt/stiker), tersedia wa_send_event (jadwal RSVP), wa_send_location (pin peta), wa_send_contact (vCard), wa_get_profile_picture (unduh foto profil HD), wa_forward_message, wa_pin_message, wa_send_group_status (story grup), wa_group_admin (moderasi grup), wa_check_number, wa_group_info, wa_send_poll, wa_react.`
  );
  if (msg.isGroup) {
    lines.push(
      `5. Aturan Pemisahan Wewenang Grup (STRICT): Moderasi grup (wa_group_admin, pin pesan grup, story grup) HANYA boleh dijalankan jika "Status Pengirim di Grup" adalah Admin Grup DAN "Status Bot di Grup" adalah Admin Grup. Owner Bot yang bukan Admin Grup TIDAK boleh dimoderasikan oleh bot. Tolak sopan permintaan moderasi dari non-admin.`
    );
  }
  lines.push(
    `6. Pengiriman Jawaban: Kamu bisa langsung menjawab sebagai respons teks biasa (orchestrator akan mengirimkannya rapi ke chat), atau kirim file/pesan via MCP tools. JANGAN tulis footer "> Balas chat ini..." secara manual karena sistem akan menambahkannya otomatis pada pesan akhir.`
  );
  lines.push(
    `7. Formatting WhatsApp: Gunakan Bahasa Indonesia yang natural dan sintaks WhatsApp (*bold*, _italic_, \`\`\`code\`\`\`). Hindari heading Markdown ### atau tabel lebar.`
  );
  if (!session.isElevated) {
    lines.push(
      `8. Keamanan Sandbox: Kamu berjalan dalam mode Sandboxed. Semua file/kode wajib berada di dalam ${session.sandboxDir}. Jangan membaca/membocorkan .env, data/, atau menjalankan perintah berbahaya ke sistem host.`
    );
  }

  return lines.join("\n");
}

/**
 * Compact follow-up turn prompt for an already-warm active session.
 * Clearly distinguishes who is replying so group multi-user threads stay crystal clear.
 */
export function buildFollowUpPrompt({ msg, promptText, attachedMedia = null, quotedMedia = null, groupRoles = null }) {
  const senderLabel = msg.senderName
    ? `${msg.senderName} (${msg.senderJid})`
    : msg.senderJid;

  const lines = [
    `[LANJUTAN SESI]`,
    `- Pengirim: ${senderLabel} [${msg.isOwner ? "Owner Bot" : "User"}]`,
    `- Message ID: ${msg.id}`
  ];

  if (groupRoles) {
    lines.push(
      `- Status Pengirim di Grup: ${groupRoles.senderIsGroupAdmin ? `Admin Grup (${groupRoles.senderRole})` : "Member Biasa (BUKAN Admin Grup)"} | Bot: ${groupRoles.botIsGroupAdmin ? "Admin Grup" : "Bukan Admin"}`
    );
  }

  if (attachedMedia) {
    lines.push(
      `- Lampiran Media: ${attachedMedia.mediaType} (${attachedMedia.mimetype}, path: ${attachedMedia.filePath}${attachedMedia.fileName ? `, nama: ${attachedMedia.fileName}` : ""}) — gunakan tool read_file pada path ini untuk melihat/mendengar/membaca isinya.`
    );
  }
  if (quotedMedia) {
    lines.push(
      `- Quoted Media: ${quotedMedia.mediaType} (${quotedMedia.mimetype}, path: ${quotedMedia.filePath}) — gunakan tool read_file pada path ini untuk melihat/mendengar/membaca isinya.`
    );
  }

  lines.push(``);
  lines.push(`Pesan Balasan:`);
  lines.push(`"""`);
  lines.push(promptText || "(lihat lampiran media)");
  lines.push(`"""`);

  return lines.join("\n");
}

/**
 * Ultra-brief internal summarization prompt executed right before TTL purge
 * while the agy session is still warm (zero cold-start, minimal tokens).
 */
export function buildCompactSummaryPrompt() {
  return [
    `[INTERNAL SYSTEM SUMMARY - JANGAN KIRIM PESAN KE WHATSAPP]`,
    `Sesi chat ini akan ditutup. Jangan memanggil tool WhatsApp apa pun.`,
    `Buat ringkasan super padat maksimal 280 karakter dalam format:`,
    `Topik: <maks 8 kata>`,
    `Ringkasan: <2 poin singkat hasil utama & file yang dibuat jika ada>`
  ].join("\n");
}
