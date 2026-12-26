import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, test } from "node:test";
import type { Server } from "node:http";
import express from "express";
import { Indexer } from "../src/indexer.ts";
import { getDailyActiveSubscribers } from "../src/lib/active-subscribers.ts";
import { eraseSubscriberData } from "../src/lib/queries.ts";
import type { DecodedEvent } from "../src/lib/stellar.ts";
import { PostgresStorage } from "../src/lib/store/postgres.ts";
import { SqliteStorage } from "../src/lib/store/sqlite.ts";
import type { Storage } from "../src/lib/store/types.ts";
import { merchantsRouter, MerchantSummaryCache } from "../src/routes/merchants.ts";
import type { DailyActiveSubscribers } from "../src/routes/types.ts";

/**
 * Daily active subscribers (#456). Every instant is a ledger close time, so
 * the series is the chain's own history, whenever the events were indexed.
 */

const MERCHANT = "GB343X4K4TIYARSAAQZ55RIZY2YLFNOQCM3LNQSRBV56TMVGIF55WCOH";
const OTHER_MERCHANT = "GDLXOW3J5FEFW4UZ7XBHX6EFHL7POV7S2NG5RZ7ULYCGLJWGPUBFQO4U";
const ANA = "GAIJKXL3Q45ZR32QRDVPUDD4DPLT5GYCHJFESQPHHWJRYX4YZCG25JJR";
const BEN = "G" + "B".repeat(55);
const CAT = "G" + "C".repeat(55);
const DAY = 86_400;

/** Unix seconds of a UTC instant. */
const at = (iso: string): number => Date.parse(iso) / 1000;

/** The ledger follows the clock, as it does on chain. */
const ev = (
  name: string,
  topics: unknown[],
  closeTime: number,
  data: Record<string, unknown> = {},
  txHash = `tx-${name}-${String(topics[0])}-${closeTime}`,
): DecodedEvent => ({
  name,
  contractId: "C",
  ledger: Math.floor(closeTime / 5),
  txHash,
  closeTime,
  topics,
  data,
});

const subscribe = (
  mandate: bigint,
  subscriber: string,
  closeTime: number,
  merchant = MERCHANT,
  txHash?: string,
): DecodedEvent =>
  ev(
    "subscribed",
    [mandate, subscriber, merchant],
    closeTime,
    {
      plan_id: 1n,
      amount: 10_000_000n,
      period: 2_592_000n,
      next_charge: BigInt(closeTime),
      max_charges: 0n,
      fee_bps: 100n,
    },
    txHash,
  );

const pause = (mandate: bigint, paused: boolean, closeTime: number, txHash?: string): DecodedEvent =>
  ev("pause_changed", [mandate, ANA], closeTime, { paused }, txHash);

const DATABASE_URL = process.env.DATABASE_URL;
const backends: { name: string; open(): Promise<Storage> }[] = [
  { name: "SQLite", open: async () => SqliteStorage.open(":memory:") },
];
if (DATABASE_URL) {
  backends.push({
    name: "PostgreSQL",
    open: () =>
      PostgresStorage.open(DATABASE_URL, `dau_${process.pid}_${randomBytes(4).toString("hex")}`),
  });
}

