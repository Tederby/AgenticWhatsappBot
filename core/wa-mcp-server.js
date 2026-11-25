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

if (DISABLE_WA_MESSAGING) {
  console.error("[wa-mcp-server] Notice: Outbound WhatsApp messaging tools disabled for this instance.");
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
    const timer = setTimeout(() => controller.abort(), 6000);
    const options = {
      method,
      headers: { "Content-Type": "application/json" },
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
  version: "0.1.0"
});

// Tool 1: wa_status
server.tool(
  "wa_status",
  "Check WhatsApp socket connectivity, bot status, and connection mode",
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
      text: z.string().min(1).describe("Message text content to send (can include @phone or @lid to tag)"),
      quoteMessageId: z.string().optional().describe("Optional message ID to quote as a contextual reply"),
      mentions: z.array(z.string()).optional().describe("Optional list of JIDs or phone numbers to tag/mention in this message")
    },
    async ({ to, text, quoteMessageId, mentions }) => {
      console.error(`[wa-mcp-server] Handling wa_send_message to ${to}`);
      const payload = { to, text };
      if (quoteMessageId) {
        payload.quoteMessageId = quoteMessageId;
      }
      if (Array.isArray(mentions) && mentions.length > 0) {
        payload.mentions = mentions;
      }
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
        content: [
          {
            type: "text",
            text: JSON.stringify(result.data, null, 2)
          }
        ]
      };
    }
  );

  // Tool 3: wa_send_media
  server.tool(
    "wa_send_media",
    "Send an image, document, video, or audio file from sandbox/ or temp/media/ to WhatsApp",
    {
      to: z.string().describe("Target WhatsApp recipient JID"),
      filePath: z.string().describe("Local filesystem path to media file (must reside in sandbox/ or temp/media/)"),
      caption: z.string().optional().describe("Optional caption text accompanying the media")
    },
    async ({ to, filePath, caption }) => {
      console.error(`[wa-mcp-server] Handling wa_send_media to ${to}, file: ${filePath}`);

      // Verify path boundaries: strictly sandbox/ or temp/media/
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
      if (caption) {
        payload.caption = caption;
      }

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
        content: [
          {
            type: "text",
            text: JSON.stringify(result.data, null, 2)
          }
        ]
      };
    }
  );

  // Tool 3b: wa_send_sticker
  server.tool(
    "wa_send_sticker",
    "Send an image, video, or WebP file as a native WhatsApp sticker (automatically converted via ffmpeg if needed)",
    {
      to: z.string().describe("Target WhatsApp recipient JID"),
      filePath: z.string().describe("Local filesystem path to sticker or image file in sandbox/ or temp/media/")
    },
    async ({ to, filePath }) => {
      console.error(`[wa-mcp-server] Handling wa_send_sticker to ${to}, file: ${filePath}`);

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

      const result = await callBridge("/send-sticker", "POST", { to, filePath: verifiedPath });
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
        content: [
          {
            type: "text",
            text: JSON.stringify(result.data, null, 2)
          }
        ]
      };
    }
  );

  // Tool 3c: wa_group_info
  server.tool(
    "wa_group_info",
    "Fetch WhatsApp group metadata, member count, and participant lists (including admin roles and member IDs to tag)",
    {
      groupJid: z.string().describe("Target WhatsApp group JID (e.g. 123456789-987654@g.us)")
    },
    async ({ groupJid }) => {
      console.error(`[wa-mcp-server] Handling wa_group_info for ${groupJid}`);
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
        content: [
          {
            type: "text",
            text: JSON.stringify(result.data, null, 2)
          }
        ]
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
        content: [
          {
            type: "text",
            text: JSON.stringify(result.data, null, 2)
          }
        ]
      };
    }
  );
}

// Tool 4: wa_read_logs
server.tool(
  "wa_read_logs",
  "Safely read recent chat history and inbound message logs from disk",
  {
    chatJid: z.string().optional().describe("Optional JID filter to read messages from a specific conversation"),
    limit: z.number().int().min(1).max(50).default(20).describe("Maximum number of recent log lines to retrieve (default: 20)")
  },
  async ({ chatJid, limit }) => {
    console.error(`[wa-mcp-server] Handling wa_read_logs (chatJid: ${chatJid || "all"}, limit: ${limit})`);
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
          content: [
            {
              type: "text",
              text: "No .jsonl log files found in logs/ directory."
            }
          ]
        };
      }

      const matchingRecords = [];
      for (const file of files) {
        const fullPath = path.join(logsDir, file);
        const content = fs.readFileSync(fullPath, "utf-8");
        const lines = content.split("\n").filter((line) => line.trim().length > 0);

        // Read in reverse (newest first)
        for (let i = lines.length - 1; i >= 0; i--) {
          try {
            const record = JSON.parse(lines[i]);
            if (!chatJid || record.remoteJid === chatJid || record.chatJid === chatJid) {
              matchingRecords.push(record);
              if (matchingRecords.length >= limit) {
                break;
              }
            }
          } catch {
            // Ignore corrupted lines
          }
        }
        if (matchingRecords.length >= limit) {
          break;
        }
      }

      if (matchingRecords.length === 0) {
        return {
          content: [
            {
              type: "text",
              text: chatJid
                ? `No messages found matching chatJid: ${chatJid}`
                : "No log records found."
            }
          ]
        };
      }

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(matchingRecords.reverse(), null, 2)
          }
        ]
      };
    } catch (err) {
      console.error("[wa-mcp-server] Error reading chat logs:", err);
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `Error reading logs: ${err.message}`
          }
        ]
      };
    }
  }
);

// Tool 5: wa_get_media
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
        content: [
          {
            type: "text",
            text: "Media directory temp/media/ does not exist. No inbound media available."
          }
        ]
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
            if (!mediaId || entry.mediaId === mediaId || entry.fileName === mediaId) {
              entries.push(entry);
              if (entries.length >= limit) {
                break;
              }
            }
          } catch {
            // Ignore corrupted lines
          }
        }
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(entries.reverse(), null, 2)
            }
          ]
        };
      }

      // If no index.jsonl exists yet, scan the filesystem
      const files = fs
        .readdirSync(mediaDir)
        .filter((f) => f !== ".gitkeep" && f !== "index.jsonl");

      if (files.length === 0) {
        return {
          content: [
            {
              type: "text",
              text: "No downloaded media files found in temp/media/."
            }
          ]
        };
      }

      const fileStats = [];
      for (const file of files) {
        if (mediaId && !file.includes(mediaId)) {
          continue;
        }
        const fullPath = path.join(mediaDir, file);
        const stat = fs.statSync(fullPath);
        fileStats.push({
          fileName: file,
          localFilePath: path.relative(ROOT_DIR, fullPath).replace(/\\/g, "/"),
          sizeBytes: stat.size,
          modifiedAt: stat.mtime.toISOString()
        });
        if (fileStats.length >= limit) {
          break;
        }
      }

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(fileStats, null, 2)
          }
        ]
      };
    } catch (err) {
      console.error("[wa-mcp-server] Error reading media records:", err);
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `Error querying media: ${err.message}`
          }
        ]
      };
    }
  }
);

// Connect to stdio transport
async function run() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("[wa-mcp-server] WhatsApp MCP Server successfully started on stdio");
}

run().catch((err) => {
  console.error("[wa-mcp-server] Fatal server error:", err);
  process.exit(1);
});
