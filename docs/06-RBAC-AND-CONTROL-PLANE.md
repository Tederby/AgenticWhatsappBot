# AgenticWhatsappBot v2.2 — RBAC, Mod Bot, Control Plane & Security Hardening

> **Version:** 2.2.0  
> **Status:** Authoritative Reference  
> **Key Modules:** `src/shared/rbac.js`, `src/agent-daemon/sandbox-guard-hook.js`, `src/agent-daemon/bridge-server.js`, `src/agent-daemon/router.js`, `src/agent-daemon/usage.js`, `src/agent-daemon/owner-alerts.js`, `src/agent-daemon/agy-pool.js`, `src/shared/db.js`, `src/mcp/wa-mcp-server.js`

---

## 1. Two-Axis RBAC Model (Strict Separation of Duties)

Hak akses dibagi secara ortogonal ke dalam **dua sumbu independen**:

1. **Bot Role (Global / Scoped pada Bot):**
   - **`user` (Tier 0):** Peserta reguler; berjalan pada mode `sandboxed` (`📦`) dan terkunci ke chat aktif.
   - **`mod` (Tier 1 — Mod Bot):** Moderator operasional harian yang dikelola Owner secara live di tabel SQLite `bot_roles` (`!mod add/scope/remove` atau `wa_admin_roles`). Dapat ber-scope `global` (semua chat **kecuali DM pribadi Owner**) atau `chats` (daftar JID spesifik). Diberi akses `!eai`/`!eagent` (`mod_shared` `🛡️`) dan broad read-only di luar sandbox, namun **100% dilarang secara deterministik menyentuh dapur/kode bot, `!admin`/`!sadmin`/`!sudo`/`--elevated`, setting global Owner, maupun DM pribadi Owner**.
   - **`owner` (Tier 2 — Owner Bot):** Akar kepercayaan *immutable* yang hanya bersumber dari `.env` (`OWNER_JIDS` / `OWNER_LIDS`) + `lid_map`. Tidak bisa di-demote atau diblokir melalui DB/WhatsApp.
2. **WhatsApp Group Role (Live per-turn via `sock.groupMetadata`):**
   - `member` vs `admin` / `superadmin`.
   - Aksi moderasi native WhatsApp (`wa_group_admin`, `wa_pin_message` di grup) **selalu mewajibkan pengirim turn aktif DAN bot sama-sama berstatus Admin Grup WhatsApp** pada grup target (diverifikasi live `forceRefresh: true`), termasuk saat dipanggil lintas-grup oleh Owner/Mod dari DM.

---

## 2. Permission Matrix (User vs Group Admin vs Mod Bot vs Owner Bot)

| Kapabilitas / Tool | User | Group Admin (WA) | Mod Bot (`mod`) | Owner Bot (`owner`) |
| :--- | :---: | :---: | :---: | :---: |
| `!ai` / `!agent` (`sandboxed` `📦`) | ✅ Chat aktif | ✅ Chat aktif | ✅ Chat aktif | ✅ Chat aktif |
| `!eai` / `!eagent` | ❌ `🔒` | ❌ `🔒` | ✅ `mod_shared` (`🛡️`, dalam scope) | ✅ `owner_shared` (`🔓`) |
| `!sadmin` / `!sudo` | ❌ `🔒` | ❌ `🔒` | ❌ `🔒` | ✅ `owner_shared` (`🔓`) |
| `!admin` / `!agent --elevated` | ❌ `🔒` | ❌ `🔒` | ❌ `🔒` | ✅ `owner_admin` (`🔒`) |
| Read file non-sensitif di luar sandbox | ✅ (RO) | ✅ (RO) | ✅ (RO, **non-dapur**) | ✅ Full |
| Read/Write "Dapur Bot" (`src/`, `.agents/`, `AGENTS.md`, `package.json`, `ecosystem.config.*`, `test/`, `.git/`, `logs/`, `.env*`, `data/`, `auth_info/`, `temp/media/`) | ❌ DENY | ❌ DENY | ❌ **100% DENY** | ✅ (`!admin` / turn Owner) |
| Write file di luar `sandbox/sessions/<id>` | ❌ DENY | ❌ DENY | ❌ **100% DENY** | ✅ (turn Owner) |
| `wa_list_chats` / `wa_list_groups` / `!chats` / `!groups` | ❌ `403` | ❌ `403` | 🟨 Scope Mod (**DM Owner hidden**) | ✅ Semua chat/grup |
| `wa_status` / `!status` / `!sessions` | ❌ `403` | ❌ `403` | 🟨 Ringkasan + sesi dalam scope | ✅ Full telemetry |
| `!usage [refresh\|raw]` | ❌ | ❌ | ✅ Kuota `agy` (RO, cache 30d, diaudit) | ✅ Kuota `agy` (RO, cache 30d, diaudit) |
| `!mute` / `!unmute` / `!groupstatus` / `!trigger` (`--chat <jid>`) | ❌ | 🟨 `!trigger` grupnya | 🟨 Chat dalam scope (bukan DM Owner) | ✅ Semua chat |
| `!blockuser` / `!unblockuser` | ❌ | ❌ | 🟨 Hanya user biasa (anti-block Owner/Mod) | ✅ Semua non-owner |
| `!end` / `!cancel` / `wa_admin_sessions` | 🟨 Sesi sendiri | 🟨 Sesi sendiri | 🟨 Sesi `user`/`mod` di scope (dilarang kill sesi Owner Elevated) | ✅ Semua sesi |
| `wa_memory_*` / `!memory` (lintas-chat via `chatJid`/`--chat`) | 🟨 Chat aktif | 🟨 + `protected` di grupnya | 🟨 Chat dalam scope (+ `protected`) | ✅ Semua chat |
| `wa_schedule_*` / `!schedules` (lintas-chat) | 🟨 Chat aktif, milik sendiri | 🟨 + cancel di grupnya | 🟨 Chat dalam scope | ✅ Semua chat |
| `wa_group_admin` & `wa_pin_message` grup | ❌ | ✅ Grup aktif | 🟨 Lintas-grup dalam scope **HANYA jika Live Group Admin** | 🟨 Lintas-grup **HANYA jika Live Group Admin** |
| `!model`, `!ttl`, `!access`, `!flush`, `!mod`, `!alerts`, `!gate`, `wa_admin_roles` | ❌ | ❌ | ❌ (Owner-only) | ✅ Full |
| `!audit` / `wa_admin_audit` | ❌ | ❌ | 🟨 Log miliknya sendiri | ✅ Semua log |

