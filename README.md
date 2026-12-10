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
- **37 Native Baileys-Aware MCP Tools, Discovery, Control Plane, Owner Approval Gate, Active Memory & 24/7 Scheduler:**
  - **Chat Discovery, Control Plane & Owner Approval Gate (Owner & Mod Bot):** `wa_list_chats`, `wa_list_groups`, `wa_admin_settings`, `wa_admin_sessions`, `wa_admin_roles` (Owner-only), `wa_admin_audit`, serta `wa_request_approval` (eskalasi async ke `!gate` dengan snapshot payload *immutable*) — memungkinkan pengelolaan lintas-chat langsung dari DM serta persetujuan atomik Owner tanpa memblokir turn.
  - **Per-Chat Isolated Active Memory:** `wa_memory_recall`, `wa_memory_list`, `wa_memory_save`, `wa_memory_delete` — memori khusus per chat/grup (dengan dukungan parameter `chatJid` lintas-chat untuk Owner & Mod dalam scope) tanpa pernah bocor lintas grup pada user sandboxed.
  - **24/7 Scheduled Reminders:** `wa_schedule_message`, `wa_list_schedules`, `wa_cancel_schedule` (`once`/`daily`/`weekly`, aman saat gateway pause, dan otomatis dibatalkan bila chat di-mute atau pembuat diblokir).
  - **Story Grup untuk Semua Member (Solusi Sub-Grup Komunitas):** `wa_send_group_status` terbuka untuk seluruh member grup (default non-caption, cooldown 3 menit/user & 6/jam/grup, dapat diubah live via `!groupstatus`).
  - **Rich Native WhatsApp & Moderasi:** `wa_send_event`, `wa_send_location`, `wa_send_contact`, `wa_get_profile_picture`, `wa_forward_message`, `wa_pin_message`, `wa_send_sticker` (dengan EXIF `packName` & `author`), serta `wa_group_admin` (termasuk `list_join_requests`/`approve_join_requests`/`reject_join_requests`, ketat Admin Grup saja).
  - **Recall & Dasar:** `wa_chat_context` & `wa_search_messages` (mencakup pesan user **dan** jawaban bot di FTS5), `wa_check_number`, `wa_send_media`, `wa_get_media`, `wa_session_history`, `wa_group_info`, `wa_send_poll`, `wa_react`, `wa_edit_message`, `wa_delete_message` (strict `fromMe`), `wa_set_presence`, `wa_send_message`, `wa_status` (Mod/Owner only).
