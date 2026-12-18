import assert from "node:assert/strict";
import { test, describe, before, after } from "node:test";
import type { Server } from "node:http";
import express from "express";
import { openDatabase, writeCursor } from "../src/lib/db.ts";
import { asStorage } from "../src/lib/store/index.ts";
import { createApp } from "../src/app.ts";
import { statsRouter, STATS_CACHE_TTL_MS } from "../src/routes/stats.ts";
import { PayflowClient } from "../src/client/index.ts";
import type { Config } from "../src/config.ts";
import type { StatsResponse } from "../src/routes/types.ts";
import { testAddress } from "./addresses.ts";

const M1 = testAddress(51);
const M2 = testAddress(52);
const SUB = testAddress(53);
const DAY_MS = 86_400_000;
const DAY_S = 86_400;

const config = {
  STELLAR_NETWORK: "testnet",
  PLAN_REGISTRY_ID: "C".repeat(56),
  VAULT_ID: "C".repeat(56),
  SUBSCRIPTION_ID: "C".repeat(56),
  CORS_ORIGIN: "*",
  PORT: 0,
} as unknown as Config;

function seed(db: ReturnType<typeof openDatabase>, nowMs: number): void {
  const plan = db.prepare(
    `INSERT INTO plans (id, merchant, name, token, amount, period, active, ledger)
     VALUES (?, ?, 'p', 'T', '1000', ?, 1, 1)`,
  );
  plan.run(1, M1, 30 * DAY_S);
  plan.run(2, M1, 30 * DAY_S);
  plan.run(3, M2, 30 * DAY_S);
  const mandate = db.prepare(
    `INSERT INTO mandates (id, subscriber, merchant, plan_id, amount, period, next_charge, status, ledger)
     VALUES (?, ?, ?, ?, '1000', ?, 1, ?, 1)`,
  );
  mandate.run(1, SUB, M1, 1, 30 * DAY_S, "Active");
  mandate.run(2, SUB, M2, 3, 30 * DAY_S, "Active");
  mandate.run(3, SUB, M2, 3, 30 * DAY_S, "Cancelled");
  const charge = db.prepare(
    `INSERT INTO charges (tx_hash, mandate_id, subscriber, merchant, amount, fee, charges_made, next_charge, ledger, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 1, 1, 1, ?)`,
  );
  // 10 + 0.1 in the last day, 5 + 0.05 twenty days ago, and one 40 days ago.
  charge.run("t1", 1, SUB, M1, "100000000", "1000000", nowMs - 1000);
  charge.run("t2", 1, SUB, M1, "50000000", "500000", nowMs - 20 * DAY_MS);
  charge.run("t3", 1, SUB, M1, "70000000", "700000", nowMs - 40 * DAY_MS);
  writeCursor(db, 4242);
}

describe("GET /stats", () => {
  let server: Server;
  let base: string;
  const db = openDatabase(":memory:");

  before(async () => {
    seed(db, Date.now());
    const app = createApp(db, config, {
      cursor: 1, latest: 1, lastRunAt: Date.now(), lastError: null, mismatchedEvents: 0,
    });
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

  test("is public and carries the four protocol-health fields", async () => {
    const res = await fetch(`${base}/api/v1/stats`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as StatsResponse;
    assert.equal(body.total_active_mandates, 2);
    assert.equal(body.total_merchants, 2);
    assert.equal(body.indexed_through_ledger, 4242);
    // 10.1 + 5.05 within 30 days; the 40-day-old charge is excluded.
    assert.equal(body.total_volume_usd_30d, "15.1500000");
  });

  test("keeps every pre-existing field", async () => {
    const body = (await (await fetch(`${base}/api/v1/stats`)).json()) as StatsResponse;
    assert.equal(body.plans, 3);
    assert.equal(body.mandates, 3);
    assert.equal(body.activeMandates, 2);
    assert.equal(body.charges, 3);
    assert.equal(body.lastIndexedLedger, 4242);
    assert.equal(body.activeMerchants, 2);
    assert.equal(body.volume24h, "101000000");
    assert.equal(body.total_active_mandates, body.activeMandates);
    assert.equal(body.indexed_through_ledger, body.lastIndexedLedger);
  });

  test("the typed client exposes the new fields", async () => {
    const stats = await new PayflowClient({ baseUrl: base }).stats();
    assert.equal(stats.total_merchants, 2);
  });
});

describe("stats cache", () => {
  async function serve(clock: { t: number }, db: ReturnType<typeof openDatabase>) {
    const app = express();
    app.use(statsRouter(asStorage(db), () => clock.t));
    const server: Server = await new Promise((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });
    const addr = server.address();
    const url = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}/stats`;
    return { server, get: async () => (await (await fetch(url)).json()) as StatsResponse };
  }

  test("reuses one answer for a minute, then recomputes", async () => {
    const db = openDatabase(":memory:");
    const clock = { t: Date.now() };
    seed(db, clock.t);
    const { server, get } = await serve(clock, db);
    try {
      const first = await get();
      assert.equal(first.total_active_mandates, 2);

      db.prepare("UPDATE mandates SET status = 'Active' WHERE id = 3").run();
      writeCursor(db, 5000);

      clock.t += STATS_CACHE_TTL_MS - 1;
      const cached = await get();
      assert.deepEqual(cached, first, "inside the TTL the cached answer is served");

      clock.t += 1;
      const fresh = await get();
      assert.equal(fresh.total_active_mandates, 3);
      assert.equal(fresh.indexed_through_ledger, 5000);
    } finally {
      server.close();
      db.close();
    }
  });

  test("the 30-day window moves with the clock", async () => {
    const db = openDatabase(":memory:");
    const clock = { t: Date.now() };
    seed(db, clock.t);
    const { server, get } = await serve(clock, db);
    try {
      assert.equal((await get()).total_volume_usd_30d, "15.1500000");
      // 11 days on, the 20-day-old charge is 31 days old and has left the window.
      clock.t += 11 * DAY_MS;
      assert.equal((await get()).total_volume_usd_30d, "10.1000000");
    } finally {
      server.close();
      db.close();
    }
  });

  test("an empty projection reports zeros", async () => {
    const db = openDatabase(":memory:");
    const { server, get } = await serve({ t: Date.now() }, db);
    try {
      const body = await get();
      assert.equal(body.total_active_mandates, 0);
      assert.equal(body.total_merchants, 0);
      assert.equal(body.total_volume_usd_30d, "0.0000000");
      assert.equal(body.indexed_through_ledger, 0);
    } finally {
      server.close();
      db.close();
    }
  });

  test("concurrent misses share one computation and one answer", async () => {
    const db = openDatabase(":memory:");
    const clock = { t: Date.now() };
    seed(db, clock.t);
    const { server, get } = await serve(clock, db);
    try {
      const answers = await Promise.all([get(), get(), get(), get()]);
      for (const a of answers) assert.deepEqual(a, answers[0]);
    } finally {
      server.close();
      db.close();
    }
  });
});
