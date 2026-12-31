import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import { openDatabase } from "../src/lib/db.ts";
import { Indexer } from "../src/indexer.ts";
import { specProblems, type DecodedEvent } from "../src/lib/stellar.ts";
import { testAddress } from "./addresses.ts";

/**
 * Events as payflow-contract v0.3.0 emits them. The field sets are the ones
 * seen on testnet: an unexpected field makes the indexer skip the event, so
 * these shapes are what keeps it following the deployed contracts.
 */
const MERCHANT = testAddress(1);
const SUBSCRIBER = testAddress(2);
const OTHER = testAddress(3);
const KEEPER = testAddress(4);
const TOKEN = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

let ledger = 100;
function event(name: string, topics: unknown[], data: Record<string, unknown>): DecodedEvent {
  ledger += 1;
  return { name, contractId: TOKEN, ledger, txHash: `tx-${ledger}`, topics, data, closeTime: 1_798_700_000 + ledger };
}

const planCreated = (id: bigint, amount: bigint, name: string) =>
  event("plan_created", [MERCHANT, id], {
    accepted_tokens: [TOKEN],
    amount,
    period: 60n,
    name,
    description: "",
    keeper_bps: 100,
    category: "general",
    terms_uri: "",
    available_until: 0n,
    referral_bps: 0,
    payout: MERCHANT,
    max_subscribers: 0,
    retry_window_ledgers: null,
    trial_period_secs: 0n,
    setup_fee: 0n,
  });

const subscribed = () =>
  event("subscribed", [7n, SUBSCRIBER, MERCHANT], {
    plan_id: 1n,
    amount: 10_000_000n,
    period: 60n,
    next_charge: 1_798_700_000n,
    max_charges: 3,
    max_total: 0n,
    fee_bps: 100,
    keeper_bps: 100,
    referrer: null,
    referral_bps: 0,
    minimum_commitment: 0,
    start_ledger: null,
    trial_period_secs: 0n,
    setup_fee: 0n,
  });

describe("v0.3.0 contract events", () => {
  let db: ReturnType<typeof openDatabase>;
  let ix: Indexer;
  const mandate = () => db.prepare("SELECT * FROM mandates WHERE id = 7").get() as Record<string, unknown>;
  const count = (planId: number) =>
    (db.prepare("SELECT COUNT(*) AS n FROM mandates WHERE plan_id = ? AND status = 'Active'").get(planId) as { n: number }).n;

  beforeEach(async () => {
    db = openDatabase(":memory:");
    ix = new Indexer(db, {} as never, {} as never);
    assert.equal(await ix.apply(planCreated(1n, 10_000_000n, "Pro")), "applied");
    assert.equal(await ix.apply(planCreated(2n, 20_000_000n, "Team")), "applied");
    assert.equal(await ix.apply(subscribed()), "applied");
  });

  test("a plan takes its token from accepted_tokens", () => {
    const plan = db.prepare("SELECT token, amount FROM plans WHERE id = 1").get() as Record<string, unknown>;
    assert.equal(plan.token, TOKEN);
    assert.equal(plan.amount, "10000000");
  });

  test("a plan with no token of either version is reported", () => {
    const bad = event("plan_created", [MERCHANT, 3n], { amount: 1n, period: 60n });
    assert.ok(specProblems(bad)!.some((p) => p.includes("accepted_tokens")));
  });

  test("a charge's amount plus fee is what the subscriber paid, tip included", async () => {
    await ix.apply(
      event("charged", [7n, SUBSCRIBER, MERCHANT], {
        token: TOKEN,
        amount: 9_801_000n,
        fee: 100_000n,
        tip: 99_000n,
        keeper: KEEPER,
        charges_made: 1,
        next_charge: 1_798_700_060n,
        referral: 0n,
        referrer: null,
      }),
    );
    const charge = db.prepare("SELECT amount, fee FROM charges").get() as { amount: string; fee: string };
    assert.equal(charge.amount, "9801000");
    assert.equal(BigInt(charge.amount) + BigInt(charge.fee), 10_000_000n);
  });

  test("a plan change moves the mandate's plan, price and seat", async () => {
    const outcome = await ix.apply(
      event("upgraded", [7n, SUBSCRIBER, MERCHANT], {
        old_plan_id: 1n,
        new_plan_id: 2n,
        old_amount: 10_000_000n,
        new_amount: 20_000_000n,
        charged: 5_000_000n,
        period: 60n,
        next_charge: 1_798_700_060n,
      }),
    );
    assert.equal(outcome, "applied");
    assert.equal(mandate().plan_id, 2);
    assert.equal(mandate().amount, "20000000");
    assert.deepEqual([count(1), count(2)], [0, 1]);
  });

  test("a transfer changes the subscriber, and a new cap is kept", async () => {
    await ix.apply(event("mandate_transferred", [7n, SUBSCRIBER], { new_subscriber: OTHER }));
    await ix.apply(event("max_charges_changed", [7n, OTHER], { max_charges: 12 }));
    assert.equal(mandate().subscriber, OTHER);
    assert.equal(mandate().max_charges, 12);
  });

  test("a change to a mandate that was never indexed is ignored", async () => {
    assert.equal(
      await ix.apply(event("max_charges_changed", [99n, OTHER], { max_charges: 12 })),
      "applied",
    );
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM mandates").get() as { n: number }).n, 1);
  });

  test("an activated fee change joins the fee history", async () => {
    await ix.apply(
      event("fee_activated", [], { old_fee_bps: 100, new_fee_bps: 50, effective_at: 1_798_700_000n }),
    );
    const row = db.prepare("SELECT old_fee_bps, new_fee_bps FROM fee_history").get() as Record<string, unknown>;
    assert.deepEqual({ ...row }, { old_fee_bps: 100, new_fee_bps: 50 });
  });
});