for (const backend of backends) {
  /** Index `events` in a fresh store and hand it over. */
  async function withEvents(events: DecodedEvent[], run: (db: Storage) => Promise<void>): Promise<void> {
    const db = await backend.open();
    try {
      const indexer = new Indexer(db, {} as never, {} as never);
      for (const event of events) assert.equal(await indexer.apply(event), "applied");
      await run(db);
    } finally {
      await db.close();
    }
  }

  /** The counts alone, for [from, to) of `MERCHANT`. */
  async function counts(db: Storage, from: string, to: string): Promise<number[]> {
    const days = await getDailyActiveSubscribers(db, MERCHANT, at(from), at(to));
    return days.map((day) => day.active_subscribers);
  }

  describe(`daily active subscribers (${backend.name})`, () => {
    test("every day of the range is reported, zeros included", async () => {
      await withEvents(
        [
          subscribe(1n, ANA, at("2025-01-02T12:00:00Z")),
          subscribe(2n, BEN, at("2025-01-03T23:59:59Z")),
          ev("cancelled", [1n, ANA], at("2025-01-04T08:00:00Z")),
        ],
        async (db) => {
          const days = await getDailyActiveSubscribers(
            db, MERCHANT, at("2025-01-01T00:00:00Z"), at("2025-01-06T00:00:00Z"),
          );
          assert.deepEqual(days, [
            { date: "2025-01-01", active_subscribers: 0 },
            { date: "2025-01-02", active_subscribers: 1 },
            { date: "2025-01-03", active_subscribers: 2 },
            { date: "2025-01-04", active_subscribers: 2 },
            { date: "2025-01-05", active_subscribers: 1 },
          ]);
        },
      );
    });

    test("a subscriber with several mandates counts once, and other merchants' not at all", async () => {
      await withEvents(
        [
          subscribe(1n, ANA, at("2025-01-01T01:00:00Z")),
          subscribe(2n, ANA, at("2025-01-01T02:00:00Z")),
          subscribe(3n, BEN, at("2025-01-01T03:00:00Z"), OTHER_MERCHANT),
          ev("cancelled", [1n, ANA], at("2025-01-02T01:00:00Z")),
        ],
        async (db) => {
          assert.deepEqual(await counts(db, "2025-01-01T00:00:00Z", "2025-01-04T00:00:00Z"), [1, 1, 1]);
        },
      );
    });

    test("whole paused days do not count; the days of the pause and the resume do", async () => {
      await withEvents(
        [
          subscribe(1n, ANA, at("2025-01-01T12:00:00Z")),
          pause(1n, true, at("2025-01-02T12:00:00Z")),
          pause(1n, false, at("2025-01-05T12:00:00Z")),
        ],
        async (db) => {
          assert.deepEqual(
            await counts(db, "2025-01-01T00:00:00Z", "2025-01-07T00:00:00Z"),
            [1, 1, 0, 0, 1, 1],
          );
        },
      );
    });

    test("a mandate cancelled while paused stays inactive", async () => {
      await withEvents(
        [
          subscribe(1n, ANA, at("2025-01-01T12:00:00Z")),
          pause(1n, true, at("2025-01-01T13:00:00Z")),
          ev("cancelled", [1n, ANA], at("2025-01-03T12:00:00Z")),
        ],
        async (db) => {
          assert.deepEqual(await counts(db, "2025-01-01T00:00:00Z", "2025-01-05T00:00:00Z"), [1, 0, 0, 0]);
        },
      );
    });

    test("ending by the merchant and completion both stop a mandate", async () => {
      await withEvents(
        [
          subscribe(1n, ANA, at("2025-01-01T12:00:00Z")),
          subscribe(2n, BEN, at("2025-01-01T12:00:00Z")),
          ev("mandate_ended", [1n, MERCHANT], at("2025-01-02T12:00:00Z")),
          ev("mandate_completed", [2n, BEN], at("2025-01-03T12:00:00Z")),
        ],
        async (db) => {
          assert.deepEqual(await counts(db, "2025-01-01T00:00:00Z", "2025-01-05T00:00:00Z"), [2, 2, 1, 0]);
        },
      );
    });

    test("a departure at midnight does not count on the day it opens", async () => {
      await withEvents(
        [
          subscribe(1n, ANA, at("2025-01-01T00:00:00Z")),
          ev("cancelled", [1n, ANA], at("2025-01-02T00:00:00Z")),
          // Started and stopped by the same ledger: active on that day only.
          subscribe(2n, BEN, at("2025-01-03T00:00:00Z")),
          ev("cancelled", [2n, BEN], at("2025-01-03T00:00:00Z")),
        ],
        async (db) => {
          assert.deepEqual(await counts(db, "2025-01-01T00:00:00Z", "2025-01-05T00:00:00Z"), [1, 0, 1, 0]);
        },
      );
    });

    test("a pause in the subscription's own ledger applies after it", async () => {
      const start = at("2025-01-01T12:00:00Z");
      await withEvents(
        [subscribe(1n, ANA, start, MERCHANT, "tx-z"), pause(1n, true, start, "tx-a")],
        async (db) => {
          assert.deepEqual(await counts(db, "2025-01-01T00:00:00Z", "2025-01-03T00:00:00Z"), [1, 0]);
        },
      );
    });

    test("activity from before the range carries in, and later events do not leak back", async () => {
      await withEvents(
        [
          subscribe(1n, ANA, at("2024-06-01T00:00:00Z")),
          subscribe(2n, BEN, at("2024-06-01T00:00:00Z")),
          ev("cancelled", [2n, BEN], at("2024-07-01T00:00:00Z")),
          subscribe(3n, CAT, at("2025-01-05T00:00:00Z")),
          ev("cancelled", [1n, ANA], at("2025-01-06T00:00:00Z")),
        ],
        async (db) => {
          assert.deepEqual(await counts(db, "2025-01-01T00:00:00Z", "2025-01-03T00:00:00Z"), [1, 1]);
        },
      );
    });

    test("replaying the events and erasing a subscriber leave the counts unchanged", async () => {
      const events = [
        subscribe(1n, ANA, at("2025-01-01T12:00:00Z")),
        pause(1n, true, at("2025-01-02T12:00:00Z")),
        subscribe(2n, BEN, at("2025-01-02T12:00:00Z")),
      ];
      await withEvents([...events, ...events], async (db) => {
        const range = ["2025-01-01T00:00:00Z", "2025-01-04T00:00:00Z"] as const;
        assert.deepEqual(await counts(db, ...range), [1, 2, 1]);
        await eraseSubscriberData(db, ANA);
        assert.deepEqual(await counts(db, ...range), [1, 2, 1]);
      });
    });
  });
}

