import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { Server } from "node:http";
import express from "express";
import { openDatabase } from "../src/lib/db.ts";
import { asStorage } from "../src/lib/store/index.ts";
import { CHARGE_SUCCESS_WINDOW_S, planChargeSuccessRates } from "../src/lib/queries.ts";
import type { TokenMetadataService } from "../src/lib/tokens.ts";
import { plansRouter } from "../src/routes/plans.ts";
import type { PlanPage, PlanRow } from "../src/routes/types.ts";
import { testAddress } from "./addresses.ts";

/**
 * `charge_success_rate_30d` (#482): settled / (settled + failed) over the
 * keeper's charge attempts on a plan's mandates in the last 30 days, or null.
 */

const MERCHANT = testAddress(2);
const SUBSCRIBER = testAddress(3);
const DAY = 86_400;
const NOW = Math.floor(Date.now() / 1000);

describe("plan charge success rate", () => {
  const db = openDatabase(":memory:");
  let server: Server;
  let base = "";

  before(async () => {
    const plan = db.prepare(
      `INSERT INTO plans (id, merchant, name, token, amount, period, active, ledger)
       VALUES (?, ?, ?, 'C', '1000', 60, 1, 1)`,
    );
    for (let id = 1; id <= 6; id += 1) plan.run(id, MERCHANT, `plan ${id}`);
    const mandate = db.prepare(
      `INSERT INTO mandates (id, subscriber, merchant, plan_id, amount, period, next_charge, status, ledger)
       VALUES (?, ?, ?, ?, '1000', 60, 1000, 'Active', 1)`,
    );
    // Plan 1 has two mandates; every other plan has one, and plan 3 none.
    mandate.run(1, SUBSCRIBER, MERCHANT, 1);
    mandate.run(2, SUBSCRIBER, MERCHANT, 1);
    mandate.run(4, SUBSCRIBER, MERCHANT, 2);
    mandate.run(5, SUBSCRIBER, MERCHANT, 4);
    mandate.run(6, SUBSCRIBER, MERCHANT, 5);
    mandate.run(7, SUBSCRIBER, MERCHANT, 6);
    const attempt = db.prepare(
      `INSERT INTO charge_attempts (mandate_id, attempted_at, result, failures)
       VALUES (?, ?, ?, 0)`,
    );
    // Plan 1: two settled and one failed across its mandates: 2/3.
    attempt.run(1, NOW - DAY, "settled");
    attempt.run(1, NOW - 2 * DAY, "failed");
    attempt.run(2, NOW - 3 * DAY, "settled");
    // Plan 2: only a skipped attempt, which is neither: no rate.
    attempt.run(4, NOW - DAY, "skipped");
    // Plan 4: a failure only: a rate of 0, not null.
    attempt.run(5, NOW - DAY, "failed");
    // Plan 5: a settled attempt older than the window does not count.
    attempt.run(6, NOW - CHARGE_SUCCESS_WINDOW_S - DAY, "settled");
    attempt.run(6, NOW - DAY, "failed");
    // Plan 6: only attempts outside the window: no rate.
    attempt.run(7, NOW - CHARGE_SUCCESS_WINDOW_S - 2 * DAY, "settled");

    const app = express();
    const tokens = { resolve: async () => null } as unknown as TokenMetadataService;
    app.use("/api", plansRouter(asStorage(db), tokens));
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    base = `http://127.0.0.1:${address.port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
  });

  const rateOf = (rows: PlanRow[]): Record<number, number | null | undefined> =>
    Object.fromEntries(rows.map((row) => [row.id, row.charge_success_rate_30d]));

  test("the plans list carries the rate, null without settled or failed attempts", async () => {
    const res = await fetch(`${base}/api/plans`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as PlanPage;
    assert.deepEqual(rateOf(body.plans), {
      1: 2 / 3,
      2: null,
      3: null,
      4: 0,
      5: 0,
      6: null,
    });
  });

  test("a plan by id carries the same rate", async () => {
    const one = (await (await fetch(`${base}/api/plans/1`)).json()) as PlanRow;
    assert.equal(one.charge_success_rate_30d, 2 / 3);
    const none = (await (await fetch(`${base}/api/plans/3`)).json()) as PlanRow;
    assert.equal(none.charge_success_rate_30d, null);
  });

  test("the subscriber ranking carries the rate too", async () => {
    const res = await fetch(`${base}/api/plans?sort=subscribers`);
    const body = (await res.json()) as PlanPage;
    assert.equal(rateOf(body.plans)[1], 2 / 3);
    assert.equal(rateOf(body.plans)[3], null);
  });

  test("planChargeSuccessRates answers every requested id and nothing for none", async () => {
    const storage = asStorage(db);
    assert.equal((await planChargeSuccessRates(storage, [])).size, 0);
    const rates = await planChargeSuccessRates(storage, [1, 1, 3, 999], NOW);
    assert.deepEqual([...rates], [
      [1, 2 / 3],
      [3, null],
      [999, null],
    ]);
  });

  test("an attempt just inside the window counts and one just outside does not", async () => {
    const storage = asStorage(db);
    const now = NOW + 10 * DAY;
    // Plan 1's attempts were at NOW - 1/2/3 days; at `now` the window starts
    // at NOW - 20 days, so all three still count, and at +32 days none do.
    assert.equal((await planChargeSuccessRates(storage, [1], now)).get(1), 2 / 3);
    assert.equal((await planChargeSuccessRates(storage, [1], NOW + 32 * DAY)).get(1), null);
  });
});
