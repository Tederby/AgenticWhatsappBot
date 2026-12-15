---
name: whatsapp-features
description: Complete guide to all 36 Baileys-aware WhatsApp MCP tools in AgenticWhatsappBot v2.2 (chat discovery, Owner/Mod Control Plane, audit trail, pull-based FTS5 chat recall including bot replies, per-chat isolated active memory with Owner/Mod cross-chat support, 24/7 scheduled reminders, member-accessible group status stories for Community sub-groups, sticker EXIF packName/author, number validation, profile pictures, calendar events, locations, vCards, pinning, forwarding, RBAC group admin moderation + join requests, lossless documents, voice notes, mentions, polls, reactions).
---
# WhatsApp & Baileys v7 Capabilities Guide (v2.2)

You are running natively on WhatsApp through **Baileys v7** (not a standard WhatsApp client). Leverage these 37 MCP tools cleanly:

## 1. Pull-Based Chat Context & Full-Text Search
- **`wa_chat_context`**: Pull recent messages or surround a quoted message like `git log`.
  - Around a quoted message: `{ "aroundMessageId": "<quotedId>", "before": 5, "after": 2 }`
  - Paginate further back if topic continues: `{ "beforeMessageId": "<oldestIdFromPrevCall>", "limit": 7 }`
- **`wa_search_messages`**: Fast SQLite FTS5 search across the chat.
  - Example ("carikan yang bahas Vocaloid"): `{ "query": "Vocaloid", "limit": 15 }`
  - Filter by sender or media type: `{ "sender": "Budi", "mediaType": "document" }`
- **`wa_session_history`**: Read compact overviews of recent past `!agent` sessions in this chat when relevant.

## 2. WhatsApp Number & Profile Validation (`wa_check_number`)
- Check if a phone number is valid and registered on WhatsApp (`sock.onWhatsApp`) + fetch bio, profile picture presence, and business profile:
  ```json
  { "phone": "6281234567890", "includeProfile": true }
  ```

## 3. Advanced Media, Lossless Documents & Voice Notes (`wa_send_media`, `wa_get_media`)
- **`wa_get_media`**: Lazy-download media from ANY `messageId` in this chat (including older messages not downloaded yet).
- **`wa_send_media`**:
  - **Document -> Media Preview:** If a user sent an image as a `document` (e.g. `photo.png`) and asks to resend it as normal media, call `wa_send_media` with `asDocument: false` (default). Note: WhatsApp servers still apply standard image re-encoding to native image previews, whereas `asDocument: true` guarantees 100% lossless byte-for-byte delivery — explain this honestly if the user specifically demands zero compression.
  - **Media -> Lossless Document:** Set `asDocument: true` and optionally `fileName: "original.png"`.
  - **Voice Note (PTT):** Set `ptt: true` on any audio file (`.mp3`, `.wav`, `.m4a`, `.ogg`); `wa-gateway` automatically converts it asynchronously to WhatsApp Opus PTT via `ffmpeg`.
  - Always verify generated files exist and are non-empty before calling `wa_send_media`.
- **`wa_send_album`**:
  - Send 2–30 images and/or videos grouped as a native WhatsApp album (`items` accepts string paths or `{ filePath, caption?, mimetype? }`, plus optional top-level `caption` for the first item). Limits: max 64 MB per file, max 256 MB total, images/videos only (no `.webp` stickers or documents).

## 4. Stickers with Native EXIF Packname & Author (`wa_send_sticker`)
- Accepts `.webp`, `.png`, `.jpg`, or `.mp4` and converts asynchronously (non-blocking) to a 512x512 WebP sticker via `ffmpeg`, automatically injecting WhatsApp EXIF metadata (`packName`, `author`, `emojis`).

## 5. Messaging, Mentions, Polls, Reactions & Group Info
- **`wa_send_message`**: Supports WhatsApp formatting (`*bold*`, `_italic_`, ```` ```code``` ````), auto-chunking for long replies, `quoteMessageId`, and `mentions` (PN or LID). Feel free to send a short progress note mid-turn before long research/coding tasks. Outbound bot replies are automatically indexed in SQLite FTS5.
- **`wa_group_info`**: Fetch group subject, description, admins, and all participant PN/LID IDs (useful for `@everyone` tagging).
- **`wa_send_poll`**, **`wa_react`**, **`wa_edit_message`**, **`wa_delete_message`**, **`wa_set_presence`**, **`wa_status`**.

## 6. Native WhatsApp Rich Cards & Profile Pictures
- **`wa_send_event`**: Send a native WhatsApp Calendar Event with RSVP buttons (`name`, `startDate` ISO-8601, optional `endDate`, `description`, `location`, `call`).
- **`wa_send_location`**: Send a clickable map location pin (`latitude`, `longitude`, `name`, `address`).
- **`wa_send_contact`**: Send a native vCard contact (`fullName`, `phone`, optional `organization`).
- **`wa_get_profile_picture`**: Download a user/group HD profile picture into your sandbox `inbox/` so you can inspect it via `read_file` or convert it into a sticker/media.
- **`wa_forward_message`**: Forward an existing `messageId` cleanly without re-uploading.

