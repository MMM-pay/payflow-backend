/** Reprocessing a ledger range on demand (#237). */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { DatabaseSync } from "node:sqlite";
import { describe, test } from "node:test";
import { nativeToScVal, type rpc } from "@stellar/stellar-sdk";
import type { NetworkConfig } from "../src/config.ts";
import { Indexer } from "../src/indexer.ts";
import { openDatabase, readCursor } from "../src/lib/db.ts";
import { HttpArchive, type Archive } from "../src/lib/stellar.ts";

const MERCHANT = "GB343X4K4TIYARSAAQZ55RIZY2YLFNOQCM3LNQSRBV56TMVGIF55WCOH";
const SUBSCRIBER = "GAIJKXL3Q45ZR32QRDVPUDD4DPLT5GYCHJFESQPHHWJRYX4YZCG25JJR";
const CONTRACT = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const FOREIGN = "CDQ5EJTVXXX2CBMHWP3BGGUDHSK6D4I25IF5XXH3QGL2TNTBMJUOFKDB";

type RawEvent = rpc.Api.EventResponse;

const network: NetworkConfig = {
  name: "testnet",
  rpcUrl: "https://rpc.invalid",
  networkPassphrase: "Test SDF Network ; September 2015",
  planRegistryId: CONTRACT,
  vaultId: CONTRACT,
  subscriptionId: CONTRACT,
  startLedger: 100,
  databasePath: ":memory:",
  // Small windows, so a range spans several of them.
  batchSize: 20,
};

const address = (value: string) => nativeToScVal(value, { type: "address" });
const u64 = (value: number) => nativeToScVal(BigInt(value), { type: "u64" });

function raw(name: string, ledger: number, topics: unknown[], value: unknown, contractId = CONTRACT): RawEvent {
  return {
    id: `${String(ledger).padStart(10, "0")}-${name}`,
    ledger,
    ledgerClosedAt: new Date((1_700_000_000 + ledger) * 1000).toISOString(),
    txHash: `tx-${name}-${ledger}`,
    contractId,
    topic: [nativeToScVal(name, { type: "symbol" }), ...topics],
    value,
  } as unknown as RawEvent;
}

const planCreated = (ledger: number, id: number, contractId = CONTRACT): RawEvent =>
  raw("plan_created", ledger, [address(MERCHANT), u64(id)], nativeToScVal(
    { token: CONTRACT, amount: 1000n, period: 2_592_000n, name: `Plan ${id}` },
    { type: { token: ["symbol", "address"], amount: ["symbol", "i128"], period: ["symbol", "u64"], name: ["symbol", "string"] } },
  ), contractId);

const planStatus = (ledger: number, id: number, active: boolean): RawEvent =>
  raw("plan_status_changed", ledger, [address(MERCHANT), u64(id)],
    nativeToScVal({ active }, { type: { active: ["symbol", "bool"] } }));

const subscribed = (ledger: number, id: number, planId: number): RawEvent =>
  raw("subscribed", ledger, [u64(id), address(SUBSCRIBER), address(MERCHANT)], nativeToScVal(
    { plan_id: BigInt(planId), amount: 1000n, period: 2_592_000n, next_charge: 1_800_000_000n, max_charges: 0, fee_bps: 100 },
    {
      type: {
        plan_id: ["symbol", "u64"], amount: ["symbol", "i128"], period: ["symbol", "u64"],
        next_charge: ["symbol", "timepoint"], max_charges: ["symbol", "u32"], fee_bps: ["symbol", "u32"],
      },
    },
  ));

const cancelled = (ledger: number, id: number): RawEvent =>
  raw("cancelled", ledger, [u64(id), address(SUBSCRIBER)], nativeToScVal({}));

