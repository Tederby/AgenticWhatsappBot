import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  pruneBloatedSessionsInDb,
  pruneSessionRecordChains,
  useSqliteAuthState
} from "../src/gateway/auth-store.js";

function makeSyntheticSessionRecord(chainCount) {
  const chains = {};
  for (let i = 0; i < chainCount; i++) {
    const key = `recv_chain_${i}`;
    chains[key] = {
      chainKey: { counter: i, key: "AAAA" },
      chainType: 2,
      messageKeys: {}
    };
  }
  // Place active sending chain at index 0 (oldest position) to verify it is still protected
  const activeSendKey = "active_send_pub_key";
  const activeRecvKey = "active_recv_pub_key";
  const orderedChains = {
    [activeSendKey]: { chainKey: { counter: 5, key: "BBBB" }, chainType: 1, messageKeys: {} },
    [activeRecvKey]: { chainKey: { counter: 9, key: "CCCC" }, chainType: 2, messageKeys: {} },
    ...chains
  };

  return {
    version: "v1",
    _sessions: {
      baseKeyA: {
        registrationId: 12345,
        currentRatchet: {
          ephemeralKeyPair: { pubKey: activeSendKey, privKey: "PRIV" },
          lastRemoteEphemeralKey: activeRecvKey,
          previousCounter: 0,
          rootKey: "ROOT"
        },
        indexInfo: {
          baseKey: "baseKeyA",
          baseKeyType: 1,
          closed: -1,
          used: 1000,
          created: 1000,
          remoteIdentityKey: "IDKEY"
        },
        _chains: orderedChains
      }
    }
  };
}

test("pruneSessionRecordChains prunes obsolete chains while protecting active send/recv and recent chains", () => {
  const record = makeSyntheticSessionRecord(120);
  const { value, pruned } = pruneSessionRecordChains(record, 64, 20);

  assert.ok(pruned > 0);
  const remaining = Object.keys(value._sessions.baseKeyA._chains);
  assert.equal(remaining.length, 22); // 20 recent + activeSendKey + activeRecvKey
  assert.ok(remaining.includes("active_send_pub_key"));
  assert.ok(remaining.includes("active_recv_pub_key"));
  assert.ok(remaining.includes("recv_chain_119"));
  assert.ok(remaining.includes("recv_chain_100"));
  assert.ok(!remaining.includes("recv_chain_0"));
});

test("pruneSessionRecordChains leaves small sessions untouched", () => {
  const record = makeSyntheticSessionRecord(10);
  const { value, pruned } = pruneSessionRecordChains(record, 64, 32);

  assert.equal(pruned, 0);
  assert.equal(value, record);
});

test("useSqliteAuthState auto-prunes bloated session records on set and pruneBloatedSessionsInDb cleans existing rows", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wa-auth-test-"));
  const dbPath = path.join(tmpDir, "wa-auth.db");

  try {
    const store = await useSqliteAuthState(dbPath);
    const bloated = makeSyntheticSessionRecord(150);
    await store.state.keys.set({
      session: {
        "self_1.0": bloated
      }
    });

    const loaded = await store.state.keys.get("session", ["self_1.0"]);
    const remainingCount = Object.keys(loaded["self_1.0"]._sessions.baseKeyA._chains).length;
    assert.ok(remainingCount <= 34, `Expected <=34 chains after set auto-prune, got ${remainingCount}`);
    store.close();

    // Verify DB-level pruner with stricter threshold
    const stats = pruneBloatedSessionsInDb(dbPath, { maxChains: 10, keepChains: 8 });
    assert.equal(stats.scanned, 1);
    assert.equal(stats.updated, 1);
    assert.ok(stats.chainsPruned > 0);
    assert.ok(stats.bytesSaved > 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
