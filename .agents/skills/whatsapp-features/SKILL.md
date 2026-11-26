---
name: whatsapp-features
description: Complete guide to all 30 Baileys-aware WhatsApp MCP tools in AgenticWhatsappBot v2.1 (pull-based FTS5 chat recall including bot replies, per-chat isolated active memory, 24/7 scheduled reminders, member-accessible group status stories for Community sub-groups, sticker EXIF packName/author, number validation, profile pictures, calendar events, locations, vCards, pinning, forwarding, RBAC group admin moderation + join requests, lossless documents, voice notes, mentions, polls, reactions).
---
# WhatsApp & Baileys v7 Capabilities Guide (v2.1)

You are running natively on WhatsApp through **Baileys v7** (not a standard WhatsApp client). Leverage these 30 MCP tools cleanly:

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
- Strictly isolated to the current `chat_jid` (zero cross-chat leakage).
- **`wa_memory_recall`**: Fetch specific memories by `query` (FTS5), `keys[]`, or `category`.
- **`wa_memory_list`**: List saved memory keys, categories, triggers, and short previews in this chat.
- **`wa_memory_save`**: Upsert a concise memory (≤350 chars) with `key` (e.g. `person:andri`, `joke:kopi-susu`), `category` (`person`|`inside_joke`|`preference`|`fact`|`rule`), `triggers[]` (words/aliases that auto-surface the memory in future turns), and optional `protected: true` (Admin/Owner only).
- **`wa_memory_delete`**: Remove a memory by `key` or `id` (non-protected entries are collaborative; protected entries require Group Admin or Owner).

## 10. 24/7 Scheduled Reminders (`wa_schedule_message`, `wa_list_schedules`, `wa_cancel_schedule`)
- **`wa_schedule_message`**: Schedule a delayed or recurring (`once`|`daily`|`weekly`) reminder using ISO-8601 `runAt` (compute accurately from `Waktu Server Saat Ini` in your turn header) or `delaySeconds` (min 10s), with optional `mentions`.
- **`wa_list_schedules`**: List pending schedules for this chat.
- **`wa_cancel_schedule`**: Cancel a pending schedule by `scheduleId` (creator, Group Admin, or Owner).
