import assert from "node:assert/strict";
import { test, describe, before, after } from "node:test";
import type { Server } from "node:http";
import { openDatabase } from "../src/lib/db.ts";
import { Indexer } from "../src/indexer.ts";
import { createApp } from "../src/app.ts";
import type { Config } from "../src/config.ts";
import type { DecodedEvent } from "../src/lib/stellar.ts";
import type { PlanPage, PlanRow, PlanStatsResponse } from "../src/routes/types.ts";
import { getPlanById, getPlanStats, listPlans } from "../src/lib/queries.ts";
import { asStorage } from "../src/lib/store/index.ts";
import { testAddress } from "./addresses.ts";

const config = { CORS_ORIGIN: "*" } as unknown as Config;
const MERCHANT = testAddress(80);
const SUB_A = testAddress(81);
const SUB_B = testAddress(82);
const SUB_C = testAddress(83);
const TOKEN = "C" + "A".repeat(55);

const ev = (
  name: string,
  topics: unknown[],
  data: Record<string, unknown>,
  tx: string,
): DecodedEvent => ({ name, contractId: "C", ledger: 1, txHash: tx, topics, data });

describe("plan committed MRR (#221)", () => {
  const db = openDatabase(":memory:");
  const store = asStorage(db);
  let server: Server;
  let base = "";

  before(async () => {
    const ix = new Indexer(db, {} as never, {} as never);
    // Plan 1: 30-day plan, two active mandates, one paused and one cancelled.
    // Plan 2: yearly plan (120_000_000 / 365 days -> 9_863_013 a month).
    // Plan 3: no mandates.
    await ix.apply(ev("plan_created", [MERCHANT, 1n], {
      token: TOKEN, amount: 10_000_000n, period: 2_592_000n, name: "Monthly",
    }, "tx-plan-1"));
    await ix.apply(ev("plan_created", [MERCHANT, 2n], {
      token: TOKEN, amount: 120_000_000n, period: 31_536_000n, name: "Yearly",
    }, "tx-plan-2"));
    await ix.apply(ev("plan_created", [MERCHANT, 3n], {
      token: TOKEN, amount: 5_000_000n, period: 2_592_000n, name: "Empty",
    }, "tx-plan-3"));

    await ix.apply(ev("subscribed", [1n, SUB_A, MERCHANT], {
      plan_id: 1n, amount: 10_000_000n, period: 2_592_000n, next_charge: 1n, fee_bps: 100n,
    }, "tx-sub-1"));
    await ix.apply(ev("subscribed", [2n, SUB_B, MERCHANT], {
      plan_id: 1n, amount: 9_000_000n, period: 2_592_000n, next_charge: 1n, fee_bps: 100n,
    }, "tx-sub-2"));
    await ix.apply(ev("subscribed", [3n, SUB_C, MERCHANT], {
      plan_id: 1n, amount: 50_000_000n, period: 2_592_000n, next_charge: 1n, fee_bps: 100n,
    }, "tx-sub-3"));
    await ix.apply(ev("subscribed", [4n, SUB_A, MERCHANT], {
      plan_id: 2n, amount: 120_000_000n, period: 31_536_000n, next_charge: 1n, fee_bps: 100n,
    }, "tx-sub-4"));
    // Paused mandate still counts as active? No: only status Active is committed MRR.
    await ix.apply(ev("pause_changed", [3n, SUB_C], { paused: true }, "tx-pause-3"));
    await ix.apply(ev("cancelled", [2n, SUB_B], {}, "tx-cancel-2"));

    const app = createApp([{ config: { name: "testnet", rpcUrl: "", networkPassphrase: "", planRegistryId: "", vaultId: "", subscriptionId: "", startLedger: 0, databasePath: ":memory:" }, db }], config);
    await new Promise<void>((resolve) => {
      server = app.listen(0, () => {
        const addr = server.address();
        base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
        resolve();
      });
    });
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
  });

  test("sums only active mandates normalised to a 30-day month", async () => {
    const plan = await getPlanById(store, 1);
    assert.equal(plan?.committedMrr, "10000000");
    assert.equal((await getPlanById(store, 2))?.committedMrr, "9863013");
    assert.equal((await getPlanById(store, 3))?.committedMrr, "0");
  });

  test("plan list, detail and stats expose committedMrr as a string", async () => {
    const list = (await (await fetch(`${base}/api/v1/plans`)).json()) as PlanPage;
    const byId = new Map(list.plans.map((plan: PlanRow) => [plan.id, plan]));
    assert.equal(byId.get(1)?.committedMrr, "10000000");
    assert.equal(byId.get(2)?.committedMrr, "9863013");
    assert.equal(byId.get(3)?.committedMrr, "0");
    assert.ok(list.plans.every((plan) => typeof plan.committedMrr === "string"));

    const ranked = (await (await fetch(`${base}/api/v1/plans?sort=subscribers`)).json()) as PlanPage;
    assert.equal(ranked.plans.find((plan) => plan.id === 1)?.committedMrr, "10000000");

    const one = (await (await fetch(`${base}/api/v1/plans/1`)).json()) as PlanRow;
    assert.equal(one.committedMrr, "10000000");

    const stats = (await (await fetch(`${base}/api/v1/plans/1/stats`)).json()) as PlanStatsResponse;
    assert.equal(stats.committedMrr, "10000000");
    assert.equal(stats.activeMandates, 1);
  });

  test("a plan with no active mandates reports zero and a large amount keeps precision", async () => {
    const db2 = openDatabase(":memory:");
    const ix2 = new Indexer(db2, {} as never, {} as never);
    await ix2.apply(ev("plan_created", [MERCHANT, 9n], {
      token: TOKEN, amount: 1n, period: 1n, name: "Large",
    }, "tx-large"));
    await ix2.apply(ev("subscribed", [9n, SUB_A, MERCHANT], {
      plan_id: 9n,
      amount: 9_007_199_254_740_993n,
      period: 2_592_000n,
      next_charge: 1n,
      fee_bps: 100n,
    }, "tx-large-sub"));
    const plan = await getPlanById(asStorage(db2), 9);
    assert.equal(plan?.committedMrr, "9007199254740993");
    const stats = await getPlanStats(asStorage(db2), 9);
    assert.equal(stats.committedMrr, 9007199254740993n);
    db2.close();
  });

  test("unknown plan is still 404 and a malformed id is 400", async () => {
    const missing = await fetch(`${base}/api/v1/plans/999`);
    assert.equal(missing.status, 404);
    assert.equal(
      ((await missing.json()) as { error: { code: string } }).error.code,
      "plan_not_found",
    );
    const malformed = await fetch(`${base}/api/v1/plans/nope`);
    assert.equal(malformed.status, 400);
    assert.equal(
      ((await malformed.json()) as { error: { code: string } }).error.code,
      "invalid_request",
    );
  });
});
