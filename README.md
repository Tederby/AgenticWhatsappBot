# AgenticWhatsappBot

`AgenticWhatsappBot` adalah platform AI agent otonom berbasis Google Antigravity CLI (`agy`) yang terintegrasi secara native dengan WhatsApp melalui Baileys v7 dan Model Context Protocol (MCP). Bot ini tidak sekadar meneruskan teks ke LLM, melainkan menjalankan agent yang sadar akan konteks WhatsApp, bekerja di workspace sandbox terisolasi, memanggil tool WhatsApp secara eksplisit (pesan, dokumen dengan MIME type akurat, stiker, poll, reaksi, status mengetik, edit pesan), serta memiliki batas privilege yang jelas antara Owner dan pengguna lain.

---

## Fitur Utama

- **Arsitektur 3-Tier & Warm `stream-json` Pool:** Menggunakan model default seri **Gemini 4 Hydrogen** (`gemini-4-hydrogen-low` untuk Dispatcher & Supervisor, `gemini-4-hydrogen-medium` untuk Heavy Worker). Tier 1 mempertahankan proses `agy` hangat via `--input-format stream-json --output-format stream-json` plus 1 standby pre-warmed sehingga latensi respons turun dari ~18-21 detik (cold-start) menjadi ~2 detik per turn.
- **Dual-Lane Concurrency (Ringan + 3 Tugas Berat Paralel):** Pesan ringan berjalan paralel lintas chat di Fast Lane, sedangkan tugas berat (buat dokumen `.docx`/`.pdf`, `git clone`, analisis repo, script, download media) berjalan hingga 3 worker paralel di Heavy Worker Pool dengan antrean FIFO berprioritas Owner dan Fast-Path routing untuk permintaan berat yang jelas.
- **Feedback "AI Sedang Berpikir" Real-Time:** Menggabungkan indikator mengetik otomatis (`composing` heartbeat per-chat), reaksi emoji bertahap, serta live-edited status bubble (`edit_message`) yang memperbarui progres eksekusi tool secara langsung di satu pesan tanpa memenuhi chat.
- **12 Native WhatsApp MCP Tools:** Agent memanggil tool terstruktur melalui stdio MCP (`wa_send_message`, `wa_send_media`, `wa_send_sticker`, `wa_edit_message`, `wa_delete_message`, `wa_send_poll`, `wa_set_presence`, `wa_group_info`, `wa_react`, `wa_read_logs`, `wa_get_media`, `wa_status`).
- **Media Akurat & Konteks Quoted Media:** Resolusi MIME type otomatis untuk dokumen (`.docx`, `.pdf`, `.xlsx`, `.pptx`, `.zip`, `.csv`, `.json`, dll.), dukungan `asDocument` (tanpa kompresi) dan `ptt` (voice note), konversi stiker otomatis via `ffmpeg`, serta pengunduhan otomatis media dari pesan yang di-reply/quote.
- **Isolasi Privilege Owner vs. Non-Owner:**
  - **Owner:** Akses penuh ke workspace, folder proyek persisten `sandbox/projects/`, meta-coding terkontrol pada `whatsapp/` (di branch `agent/*`), prioritas antrean tertinggi, dan seluruh perintah administrasi.
  - **Non-Owner:** Dijalankan dengan `agy --sandbox`, working directory terkunci di ephemeral `sandbox/runs/<taskId>`, timeout lebih ketat, serta pembatasan chat via `AGY_ALLOWED_CHAT_JID` agar tidak dapat mengirim pesan atau membaca log chat lain.
- **History `agy` Bersih & Flush Terkendali:** Setiap sesi `agy` yang dibuat bot dicatat di `logs/bot-agy-sessions.json`. Pembersihan otomatis (`AGY_HISTORY_MODE=auto`) maupun manual (`AGY_HISTORY_MODE=manual` + `!flush` / `npm run flush`) hanya menghapus sesi milik bot di `brain/`, `conversations/`, dan `annotations/` tanpa pernah menyentuh chat `agy` pribadi milik Owner.

---

## Prasyarat

- **Node.js** `>= 20.0.0` (ESM)
- **Antigravity CLI (`agy`)** terpasang dan sudah terautentikasi di host/container
- **Git** dan **FFmpeg** (untuk konversi stiker & pemrosesan media)
- **PM2** (disarankan untuk operasional 24/7)

---

## Quick Start

### 1. Instalasi & Verifikasi

```bash
git clone <repository-url> AgenticWhatsappBot
cd AgenticWhatsappBot
npm install
npm run check
```

### 2. Konfigurasi Lingkungan (`.env`)

Salin template konfigurasi dan sesuaikan nilainya:

```bash
cp .env.example .env
```

Variabel utama yang perlu diisi:

```env
BOT_MODE=self
OWNER_JIDS=628xxxxxxxxxx@s.whatsapp.net
PAIRING_PHONE_NUMBER=628xxxxxxxxxx
TRIGGER_PREFIX=!agent
ALLOW_MENTION_TRIGGER=true
ALLOW_OWNER_DM_DIRECT=true

# Model Gemini 4 Hydrogen
DISPATCHER_MODEL=gemini-4-hydrogen-low
DISPATCHER_EFFORT=low
WORKER_MODEL=gemini-4-hydrogen-medium
WORKER_EFFORT=medium
SUPERVISOR_MODEL=gemini-4-hydrogen-low
SUPERVISOR_EFFORT=low

# Concurrency, Warm Pool & Feedback
MAX_CONCURRENT_WORKERS=3
MAX_CONCURRENT_FAST_TURNS=5
USE_WARM_DISPATCHER=true
PREWARM_STANDBY=true
ENABLE_LIVE_STATUS_BUBBLE=true

# Kebersihan History agy ('auto' = bersih otomatis, 'manual' = simpan sampai !flush)
AGY_HISTORY_MODE=auto
CLEANUP_AGY_HISTORY=true
```

