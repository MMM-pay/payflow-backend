import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { Server } from "node:http";
import express from "express";
import { StrKey } from "@stellar/stellar-sdk";
import { openDatabase } from "../src/lib/db.ts";
import { asStorage } from "../src/lib/store/index.ts";
import { MAX_VOLUME_POINTS } from "../src/routes/helpers.ts";
import { merchantsRouter, MerchantSummaryCache } from "../src/routes/merchants.ts";
import type { VolumePoint } from "../src/routes/types.ts";
import { testAddress } from "./addresses.ts";

/**
 * `GET /merchants/:address/volume` (#486): the gross amount a merchant billed
 * per token, as `{ date, token, volume }` points per hour, day or week.
 */

const MERCHANT = testAddress(2);
const OTHER_MERCHANT = testAddress(4);
const SUBSCRIBER = testAddress(3);
const TOKEN_A = StrKey.encodeContract(Buffer.alloc(32, 1));
const TOKEN_B = StrKey.encodeContract(Buffer.alloc(32, 2));
const at = (iso: string): number => Date.parse(iso);

describe("merchant volume per token", () => {
  const db = openDatabase(":memory:");
  let server: Server;
  let base = "";

  before(async () => {
    const plan = db.prepare(
      `INSERT INTO plans (id, merchant, name, token, amount, period, active, ledger)
       VALUES (?, ?, ?, ?, '1000', 60, 1, 1)`,
    );
    plan.run(1, MERCHANT, "a", TOKEN_A);
    plan.run(2, MERCHANT, "b", TOKEN_B);
    plan.run(3, OTHER_MERCHANT, "c", TOKEN_A);
    const mandate = db.prepare(
      `INSERT INTO mandates (id, subscriber, merchant, plan_id, amount, period, next_charge, status, ledger)
       VALUES (?, ?, ?, ?, '1000', 60, 1000, 'Active', 1)`,
    );
    mandate.run(1, SUBSCRIBER, MERCHANT, 1);
    mandate.run(2, SUBSCRIBER, MERCHANT, 2);
    mandate.run(3, SUBSCRIBER, OTHER_MERCHANT, 3);
    const charge = db.prepare(
      `INSERT INTO charges (tx_hash, mandate_id, subscriber, merchant, amount, fee, charges_made, next_charge, ledger, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, 0, 1, ?)`,
    );
    // 2025-01-13 is a Monday. Token A on the 13th: two charges in the 10:00
    // hour and one at 11:05; token B once in the 10:00 hour.
    charge.run("t1", 1, SUBSCRIBER, MERCHANT, "9900000", "100000", at("2025-01-13T10:15:00Z"));
    charge.run("t2", 1, SUBSCRIBER, MERCHANT, "9900000", "100000", at("2025-01-13T10:45:00Z"));
    charge.run("t3", 1, SUBSCRIBER, MERCHANT, "9900000", "100000", at("2025-01-13T11:05:00Z"));
    charge.run("t4", 2, SUBSCRIBER, MERCHANT, "500", "5", at("2025-01-13T10:30:00Z"));
    // Token A on the 15th (same week), and on the next Monday.
    charge.run("t5", 1, SUBSCRIBER, MERCHANT, "9900000", "100000", at("2025-01-15T09:00:00Z"));
    charge.run("t6", 1, SUBSCRIBER, MERCHANT, "9900000", "100000", at("2025-01-20T00:00:00Z"));
    // A bigger amount than a JavaScript number can hold exactly.
    charge.run("t7", 2, SUBSCRIBER, MERCHANT, "9007199254740993", "0", at("2025-01-15T09:30:00Z"));
    // Another merchant's charge never shows up.
    charge.run("t8", 3, SUBSCRIBER, OTHER_MERCHANT, "777", "7", at("2025-01-13T10:15:00Z"));

    const app = express();
    app.use("/api", merchantsRouter(asStorage(db), new MerchantSummaryCache()));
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

  const volume = async (query = "", merchant = MERCHANT) => {
    const res = await fetch(`${base}/api/merchants/${merchant}/volume${query}`);
    return { status: res.status, body: (await res.json()) as unknown };
  };

  test("groups by day by default, per token, oldest first", async () => {
    const { status, body } = await volume();
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { date: "2025-01-13", token: TOKEN_A, volume: "30000000" },
      { date: "2025-01-13", token: TOKEN_B, volume: "505" },
      { date: "2025-01-15", token: TOKEN_A, volume: "10000000" },
      { date: "2025-01-15", token: TOKEN_B, volume: "9007199254740993" },
      { date: "2025-01-20", token: TOKEN_A, volume: "10000000" },
    ] satisfies VolumePoint[]);
  });

  test("groups by hour with an ISO hour label", async () => {
    const { body } = await volume(`?granularity=hour&token=${TOKEN_A}&to=${at("2025-01-14T00:00:00Z") / 1000}`);
    assert.deepEqual(body, [
      { date: "2025-01-13T10:00:00Z", token: TOKEN_A, volume: "20000000" },
      { date: "2025-01-13T11:00:00Z", token: TOKEN_A, volume: "10000000" },
    ] satisfies VolumePoint[]);
  });

  test("groups by week, starting on Monday", async () => {
    const { body } = await volume("?granularity=week");
    assert.deepEqual(body, [
      { date: "2025-01-13", token: TOKEN_A, volume: "40000000" },
      { date: "2025-01-13", token: TOKEN_B, volume: "9007199254741498" },
      { date: "2025-01-20", token: TOKEN_A, volume: "10000000" },
    ] satisfies VolumePoint[]);
  });

  test("the token filter keeps one token", async () => {
    const { body } = await volume(`?token=${TOKEN_B}`);
    assert.deepEqual(body, [
      { date: "2025-01-13", token: TOKEN_B, volume: "505" },
      { date: "2025-01-15", token: TOKEN_B, volume: "9007199254740993" },
    ] satisfies VolumePoint[]);
  });

  test("the range is half-open: from is included and to is not", async () => {
    const from = at("2025-01-15T09:00:00Z") / 1000;
    const { body } = await volume(`?from=${from}&to=${at("2025-01-20T00:00:00Z") / 1000}&token=${TOKEN_A}`);
    assert.deepEqual(body, [{ date: "2025-01-15", token: TOKEN_A, volume: "10000000" }]);
  });

  test("limit keeps the most recent points, still oldest first", async () => {
    const { body } = await volume("?limit=2");
    assert.deepEqual(body, [
      { date: "2025-01-15", token: TOKEN_B, volume: "9007199254740993" },
      { date: "2025-01-20", token: TOKEN_A, volume: "10000000" },
    ] satisfies VolumePoint[]);
  });

  test("a merchant with no charges, or another merchant, gets only their own", async () => {
    assert.deepEqual((await volume("", testAddress(9))).body, []);
    assert.deepEqual((await volume("", OTHER_MERCHANT)).body, [
      { date: "2025-01-13", token: TOKEN_A, volume: "784" },
    ]);
  });

  test("bad parameters are refused with 400 invalid_request", async () => {
    for (const query of [
      "?granularity=month",
      "?granularity=minute",
      "?token=nope",
      `?token=${MERCHANT}`,
      "?from=abc",
      "?to=1.5",
      "?from=100&to=100",
      "?from=200&to=100",
      "?limit=0",
      "?unknown=1",
    ]) {
      const { status, body } = await volume(query);
      assert.equal(status, 400, query);
      assert.equal((body as { error: { code: string } }).error.code, "invalid_request", query);
    }
    const bad = await volume("", "not-an-address");
    assert.equal(bad.status, 400);
  });

  test("the point cap is the documented 1000", () => {
    assert.equal(MAX_VOLUME_POINTS, 1_000);
  });
});
