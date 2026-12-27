import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import {
  measure,
  parseSlo,
  percentile,
  renderReport,
  startSeededApi,
  type SloConfig,
} from "../benchmarks/slo.ts";

/**
 * The response-time SLO check (#480). The latency itself is measured by the
 * `perf` CI job; these tests pin down that its limits are the agreed ones, that
 * the arithmetic is right and that a breach or an error response fails.
 */

const slo = parseSlo(JSON.parse(readFileSync(new URL("../benchmarks/slo.json", import.meta.url), "utf8")));

describe("slo.json", () => {
  test("holds the agreed p99 limits", () => {
    const limits = Object.fromEntries(slo.endpoints.map((e) => [e.path.split("?")[0], e.p99Ms]));
    assert.deepEqual(limits, {
      "/api/v1/plans": 200,
      "/api/v1/mandates": 200,
      "/api/v1/merchants/{merchant}/revenue": 500,
    });
  });

  test("rejects a malformed document", () => {
    assert.throws(() => parseSlo(null), /must be an object/);
    assert.throws(() => parseSlo({ requests: 10, warmup: 0, endpoints: [] }), /requests must be/);
    assert.throws(() => parseSlo({ requests: 100, warmup: 0, endpoints: [] }), /non-empty/);
    assert.throws(
      () => parseSlo({ requests: 100, warmup: 0, endpoints: [{ name: "x", path: "plans", p99Ms: 1 }] }),
      /path must start with/,
    );
    assert.throws(
      () => parseSlo({ requests: 100, warmup: 0, endpoints: [{ name: "x", path: "/p", p99Ms: 0 }] }),
      /p99Ms must be/,
    );
  });
});

describe("percentile", () => {
  test("is the nearest-rank value", () => {
    const sorted = Array.from({ length: 100 }, (_, i) => i + 1);
    assert.equal(percentile(sorted, 99), 99);
    assert.equal(percentile(sorted, 50), 50);
    assert.equal(percentile(sorted, 100), 100);
    assert.equal(percentile([5], 99), 5);
    assert.equal(percentile([], 99), 0);
  });
});

describe("slo measurement", () => {
  const small = (limitMs: number, path = "/api/v1/plans"): SloConfig => ({
    requests: 100,
    warmup: 2,
    endpoints: [{ name: "plans", path, p99Ms: limitMs }],
  });

  test("the seeded API answers every endpoint and a generous limit passes", async () => {
    const api = await startSeededApi();
    try {
      const results = await measure(api.base, { ...slo, requests: 100, warmup: 2, endpoints: slo.endpoints.map((e) => ({ ...e, p99Ms: 60_000 })) });
      assert.equal(results.length, slo.endpoints.length);
      for (const r of results) {
        assert.equal(r.errors, 0, `${r.name} had errors`);
        assert.equal(r.requests, 100);
        assert.ok(r.ok, r.name);
      }
      assert.match(renderReport(results), /\| pass \|/);
    } finally {
      await api.close();
    }
  });

  test("a limit the endpoint cannot meet fails", async () => {
    const api = await startSeededApi();
    try {
      const [result] = await measure(api.base, small(0.000001));
      assert.equal(result!.ok, false);
      assert.match(renderReport([result!]), /FAIL/);
    } finally {
      await api.close();
    }
  });

  test("an error response fails however fast it is", async () => {
    const api = await startSeededApi();
    try {
      const [result] = await measure(api.base, small(60_000, "/api/v1/plans?limit=0"));
      assert.equal(result!.errors, 100);
      assert.equal(result!.ok, false);
    } finally {
      await api.close();
    }
  });
});
