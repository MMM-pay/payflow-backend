import assert from "node:assert/strict";
import { test, describe, before, after } from "node:test";
import type { Server } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { Account, Keypair, nativeToScVal, rpc, type Transaction } from "@stellar/stellar-sdk";
import { openDatabase } from "../src/lib/db.ts";
import { asStorage } from "../src/lib/store/index.ts";
import { createApp } from "../src/app.ts";
import { Indexer } from "../src/indexer.ts";
import { Keeper, type KeeperRpc } from "../src/keeper.ts";
import { metrics, MetricsRegistry, publishBuildInfo, publishBusinessMetrics, publishIndexerMetrics, DEFAULT_MAX_SERIES } from "../src/lib/metrics.ts";
import type { Config, NetworkConfig } from "../src/config.ts";

/**
 * Prometheus metrics.
 *
 * The endpoint is opt-in, and the numbers it publishes are the ones an
 * operator alerts on: how far the indexer has got, how far behind it is, and
 * whether the keeper is settling anything.
 */

const MERCHANT = "GB343X4K4TIYARSAAQZ55RIZY2YLFNOQCM3LNQSRBV56TMVGIF55WCOH";
const TOKEN = "CDQ5EJTVXXX2CBMHWP3BGGUDHSK6D4I25IF5XXH3QGL2TNTBMJUOFKDB";
/** A second merchant. Addresses are stored as text and never validated here. */
const SECOND_MERCHANT = "G" + "2".repeat(55);
const SUBSCRIBER = "GAIJKXL3Q45ZR32QRDVPUDD4DPLT5GYCHJFESQPHHWJRYX4YZCG25JJR";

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

const db = openDatabase(":memory:");