---

## 3. Deterministic Per-Turn Security Architecture

### 3.1 Effective Privilege Formula
Baik `BridgeServer` (`src/agent-daemon/bridge-server.js`) maupun `PreToolUse` Hook (`src/agent-daemon/sandbox-guard-hook.js`) menegakkan:

$$\text{effectiveTier} = \min(\text{sessionTier},\; \text{turnSender.botRole})$$

- Saat proses `agy` berjalan pada sesi `owner_shared` (`!eai` Owner), setiap kali sebuah tool hendak dieksekusi, `sandbox-guard-hook.js` melakukan query ke `GET http://127.0.0.1:${INTERNAL_BRIDGE_PORT}/internal/turn-policy` memakai `AGY_SESSION_TOKEN` (timeout 400ms, **fail-closed** ke `sandboxed`).
- Jika turn aktif berasal dari `[User]` (atau `[Mod Bot]`) di dalam sesi `owner_shared`:
  - `SHELL_TOOLS` (`run_command`, `bash`, `shell`) **100% diblokir deterministik** (mencegah bypass interpreter di `botRoot`).
  - `WRITE_TOOLS` diblokir deterministik untuk `[User]` dan dibatasi ke `sandboxDir` untuk `[Mod Bot]`.
  - Seluruh akses `BridgeServer` lintas-chat, `wa_status`, `wa_list_chats`, dan `wa_admin_*` langsung ditolak sesuai `effectiveTier`.

### 3.2 Worker Process Hardening (`agy-pool.js`)
- **3 Profil Runtime:** `sandboxed` (`cwd = sandboxDir`), `mod_elevated` (`cwd = sandboxDir`, `AGY_SESSION_MODE=mod_elevated`), dan `elevated` (`cwd = rootDir`, khusus Owner).
- **Env Scrubbing:** Proses `sandboxed` dan `mod_elevated` dijalankan melalui `buildScrubbedWorkerEnv()` yang menyaring keluar seluruh variabel `.env` sensitif (`IPC_SHARED_SECRET`, `TELEGRAM_BOT_TOKEN`, `ALERT_WEBHOOK_URL`, `OWNER_JIDS`, API key kustom, dll.).
- **Optional OS UID/GID Drop:** Mendukung `WORKER_UID` & `WORKER_GID` pada `.env` bila operator ingin mengisolasi proses non-owner pada user Linux terpisah.

