#!/usr/bin/env node
/**
 * AgenticWhatsappBot - Local stdio WhatsApp MCP Server
 *
 * CRITICAL STDIO CONTRACT:
 * - NEVER call stdout print functions or write directly to process.stdout.
 * - stdout is strictly reserved for JSON-RPC MCP frames.
 * - All diagnostics, traces, and errors MUST be written to process.stderr (console.error).
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import dotenv from "dotenv";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Load environment variables silently
dotenv.config({ quiet: true });

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const INTERNAL_BRIDGE_PORT = process.env.INTERNAL_BRIDGE_PORT || "39173";
const INTERNAL_BRIDGE_URL = `http://127.0.0.1:${INTERNAL_BRIDGE_PORT}`;
const DISABLE_WA_MESSAGING =
  process.env.DISABLE_WA_MESSAGING === "true" || process.env.AGY_ROLE === "compactor";
const AGY_TURN_ID = process.env.AGY_TURN_ID || "";
const AGY_ROLE = process.env.AGY_ROLE || "";
const AGY_IS_OWNER = process.env.AGY_IS_OWNER !== "false";
const AGY_ALLOWED_CHAT_JID = (process.env.AGY_ALLOWED_CHAT_JID || "").trim();

if (DISABLE_WA_MESSAGING) {
  console.error("[wa-mcp-server] Notice: Outbound WhatsApp messaging tools disabled for this instance.");
}

/**
 * Enforces chat boundary for Non-Owner sandboxed instances so a prompt-injected non-owner
 * cannot message or read logs from other chats.
 */
function checkTargetChatAllowed(targetJid) {
  if (AGY_IS_OWNER || !AGY_ALLOWED_CHAT_JID) {
    return null;
  }
  const normTarget = String(targetJid || "").trim().toLowerCase();
  const normAllowed = AGY_ALLOWED_CHAT_JID.toLowerCase();
  if (normTarget && normTarget !== normAllowed) {
    return `Security Violation: Non-owner session is restricted strictly to chat '${AGY_ALLOWED_CHAT_JID}'.`;
  }
  return null;
}

/**
 * Path security helper: enforces that resolved path stays within allowed base directory.
 * Blocks directory traversal ('..') and unauthorized filesystem access.
 */
function resolveSafePath(allowedBaseRelative, targetPath) {
  try {
    const allowedBase = path.resolve(ROOT_DIR, allowedBaseRelative);
    let resolved;
    if (path.isAbsolute(targetPath)) {
      resolved = path.resolve(targetPath);
    } else {
      const cwdCandidate = path.resolve(process.cwd(), targetPath);
      if (fs.existsSync(cwdCandidate)) {
        resolved = cwdCandidate;
      } else {
        resolved = path.resolve(ROOT_DIR, targetPath);
      }
    }

    const normBase = path.normalize(allowedBase).toLowerCase();
    const normResolved = path.normalize(resolved).toLowerCase();

    if (normResolved === normBase || normResolved.startsWith(normBase + path.sep)) {
      return resolved;
    }
  } catch (err) {
    console.error("[wa-mcp-server] Error resolving safe path:", err.message);
  }
  return null;
}

/**
 * Safe HTTP caller to the localhost orchestrator bridge.
 */
async function callBridge(endpoint, method = "GET", body = null) {
  const url = `${INTERNAL_BRIDGE_URL}${endpoint}`;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    const headers = { "Content-Type": "application/json" };
    if (AGY_TURN_ID) headers["X-Turn-Id"] = AGY_TURN_ID;
    if (AGY_ROLE) headers["X-Agy-Role"] = AGY_ROLE;

    const options = {
      method,
      headers,
      signal: controller.signal
    };
    if (body) {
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
    return {
      ok: false,
      status: 0,
      error: `Bridge communication failed (${err.name === "AbortError" ? "timeout" : err.message}). Internal bridge on port ${INTERNAL_BRIDGE_PORT} may be offline or initializing.`
    };
  }
}

// Initialize MCP Server instance
const server = new McpServer({
  name: "whatsapp",
  version: "0.2.0"
});

// Tool 1: wa_status
server.tool(
  "wa_status",
  "Check WhatsApp socket connectivity, bot status, warm pool health, and worker queue state",
  async () => {
    console.error("[wa-mcp-server] Handling wa_status call");
    const result = await callBridge("/status", "GET");
    if (!result.ok) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                status: "disconnected",
                bridgeOnline: false,
                error: result.error || "Internal bridge returned error",
                httpStatus: result.status,
                timestamp: new Date().toISOString()
              },
              null,
              2
            )
          }
        ]
      };
    }
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(result.data, null, 2)
        }
      ]
    };
  }
);

