import "./write-nonce.ts";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { createApp, errorHandler } from "../src/app.ts";
import type { Config } from "../src/config.ts";
import { Indexer } from "../src/indexer.ts";
import { openDatabase } from "../src/lib/db.ts";
import type { DecodedEvent } from "../src/lib/stellar.ts";
import type { Storage } from "../src/lib/store/types.ts";
import { plansRouter } from "../src/routes/plans.ts";
import type { BatchPlansResponse, PlanRow } from "../src/routes/types.ts";

const MERCHANT = "GB343X4K4TIYARSAAQZ55RIZY2YLFNOQCM3LNQSRBV56TMVGIF55WCOH";
const SUBSCRIBER = "GAIJKXL3Q45ZR32QRDVPUDD4DPLT5GYCHJFESQPHHWJRYX4YZCG25JJR";
const config = {
  STELLAR_NETWORK: "testnet",
  PLAN_REGISTRY_ID: "C".repeat(56),
  VAULT_ID: "C".repeat(56),
  SUBSCRIPTION_ID: "C".repeat(56),
  CORS_ORIGIN: "*",
} as unknown as Config;

const db = openDatabase(":memory:");
let server: Server;
let base = "";

const listen = async (app: express.Express): Promise<Server> =>
  new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
const urlOf = (s: Server): string => `http://127.0.0.1:${(s.address() as AddressInfo).port}`;

const post = async (body: unknown, path = "/api/plans/batch", headers: Record<string, string> = {}) => {
  const res = await fetch(base + path, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as BatchPlansResponse & { error: { code: string } } };
};

before(async () => {
  const ix = new Indexer(db, {} as never, {} as never);
  const ev = (name: string, topics: unknown[], data: Record<string, unknown>): DecodedEvent => ({
    name, contractId: "C", ledger: 1, txHash: `tx-${name}`, topics, data,
  });
  for (const id of [1n, 2n]) {
    await ix.apply(ev("plan_created", [MERCHANT, id], {
      token: "C", amount: 10_000_000n, period: 2_592_000n, name: `Plan ${id}`,
    }));
  }
  await ix.apply(ev("plan_status_changed", [MERCHANT, 2n], { active: false }));
  await ix.apply(ev("subscribed", [1n, SUBSCRIBER, MERCHANT], {
    plan_id: 1n, amount: 10_000_000n, period: 2_592_000n, next_charge: 1n,
  }));
  server = await listen(createApp(db, config));
  base = urlOf(server);
});

after(() => {
  server.close();
  db.close();
});

describe("POST /api/plans/batch", () => {
  test("returns found plans and a per-id error for unknown ones", async () => {
    const { status, body } = await post({ ids: ["1", 999] });
    assert.equal(status, 200);
    assert.deepEqual(Object.keys(body.plans), ["1"]);
    assert.equal(body.errors["999"]?.code, "plan_not_found");
  });

  test("a plan carries the same fields as the single lookup", async () => {
    const single = (await (await fetch(`${base}/api/plans/1`)).json()) as PlanRow;
    const { body } = await post({ ids: ["1"] });
    assert.deepEqual(body.plans["1"], single);
    assert.equal(single.activeSubscribers, 1);
    assert.equal(single.committedMrr, "10000000");
  });

  test("a deactivated plan is returned as closed instead of failing", async () => {
    const { status, body } = await post({ ids: ["2"] });
    assert.equal(status, 200);
    assert.equal(body.plans["2"]?.open, false);
    assert.deepEqual(body.errors, {});
  });

  test("de-dupes ids and accepts an empty list", async () => {
    assert.deepEqual(Object.keys((await post({ ids: ["1", 1, "01"] })).body.plans), ["1"]);
    assert.deepEqual((await post({ ids: [] })).body, { plans: {}, errors: {} });
  });

  test("accepts 50 ids and refuses 51", async () => {
    const ids = Array.from({ length: 51 }, (_, i) => i + 1);
    assert.equal((await post({ ids: ids.slice(0, 50) })).status, 200);
    const { status, body } = await post({ ids });
    assert.equal(status, 400);
    assert.equal(body.error.code, "too_many_ids");
  });

  test("rejects malformed ids and bodies", async () => {
    for (const bad of [{ ids: ["1", "nope"] }, { ids: [0] }, { ids: [1.5] }, { ids: "1" }, {}, []]) {
      const { status, body } = await post(bad);
      assert.equal(status, 400, JSON.stringify(bad));
      assert.equal(body.error.code, "invalid_ids", JSON.stringify(bad));
    }
    assert.equal((await post("{")).body.error.code, "invalid_request");
  });

  test("is public: an invalid credential is not looked at", async () => {
    const { status } = await post({ ids: ["1"] }, "/api/v1/plans/batch", {
      authorization: "Bearer not-a-real-token",
    });
    assert.equal(status, 200);
  });

  test("a database failure is a 500 internal_error", async () => {
    const fail = async (): Promise<never> => {
      throw new Error("db unavailable");
    };
    const failing: Storage = {
      dialect: "sqlite", all: fail, get: fail, run: fail, transaction: fail, close: async () => {},
    };
    const app = express();
    app.use(express.json());
    app.use("/api", plansRouter(failing, {} as never));
    app.use(errorHandler);
    const s = await listen(app);
    try {
      const res = await fetch(`${urlOf(s)}/api/plans/batch`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ids: ["1"] }),
      });
      assert.equal(res.status, 500);
      assert.equal(((await res.json()) as { error: { code: string } }).error.code, "internal_error");
    } finally {
      s.close();
    }
  });
});
