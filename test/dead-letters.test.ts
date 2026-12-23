import assert from "node:assert/strict";
import { test, describe } from "node:test";
import type { Server } from "node:http";
import { nativeToScVal, rpc } from "@stellar/stellar-sdk";
import { openDatabase, writeCursor } from "../src/lib/db.ts";
import { Indexer, type IndexerRpc } from "../src/indexer.ts";
import { createApp } from "../src/app.ts";
import type { Config, NetworkConfig } from "../src/config.ts";
import type { DecodedEvent } from "../src/lib/stellar.ts";
import type { DeadLetterPage, HealthResponse } from "../src/routes/types.ts";
import { PayflowClient } from "../src/client/index.ts";

const MERCHANT = "GB343X4K4TIYARSAAQZ55RIZY2YLFNOQCM3LNQSRBV56TMVGIF55WCOH";
const SUBSCRIBER = "GAIJKXL3Q45ZR32QRDVPUDD4DPLT5GYCHJFESQPHHWJRYX4YZCG25JJR";
const CONTRACT = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

function net(overrides: Partial<NetworkConfig> = {}): NetworkConfig {
  return {
    name: "testnet",
    rpcUrl: "https://rpc.invalid",
    networkPassphrase: "Test SDF Network ; September 2015",
    planRegistryId: CONTRACT,
    vaultId: CONTRACT,
    subscriptionId: CONTRACT,
    startLedger: 0,
    databasePath: ":memory:",
    ...overrides,
  };
}

interface FakeChain {
  latest: number;
  oldest: number;
  events: rpc.Api.EventResponse[];
  calls: Array<Record<string, unknown>>;
}

function fakeRpc(chain: FakeChain): IndexerRpc {
  return {
    async getLatestLedger() {
      return { sequence: chain.latest, closeTime: "1700000000" };
    },
    async getHealth() {
      return { oldestLedger: chain.oldest, latestLedger: chain.latest };
    },
    async getEvents(request: Record<string, unknown>) {
      chain.calls.push(request);
      if (request.cursor !== undefined) {
        return { events: [], cursor: undefined } as unknown as rpc.Api.GetEventsResponse;
      }
      const start = Number(request.startLedger ?? 0);
      const end = Number(request.endLedger ?? chain.latest);
      const page = chain.events
        .filter((event) => event.ledger >= start && event.ledger < end)
        .sort((a, b) => a.ledger - b.ledger);
      return { events: page, cursor: undefined } as unknown as rpc.Api.GetEventsResponse;
    },
  } as unknown as IndexerRpc;
}

function rawPlan(ledger: number, planId: number): rpc.Api.EventResponse {
  return {
    id: `${ledger}-plan-${planId}`,
    ledger,
    txHash: `tx-plan-${planId}`,
    contractId: CONTRACT,
    ledgerClosedAt: "2024-01-01T00:00:00Z",
    topic: [
      nativeToScVal("plan_created", { type: "symbol" }),
      nativeToScVal(MERCHANT, { type: "address" }),
      nativeToScVal(planId, { type: "u64" }),
    ],
    value: nativeToScVal({ token: CONTRACT, amount: 10n, period: 60n, name: `p${planId}` }, {
      type: {
        token: ["symbol", "address"],
        amount: ["symbol", "i128"],
        period: ["symbol", "u64"],
        name: ["symbol", "string"],
      },
    }),
  } as unknown as rpc.Api.EventResponse;
}

function rawCharged(ledger: number, mandateId: number): rpc.Api.EventResponse {
  return {
    id: `${ledger}-charged-${mandateId}`,
    ledger,
    txHash: `tx-charged-${mandateId}`,
    contractId: CONTRACT,
    ledgerClosedAt: "2024-01-01T00:00:00Z",
    topic: [
      nativeToScVal("charged", { type: "symbol" }),
      nativeToScVal(mandateId, { type: "u64" }),
      nativeToScVal(SUBSCRIBER, { type: "address" }),
      nativeToScVal(MERCHANT, { type: "address" }),
    ],
    value: nativeToScVal(
      { amount: 90n, fee: 10n, charges_made: 1n, next_charge: 1_700_000_060n },
      {
        type: {
          amount: ["symbol", "i128"],
          fee: ["symbol", "i128"],
          charges_made: ["symbol", "u32"],
          next_charge: ["symbol", "u64"],
        },
      },
    ),
  } as unknown as rpc.Api.EventResponse;
}

