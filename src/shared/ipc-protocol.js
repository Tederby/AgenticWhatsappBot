import EventEmitter from "node:events";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

export function formatRpcError(err) {
  if (!(err instanceof Error)) return String(err);
  const base = err.message || err.name || "RPC error";
  const cause = err.cause;
  if (!cause) return base;
  let causeText = "";
  if (typeof cause === "string") {
    causeText = cause;
  } else if (typeof cause === "object") {
    const code = cause.code ? String(cause.code) : "";
    const msg = cause.message ? String(cause.message) : "";
    if (code && msg && !msg.includes(code)) {
      causeText = `${code}: ${msg}`;
    } else {
      causeText = msg || code || String(cause);
    }
  } else {
    causeText = String(cause);
  }
  if (!causeText || base.includes(causeText)) return base;
  return `${base} (${causeText})`;
}

/**
 * Authenticated NDJSON-framed Unix Domain Socket IPC Server (hosted by wa-gateway).
 * Handles RPC requests from agent-daemon and broadcasts gateway events.
 */
export class IpcServer extends EventEmitter {
  constructor({ socketPath, secret, onRpc, logger = console }) {
    super();
    this.socketPath = socketPath;
    this.secret = secret;
    this.onRpc = onRpc;
    this.logger = logger;
    this.server = null;
    this.clients = new Set();
  }

  async start() {
    const dir = path.dirname(this.socketPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    // Remove stale socket file if left behind by an unclean shutdown
    if (fs.existsSync(this.socketPath)) {
      try {
        fs.unlinkSync(this.socketPath);
      } catch {}
    }

    return new Promise((resolve, reject) => {
      this.server = net.createServer((socket) => this._handleConnection(socket));
      this.server.on("error", (err) => {
        this.logger.error?.({ err }, "[ipc-server] Server error");
        reject(err);
      });
      this.server.listen(this.socketPath, () => {
        try {
          fs.chmodSync(this.socketPath, 0o600);
        } catch {}
        this.logger.info?.({ socketPath: this.socketPath }, "[ipc-server] Listening on Unix socket");
        resolve();
      });
    });
  }

  _handleConnection(socket) {
    const client = {
      socket,
      authenticated: false,
      buffer: ""
    };

    const authTimer = setTimeout(() => {
      if (!client.authenticated) {
        socket.destroy();
      }
    }, 5000);
    if (authTimer.unref) authTimer.unref();

    socket.on("data", (chunk) => {
      client.buffer += chunk.toString("utf-8");
      let nl;
      while ((nl = client.buffer.indexOf("\n")) !== -1) {
        const line = client.buffer.slice(0, nl).trim();
        client.buffer = client.buffer.slice(nl + 1);
        if (!line) continue;
        this._handleFrame(client, line, authTimer);
      }
    });

    socket.on("close", () => {
      clearTimeout(authTimer);
      if (this.clients.has(client)) {
        this.clients.delete(client);
        this.emit("client_disconnected", client);
      }
    });

    socket.on("error", () => {
      clearTimeout(authTimer);
      this.clients.delete(client);
    });
  }

  _sendFrame(socket, obj) {
    if (!socket || socket.destroyed) return false;
    try {
      socket.write(JSON.stringify(obj) + "\n");
      return true;
    } catch {
      return false;
    }
  }

  async _handleFrame(client, line, authTimer) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }

    if (!client.authenticated) {
      if (msg.kind === "auth" && msg.secret === this.secret) {
        client.authenticated = true;
        clearTimeout(authTimer);
        this.clients.add(client);
        this._sendFrame(client.socket, { kind: "auth_ok" });
        this.emit("client_connected", client);
      } else {
        this._sendFrame(client.socket, { kind: "auth_error", error: "Invalid IPC secret" });
        client.socket.destroy();
      }
      return;
    }

    if (msg.kind === "ping") {
      this._sendFrame(client.socket, { kind: "pong", ts: Date.now() });
      return;
    }

    if (msg.kind === "rpc_req") {
      const { id, method, params } = msg;
      try {
        if (typeof this.onRpc !== "function") {
          throw new Error("No RPC handler registered");
        }
        const data = await this.onRpc(method, params || {});
        this._sendFrame(client.socket, { kind: "rpc_res", id, ok: true, data });
      } catch (err) {
        this._sendFrame(client.socket, {
          kind: "rpc_res",
          id,
          ok: false,
          error: formatRpcError(err)
        });
      }
      return;
    }

    if (msg.kind === "event") {
      this.emit("event", msg.event, msg.payload);
    }
  }

  sendToClient(client, event, payload) {
    if (!client?.authenticated) return false;
    return this._sendFrame(client.socket, { kind: "event", event, payload });
  }

  broadcastEvent(event, payload) {
    let count = 0;
    for (const client of this.clients) {
      if (this._sendFrame(client.socket, { kind: "event", event, payload })) {
        count++;
      }
    }
    return count;
  }

  async close() {
    for (const client of this.clients) {
      try {
        client.socket.destroy();
      } catch {}
    }
    this.clients.clear();

    if (this.server) {
      await new Promise((resolve) => {
        try {
          this.server.close(() => resolve());
        } catch {
          resolve();
        }
      });
      this.server = null;
    }

    if (fs.existsSync(this.socketPath)) {
      try {
        fs.unlinkSync(this.socketPath);
      } catch {}
    }
  }
}