### 3.3 Hardening Invariants Tambahan (v2.2)
1. **Anti Cross-Chat Session Hijacking:** Pesan yang dikirim lintas-chat oleh sesi Elevated tidak pernah diikat ke `session_messages` sesi asal, dan `router.js` memverifikasi kesesuaian `boundSession.chatJid` terhadap `msg.chatJid` (via LID↔PN equivalence) sebelum melanjutkan sesi.
2. **Bot Message Ownership (`fromMe === true`):** `wa_delete_message` dan `wa_edit_message` memverifikasi kepemilikan bot baik di `BridgeServer` maupun `wa-gateway/actions.js` sehingga non-admin tidak bisa menghapus pesan member lain.
3. **Fail-Closed Media & Forward Scope:** `wa_get_media` dan `wa_forward_message` meneruskan `expectedChatJids` ke `wa-gateway` agar pesan yang hanya ada di `messageStore` in-memory tetap tervalidasi lintas-chat.
4. **Penghapusan `temp/media` dari Media Boundary Non-Owner:** Mode `sandboxed` dan `mod` hanya boleh mengirim media dari `ctx.sandboxDir` miliknya sendiri (media masuk sudah di-stage otomatis ke `inbox/`).
5. **Konsistensi Mute, Blockuser & Scheduler:**
   - Owner secara konsisten melewati `!mute` (sama seperti mode `whitelist`).
   - Built-in command non-owner/non-mod (`!help`, `!memory`, `!schedules`, `!trigger`) kini terblokir bila user di-`!blockuser`, chat di-`!mute`, atau di luar `whitelist`.
   - `MessageScheduler.tick()` membatalkan pengingat jatuh tempo bila chat target sedang `muted` atau pembuatnya sudah di-`blockuser`.
   - `isUserBlocked`, `getChatSettings`, dan `cancelOrEndSession` menggunakan resolusi ekivalensi `LID ↔ PN`.
   - Owner mendapat overflow reserved session slot (`OWNER_RESERVED_SESSION_SLOTS=1`) agar tidak pernah terkunci oleh trafik user.

---

## 4. SQLite Additions (`data/bot.db`)

- **`chats`:** Direktori chat & grup (`chat_jid`, `chat_alt`, `is_group`, `name`, `participant_count`, `bot_is_admin`, `last_message_at`, `last_sender_name`) yang disinkronkan otomatis oleh `wa-gateway`.
- **`bot_roles`:** Registrasi Mod Bot (`user_jid`, `user_lid`, `role`, `scope_type`, `allowed_chats_json`, `added_by`, `note`, `revoked_at`).
- **`audit_logs`:** Jejak audit (`timestamp`, `actor_jid`, `actor_name`, `actor_role`, `source_chat_jid`, `target_chat_jid`, `channel`, `action`, `params_summary`, `outcome`, `reason`, `session_id`).
- **`approval_requests`:** Antrean Owner Approval Gate (`id`, `slot_no`, `status`, `requester_jid`, `requester_role`, `source_chat_jid`, `source_session_id`, `action_type`, `summary`, `payload_json`, `veto_reason`, `created_at`, `expires_at`, `resolved_at`) dengan snapshot payload immutable, nomor urut slot aktif reusable (`idx_approval_active_slot` pada `status IN ('pending', 'granted')`), dan klaim atomik (`claimApprovalForGrant`).
- **`sessions.session_tier`:** Migrasi kolom non-destruktif (`sandboxed` | `mod_shared` | `owner_shared` | `owner_admin`).

---

## 5. Proactive Owner DM Alerts (`OwnerAlertNotifier`) & Owner Approval Gate (`!gate`)

Notifikasi ringkas & ter-throttle (`OWNER_ALERT_THROTTLE_MS`, default 15 detik) dikirim ke `OWNER_JIDS[0]` (toggle live via `!alerts on|off`) pada kejadian berikut:
- `PreToolUse` hook memblokir percobaan akses dapur/rahasia/eskalasi (`POST /internal/hook-audit`).
- Upaya eskalasi perintah (`!admin`/`!sudo`/`!eai` ditolak oleh router).
- Mod Bot menjalankan aksi moderasi (`mute`, `unmute`, `blockuser`, `memory clear`, `wa_group_admin`) atau mengirim pesan lintas-chat.

### Owner Approval Gate (`!gate` — `src/agent-daemon/approval-gate.js`)
- **Command Owner-only:** `!gate` (daftar pending), `!gate <no>` (lihat snapshot payload), `!gate <no> grant` (klaim atomik & eksekusi async di background), `!gate <no> veto [alasan]` (tolak & beri notifikasi ke chat asal).
- **Nomor Urut Slot Aktif (`slot_no`):** Nomor `#1`, `#2`, `#3` hanya direservasi selama request berstatus `pending` atau sedang dieksekusi (`granted`). Begitu request selesai (`executed` / `failed`), ditolak (`vetoed`), atau kedaluwarsa (`expired`), nomor slot langsung bebas untuk request baru tanpa menggeser nomor request aktif lain — sementara primary key internal `id` tetap unik untuk jejak audit.
- **Akses Pengajuan:** Tidak terbuka via command chat user biasa; hanya dibuat oleh Mod Bot / Agent via MCP tool `wa_request_approval` (`POST /request-approval` di `BridgeServer`, rate-limit maks 2/turn) atau eskalasi internal dengan snapshot payload immutable (`cross_chat_send`, `tool_action`, `escalated_prompt`).
- **Anti Double-Exec & Anti Self-Approval:** `claimApprovalForGrant` menggunakan atomic SQLite `UPDATE ... WHERE slot_no = ? AND status = 'pending' AND expires_at > ? RETURNING *`; `BridgeServer` tidak mengekspos endpoint grant/veto.
- **Audit Trail:** Seluruh lifecycle (`request_created`, `request_granted`, `request_vetoed`, `request_executed`) dicatat otomatis ke `audit_logs`.