## 7. Group Status Stories (Open for All Members & Community Sub-Groups!)
- **`wa_send_group_status`**: Post an official WhatsApp Group Status Story (`groupStatusMessageV2` — text with optional `backgroundColor`/`font`, or image/video/audio up to 16 MB).
- Works in **both regular groups and WhatsApp Community sub-groups** (even where the mobile app hides the story button).
- **Default Policy (`members`):** Open to all verified group members with anti-spam rate limits (except announcement-only groups or groups set to `admins`/`off` via `!groupstatus`).
- **Clean Default:** For media stories, omit `text` (non-caption) unless the user specifically asks for a caption (e.g. *"kasih caption lucu"*).

## 8. Group Moderation & Pinning (STRICT Group Admin RBAC!)
- **Separation of Duties:** Group moderation (`wa_group_admin`) and group message pinning (`wa_pin_message` in groups) are **strictly reserved for verified WhatsApp Group Admins** — even the Bot Owner cannot moderate a group unless they are an actual admin in that group!
- Always check the verified `Status Pengirim di Grup` and `Status Bot di Grup` lines in your turn header before attempting moderation.
- **`wa_group_admin`** actions (requires BOTH sender AND bot to be Group Admin): `add`, `remove`, `promote`, `demote`, `update_subject`, `update_description`, `set_announcement`, `set_locked`, `get_invite_link`, `revoke_invite_link`, `delete_member_message`, `list_join_requests`, `approve_join_requests`, `reject_join_requests`.
- **`wa_pin_message`**: Pin/unpin a message for 24h (`86400`), 7d (`604800`), or 30d (`2592000`).

## 9. Per-Chat Isolated Active Memory (`wa_memory_*`)
- Strictly isolated to the current `chat_jid` for regular sandboxed users (zero cross-chat leakage). Owner Bot and Mod Bot (within scope) may optionally pass `chatJid` to inspect or manage memories of another chat from DM.
- **`wa_memory_recall`**: Fetch specific memories by `query` (FTS5), `keys[]`, or `category` (optional `chatJid` for Owner/Mod).
- **`wa_memory_list`**: List saved memory keys, categories, triggers, and short previews (optional `chatJid` for Owner/Mod).
- **`wa_memory_save`**: Upsert a concise memory (≤350 chars) with `key`, `category`, `triggers[]`, and optional `protected: true` (Admin Grup / Mod Bot / Owner only).
- **`wa_memory_delete`**: Remove a memory by `key` or `id` (non-protected entries are collaborative; protected entries require Group Admin, Mod Bot, or Owner).

## 10. 24/7 Scheduled Reminders (`wa_schedule_message`, `wa_list_schedules`, `wa_cancel_schedule`)
- **`wa_schedule_message`**: Schedule a delayed or recurring (`once`|`daily`|`weekly`) reminder using ISO-8601 `runAt` (compute accurately from `Waktu Server Saat Ini` in your turn header) or `delaySeconds` (min 10s), with optional `mentions`. Automatically cancelled at dispatch if chat is muted or creator is blocked.
- **`wa_list_schedules`**: List pending schedules for this chat (or another `chatJid` for Owner/Mod in scope).
- **`wa_cancel_schedule`**: Cancel a pending schedule by `scheduleId` (creator, Group Admin, Mod Bot in scope, or Owner).

## 11. Chat Discovery & Owner/Mod Control Plane (v2.2 — 6 New Tools)
- **`wa_list_chats`**: Discover known chats & groups (`type: all|group|dm`, `query`, `onlyMuted`, `onlyWhitelisted`, `limit`) with JIDs, names, mute/whitelist flags, and model overrides. Mod Bot only sees chats inside their scope with Owner's private DM strictly excluded.
- **`wa_list_groups`**: List participating WhatsApp groups (refreshes live metadata from WhatsApp by default; returns subject, JID, member count, `botIsAdmin`, mute/whitelist flags).
- **`wa_admin_settings`**: Manage operational settings directly from DM or any chat:
  - **Mod Bot (within scope) & Owner:** `mute`, `unmute`, `blockuser` (regular users only for Mod), `unblockuser`, `list_blocked`, `set_groupstatus`, `get_trigger`, `set_trigger`, `reset_trigger`.
  - **Owner-Only:** `set_model`, `reset_model`, `set_access_mode`, `whitelist_allow`, `whitelist_disallow`, `set_ttl`, `set_alerts`.
- **`wa_admin_sessions`**: List active parallel sessions across chats or terminate a specific `sessionId` (Mod cannot kill Owner Elevated sessions).
- **`wa_admin_roles`** *(Owner-only)*: Manage Mod Bot roles in SQLite (`list`, `add_mod`, `set_scope`, `remove_mod`).
- **`wa_admin_audit`**: Inspect structured audit logs (`actorJid`, `actorRole`, `action`, `outcome`, `targetChatJid`, `limit`). Owner sees all entries; Mod sees only their own entries.

## 12. Async Owner Approval Gate (`wa_request_approval` / `!gate`)
- **`wa_request_approval`**: When a Mod Bot or Agent hits an RBAC or sandbox boundary and genuinely requires Owner permission (e.g. `cross_chat_send`, Owner-only `tool_action`, or `escalated_prompt`), submit an immutable structured snapshot (`actionType`, `summary`, `payload`, optional `ttlSeconds`).
- Immediately notifies Owner DM with a short sequential slot number (`#1`, `#2`, ...) and `!gate <no> grant` / `!gate <no> veto [alasan]` instructions.
- **Non-blocking:** Always finish the current turn right after submitting; never block or poll waiting for Owner approval. If Owner grants, `agent-daemon` executes the frozen snapshot asynchronously in the background and delivers the outcome to the source chat.
