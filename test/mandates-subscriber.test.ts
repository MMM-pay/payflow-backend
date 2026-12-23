/**
 * `GET /api/mandates?subscriber=` (#485): a merchant looks up the mandates of
 * one subscriber, optionally scoped to that merchant, served by an index.
 */
import assert from "node:assert/strict";
import { test, describe, before, after } from "node:test";
import type { Server } from "node:http";
import { openDatabase } from "../src/lib/db.ts";
import { createApp } from "../src/app.ts";
import { Indexer } from "../src/indexer.ts";
import type { Config, NetworkConfig } from "../src/config.ts";
import type { DecodedEvent } from "../src/lib/stellar.ts";
import { testAddress } from "./addresses.ts";

const MERCHANT = testAddress(70);
const OTHER_MERCHANT = testAddress(71);
const ALICE = testAddress(72);
const BOB = testAddress(73);
const NOBODY = testAddress(74);
const TOKEN = "CDQ5EJTVXXX2CBMHWP3BGGUDHSK6D4I25IF5XXH3QGL2TNTBMJUOFKDB";

const testnet: NetworkConfig = {
  name: "testnet",
  rpcUrl: "https://rpc.invalid",
  networkPassphrase: "Test SDF Network ; September 2015",
  planRegistryId: "C".repeat(56),
  vaultId: "C".repeat(56),
  subscriptionId: "C".repeat(56),
  startLedger: 0,
  databasePath: ":memory:",
};
const config = { CORS_ORIGIN: "*" } as unknown as Config;
const NOW = Math.floor(Date.now() / 1000);

const db = openDatabase(":memory:");
let server: Server;
let base = "";

const ev = (name: string, topics: unknown[], data: Record<string, unknown>, tx: string): DecodedEvent => ({
  name,
  contractId: "C",
  ledger: 1,
  txHash: tx,
  topics,
  data,
  closeTime: null,
});

type MandateList = { mandates: { id: number; subscriber: string; merchant: string }[]; nextCursor: string | null };

async function list(query: string): Promise<{ status: number; body: MandateList & Record<string, unknown> }> {
  const res = await fetch(`${base}/api/mandates?${query}`);
  return { status: res.status, body: (await res.json()) as MandateList & Record<string, unknown> };
}

before(async () => {
  const ix = new Indexer(db, {} as never, {} as never);
  await ix.apply(ev("plan_created", [MERCHANT, 1n], { token: TOKEN, amount: 10n, period: 60n, name: "a" }, "p1"));
  await ix.apply(ev("plan_created", [OTHER_MERCHANT, 2n], { token: TOKEN, amount: 10n, period: 60n, name: "b" }, "p2"));
  // ALICE holds mandates 1, 2, 3 with MERCHANT and 4 with OTHER_MERCHANT; BOB holds 5.
  const rows: [number, string, string, number][] = [
    [1, ALICE, MERCHANT, 1],
    [2, ALICE, MERCHANT, 1],
    [3, ALICE, MERCHANT, 1],
    [4, ALICE, OTHER_MERCHANT, 2],
    [5, BOB, MERCHANT, 1],
  ];
  for (const [id, subscriber, merchant, plan] of rows) {
    await ix.apply(
      ev("subscribed", [BigInt(id), subscriber, merchant], {
        plan_id: BigInt(plan),
        amount: 10n,
        period: 60n,
        next_charge: BigInt(NOW + 60),
        fee_bps: 0n,
      }, `s${id}`),
    );
  }
  ix.status.cursor = 1;
  ix.status.latest = 1;
  const app = createApp([{ config: testnet, db, indexer: ix.status, events: ix.events }], config);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve());
  });
  const addr = server.address();
  base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
});

after(() => {
  server.close();
  db.close();
});

