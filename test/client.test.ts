import assert from "node:assert/strict";
import { test, describe, before, after } from "node:test";
import type { Server } from "node:http";
import { Keypair } from "@stellar/stellar-sdk";
import { openDatabase } from "../src/lib/db.ts";
import { createApp } from "../src/app.ts";
import { Indexer } from "../src/indexer.ts";
import { PayflowClient, PayflowApiError } from "../src/client/index.ts";
import type { Config } from "../src/config.ts";
import type { DecodedEvent } from "../src/lib/stellar.ts";
import type { NotificationEvent } from "../src/routes/types.ts";
import { testAddress } from "./addresses.ts";

const MERCHANT = "GB343X4K4TIYARSAAQZ55RIZY2YLFNOQCM3LNQSRBV56TMVGIF55WCOH";
const SUBSCRIBER = "GAIJKXL3Q45ZR32QRDVPUDD4DPLT5GYCHJFESQPHHWJRYX4YZCG25JJR";
/** A well-formed address the projection knows nothing about. */
const UNKNOWN_MERCHANT = testAddress(30);

const config = {
  STELLAR_NETWORK: "testnet",
  PLAN_REGISTRY_ID: "C".repeat(56),
  VAULT_ID: "C".repeat(56),
  SUBSCRIPTION_ID: "C".repeat(56),
  CORS_ORIGIN: "*",
  PORT: 0,
} as unknown as Config;

let server: Server;
let base: string;
let client: PayflowClient;
const status = {
  cursor: 1_000,
  latest: 1_010,
  lastRunAt: Date.now(),
  lastError: null,
  mismatchedEvents: 0,
};
const db = openDatabase(":memory:");

