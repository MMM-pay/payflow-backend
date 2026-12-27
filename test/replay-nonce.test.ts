import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, describe, before, after } from "node:test";
import type { Server } from "node:http";
import { openDatabase } from "../src/lib/db.ts";
import { createApp } from "../src/app.ts";
import type { Config, NetworkConfig } from "../src/config.ts";
import { MemoryNonceStore, NONCE_TTL_MS, NONCE_WINDOW_S } from "../src/lib/nonces.ts";
import { testAddress } from "./addresses.ts";

/**
 * Replay-attack prevention (#469): API writes need a fresh
 * `X-Payflow-Nonce` and an `X-Payflow-Timestamp` within five minutes.
 */

const MERCHANT = testAddress(60);

const testnet: NetworkConfig = {
  name: "testnet",
  rpcUrl: "https://rpc.invalid",
  networkPassphrase: "Test SDF Network ; September 2015",
  planRegistryId: "C".repeat(56),
  vaultId: "C".repeat(56),
  subscriptionId: "C".repeat(56),
  startLedger: 0,
  databasePath: ":memory:",
};

const now = (): number => Math.floor(Date.now() / 1_000);

let server: Server;
let base = "";
const db = openDatabase(":memory:");

before(async () => {
  const app = createApp(
    [
      {
        config: testnet,
        db,
        indexer: { cursor: 1, latest: 1 } as never,
      },
    ],
    { CORS_ORIGIN: "*" } as unknown as Config,
  );
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      const addr = server.address();
      base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
      resolve();
    });
  });
});

after(() => {
  server.close();
  db.close();
});

interface ErrorBody {
  error: { code: string; message: string; details?: { path: string; message: string }[] };
}

function post(path: string, headers: Record<string, string> = {}, body: unknown = { ids: [] }) {
  return fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

describe("write replay protection (#469)", () => {
  test("a write without headers is refused with 400 invalid_request", async () => {
    const res = await post("/api/v1/plans/batch");
    assert.equal(res.status, 400);
    const body = (await res.json()) as ErrorBody;
    assert.equal(body.error.code, "invalid_request");
    assert.equal(body.error.details?.[0]?.path, "X-Payflow-Nonce");
  });

  test("a stale timestamp (older than 5 minutes) is refused", async () => {
    const res = await post("/api/v1/plans/batch", {
      "x-payflow-nonce": randomUUID(),
      "x-payflow-timestamp": String(now() - NONCE_WINDOW_S - 1),
    });
    assert.equal(res.status, 400);
    const body = (await res.json()) as ErrorBody;
    assert.equal(body.error.code, "invalid_request");
    assert.equal(body.error.details?.[0]?.path, "X-Payflow-Timestamp");
  });

  test("a timestamp far in the future is refused", async () => {
    const res = await post("/api/v1/plans/batch", {
      "x-payflow-nonce": randomUUID(),
      "x-payflow-timestamp": String(now() + NONCE_WINDOW_S + 1),
    });
    assert.equal(res.status, 400);
    assert.equal(((await res.json()) as ErrorBody).error.code, "invalid_request");
  });

  test("a fresh nonce and timestamp are accepted", async () => {
    const res = await post("/api/v1/plans/batch", {
      "x-payflow-nonce": randomUUID(),
      "x-payflow-timestamp": String(now()),
    });
    assert.equal(res.status, 200);
  });

  test("a reused nonce answers 400 replay", async () => {
    const nonce = randomUUID();
    const timestamp = String(now());
    const headers = { "x-payflow-nonce": nonce, "x-payflow-timestamp": timestamp };

    const first = await post("/api/v1/plans/batch", headers);
    assert.equal(first.status, 200);

    const second = await post("/api/v1/plans/batch", headers);
    assert.equal(second.status, 400);
    const body = (await second.json()) as ErrorBody;
    assert.equal(body.error.code, "replay");
    assert.match(body.error.message, /replay/i);
  });

  test("a nonce reused on another write endpoint is also a replay", async () => {
    const nonce = randomUUID();
    const timestamp = String(now());
    const headers = { "x-payflow-nonce": nonce, "x-payflow-timestamp": timestamp };

    const first = await post("/api/v1/plans/batch", headers);
    assert.equal(first.status, 200);

    const second = await post("/api/plans/batch", headers);
    assert.equal(second.status, 400);
    assert.equal(((await second.json()) as ErrorBody).error.code, "replay");
  });

  test("read requests do not need the headers", async () => {
    const res = await fetch(`${base}/api/plans?merchant=${MERCHANT}`);
    assert.equal(res.status, 200);
  });

  test("the in-memory LRU expires nonces after the TTL window", async () => {
    const store = new MemoryNonceStore(2);
    assert.equal(await store.claim("a", NONCE_TTL_MS), true);
    assert.equal(await store.claim("a", NONCE_TTL_MS), false);
    assert.equal(await store.claim("b", NONCE_TTL_MS), true);
    // A third entry evicts the oldest one.
    assert.equal(await store.claim("c", 1), true);
    assert.equal(store.size, 2);
    // Wait for the tiny TTL to pass, then the same key is fresh again.
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(await store.claim("c", NONCE_TTL_MS), true);
    await store.close();
  });
});
