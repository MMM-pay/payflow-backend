import "./write-nonce.ts";
import assert from "node:assert/strict";
import { test, describe, before, after } from "node:test";
import type { Server } from "node:http";
import { openDatabase } from "../src/lib/db.ts";
import { createApp } from "../src/app.ts";
import { Indexer } from "../src/indexer.ts";
import type { Config } from "../src/config.ts";
import type { DecodedEvent } from "../src/lib/stellar.ts";
import { testAddress } from "./addresses.ts";

const config = { CORS_ORIGIN: "*" } as unknown as Config;
const MERCHANT = testAddress(70);
const SUBSCRIBER = testAddress(71);

interface ApiError {
  error: { code: string };
}

interface Funnel {
  views: number;
  subscribes: number;
  conversion_rate: number;
}

const event = (
  name: string,
  topics: unknown[],
  data: Record<string, unknown>,
  closeTime: number | null = null,
): DecodedEvent => ({
  name,
  contractId: "C",
  ledger: 1,
  txHash: name,
  topics,
  data,
  closeTime,
});

describe("plan conversion funnel", () => {
  const db = openDatabase(":memory:");
  let server: Server;
  let base = "";

  before(async () => {
    const indexer = new Indexer(db, {} as never, {} as never);
    await indexer.apply(event("plan_created", [MERCHANT, 1n], {
      token: "C", amount: 10_000_000n, period: 2_592_000n, name: "Funnel plan",
    }));
    await indexer.apply(event("plan_created", [MERCHANT, 2n], {
      token: "C", amount: 10_000_000n, period: 2_592_000n, name: "Inactive plan",
    }));
    await indexer.apply(event("plan_status_changed", [MERCHANT, 2n], { active: false }));

    const app = createApp(db, config);
    await new Promise<void>((resolve) => {
      server = app.listen(0, () => {
        const address = server.address();
        base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
        resolve();
      });
    });
  });

  after(() => {
    server.close();
    db.close();
  });

  const getFunnel = async (version: "v1" | "v2", from: number, to: number) => {
    const response = await fetch(
      `${base}/api/${version}/plans/1/funnel?from=${from}&to=${to}`,
    );
    return {
      status: response.status,
      body: (await response.json()) as Funnel,
    };
  };

  test("counts minute-bucketed views and indexed subscriptions in a half-open window", async () => {
    const minute = Math.floor(Date.now() / 60_000) * 60;
    for (const version of ["v1", "v2"] as const) {
      const response = await fetch(`${base}/api/${version}/plans/1/views`, { method: "POST" });
      assert.equal(response.status, 204);
      assert.equal(response.headers.get("cache-control"), "no-store");
    }

    db.prepare(
      `INSERT INTO plan_views (plan_id, minute, views)
       VALUES (?, ?, ?)
       ON CONFLICT (plan_id, minute) DO UPDATE SET views = plan_views.views + excluded.views`,
    ).run(1, minute - 60, 3);
    const indexer = new Indexer(db, {} as never, {} as never);
    await indexer.apply(event("subscribed", [10n, SUBSCRIBER, MERCHANT], {
      plan_id: 1n,
      amount: 10_000_000n,
      period: 2_592_000n,
      next_charge: 2_000_000_000n,
      max_charges: 0,
      fee_bps: 100,
    }, minute + 10));

    const included = await getFunnel("v2", minute, minute + 60);
    assert.equal(included.status, 200);
    assert.deepEqual(included.body, { views: 2, subscribes: 1, conversion_rate: 0.5 });

    const excludesEnd = await getFunnel("v1", minute + 60, minute + 120);
    assert.equal(excludesEnd.status, 200);
    assert.deepEqual(excludesEnd.body, { views: 0, subscribes: 0, conversion_rate: 0 });

    const noViews = await getFunnel("v1", minute + 10, minute + 60);
    assert.equal(noViews.status, 200);
    assert.deepEqual(noViews.body, { views: 0, subscribes: 1, conversion_rate: 0 });
  });

  test("rejects invalid windows and returns plan status errors", async () => {
    const invalid = await fetch(`${base}/api/v1/plans/1/funnel?from=20&to=10`);
    assert.equal(invalid.status, 400);

    for (const path of [
      "/api/v1/plans/999/funnel",
      "/api/v1/plans/999/views",
      "/api/v2/plans/2/funnel",
      "/api/v2/plans/2/views",
    ]) {
      const response = await fetch(`${base}${path}`, {
        method: path.endsWith("/views") ? "POST" : "GET",
      });
      const body = (await response.json()) as ApiError;
      assert.equal(response.status, path.includes("/999/") ? 404 : 410, path);
      assert.equal(body.error.code, path.includes("/999/") ? "plan_not_found" : "plan_gone");
    }
  });
});
