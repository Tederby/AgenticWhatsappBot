import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_CACHE_PATH = path.join(__dirname, "playwright-tools-cache.json");

const BLOCKED_LOCAL_ORIGINS = [
  "http://127.0.0.1",
  "http://localhost",
  "http://[::1]",
  "https://127.0.0.1",
  "https://localhost",
  "https://[::1]"
].join(";");

function parseSseOrJson(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    return JSON.parse(trimmed);
  }
  const lines = trimmed.split(/\r?\n/);
  let lastParsed = null;
  for (const line of lines) {
    if (line.startsWith("data:")) {
      const payload = line.slice(5).trim();
      if (payload && (payload.startsWith("{") || payload.startsWith("["))) {
        try {
          lastParsed = JSON.parse(payload);
        } catch {}
      }
    }
  }
  return lastParsed;
}

function readJsonBody(req, maxBytes = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf-8").trim();
      if (!raw) return resolve(null);
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(new Error(`Invalid JSON body: ${err.message}`));
      }
    });
    req.on("error", reject);
  });
}

function resolvePlaywrightBin(configuredBin = "playwright-mcp") {
  if (configuredBin && path.isAbsolute(configuredBin) && fs.existsSync(configuredBin)) {
    return configuredBin;
  }
  // Check sibling of current node executable first (NVM environments where PATH may be minimal)
  const nodeDir = path.dirname(process.execPath);
  const sibling = path.join(nodeDir, configuredBin || "playwright-mcp");
  if (fs.existsSync(sibling)) return sibling;
  return configuredBin || "playwright-mcp";
}

/**
 * Lazy, Shared, Volatile MCP HTTP Proxy for `playwright-mcp`:
 * - Listens on localhost inside `agent-daemon` (0 MB extra process overhead).
 * - While Cold (default): answers `initialize`, `notifications/*`, `ping`, and `tools/list`
 *   instantly from static cache WITHOUT spawning `playwright-mcp` (0 MB RAM).
 * - On first `tools/call`: spawns a single shared `playwright-mcp` process (`--isolated`,
 *   without `--shared-browser-context` so every connected session gets an isolated browser context)
 *   and transparently replays `initialize` for that virtual client.
 * - After `idleTtlMs` (default 5 min) with no `tools/call`: kills the entire process group
 *   (including Chromium children), wipes temp dir, and returns to Cold (0 MB RAM).
 */
export class PlaywrightLazyProxy {
  constructor({
    config,
    cachePath = DEFAULT_CACHE_PATH,
    logger = console,
    spawnUpstreamFn = null
  }) {
    this.config = config;
    this.cachePath = cachePath;
    this.logger = logger;
    this._spawnUpstreamFn = spawnUpstreamFn;

    this.proxyPort = config.playwrightProxyPort ?? 39175;
    this.internalPort = config.playwrightInternalPort ?? 39176;
    this.idleTtlMs = config.playwrightIdleTtlMs ?? 5 * 60 * 1000;
    this.tmpDir = config.playwrightTmpDir || path.join(config.rootDir || process.cwd(), "sandbox", "playwright-tmp");
    this.playwrightBin = resolvePlaywrightBin(config.playwrightBin || "playwright-mcp");

    this.cache = this._loadCache();
    this.server = null;
    this.child = null;
    this.state = "cold"; // "cold" | "starting" | "warm"
    this._startingPromise = null;
    this._idleTimer = null;
    this._lastActivityAt = null;
    this._inFlightCalls = 0;
    this._totalToolCalls = 0;
    this._wakeups = 0;

    // virtualSessionId -> { initParams, upstreamSessionId, createdAt, lastUsedAt }
    this.virtualSessions = new Map();
  }

