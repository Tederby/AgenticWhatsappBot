# AgenticWhatsappBot v2

`AgenticWhatsappBot v2` adalah platform AI agent otonom berbasis **Google Antigravity CLI (`agy`)** yang terintegrasi secara native dengan **WhatsApp (Baileys v7)**, **Node 24 native SQLite (`node:sqlite` + FTS5)**, dan **Model Context Protocol (MCP)**.

Dirancang untuk dua tujuan utama:
1. **UX Seamless di WhatsApp (Owner & Pengguna Lain):** Terasa seperti memakai `agy-cli` secara langsung dari WhatsApp — setiap `!agent` membuka sesi paralel mandiri, lanjut ngobrol cukup dengan *reply* pesan AI (dengan TTL & indikator expired anti-spam), menarik konteks chat sendiri layaknya `git log` saat dibutuhkan, memberi feedback *thinking* yang aman untuk teks maupun upload file, dan memanfaatkan kapabilitas penuh Baileys.
2. **Maintenance Seamless (24/7 & Fast Relogin):** Terpisah menjadi **2 proses PM2 independen** (`wa-gateway` & `agent-daemon`). Saat WhatsApp logged out (`401`), `agent-daemon` hanya masuk mode **PAUSED** (tanpa restart) sambil tetap menjalankan TTL reaper & pembersihan history `agy` 24/7. Pemulihan cukup dengan satu perintah **`npm run relogin`**.

---

## Fitur Utama

- **Arsitektur 2 Proses Independen (`wa-gateway` & `agent-daemon`):**
  - **`wa-gateway` (`src/gateway/`):** Proses murni Baileys v7 — koneksi socket, SQLite Auth Store (`data/wa-auth.db`), deteksi `bot_mode` adaptif (`auto`: otomatis `self` jika nomor bot sama dengan Owner, atau `dedicated` jika berbeda), lazy media download, konversi `ffmpeg` asinkron (tidak memblokir socket), dan indeks chat SQLite FTS5.
  - **`agent-daemon` (`src/agent-daemon/`):** Berjalan 24/7 terhubung via Unix Domain Socket IPC terautentikasi (`data/gateway.sock`). Menangani sesi paralel, Pre-Warm `agy` Pool, TTL & ringkasan singkat, Bearer-token HTTP Bridge, dan pembersih history `agy`.
- **Sesi `!agent` Paralel & Lanjut via Reply:**
  - Multi-prefix (`!`, `.`, `/`) dengan *strict word boundary*: `!agent`, `.agent`, `/agent`, `!ai`, `.ai`, `/ai`.
  - Setiap `!agent` memulai sesi paralel baru (`MAX_ACTIVE_SESSIONS=5`) sehingga banyak pengguna di grup yang sama dapat berinteraksi bersamaan tanpa saling menunggu.
  - Pesan final AI otomatis memuat footer `> Balas chat ini untuk melanjutkan sesi chat`.
  - Membalas (*reply*) pesan AI melanjutkan sesi tersebut dan mereset sliding TTL (default 10 menit). Jika sesi sudah expired, balasan pertama mendapat **1x reaksi `❌`** lalu seluruh listener sesi dicabut (*unbound*) agar spam reply berikutnya diabaikan total.
- **Pull-Based Chat Context & Perlakuan Spesial Quote:**
  - Prompt yang dikirim ke `agy` benar-benar bersih (hemat token), dilengkapi identitas pengirim & role.
  - Agent dibekali `wa_chat_context` (menarik 5–7 pesan di sekitar pesan yang di-quote layaknya `git log`, dan bisa paginasi mundur bila topik berlanjut) serta `wa_search_messages` (pencarian full-text **SQLite FTS5**, misal *"tolong carikan di chat ini yang membahas Vocaloid"*).
- **Feedback "Thinking..." Hybrid (Aman untuk Upload File):**
  - Instan: reaksi `⏳` + indikator mengetik (`composing`) berbasis `turnId` yang tidak mati saat bot mengirim multi-pesan.
  - Respon cepat (<3 detik): langsung kirim jawaban tanpa bubble tambahan.
  - Tugas lama: muncul 1 progress bubble yang di-edit live mengikuti `step_update` `agy`. Saat selesai, bubble di-**edit jadi jawaban akhir** (jika output teks murni) atau otomatis di-**delete** (jika output berupa upload file/media atau multi-pesan). Pesan panjang (>3.800 karakter) di-chunk otomatis tanpa merusak blok kode.
