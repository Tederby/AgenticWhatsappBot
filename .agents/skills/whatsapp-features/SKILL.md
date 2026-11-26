---
name: whatsapp-features
description: Complete guide to all 15 Baileys-aware WhatsApp MCP tools in AgenticWhatsappBot v2 (pull-based FTS5 chat recall, number validation, lossless document/media conversion, async stickers, voice notes, mentions, polls, reactions).
---
# WhatsApp & Baileys v7 Capabilities Guide (v2)

You are running natively on WhatsApp through **Baileys v7** (not a standard WhatsApp client). Leverage these 15 MCP tools cleanly:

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

## 4. Stickers (`wa_send_sticker`)
- Accepts `.webp`, `.png`, `.jpg`, or `.mp4` and converts asynchronously (non-blocking) to a 512x512 WebP sticker via `ffmpeg`.

## 5. Messaging, Mentions, Polls, Reactions & Group Info
- **`wa_send_message`**: Supports WhatsApp formatting (`*bold*`, `_italic_`, ```` ```code``` ````), auto-chunking for long replies, `quoteMessageId`, and `mentions` (PN or LID). Feel free to send a short progress note mid-turn before long research/coding tasks.
- **`wa_group_info`**: Fetch group subject, description, admins, and all participant PN/LID IDs (useful for `@everyone` tagging).
- **`wa_send_poll`**, **`wa_react`**, **`wa_edit_message`**, **`wa_delete_message`**, **`wa_set_presence`**, **`wa_status`**.