describe("GET /api/mandates?subscriber=", () => {
  test("returns every mandate of the subscriber, newest first, across merchants", async () => {
    const { status, body } = await list(`subscriber=${ALICE}`);
    assert.equal(status, 200);
    assert.deepEqual(body.mandates.map((m) => m.id), [4, 3, 2, 1]);
    assert.ok(body.mandates.every((m) => m.subscriber === ALICE));
    assert.equal(body.nextCursor, null);
  });

  test("with merchant, scopes the subscriber's mandates to that merchant", async () => {
    const mine = await list(`subscriber=${ALICE}&merchant=${MERCHANT}`);
    assert.deepEqual(mine.body.mandates.map((m) => m.id), [3, 2, 1]);
    assert.ok(mine.body.mandates.every((m) => m.merchant === MERCHANT));

    const theirs = await list(`subscriber=${ALICE}&merchant=${OTHER_MERCHANT}`);
    assert.deepEqual(theirs.body.mandates.map((m) => m.id), [4]);
  });

  test("does not leak another subscriber's mandates", async () => {
    const { body } = await list(`subscriber=${BOB}&merchant=${MERCHANT}`);
    assert.deepEqual(body.mandates.map((m) => m.id), [5]);
  });

  test("the versioned /api/v1 path serves the same filter", async () => {
    const res = await fetch(`${base}/api/v1/mandates?subscriber=${BOB}`);
    assert.equal(res.status, 200);
    assert.deepEqual(((await res.json()) as MandateList).mandates.map((m) => m.id), [5]);
  });

  test("a subscriber with no mandates gets an empty page", async () => {
    const { status, body } = await list(`subscriber=${NOBODY}`);
    assert.equal(status, 200);
    assert.deepEqual(body.mandates, []);
    assert.equal(body.nextCursor, null);
  });

  test("a subscriber that does not hold mandates with this merchant gets an empty page", async () => {
    const { body } = await list(`subscriber=${BOB}&merchant=${OTHER_MERCHANT}`);
    assert.deepEqual(body.mandates, []);
  });

  test("pages through the subscriber's mandates with the cursor", async () => {
    const seen: number[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const query: string = `subscriber=${ALICE}&limit=2${cursor ? `&cursor=${cursor}` : ""}`;
      const { body } = await list(query);
      seen.push(...body.mandates.map((m) => m.id));
      cursor = body.nextCursor;
      pages += 1;
    } while (cursor !== null && pages < 10);
    assert.deepEqual(seen, [4, 3, 2, 1]);
    assert.equal(pages, 2);
  });

  test("a malformed subscriber is 400 invalid_request, not an empty page", async () => {
    const { status, body } = await list("subscriber=not-an-address");
    assert.equal(status, 400);
    assert.equal((body.error as unknown as { code: string }).code, "invalid_request");
  });

  test("an empty subscriber means no filter", async () => {
    const { body } = await list("subscriber=");
    assert.equal(body.mandates.length, 5);
  });

  test("the query is answered from the mandates_subscriber index, without a scan", () => {
    const plan = db
      .prepare("EXPLAIN QUERY PLAN SELECT * FROM mandates WHERE subscriber = ? ORDER BY id DESC LIMIT ?")
      .all(ALICE, 51)
      .map((r) => String((r as { detail: string }).detail))
      .join(" | ");
    assert.match(plan, /SEARCH mandates USING INDEX mandates_subscriber \(subscriber=\?\)/);
    assert.doesNotMatch(plan, /SCAN mandates/);
  });

  test("the OpenAPI description documents the filter", async () => {
    const res = await fetch(`${base}/api/openapi.json`);
    const spec = (await res.json()) as {
      paths: Record<string, { get: { description: string; parameters: { name: string }[] } }>;
    };
    const op = spec.paths["/api/mandates"]?.get;
    assert.ok(op, "GET /api/mandates is documented");
    assert.ok(op.parameters.some((p) => p.name === "subscriber"));
    assert.match(op.description, /subscriber/);
    assert.match(op.description, /merchant/);
  });
});
