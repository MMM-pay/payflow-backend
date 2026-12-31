import assert from "node:assert/strict";
import { test, describe } from "node:test";
import { nativeToScVal, rpc } from "@stellar/stellar-sdk";
import { openDatabase, readCursor, writeCursor } from "../src/lib/db.ts";
import { Indexer, type IndexerRpc } from "../src/indexer.ts";
import type { NetworkConfig } from "../src/config.ts";

const MERCHANT = "GB343X4K4TIYARSAAQZ55RIZY2YLFNOQCM3LNQSRBV56TMVGIF55WCOH";
const CONTRACT = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

function net(overrides: Partial<NetworkConfig> = {}): NetworkConfig {
  return {
    name: "testnet",
    rpcUrl: "https://rpc.invalid",
    networkPassphrase: "Test SDF Network ; September 2015",
    planRegistryId: CONTRACT,
    vaultId: CONTRACT,
    subscriptionId: CONTRACT,
    startLedger: 1,
    databasePath: ":memory:",
    ...overrides,
  };
}

function rawPlanEvent(ledger: number, planId: number): rpc.Api.EventResponse {
  return {
    ledger,
    txHash: `tx-plan-${planId}`,
    contractId: CONTRACT,
    topic: [
      nativeToScVal("plan_created", { type: "symbol" }),
      nativeToScVal(MERCHANT, { type: "address" }),
      nativeToScVal(planId, { type: "u64" }),
    ],
    value: nativeToScVal(
      { token: CONTRACT, amount: 10n, period: 60n, name: `p${planId}` },
      {
        type: {
          token: ["symbol", "address"],
          amount: ["symbol", "i128"],
          period: ["symbol", "u64"],
          name: ["symbol", "string"],
        },
      },
    ),
  } as unknown as rpc.Api.EventResponse;
}

interface FakeChain {
  latest: number;
  oldest: number;
  branch: string;
  hashes: Map<number, string>;
  events: rpc.Api.EventResponse[];
  failLedgers?: boolean;
  withLedgers: boolean;
}

function setBranch(chain: FakeChain, branch: string, from: number, to: number): void {
  chain.branch = branch;
  for (let ledger = from; ledger <= to; ledger += 1) {
    chain.hashes.set(ledger, `${branch}-${ledger}`);
  }
}

function chainFixture(options: { latest?: number; withLedgers?: boolean } = {}): FakeChain {
  const latest = options.latest ?? 6;
  const chain: FakeChain = {
    latest,
    oldest: 1,
    branch: "a",
    hashes: new Map(),
    events: [rawPlanEvent(3, 1)],
    withLedgers: options.withLedgers ?? true,
  };
  setBranch(chain, "a", 1, latest + 5);
  return chain;
}

/** A fake RPC node holding the chain's events and ledger hashes. */
function fakeRpc(chain: FakeChain): IndexerRpc {
  const base: IndexerRpc = {
    getLatestLedger: async () =>
      ({
        sequence: chain.latest,
        closeTime: "1700000000",
        id: chain.hashes.get(chain.latest),
      }) as never,
    getHealth: async () =>
      ({ oldestLedger: chain.oldest, latestLedger: chain.latest }) as never,
    getEvents: async (req: Record<string, unknown>) => {
      let pool: rpc.Api.EventResponse[];
      if (req.cursor !== undefined) {
        pool = chain.events.slice(Number(req.cursor));
      } else {
        const start = Number(req.startLedger ?? 0);
        const end = Number(req.endLedger ?? Infinity);
        pool = chain.events.filter((event) => event.ledger >= start && event.ledger < end);
      }
      const limit = Number(req.limit ?? 200);
      const page = pool.slice(0, limit);
      const last = page[page.length - 1];
      const offset = last ? chain.events.indexOf(last) + 1 : chain.events.length;
      return { events: page, cursor: String(offset), latestLedger: chain.latest } as never;
    },
  };
  if (!chain.withLedgers) return base;
  return {
    ...base,
    getLedgers: async (req: Record<string, unknown>) => {
      if (chain.failLedgers) throw new Error("getLedgers unavailable");
      const pagination = (req.pagination ?? {}) as { cursor?: string; limit?: number };
      const start = pagination.cursor !== undefined ? Number(pagination.cursor) : Number(req.startLedger);
      if (start < chain.oldest) {
        throw new Error(`startLedger ${start} is before oldest ledger ${chain.oldest}`);
      }
      const limit = Number(pagination.limit ?? 200);
      const ledgers: Array<{ sequence: number; hash: string }> = [];
      for (let sequence = start; sequence <= chain.latest && ledgers.length < limit; sequence += 1) {
        const hash = chain.hashes.get(sequence);
        if (hash !== undefined) ledgers.push({ sequence, hash });
      }
      const last = ledgers[ledgers.length - 1];
      return {
        ledgers,
        cursor: last ? String(last.sequence + 1) : String(start),
        latestLedger: chain.latest,
      } as never;
    },
  } as IndexerRpc;
}

