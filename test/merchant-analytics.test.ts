import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { Server } from "node:http";
import { createApp } from "../src/app.ts";
import type { Config } from "../src/config.ts";
import { Indexer } from "../src/indexer.ts";
import { openDatabase } from "../src/lib/db.ts";
import type { DecodedEvent } from "../src/lib/stellar.ts";
import { testAddress } from "./addresses.ts";

const MERCHANT = testAddress(60);
const SUBSCRIBERS = Array.from({ length: 7 }, (_, index) => testAddress(61 + index));
const DAY = 86_400;
const NOW = Math.floor(Date.now() / 1000) - 60;
const config = { CORS_ORIGIN: "*" } as unknown as Config;
const db = openDatabase(":memory:");
const indexer = new Indexer(db, {} as never, {} as never);

let server: Server;
let base = "";
let ledger = 1;

const event = (
  name: string,
  topics: unknown[],
  data: Record<string, unknown>,
  txHash: string,
  closeTime: number,
): DecodedEvent => ({
  name,
  contractId: "C",
  ledger: ledger++,
  txHash,
  topics,
  data,
  closeTime,
});

async function getAnalytics(address: string): Promise<Record<string, unknown>> {
  const response = await fetch(`${base}/api/v1/merchants/${address}/analytics`);
  assert.equal(response.status, 200);
  return (await response.json()) as Record<string, unknown>;
}

describe("merchant analytics", () => {
  before(async () => {
    await indexer.apply(
      event("plan_created", [MERCHANT, 1n], {
        token: "CTOKEN",
        amount: 1_000n,
        period: BigInt(30 * DAY),
      }, "plan", NOW - 200 * DAY),
    );

    const mandates = [
      { start: 150, end: 50, ltv: 0 },
      { start: 110, end: 20, ltv: 100 },
      { start: 100, end: 10, ltv: 200 },
      { start: 100, end: 70, ltv: 300 },
      { start: 5, end: null, ltv: 400 },
      { start: 1, end: null, ltv: 500 },
    ];
    for (const [index, mandate] of mandates.entries()) {
      const id = BigInt(index + 1);
      const subscriber = SUBSCRIBERS[index]!;
      const startAt = NOW - mandate.start * DAY;
      await indexer.apply(
        event("subscribed", [id, subscriber, MERCHANT], {
          plan_id: 1n,
          amount: 1_000n,
          period: BigInt(30 * DAY),
          next_charge: BigInt(NOW + 30 * DAY),
        }, `sub-${index + 1}`, startAt),
      );
      if (mandate.ltv > 0) {
        await indexer.apply(
          event("charged", [id, subscriber, MERCHANT], {
            amount: BigInt(mandate.ltv),
            fee: 0n,
            charges_made: 1n,
            next_charge: BigInt(NOW + 30 * DAY),
          }, `charge-${index + 1}`, startAt + 1),
        );
      }
      if (mandate.end !== null) {
        await indexer.apply(
          event("cancelled", [id, subscriber], { charges_made: mandate.ltv > 0 ? 1n : 0n },
            `cancel-${index + 1}`, NOW - mandate.end * DAY),
        );
      }
    }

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

  test("computes tenure, subscriber LTV percentiles and recent cancellation ratio", async () => {
    const body = await getAnalytics(MERCHANT);
    assert.deepEqual(body.avg_mandate_tenure_days, { median: 60, p90: 100 });
    assert.equal(body.ltv_p50, "250");
    assert.equal(body.ltv_p90, "500");
    assert.equal(body.churn_rate_30d, 1);
  });

  test("reads the current projection for each request", async () => {
    const id = 7n;
    const subscriber = SUBSCRIBERS[6]!;
    await indexer.apply(
      event("subscribed", [id, subscriber, MERCHANT], {
        plan_id: 1n,
        amount: 1_000n,
        period: BigInt(30 * DAY),
        next_charge: BigInt(NOW + 30 * DAY),
      }, "sub-7", NOW - 2 * DAY),
    );
    await indexer.apply(
      event("charged", [id, subscriber, MERCHANT], {
        amount: 600n,
        fee: 0n,
        charges_made: 1n,
        next_charge: BigInt(NOW + 30 * DAY),
      }, "charge-7", NOW - 2 * DAY + 1),
    );

    const body = await getAnalytics(MERCHANT);
    assert.equal(body.ltv_p50, "300");
    assert.equal(body.ltv_p90, "600");
    assert.ok(Math.abs((body.churn_rate_30d as number) - 2 / 3) < 1e-12);
  });

  test("returns zero percentiles and churn for a merchant without projection data", async () => {
    const body = await getAnalytics(testAddress(69));
    assert.deepEqual(body.avg_mandate_tenure_days, { median: 0, p90: 0 });
    assert.equal(body.ltv_p50, "0");
    assert.equal(body.ltv_p90, "0");
    assert.equal(body.churn_rate_30d, 0);
  });
});