/** An event source over a mutable list, two events a page. */
function source(events: RawEvent[]): Archive {
  return {
    getEvents: async (request: rpc.Api.GetEventsRequest) => {
      const r = request as { startLedger?: number; endLedger?: number; cursor?: string };
      const pool = r.cursor !== undefined
        ? events.slice(Number(r.cursor))
        : events.filter((e) => e.ledger >= r.startLedger! && e.ledger < r.endLedger!);
      const page = pool.slice(0, 2);
      const last = page[page.length - 1];
      return { events: page, cursor: last ? String(events.indexOf(last) + 1) : "" } as never;
    },
  };
}

function rpcOver(events: RawEvent[], oldest = 1) {
  return {
    ...source(events),
    getLatestLedger: async () => ({ sequence: 200 }),
    getHealth: async () => ({ oldestLedger: oldest }),
  } as never;
}

/** A projection indexed to ledger 200 from `seen` only. */
async function indexed(seen: RawEvent[]): Promise<DatabaseSync> {
  const db = openDatabase(":memory:");
  await new Indexer(db, rpcOver(seen), network).catchUp();
  assert.equal(readCursor(db, 0), 200);
  return db;
}

const TABLES = [
  "plans", "mandates", "plan_active_subscribers", "plan_subscriber_counts",
  "mandate_events", "mandate_timeline", "events",
];

/** Every projected table, in an order that ignores insertion. */
function snapshot(db: DatabaseSync): Record<string, string[]> {
  return Object.fromEntries(TABLES.map((table) => [
    table,
    // eslint-disable-next-line no-restricted-syntax -- `table` comes from the fixed TABLES list above.
    db.prepare(`SELECT * FROM ${table}`).all().map((row) => JSON.stringify(row)).sort(),
  ]));
}