Pastikan konfigurasi MCP `.agents/mcp_config.json` terbaca oleh `agy` (atau salin ke `~/.gemini/config/mcp_config.json` jika lingkungan Linux container membutuhkannya).

### 3. Autentikasi Awal WhatsApp (Pairing Code)

```bash
node whatsapp/index.js
```

Masukkan Pairing Code yang tampil di terminal melalui **WhatsApp > Linked Devices > Link with phone number**. Setelah muncul pesan koneksi berhasil, hentikan dengan `Ctrl+C` (kredensial tersimpan di `auth_info/`).

### 4. Menjalankan Bot 24/7 dengan PM2

Gunakan `--no-autorestart` agar protokol Exit Code `42` (`DisconnectReason.loggedOut`) tidak memicu loop restart otomatis saat sesi WhatsApp dicabut:

```bash
pm2 start core/orchestrator.js --name agentic-wa-bot --no-autorestart
pm2 save
```

Untuk menerapkan perubahan `.env` di kemudian hari:

```bash
pm2 restart agentic-wa-bot --update-env
```

---

## Perintah Bawaan WhatsApp

| Perintah | Akses | Fungsi |
| :--- | :--- | :--- |
| `!status` | Owner | Menampilkan status socket, model aktif, kondisi Warm Pool, slot Fast/Heavy, antrean, mode history `agy`, dan uptime. |
| `!jobs` | Semua User | Menampilkan daftar tugas berat yang sedang berjalan di 3 slot worker beserta antrean yang menunggu. |
| `!cancel` | Semua User | Membatalkan tugas berat aktif atau antrean milik pengirim sendiri. Owner dapat menggunakan `!cancel <taskId>`. |
| `!flush` / `!flush force` | Owner | Membersihkan sesi `agy` milik bot dari `brain/`, `conversations/`, dan `annotations/` (`force` tidak langsung membuat standby baru). |
| `!purge` | Owner | Menjadwalkan compaction Supervisor untuk memperbarui `overview.md` dan mereset sesi Owner. |
| `!abort` | Owner | Menghentikan seluruh worker berat aktif dan mengosongkan antrean tugas berat. |
| `!restart-wa` | Owner | Memulai ulang child process socket Baileys tanpa menghentikan orchestrator. |

Perintah CLI tambahan di terminal host:

```bash
npm run check   # Verifikasi sintaks seluruh modul core/ dan whatsapp/
npm run flush   # Flush manual seluruh sesi agy milik bot dari disk
```

---

## Struktur Direktori

| Path | Deskripsi |
| :--- | :--- |
| `core/` | Master orchestrator, warm `agy` runner, stdio WhatsApp MCP server, Supervisor compactor, konfigurasi, dan utilitas CLI flush. |
| `whatsapp/` | Child process Baileys v7 (socket, Pairing Code, JID/LID resolver, media/MIME handler, presence heartbeat, logging). |
| `sandbox/` | Workspace kerja agent: `sandbox/runs/<taskId>` (ephemeral per task), `sandbox/projects/` (persisten khusus Owner), `sandbox/payloads/`. |
| `temp/media/` | Penyimpanan sementara media masuk (auto-cleanup TTL 24 jam dan kuota 200 MB). |
| `logs/` | Log pesan (`messages.jsonl`), cache pemetaan JID/LID (`lid-cache.json`), dan registry sesi bot (`bot-agy-sessions.json`). |
| `auth_info/` | Kredensial sesi multi-device WhatsApp (tidak pernah diakses oleh AI). |
| `docs/` | Spesifikasi teknis lengkap arsitektur, IPC, MCP, Baileys, dan operasional. |

---

## Dokumentasi Teknis (`docs/`)

Seluruh detail arsitektur, kontrak IPC, skema MCP, mekanisme Baileys, dan panduan deployment terdokumentasi di direktori `docs/`:

- **[`docs/README.md`](./docs/README.md)** — Indeks dokumentasi dan matriks acuan cepat.
- **[`docs/01-OVERVIEW.md`](./docs/01-OVERVIEW.md)** — Visi sistem, mode nomor (`self` vs `dedicated`), trigger, model 3-tier, dan batas keamanan.
- **[`docs/02-ARCHITECTURE.md`](./docs/02-ARCHITECTURE.md)** — Matriks hak akses direktori, topologi proses, kontrak JSON IPC, Dual-Lane concurrency, dan diagram alur data.
- **[`docs/03-AGY-AND-MCP.md`](./docs/03-AGY-AND-MCP.md)** — Protokol `agy` Warm `stream-json`, konfigurasi model Hydrogen, isolasi `--sandbox`, spesifikasi 12 MCP tools, dan mekanisme flush history bot.
- **[`docs/04-WHATSAPP-BAILEYS.md`](./docs/04-WHATSAPP-BAILEYS.md)** — Implementasi Baileys v7, JID/LID resolver, resolusi MIME, quoted media, presence heartbeat, dan aturan meta-coding.
- **[`docs/05-ORCHESTRATOR-SUPERVISOR.md`](./docs/05-ORCHESTRATOR-SUPERVISOR.md)** — Master orchestrator, Heavy Worker Pool, Supervisor compactor (`overview.md`), perintah bawaan, dan runbook deployment Linux/PM2.