if (!DISABLE_WA_MESSAGING) {
  // Tool 2: wa_send_message
  server.tool(
    "wa_send_message",
    "Send a text message or reply quote to a WhatsApp recipient with optional @mentions",
    {
      to: z.string().describe("Target WhatsApp recipient JID (e.g. 628xxxxxxxxxx@s.whatsapp.net or group JID)"),
      text: z.string().min(1).describe("Message text content to send (supports WhatsApp *bold*, _italic_, and @phone/@lid mentions)"),
      quoteMessageId: z.string().optional().describe("Optional message ID to quote as a contextual reply"),
      mentions: z.array(z.string()).optional().describe("Optional list of JIDs or phone numbers to tag/mention in this message")
    },
    async ({ to, text, quoteMessageId, mentions }) => {
      console.error(`[wa-mcp-server] Handling wa_send_message to ${to}`);
      const denyReason = checkTargetChatAllowed(to);
      if (denyReason) {
        return { isError: true, content: [{ type: "text", text: denyReason }] };
      }

      const payload = { to, text };
      if (quoteMessageId) payload.quoteMessageId = quoteMessageId;
      if (Array.isArray(mentions) && mentions.length > 0) payload.mentions = mentions;

      const result = await callBridge("/send-message", "POST", payload);
      if (!result.ok) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Failed to send WhatsApp message: ${result.error || JSON.stringify(result.data)}`
            }
          ]
        };
      }
      return {
        content: [{ type: "text", text: JSON.stringify(result.data, null, 2) }]
      };
    }
  );

  // Tool 3: wa_send_media
  server.tool(
    "wa_send_media",
    "Send an image, document (.docx, .pdf, .xlsx, .zip, etc.), video, or audio/voice note from sandbox/ or temp/media/ with accurate MIME type",
    {
      to: z.string().describe("Target WhatsApp recipient JID"),
      filePath: z.string().describe("Local filesystem path to media file (must reside in sandbox/ or temp/media/)"),
      caption: z.string().optional().describe("Optional caption text accompanying the media"),
      mimetype: z.string().optional().describe("Optional explicit MIME type override (auto-detected from extension if omitted)"),
      fileName: z.string().optional().describe("Optional custom display file name when sent as a document"),
      asDocument: z.boolean().optional().describe("Set true to send image/video uncompressed as a document"),
      ptt: z.boolean().optional().describe("Set true to send audio as a native WhatsApp voice note (Push-To-Talk)"),
      quoteMessageId: z.string().optional().describe("Optional message ID to quote as a contextual reply")
    },
    async ({ to, filePath, caption, mimetype, fileName, asDocument, ptt, quoteMessageId }) => {
      console.error(`[wa-mcp-server] Handling wa_send_media to ${to}, file: ${filePath}`);
      const denyReason = checkTargetChatAllowed(to);
      if (denyReason) {
        return { isError: true, content: [{ type: "text", text: denyReason }] };
      }

      const safeSandbox = resolveSafePath("sandbox", filePath);
      const safeTempMedia = resolveSafePath(path.join("temp", "media"), filePath);
      const verifiedPath = safeSandbox || safeTempMedia;

      if (!verifiedPath) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Security Violation: File path '${filePath}' is not permitted. Media dispatch is strictly restricted to 'sandbox/' or 'temp/media/'.`
            }
          ]
        };
      }

      if (!fs.existsSync(verifiedPath)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `File Not Found: Target file '${verifiedPath}' does not exist.`
            }
          ]
        };
      }

      const payload = { to, filePath: verifiedPath };
      if (caption) payload.caption = caption;
      if (mimetype) payload.mimetype = mimetype;
      if (fileName) payload.fileName = fileName;
      if (typeof asDocument === "boolean") payload.asDocument = asDocument;
      if (typeof ptt === "boolean") payload.ptt = ptt;
      if (quoteMessageId) payload.quoteMessageId = quoteMessageId;

      const result = await callBridge("/send-media", "POST", payload);
      if (!result.ok) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Failed to send WhatsApp media: ${result.error || JSON.stringify(result.data)}`
            }
          ]
        };
      }

      return {
        content: [{ type: "text", text: JSON.stringify(result.data, null, 2) }]
      };
    }
  );

  // Tool 3b: wa_send_sticker
  server.tool(
    "wa_send_sticker",
    "Send an image, video, or WebP file as a native WhatsApp sticker (automatically converted via ffmpeg if needed)",
    {
      to: z.string().describe("Target WhatsApp recipient JID"),
      filePath: z.string().describe("Local filesystem path to sticker or image file in sandbox/ or temp/media/"),
      quoteMessageId: z.string().optional().describe("Optional message ID to quote as a contextual reply")
    },
    async ({ to, filePath, quoteMessageId }) => {
      console.error(`[wa-mcp-server] Handling wa_send_sticker to ${to}, file: ${filePath}`);
      const denyReason = checkTargetChatAllowed(to);
      if (denyReason) {
        return { isError: true, content: [{ type: "text", text: denyReason }] };
      }

      const safeSandbox = resolveSafePath("sandbox", filePath);
      const safeTempMedia = resolveSafePath(path.join("temp", "media"), filePath);
      const verifiedPath = safeSandbox || safeTempMedia;

      if (!verifiedPath) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Security Violation: File path '${filePath}' is not permitted. Must reside in sandbox/ or temp/media/.`
            }
          ]
        };
      }

      if (!fs.existsSync(verifiedPath)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `File Not Found: Target file '${verifiedPath}' does not exist.`
            }
          ]
        };
      }

      const payload = { to, filePath: verifiedPath };
      if (quoteMessageId) payload.quoteMessageId = quoteMessageId;

      const result = await callBridge("/send-sticker", "POST", payload);
      if (!result.ok) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Failed to send WhatsApp sticker: ${result.error || JSON.stringify(result.data)}`
            }
          ]
        };
      }

      return {
        content: [{ type: "text", text: JSON.stringify(result.data, null, 2) }]
      };
    }
  );

  // Tool 3c: wa_edit_message
  server.tool(
    "wa_edit_message",
    "Edit a previously sent bot message in place (useful for updating status/progress bubbles without spamming chat)",
    {
      to: z.string().describe("Target WhatsApp chat JID"),
      messageId: z.string().describe("Message ID of the bot message to edit"),
      text: z.string().min(1).describe("New updated message text"),
      mentions: z.array(z.string()).optional().describe("Optional list of JIDs or phone numbers to mention")
    },
    async ({ to, messageId, text, mentions }) => {
      console.error(`[wa-mcp-server] Handling wa_edit_message to ${to}, msg: ${messageId}`);
      const denyReason = checkTargetChatAllowed(to);
      if (denyReason) {
        return { isError: true, content: [{ type: "text", text: denyReason }] };
      }

      const payload = { to, messageId, text };
      if (Array.isArray(mentions) && mentions.length > 0) payload.mentions = mentions;

      const result = await callBridge("/edit-message", "POST", payload);
      if (!result.ok) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Failed to edit WhatsApp message: ${result.error || JSON.stringify(result.data)}`
            }
          ]
        };
      }
      return {
        content: [{ type: "text", text: JSON.stringify(result.data, null, 2) }]
      };
    }
  );

  // Tool 3d: wa_delete_message
  server.tool(
    "wa_delete_message",
    "Delete/revoke a previously sent bot message from WhatsApp",
    {
      to: z.string().describe("Target WhatsApp chat JID"),
      messageId: z.string().describe("Message ID of the bot message to delete")
    },
    async ({ to, messageId }) => {
      console.error(`[wa-mcp-server] Handling wa_delete_message to ${to}, msg: ${messageId}`);
      const denyReason = checkTargetChatAllowed(to);
      if (denyReason) {
        return { isError: true, content: [{ type: "text", text: denyReason }] };
      }

      const result = await callBridge("/delete-message", "POST", { to, messageId });
      if (!result.ok) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Failed to delete WhatsApp message: ${result.error || JSON.stringify(result.data)}`
            }
          ]
        };
      }
      return {
        content: [{ type: "text", text: JSON.stringify(result.data, null, 2) }]
      };
    }
  );

  // Tool 3e: wa_send_poll
  server.tool(
    "wa_send_poll",
    "Send a native WhatsApp interactive poll with 2 to 12 options",
    {
      to: z.string().describe("Target WhatsApp chat JID"),
      name: z.string().min(1).describe("Poll question or title"),
      values: z.array(z.string().min(1)).min(2).max(12).describe("List of 2-12 poll option labels"),
      selectableCount: z.number().int().min(1).max(12).default(1).describe("Max options a user can select (default: 1)")
    },
    async ({ to, name, values, selectableCount }) => {
      console.error(`[wa-mcp-server] Handling wa_send_poll to ${to}`);
      const denyReason = checkTargetChatAllowed(to);
      if (denyReason) {
        return { isError: true, content: [{ type: "text", text: denyReason }] };
      }

      const result = await callBridge("/send-poll", "POST", { to, name, values, selectableCount });
      if (!result.ok) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Failed to send WhatsApp poll: ${result.error || JSON.stringify(result.data)}`
            }
          ]
        };
      }
      return {
        content: [{ type: "text", text: JSON.stringify(result.data, null, 2) }]
      };
    }
  );

  // Tool 3f: wa_set_presence
  server.tool(
    "wa_set_presence",
    "Update WhatsApp chat presence indicator ('composing' typing, 'recording' voice note, or 'paused')",
    {
      to: z.string().describe("Target WhatsApp chat JID"),
      presence: z.enum(["composing", "recording", "paused"]).describe("Presence indicator state"),
      ttlMs: z.number().int().min(5000).max(300000).optional().describe("Auto-expiry duration in ms for composing/recording")
    },
    async ({ to, presence, ttlMs }) => {
      console.error(`[wa-mcp-server] Handling wa_set_presence (${presence}) to ${to}`);
      const denyReason = checkTargetChatAllowed(to);
      if (denyReason) {
        return { isError: true, content: [{ type: "text", text: denyReason }] };
      }

      const payload = { to, presence };
      if (ttlMs) payload.ttlMs = ttlMs;

      const result = await callBridge("/set-presence", "POST", payload);
      if (!result.ok) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Failed to set WhatsApp presence: ${result.error || JSON.stringify(result.data)}`
            }
          ]
        };
      }
      return {
        content: [{ type: "text", text: JSON.stringify(result.data, null, 2) }]
      };
    }
  );

  // Tool 3g: wa_group_info
  server.tool(
    "wa_group_info",
    "Fetch WhatsApp group metadata, member count, and participant lists (including admin roles and member IDs to tag)",
    {
      groupJid: z.string().describe("Target WhatsApp group JID (e.g. 123456789-987654@g.us)")
    },
    async ({ groupJid }) => {
      console.error(`[wa-mcp-server] Handling wa_group_info for ${groupJid}`);
      const denyReason = checkTargetChatAllowed(groupJid);
      if (denyReason) {
        return { isError: true, content: [{ type: "text", text: denyReason }] };
      }

      const result = await callBridge("/group-info", "POST", { groupJid });
      if (!result.ok) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Failed to fetch group info: ${result.error || JSON.stringify(result.data)}`
            }
          ]
        };
      }
      return {
        content: [{ type: "text", text: JSON.stringify(result.data, null, 2) }]
      };
    }
  );

  // Tool 4: wa_react
  server.tool(
    "wa_react",
    "React with an emoji (e.g. '⏳', '✅', '👍', or '' to clear) to a WhatsApp message",
    {
      to: z.string().describe("Target WhatsApp chat JID"),
      messageId: z.string().describe("Message ID to react to"),
      emoji: z.string().describe("Emoji symbol to react with, or empty string to clear reaction")
    },
    async ({ to, messageId, emoji }) => {
      console.error(`[wa-mcp-server] Handling wa_react to ${to}, msg: ${messageId}, emoji: ${emoji}`);
      const denyReason = checkTargetChatAllowed(to);
      if (denyReason) {
        return { isError: true, content: [{ type: "text", text: denyReason }] };
      }

      const payload = { to, messageId, emoji };
      const result = await callBridge("/send-reaction", "POST", payload);
      if (!result.ok) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Failed to react to WhatsApp message: ${result.error || JSON.stringify(result.data)}`
            }
          ]
        };
      }
      return {
        content: [{ type: "text", text: JSON.stringify(result.data, null, 2) }]
      };
    }
  );
}

// Tool 5: wa_read_logs
server.tool(
  "wa_read_logs",
  "Safely read recent chat history and inbound message logs from disk",
  {
    chatJid: z.string().optional().describe("Optional JID filter to read messages from a specific conversation"),
    limit: z.number().int().min(1).max(50).default(20).describe("Maximum number of recent log lines to retrieve (default: 20)")
  },
  async ({ chatJid, limit }) => {
    // Non-owner sessions are strictly locked to their own chat JID
    const effectiveChatJid = !AGY_IS_OWNER && AGY_ALLOWED_CHAT_JID ? AGY_ALLOWED_CHAT_JID : chatJid;
    console.error(`[wa-mcp-server] Handling wa_read_logs (chatJid: ${effectiveChatJid || "all"}, limit: ${limit})`);
    const logsDir = path.resolve(ROOT_DIR, "logs");

    if (!fs.existsSync(logsDir)) {
      return {
        content: [
          {
            type: "text",
            text: "Logs directory does not exist yet. No chat logs recorded."
          }
        ]
      };
    }

    try {
      const files = fs
        .readdirSync(logsDir)
        .filter((f) => f.endsWith(".jsonl"))
        .sort()
        .reverse();

      if (files.length === 0) {
        return {
          content: [{ type: "text", text: "No .jsonl log files found in logs/ directory." }]
        };
      }

      const matchingRecords = [];
      for (const file of files) {
        const fullPath = path.join(logsDir, file);
        const content = fs.readFileSync(fullPath, "utf-8");
        const lines = content.split("\n").filter((line) => line.trim().length > 0);

        for (let i = lines.length - 1; i >= 0; i--) {
          try {
            const record = JSON.parse(lines[i]);
            if (!effectiveChatJid || record.remoteJid === effectiveChatJid || record.chatJid === effectiveChatJid) {
              matchingRecords.push(record);
              if (matchingRecords.length >= limit) break;
            }
          } catch {}
        }
        if (matchingRecords.length >= limit) break;
      }

      if (matchingRecords.length === 0) {
        return {
          content: [
            {
              type: "text",
              text: effectiveChatJid
                ? `No messages found matching chatJid: ${effectiveChatJid}`
                : "No log records found."
            }
          ]
        };
      }

      return {
        content: [{ type: "text", text: JSON.stringify(matchingRecords.reverse(), null, 2) }]
      };
    } catch (err) {
      console.error("[wa-mcp-server] Error reading chat logs:", err);
      return {
        isError: true,
        content: [{ type: "text", text: `Error reading logs: ${err.message}` }]
      };
    }
  }
);

// Tool 6: wa_get_media
server.tool(
  "wa_get_media",
  "Inspect metadata and local disk paths for temporary inbound media files in temp/media/",
  {
    mediaId: z.string().optional().describe("Optional specific media ID / filename to query"),
    limit: z.number().int().min(1).max(20).default(10).describe("Maximum items to list (default: 10)")
  },
  async ({ mediaId, limit }) => {
    console.error(`[wa-mcp-server] Handling wa_get_media (mediaId: ${mediaId || "latest"}, limit: ${limit})`);
    const mediaDir = path.resolve(ROOT_DIR, "temp", "media");

    if (!fs.existsSync(mediaDir)) {
      return {
        content: [{ type: "text", text: "Media directory temp/media/ does not exist. No inbound media available." }]
      };
    }

    try {
      const indexPath = path.join(mediaDir, "index.jsonl");
      if (fs.existsSync(indexPath)) {
        const content = fs.readFileSync(indexPath, "utf-8");
        const lines = content.split("\n").filter((l) => l.trim().length > 0);
        const entries = [];

        for (let i = lines.length - 1; i >= 0; i--) {
          try {
            const entry = JSON.parse(lines[i]);
            if (!AGY_IS_OWNER && AGY_ALLOWED_CHAT_JID && entry.chatJid !== AGY_ALLOWED_CHAT_JID) {
              continue;
            }
            if (!mediaId || entry.mediaId === mediaId || entry.fileName === mediaId) {
              entries.push(entry);
              if (entries.length >= limit) break;
            }
          } catch {}
        }
        return {
          content: [{ type: "text", text: JSON.stringify(entries.reverse(), null, 2) }]
        };
      }

      const files = fs.readdirSync(mediaDir).filter((f) => f !== ".gitkeep" && f !== "index.jsonl");
      if (files.length === 0) {
        return {
          content: [{ type: "text", text: "No downloaded media files found in temp/media/." }]
        };
      }

      const fileStats = [];
      for (const file of files) {
        if (mediaId && !file.includes(mediaId)) continue;
        const fullPath = path.join(mediaDir, file);
        const stat = fs.statSync(fullPath);
        fileStats.push({
          fileName: file,
          localFilePath: path.relative(ROOT_DIR, fullPath).replace(/\\/g, "/"),
          sizeBytes: stat.size,
          modifiedAt: stat.mtime.toISOString()
        });
        if (fileStats.length >= limit) break;
      }

      return {
        content: [{ type: "text", text: JSON.stringify(fileStats, null, 2) }]
      };
    } catch (err) {
      console.error("[wa-mcp-server] Error reading media records:", err);
      return {
        isError: true,
        content: [{ type: "text", text: `Error querying media: ${err.message}` }]
      };
    }
  }
);

// Connect to stdio transport
async function run() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("[wa-mcp-server] WhatsApp MCP Server v0.2.0 successfully started on stdio");
}

run().catch((err) => {
  console.error("[wa-mcp-server] Fatal server error:", err);
  process.exit(1);
});