describe("backfillRange", () => {
  test("a recovered gap ends up identical to never having missed it", async () => {
    const history = [
      planCreated(110, 1),
      planStatus(120, 1, false),
      planCreated(125, 2),
      subscribed(130, 7, 2),
      planStatus(150, 1, true),
      planStatus(155, 2, false),
      cancelled(160, 7),
    ];
    // Ledgers 105-140 were missed; everything after them was indexed.
    const db = await indexed(history.filter((e) => e.ledger > 140));
    const complete = await indexed(history);
    try {
      const ix = new Indexer(db, rpcOver(history), network);
      const result = await ix.backfillRange(105, 140);
      assert.deepEqual(result, { events: 4, recovered: 4, mismatched: 0, deadLettered: 0 });
      assert.deepEqual(snapshot(db), snapshot(complete));
      assert.equal(readCursor(db, 0), 200, "the cursor does not move");

      const again = await ix.backfillRange(105, 140);
      assert.equal(again.recovered, 0);
      assert.deepEqual(snapshot(db), snapshot(complete), "a second run changes nothing");
    } finally {
      db.close();
      complete.close();
    }
  });

  test("an old plan status never overrides a newer one", async () => {
    const history = [planCreated(110, 1), planStatus(120, 1, true), planStatus(150, 1, false)];
    const db = await indexed(history.filter((e) => e.ledger !== 120));
    try {
      await new Indexer(db, rpcOver(history), network).backfillRange(120, 120);
      assert.equal((db.prepare("SELECT active FROM plans WHERE id = 1").get() as { active: number }).active, 0);
    } finally {
      db.close();
    }
  });

  test("reads only the requested range, both ends included", async () => {
    const history = [planCreated(109, 1), planCreated(110, 2), planCreated(140, 3), planCreated(141, 4)];
    const db = await indexed([]);
    try {
      await new Indexer(db, rpcOver(history), network).backfillRange(110, 140);
      const ids = db.prepare("SELECT id FROM plans ORDER BY id").all().map((row) => row.id);
      assert.deepEqual(ids, [2, 3]);
    } finally {
      db.close();
    }
  });

  test("recovered events do not notify webhook listeners", async () => {
    const db = await indexed([]);
    try {
      const ix = new Indexer(db, rpcOver([planCreated(110, 1), subscribed(111, 7, 1)]), network);
      let notified = 0;
      ix.events.on("applied", () => { notified += 1; });
      assert.equal((await ix.backfillRange(110, 111)).recovered, 2);
      assert.equal(notified, 0);
    } finally {
      db.close();
    }
  });

  test("an event outside the contract spec is counted, not projected", async () => {
    const bad = raw("plan_created", 110, [address(MERCHANT), u64(1)], nativeToScVal({}));
    const db = await indexed([]);
    try {
      const result = await new Indexer(db, rpcOver([bad]), network).backfillRange(110, 110);
      assert.equal(result.mismatched, 1);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM plans").get()?.n, 0);
    } finally {
      db.close();
    }
  });

  test("refuses invalid ranges and ledgers that are not indexed yet", async () => {
    const db = await indexed([]);
    const empty = openDatabase(":memory:");
    try {
      const ix = new Indexer(db, rpcOver([]), network);
      await assert.rejects(ix.backfillRange(120, 110), /invalid ledger range/);
      await assert.rejects(ix.backfillRange(0, 110), /invalid ledger range/);
      await assert.rejects(ix.backfillRange(110, 200), /has not been indexed yet/);
      await assert.rejects(
        new Indexer(empty, rpcOver([]), network).backfillRange(1, 2),
        /has not been indexed yet/,
      );
    } finally {
      db.close();
      empty.close();
    }
  });

  test("a range past RPC retention needs the archive, and uses it only there", async () => {
    const db = await indexed([]);
    try {
      const recent = [planCreated(135, 2)];
      await assert.rejects(
        new Indexer(db, rpcOver(recent, 130), network).backfillRange(110, 140),
        /only serves ledgers from 130; configure ARCHIVE_URL/,
      );
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM events").get()?.n, 0, "nothing was written");

      // The archive ignores filters, so it also returns a foreign contract's event.
      const archive = source([planCreated(111, 9, FOREIGN), planCreated(112, 1)]);
      const ix = new Indexer(db, rpcOver(recent, 130), network, undefined, archive);
      assert.equal((await ix.backfillRange(110, 140)).recovered, 2);
      const ids = db.prepare("SELECT id FROM plans ORDER BY id").all().map((row) => row.id);
      assert.deepEqual(ids, [1, 2]);
    } finally {
      db.close();
    }
  });

  test("a failed fetch keeps finished windows, and a rerun completes the range", async () => {
    const history = [planCreated(110, 1), planCreated(135, 2)];
    const db = await indexed([]);
    try {
      const good = source(history);
      const flaky = {
        ...(rpcOver(history) as object),
        getEvents: async (request: rpc.Api.GetEventsRequest) => {
          if (((request as { startLedger?: number }).startLedger ?? 0) >= 130) throw new Error("rpc down");
          return good.getEvents(request);
        },
      } as never;
      await assert.rejects(new Indexer(db, flaky, network).backfillRange(110, 140), /rpc down/);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM plans").get()?.n, 1);
      await new Indexer(db, rpcOver(history), network).backfillRange(110, 140);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM plans").get()?.n, 2);
    } finally {
      db.close();
    }
  });
});

test("HttpArchive parses the XDR in an archive's JSON answer", async () => {
  const event = planCreated(110, 1);
  const queries: string[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://archive");
    queries.push(url.search);
    const events = url.searchParams.has("cursor")
      ? []
      : [{ ...event, topic: event.topic.map((t) => t.toXDR("base64")), value: event.value.toXDR("base64") }];
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ events, cursor: "next", latestLedger: 200 }));
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const db = await indexed([]);
  try {
    const archive = new HttpArchive(`http://127.0.0.1:${(server.address() as AddressInfo).port}/events`);
    const ix = new Indexer(db, rpcOver([], 150), network, undefined, archive);
    assert.equal((await ix.backfillRange(110, 110)).recovered, 1);
    assert.equal(db.prepare("SELECT name FROM plans WHERE id = 1").get()?.name, "Plan 1");
    assert.ok(queries[1]?.includes("cursor=next"));
    assert.ok(!queries[1]?.includes("startLedger"), "a cursor request carries no start ledger");
  } finally {
    db.close();
    server.close();
  }
});