- **RBAC Multi-Tier (User vs Group Admin vs Mod Bot vs Owner Bot) & Enforcement Deterministik Per-Turn:**
  - **Sandboxed (`📦` — Default di DM & Grup):** Broad Read-Only non-sensitif (dapur bot `src/`, `.agents/`, `.env`, `data/`, `auth_info/`, `temp/media/`, `.ssh`, `.gemini` 100% DENY), Write hanya di `sandbox/sessions/<sessionId>`, dan env worker di-scrub otomatis.
  - **Mod Bot (`🛡️` — `!eai` / `!eagent`):** Dikelola Owner di SQLite via `!mod add/scope/remove` (global non-DM-Owner atau scoped per daftar chat). Dapat menjalankan moderasi harian (`!mute`, `!blockuser` user biasa, `!memory`, `!schedules`, `!trigger`, `!chats`, `!status`, `!usage`, `!end` sesi non-owner) dan broad read-only di luar sandbox, namun **100% dilarang deterministik menyentuh dapur/kode bot, DM pribadi Owner, `!admin`/`!sudo`/`!sadmin`, maupun setting global Owner**.
  - **Owner Bot (`🔒` `!admin` & `🔓` `!eai`/`!sadmin`/`!sudo`):** Akar kepercayaan *immutable* dari `.env`. Pada sesi Shared Elevated (`!eai`), **BridgeServer & `PreToolUse` Hook menegakkan rumus `effectiveTier = min(sessionTier, turnRole)` pada setiap turn** (non-owner otomatis turun ke `sandboxed` + shell/write diblokir deterministik; tidak lagi bergantung pada prompt LLM).
  - **Owner Approval Gate (`!gate`) & Audit/Alerts:** Mod Bot atau Agent yang mentok boundary/RBAC dapat mengajukan permintaan bersnapshot *immutable* melalui `wa_request_approval` (`POST /request-approval`), yang mengirim alert ke DM Owner dengan nomor urut slot aktif (`#1`, `#2`, ... yang otomatis bebas kembali setelah selesai/ditolak/expired). Owner menyetujui (`!gate <no> grant`, klaim atomik + eksekusi async di background) atau menolak (`!gate <no> veto [alasan]`). Seluruh aksi lintas-chat, moderasi Mod Bot, blokir hook, upaya eskalasi, dan lifecycle approval gate dicatat ke SQLite `audit_logs` (`!audit`) serta mengirim alert ke DM Owner (`!alerts on|off`).
  - **Kontrol Live Lintas-Chat (`--chat <jid>`):** Mendukung `!mute`, `!unmute`, `!model`, `!access`, `!groupstatus`, `!memory`, `!schedules`, `!trigger` langsung dari DM. Owner tetap bisa memicu AI di chat yang di-`!mute` (konsisten dengan mode `whitelist`) dan mendapat reserved slot sesi (`+1`).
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
| `!agent <prompt>` / `!ai <prompt>` | Semua | Memulai sesi chat AI baru secara paralel (default sandboxed `📦` di DM maupun grup). |
| *(Reply ke pesan AI)* | Semua *(atau Owner untuk sesi `🔒`)* | Melanjutkan sesi aktif (terkunci pada chat asal). Jika expired → 1x reaksi `❌` lalu listener dicabut. |
| `!help` | Semua | Menampilkan panduan penggunaan & daftar perintah sesuai role. |
| `!end` / `!cancel` | Semua / Mod / Owner | Menghentikan & menutup sesi aktif (Mod dapat menutup sesi user/mod dalam scope; tidak bisa menutup sesi Owner Elevated). |
| `!eai` / `!eagent <prompt>` | Owner (`🔓`) / Mod (`🛡️`) | Sesi shared elevated. Bagi Mod berjalan di tier `mod_shared` (tanpa dapur bot); bagi Owner menerapkan per-turn enforcement deterministik. |
| `!sadmin` / `!sudo <prompt>` | Owner *(semua bisa reply)* | Alias sesi `owner_shared` (`🔓`) khusus Owner. |
| `!admin <prompt>` / `!agent --elevated` | Owner | Memulai sesi elevated penuh di mana pun (DM/grup, terkunci `owner_only` `🔒`). Ditolak untuk Mod & User. |
| `!chats [filter]` / `!groups [query]` | Mod (scope) / Owner | Direktori JID chat & grup (DM pribadi Owner tersembunyi dari Mod). |
| `!mute [jid]` / `!unmute [jid]` | Mod (scope) / Owner | Menonaktifkan / mengaktifkan kembali respons bot di chat aktif atau target JID (tervalidasi). |
| `!blockuser <@tag\|nomor>` / `!unblockuser` | Mod / Owner | Memblokir / membuka blokir user (Mod dilarang memblokir Owner atau sesama Mod). |
| `!memory [--chat <jid>] [list\|del\|clear]` | Semua (`list`) / Mod & Owner (`del`/`clear`/lintas-chat) | Melihat/mengelola memori per-chat atau lintas-chat. |
| `!schedules [--chat <jid>] [list\|cancel]` | Semua (milik sendiri) / Mod & Owner | Melihat/membatalkan pengingat terjadwal. |
| `!trigger [--chat <groupJid>] ...` | Admin Grup / Mod / Owner | Mengatur pesan otomatis welcome/goodbye grup (mendukung lintas-grup dari DM). |
| `!groupstatus [--chat <jid>] [members\|admins\|off\|reset]` | Mod (scope) / Owner | Mengatur kebijakan Story Grup. |
| `!status` / `!sessions` | Mod (scope) / Owner | Menampilkan status gateway, sesi aktif (beserta `chatJid` & badge tier), pool, dan statistik DB. |
| `!usage [refresh\|raw]` | Mod / Owner | Menampilkan sisa kuota akun Antigravity (`agy usage --json`) lengkap dengan visualisasi emoji block bar, waktu reset WIB + hitung mundur, dan model aktif chat (non-blocking async + cache 30 detik). |
| `!audit [limit] [denied\|<aksi>]` | Mod (milik sendiri) / Owner (semua) | Melihat jejak audit aksi lintas-chat, moderasi, dan blokir keamanan. |
| `!mod [list\|add\|scope\|remove]` | Owner | Mengelola daftar dan scope Mod Bot di SQLite secara live. |
| `!gate [<no>\|<no> grant\|<no> veto [alasan]]` | Owner | Owner Approval Gate: daftar request `pending` (nomor urut aktif), lihat snapshot payload, setujui (eksekusi async), atau tolak. |
| `!alerts [on\|off\|status]` | Owner | Mengaktifkan/menonaktifkan alert keamanan & aksi Mod proaktif ke DM Owner. |
| `!model [--chat <jid>] [nama\|low\|medium\|high\|reset\|list]` | Owner | Melihat/mengubah model AI **independen per chat**. |
| `!ttl [off\|<durasi>\|reset]` | Owner | Mengatur TTL idle sesi secara live. |
| `!access [open\|whitelist\|allow [jid]\|disallow [jid]]` | Owner | Mengatur mode akses global & whitelist per chat. |
| `!flush [dry-run]` | Owner | Preview (`dry-run`) atau membersihkan paksa seluruh sesi idle & jejak `agy` milik bot. |

