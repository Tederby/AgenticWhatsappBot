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
  "Send an image, video, audio/voice note (ptt: true auto-converts to Opus), or uncompressed document (asDocument: true) from sandbox or temp/media",
  {
    to: z.string().describe("Target WhatsApp chat JID"),
    filePath: z.string().describe("Path to file inside your session sandbox or temp/media/"),
    caption: z.string().optional().describe("Optional caption text"),
    mimetype: z.string().optional().describe("Optional explicit MIME override (auto-resolved from extension if omitted)"),
    fileName: z.string().optional().describe("Optional display filename for documents"),
    asDocument: z.boolean().optional().describe("Set true to send image/video/file as uncompressed lossless document"),
    ptt: z.boolean().optional().describe("Set true to send audio as native WhatsApp voice note (Push-To-Talk)"),
    quoteMessageId: z.string().optional().describe("Optional message ID to quote")
  },
  async (params) => {
    const res = await callBridge("/send-media", "POST", params, 40000);
    return mcpResult(res, "Failed to send WhatsApp media");
  }
);

// 4. wa_send_sticker
server.tool(
  "wa_send_sticker",
  "Send a WebP or auto-convert an image/video asynchronously via ffmpeg into a native 512x512 WhatsApp sticker",
  {
    to: z.string().describe("Target WhatsApp chat JID"),
    filePath: z.string().describe("Path to image/video/webp inside sandbox or temp/media/"),
    quoteMessageId: z.string().optional().describe("Optional message ID to quote")
  },
  async (params) => {
    const res = await callBridge("/send-sticker", "POST", params, 35000);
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
    limit: z.number().int().min(1).max(50).default(10).describe("Max messages when fetching latest or beforeMessageId")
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
    const res = await callBridge("/get-media", "POST", params, 40000);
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

async function run() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("[wa-mcp-server] WhatsApp MCP Server v2.0.0 ready on stdio");
}

run().catch((err) => {
  console.error("[wa-mcp-server] Fatal error:", err);
  process.exit(1);
});
