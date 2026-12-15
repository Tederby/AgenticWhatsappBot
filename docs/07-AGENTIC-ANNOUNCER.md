# 07 — Agentic Announcer (Autonomous & On-Demand Publisher)

**Agentic Announcer** adalah fitur penerbit otomatis & on-demand (ala Gemini Spark) yang terintegrasi ke `AgenticWhatsappBot v2` untuk Grup WhatsApp, Sub-Grup/Announcement Komunitas (`@g.us`), dan WhatsApp Channel (`@newsletter`).

---

## 1. Pemisahan Model & Mode Terbit

| Fase | Model Default | Env Override | Sifat Eksekusi |
| :--- | :--- | :--- | :--- |
| **Sesi Setup Conversational (`!announcer`)** | `gemini-4-neon-medium` | `ANNOUNCER_SETUP_MODEL` | Interaktif, non-dev friendly, **tanpa TTL di SQLite** (idle worker di-reap dari RAM setelah `ANNOUNCER_WORKER_IDLE_REAP_MS`, auto-resume saat dibalas) |
| **Runtime Publish (Scheduled, Watcher, `!announce`)** | `gemini-4-hydrogen-medium` | `ANNOUNCER_PUBLISH_MODEL` | **Ephemeral & Stateless** (tidak membuat sesi chat, tanpa reply listener, tanpa footer sesi, sandbox langsung dibersihkan) |

- **Mode Terbit:** Auto-Publish langsung ke target (karena gaya tulisan, persona, dan contoh preview sudah disepakati saat sesi setup `!announcer`).

---

## 2. Cara Pakai (User & Admin Grup/Channel)

### A. Menghubungkan Target
1. **Grup / Komunitas (`@g.us`):** Pastikan user dan bot sama-sama berstatus **Admin Grup**. Saat membuka `!announcer`, bot otomatis memindai dan menyimpan ke savedata (`announcer_targets`) menggunakan pencocokan PN & LID.
2. **WhatsApp Channel (`@newsletter`):**
   - Pemilik Channel mengirim **Channel Admin Invite** (`newsletterAdminInviteMessage`) ke akun bot.
   - `wa-gateway` menangkap invite tersebut dan mencatat pengirimnya sebagai pemilik sah Channel.
   - Bot mencoba auto-accept; karena WhatsApp membatasi penerimaan admin invite di linked device, bot otomatis menjalankan **fallback**: mengirim notifikasi ke DM Owner Bot untuk klik **"Terima"** di HP bot, lalu memverifikasi secara berkala via `newsletterMetadata('jid', jid)` hingga `viewer_metadata.role === 'ADMIN' | 'OWNER'`.

### B. Mengatur & Mengedit Jadwal (`!announcer`)
1. Ketik **`!announcer`** (di DM atau grup) untuk membuka sesi diskusi santai bersama Asisten Redaksi.
2. AI akan memuat savedata target (tanpa scan ulang kecuali diminta), memberi tahu jika ada jadwal aktif dari admin lain pada target yang sama (**Multi-Admin Awareness**), lalu berdiskusi soal:
   - Target (1-to-1 atau cross-post 1-to-many dengan mode `mirror` / `adaptive`)
   - Persona & contoh tulisan ("seakan user sendiri yang mengetik", tanpa template kaku)
   - Trigger: **Scheduled** (harian/mingguan/interval WIB), **Web/Feed Watcher** (RSS/Atom/JSON/HTML — wajib dites live dulu via `wa_announcer_test_source` untuk cek Cloudflare/anti-bot), atau **On-Demand Profile**
   - **Quiet Hours** (jam tidur WIB) & **Cooldown** per target
3. Semua job baru tersimpan sebagai **`draft`** (belum mulai mengirim).
4. **Aktivasi Eksplisit:**
   - Ketik **`!announcer-save`** atau **`!aktif`** untuk menutup sesi setup dan **mengaktifkan** Announcer.
   - Ketik **`!end`** jika ingin menutup sesi tanpa mengaktifkan draft.

