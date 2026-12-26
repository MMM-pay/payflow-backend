import assert from "node:assert/strict";
import { test } from "node:test";
import { IndexerLagAlert } from "../src/lib/indexer-lag-alert.ts";

test("indexer lag alert emits once per lag episode and rearms after recovery", () => {
  const alerts: Array<{ cursor: number; latest: number; lag: number; threshold: number }> = [];
  const alert = new IndexerLagAlert(100, (progress) => alerts.push(progress));

  alert.check(900, 999);
  alert.check(900, 1_000);
  alert.check(901, 1_100);
  alert.check(1_001, 1_100);
  alert.check(1_000, 1_100);

  assert.deepEqual(alerts, [
    { cursor: 900, latest: 1_000, lag: 100, threshold: 100 },
    { cursor: 1_000, latest: 1_100, lag: 100, threshold: 100 },
  ]);
});

test("indexer lag alert rejects an invalid threshold", () => {
  assert.throws(() => new IndexerLagAlert(0, () => undefined), /positive safe integer/);
});