before(async () => {
  const ix = new Indexer(db, {} as never, {} as never);
  const ev = (
    name: string,
    topics: unknown[],
    data: Record<string, unknown>,
    tx = "t",
    closeTime: number | null = null,
  ): DecodedEvent => ({ name, contractId: "C", ledger: 1, txHash: tx, topics, data, closeTime });

  await ix.apply(ev("plan_created", [MERCHANT, 1n], {
    token: "C", amount: 10_000_000n, period: 2_592_000n, name: "Pro Monthly",
  }));
  await ix.apply(ev("subscribed", [1n, SUBSCRIBER, MERCHANT], {
    plan_id: 1n, amount: 10_000_000n, period: 2_592_000n, next_charge: 1n, fee_bps: 100,
  }, "t", 1_700_000_000));
  await ix.apply(ev("charged", [1n, SUBSCRIBER, MERCHANT], {
    amount: 9_900_000n, fee: 100_000n, charges_made: 1n, next_charge: 4_000_000_000n,
  }, "tx1"));

  // What the keeper recorded for mandate 1: a vault shortfall, then the settlement.
  const attempt = db.prepare(
    `INSERT INTO charge_attempts
       (mandate_id, attempted_at, result, error_code, tx_hash, shortfall, failures, retry_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  attempt.run(1, 1_700_000_100, "skipped", "INSUFFICIENT_BALANCE", null, "400000", 1, 1_700_000_160);
  attempt.run(1, 1_700_000_160, "settled", null, "tx1", null, 0, null);

  const app = createApp(db, config, status);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      const addr = server.address();
      base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
      resolve();
    });
  });
  client = new PayflowClient({ baseUrl: base });
});

after(() => {
  server.close();
  db.close();
});

describe("typed api client", () => {
  test("reads health with the shared response type", async () => {
    const health = await client.health();
    assert.equal(health.status, "ok");
    assert.equal(health.indexer?.cursor, 1_000);
    assert.equal(health.indexer?.lag, 10);
    assert.equal(health.indexer?.mismatchedEvents, 0);
    assert.equal(health.contracts.planRegistry, "C".repeat(56));
  });

  test("lists plans and sends the query parameters", async () => {
    const all = await client.plans();
    assert.equal(all.plans.length, 1);
    assert.equal(all.plans[0]?.name, "Pro Monthly");
    assert.equal(all.plans[0]?.activeSubscribers, 1);
    // Amounts stay strings end to end; the client never turns money into a float.
    assert.equal(typeof all.plans[0]?.amount, "string");

    const mine = await client.plans({ merchant: MERCHANT, limit: 10 });
    assert.equal(mine.plans.length, 1);
    const none = await client.plans({ merchant: UNKNOWN_MERCHANT });
    assert.equal(none.plans.length, 0);
    const popular = await client.plans({ sort: "subscribers" });
    assert.equal(popular.plans[0]?.activeSubscribers, 1);
  });

  test("fetches one plan and one mandate", async () => {
    const plan = await client.plan(1);
    assert.equal(plan.id, 1);
    const mandate = await client.mandate(1);
    assert.equal(mandate.status, "Active");
    assert.equal(mandate.fee_bps, 100);
  });

  test("looks up a batch of mandates", async () => {
    const result = await client.batchMandates([1, 999]);
    assert.equal(result.mandates["1"]?.id, 1);
    assert.equal(result.errors["999"]?.code, "mandate_not_found");
  });

  test("batch mandate lookups surface API errors", async () => {
    const ids = Array.from({ length: 51 }, (_, i) => i + 1);
    await assert.rejects(() => client.batchMandates(ids), (err: unknown) => {
      assert.ok(err instanceof PayflowApiError);
      assert.equal(err.status, 400);
      return true;
    });
  });

  test("looks up a batch of plans", async () => {
    const result = await client.batchPlans([1, "999"]);
    assert.equal(result.plans["1"]?.name, "Pro Monthly");
    assert.equal(result.errors["999"]?.code, "plan_not_found");
    await assert.rejects(client.batchPlans(["nope"]), PayflowApiError);
  });

  test("lists tokens and reads one", async () => {
    const page = await client.tokens({ limit: 10 });
    // No reader is wired here, so the metadata is null and the id still shows.
    assert.deepEqual(page, {
      tokens: [{ token: "C", symbol: null, name: null, decimals: null }],
      nextCursor: null,
    });
    await assert.rejects(client.token("nope"), PayflowApiError);
  });

  test("fetches per-plan statistics", async () => {
    const stats = await client.planStats(1);
    assert.equal(stats.planId, 1);
    assert.equal(stats.activeMandates, 1);
    assert.equal(stats.totalMandates, 1);
    assert.equal(stats.cancellations, 0);
    // Amounts stay strings end to end; the client never turns money into a float.
    assert.equal(stats.totalCollected, "9900000");
    assert.equal(stats.totalCharges, 1);
    assert.equal(stats.averageChargesPerMandate, 1);
  });

  test("records plan views and fetches the conversion funnel", async () => {
    const from = Math.floor(Date.now() / 60_000) * 60;
    await client.recordPlanView(1);
    const funnel = await client.planFunnel(1, { from, to: from + 60 });
    assert.equal(funnel.views, 1);
    assert.equal(funnel.subscribes, 0);
    assert.equal(funnel.conversion_rate, 0);
  });

  test("gets and sets signed merchant notification preferences", async () => {
    const key = Keypair.random();
    const address = key.publicKey();
    const timestamp = Math.floor(Date.now() / 1000);
    const getSignature = Buffer.from(
      key.sign(Buffer.from(`payflow-notification-preferences:get:v1:${address}:${timestamp}`)),
    ).toString("base64");
    const initial = await client.merchantNotificationPreferences(address, {
      timestamp,
      signature: getSignature,
    });
    assert.deepEqual(initial.events, ["charged", "charge.failing", "charge.recovered", "monthly_report"]);
    assert.equal(initial.updatedAt, null);

    const events: NotificationEvent[] = ["charged"];
    const putSignature = Buffer.from(
      key.sign(
        Buffer.from(
          `payflow-notification-preferences:set:v1:${address}:${events.join(",")}:${timestamp}`,
        ),
      ),
    ).toString("base64");
    const updated = await client.setMerchantNotificationPreferences(address, events, {
      timestamp,
      signature: putSignature,
    });
    assert.deepEqual(updated.events, events);
    assert.ok(updated.updatedAt !== null);
  });

  test("fetches the merchant churn report", async () => {
    const churn = await client.merchantChurn(MERCHANT, { bucket: "month", days: 7 });
    assert.equal(churn.merchant, MERCHANT);
    assert.equal(churn.bucket, "month");
    assert.equal(churn.rate.days, 7);
    assert.equal(churn.rate.active, 1);
    assert.equal(churn.rate.value, 0);
    assert.equal(churn.buckets.length, 1);
    assert.equal(churn.buckets[0]?.started, 1);
    assert.equal(churn.totals.started, 1);
    assert.equal(churn.totals.net, 1);
  });

  test("fetches the merchant's daily active subscribers", async () => {
    const days = await client.merchantDailyActiveSubscribers(MERCHANT, {
      from: "2025-01-01",
      to: "2025-01-03",
    });
    assert.deepEqual(days.map((d) => d.date), ["2025-01-01", "2025-01-02", "2025-01-03"]);
    assert.ok(days.every((d) => Number.isInteger(d.active_subscribers)));
  });

  test("fetches the merchant revenue report", async () => {
    const revenue = await client.merchantRevenue(MERCHANT, { bucket: "day" });
    assert.equal(revenue.merchant, MERCHANT);
    assert.equal(revenue.bucket, "day");
    assert.equal(revenue.buckets.length, 1);
    // Amounts stay strings end to end; the client never turns money into a float.
    assert.equal(revenue.buckets[0]?.gross, "10000000");
    assert.equal(revenue.buckets[0]?.fee, "100000");
    assert.equal(revenue.buckets[0]?.net, "9900000");
    assert.equal(revenue.totals.gross, "10000000");
    assert.equal(revenue.totals.charges, 1);
  });

  test("mandate list, charges and due pages", async () => {
    const mandates = await client.mandates({ subscriber: SUBSCRIBER });
    assert.equal(mandates.mandates.length, 1);

    // The client serialises `ids` as a comma-separated list; unknown ids are
    // omitted server-side.
    const batch = await client.mandates({ ids: [1, 999] });
    assert.equal(batch.mandates.length, 1);
    assert.equal(batch.mandates[0]?.id, 1);

    const charges = await client.charges(1);
    assert.equal(charges.charges.length, 1);
    assert.equal(charges.charges[0]?.fee, "100000");

    const due = await client.due();
    assert.equal(due.due.length, 0);
  });

  test("summaries and stats", async () => {
    const merchant = await client.merchantSummary(MERCHANT);
    assert.equal(merchant.activeMandates, 1);
    assert.equal(merchant.totalCollected, "9900000");
    assert.equal(typeof merchant.mrr, "string");
    assert.equal(typeof merchant.arr, "string");

    const analytics = await client.merchantAnalytics(MERCHANT);
    assert.equal(analytics.merchant, MERCHANT);
    assert.equal(analytics.ltv_p50, "9900000");
    assert.equal(analytics.ltv_p90, "9900000");
    assert.equal(analytics.churn_rate_30d, 0);

    const subscriber = await client.subscriberSummary(SUBSCRIBER);
    assert.equal(subscriber.totalPaid, "10000000");

    const upcoming = await client.subscriberUpcoming(SUBSCRIBER, 7);
    assert.equal(upcoming.subscriber, SUBSCRIBER);
    assert.equal(upcoming.days, 7);
    assert.equal(upcoming.until, upcoming.now + 7 * 86_400);
    // Mandate 1's next charge is far outside the window, so the merged view
    // is empty; the route's own tests cover multi-mandate projection.
    assert.deepEqual(upcoming.upcoming, []);
    assert.equal(upcoming.totalUpcoming, "0");
    assert.equal(upcoming.truncated, false);

    const defaulted = await client.subscriberUpcoming(SUBSCRIBER);
    assert.equal(defaulted.days, 30);

    await assert.rejects(
      () => client.subscriberUpcoming("not-an-address"),
      (err: unknown) => err instanceof PayflowApiError && err.status === 400,
    );

    const merchantsSubs = await client.merchantSubscribers(MERCHANT);
    assert.equal(merchantsSubs.merchant, MERCHANT);
    assert.deepEqual(merchantsSubs.subscribers, [
      {
        subscriber: SUBSCRIBER,
        mandateCount: 1,
        chargeCount: 1,
        totalCollected: "9900000",
        ltv: "9900000",
      },
    ]);

    const none = await client.merchantSubscribers(UNKNOWN_MERCHANT);
    assert.deepEqual(none.subscribers, []);

    const stats = await client.stats();
    assert.equal(stats.plans, 1);
    assert.equal(stats.mandates, 1);
    assert.equal(stats.charges, 1);

    const protocol = await client.protocol();
    assert.equal(protocol.fee_bps, null);
    assert.deepEqual(protocol.history, []);

    assert.deepEqual(await client.vault(SUBSCRIBER), {
      address: SUBSCRIBER,
      balances: [],
    });
    assert.deepEqual(await client.vaultEvents(SUBSCRIBER, { limit: 5 }), {
      address: SUBSCRIBER,
      events: [],
    });
  });

  test("reads a mandate's charge attempts, with the reason each one did not settle", async () => {
    const { attempts } = await client.chargeAttempts(1);
    assert.deepEqual(
      attempts.map(({ result, errorCode, txHash, shortfall, failures }) => ({
        result,
        errorCode,
        txHash,
        shortfall,
        failures,
      })),
      [
        { result: "settled", errorCode: null, txHash: "tx1", shortfall: undefined, failures: 0 },
        { result: "skipped", errorCode: "INSUFFICIENT_BALANCE", txHash: null, shortfall: "400000", failures: 1 },
      ],
    );

    const latest = await client.chargeAttempts(1, { limit: 1 });
    assert.deepEqual(latest.attempts.map((a) => a.result), ["settled"]);

    await assert.rejects(
      () => client.chargeAttempts(999),
      (err: unknown) => err instanceof PayflowApiError && err.status === 404,
    );
    await assert.rejects(
      () => client.chargeAttempts(1, { limit: 0 }),
      (err: unknown) => err instanceof PayflowApiError && err.status === 400,
    );
  });

  test("a 404 raises PayflowApiError with the parsed error body", async () => {
    await assert.rejects(
      () => client.plan(999),
      (err: unknown) => {
        assert.ok(err instanceof PayflowApiError);
        assert.equal(err.status, 404);
        const body = err.body as { error: { code: string; message: string; requestId: string | null } };
        assert.equal(body.error.code, "plan_not_found");
        assert.equal(typeof body.error.message, "string");
        assert.ok(body.error.requestId === null || typeof body.error.requestId === "string");
        return true;
      },
    );
  });

  test("accepts a bare base url with or without a trailing slash", async () => {
    assert.equal((await new PayflowClient(base).stats()).plans, 1);
    assert.equal((await new PayflowClient(base + "/").stats()).plans, 1);
  });
});
