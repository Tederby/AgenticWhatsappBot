#!/usr/bin/env node
/**
 * AgenticWhatsappBot v2 - Baileys-Aware Local Stdio MCP Server
 *
 * CRITICAL STDIO CONTRACT:
 * - NEVER write directly to process.stdout (reserved strictly for JSON-RPC MCP frames).
 * - All diagnostics go strictly to process.stderr (console.error).
 * - Every bridge call authenticates using the per-session `AGY_SESSION_TOKEN` Bearer token.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import dotenv from "dotenv";
import { z } from "zod";

dotenv.config({ quiet: true });

const INTERNAL_BRIDGE_PORT = process.env.INTERNAL_BRIDGE_PORT || "39173";
const INTERNAL_BRIDGE_URL = `http://127.0.0.1:${INTERNAL_BRIDGE_PORT}`;
const SESSION_TOKEN = (process.env.AGY_SESSION_TOKEN || "").trim();

async function callBridge(endpoint, method = "POST", body = null, timeoutMs = 20000) {
  const url = `${INTERNAL_BRIDGE_URL}${endpoint}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const headers = { "Content-Type": "application/json" };
    if (SESSION_TOKEN) {
      headers["Authorization"] = `Bearer ${SESSION_TOKEN}`;
    }

    const options = { method, headers, signal: controller.signal };
    if (body !== null && method !== "GET") {
      options.body = JSON.stringify(body);
    }

    const res = await fetch(url, options);
    clearTimeout(timer);
    const text = await res.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      data = { raw: text };
    }
    return { ok: res.ok, status: res.status, data };
  } catch (err) {
    clearTimeout(timer);
    return {
      ok: false,
      status: 0,
      error: `Bridge error (${err.name === "AbortError" ? "timeout" : err.message})`
    };
  }
}

function mcpResult(res, fallbackErrLabel = "Tool call failed") {
  if (!res.ok) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `${fallbackErrLabel}: ${res.error || res.data?.error || JSON.stringify(res.data)}`
        }
      ]
    };
  }
  return {
    content: [{ type: "text", text: JSON.stringify(res.data, null, 2) }]
  };
}

const server = new McpServer({
  name: "whatsapp",
  version: "2.0.0"
});

// 1. wa_status
server.tool(
  "wa_status",
  "Check wa-gateway connectivity, adaptive bot_mode, active parallel sessions, and pool health",
  async () => {
    const res = await callBridge("/status", "GET");
    return mcpResult(res, "Failed to query status");
  }
);

// 2. wa_send_message
server.tool(
  "wa_send_message",
  "Send a WhatsApp text message (supports auto-chunking, quote reply, and @phone/@lid mentions). Can be called multiple times per turn for natural progress updates.",
  {
    to: z.string().describe("Target WhatsApp chat JID"),
    text: z.string().min(1).describe("Message text using WhatsApp formatting (*bold*, _italic_, ```code```)"),
    quoteMessageId: z.string().optional().describe("Optional message ID to quote as reply"),
    mentions: z.array(z.string()).optional().describe("Optional list of participant JIDs/LIDs or phone numbers to mention")
  },
  async ({ to, text, quoteMessageId, mentions }) => {
    const res = await callBridge("/send-message", "POST", { to, text, quoteMessageId, mentions });
    return mcpResult(res, "Failed to send WhatsApp message");
  }
);

// 3. wa_send_media
server.tool(
  "wa_send_media",
  "Send an image, video, native auto-looping GIF (gifPlayback: true, or auto-converted for .gif files), audio/voice note (ptt: true auto-converts to Opus), or uncompressed document (asDocument: true) from sandbox or temp/media",
  {
    to: z.string().describe("Target WhatsApp chat JID"),
    filePath: z.string().describe("Path to file inside your session sandbox or temp/media/"),
    caption: z.string().optional().describe("Optional caption text"),
    mimetype: z.string().optional().describe("Optional explicit MIME override (auto-resolved from extension if omitted)"),
    fileName: z.string().optional().describe("Optional display filename for documents"),
    asDocument: z.boolean().optional().describe("Set true to send image/video/file as uncompressed lossless document"),
    ptt: z.boolean().optional().describe("Set true to send audio as native WhatsApp voice note (Push-To-Talk)"),
    gifPlayback: z
      .boolean()
      .optional()
      .describe(
        "Set true to send video as a native auto-looping WhatsApp GIF bubble (.gif or non-MP4 video auto-converts to MP4 via ffmpeg; .gif defaults to true unless asDocument: true or gifPlayback: false)"
      ),
    quoteMessageId: z.string().optional().describe("Optional message ID to quote")
  },
  async (params) => {
    const res = await callBridge("/send-media", "POST", params, 60000);
    return mcpResult(res, "Failed to send WhatsApp media");
  }
);

// 3b. wa_send_album
server.tool(
  "wa_send_album",
  "Send a native WhatsApp media album (2-30 images and/or videos grouped into one album) from sandbox or temp/media",
  {
    to: z.string().describe("Target WhatsApp chat JID"),
    items: z
      .array(
        z.union([
          z.string().describe("Path to image/video inside your session sandbox or temp/media/"),
          z.object({
            filePath: z.string().describe("Path to image/video inside your session sandbox or temp/media/"),
            caption: z.string().optional().describe("Optional per-item caption"),
            mimetype: z.string().optional().describe("Optional explicit MIME override")
          })
        ])
      )
      .min(2)
      .max(30)
      .describe("Array of 2-30 image/video paths or { filePath, caption?, mimetype? } objects"),
    caption: z.string().optional().describe("Optional album caption (applied to the first item if it has no caption)"),
    quoteMessageId: z.string().optional().describe("Optional message ID to quote")
  },
  async (params) => {
    const res = await callBridge("/send-album", "POST", params, 125000);
    return mcpResult(res, "Failed to send WhatsApp album");
  }
);

// 4. wa_send_sticker
server.tool(
  "wa_send_sticker",
  "Send a WebP or auto-convert an image/video asynchronously via ffmpeg into a native 512x512 WhatsApp sticker with custom EXIF packName and author metadata",
  {
    to: z.string().describe("Target WhatsApp chat JID"),
    filePath: z.string().describe("Path to image/video/webp inside sandbox or temp/media/"),
    quoteMessageId: z.string().optional().describe("Optional message ID to quote"),
    packName: z.string().optional().describe("Optional sticker pack name shown in WhatsApp EXIF (defaults to AgenticBot)"),
    author: z.string().optional().describe("Optional sticker author/publisher shown in WhatsApp EXIF (defaults to agy)"),
    emojis: z.array(z.string()).optional().describe("Optional list of 1-5 emoji categories for the sticker")
  },
  async (params) => {
    const res = await callBridge("/send-sticker", "POST", params, 60000);
    return mcpResult(res, "Failed to send WhatsApp sticker");
  }
);

// 5. wa_edit_message
server.tool(
  "wa_edit_message",
  "Edit a previously sent bot text message in place",
  {
    to: z.string().describe("Target WhatsApp chat JID"),
    messageId: z.string().describe("Message ID of the bot message to edit"),
    text: z.string().min(1).describe("Replacement message text"),
    mentions: z.array(z.string()).optional().describe("Optional mentions list")
  },
  async (params) => {
    const res = await callBridge("/edit-message", "POST", params);
    return mcpResult(res, "Failed to edit message");
  }
);

// 6. wa_delete_message
server.tool(
  "wa_delete_message",
  "Delete/revoke a previously sent bot message from WhatsApp",
  {
    to: z.string().describe("Target WhatsApp chat JID"),
    messageId: z.string().describe("Message ID of the bot message to delete")
  },
  async (params) => {
    const res = await callBridge("/delete-message", "POST", params);
    return mcpResult(res, "Failed to delete message");
  }
);

// 7. wa_send_poll
server.tool(
  "wa_send_poll",
  "Send a native WhatsApp interactive poll with 2 to 12 options",
  {
    to: z.string().describe("Target WhatsApp chat JID"),
    name: z.string().min(1).describe("Poll question or title"),
    values: z.array(z.string().min(1)).min(2).max(12).describe("2-12 poll option labels"),
    selectableCount: z.number().int().min(1).max(12).default(1).describe("Max options selectable by each voter")
  },
  async (params) => {
    const res = await callBridge("/send-poll", "POST", params);
    return mcpResult(res, "Failed to send poll");
  }
);

// 8. wa_set_presence
server.tool(
  "wa_set_presence",
  "Update WhatsApp chat presence indicator ('composing' typing, 'recording' voice note, or 'paused')",
  {
    to: z.string().describe("Target WhatsApp chat JID"),
    presence: z.enum(["composing", "recording", "paused"]).describe("Presence indicator"),
    ttlMs: z.number().int().min(5000).max(300000).optional().describe("Auto-expiry duration in ms")
  },
  async (params) => {
    const res = await callBridge("/set-presence", "POST", params);
    return mcpResult(res, "Failed to set presence");
  }
);

// 9. wa_react
server.tool(
  "wa_react",
  "React with an emoji (or empty string to clear) to a WhatsApp message",
  {
    to: z.string().describe("Target WhatsApp chat JID"),
    messageId: z.string().describe("Target message ID"),
    emoji: z.string().describe("Emoji to react with, or '' to clear")
  },
  async (params) => {
    const res = await callBridge("/send-reaction", "POST", params);
    return mcpResult(res, "Failed to react");
  }
);

// 10. wa_group_info
server.tool(
  "wa_group_info",
  "Fetch WhatsApp group metadata, description, admins, and participant PN/LID identifiers",
  {
    groupJid: z.string().describe("Group JID ending in @g.us")
  },
  async (params) => {
    const res = await callBridge("/group-info", "POST", params);
    return mcpResult(res, "Failed to fetch group info");
  }
);

// 11. wa_check_number
server.tool(
  "wa_check_number",
  "Check via Baileys whether a phone number is registered on WhatsApp (onWhatsApp) and optionally fetch bio, profile picture presence, and business profile",
  {
    phone: z.string().describe("Phone number with country code (e.g. 6281234567890)"),
    includeProfile: z.boolean().default(true).describe("Whether to also fetch bio/status, avatar presence, and business info")
  },
  async (params) => {
    const res = await callBridge("/check-number", "POST", params);
    return mcpResult(res, "Failed to check WhatsApp number");
  }
);

// 12. wa_chat_context
server.tool(
  "wa_chat_context",
  "Pull-based chat log recall (like git log): retrieve recent messages or 5-7 messages surrounding a quoted messageId, or paginate backward via beforeMessageId",
  {
    chatJid: z.string().optional().describe("Chat JID (auto-locked to current chat in sandboxed mode)"),
    aroundMessageId: z.string().optional().describe("Anchor messageId (e.g. quoted message) to fetch surrounding context"),
    beforeMessageId: z.string().optional().describe("Message ID cursor to paginate further back in history"),
    before: z.number().int().min(0).max(30).default(5).describe("Number of messages before aroundMessageId"),
    after: z.number().int().min(0).max(20).default(2).describe("Number of messages after aroundMessageId"),
    limit: z.number().int().min(1).max(100).default(10).describe("Max messages when fetching latest, sinceMinutes, or beforeMessageId (up to 100)"),
    sinceMinutes: z.number().int().min(1).max(10080).optional().describe("Optional lookback window in minutes (e.g. 180 for last 3 hours) when fetching recent chat context in a single call")
  },
  async (params) => {
    const res = await callBridge("/chat-context", "POST", params);
    return mcpResult(res, "Failed to retrieve chat context");
  }
);

// 13. wa_search_messages
server.tool(
  "wa_search_messages",
  "Full-text search (SQLite FTS5) across chat history by keyword, sender name/JID, media type, or timestamp",
  {
    chatJid: z.string().optional().describe("Chat JID (auto-locked to current chat in sandboxed mode)"),
    query: z.string().optional().describe("Search keywords (e.g. 'Vocaloid', 'revisi makalah')"),
    sender: z.string().optional().describe("Optional filter by sender name or JID substring"),
    mediaType: z.enum(["image", "video", "audio", "document", "sticker"]).optional().describe("Optional media type filter"),
    sinceTs: z.number().optional().describe("Optional unix timestamp (ms) lower bound"),
    limit: z.number().int().min(1).max(50).default(20).describe("Maximum matching messages to return")
  },
  async (params) => {
    const res = await callBridge("/search-messages", "POST", params);
    return mcpResult(res, "Failed to search messages");
  }
);

// 14. wa_get_media
server.tool(
  "wa_get_media",
  "Lazy-download and inspect local path + metadata for media attached to ANY messageId in this chat (including older messages not downloaded yet)",
  {
    messageId: z.string().describe("Message ID containing the media to download/inspect")
  },
  async (params) => {
    const res = await callBridge("/get-media", "POST", params, 60000);
    return mcpResult(res, "Failed to download/inspect media");
  }
);

// 15. wa_session_history
server.tool(
  "wa_session_history",
  "Read compact summaries (overviews) of recent past !agent sessions in this chat for low-token cross-session continuity",
  {
    chatJid: z.string().optional().describe("Chat JID (auto-locked to current chat in sandboxed mode)"),
    limit: z.number().int().min(1).max(10).default(5).describe("Maximum recent session summaries to return")
  },
  async (params) => {
    const res = await callBridge("/session-history", "POST", params);
    return mcpResult(res, "Failed to fetch session history");
  }
);

// 16. wa_send_event
server.tool(
  "wa_send_event",
  "Send a native WhatsApp Calendar Event card with interactive RSVP buttons",
  {
    to: z.string().describe("Target WhatsApp chat JID"),
    name: z.string().min(1).describe("Event title"),
    description: z.string().optional().describe("Optional event description"),
    startDate: z.string().describe("Event start time in ISO-8601 format (e.g. 2026-11-27T20:00:00+07:00)"),
    endDate: z.string().optional().describe("Optional event end time in ISO-8601 format"),
    location: z
      .object({
        latitude: z.number(),
        longitude: z.number(),
        name: z.string().optional(),
        address: z.string().optional()
      })
      .optional()
      .describe("Optional event map location"),
    call: z.enum(["audio", "video"]).optional().describe("Optional WhatsApp call link type"),
    extraGuestsAllowed: z.boolean().optional().describe("Whether RSVPs may include extra guests")
  },
  async (params) => {
    const res = await callBridge("/send-event", "POST", params);
    return mcpResult(res, "Failed to send WhatsApp event");
  }
);

// 17. wa_send_location
server.tool(
  "wa_send_location",
  "Send a native WhatsApp map location pin (clickable to open in Google Maps)",
  {
    to: z.string().describe("Target WhatsApp chat JID"),
    latitude: z.number().describe("Latitude in decimal degrees (e.g. -6.175392)"),
    longitude: z.number().describe("Longitude in decimal degrees (e.g. 106.827153)"),
    name: z.string().optional().describe("Optional place name"),
    address: z.string().optional().describe("Optional street address"),
    quoteMessageId: z.string().optional().describe("Optional message ID to quote")
  },
  async (params) => {
    const res = await callBridge("/send-location", "POST", params);
    return mcpResult(res, "Failed to send location");
  }
);

// 18. wa_send_contact
server.tool(
  "wa_send_contact",
  "Send a native WhatsApp vCard contact card with Save/Chat buttons",
  {
    to: z.string().describe("Target WhatsApp chat JID"),
    fullName: z.string().min(1).describe("Display name of the contact"),
    phone: z.string().min(6).describe("Phone number with country code (e.g. 6281234567890)"),
    organization: z.string().optional().describe("Optional company or organization name"),
    quoteMessageId: z.string().optional().describe("Optional message ID to quote")
  },
  async (params) => {
    const res = await callBridge("/send-contact", "POST", params);
    return mcpResult(res, "Failed to send contact card");
  }
);

// 19. wa_get_profile_picture
server.tool(
  "wa_get_profile_picture",
  "Download a user's or group's WhatsApp profile picture (HD) into your sandbox inbox/ so you can inspect it with read_file or convert it into a sticker/media",
  {
    target: z.string().describe("Target phone number (e.g. 628xxx), JID (@s.whatsapp.net / @lid), or Group JID (@g.us)"),
    highRes: z.boolean().default(true).describe("Set true for full HD image, false for low-res preview")
  },
  async (params) => {
    const res = await callBridge("/get-profile-picture", "POST", params, 30000);
    return mcpResult(res, "Failed to fetch profile picture");
  }
);

// 20. wa_forward_message
server.tool(
  "wa_forward_message",
  "Forward an existing message, media, or sticker by messageId without re-uploading bytes",
  {
    to: z.string().describe("Target WhatsApp chat JID"),
    messageId: z.string().describe("Message ID of the message to forward"),
    force: z.boolean().optional().describe("Force forward flag")
  },
  async (params) => {
    const res = await callBridge("/forward-message", "POST", params);
    return mcpResult(res, "Failed to forward message");
  }
);

// 21. wa_pin_message
server.tool(
  "wa_pin_message",
  "Pin or unpin a message in chat (duration: 24h=86400, 7d=604800, 30d=2592000). In groups, strictly requires the sender to be a WhatsApp Group Admin.",
  {
    to: z.string().describe("Target WhatsApp chat JID"),
    messageId: z.string().describe("Message ID to pin or unpin"),
    action: z.enum(["pin", "unpin"]).default("pin").describe("Pin or unpin"),
    durationSeconds: z
      .number()
      .int()
      .default(604800)
      .describe("Pin duration in seconds: 86400 (24h), 604800 (7d), or 2592000 (30d)")
  },
  async (params) => {
    const res = await callBridge("/pin-message", "POST", params);
    return mcpResult(res, "Failed to pin/unpin message");
  }
);

// 22. wa_send_group_status
server.tool(
  "wa_send_group_status",
  "Post an official WhatsApp Group Status Story (text with optional color/font, image, video, or audio). Works in regular groups AND WhatsApp Community sub-groups (even when the mobile UI hides the button). Open to all members by default (rate-limited; leave 'text' omitted for media unless user specifically asks for a caption).",
  {
    to: z.string().describe("Target WhatsApp group JID ending in @g.us"),
    text: z.string().optional().describe("Story text or optional media caption (omit for clean non-caption media story unless requested)"),
    filePath: z.string().optional().describe("Optional image/video/audio file path inside sandbox or temp/media/ (max 16 MB)"),
    mimetype: z.string().optional().describe("Optional explicit MIME override"),
    backgroundColor: z.string().optional().describe("Optional hex background color for text stories (e.g. #1E88E5)"),
    font: z.number().int().min(0).max(5).optional().describe("Optional WhatsApp story font index (0-5)"),
    mentions: z.array(z.string()).optional().describe("Optional participant JIDs/LIDs to mention")
  },
  async (params) => {
    const res = await callBridge("/send-group-status", "POST", params, 60000);
    return mcpResult(res, "Failed to post group status story");
  }
);

// 23. wa_group_admin
server.tool(
  "wa_group_admin",
  "Perform WhatsApp group moderation (add, remove/kick, promote, demote, update_subject, update_description, set_announcement, set_locked, get_invite_link, revoke_invite_link, delete_member_message, list_join_requests, approve_join_requests, reject_join_requests). STRICT RBAC: Allowed ONLY when BOTH the current turn sender AND the bot are WhatsApp Group Admins.",
  {
    groupJid: z.string().describe("Current group JID ending in @g.us"),
    action: z
      .enum([
        "add",
        "remove",
        "promote",
        "demote",
        "update_subject",
        "update_description",
        "set_announcement",
        "set_locked",
        "get_invite_link",
        "revoke_invite_link",
        "delete_member_message",
        "list_join_requests",
        "approve_join_requests",
        "reject_join_requests"
      ])
      .describe("Group moderation action to perform"),
    participants: z
      .array(z.string())
      .optional()
      .describe("Target participant phone numbers or JIDs/LIDs (required for add/remove/promote/demote/approve_join_requests/reject_join_requests)"),
    subject: z.string().optional().describe("New group subject (for update_subject)"),
    description: z.string().optional().describe("New group description (for update_description)"),
    enabled: z.boolean().optional().describe("Boolean toggle (for set_announcement / set_locked)"),
    messageId: z.string().optional().describe("Message ID to delete (for delete_member_message)")
  },
  async (params) => {
    const res = await callBridge("/group-admin", "POST", params);
    return mcpResult(res, "Group admin action failed");
  }
);

// 24. wa_memory_recall
server.tool(
  "wa_memory_recall",
  "Recall specific isolated memories for this chat (or another chat via chatJid for Owner / Mod Bot within scope). Never leaks across chats for sandboxed users.",
  {
    chatJid: z.string().optional().describe("Optional target chat JID (Owner / Mod Bot in scope only; auto-locked to current chat in sandboxed mode)"),
    query: z.string().optional().describe("Keywords to search across this chat's memories"),
    keys: z.array(z.string()).optional().describe("Exact memory keys to retrieve (e.g. ['person:andri', 'joke:kopi-susu'])"),
    category: z.enum(["person", "inside_joke", "preference", "fact", "rule"]).optional().describe("Optional category filter"),
    limit: z.number().int().min(1).max(30).default(10).describe("Maximum memories to return")
  },
  async (params) => {
    const res = await callBridge("/memory-recall", "POST", params);
    return mcpResult(res, "Failed to recall chat memories");
  }
);

// 25. wa_memory_list
server.tool(
  "wa_memory_list",
  "List all saved memory keys, categories, triggers, and short previews isolated to this chat (or target chatJid for Owner / Mod Bot)",
  {
    chatJid: z.string().optional().describe("Optional target chat JID (Owner / Mod Bot in scope only)"),
    limit: z.number().int().min(1).max(100).default(60).describe("Maximum entries to list")
  },
  async (params) => {
    const res = await callBridge("/memory-list", "POST", params);
    return mcpResult(res, "Failed to list chat memories");
  }
);

// 26. wa_memory_save
server.tool(
  "wa_memory_save",
  "Save or update (upsert) a concise memory isolated strictly to a chat (defaults to current chat; Owner / Mod Bot in scope may specify chatJid). Never store secrets or one-off noise.",
  {
    chatJid: z.string().optional().describe("Optional target chat JID (Owner / Mod Bot in scope only)"),
    key: z.string().min(2).max(64).describe("Unique slug per chat, e.g. 'person:andri', 'joke:kopi-susu', 'pref:bahasa'"),
    category: z.enum(["person", "inside_joke", "preference", "fact", "rule"]).default("fact").describe("Memory category"),
    triggers: z
      .array(z.string())
      .optional()
      .describe("1-8 trigger words/aliases that should automatically surface this memory in future messages (e.g. ['andri', 'ndri'])"),
    content: z.string().min(3).max(350).describe("Concise factual memory text (max 350 chars)"),
    protected: z
      .boolean()
      .optional()
      .describe("Optional lock flag (Admin Grup / Mod Bot / Owner only) preventing regular members from editing/deleting this memory")
  },
  async (params) => {
    const res = await callBridge("/memory-save", "POST", params);
    return mcpResult(res, "Failed to save chat memory");
  }
);

// 27. wa_memory_delete
server.tool(
  "wa_memory_delete",
  "Delete a saved memory by key or numeric id (defaults to current chat; Owner / Mod Bot in scope may specify chatJid)",
  {
    chatJid: z.string().optional().describe("Optional target chat JID (Owner / Mod Bot in scope only)"),
    key: z.string().optional().describe("Memory slug key to delete (e.g. 'joke:kopi-susu')"),
    id: z.number().int().optional().describe("Numeric memory ID to delete")
  },
  async (params) => {
    const res = await callBridge("/memory-delete", "POST", params);
    return mcpResult(res, "Failed to delete chat memory");
  }
);

// 28. wa_schedule_message
server.tool(
  "wa_schedule_message",
  "Schedule a delayed WhatsApp reminder/message (one-shot, daily, or weekly) managed 24/7 by agent-daemon. Survives temporary gateway disconnects.",
  {
    to: z.string().optional().describe("Target chat JID (auto-locked to current chat in sandboxed mode)"),
    text: z.string().min(1).max(2000).describe("Reminder or scheduled message text"),
    runAt: z.string().optional().describe("Exact trigger time in ISO-8601 format (e.g. '2026-11-27T19:30:00+07:00')"),
    delaySeconds: z.number().int().min(10).optional().describe("Alternative to runAt: relative delay in seconds (min 10s)"),
    recurrence: z.enum(["once", "daily", "weekly"]).default("once").describe("Schedule recurrence"),
    mentions: z.array(z.string()).optional().describe("Optional list of JIDs/phone numbers to @mention when delivered")
  },
  async (params) => {
    const res = await callBridge("/schedule-message", "POST", params);
    return mcpResult(res, "Failed to schedule message");
  }
);

// 29. wa_list_schedules
server.tool(
  "wa_list_schedules",
  "List active pending scheduled reminders/messages for this chat",
  {
    chatJid: z.string().optional().describe("Chat JID (auto-locked to current chat in sandboxed mode)")
  },
  async (params) => {
    const res = await callBridge("/list-schedules", "POST", params);
    return mcpResult(res, "Failed to list schedules");
  }
);

// 30. wa_cancel_schedule
server.tool(
  "wa_cancel_schedule",
  "Cancel a pending scheduled reminder/message by scheduleId (allowed for creator, Group Admin, Mod Bot in scope, or Owner)",
  {
    scheduleId: z.string().describe("Schedule ID (e.g. 'sch_xxxx')")
  },
  async (params) => {
    const res = await callBridge("/cancel-schedule", "POST", params);
    return mcpResult(res, "Failed to cancel schedule");
  }
);

// 31. wa_list_chats (Owner / Mod Bot discovery)
server.tool(
  "wa_list_chats",
  "Discover known WhatsApp chats & groups with JIDs, names, mute/whitelist status, model override, and last activity (Owner Bot sees all; Mod Bot sees scoped chats with Owner private DM excluded)",
  {
    type: z.enum(["all", "group", "dm"]).default("all").describe("Filter by chat type"),
    query: z.string().optional().describe("Optional substring filter matching chat name or JID"),
    onlyMuted: z.boolean().optional().describe("Filter only muted chats"),
    onlyWhitelisted: z.boolean().optional().describe("Filter only whitelisted chats"),
    limit: z.number().int().min(1).max(100).default(40).describe("Max chats to return")
  },
  async (params) => {
    const res = await callBridge("/list-chats", "POST", params);
    return mcpResult(res, "Failed to list chats");
  }
);

// 32. wa_list_groups (Owner / Mod Bot group directory)
server.tool(
  "wa_list_groups",
  "List WhatsApp groups participating with the bot (subject, JID, member count, whether bot is admin, mute/whitelist state). Available to Owner Bot and Mod Bot (within scope).",
  {
    query: z.string().optional().describe("Optional substring filter matching group name or JID"),
    refresh: z.boolean().default(true).describe("Whether to refresh live participating groups from WhatsApp before listing"),
    onlyMuted: z.boolean().optional().describe("Filter only muted groups"),
    onlyWhitelisted: z.boolean().optional().describe("Filter only whitelisted groups"),
    limit: z.number().int().min(1).max(100).default(50).describe("Max groups to return")
  },
  async (params) => {
    const res = await callBridge("/list-groups", "POST", params, 25000);
    return mcpResult(res, "Failed to list groups");
  }
);

// 33. wa_admin_settings (Owner / Mod Bot Control Plane)
server.tool(
  "wa_admin_settings",
  "Manage bot operational & moderation settings from DM or any chat (Mod Bot: mute/unmute, blockuser/unblockuser, list_blocked, set_groupstatus, get_trigger/set_trigger/reset_trigger within scope; Owner Bot: all of the above + set_model/reset_model, set_access_mode, whitelist_allow/disallow, set_ttl, set_alerts)",
  {
    action: z.enum([
      "mute",
      "unmute",
      "blockuser",
      "unblockuser",
      "list_blocked",
      "set_groupstatus",
      "get_trigger",
      "set_trigger",
      "reset_trigger",
      "set_model",
      "reset_model",
      "set_access_mode",
      "whitelist_allow",
      "whitelist_disallow",
      "set_ttl",
      "set_alerts"
    ]),
    chatJid: z.string().optional().describe("Target chat/group JID (defaults to current chat)"),
    userJid: z.string().optional().describe("Target user phone/JID (for blockuser/unblockuser)"),
    reason: z.string().optional().describe("Optional reason (for blockuser)"),
    policy: z.enum(["members", "admins", "disabled", "off", "reset"]).optional().describe("Group status policy"),
    welcomeEnabled: z.boolean().optional().describe("Enable/disable welcome trigger"),
    welcomeTemplate: z.string().optional().describe("Welcome message template"),
    goodbyeEnabled: z.boolean().optional().describe("Enable/disable goodbye trigger"),
    goodbyeTemplate: z.string().optional().describe("Goodbye message template"),
    model: z.string().optional().describe("Model name or shortcut (low/medium/high) for set_model (Owner-only)"),
    effort: z.string().optional().describe("Optional effort level for base model (Owner-only)"),
    mode: z.enum(["open", "whitelist"]).optional().describe("Global access mode (Owner-only)"),
    ttl: z.string().optional().describe("TTL duration string e.g. 'off', '30m', '2h', 'reset' (Owner-only)"),
    enabled: z.boolean().optional().describe("Boolean toggle for set_alerts (Owner-only)")
  },
  async (params) => {
    const res = await callBridge("/admin-settings", "POST", params);
    return mcpResult(res, "Failed to update admin settings");
  }
);

// 34. wa_admin_sessions (Owner / Mod Bot session management)
server.tool(
  "wa_admin_sessions",
  "List active parallel AI sessions across chats or terminate a specific sessionId (Mod Bot cannot terminate Owner Elevated sessions)",
  {
    action: z.enum(["list", "end"]).default("list").describe("List active sessions or terminate a session"),
    sessionId: z.string().optional().describe("Target sessionId to terminate (required when action='end')")
  },
  async (params) => {
    const res = await callBridge("/admin-sessions", "POST", params);
    return mcpResult(res, "Failed to manage sessions");
  }
);

// 35. wa_admin_roles (Owner-Only Mod Bot RBAC management)
server.tool(
  "wa_admin_roles",
  "Owner-only tool to list, add, scope, or revoke Mod Bot roles stored in SQLite (Owner root of trust remains immutable in .env)",
  {
    action: z.enum(["list", "add_mod", "set_scope", "remove_mod"]).default("list"),
    userJid: z.string().optional().describe("Target Mod phone number or JID"),
    scopeType: z.enum(["global", "chats"]).optional().describe("Mod scope: 'global' (all chats except Owner private DM) or 'chats' (specific list)"),
    allowedChats: z.array(z.string()).optional().describe("Allowed chat JIDs when scopeType='chats'"),
    note: z.string().optional().describe("Optional note for the Mod entry")
  },
  async (params) => {
    const res = await callBridge("/admin-roles", "POST", params);
    return mcpResult(res, "Failed to manage bot roles");
  }
);

// 36. wa_admin_audit (Owner full audit / Mod own audit)
server.tool(
  "wa_admin_audit",
  "Inspect structured audit trail of cross-chat actions, moderation commands, and security hook denials (Owner sees all; Mod sees own entries)",
  {
    actorJid: z.string().optional().describe("Filter by actor JID (Owner-only)"),
    actorRole: z.enum(["owner", "mod", "group_admin", "user"]).optional().describe("Filter by actor role (Owner-only)"),
    action: z.string().optional().describe("Filter by action substring (e.g. 'mute', 'hook_deny', 'cross_chat')"),
    outcome: z.enum(["allowed", "denied", "error"]).optional().describe("Filter by outcome"),
    targetChatJid: z.string().optional().describe("Filter by target chat JID"),
    limit: z.number().int().min(1).max(100).default(25).describe("Maximum entries to return")
  },
  async (params) => {
    const res = await callBridge("/admin-audit", "POST", params);
    return mcpResult(res, "Failed to read audit logs");
  }
);

// 37. wa_request_approval (Async Owner Approval Gate escalation)
server.tool(
  "wa_request_approval",
  "Submit an immutable approval request to the Owner Approval Gate (!gate) when a task hits RBAC or boundary limits (e.g., cross_chat_send, Owner-only tool_action, or escalated_prompt). Notifies Owner DM asynchronously and returns immediately—ALWAYS finish your current turn after calling this tool without waiting.",
  {
    actionType: z
      .enum(["escalated_prompt", "cross_chat_send", "tool_action"])
      .describe(
        "Type of gated action: 'cross_chat_send' ({to, text, mentions?}), 'tool_action' ({tool: admin_settings|admin_roles|admin_sessions|schedule_message|group_admin, params: {...}}), or 'escalated_prompt' ({prompt, targetChatJid?, contextNote?})"
      ),
    summary: z
      .string()
      .min(3)
      .max(300)
      .describe("Concise human-readable summary shown in !gate list and Owner DM alert"),
    payload: z
      .record(z.any())
      .describe("Structured immutable snapshot of the exact action payload to execute if Owner grants"),
    ttlSeconds: z
      .number()
      .int()
      .min(60)
      .max(86400)
      .optional()
      .describe("Optional request expiration TTL in seconds (default ~20 minutes)")
  },
  async ({ actionType, summary, payload, ttlSeconds }) => {
    const res = await callBridge("/request-approval", "POST", {
      actionType,
      summary,
      payload,
      ttlMs: ttlSeconds ? ttlSeconds * 1000 : undefined
    });
    return mcpResult(res, "Failed to submit Owner approval request");
  }
);

// 38. wa_announcer_list_targets (Announcer Setup savedata & admin group/channel scan)
server.tool(
  "wa_announcer_list_targets",
  "Load the user's savedata list of admin Groups/Communities and verified WhatsApp Channels for Agentic Announcer. Always call with refresh: false first to avoid redundant scanning; pass refresh: true only when empty or explicitly requested.",
  {
    refresh: z
      .boolean()
      .default(false)
      .describe("Set true to re-scan participating WhatsApp groups & verify pending Channel admin invites")
  },
  async (params) => {
    const res = await callBridge("/announcer/list-targets", "POST", params, 30000);
    return mcpResult(res, "Failed to list announcer targets");
  }
);

// 39. wa_announcer_update_target (Set alias & default flag in savedata)
server.tool(
  "wa_announcer_update_target",
  "Set a short friendly alias and/or mark a target as the user's default target in announcer_targets savedata",
  {
    targetJid: z.string().describe("Target Group (@g.us) or Channel (@newsletter) JID"),
    alias: z.string().max(40).optional().describe("Short nickname for easy natural reference (e.g. 'wibu', 'channel-utama')"),
    isDefault: z.boolean().optional().describe("Set true to make this target the default for !announce")
  },
  async (params) => {
    const res = await callBridge("/announcer/update-target", "POST", params);
    return mcpResult(res, "Failed to update announcer target");
  }
);

// 40. wa_announcer_list_jobs (Own jobs + Multi-Admin Awareness on shared targets)
server.tool(
  "wa_announcer_list_jobs",
  "List the user's Announcer jobs (draft/active/paused) AND active jobs created by other admins on the same targets (Multi-Admin Awareness) plus user quotas",
  async () => {
    const res = await callBridge("/announcer/list-jobs", "POST", {});
    return mcpResult(res, "Failed to list announcer jobs");
  }
);

// 41. wa_announcer_save_job (Create draft or update existing Announcer job)
server.tool(
  "wa_announcer_save_job",
  "Create a new Announcer job (saved as 'draft' until user closes setup with !announcer-save / !aktif) or update an existing job. Supports 1-to-1 and 1-to-many cross-posting (mirror or adaptive), scheduled/watcher/ondemand_profile triggers, persona, style examples, quiet hours, and cooldown.",
  {
    id: z.string().optional().describe("Existing job ID to update (omit to create a new draft job)"),
    title: z.string().min(2).max(120).describe("Friendly job title (e.g. 'Berita Anime Harian')"),
    triggerType: z.enum(["scheduled", "watcher", "ondemand_profile"]).describe("Trigger mode"),
    deliveryMode: z.enum(["mirror", "adaptive"]).default("mirror").describe("'mirror' (same text to all targets) or 'adaptive' (1x research, tailored per target)"),
    targets: z
      .array(
        z.object({
          targetJid: z.string(),
          personaOverride: z.string().optional().describe("Optional per-target style adaptation when deliveryMode='adaptive'")
        })
      )
      .min(1)
      .describe("One or more verified target JIDs"),
    personaPrompt: z.string().max(2000).describe("Natural writing persona & tone instructions (avoid robotic templates)"),
    styleExamples: z.array(z.string().max(1000)).max(5).optional().describe("1-5 agreed preview examples representing the user's exact writing voice"),
    topicInstructions: z.string().max(2000).optional().describe("Topics, filters, formatting rules, and editorial instructions"),
    scheduleConfig: z
      .object({
        kind: z.enum(["daily", "weekly", "interval"]).default("daily"),
        hour: z.number().int().min(0).max(23).optional(),
        minute: z.number().int().min(0).max(59).optional(),
        daysOfWeek: z.array(z.number().int().min(0).max(6)).optional().describe("0=Sunday..6=Saturday"),
        intervalMinutes: z.number().int().min(15).max(1440).optional()
      })
      .optional()
      .describe("Schedule config in WIB (Asia/Jakarta) for triggerType='scheduled'"),
    watcherConfig: z
      .object({
        urls: z.array(z.string().url()).min(1).max(5),
        pollIntervalMinutes: z.number().int().min(5).max(1440).default(30),
        maxPostsPerCycle: z.number().int().min(1).max(3).default(1),
        digestOnBurst: z.boolean().default(true)
      })
      .optional()
      .describe("Feed/Web watcher config for triggerType='watcher' (ALWAYS test URLs with wa_announcer_test_source first!)"),
    quietHours: z
      .object({
        enabled: z.boolean().default(true),
        startHour: z.number().int().min(0).max(23).default(22),
        startMinute: z.number().int().min(0).max(59).default(0),
        endHour: z.number().int().min(0).max(23).default(6),
        endMinute: z.number().int().min(0).max(59).default(0)
      })
      .optional()
      .describe("Quiet Hours window in WIB where posts are held until wake-up time"),
    cooldownMinutes: z.number().int().min(0).max(1440).default(30).describe("Minimum minutes between posts per target"),
    allowMedia: z.boolean().default(true).describe("Whether media/images may be attached when publishing")
  },
  async (params) => {
    const res = await callBridge("/announcer/save-job", "POST", params);
    return mcpResult(res, "Failed to save announcer job");
  }
);

// 42. wa_announcer_set_job_status (Pause / Resume / Delete job)
server.tool(
  "wa_announcer_set_job_status",
  "Pause, resume, or delete an existing Announcer job belonging to the user",
  {
    jobId: z.string().describe("Job ID (e.g. 'ann_xxxx')"),
    action: z.enum(["pause", "resume", "delete"]).describe("Action to perform")
  },
  async (params) => {
    const res = await callBridge("/announcer/set-job-status", "POST", params);
    return mcpResult(res, "Failed to update announcer job status");
  }
);

// 43. wa_announcer_test_source (Live RSS/Atom/HTML test & Cloudflare/anti-bot check)
server.tool(
  "wa_announcer_test_source",
  "Test-fetch a news URL or RSS/Atom/JSON feed directly to verify accessibility, detect Cloudflare/anti-bot blocking, and preview the latest 3 items BEFORE saving a watcher job",
  {
    url: z.string().url().describe("Public http(s) RSS/Atom/JSON feed or web page URL to test")
  },
  async (params) => {
    const res = await callBridge("/announcer/test-source", "POST", params, 25000);
    return mcpResult(res, "Failed to test announcer source URL");
  }
);

// 44. wa_announcer_download_image (Runtime Publisher safe remote image fetch)
server.tool(
  "wa_announcer_download_image",
  "Download a public remote image (anti-SSRF, max 10 MB) into the ephemeral runtime sandbox inbox/ for attaching to wa_announcer_publish",
  {
    url: z.string().url().describe("Public http(s) image URL")
  },
  async (params) => {
    const res = await callBridge("/announcer/download-image", "POST", params, 25000);
    return mcpResult(res, "Failed to download announcer image");
  }
);

// 45. wa_announcer_publish (Ephemeral Runtime Publisher broadcast)
server.tool(
  "wa_announcer_publish",
  "Publish the finalized announcement (text or image+caption) to verified targets during ephemeral runtime execution. Automatically records history for anti-repetition and falls back to text if @newsletter media upload fails.",
  {
    targetJids: z.array(z.string()).min(1).describe("Verified target Group/Channel JIDs to publish to"),
    text: z.string().min(1).describe("Final natural announcement text (WhatsApp formatting, NO session footer)"),
    filePath: z.string().optional().describe("Optional local image file path inside the ephemeral sandbox"),
    sourceUrl: z.string().optional().describe("Optional source article URL for history logging"),
    title: z.string().optional().describe("Optional short headline for anti-repetition history")
  },
  async (params) => {
    const res = await callBridge("/announcer/publish", "POST", params, 60000);
    return mcpResult(res, "Failed to publish announcement");
  }
);

async function run() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("[wa-mcp-server] WhatsApp MCP Server v2.0.0 ready on stdio");
}

run().catch((err) => {
  console.error("[wa-mcp-server] Fatal error:", err);
  process.exit(1);
});