### Perintah CLI Operasional
```bash
npm run doctor              # Cek kesehatan 2 proses PM2, SQLite, IPC, disk, dan sentinel
npm run relogin             # Relogin cepat: timpa sesi lama -> Pairing Code -> restart wa-gateway
npm run relogin -- --status # Cek status logout sentinel (read-only)
npm run flush               # Bersihkan manual jejak sesi agy milik bot dari disk
npm run check               # Verifikasi sintaks seluruh modul src/
npm test                    # Jalankan automated test suite (node --test)
```

---

## Struktur Direktori v2

| Path | Deskripsi |
| :--- | :--- |
| `src/shared/` | Konfigurasi `zod` (`config.js`), Pino logger (`logger.js`), SQLite WAL + FTS5 (`db.js`), dan protokol Unix Socket IPC (`ipc-protocol.js`). |
| `src/gateway/` | **Process 1 (`wa-gateway`):** Baileys v7 socket, SQLite Auth Store, adaptive `bot_mode` & JID/LID resolver, lazy media + async `ffmpeg`, presence manager, RPC actions, dan logout guard. |
| `src/agent-daemon/` | **Process 2 (`agent-daemon`):** Multi-prefix router, parallel session manager + sliding TTL, pre-warm `agy` pool, hybrid feedback controller, Bearer-token HTTP bridge, Owner Approval Gate (`approval-gate.js`), monitor kuota `agy` (`usage.js`), dan 24/7 history cleaner. |
| `src/mcp/` | Stdio MCP server v2 (`wa-mcp-server.js`) dengan 37 tools Baileys-aware (termasuk Control Plane & `wa_request_approval`). |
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
- **[`docs/06-RBAC-AND-CONTROL-PLANE.md`](./docs/06-RBAC-AND-CONTROL-PLANE.md)** — Spesifikasi lengkap RBAC v2.2 (User vs Group Admin vs Mod Bot vs Owner Bot), enforcement deterministik per-turn, proteksi dapur bot, Chat Discovery, Owner Control Plane, dan Audit/Alerts.