describe("GET /merchants/:address/dau", () => {
  type Reply = { status: number; body: DailyActiveSubscribers[]; detail?: { path: string; message: string } };

  async function withApi(run: (get: (query?: string, address?: string) => Promise<Reply>) => Promise<void>): Promise<void> {
    const db = SqliteStorage.open(":memory:");
    const indexer = new Indexer(db, {} as never, {} as never);
    await indexer.apply(subscribe(1n, ANA, at("2025-01-02T12:00:00Z")));
    const app = express();
    app.use("/api", merchantsRouter(db, new MerchantSummaryCache()));
    const server = await new Promise<Server>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}/api/merchants`;
    try {
      await run(async (query = "", merchant = MERCHANT) => {
        const res = await fetch(`${base}/${merchant}/dau${query}`);
        const body = (await res.json()) as DailyActiveSubscribers[] & {
          error?: { details?: { path: string; message: string }[] };
        };
        const detail = body.error?.details?.[0];
        return { status: res.status, body, ...(detail ? { detail } : {}) };
      });
    } finally {
      server.close();
      await db.close();
    }
  }

  test("answers a bare array, for dates and unix seconds alike", async () => {
    await withApi(async (get) => {
      const expected = [
        { date: "2025-01-01", active_subscribers: 0 },
        { date: "2025-01-02", active_subscribers: 1 },
        { date: "2025-01-03", active_subscribers: 1 },
      ];
      const dates = await get("?from=2025-01-01&to=2025-01-03");
      assert.equal(dates.status, 200);
      assert.deepEqual(dates.body, expected);
      const seconds = await get(`?from=${at("2025-01-01T00:00:00Z")}&to=${at("2025-01-04T00:00:00Z")}`);
      assert.deepEqual(seconds.body, expected);
    });
  });

  test("covers the 30 days ending today by default", async () => {
    await withApi(async (get) => {
      const { status, body } = await get();
      assert.equal(status, 200);
      assert.equal(body.length, 30);
      assert.ok(Date.now() - Date.parse(body.at(-1)!.date) < 2 * DAY * 1000);
      assert.ok(body.every((day) => day.active_subscribers === 1));
    });
  });

  test("accepts 90 days and refuses more", async () => {
    await withApi(async (get) => {
      const full = await get("?from=2025-01-01&to=2025-03-31");
      assert.equal(full.status, 200);
      assert.equal(full.body.length, 90);
      const over = await get("?from=2025-01-01&to=2025-04-01");
      assert.equal(over.status, 400);
      assert.deepEqual(over.detail, { path: "from", message: "the range must be at most 90 days" });
      // An open end runs to now, so an old `from` alone is too long as well.
      assert.equal((await get("?from=2025-01-01")).status, 400);
    });
  });

  test("leaves out days that have not begun", async () => {
    await withApi(async (get) => {
      const now = Math.floor(Date.now() / 1000);
      const { body } = await get(`?from=${now - DAY}&to=${now + 5 * DAY}`);
      assert.ok(body.length >= 2 && body.length <= 3, `${body.length} days`);
      assert.deepEqual((await get(`?from=${now + DAY}`)).body, []);
    });
  });

  test("rejects a reversed range, malformed bounds, unknown parameters and a bad address", async () => {
    await withApi(async (get) => {
      const reversed = await get("?from=2025-02-01&to=2025-01-01");
      assert.equal(reversed.status, 400);
      assert.deepEqual(reversed.detail, { path: "to", message: "must be after from" });
      for (const query of ["?from=yesterday", "?to=2025-02-30", "?bucket=week"]) {
        assert.equal((await get(query)).status, 400, query);
      }
      assert.equal((await get("", "not-an-address")).status, 400);
    });
  });

  test("a merchant with no mandates gets zeros", async () => {
    await withApi(async (get) => {
      const { status, body } = await get("?from=2025-01-02&to=2025-01-02", ANA);
      assert.equal(status, 200);
      assert.deepEqual(body, [{ date: "2025-01-02", active_subscribers: 0 }]);
    });
  });
});