- **30 Native Baileys-Aware MCP Tools, Active Memory & 24/7 Scheduler:**
  - **Per-Chat Isolated Active Memory:** `wa_memory_recall`, `wa_memory_list`, `wa_memory_save`, `wa_memory_delete` — memori khusus per chat/grup (karakter anggota, inside joke, preferensi) dengan *Active Trigger* (indeks tipis + deteksi kata kunci otomatis + *intent nudge*) tanpa pernah bocor lintas grup.
  - **24/7 Scheduled Reminders:** `wa_schedule_message`, `wa_list_schedules`, `wa_cancel_schedule` (`once`/`daily`/`weekly`, aman saat gateway pause).
  - **Story Grup untuk Semua Member (Solusi Sub-Grup Komunitas):** `wa_send_group_status` terbuka untuk seluruh member grup (default non-caption, cooldown 3 menit/user & 6/jam/grup, dapat diubah live via `!groupstatus`).
  - **Rich Native WhatsApp & Moderasi:** `wa_send_event`, `wa_send_location`, `wa_send_contact`, `wa_get_profile_picture`, `wa_forward_message`, `wa_pin_message`, `wa_send_sticker` (dengan EXIF `packName` & `author`), serta `wa_group_admin` (termasuk `list_join_requests`/`approve_join_requests`/`reject_join_requests`, ketat Admin Grup saja).
  - **Recall & Dasar:** `wa_chat_context` & `wa_search_messages` (mencakup pesan user **dan** jawaban bot di FTS5), `wa_check_number`, `wa_send_media`, `wa_get_media`, `wa_session_history`, `wa_group_info`, `wa_send_poll`, `wa_react`, `wa_edit_message`, `wa_delete_message`, `wa_set_presence`, `wa_send_message`, `wa_status`.
- **Keamanan Multi-User (`PreToolUse` Guard) & Kontrol Akses Live:**
  - **Grup (Broad Read-Only + Sandbox-Write):** Sesi grup dapat membaca file non-rahasia secara read-only, sementara **seluruh penulisan/edit dibatasi 100% di `sandbox/sessions/<sessionId>`** dan seluruh rahasia (`.env`, `data/`, `.ssh`, `.gemini`, sesi grup lain, `temp/media/`) diblokir deterministik via `.agents/hooks.json` (`PreToolUse` hook).
  - **Elevated (Eksplisit di Mana Pun — DM & Grup):** Tidak ada auto-elevated di DM; `!agent`/`!ai` selalu sandboxed. Untuk mode elevated penuh, Owner dapat memakai `!admin <prompt>` / `!agent --elevated <prompt>` (terkunci `owner_only` `🔒`), atau `!eai` / `!eagent` / `!sadmin` / `!sudo <prompt>` (diinisiasi Owner, namun semua peserta chat boleh membalas `🔓`).
  - **Kontrol Live dari WhatsApp (Tanpa Restart):** Open-by-default, dapat diblokir/dibuka per chat dengan `!mute` / `!unmute`, per user dengan `!blockuser`, ubah mode ke whitelist (`!access whitelist`), serta ubah model **independen per chat** lewat `!model` / `/model`.
- **Compact Overview & History `agy` Bersih 24/7:**
  - Sebelum sesi di-purge karena TTL, agent membuat ringkasan mikro (≤350 karakter) ke SQLite `session_overviews` (di-expose secara *lazy* agar tidak boros token).
  - Semua sesi `agy` milik bot tercatat di SQLite `bot_agy_sessions` dan dibersihkan otomatis dari `~/.gemini/antigravity-cli/{brain,conversations,annotations}` tanpa pernah menyentuh chat `agy` pribadi milik Owner.

---

## Prasyarat

- **Node.js** `>= 22.5.0` (direkomendasikan Node 24 LTS untuk `node:sqlite` bawaan)
- **Antigravity CLI (`agy`)** terpasang & terautentikasi
- **FFmpeg** & **Git**
- **PM2** (untuk menjalankan 2 proses independen 24/7)

