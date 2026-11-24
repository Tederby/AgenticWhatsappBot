---
name: whatsapp-features
description: Complete guide and reference for using all WhatsApp and Baileys capabilities through local MCP tools (stickers, mentions/tagging, group metadata, media dispatch, reactions).
---
# WhatsApp & Baileys Features Guide

This skill guides the Agent on how to interact natively with WhatsApp users through local MCP tools and Baileys socket integrations.

## 1. Mentions & User Tagging

WhatsApp requires explicit participant JIDs to create clickable, notifying `@mentions`.

### A. Tagging Specific Users
- Call `wa_send_message` with the `mentions` array:
  ```json
  {
    "to": "123456789-987654@g.us",
    "text": "Halo @628123456789 silakan cek file ini",
    "mentions": ["628123456789@s.whatsapp.net"]
  }
  ```
- **Auto-Detection:** Any `@628xxxxxxxx` or `@<digits>` included in the `text` string is automatically parsed, resolved, and tagged by the socket layer even if `mentions` is omitted.
- **Handling LIDs:** Both phone number JIDs (`@s.whatsapp.net`) and Linked IDs (`@lid`) are valid for mentions.

### B. Tagging Everyone / All Group Members (@everyone / @all)
1. Call `wa_group_info({ groupJid })` to fetch all group participants.
2. Extract the member IDs from the returned `participants` list.
3. Call `wa_send_message`:
   ```json
   {
     "to": groupJid,
     "text": "Perhatian semuanya! @everyone",
     "mentions": ["participant1@s.whatsapp.net", "participant2@lid", "..."]
   }
   ```

---

## 2. Sending & Converting Stickers

WhatsApp stickers are WebP images formatted at 512x512 pixels.

### A. Sending Native Stickers
- Use tool `wa_send_sticker`:
  ```json
  {
    "to": "targetJid",
    "filePath": "sandbox/sticker.webp"
  }
  ```
- **Automatic Conversion:** If `filePath` points to a `.jpg`, `.png`, or `.mp4` file, the socket automatically converts it into a compliant 512x512 WebP sticker using `ffmpeg` before sending.

### B. Manual / Custom Sticker Generation in Sandbox
If custom sticker styling or brat-style text stickers are requested, use `ffmpeg` in `sandbox/`:
```bash
ffmpeg -y -i "sandbox/input.png" -vf "scale=512:512:force_original_aspect_ratio=decrease,fps=15,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000" -vcodec libwebp -lossless 0 -compression_level 4 -q:v 70 -loop 0 -an -vsync 0 "sandbox/custom.webp"
```
Then call `wa_send_sticker({ to: targetJid, filePath: "sandbox/custom.webp" })`.

---

## 3. Group Inspection (`wa_group_info`)

To view group members, find admins, or get the group subject/topic:
- Call `wa_group_info({ groupJid })`.
- Returns:
  ```json
  {
    "id": "123456-7890@g.us",
    "subject": "Group Title",
    "owner": "628xxx@s.whatsapp.net",
    "desc": "Group description...",
    "size": 42,
    "participants": [
      { "id": "628123456789@s.whatsapp.net", "admin": "admin" },
      { "id": "249847424774241@lid", "admin": null }
    ]
  }
  ```

---

## 4. Sending Media Files (`wa_send_media`)

- Supported media:
  - **Images:** `.jpg`, `.jpeg`, `.png`
  - **Video:** `.mp4`, `.mov`
  - **Audio / Voice Notes:** `.mp3` (audio/mpeg), `.ogg`, `.m4a`
  - **Documents:** `.pdf`, `.zip`, `.txt`, `.py`, `.json`, etc.
- Example:
  ```json
  {
    "to": targetJid,
    "filePath": "sandbox/report.pdf",
    "caption": "Berikut laporan yang diminta."
  }
  ```

---

## 5. Emoji Reactions (`wa_react`)

- Acknowledge or react to a user message:
  ```json
  {
    "to": remoteJid,
    "messageId": msgId,
    "emoji": "👍"
  }
  ```
- Send `""` (empty string) as `emoji` to remove a reaction.

---

## 6. Reading Chat Logs (`wa_read_logs`)

- To understand recent conversation context, previous questions, or check who said what in the group:
  ```json
  {
    "chatJid": remoteJid,
    "limit": 20
  }
  ```
