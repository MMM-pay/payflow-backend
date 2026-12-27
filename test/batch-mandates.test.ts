import "./write-nonce.ts";
import assert from "node:assert/strict";
import { test, describe, before, after } from "node:test";
import type { Server } from "node:http";
import express, { type Express } from "express";
import { openDatabase } from "../src/lib/db.ts";
import { createApp, errorHandler } from "../src/app.ts";
import { mandatesRouter } from "../src/routes/mandates.ts";
import type { Storage } from "../src/lib/store/types.ts";
import { Indexer } from "../src/indexer.ts";
import type { Config, NetworkConfig } from "../src/config.ts";
import type { DecodedEvent } from "../src/lib/stellar.ts";
import type { BatchMandatesResponse } from "../src/routes/types.ts";

const MERCHANT = "GB343X4K4TIYARSAAQZ55RIZY2YLFNOQCM3LNQSRBV56TMVGIF55WCOH";
const SUBSCRIBER = "GAIJKXL3Q45ZR32QRDVPUDD4DPLT5GYCHJFESQPHHWJRYX4YZCG25JJR";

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
const config = { CORS_ORIGIN: "*" } as unknown as Config;

let server: Server;
let base = "";
let app: Express;
const db = openDatabase(":memory:");

const ev = (name: string, topics: unknown[], data: Record<string, unknown>, tx = "t"): DecodedEvent => ({
  name, contractId: "C", ledger: 1, txHash: tx, topics, data,
});

const post = async (path: string, body: unknown) => {
  const res = await fetch(base + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return {
    status: res.status,
    body: text ? (JSON.parse(text) as Record<string, unknown>) : {},
  };
};

before(async () => {
  const ix = new Indexer(db, {} as never, {} as never);
  ix.apply(ev("plan_created", [MERCHANT, 1n], { token: "C", amount: 10_000_000n, period: 2_592_000n }));
  ix.apply(ev("subscribed", [1n, SUBSCRIBER, MERCHANT], {
    plan_id: 1n, amount: 10_000_000n, period: 2_592_000n, next_charge: 1n,
  }, "tx1"));
  ix.apply(ev("subscribed", [2n, SUBSCRIBER, MERCHANT], {
    plan_id: 1n, amount: 20_000_000n, period: 2_592_000n, next_charge: 1n,
  }, "tx2"));

  app = createApp([{ config: testnet, db }], config);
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

describe("POST /api/mandates/batch", () => {
  test("returns a map of id to mandate object", async () => {
    const { status, body } = await post("/api/mandates/batch", { ids: ["1", "2"] });
    assert.equal(status, 200);
    const result = body as unknown as BatchMandatesResponse;
    assert.deepEqual(Object.keys(result.mandates).sort(), ["1", "2"]);
    assert.equal(result.mandates["1"]?.id, 1);
    assert.equal(result.mandates["2"]?.id, 2);
    assert.deepEqual(result.errors, {});
  });

  test("returns a per-id error for an unknown mandate", async () => {
    const { status, body } = await post("/api/mandates/batch", { ids: ["1", "999"] });
    assert.equal(status, 200);
    const result = body as unknown as BatchMandatesResponse;
    assert.deepEqual(Object.keys(result.mandates), ["1"]);
    assert.equal(result.errors["999"]?.code, "mandate_not_found");
    assert.equal(typeof result.errors["999"]?.message, "string");
  });

  test("de-dupes repeated ids", async () => {
    const { status, body } = await post("/api/mandates/batch", { ids: ["1", "1"] });
    assert.equal(status, 200);
    const result = body as unknown as BatchMandatesResponse;
    assert.deepEqual(Object.keys(result.mandates), ["1"]);
  });

  test("an empty list is an empty map", async () => {
    const { status, body } = await post("/api/mandates/batch", { ids: [] });
    assert.equal(status, 200);
    assert.deepEqual(body, { mandates: {}, errors: {} });
  });

  test("refuses more than 50 ids with 400 too_many_ids", async () => {
    const ids = Array.from({ length: 51 }, (_, i) => String(i + 1));
    const { status, body } = await post("/api/mandates/batch", { ids });
    assert.equal(status, 400);
    assert.equal((body.error as { code: string }).code, "too_many_ids");
  });

  test("accepts exactly 50 ids", async () => {
    const ids = Array.from({ length: 50 }, (_, i) => String(i + 1));
    const { status } = await post("/api/mandates/batch", { ids });
    assert.equal(status, 200);
  });

  test("rejects malformed ids with 400 invalid_ids", async () => {
    for (const body of [{ ids: ["1", "nope"] }, { ids: ["0"] }, { ids: "1" }, {}]) {
      const { status, body: res } = await post("/api/mandates/batch", body);
      assert.equal(status, 400, `body ${JSON.stringify(body)}`);
      assert.equal((res.error as { code: string }).code, "invalid_ids");
    }
  });

  test("is served under a named network too", async () => {
    const { status, body } = await post("/api/testnet/mandates/batch", { ids: ["1"] });
    assert.equal(status, 200);
    assert.equal((body as unknown as BatchMandatesResponse).mandates["1"]?.id, 1);
  });

  test("looks up a single mandate", async () => {
    const { status, body } = await post("/api/mandates/batch", { ids: ["1"] });
    assert.equal(status, 200);
    const result = body as unknown as BatchMandatesResponse;
    assert.deepEqual(Object.keys(result.mandates), ["1"]);
    assert.equal(result.mandates["1"]?.id, 1);
    assert.deepEqual(result.errors, {});
  });

  test("rejects malformed JSON with 400 invalid_request", async () => {
    const res = await fetch(base + "/api/mandates/batch", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{",
    });
    assert.equal(res.status, 400);
    const body = (await res.json()) as { error: { code: string } };
    assert.equal(body.error.code, "invalid_request");
  });

  test("is a public read endpoint and needs no credentials", async () => {
    const res = await fetch(base + "/api/mandates/batch", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer not-a-real-token" },
      body: JSON.stringify({ ids: ["1"] }),
    });
    assert.equal(res.status, 200);
  });

  test("a database failure is answered with 500 internal_error", async () => {
    const failing: Storage = {
      dialect: "sqlite",
      all: async () => {
        throw new Error("db unavailable");
      },
      get: async () => {
        throw new Error("db unavailable");
      },
      run: async () => {
        throw new Error("db unavailable");
      },
      transaction: async () => {
        throw new Error("db unavailable");
      },
      close: async () => {},
    };
    const failApp = express();
    failApp.use(express.json());
    failApp.use("/api", mandatesRouter(failing, {} as never));
    failApp.use(errorHandler);
    const srv = await new Promise<Server>((resolve) => {
      const s = failApp.listen(0, () => resolve(s));
    });
    try {
      const addr = srv.address();
      const url = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}/api/mandates/batch`;
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ids: ["1"] }),
      });
      assert.equal(res.status, 500);
      const body = (await res.json()) as { error: { code: string } };
      assert.equal(body.error.code, "internal_error");
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });
});