---

## Quick Start & Cutover

### 1. Verifikasi Instalasi & Test
```bash
cd /root/AgenticWhatsappBot
npm install
npm run check
npm test
```

### 2. Konfigurasi Lingkungan (`.env`) & MCP
```bash
cp .env.example .env
```
Sesuaikan variabel utama di `.env`:
```env
BOT_MODE=auto
OWNER_JIDS=628xxxxxxxxxx@s.whatsapp.net
PAIRING_PHONE_NUMBER=628xxxxxxxxxx

COMMAND_PREFIXES=!,.,/
AI_TRIGGER_WORDS=agent,ai
ADMIN_TRIGGER_WORDS=admin
SHARED_ADMIN_TRIGGER_WORDS=eai,eagent,sadmin,sudo

DEFAULT_MODEL=gemini-4-hydrogen-medium
DEFAULT_EFFORT=medium
SESSION_TTL_MS=600000
MAX_ACTIVE_SESSIONS=5
```

Pastikan config MCP global juga menunjuk ke MCP server v2 (jika `agy` di container membaca `~/.gemini/config/mcp_config.json`):
```bash
mkdir -p ~/.gemini/config
cp .agents/mcp_config.json ~/.gemini/config/mcp_config.json
```

### 3. Menjalankan 2 Proses Independen dengan PM2
```bash
pm2 start ecosystem.config.cjs
pm2 save
npm run doctor
```
> **Migrasi Mulus dari v1:** Jika folder `auth_info/` lama masih ada dan `data/wa-auth.db` belum terbentuk, `wa-gateway` akan otomatis mengimpor kredensial ke SQLite pada boot pertama tanpa perlu pairing ulang.

### 4. Fast Relogin (Jika WhatsApp Logged Out / `401`)
Ketika `wa-gateway` berhenti karena `401`, `agent-daemon` tetap berjalan (`PAUSED`) dan tidak perlu direstart. Cukup jalankan:
```bash
npm run relogin
```
Script akan otomatis menghentikan `wa-gateway`, menimpa sesi lama di `data/wa-auth.db`, menampilkan **Pairing Code (`XXXX-XXXX`)** di terminal, lalu setelah kamu tautkan di HP akan menyalakan kembali hanya `wa-gateway` — `agent-daemon` langsung aktif otomatis.

---

## Perintah Bawaan WhatsApp

Semua perintah mendukung prefix `!`, `.`, atau `/` (contoh: `!model`, `/model`, `.mute`):

| Perintah | Akses | Fungsi |
| :--- | :--- | :--- |
| `!agent <prompt>` / `!ai <prompt>` | Semua | Memulai sesi chat AI baru secara paralel (default sandboxed di DM maupun grup). |
| *(Reply ke pesan AI)* | Semua *(atau Owner untuk sesi `🔒`)* | Melanjutkan sesi aktif. Jika expired → 1x reaksi `❌` lalu listener dicabut. |
| `!help` | Semua | Menampilkan panduan penggunaan & daftar perintah sesuai role. |
| `!end` / `!cancel` | Semua | Menghentikan & menutup sesi aktif milik sendiri (atau sesi yang di-reply). |
| `!admin <prompt>` / `!agent --elevated` | Owner | Memulai sesi elevated di mana pun (DM/grup, terkunci `owner_only` `🔒`). |
| `!eai` / `!eagent` / `!sadmin` / `!sudo <prompt>` | Owner *(semua bisa reply)* | Memulai sesi elevated yang diinisiasi Owner, namun semua peserta chat boleh membalas (`🔓`). |
| `!model [nama\|low\|medium\|high\|reset\|list]` | Owner | Melihat/mengubah model AI **khusus untuk chat ini** secara independen. |
| `!mute` / `!block` & `!unmute` / `!unblock` | Owner | Menonaktifkan / mengaktifkan kembali respons bot di chat ini (grup atau DM). |
| `!blockuser <@tag\|nomor>` / `!unblockuser` | Owner | Memblokir / membuka blokir user tertentu secara global. |
| `!access [open\|whitelist\|allow\|disallow]` | Owner | Mengatur mode akses global (default `open`). |
| `!status` / `!sessions` | Owner | Menampilkan status `wa-gateway` (`bot_mode` terdeteksi), daftar sesi paralel aktif, model chat ini, pool, dan statistik DB. |
| `!flush` | Owner | Membersihkan paksa seluruh sesi idle & jejak `agy` milik bot. |

