import assert from "node:assert/strict";
import { test, describe } from "node:test";
import { openDatabase } from "../src/lib/db.ts";
import { Indexer } from "../src/indexer.ts";
import { EVENT_SPECS, type DecodedEvent } from "../src/lib/stellar.ts";
import {
  assertNever,
  classifyEvent,
  isKnownEventName,
  type KnownEventName,
} from "../src/lib/events.ts";
import { testAddress } from "./addresses.ts";

const MERCHANT = testAddress(1);
const SUBSCRIBER = testAddress(2);
const TOKEN = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

function event(name: string, topics: unknown[], data: Record<string, unknown>): DecodedEvent {
  return { name, contractId: "C", ledger: 100, txHash: `tx-${name}`, topics, data, closeTime: 1_700_000_000 };
}

describe("typed event union", () => {
  test("every event in the contract spec is a known event name", () => {
    for (const name of EVENT_SPECS.keys()) {
      assert.ok(isKnownEventName(name), `${name} has a typed interface`);
    }
  });

  test("the admin upgraded event is known although the spec does not cover it", () => {
    assert.equal(EVENT_SPECS.has("upgraded"), false);
    assert.equal(isKnownEventName("upgraded"), true);
  });

  test("names outside the union are not known, including Object.prototype keys", () => {
    for (const name of ["some_future_event", "", "toString", "__proto__", "constructor"]) {
      assert.equal(isKnownEventName(name), false, name);
    }
  });

  test("classifyEvent narrows known events and passes unknown ones through", () => {
    const charged = event("charged", [1n, SUBSCRIBER, MERCHANT], {
      amount: 1n,
      fee: 0n,
      charges_made: 1,
      next_charge: 2n,
    });
    const known = classifyEvent(charged);
    assert.equal(known.known, true);
    assert.equal(known.event, charged as never);

    const future = event("some_future_event", [], {});
    const unknown = classifyEvent(future);
    assert.equal(unknown.known, false);
    assert.equal(unknown.event, future);
  });

  test("assertNever throws on a value that escaped the union", () => {
    assert.throws(() => assertNever("surprise" as never), /unhandled event type/);
  });

  test("the compile-time name list covers the runtime check", () => {
    const names: KnownEventName[] = [
      "plan_created",
      "plan_status_changed",
      "profile_updated",
      "subscribed",
      "charged",
      "cancelled",
      "mandate_ended",
      "mandate_completed",
      "pause_changed",
      "fee_changed",
      "deposit",
      "withdraw",
      "debit",
      "upgraded",
    ];
    for (const name of names) assert.ok(isKnownEventName(name), name);
  });
});

describe("indexer catch-all for unknown events", () => {
  test("an unknown event is skipped without touching the projection", async () => {
    const db = openDatabase(":memory:");
    const ix = new Indexer(db, {} as never, {} as never);
    assert.equal(await ix.apply(event("some_future_event", [MERCHANT], { x: 1n })), "unknown");
    for (const table of ["plans", "mandates"] as const) {
      const sql = table === "plans" ? "SELECT COUNT(*) AS n FROM plans" : "SELECT COUNT(*) AS n FROM mandates";
      assert.equal((db.prepare(sql).get() as { n: number }).n, 0, table);
    }
    db.close();
  });

  test("an unknown event does not stop the next known one from applying", async () => {
    const db = openDatabase(":memory:");
    const ix = new Indexer(db, {} as never, {} as never);
    assert.equal(await ix.apply(event("some_future_event", [], {})), "unknown");
    assert.equal(
      await ix.apply(
        event("plan_created", [MERCHANT, 1n], { token: TOKEN, amount: 10n, period: 60n, name: "P" }),
      ),
      "applied",
    );
    const plan = db.prepare("SELECT name FROM plans WHERE id = 1").get() as { name: string };
    assert.equal(plan.name, "P");
    db.close();
  });

  test("an upgraded event without a hash is skipped as unknown", async () => {
    const db = openDatabase(":memory:");
    const ix = new Indexer(db, {} as never, {} as never);
    assert.equal(await ix.apply(event("upgraded", [], {})), "unknown");
    assert.equal(
      await ix.apply(event("upgraded", [], { new_wasm_hash: "abcd" })),
      "applied",
    );
    db.close();
  });
});