  _loadCache() {
    try {
      const raw = fs.readFileSync(this.cachePath, "utf-8");
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.tools)) return parsed;
    } catch (err) {
      this.logger.warn?.({ err: err.message, cachePath: this.cachePath }, "[playwright-proxy] Tools cache missing; using minimal fallback");
    }
    return {
      protocolVersion: "2025-03-26",
      capabilities: { tools: { listChanged: true } },
      serverInfo: { name: "Playwright", version: "1.0.0" },
      tools: []
    };
  }

  getProxyUrl() {
    return `http://127.0.0.1:${this.proxyPort}/mcp`;
  }

  getUpstreamUrl() {
    return `http://127.0.0.1:${this.internalPort}/mcp`;
  }

  async start() {
    if (this.server) return this.proxyPort;
    this.server = http.createServer((req, res) => {
      this._handleRequest(req, res).catch((err) => {
        this.logger.error?.({ err: err.message }, "[playwright-proxy] Unhandled request error");
        if (!res.headersSent) {
          this._sendJson(res, 500, {
            jsonrpc: "2.0",
            error: { code: -32603, message: err.message || "Internal proxy error" }
          });
        }
      });
    });

    await new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.proxyPort, "127.0.0.1", () => {
        const addr = this.server.address();
        if (addr && typeof addr === "object") {
          this.proxyPort = addr.port;
        }
        resolve();
      });
    });

    this.logger.info?.(
      { url: this.getProxyUrl(), idleTtlMs: this.idleTtlMs, cachedTools: this.cache.tools.length },
      "[playwright-proxy] Lazy volatile MCP proxy listening (Cold: 0 MB)"
    );
    return this.proxyPort;
  }

  async stop() {
    this._clearIdleTimer();
    this._killUpstream("shutdown");
    this.virtualSessions.clear();
    if (this.server) {
      const srv = this.server;
      this.server = null;
      await new Promise((resolve) => srv.close(() => resolve()));
    }
  }

  _sendJson(res, statusCode, payload, extraHeaders = {}) {
    const body = JSON.stringify(payload);
    res.writeHead(statusCode, {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(body),
      ...extraHeaders
    });
    res.end(body);
  }

  async _handleRequest(req, res) {
    const urlPath = (req.url || "/").split("?")[0];
    if (urlPath === "/health") {
      return this._sendJson(res, 200, { ok: true, ...this.getStats() });
    }
    if (urlPath !== "/mcp" && urlPath !== "/") {
      return this._sendJson(res, 404, { error: "Not found" });
    }

    const method = (req.method || "GET").toUpperCase();

    if (method === "GET") {
      // Streamable HTTP servers without server-initiated SSE notifications return 405
      res.writeHead(405, { Allow: "POST, DELETE" });
      res.end();
      return;
    }

    if (method === "DELETE") {
      const vSid = req.headers["mcp-session-id"];
      if (vSid && this.virtualSessions.has(vSid)) {
        const sess = this.virtualSessions.get(vSid);
        this.virtualSessions.delete(vSid);
        if (this.state === "warm" && sess?.upstreamSessionId) {
          fetch(this.getUpstreamUrl(), {
            method: "DELETE",
            headers: { "mcp-session-id": sess.upstreamSessionId }
          }).catch(() => {});
        }
      }
      res.writeHead(204);
      res.end();
      return;
    }

    if (method !== "POST") {
      res.writeHead(405, { Allow: "POST, DELETE" });
      res.end();
      return;
    }

    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      return this._sendJson(res, 400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: err.message }
      });
    }

    if (!body || typeof body !== "object") {
      return this._sendJson(res, 400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid JSON-RPC request" }
      });
    }

    const rpcMethod = String(body.method || "");
    const rpcId = body.id;
    const incomingSid = req.headers["mcp-session-id"] ? String(req.headers["mcp-session-id"]) : null;

    // 1. Cold-handled lifecycle methods (ZERO upstream spawn!)
    if (rpcMethod === "initialize") {
      const vSid = `vpw_${crypto.randomBytes(12).toString("hex")}`;
      const now = Date.now();
      this.virtualSessions.set(vSid, {
        initParams: body.params || {
          protocolVersion: this.cache.protocolVersion || "2025-03-26",
          capabilities: {},
          clientInfo: { name: "agy-proxy", version: "1.0" }
        },
        upstreamSessionId: null,
        createdAt: now,
        lastUsedAt: now
      });
      this._pruneStaleVirtualSessions();

      return this._sendJson(
        res,
        200,
        {
          jsonrpc: "2.0",
          id: rpcId,
          result: {
            protocolVersion: this.cache.protocolVersion || "2025-03-26",
            capabilities: this.cache.capabilities || { tools: { listChanged: true } },
            serverInfo: this.cache.serverInfo || { name: "Playwright", version: "1.0.0" }
          }
        },
        { "mcp-session-id": vSid }
      );
    }

    if (rpcMethod.startsWith("notifications/")) {
      if (incomingSid && this.virtualSessions.has(incomingSid)) {
        this.virtualSessions.get(incomingSid).lastUsedAt = Date.now();
      }
      res.writeHead(202);
      res.end();
      return;
    }

    if (rpcMethod === "ping") {
      return this._sendJson(res, 200, { jsonrpc: "2.0", id: rpcId, result: {} });
    }

    if (rpcMethod === "tools/list") {
      if (incomingSid && this.virtualSessions.has(incomingSid)) {
        this.virtualSessions.get(incomingSid).lastUsedAt = Date.now();
      }
      return this._sendJson(res, 200, {
        jsonrpc: "2.0",
        id: rpcId,
        result: { tools: this.cache.tools || [] }
      });
    }

    if (rpcMethod === "resources/list") {
      return this._sendJson(res, 200, { jsonrpc: "2.0", id: rpcId, result: { resources: [] } });
    }

    if (rpcMethod === "prompts/list") {
      return this._sendJson(res, 200, { jsonrpc: "2.0", id: rpcId, result: { prompts: [] } });
    }

    // 2. Active tool call (or other dynamic RPC) -> Wake up shared volatile Playwright MCP!
    this._inFlightCalls++;
    this._clearIdleTimer();
    if (rpcMethod === "tools/call") this._totalToolCalls++;

    try {
      const responseJson = await this._forwardToUpstream(incomingSid, body);
      this._lastActivityAt = Date.now();
      return this._sendJson(res, 200, responseJson);
    } catch (err) {
      this.logger.error?.({ err: err.message, rpcMethod }, "[playwright-proxy] Upstream call failed");
      return this._sendJson(res, 200, {
        jsonrpc: "2.0",
        id: rpcId ?? null,
        error: { code: -32603, message: `Playwright proxy error: ${err.message}` }
      });
    } finally {
      this._inFlightCalls = Math.max(0, this._inFlightCalls - 1);
      if (this._inFlightCalls === 0 && this.state === "warm") {
        this._armIdleTimer();
      }
    }
  }

  async _forwardToUpstream(virtualSid, rpcBody, { retried = false } = {}) {
    await this._ensureUpstreamWarm();

    let sess = virtualSid ? this.virtualSessions.get(virtualSid) : null;
    if (!sess) {
      // Auto-register virtual session if client sent a call without prior initialize on this daemon instance
      const fallbackSid = virtualSid || `vpw_${crypto.randomBytes(8).toString("hex")}`;
      sess = {
        initParams: {
          protocolVersion: this.cache.protocolVersion || "2025-03-26",
          capabilities: {},
          clientInfo: { name: "agy-proxy", version: "1.0" }
        },
        upstreamSessionId: null,
        createdAt: Date.now(),
        lastUsedAt: Date.now()
      };
      this.virtualSessions.set(fallbackSid, sess);
    }
    sess.lastUsedAt = Date.now();

    if (!sess.upstreamSessionId) {
      sess.upstreamSessionId = await this._initializeUpstreamSession(sess.initParams);
    }

    const res = await fetch(this.getUpstreamUrl(), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "mcp-session-id": sess.upstreamSessionId
      },
      body: JSON.stringify(rpcBody)
    });

    if ((res.status === 404 || res.status === 400) && !retried) {
      // Upstream session expired or restarted; re-initialize once seamlessly
      sess.upstreamSessionId = null;
      return this._forwardToUpstream(virtualSid, rpcBody, { retried: true });
    }

    const rawText = await res.text();
    const parsed = parseSseOrJson(rawText);
    if (!parsed) {
      throw new Error(`Unexpected upstream response (HTTP ${res.status}): ${rawText.slice(0, 200)}`);
    }
    return parsed;
  }

  async _initializeUpstreamSession(initParams) {
    const initRes = await fetch(this.getUpstreamUrl(), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream"
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: initParams
      })
    });
    if (!initRes.ok) {
      const txt = await initRes.text().catch(() => "");
      throw new Error(`Upstream initialize failed (HTTP ${initRes.status}): ${txt.slice(0, 200)}`);
    }
    const sid = initRes.headers.get("mcp-session-id");
    await initRes.text().catch(() => "");
    if (!sid) {
      throw new Error("Upstream initialize did not return mcp-session-id header");
    }
    await fetch(this.getUpstreamUrl(), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "mcp-session-id": sid
      },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })
    });
    return sid;
  }

  async _ensureUpstreamWarm() {
    if (this.state === "warm" && this.child && !this.child.killed) {
      return;
    }
    if (this._startingPromise) {
      return this._startingPromise;
    }

    this.state = "starting";
    this._startingPromise = this._startUpstream()
      .then(() => {
        this.state = "warm";
        this._wakeups++;
        this._lastActivityAt = Date.now();
        this.logger.info?.(
          { pid: this.child?.pid, internalPort: this.internalPort, wakeups: this._wakeups },
          "[playwright-proxy] Shared playwright-mcp is now WARM"
        );
      })
      .catch((err) => {
        this._killUpstream("start_failed");
        throw err;
      })
      .finally(() => {
        this._startingPromise = null;
      });

    return this._startingPromise;
  }

  async _startUpstream() {
    fs.mkdirSync(this.tmpDir, { recursive: true });
    // Clear stale upstream session mappings whenever starting fresh
    for (const sess of this.virtualSessions.values()) {
      sess.upstreamSessionId = null;
    }

    if (typeof this._spawnUpstreamFn === "function") {
      this.child = await this._spawnUpstreamFn(this.internalPort, this.tmpDir);
      return;
    }

    const args = [
      "--port",
      String(this.internalPort),
      "--host",
      "127.0.0.1",
      "--browser",
      "chromium",
      "--headless",
      "--no-sandbox",
      "--isolated",
      "--caps",
      "vision,pdf",
      "--blocked-origins",
      BLOCKED_LOCAL_ORIGINS
    ];

    const child = spawn(this.playwrightBin, args, {
      cwd: this.tmpDir,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"]
    });
    this.child = child;

    let stderrTail = "";
    child.stderr?.on("data", (d) => {
      stderrTail = (stderrTail + d.toString("utf-8")).slice(-2000);
    });
    child.on("exit", (code, signal) => {
      if (this.child === child) {
        this.child = null;
        this.state = "cold";
        this._clearIdleTimer();
        for (const sess of this.virtualSessions.values()) {
          sess.upstreamSessionId = null;
        }
        this.logger.info?.({ code, signal }, "[playwright-proxy] Upstream playwright-mcp exited (now Cold: 0 MB)");
      }
    });

    // Wait until HTTP endpoint accepts connections (up to 15s)
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      if (!this.child || this.child.exitCode !== null) {
        throw new Error(`playwright-mcp exited early: ${stderrTail.trim() || "unknown error"}`);
      }
      try {
        const probe = await fetch(this.getUpstreamUrl(), { method: "GET" });
        // Any HTTP response (even 400/405/406) means the server is listening
        if (probe.status > 0) return;
      } catch {}
      await new Promise((r) => setTimeout(r, 150));
    }
    throw new Error(`Timed out waiting for playwright-mcp on port ${this.internalPort}`);
  }

  _armIdleTimer() {
    this._clearIdleTimer();
    if (!this.idleTtlMs || this.idleTtlMs <= 0) return;
    this._idleTimer = setTimeout(() => {
      if (this._inFlightCalls > 0) {
        this._armIdleTimer();
        return;
      }
      this._killUpstream("volatile_idle_ttl");
    }, this.idleTtlMs);
    if (this._idleTimer.unref) this._idleTimer.unref();
  }

  _clearIdleTimer() {
    if (this._idleTimer) {
      clearTimeout(this._idleTimer);
      this._idleTimer = null;
    }
  }

  _killUpstream(reason = "volatile_idle_ttl") {
    this._clearIdleTimer();
    const child = this.child;
    this.child = null;
    this.state = "cold";
    for (const sess of this.virtualSessions.values()) {
      sess.upstreamSessionId = null;
    }

    if (child && child.pid) {
      this.logger.info?.(
        { pid: child.pid, reason },
        "[playwright-proxy] Volatile kill of shared playwright-mcp + Chromium children (returning to 0 MB)"
      );
      try {
        // Kill entire process group (playwright-mcp + headless Chromium children)
        process.kill(-child.pid, "SIGTERM");
      } catch {
        try {
          child.kill("SIGTERM");
        } catch {}
      }
      setTimeout(() => {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          try {
            child.kill("SIGKILL");
          } catch {}
        }
      }, 1200).unref?.();
    }

    // Wipe temporary Playwright workspace so zero volatile state lingers on disk
    try {
      if (fs.existsSync(this.tmpDir)) {
        fs.rmSync(this.tmpDir, { recursive: true, force: true });
      }
    } catch {}
  }

  _pruneStaleVirtualSessions() {
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    for (const [sid, sess] of this.virtualSessions.entries()) {
      if (sess.lastUsedAt < cutoff) {
        this.virtualSessions.delete(sid);
      }
    }
  }

  getStats() {
    const now = Date.now();
    const isWarm = this.state === "warm" && Boolean(this.child);
    let idleRemainingSeconds = null;
    if (isWarm && this._lastActivityAt && this.idleTtlMs > 0) {
      idleRemainingSeconds = Math.max(0, Math.ceil((this.idleTtlMs - (now - this._lastActivityAt)) / 1000));
    }
    return {
      enabled: Boolean(this.config.playwrightProxyEnabled !== false),
      state: this.state,
      running: isWarm,
      pid: isWarm ? this.child?.pid || null : null,
      proxyUrl: this.getProxyUrl(),
      idleTtlMs: this.idleTtlMs,
      idleRemainingSeconds,
      inFlightCalls: this._inFlightCalls,
      activeVirtualSessions: this.virtualSessions.size,
      totalToolCalls: this._totalToolCalls,
      wakeups: this._wakeups
    };
  }
}

export default PlaywrightLazyProxy;