### Perintah CLI Operasional
```bash
npm run doctor              # Cek kesehatan 2 proses PM2, SQLite, IPC, disk, dan sentinel
npm run relogin             # Relogin cepat: timpa sesi lama -> Pairing Code -> restart wa-gateway
npm run relogin -- --status # Cek status logout sentinel (read-only)
npm run flush               # Bersihkan manual jejak sesi agy milik bot dari disk
npm run check               # Verifikasi sintaks seluruh 23 modul src/
npm test                    # Jalankan automated test suite (node --test)
```

---

## Struktur Direktori v2

| Path | Deskripsi |
| :--- | :--- |
| `src/shared/` | Konfigurasi `zod` (`config.js`), Pino logger (`logger.js`), SQLite WAL + FTS5 (`db.js`), dan protokol Unix Socket IPC (`ipc-protocol.js`). |
| `src/gateway/` | **Process 1 (`wa-gateway`):** Baileys v7 socket, SQLite Auth Store, adaptive `bot_mode` & JID/LID resolver, lazy media + async `ffmpeg`, presence manager, RPC actions, dan logout guard. |
| `src/agent-daemon/` | **Process 2 (`agent-daemon`):** Multi-prefix router, parallel session manager + sliding TTL, pre-warm `agy` pool, hybrid feedback controller, Bearer-token HTTP bridge, dan 24/7 history cleaner. |
| `src/mcp/` | Stdio MCP server v2 (`wa-mcp-server.js`) dengan 30 tools Baileys-aware. |
| `src/cli/` | Utilitas CLI operasional (`relogin.js`, `doctor.js`, `flush.js`). |
| `data/` | Data runtime terisolasi: `bot.db` (chat FTS5, sesi, setting), `wa-auth.db` (kredensial Baileys), `gateway.sock`, `ipc.secret`, dan `logged-out.json`. |
| `sandbox/` | Workspace kerja agent: `sandbox/sessions/<sessionId>` (ephemeral per sesi) dan `sandbox/projects/` (persisten Owner). |
| `temp/media/` | Cache media masuk hasil lazy download (auto-GC TTL 24 jam / kuota 200 MB). |
| `test/` | Automated test suite menggunakan `node --test`. |
| `docs/` | Spesifikasi teknis lengkap arsitektur v2. |

---

## Dokumentasi Teknis (`docs/`)

- **[`docs/README.md`](./docs/README.md)** — Indeks dokumentasi & matriks acuan cepat.
- **[`docs/01-OVERVIEW.md`](./docs/01-OVERVIEW.md)** — Visi v2, adaptive `BOT_MODE`, sesi paralel berbasis reply/TTL, akses kontrol, dan batas keamanan.
- **[`docs/02-ARCHITECTURE.md`](./docs/02-ARCHITECTURE.md)** — Matriks hak akses, topologi 2 proses PM2, kontrak IPC Unix Socket, skema SQLite, dan Bearer-token HTTP Bridge.
- **[`docs/03-AGY-AND-MCP.md`](./docs/03-AGY-AND-MCP.md)** — Unified Warm `stream-json` Pool, pull-based chat recall, compact overview, history cleaner 24/7, dan spesifikasi 15 MCP tools.
- **[`docs/04-WHATSAPP-BAILEYS.md`](./docs/04-WHATSAPP-BAILEYS.md)** — Implementasi `wa-gateway`, SQLite Auth Store, lazy media, async `ffmpeg`, presence `turnId`, chunking, dan Exit Code `42`.
- **[`docs/05-ORCHESTRATOR-SUPERVISOR.md`](./docs/05-ORCHESTRATOR-SUPERVISOR.md)** — Implementasi `agent-daemon`, router, hybrid feedback controller, perintah bawaan, dan runbook operasional PM2 & `relogin`.
