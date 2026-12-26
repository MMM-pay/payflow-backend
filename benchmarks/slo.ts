/**
 * Response-time SLO check, run by the `perf` CI job (#480).
 *
 *     npm run perf
 *
 * Builds a deterministic database (one merchant with hundreds of plans,
 * mandates and charges, plus charge attempts), serves the real API from it on
 * an ephemeral port and requests each endpoint in `slo.json` a fixed number of
 * times, one request at a time. It exits non-zero when an endpoint's p99
 * exceeds its limit or any response is not a 2xx.
 *
 * Why this is not flaky: the data and the request count are fixed, requests
 * never overlap (so there is no queueing to measure), a warm-up pass is not
 * counted, and the limits in `slo.json` are one to two orders of magnitude
 * above what the seeded data costs, so a noisy runner does not trip them but
 * a missing index or an accidental full scan does.
 */
import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { StrKey } from "@stellar/stellar-sdk";
import { createApp } from "../src/app.ts";
import type { Config, NetworkConfig } from "../src/config.ts";
import { Indexer } from "../src/indexer.ts";
import { openDatabase } from "../src/lib/db.ts";
import type { DecodedEvent } from "../src/lib/stellar.ts";

export interface SloEndpoint {
  name: string;
  /** Path and query; `{merchant}` is replaced with the seeded merchant. */
  path: string;
  /** The p99 latency the endpoint must stay under, in milliseconds. */
  p99Ms: number;
}

export interface SloConfig {
  description?: string;
  /** Measured requests per endpoint. */
  requests: number;
  /** Requests per endpoint that run first and are not measured. */
  warmup: number;
  endpoints: SloEndpoint[];
}

export interface EndpointResult {
  name: string;
  path: string;
  requests: number;
  /** Responses that were not 2xx, or that never arrived. */
  errors: number;
  p50Ms: number;
  p99Ms: number;
  maxMs: number;
  limitMs: number;
  ok: boolean;
}

/** Parse and validate `slo.json`; throws a message naming the first problem. */
export function parseSlo(raw: unknown): SloConfig {
  const fail = (message: string): never => {
    throw new Error(`slo.json: ${message}`);
  };
  if (typeof raw !== "object" || raw === null) return fail("must be an object");
  const doc = raw as Record<string, unknown>;
  const positive = (key: string, min: number): number => {
    const value = doc[key];
    if (typeof value !== "number" || !Number.isInteger(value) || value < min) {
      return fail(`${key} must be an integer of at least ${min}`);
    }
    return value;
  };
  const requests = positive("requests", 100);
  const warmup = positive("warmup", 0);
  const endpoints = doc.endpoints;
  if (!Array.isArray(endpoints) || endpoints.length === 0) {
    return fail("endpoints must be a non-empty array");
  }
  const parsed = endpoints.map((entry: unknown, index): SloEndpoint => {
    const e = (entry ?? {}) as Record<string, unknown>;
    if (typeof e.name !== "string" || e.name === "") return fail(`endpoints[${index}].name is required`);
    if (typeof e.path !== "string" || !e.path.startsWith("/")) {
      return fail(`endpoints[${index}].path must start with /`);
    }
    if (typeof e.p99Ms !== "number" || !Number.isFinite(e.p99Ms) || e.p99Ms <= 0) {
      return fail(`endpoints[${index}].p99Ms must be a positive number`);
    }
    return { name: e.name, path: e.path, p99Ms: e.p99Ms };
  });
  return { requests, warmup, endpoints: parsed };
}

/** The nearest-rank percentile of an ascending sample: no interpolation, so it is an observed value. */
export function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1]!;
}

const MERCHANT = StrKey.encodeEd25519PublicKey(new Uint8Array(32).fill(21));
const TOKEN = StrKey.encodeContract(Buffer.alloc(32, 7));
const PLANS = 200;
const MANDATES = 1_000;
const CHARGES_PER_MANDATE = 3;
const DAY = 86_400;
const MONTH = 2_592_000;
const CLOSE_TIME_BASE = 1_700_000_000;

const network: NetworkConfig = {
  name: "testnet",
  rpcUrl: "https://rpc.invalid",
  networkPassphrase: "Test SDF Network ; September 2015",
  planRegistryId: "C".repeat(56),
  vaultId: "C".repeat(56),
  subscriptionId: "C".repeat(56),
  startLedger: 0,
  databasePath: ":memory:",
};

/** The merchant every endpoint is requested for. */
export const SEEDED_MERCHANT = MERCHANT;