### C. Terbit On-Demand (`!announce`)
- Contoh: `!announce Tolong buatkan info terbaru anime ini` (bisa sambil melampirkan gambar, meng-quote pesan, atau menyertakan link).
- Resolusi target otomatis (4 langkah):
  1. Nama/alias/JID target yang disebut natural di pesan.
  2. Jika dipanggil di dalam salah satu grup target, langsung pakai grup tersebut.
  3. Target default user (atau satu-satunya target jika cuma 1).
  4. Jika ambigu (>1 target tanpa default/sebutan), bot bertanya singkat 1x (balas angka/nama/`semua`/`batal`).

---

## 3. Arsitektur & Komponen

```
wa-gateway (Baileys v7)
  ├── src/gateway/newsletter.js      (extractNewsletterAdminInvite, WAMex subscribed, metadata, raw CDN media send)
  ├── src/gateway/actions.js         (RPC: scan_user_admin_groups, newsletter_metadata, newsletter_list_subscribed,
  │                                   newsletter_accept_admin_invite, send_media @newsletter)
  └── src/gateway/index.js           (emit IPC event: newsletter.admin_invite)

agent-daemon
  ├── announcer-workspace/           (Workspace terpisah: AGENTS.md khusus setup, .agents/hooks.json, mcp_config.json)
  ├── src/shared/db.js               (Tabel: announcer_targets, announcer_jobs, announcer_job_targets, announcer_history;
  │                                   sessions.no_ttl)
  ├── src/agent-daemon/announcer/
  │   ├── feed-fetcher.js            (Anti-SSRF URL validator, Cloudflare/anti-bot detector, RSS/Atom/JSON/HTML parser)
  │   ├── policy.js                  (WIB Quiet Hours, nextRunAt, Cooldown, Burst Protection, 4-step target resolver)
  │   ├── publisher.js               (Ephemeral gemini-4-hydrogen-medium publisher, runtime admin check, @newsletter fallback)
  │   └── engine.js                  (24/7 Scheduled + Watcher polling 0-LLM, baseline seeding, invite & !announce handler)
  ├── src/agent-daemon/bridge-server.js (8 endpoint /announcer/* + enforcement tier announcer_setup / announcer_runtime)
  ├── src/agent-daemon/sandbox-guard-hook.js (Blokir Bot Kitchen & shell bebas pada tier announcer)
  └── src/mcp/wa-mcp-server.js       (8 MCP tools: wa_announcer_*)
```

---

## 4. Guardrails & Keamanan

1. **Tier `announcer_setup` & `announcer_runtime`:**
   - Memblokir **Bot Kitchen** (`src/`, `.agents/`, `AGENTS.md`, `package.json`, `.env*`, `data/`, `auth_info/`, `logs/`, `test/`, `.git/`) dan memblokir **`SHELL_TOOLS`** (`run_command`, `bash`, `shell`) secara deterministik di `sandbox-guard-hook.js` & `BridgeServer`.
   - `announcer_setup` tidak bisa mengirim pesan lintas-chat maupun memanggil `wa_announcer_publish`.
   - `announcer_runtime` hanya bisa mem-publish ke `allowedTargetJids` yang sudah lolos validasi admin runtime.
2. **Validasi Admin Runtime:** Sebelum setiap publish, bot mengecek ulang status admin bot (dan untuk grup, status admin pembuat job). Jika dicabut -> job otomatis **di-pause** dan pembuat job menerima DM notifikasi.
3. **Watcher Zero-Waste & Anti-Spam:**
   - Polling sumber dijalankan murni di Node.js (**0 pemanggilan LLM** jika tidak ada item baru).
   - **Baseline Seeding** wajib pada siklus pertama agar tidak membanjiri berita lama.
   - **Burst Protection** menggabungkan lonjakan item menjadi 1 ringkasan digest (atau membatasi maks post/siklus).
   - **Quiet Hours** menahan item di `pending_queue_json` sampai jam bangun WIB.
   - **Cooldown per `target_jid`** dan **Multi-Admin Awareness** mencegah spam lintas admin.
4. **Kuota Non-Owner:** Maks `ANNOUNCER_MAX_JOBS_PER_USER` (default 5) job aktif/draft dan interval polling minimal `ANNOUNCER_MIN_POLL_INTERVAL_MINUTES` (default 15 menit).
5. **Channel Media Fallback:** Pengiriman media ke `@newsletter` menggunakan upload plaintext CDN `/newsletter/newsletter-<type>` + atribut `mediatype`; jika WhatsApp tetap menolak upload/render media, publisher otomatis jatuh dengan aman ke pengiriman teks saja.
