import assert from "node:assert/strict";
import { test, describe, before, after } from "node:test";
import type { Server } from "node:http";
import { openDatabase } from "../src/lib/db.ts";
import { createApp } from "../src/app.ts";
import type { Config } from "../src/config.ts";
import { testAddress } from "./addresses.ts";

const config = { CORS_ORIGIN: "*" } as unknown as Config;
describe("mandate charge history cursor pagination (#227)", () => {
  const db = openDatabase(":memory:");
  let server: Server; let base = "";
  before(async () => {
    db.prepare("INSERT INTO mandates (id, subscriber, merchant, plan_id, amount, period, next_charge, ledger) VALUES (1, ?, ?, 1, '100', 60, 0, 1)").run(testAddress(1), testAddress(2));
    const insert = db.prepare("INSERT INTO charges (tx_hash, mandate_id, subscriber, merchant, amount, fee, charges_made, next_charge, ledger, created_at) VALUES (?, 1, ?, ?, ?, ?, ?, 0, ?, ?)");
    // Same ledger twice: tx_hash breaks the tie, so the cursor must carry both.
    insert.run("tx-b", testAddress(1), testAddress(2), "990", "10", 3, 30, 3000);
    insert.run("tx-a", testAddress(1), testAddress(2), "990", "10", 2, 30, 3000);
    insert.run("tx-c", testAddress(1), testAddress(2), "495", "5", 1, 20, 2000);
    const app = createApp(db, config);
    await new Promise<void>((resolve) => { server = app.listen(0, () => { const a = server.address(); base = `http://127.0.0.1:${typeof a === "object" && a ? a.port : 0}`; resolve(); }); });
  });
  after(() => { server.close(); db.close(); });
  test("pages without skipping or repeating, with gross/net breakdown", async () => {
    const first = await (await fetch(`${base}/api/mandates/1/charges?limit=2`)).json() as { charges: { tx_hash: string; gross_amount: string; net_amount: string }[]; nextCursor: string | null };
    assert.deepEqual(first.charges.map((c) => c.tx_hash), ["tx-a", "tx-b"]);
    assert.equal(first.charges[0]?.gross_amount, "1000");
    assert.equal(first.charges[0]?.net_amount, "990");
    assert.ok(first.nextCursor);
    const second = await (await fetch(`${base}/api/mandates/1/charges?limit=2&cursor=${encodeURIComponent(first.nextCursor)}`)).json() as typeof first;
    assert.deepEqual(second.charges.map((c) => c.tx_hash), ["tx-c"]);
    assert.equal(second.nextCursor, null);
  });
  test("a malformed cursor is 400 and an unknown mandate is 404", async () => {
    assert.equal((await fetch(`${base}/api/mandates/1/charges?cursor=nope`)).status, 400);
    assert.equal((await fetch(`${base}/api/mandates/999/charges`)).status, 404);
  });
});