/** A plan_created event, as the RPC hands it over. */
function rawPlanEvent(ledger: number): rpc.Api.EventResponse {
  return {
    ledger,
    txHash: `tx-${ledger}`,
    topic: [
      nativeToScVal("plan_created", { type: "symbol" }),
      nativeToScVal(MERCHANT, { type: "address" }),
      nativeToScVal(1n, { type: "u64" }),
    ],
    value: nativeToScVal(
      { token: TOKEN, amount: 10n, period: 60n, name: "p1" },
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

/** A node with one event in it, so a pass has something to apply. */
function fakeRpc(latest: number, oldest: number, events: rpc.Api.EventResponse[]) {
  return {
    getLatestLedger: async () => ({ sequence: latest }) as never,
    getHealth: async () => ({ oldestLedger: oldest, latestLedger: latest }) as never,
    getEvents: async (req: Record<string, unknown>) => {
      const start = (req.startLedger as number | undefined) ?? 0;
      const end = (req.endLedger as number | undefined) ?? Number.MAX_SAFE_INTEGER;
      const page = events.filter((event) => event.ledger >= start && event.ledger < end);
      // No cursor: one page is the whole window.
      return { events: page } as never;
    },
  } as never;
}

describe("the metrics registry", () => {
  test("renders counters and gauges in the Prometheus text format", () => {
    const registry = new MetricsRegistry();
    registry.set("indexer_cursor", 1_000, { network: "testnet" });
    registry.increment("events_applied", 3, { network: "testnet" });

    const text = registry.render();
    assert.match(text, /^# HELP payflow_indexer_cursor /m);
    assert.match(text, /^# TYPE payflow_indexer_cursor gauge$/m);
    assert.match(text, /^payflow_indexer_cursor\{network="testnet"\} 1000$/m);
    assert.match(text, /^# TYPE payflow_events_applied_total counter$/m);
    assert.match(text, /^payflow_events_applied_total\{network="testnet"\} 3$/m);
  });

  test("a counter only goes up", () => {
    const registry = new MetricsRegistry();
    registry.increment("charges_settled");
    registry.increment("charges_settled", 2);
    registry.increment("charges_settled", -5);
    assert.equal(registry.value("charges_settled"), 3);
  });

  test("a gauge takes the value it is given", () => {
    const registry = new MetricsRegistry();
    registry.set("indexer_lag", 10);
    registry.set("indexer_lag", 4);
    assert.equal(registry.value("indexer_lag"), 4);
  });

  test("samples with different labels are counted apart", () => {
    const registry = new MetricsRegistry();
    registry.set("indexer_cursor", 1, { network: "testnet" });
    registry.set("indexer_cursor", 2, { network: "mainnet" });
    assert.equal(registry.value("indexer_cursor", { network: "testnet" }), 1);
    assert.equal(registry.value("indexer_cursor", { network: "mainnet" }), 2);
  });

  test("an unknown metric is ignored rather than throwing", () => {
    const registry = new MetricsRegistry();
    registry.increment("nope");
    registry.set("nope", 1);
    assert.equal(registry.value("nope"), undefined);
    assert.equal(registry.render().includes("nope"), false);
  });
});

describe("GET /metrics", () => {
  let server: Server;
  let base = "";

  before(async () => {
    const app = createApp(
      [
        {
          config: testnet,
          db,
          indexer: { cursor: 1_000, latest: 1_010, lastRunAt: null, lastError: null },
        },
      ],
      { ...config, METRICS_ENABLED: true } as Config,
    );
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
  });

  test("is not served unless it is enabled", async () => {
    const app = createApp(db, config);
    const local = await new Promise<Server>((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });
    try {
      const addr = local.address();
      const url = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
      const res = await fetch(`${url}/metrics`);
      assert.equal(res.status, 404);
    } finally {
      local.close();
    }
  });

  test("serves the Prometheus text format", async () => {
    const res = await fetch(`${base}/metrics`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/plain/);
    const body = await res.text();
    assert.match(body, /# HELP payflow_indexer_cursor/);
    assert.match(body, /# TYPE payflow_indexer_cursor gauge/);
  });

  test("publishes the gauges and counters the operator alerts on", async () => {
    const body = await (await fetch(`${base}/metrics`)).text();
    for (const name of [
      "payflow_indexer_cursor",
      "payflow_indexer_latest_ledger",
      "payflow_indexer_lag",
      "payflow_indexer_rpc_failovers_total",
      "payflow_active_mandates",
      "payflow_active_merchants",
      "payflow_mrr",
      "payflow_events_applied_total",
      "payflow_charges_attempted_total",
      "payflow_charges_settled_total",
      "payflow_charges_failed_total",
      "payflow_keeper_passes_total",
      "payflow_keeper_preflight_skips_total",
    ]) {
      assert.ok(body.includes(name), `${name} is published`);
    }
  });

  test("the business gauges are refreshed from the projection before the render", async () => {
    const body = await (await fetch(`${base}/metrics`)).text();
    // This network's database holds no mandates, and the scrape still
    // carries a sample per gauge — not just the family's HELP line.
    assert.match(body, /payflow_active_mandates\{network="testnet"\} 0/);
    assert.match(body, /payflow_active_merchants\{network="testnet"\} 0/);
    assert.match(body, /payflow_mrr\{network="testnet"\} 0/);
  });

  test("the gauges carry the indexer's own numbers", async () => {
    const body = await (await fetch(`${base}/metrics`)).text();
    assert.match(body, /payflow_indexer_cursor\{network="testnet"\} 1000/);
    assert.match(body, /payflow_indexer_latest_ledger\{network="testnet"\} 1010/);
    assert.match(body, /payflow_indexer_lag\{network="testnet"\} 10/);
  });
});

describe("the indexer lag metric (#239)", () => {
  const labels = { network: "testnet" };
  const LAG = /^payflow_indexer_lag\{network="testnet"\} (\d+)$/m;
  const SEEN = /^payflow_indexer_latest_ledger_timestamp_seconds\{network="testnet"\} (\d+)$/m;

  /** Scrape an app built around `indexer`, with the registry empty at the start. */
  async function withApp(
    indexer: Indexer,
    overrides: Partial<Config>,
    run: (scrape: (init?: RequestInit) => Promise<{ status: number; body: string }>) => Promise<void>,
  ): Promise<void> {
    metrics.reset();
    const own = openDatabase(":memory:");
    const app = createApp([{ config: testnet, db: own, indexer: indexer.status }], {
      ...config,
      METRICS_ENABLED: true,
      ...overrides,
    } as Config);
    const local = await new Promise<Server>((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });
    const addr = local.address();
    const url = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}/metrics`;
    try {
      await run(async (init) => {
        const res = await fetch(url, init);
        return { status: res.status, body: await res.text() };
      });
    } finally {
      local.close();
      own.close();
      metrics.reset();
    }
  }

  const unreachable = {
    getLatestLedger: async () => {
      throw new Error("rpc unavailable");
    },
  } as never;

  test("an indexer that has not run exports no lag rather than a lag of zero", async () => {
    const indexer = new Indexer(openDatabase(":memory:"), unreachable, testnet);
    await withApp(indexer, {}, async (scrape) => {
      const { status, body } = await scrape();
      assert.equal(status, 200);
      assert.doesNotMatch(body, LAG);
      assert.doesNotMatch(body, SEEN);
    });
  });

  test("an RPC that never answered leaves the lag absent and the head timestamp at zero", async () => {
    const indexer = new Indexer(openDatabase(":memory:"), unreachable, testnet);
    await withApp(indexer, {}, async (scrape) => {
      await assert.rejects(indexer.tick(), /rpc unavailable/);
      const { body } = await scrape();
      assert.doesNotMatch(body, LAG);
      assert.equal(SEEN.exec(body)?.[1], "0");
    });
  });

  test("an RPC that stops answering freezes the head timestamp along with the lag", async () => {
    let down = false;
    const node = fakeRpc(100, 1, []) as { getLatestLedger: () => Promise<never> };
    const answer = node.getLatestLedger;
    node.getLatestLedger = async () => {
      if (down) throw new Error("rpc unavailable");
      return answer();
    };
    const indexer = new Indexer(openDatabase(":memory:"), node as never, testnet);
    await withApp(indexer, {}, async (scrape) => {
      const before = Math.floor(Date.now() / 1000);
      await indexer.tick();
      const seen = Number(SEEN.exec((await scrape()).body)?.[1]);
      assert.ok(seen >= before && seen <= Date.now() / 1000, `${seen} is the time of the pass`);

      down = true;
      indexer.status.latestSeenAt = 1_000;
      await assert.rejects(indexer.tick(), /rpc unavailable/);
      const { body } = await scrape();
      assert.equal(LAG.exec(body)?.[1], "0");
      assert.equal(SEEN.exec(body)?.[1], "1000");
    });
  });

  test("a paused indexer does not refresh the head timestamp", async () => {
    const indexer = new Indexer(openDatabase(":memory:"), fakeRpc(100, 1, []), testnet);
    await withApp(indexer, {}, async (scrape) => {
      await indexer.tick();
      indexer.status.latestSeenAt = 1_000;
      indexer.pause();
      await indexer.tick();
      assert.equal(SEEN.exec((await scrape()).body)?.[1], "1000");
      indexer.resume();
      await indexer.tick();
      assert.ok(Number(SEEN.exec((await scrape()).body)?.[1]) > 1_000);
    });
  });

  test("a scrape during the first pass after a restart measures from the stored cursor", async () => {
    const own = openDatabase(":memory:");
    own.prepare("INSERT OR REPLACE INTO cursor (id, last_ledger) VALUES (1, 900)").run();
    const node = fakeRpc(1_000, 1, []) as { getEvents: () => Promise<never> };
    let during: string | undefined;
    let scrapeNow: () => Promise<{ body: string }>;
    node.getEvents = async () => {
      during ??= (await scrapeNow()).body;
      return { events: [] } as never;
    };
    const indexer = new Indexer(own, node as never, testnet);
    await withApp(indexer, {}, async (scrape) => {
      scrapeNow = scrape;
      await indexer.tick();
      assert.equal(LAG.exec(during ?? "")?.[1], "100");
      assert.equal(LAG.exec((await scrape()).body)?.[1], "0");
    });
  });

  test("a failed event fetch still reports the lag it leaves behind", async () => {
    const node = fakeRpc(1_000, 1, []) as { getEvents: () => Promise<never> };
    node.getEvents = async () => {
      throw new Error("getEvents failed");
    };
    const indexer = new Indexer(openDatabase(":memory:"), node as never, testnet);
    await withApp(indexer, {}, async (scrape) => {
      await assert.rejects(indexer.tick(), /getEvents failed/);
      assert.equal(LAG.exec((await scrape()).body)?.[1], "999");
    });
  });

  test("the lag is never negative when the RPC reports an older head", () => {
    metrics.reset();
    publishIndexerMetrics({ cursor: 120, latest: 100 }, "testnet");
    assert.equal(metrics.value("indexer_lag", labels), 0);
    metrics.reset();
  });

  test("the scrape needs no credentials, and credentials do not reveal it while disabled", async () => {
    const indexer = new Indexer(openDatabase(":memory:"), unreachable, testnet);
    const token = "t".repeat(32);
    const init = { headers: { authorization: `Bearer ${token}` } };
    await withApp(indexer, { ADMIN_TOKEN: token }, async (scrape) => {
      assert.equal((await scrape()).status, 200);
      assert.equal((await scrape({ headers: { authorization: "Bearer wrong" } })).status, 200);
    });
    await withApp(indexer, { ADMIN_TOKEN: token, METRICS_ENABLED: false }, async (scrape) => {
      const { status, body } = await scrape(init);
      assert.equal(status, 404);
      assert.doesNotMatch(body, /payflow_indexer/);
    });
  });
});

describe("the metrics the loops publish", () => {
  test("an indexer pass publishes the cursor, the latest ledger and the lag", async () => {
    metrics.reset();
    const indexer = new Indexer(db, fakeRpc(20_000, 1, [rawPlanEvent(10)]), testnet);
    await indexer.tick();

    assert.equal(metrics.value("indexer_cursor", { network: "testnet" }), 8_001);
    assert.equal(metrics.value("indexer_latest_ledger", { network: "testnet" }), 20_000);
    assert.equal(metrics.value("indexer_lag", { network: "testnet" }), 11_999);
    assert.equal(metrics.value("events_applied", { network: "testnet" }), 1);
    metrics.reset();
  });

  test("a keeper pass increments charges_attempted, charges_settled and charges_failed", async () => {
    metrics.reset();
    const keeperDb = openDatabase(":memory:");
    const keeperKey = Keypair.random();
    const contract = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
    for (const id of [1, 2]) {
      keeperDb
        .prepare(
          `INSERT INTO mandates (id, subscriber, merchant, plan_id, amount, period, next_charge, status, ledger)
           VALUES (?, ?, ?, 1, '10', 60, ?, 'Active', 1)`,
        )
        .run(id, SUBSCRIBER, MERCHANT, 999 + id);
    }
    let sends = 0;
    const keeperRpc: KeeperRpc = {
      getFeeStats: async () => ({ sorobanInclusionFee: { p90: "1000" } }) as never,
      getAccount: async (address: string) => new Account(address, "1") as never,
      prepareTransaction: async (tx) => tx as Transaction,
      sendTransaction: async (tx) => {
        sends += 1;
        if (sends === 2) {
          return { status: "ERROR", errorResult: "tx rejected" } as never;
        }
        const hash = Buffer.from((tx as Transaction).hash()).toString("hex");
        return { status: "PENDING", hash } as never;
      },
      getTransaction: async () =>
        ({ status: rpc.Api.GetTransactionStatus.SUCCESS }) as never,
    };
    const keeper = new Keeper(keeperDb, keeperRpc, {
      PLAN_REGISTRY_ID: contract,
      VAULT_ID: contract,
      SUBSCRIPTION_ID: contract,
      NETWORK_PASSPHRASE: "Test SDF Network ; September 2015",
      KEEPER_SECRET: keeperKey.secret(),
      KEEPER_FEE_PERCENTILE: "90",
      KEEPER_MAX_FEE: "100000",
      KEEPER_BATCH: false,
      KEEPER_BATCH_SIZE: 10,
      KEEPER_BACKOFF_JITTER: 0,
    } as unknown as Config);

    try {
      const results = await keeper.tick(10_000);
      assert.deepEqual(
        results.map((r) => r.status),
        ["settled", "failed"],
      );
      assert.equal(metrics.value("keeper_passes"), 1);
      assert.equal(metrics.value("charges_attempted"), 2);
      assert.equal(metrics.value("charges_settled"), 1);
      assert.equal(metrics.value("charges_failed"), 1);
      const rendered = metrics.render();
      assert.match(rendered, /^payflow_charges_attempted_total 2$/m);
      assert.match(rendered, /^payflow_charges_settled_total 1$/m);
      assert.match(rendered, /^payflow_charges_failed_total 1$/m);
    } finally {
      keeperDb.close();
      metrics.reset();
    }
  });

  test("a keeper dry run does not increment charge outcome counters", async () => {
    metrics.reset();
    const keeperDb = openDatabase(":memory:");
    const keeperKey = Keypair.random();
    const contract = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
    keeperDb
      .prepare(
        `INSERT INTO mandates (id, subscriber, merchant, plan_id, amount, period, next_charge, status, ledger)
         VALUES (1, ?, ?, 1, '10', 60, 1000, 'Active', 1)`,
      )
      .run(SUBSCRIBER, MERCHANT);
    const keeperRpc: KeeperRpc = {
      getFeeStats: async () => ({ sorobanInclusionFee: { p90: "1000" } }) as never,
      getAccount: async (address: string) => new Account(address, "1") as never,
      prepareTransaction: async (tx) => tx as Transaction,
      sendTransaction: async () => {
        throw new Error("sendTransaction must not run in dry-run mode");
      },
      getTransaction: async () =>
        ({ status: rpc.Api.GetTransactionStatus.SUCCESS }) as never,
    };
    const keeper = new Keeper(keeperDb, keeperRpc, {
      PLAN_REGISTRY_ID: contract,
      VAULT_ID: contract,
      SUBSCRIPTION_ID: contract,
      NETWORK_PASSPHRASE: "Test SDF Network ; September 2015",
      KEEPER_SECRET: keeperKey.secret(),
      KEEPER_FEE_PERCENTILE: "90",
      KEEPER_MAX_FEE: "100000",
      KEEPER_DRY_RUN: true,
      KEEPER_BATCH: false,
      KEEPER_BATCH_SIZE: 10,
      KEEPER_BACKOFF_JITTER: 0,
    } as unknown as Config);

    try {
      const results = await keeper.tick(10_000);
      assert.deepEqual(
        results.map((r) => r.status),
        ["simulated"],
      );
      assert.equal(metrics.value("keeper_passes"), undefined);
      assert.equal(metrics.value("charges_attempted"), undefined);
      assert.equal(metrics.value("charges_settled"), undefined);
      assert.equal(metrics.value("charges_failed"), undefined);
    } finally {
      keeperDb.close();
      metrics.reset();
    }
  });
});

/**
 * A projection with two merchants' mandates, written directly: these gauges
 * only read the `mandates` table, so the indexer's event writer is not in
 * the way of an exact expected value.
 *
 * Mandate 3's figure is deliberate: its MRR is 2^53 + 1, which a JavaScript
 * number cannot hold — a gauge that stored it as a number would publish a
 * rounded digit string.
 */
function seededBusinessDb(): DatabaseSync {
  const db = openDatabase(":memory:");
  insertMandate(db, 1, MERCHANT, "1000", 2_592_000, "Active"); // mrr 1000
  insertMandate(db, 2, MERCHANT, "2000", 1_296_000, "Active"); // mrr 4000
  insertMandate(db, 3, SECOND_MERCHANT, "9007199254740993", 2_592_000, "Active"); // mrr 2^53 + 1
  insertMandate(db, 4, SECOND_MERCHANT, "7777", 2_592_000, "Cancelled"); // neither active nor recurring
  insertMandate(db, 5, SECOND_MERCHANT, "500", 0, "Active"); // active, but billed with no period
  return db;
}

/** One mandate row: the gauges' only input. */
function insertMandate(
  db: DatabaseSync,
  id: number,
  merchant: string,
  amount: string,
  period: number,
  status: string,
): void {
  db.prepare(
    `INSERT INTO mandates
       (id, subscriber, merchant, plan_id, amount, period, next_charge,
        last_charge, charges_made, max_charges, fee_bps, status, ledger)
     VALUES (?, ?, ?, 1, ?, ?, 0, 0, 0, 0, 0, ?, 10)`,
  ).run(id, SUBSCRIBER, merchant, amount, period, status);
}

/** The seeded projection's MRR: 1000 + 4000 + (2^53 + 1). */
const SEEDED_MRR = "9007199254745993";

describe("the business gauges", () => {
  test("active mandates, active merchants and MRR are read from the projection", async () => {
    metrics.reset();
    await publishBusinessMetrics(asStorage(seededBusinessDb()), "testnet");
    assert.equal(metrics.value("active_mandates", { network: "testnet" }), 4);
    assert.equal(metrics.value("active_merchants", { network: "testnet" }), 2);
    assert.equal(metrics.value("mrr", { network: "testnet" }), SEEDED_MRR);
    metrics.reset();
  });

  test("MRR is an amount: the exact decimal string, never a JavaScript number", async () => {
    metrics.reset();
    await publishBusinessMetrics(asStorage(seededBusinessDb()), "testnet");
    const mrr = metrics.value("mrr", { network: "testnet" });
    assert.equal(typeof mrr, "string");
    assert.equal(mrr, SEEDED_MRR);
    // A number would round this figure: 2^53 + 1 is odd, so its nearest
    // double is 2 digits away and the published digits would be wrong.
    assert.notEqual(String(Number(mrr)), mrr);
    assert.match(
      metrics.render(),
      /^payflow_mrr\{network="testnet"\} 9007199254745993$/m,
    );
    metrics.reset();
  });

  test("cardinality stays bounded: no per-merchant labels, one sample per network", async () => {
    metrics.reset();
    const db = seededBusinessDb();
    await publishBusinessMetrics(asStorage(db), "testnet");
    // The business grows: ten more merchants, each with an active mandate.
    for (let i = 0; i < 10; i += 1) {
      insertMandate(db, 100 + i, `GM${i}`, "1000", 2_592_000, "Active");
    }
    await publishBusinessMetrics(asStorage(db), "testnet");
    await publishBusinessMetrics(asStorage(db), "mainnet");

    const rendered = metrics.render();
    const businessLines = rendered
      .split("\n")
      .filter((line) => /^payflow_(active_mandates|active_merchants|mrr)/.test(line));
    // Three metrics × two networks: growth adds no series, and a merchant's
    // address is never a label — it would multiply cardinality by merchants.
    assert.equal(businessLines.length, 6);
    for (const line of businessLines) {
      assert.match(line, /^\S+\{network="(testnet|mainnet)"\} \S+$/);
    }
    assert.ok(!rendered.includes(SECOND_MERCHANT));
    assert.equal(metrics.value("active_merchants", { network: "testnet" }), 12);
    metrics.reset();
  });

  test("a projection that cannot be read keeps the last gauges instead of throwing", async () => {
    metrics.reset();
    await publishBusinessMetrics(asStorage(seededBusinessDb()), "testnet");
    const closed = openDatabase(":memory:");
    closed.close();
    // The read fails (a closed, locked or corrupt database): the failure is
    // logged, the previously published values survive, and the next pass
    // retries — a business-metrics failure never takes the loop down.
    await publishBusinessMetrics(asStorage(closed), "testnet");
    assert.equal(metrics.value("active_mandates", { network: "testnet" }), 4);
    assert.equal(metrics.value("active_merchants", { network: "testnet" }), 2);
    assert.equal(metrics.value("mrr", { network: "testnet" }), SEEDED_MRR);
    metrics.reset();
  });

  test("an indexer pass refreshes the business gauges", async () => {
    metrics.reset();
    const db = openDatabase(":memory:");
    const indexer = new Indexer(db, fakeRpc(20_000, 1, [rawPlanEvent(10)]), testnet);
    // The constructor publishes the starting state: an empty projection.
    await indexer.ready;
    assert.equal(metrics.value("active_mandates", { network: "testnet" }), 0);
    assert.equal(metrics.value("active_merchants", { network: "testnet" }), 0);
    assert.equal(metrics.value("mrr", { network: "testnet" }), "0");

    insertMandate(db, 7, MERCHANT, "1000", 2_592_000, "Active");
    await indexer.tick();
    assert.equal(metrics.value("active_mandates", { network: "testnet" }), 1);
    assert.equal(metrics.value("active_merchants", { network: "testnet" }), 1);
    assert.equal(metrics.value("mrr", { network: "testnet" }), "1000");

    // A second pass replays nothing and accumulates nothing: the gauges are
    // re-read from the projection, so an idempotent pass leaves them as they
    // stand.
    await indexer.tick();
    assert.equal(metrics.value("active_mandates", { network: "testnet" }), 1);
    assert.equal(metrics.value("mrr", { network: "testnet" }), "1000");
    metrics.reset();
  });
});

describe("HTTP request metrics", () => {
  let server: Server;
  let base = "";

  before(async () => {
    metrics.reset();
    const app = createApp(
      [{ config: testnet, db }],
      { ...config, METRICS_ENABLED: true } as Config,
    );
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
    metrics.reset();
  });

  test("a successful request increments http_requests with method and 2xx class", async () => {
    metrics.reset();
    await fetch(`${base}/health`);
    assert.equal(metrics.value("http_requests", { method: "GET", status_class: "2xx" }), 1);
  });

  test("a 404 request increments http_requests with 4xx class", async () => {
    metrics.reset();
    await fetch(`${base}/no-such-route`);
    assert.equal(metrics.value("http_requests", { method: "GET", status_class: "4xx" }), 1);
    assert.equal(metrics.value("http_errors"), undefined);
  });

  test("http_requests and http_errors appear in the /metrics output", async () => {
    metrics.reset();
    await fetch(`${base}/health`);
    const body = await (await fetch(`${base}/metrics`)).text();
    assert.match(body, /# HELP payflow_http_requests_total/);
    assert.match(body, /# TYPE payflow_http_requests_total counter/);
    assert.match(body, /# HELP payflow_http_errors_total/);
    assert.match(body, /# TYPE payflow_http_errors_total counter/);
  });

  test("multiple requests accumulate per method and status class", async () => {
    metrics.reset();
    await Promise.all([
      fetch(`${base}/health`),
      fetch(`${base}/health`),
      fetch(`${base}/health`),
    ]);
    const twoxx = metrics.value("http_requests", { method: "GET", status_class: "2xx" }) as number;
    assert.ok(typeof twoxx === "number" && twoxx >= 3, `expected >= 3 GET 2xx, got ${twoxx}`);
  });
});

describe("the build-info gauge (issue #290)", () => {
  test("publishBuildInfo sets build_info to 1 with version, commit and node_version labels", () => {
    const registry = new MetricsRegistry();
    registry.set("build_info", 1, { version: "0.2.0", commit: "abc1234", node_version: "v22.5.0" });
    assert.equal(registry.value("build_info", { version: "0.2.0", commit: "abc1234", node_version: "v22.5.0" }), 1);
    const rendered = registry.render();
    assert.match(rendered, /payflow_build_info\{/);
    assert.match(rendered, /commit="abc1234"/);
    assert.match(rendered, /version="0\.2\.0"/);
    assert.match(rendered, /node_version="v22\.5\.0"/);
    assert.match(rendered, /\} 1$/m);
  });

  test("publishBuildInfo is idempotent: a second call does not add a second series", () => {
    metrics.reset();
    publishBuildInfo({ version: "0.1.0", commit: "aaa", nodeVersion: "v22.0.0" });
    publishBuildInfo({ version: "0.2.0", commit: "bbb", nodeVersion: "v22.5.0" });
    // maxSeries:1 means only the first call registers; the second is dropped.
    const rendered = metrics.render();
    const lines = rendered.split("\n").filter((l) => l.startsWith("payflow_build_info{"));
    assert.equal(lines.length, 1, "only one build_info series");
    metrics.reset();
  });

  test("the /metrics endpoint includes payflow_build_info", async () => {
    const app = createApp(
      [{ config: testnet, db }],
      { ...config, METRICS_ENABLED: true } as Config,
    );
    const local = await new Promise<Server>((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });
    try {
      const addr = local.address();
      const url = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
      const body = await (await fetch(`${url}/metrics`)).text();
      assert.match(body, /# HELP payflow_build_info/);
      assert.match(body, /# TYPE payflow_build_info gauge/);
      assert.match(body, /payflow_build_info\{/);
    } finally {
      local.close();
    }
  });
});

describe("cardinality cap (issue #291)", () => {
  test("DEFAULT_MAX_SERIES is a positive integer", () => {
    assert.ok(typeof DEFAULT_MAX_SERIES === "number" && DEFAULT_MAX_SERIES > 0);
  });

  test("a metric accepts up to its maxSeries cap and silently drops additional series", () => {
    const registry = new MetricsRegistry([
      { key: "my_counter", name: "my_counter_total", help: "test", type: "counter", maxSeries: 3 },
    ]);
    registry.increment("my_counter", 1, { id: "1" });
    registry.increment("my_counter", 1, { id: "2" });
    registry.increment("my_counter", 1, { id: "3" });
    // This one is over the cap and must be dropped.
    registry.increment("my_counter", 1, { id: "4" });

    assert.equal(registry.value("my_counter", { id: "1" }), 1);
    assert.equal(registry.value("my_counter", { id: "2" }), 1);
    assert.equal(registry.value("my_counter", { id: "3" }), 1);
    assert.equal(registry.value("my_counter", { id: "4" }), undefined, "over-cap series must be absent");
    const rendered = registry.render();
    const dataLines = rendered.split("\n").filter((l) => l.startsWith("my_counter_total{"));
    assert.equal(dataLines.length, 3, "exactly cap many series in the render");
  });

  test("incrementing an existing series always works, even after the cap is reached", () => {
    const registry = new MetricsRegistry([
      { key: "c", name: "c_total", help: "test", type: "counter", maxSeries: 1 },
    ]);
    registry.increment("c", 1, { x: "a" });
    // Cap is now full.
    registry.increment("c", 1, { x: "b" }); // dropped
    // But the existing series must still accumulate.
    registry.increment("c", 5, { x: "a" });
    assert.equal(registry.value("c", { x: "a" }), 6);
    assert.equal(registry.value("c", { x: "b" }), undefined);
  });

  test("set respects the cardinality cap", () => {
    const registry = new MetricsRegistry([
      { key: "g", name: "g", help: "test", type: "gauge", maxSeries: 2 },
    ]);
    registry.set("g", 1, { n: "a" });
    registry.set("g", 2, { n: "b" });
    registry.set("g", 3, { n: "c" }); // dropped
    assert.equal(registry.value("g", { n: "a" }), 1);
    assert.equal(registry.value("g", { n: "b" }), 2);
    assert.equal(registry.value("g", { n: "c" }), undefined);
  });

  test("reset clears the series count so the metric accepts new series again", () => {
    const registry = new MetricsRegistry([
      { key: "c2", name: "c2_total", help: "test", type: "counter", maxSeries: 1 },
    ]);
    registry.increment("c2", 1, { x: "a" });
    registry.increment("c2", 1, { x: "b" }); // dropped
    assert.equal(registry.value("c2", { x: "b" }), undefined);
    registry.reset();
    registry.increment("c2", 7, { x: "b" });
    assert.equal(registry.value("c2", { x: "b" }), 7, "after reset the cap slot is free again");
  });
});
