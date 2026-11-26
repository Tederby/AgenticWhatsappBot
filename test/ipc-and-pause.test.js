import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { IpcClient, IpcServer } from "../src/shared/ipc-protocol.js";

test("IPC Unix Socket authenticates, handles RPC, and auto-reconnects after gateway restart (zero agent restart)", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wa-ipc-test-"));
  const socketPath = path.join(tmpDir, "gateway.sock");
  const secret = "super-secret-ipc-key-123456";

  const makeServer = () =>
    new IpcServer({
      socketPath,
      secret,
      onRpc: async (method, params) => {
        if (method === "echo") return { ok: true, echo: params.msg };
        throw new Error("unknown");
      }
    });

  let server = makeServer();
  await server.start();

  const client = new IpcClient({
    socketPath,
    secret,
    reconnectMinMs: 50,
    reconnectMaxMs: 150
  });

  const events = [];
  let connectCount = 0;
  let disconnectCount = 0;

  client.on("connected", () => connectCount++);
  client.on("disconnected", () => disconnectCount++);
  client.on("event", (ev, payload) => events.push({ ev, payload }));

  try {
    const firstConnect = new Promise((resolve) => client.once("connected", resolve));
    client.start();
    await firstConnect;

    // 1. RPC round-trip
    const res = await client.call("echo", { msg: "hello-v2" });
    assert.deepEqual(res, { ok: true, echo: "hello-v2" });

    // 2. Simulate wa-gateway LOGGED_OUT event & process exit
    server.broadcastEvent("gateway.state", { state: "logged_out", statusCode: 401 });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(events.some((e) => e.ev === "gateway.state" && e.payload.state === "logged_out"), true);

    const onDisconnect = new Promise((resolve) => client.once("disconnected", resolve));
    await server.close();
    await onDisconnect;
    assert.equal(disconnectCount, 1);

    // 3. Simulate `npm run relogin` restarting ONLY wa-gateway -> client auto-reconnects seamlessly!
    const onReconnect = new Promise((resolve) => client.once("connected", resolve));
    server = makeServer();
    await server.start();
    await onReconnect;

    assert.equal(connectCount, 2);
    const res2 = await client.call("echo", { msg: "back-online" });
    assert.deepEqual(res2, { ok: true, echo: "back-online" });
  } finally {
    client.close();
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