/** A fixed projection: the same rows, in the same order, on every run. */
export async function seedProjection(): Promise<ReturnType<typeof openDatabase>> {
  const db = openDatabase(":memory:");
  const indexer = new Indexer(db, {} as never, {} as never);
  let ledger = 1;
  const event = (
    name: string,
    topics: unknown[],
    data: Record<string, unknown>,
    tx: string,
    closeTime: number,
  ): DecodedEvent => ({ name, contractId: "C", ledger: ledger++, txHash: tx, topics, data, closeTime });

  db.exec("BEGIN");
  for (let plan = 1; plan <= PLANS; plan += 1) {
    await indexer.apply(
      event(
        "plan_created",
        [MERCHANT, BigInt(plan)],
        { token: TOKEN, amount: 10_000_000n, period: BigInt(MONTH), name: `plan ${plan}` },
        `plan-${plan}`,
        CLOSE_TIME_BASE,
      ),
    );
  }
  for (let mandate = 1; mandate <= MANDATES; mandate += 1) {
    const subscriber = StrKey.encodeEd25519PublicKey(new Uint8Array(32).fill(100 + (mandate % 100)));
    await indexer.apply(
      event(
        "subscribed",
        [BigInt(mandate), subscriber, MERCHANT],
        {
          plan_id: BigInt((mandate % PLANS) + 1),
          amount: 10_000_000n,
          period: BigInt(MONTH),
          next_charge: BigInt(CLOSE_TIME_BASE + MONTH),
          max_charges: 0n,
          fee_bps: 100n,
        },
        `sub-${mandate}`,
        CLOSE_TIME_BASE,
      ),
    );
    for (let n = 1; n <= CHARGES_PER_MANDATE; n += 1) {
      const closeTime = CLOSE_TIME_BASE + n * 3 * DAY + (mandate % 5) * 3_600;
      await indexer.apply(
        event(
          "charged",
          [BigInt(mandate), subscriber, MERCHANT],
          {
            amount: 9_900_000n,
            fee: 100_000n,
            charges_made: BigInt(n),
            next_charge: BigInt(closeTime + MONTH),
          },
          `charge-${mandate}-${n}`,
          closeTime,
        ),
      );
    }
  }
  // Keeper attempts inside the 30-day success-rate window, so the plans
  // endpoint pays for that query too.
  const now = Math.floor(Date.now() / 1000);
  const insert = db.prepare(
    "INSERT INTO charge_attempts (mandate_id, attempted_at, result, failures) VALUES (?, ?, ?, ?)",
  );
  for (let mandate = 1; mandate <= MANDATES; mandate += 1) {
    insert.run(mandate, now - (mandate % 20) * DAY, mandate % 7 === 0 ? "failed" : "settled", mandate % 7 === 0 ? 1 : 0);
  }
  db.exec("COMMIT");
  return db;
}

/** Serve the real API over a seeded projection; resolves with the server and its base URL. */
export async function startSeededApi(): Promise<{ server: Server; base: string; close: () => Promise<void> }> {
  const db = await seedProjection();
  const app = createApp(
    [
      {
        config: network,
        db,
        indexer: { cursor: 1, latest: 1, lastRunAt: Date.now(), lastError: null },
      },
    ],
    // The limiter would answer 429 long before the requests are done.
    { CORS_ORIGIN: "*", API_RATE_LIMIT_MAX: 1_000_000 } as unknown as Config,
  );
  const server = await new Promise<Server>((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  const address = server.address();
  const base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  return {
    server,
    base,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          db.close();
          resolve();
        });
      }),
  };
}

async function timed(url: string): Promise<{ ms: number; ok: boolean }> {
  const start = performance.now();
  try {
    const res = await fetch(url);
    await res.arrayBuffer();
    return { ms: performance.now() - start, ok: res.status >= 200 && res.status < 300 };
  } catch {
    return { ms: performance.now() - start, ok: false };
  }
}

/** Measure every endpoint of `slo` against `base`, one request at a time. */
export async function measure(base: string, slo: SloConfig): Promise<EndpointResult[]> {
  const results: EndpointResult[] = [];
  for (const endpoint of slo.endpoints) {
    const url = base + endpoint.path.replaceAll("{merchant}", MERCHANT);
    for (let i = 0; i < slo.warmup; i += 1) await timed(url);
    const samples: number[] = [];
    let errors = 0;
    for (let i = 0; i < slo.requests; i += 1) {
      const sample = await timed(url);
      samples.push(sample.ms);
      if (!sample.ok) errors += 1;
    }
    samples.sort((a, b) => a - b);
    const p99Ms = percentile(samples, 99);
    results.push({
      name: endpoint.name,
      path: endpoint.path,
      requests: samples.length,
      errors,
      p50Ms: percentile(samples, 50),
      p99Ms,
      maxMs: samples[samples.length - 1] ?? 0,
      limitMs: endpoint.p99Ms,
      ok: errors === 0 && p99Ms < endpoint.p99Ms,
    });
  }
  return results;
}

export function renderReport(results: EndpointResult[]): string {
  const lines = [
    "| Endpoint | Requests | Errors | p50 (ms) | p99 (ms) | Max (ms) | Limit p99 (ms) | Result |",
    "|---|---|---|---|---|---|---|---|",
  ];
  for (const r of results) {
    lines.push(
      `| ${r.name} | ${r.requests} | ${r.errors} | ${r.p50Ms.toFixed(1)} | ${r.p99Ms.toFixed(1)} | ${r.maxMs.toFixed(1)} | ${r.limitMs} | ${r.ok ? "pass" : "FAIL"} |`,
    );
  }
  return lines.join("\n");
}

async function main(): Promise<void> {
  const slo = parseSlo(JSON.parse(readFileSync(new URL("./slo.json", import.meta.url), "utf8")));
  const api = await startSeededApi();
  let results: EndpointResult[];
  try {
    results = await measure(api.base, slo);
  } finally {
    await api.close();
  }
  const report = renderReport(results);
  process.stdout.write(`${report}\n`);
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary) {
    const { appendFileSync } = await import("node:fs");
    appendFileSync(summary, `## Response-time SLO\n\n${report}\n`);
  }
  const failed = results.filter((r) => !r.ok);
  if (failed.length > 0) {
    for (const r of failed) {
      process.stderr.write(
        r.errors > 0
          ? `SLO check failed: ${r.name} had ${r.errors} non-2xx responses\n`
          : `SLO check failed: ${r.name} p99 ${r.p99Ms.toFixed(1)} ms is not under ${r.limitMs} ms\n`,
      );
    }
    process.exitCode = 1;
  }
}

const entry = process.argv[1];
if (entry !== undefined && pathToFileURL(entry).href === import.meta.url) {
  await main();
}