describe("dead-lettered projection events (#238)", () => {
  test("an event whose projection throws is dead-lettered and the pass still completes", async () => {
    const db = openDatabase(":memory:");
    const chain: FakeChain = {
      latest: 14,
      oldest: 1,
      events: [rawPlan(10, 1), rawCharged(11, 77), rawPlan(12, 2)],
      calls: [],
    };
    const ix = new Indexer(db, fakeRpc(chain), net({ startLedger: 10 }));
    const original = ix.apply.bind(ix);
    ix.apply = async (event: DecodedEvent, storage, notifications) => {
      if (event.name === "charged") throw new Error("projection exploded");
      return original(event, storage, notifications);
    };

    const result = await ix.tick();
    assert.equal(result.cursor, 14, "the cursor advances past the bad event");
    assert.equal(result.applied, 2, "the healthy events in the same pass still apply");
    assert.equal(ix.status.deadLetteredEvents, 1);
    assert.deepEqual(
      (db.prepare("SELECT id FROM plans ORDER BY id").all() as { id: number }[]).map((row) => row.id),
      [1, 2],
    );

    const dead = db.prepare("SELECT * FROM dead_letter_events").all() as Record<string, unknown>[];
    assert.equal(dead.length, 1);
    assert.equal(dead[0]!.event_id, "11-charged-77");
    assert.equal(dead[0]!.ledger, 11);
    assert.equal(dead[0]!.tx_hash, "tx-charged-77");
    assert.equal(dead[0]!.name, "charged");
    assert.equal(dead[0]!.error, "projection exploded");
    assert.equal(dead[0]!.attempts, 1);
    assert.equal(typeof dead[0]!.failed_at, "number");
    assert.deepEqual(JSON.parse(dead[0]!.topics as string).length, 4);
    assert.ok(typeof dead[0]!.data === "string" && (dead[0]!.data as string).length > 0);

    const projected = db
      .prepare("SELECT projected FROM events WHERE event_id = ?")
      .get("11-charged-77") as { projected: number };
    assert.equal(projected.projected, 1, "the failed event is not replayed forever");
    db.close();
  });

  test("replaying the same failing event updates the dead letter instead of duplicating it", async () => {
    const db = openDatabase(":memory:");
    const chain: FakeChain = {
      latest: 12,
      oldest: 1,
      events: [rawCharged(11, 77)],
      calls: [],
    };
    const ix = new Indexer(db, fakeRpc(chain), net({ startLedger: 10 }));
    ix.apply = async () => {
      throw new Error("still broken");
    };
    await ix.tick();
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM dead_letter_events").get() as { n: number }).n, 1);

    db.prepare("UPDATE events SET projected = 0").run();
    writeCursor(db, 10);
    await ix.tick();
    const rows = db.prepare("SELECT attempts, error FROM dead_letter_events").all() as {
      attempts: number;
      error: string;
    }[];
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.attempts, 2);
    assert.equal(rows[0]!.error, "still broken");
    assert.equal(ix.status.deadLetteredEvents, 2);
    db.close();
  });

  test("GET /api/dead-letters pages through the table and validates parameters", async () => {
    const db = openDatabase(":memory:");
    const chain: FakeChain = {
      latest: 15,
      oldest: 1,
      events: [rawCharged(11, 1), rawCharged(12, 2), rawCharged(13, 3)],
      calls: [],
    };
    const ix = new Indexer(db, fakeRpc(chain), net({ startLedger: 10 }));
    ix.apply = async () => {
      throw new Error("boom");
    };
    await ix.tick();
    assert.equal(ix.status.deadLetteredEvents, 3);

    const status = {
      cursor: 15,
      latest: 15,
      lastRunAt: null,
      lastError: null,
      deadLetteredEvents: 3,
    };
    const app = createApp(
      [{ config: net(), db, indexer: status }],
      { CORS_ORIGIN: "*" } as unknown as Config,
    );
    const server: Server = await new Promise((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });
    try {
      const addr = server.address();
      const base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
      const first = await fetch(`${base}/api/v1/dead-letters?limit=2`);
      assert.equal(first.status, 200);
      const page = (await first.json()) as DeadLetterPage;
      assert.equal(page.deadLetters.length, 2);
      assert.ok(page.nextCursor);
      assert.equal(page.deadLetters[0]!.name, "charged");
      assert.equal(typeof page.deadLetters[0]!.error, "string");

      const next = await fetch(
        `${base}/api/v1/dead-letters?limit=2&cursor=${encodeURIComponent(page.nextCursor!)}`,
      );
      const second = (await next.json()) as DeadLetterPage;
      assert.equal(next.status, 200);
      assert.equal(second.deadLetters.length, 1);
      assert.equal(second.nextCursor, null);

      const badCursor = await fetch(`${base}/api/v1/dead-letters?cursor=not-a-cursor`);
      assert.equal(badCursor.status, 400);
      assert.equal(
        ((await badCursor.json()) as { error: { code: string } }).error.code,
        "invalid_request",
      );

      const badLimit = await fetch(`${base}/api/v1/dead-letters?limit=0`);
      assert.equal(badLimit.status, 400);

      const health = (await (await fetch(`${base}/health`)).json()) as HealthResponse;
      assert.equal(health.indexer?.deadLetteredEvents, 3);

      const client = new PayflowClient({ baseUrl: base });
      const viaClient = await client.deadLetters({ limit: 1 });
      assert.equal(viaClient.deadLetters.length, 1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
    }
  });
});