/**
 * Resilient auto-reconnecting Unix Domain Socket IPC Client (used by agent-daemon).
 * Never crashes when wa-gateway restarts or enters LOGGED_OUT pause.
 */
export class IpcClient extends EventEmitter {
  constructor({ socketPath, secret, logger = console, reconnectMinMs = 500, reconnectMaxMs = 3000 }) {
    super();
    this.socketPath = socketPath;
    this.secret = secret;
    this.logger = logger;
    this.reconnectMinMs = reconnectMinMs;
    this.reconnectMaxMs = reconnectMaxMs;

    this.socket = null;
    this.connected = false;
    this.closed = false;
    this.buffer = "";
    this.pendingRpc = new Map();
    this._reconnectTimer = null;
    this._pingTimer = null;
    this._reconnectDelay = reconnectMinMs;
    this._rpcSeq = 0;
  }

  start() {
    this.closed = false;
    this._connect();
  }

  _connect() {
    if (this.closed) return;
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }

    const socket = net.createConnection(this.socketPath);
    this.socket = socket;
    this.buffer = "";

    socket.on("connect", () => {
      try {
        socket.write(JSON.stringify({ kind: "auth", secret: this.secret }) + "\n");
      } catch {}
    });

    socket.on("data", (chunk) => {
      this.buffer += chunk.toString("utf-8");
      let nl;
      while ((nl = this.buffer.indexOf("\n")) !== -1) {
        const line = this.buffer.slice(0, nl).trim();
        this.buffer = this.buffer.slice(nl + 1);
        if (!line) continue;
        this._handleFrame(line);
      }
    });

    socket.on("close", () => {
      this._cleanupSocket("Gateway IPC connection closed");
      if (!this.closed) {
        this._scheduleReconnect();
      }
    });

    socket.on("error", () => {
      // 'close' event always follows 'error'
    });
  }

  _handleFrame(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }

    if (msg.kind === "auth_ok") {
      this.connected = true;
      this._reconnectDelay = this.reconnectMinMs;
      this._startPing();
      this.emit("connected");
      return;
    }

    if (msg.kind === "auth_error") {
      this.logger.error?.({ error: msg.error }, "[ipc-client] Authentication failed");
      this.socket?.destroy();
      return;
    }

    if (msg.kind === "pong") {
      return;
    }

    if (msg.kind === "rpc_res") {
      const pending = this.pendingRpc.get(msg.id);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingRpc.delete(msg.id);
        if (msg.ok) {
          pending.resolve(msg.data);
        } else {
          pending.reject(new Error(msg.error || "Gateway RPC error"));
        }
      }
      return;
    }

    if (msg.kind === "event") {
      this.emit("event", msg.event, msg.payload);
    }
  }

  _startPing() {
    if (this._pingTimer) clearInterval(this._pingTimer);
    this._pingTimer = setInterval(() => {
      if (this.connected && this.socket && !this.socket.destroyed) {
        try {
          this.socket.write(JSON.stringify({ kind: "ping", ts: Date.now() }) + "\n");
        } catch {}
      }
    }, 15000);
    if (this._pingTimer.unref) this._pingTimer.unref();
  }

  _cleanupSocket(reason) {
    const wasConnected = this.connected;
    this.connected = false;
    if (this._pingTimer) {
      clearInterval(this._pingTimer);
      this._pingTimer = null;
    }
    for (const [, pending] of this.pendingRpc.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(reason));
    }
    this.pendingRpc.clear();
    if (wasConnected) {
      this.emit("disconnected");
    }
  }

  _scheduleReconnect() {
    if (this.closed || this._reconnectTimer) return;
    const delay = this._reconnectDelay;
    this._reconnectDelay = Math.min(Math.floor(this._reconnectDelay * 1.5), this.reconnectMaxMs);
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      this._connect();
    }, delay);
    if (this._reconnectTimer.unref) this._reconnectTimer.unref();
  }

  call(method, params = {}, timeoutMs = 25000) {
    return new Promise((resolve, reject) => {
      if (!this.connected || !this.socket || this.socket.destroyed) {
        return reject(new Error("wa-gateway is offline or disconnected"));
      }
      const id = `rpc_${Date.now()}_${++this._rpcSeq}`;
      const timer = setTimeout(() => {
        this.pendingRpc.delete(id);
        reject(new Error(`Gateway RPC timeout (${timeoutMs}ms) for ${method}`));
      }, timeoutMs);
      if (timer.unref) timer.unref();

      this.pendingRpc.set(id, { resolve, reject, timer });
      try {
        this.socket.write(JSON.stringify({ kind: "rpc_req", id, method, params }) + "\n");
      } catch (err) {
        clearTimeout(timer);
        this.pendingRpc.delete(id);
        reject(err);
      }
    });
  }

  close() {
    this.closed = true;
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    if (this._pingTimer) {
      clearInterval(this._pingTimer);
      this._pingTimer = null;
    }
    try {
      this.socket?.destroy();
    } catch {}
    this._cleanupSocket("IPC client closed");
  }
}