function planIds(db: ReturnType<typeof openDatabase>): number[] {
  return (db.prepare("SELECT id FROM plans ORDER BY id").all() as { id: number }[]).map(
    (row) => row.id,
  );
}

describe("indexer ledger reorganisations (#236)", () => {
  test("records recent ledger hashes while indexing normally", async () => {
    const db = openDatabase(":memory:");
    const chain = chainFixture();
    const ix = new Indexer(db, fakeRpc(chain), net());

    const result = await ix.tick();

    assert.equal(result.cursor, 6);
    assert.deepEqual(planIds(db), [1]);
    const hashes = db
      .prepare("SELECT ledger, hash FROM ledger_hashes ORDER BY ledger")
      .all() as { ledger: number; hash: string }[];
    assert.ok(hashes.length >= 5, "recent indexed ledgers have recorded hashes");
    assert.equal(hashes.find((row) => row.ledger === 3)?.hash, "a-3");
    assert.equal(ix.status.reorgs, 0);
  });

  test("detects a changed ledger hash and reconciles the projection from the fork", async () => {
    const db = openDatabase(":memory:");
    const chain = chainFixture({ withLedgers: true });
    const ix = new Indexer(db, fakeRpc(chain), net());
    assert.equal((await ix.tick()).cursor, 6);
    assert.deepEqual(planIds(db), [1]);

    // A reorg at ledger 3 replaces the old plan with a different one on the
    // same ledger and changes every hash from the fork onward.
    setBranch(chain, "b", 3, chain.latest + 5);
    chain.events = [rawPlanEvent(3, 2)];

    const result = await ix.tick();

    assert.equal(result.cursor, 6, "the rewritten branch is indexed to the head");
    assert.deepEqual(planIds(db), [2], "orphaned plan is gone and the replacement is projected");
    assert.equal(ix.status.reorgs, 1);
    assert.equal(ix.status.lastReorgLedger, 2);
    const orphan = db
      .prepare("SELECT COUNT(*) AS n FROM events WHERE ledger > 2")
      .get() as { n: number };
    assert.equal(orphan.n, 1, "only the canonical branch's raw event remains above the fork");
  });

  test("detects a reorg when only the latest ledger hash is available", async () => {
    const db = openDatabase(":memory:");
    const chain = chainFixture({ latest: 5, withLedgers: false });
    const ix = new Indexer(db, fakeRpc(chain), net());
    assert.equal((await ix.tick()).cursor, 5);
    assert.deepEqual(planIds(db), [1]);

    setBranch(chain, "b", 3, chain.latest + 5);
    chain.events = [rawPlanEvent(3, 2)];

    const result = await ix.tick();

    assert.equal(result.cursor, 5);
    assert.deepEqual(planIds(db), [2]);
    assert.equal(ix.status.reorgs, 1, "the changed latest ledger id is enough to detect the reorg");
  });

  test("a chain head that moves backwards removes orphaned higher ledgers", async () => {
    const db = openDatabase(":memory:");
    const chain = chainFixture({ latest: 7, withLedgers: true });
    chain.events = [rawPlanEvent(3, 1), rawPlanEvent(6, 2)];
    const ix = new Indexer(db, fakeRpc(chain), net());
    assert.equal((await ix.tick()).cursor, 7);
    assert.deepEqual(planIds(db), [1, 2]);

    chain.latest = 5;
    chain.events = [rawPlanEvent(3, 1)];
    setBranch(chain, "b", 5, 7);

    await ix.tick();

    assert.deepEqual(planIds(db), [1], "the orphaned event above the new head is removed");
    assert.equal(ix.status.lastReorgLedger, 4);
    assert.equal(ix.status.reorgs, 1);
  });

  test("a failed getLedgers call does not break indexing", async () => {
    const db = openDatabase(":memory:");
    const chain = chainFixture({ latest: 6, withLedgers: true });
    const ix = new Indexer(db, fakeRpc(chain), net());
    await ix.tick();

    chain.failLedgers = true;
    chain.latest = 7;
    chain.events = [rawPlanEvent(3, 1), rawPlanEvent(6, 2)];
    setBranch(chain, "a", 7, 7);

    const result = await ix.tick();

    assert.equal(result.cursor, 7, "the pass still indexes new ledgers");
    assert.deepEqual(planIds(db), [1, 2]);
    assert.equal(ix.status.reorgs, 0);
  });

  test("reconciles from the start ledger when every stored hash diverges", async () => {
    const db = openDatabase(":memory:");
    const chain = chainFixture({ latest: 4, withLedgers: true });
    const ix = new Indexer(db, fakeRpc(chain), net());
    await ix.tick();
    assert.deepEqual(planIds(db), [1]);

    setBranch(chain, "b", 1, chain.latest + 5);
    chain.events = [rawPlanEvent(2, 3)];

    await ix.tick();

    assert.deepEqual(planIds(db), [3]);
    assert.equal(ix.status.reorgs, 1);
  });

  test("reads small pages and only the ledgers it has not stored yet", async () => {
    // A page carries each ledger's full metadata, so a 64-ledger page runs into
    // the RPC timeout on testnet and reorg detection never gets a hash.
    const db = openDatabase(":memory:");
    const chain = chainFixture({ latest: 50, withLedgers: true });
    const server = fakeRpc(chain);
    const getLedgers = server.getLedgers!.bind(server);
    let requested: number[] = [];
    server.getLedgers = (async (req: Record<string, unknown>) => {
      requested.push((req.pagination as { limit: number }).limit);
      return getLedgers(req as never);
    }) as never;
    const ix = new Indexer(db, server, net());

    await ix.tick();
    assert.ok(requested.length > 1 && Math.max(...requested) <= 10, String(requested));

    requested = [];
    chain.latest = 53;
    await ix.tick();
    const total = requested.reduce((sum, limit) => sum + limit, 0);
    assert.ok(total <= 5, `read ${total} ledgers for 3 new ones`);
    const { n } = db.prepare("SELECT COUNT(*) AS n FROM ledger_hashes").get() as { n: number };
    assert.ok(n >= 52, `${n} hashes stored`);
  });

  test("a saved cursor and hash rows survive a restart", async () => {
    const db = openDatabase(":memory:");
    const chain = chainFixture({ latest: 6, withLedgers: true });
    const first = new Indexer(db, fakeRpc(chain), net());
    await first.tick();
    writeCursor(db, 6);
    assert.equal(readCursor(db, 0), 6);

    setBranch(chain, "b", 4, chain.latest + 5);
    chain.events = [rawPlanEvent(3, 1), rawPlanEvent(4, 4)];
    const second = new Indexer(db, fakeRpc(chain), net());

    await second.tick();

    assert.deepEqual(planIds(db), [1, 4]);
    assert.equal(second.status.reorgs, 1);
  });
});
