import assert from "node:assert/strict";
import { test, describe, before, after } from "node:test";
import type { Server } from "node:http";
import { openDatabase } from "../src/lib/db.ts";
import { createApp } from "../src/app.ts";
import { PayflowClient } from "../src/client/index.ts";
import type { Config } from "../src/config.ts";
import type { SubscriberUpcomingCharge } from "../src/routes/types.ts";
import { testAddress } from "./addresses.ts";

const SUBSCRIBER = testAddress(41);
const OTHER = testAddress(42);
const MERCHANT = testAddress(43);
const TOKEN_A = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const TOKEN_B = "CB64D3G7SM2RTH6JSGG34DDTFTQ5CFDKVDZJZSODMCX4NJ2HV2KN7OHT";
const DAY = 86_400;

const config = {
  STELLAR_NETWORK: "testnet",
  PLAN_REGISTRY_ID: "C".repeat(56),
  VAULT_ID: "C".repeat(56),
  SUBSCRIPTION_ID: "C".repeat(56),
  CORS_ORIGIN: "*",
  PORT: 0,
} as unknown as Config;

const db = openDatabase(":memory:");
const now = Math.floor(Date.now() / 1000);

function plan(id: number, name: string, token: string): void {
  db.prepare(
    `INSERT INTO plans (id, merchant, name, token, amount, period, active, ledger)
     VALUES (?, ?, ?, ?, '1000', ?, 1, 1)`,
  ).run(id, MERCHANT, name, token, 30 * DAY);
}

function mandate(
  id: number,
  subscriber: string,
  planId: number,
  nextCharge: number,
  opts: { period?: number; status?: string; made?: number; max?: number; amount?: string } = {},
): void {
  db.prepare(
    `INSERT INTO mandates
       (id, subscriber, merchant, plan_id, amount, period, next_charge, last_charge,
        charges_made, max_charges, fee_bps, status, ledger)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 100, ?, 1)`,
  ).run(
    id, subscriber, MERCHANT, planId, opts.amount ?? "1000", opts.period ?? 30 * DAY,
    nextCharge, opts.made ?? 0, opts.max ?? 0, opts.status ?? "Active",
  );
}

let server: Server;
let base: string;

before(async () => {
  plan(1, "Pro Monthly", TOKEN_A);
  plan(2, "Weekly", TOKEN_B);
  plan(3, "", TOKEN_A);
  // Mandates 1 and 2: both future, the second sooner. Mandate 3 is due now.
  mandate(1, SUBSCRIBER, 1, now + 10 * DAY);
  mandate(2, SUBSCRIBER, 2, now + 2 * DAY, { period: 20 * DAY, amount: "250" });
  mandate(3, SUBSCRIBER, 3, now - 5 * DAY);
  // Never listed: cancelled, paused, and another subscriber's.
  mandate(4, SUBSCRIBER, 1, now + DAY, { status: "Cancelled" });
  mandate(5, SUBSCRIBER, 1, now + DAY, { status: "Paused" });
  mandate(6, OTHER, 1, now + DAY);
  // A mandate with one charge left is listed once.
  mandate(7, testAddress(44), 1, now + DAY, { made: 4, max: 5 });
  // A completed allowance is not listed at all.
  mandate(8, testAddress(45), 1, now + DAY, { made: 5, max: 5 });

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

async function get(address: string, prefix = "/api/v1"): Promise<{ status: number; body: SubscriberUpcomingCharge[] & { error?: { code: string } } }> {
  const res = await fetch(`${base}${prefix}/subscribers/${address}/upcoming-charges`);
  return { status: res.status, body: await res.json() };
}

describe("GET /subscribers/:address/upcoming-charges", () => {
  test("lists the next three charges across mandates, soonest first", async () => {
    const { status, body } = await get(SUBSCRIBER);
    assert.equal(status, 200);
    assert.ok(Array.isArray(body));
    const charges = body as SubscriberUpcomingCharge[];
    assert.equal(charges.length, 3);
    // Mandate 3 is overdue and so listed at the current time, then mandate 2, then mandate 1.
    assert.deepEqual(charges.map((c) => c.mandate_id), [3, 2, 1]);
    assert.ok(Math.abs(charges[0]!.expected_at - now) <= 5, "an overdue mandate is projected at now");
    assert.equal(charges[1]!.expected_at, now + 2 * DAY);
    assert.equal(charges[2]!.expected_at, now + 10 * DAY);
    for (let i = 1; i < charges.length; i += 1) {
      assert.ok(charges[i]!.expected_at >= charges[i - 1]!.expected_at);
    }
  });

  test("carries plan name, amount and token, and exactly the documented fields", async () => {
    const { body } = await get(SUBSCRIBER);
    const byId = new Map((body as SubscriberUpcomingCharge[]).map((c) => [c.mandate_id, c]));
    assert.deepEqual(byId.get(2), {
      mandate_id: 2, plan_name: "Weekly", amount: "250", token: TOKEN_B, expected_at: now + 2 * DAY,
    });
    assert.equal(byId.get(1)?.plan_name, "Pro Monthly");
    assert.equal(byId.get(1)?.token, TOKEN_A);
    assert.equal(byId.get(3)?.plan_name, "", "a plan without a name reads as an empty string");
    assert.deepEqual(Object.keys(byId.get(1)!).sort(), ["amount", "expected_at", "mandate_id", "plan_name", "token"]);
  });

  test("a short period yields several occurrences of one mandate, capped at three overall", async () => {
    const solo = testAddress(46);
    mandate(20, solo, 2, now + DAY, { period: 7 * DAY });
    const { body } = await get(solo);
    assert.deepEqual(
      (body as SubscriberUpcomingCharge[]).map((c) => c.expected_at),
      [now + DAY, now + 8 * DAY, now + 15 * DAY],
    );
  });

  test("honours the remaining max_charges allowance", async () => {
    const { body } = await get(testAddress(44));
    assert.equal((body as unknown[]).length, 1);
    assert.deepEqual((await get(testAddress(45))).body, []);
  });

  test("ignores cancelled, paused and other subscribers' mandates", async () => {
    const { body } = await get(OTHER);
    assert.deepEqual((body as SubscriberUpcomingCharge[]).map((c) => c.mandate_id), [6, 6, 6]);
    const all = (await get(SUBSCRIBER)).body as SubscriberUpcomingCharge[];
    assert.ok(all.every((c) => ![4, 5, 6].includes(c.mandate_id)));
  });

  test("an address with no mandates gets an empty array", async () => {
    const res = await get(testAddress(47));
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, []);
  });

  test("a malformed address is a 400", async () => {
    const res = await get("not-an-address");
    assert.equal(res.status, 400);
    assert.equal(res.body.error?.code, "invalid_request");
  });

  test("is served on the unversioned alias too", async () => {
    const res = await get(SUBSCRIBER, "/api");
    assert.equal(res.status, 200);
    assert.equal(res.body.length, 3);
  });

  test("the typed client reads it", async () => {
    const client = new PayflowClient({ baseUrl: base });
    const charges = await client.subscriberUpcomingCharges(SUBSCRIBER);
    assert.deepEqual(charges.map((c) => c.mandate_id), [3, 2, 1]);
  });
});
