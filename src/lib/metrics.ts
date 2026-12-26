/**
 * Prometheus metrics.
 *
 * `/health` is a snapshot: it says whether the indexer is behind right now.
 * An operator wants history as well — was the indexer behind all afternoon,
 * did the keeper settle anything in the last hour — so the service also
 * exports counters and gauges in the Prometheus text format.
 *
 * The registry is deliberately tiny and dependency-free. The exposition
 * format is a handful of lines per metric, so a small writer is cheaper than
 * a library and keeps the dependency list (and the audit surface) as it is.
 *
 * Two rules hold here, as everywhere else in the service:
 *
 * - The endpoint is opt-in (`METRICS_ENABLED=true`): the counters are always
 *   kept up to date, but nothing is served until an operator asks for it.
 * - An amount is never a number. Counters and count gauges are plain numbers,
 *   but money — the MRR gauge — is carried as the decimal string the
 *   projection computed and rendered verbatim: a JavaScript number would
 *   silently round any figure above 2^53, and Prometheus prints a gauge's
 *   value as text anyway.
 */

import type { Storage } from "./store/types.ts";
import { SECONDS_PER_MONTH } from "../routes/helpers.ts";
import { logger } from "./logger.ts";

/** Prometheus metric types this service uses. */
export type MetricType = "counter" | "gauge" | "histogram";

/** Labels attached to a sample, e.g. `{ network: "testnet" }`. */
export type MetricLabels = Record<string, string>;

/**
 * One exported metric.
 *
 * `key` is the name the code uses (`metrics.set("indexer_cursor", ...)`);
 * `name` is the name Prometheus sees (`payflow_indexer_cursor`). Keeping the
 * two apart means the exported names can follow the Prometheus conventions
 * (a counter ends in `_total`) without leaking into the call sites.
 *
 * `maxSeries` caps how many distinct label sets this metric may hold. Once the
 * cap is reached any new label combination is silently dropped. This prevents
 * per-mandate or per-subscriber labels from growing the registry without bound.
 * Defaults to `DEFAULT_MAX_SERIES` when absent.
 */
export interface MetricDefinition {
  key: string;
  name: string;
  help: string;
  type: MetricType;
  maxSeries?: number;
}

/**
 * A histogram metric definition.
 *
 * Upper-inclusive bucket boundaries in `buckets` (seconds for latency metrics).
 * The `+Inf` bucket is always added automatically.
 */
export interface HistogramDefinition {
  key: string;
  name: string;
  help: string;
  /** Upper-inclusive bucket boundaries (e.g. [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5]). */
  buckets: number[];
}

/** One histogram's accumulated state for a single label-set. */
interface HistogramSample {
  definition: HistogramDefinition;
  labels: MetricLabels;
  /** Count per bucket (index matches `definition.buckets`); `+Inf` is a separate field. */
  counts: number[];
  sum: number;
  count: number;
}

/**
 * Default cap on distinct label sets per metric.
 *
 * This is deliberately generous: legitimate high-fan-out metrics (HTTP method ×
 * status class = ≤ 15 combinations; networks = single digits) are well inside
 * this limit. Only metrics that would grow proportionally to business data
 * (mandates, merchants, subscribers) approach it, and those should never carry
 * such labels — but the cap is a safety net for future changes.
 */
export const DEFAULT_MAX_SERIES = 1_000;

/**
 * The metrics this service exports.
 *
 * The names are prefixed with `payflow_` so a scrape of a shared Prometheus
 * can tell them apart from another service's.
 */
export const METRIC_DEFINITIONS: MetricDefinition[] = [
  {
    key: "indexer_cursor",
    name: "payflow_indexer_cursor",
    help: "Ledger up to which the indexer has projected events.",
    type: "gauge",
  },
  {
    key: "indexer_latest_ledger",
    name: "payflow_indexer_latest_ledger",
    help: "Latest ledger the RPC node reported.",
    type: "gauge",
  },
  {
    key: "indexer_lag",
    name: "payflow_indexer_lag",
    help: "Ledgers the projection trails the network by. Absent until the network's latest ledger is known.",
    type: "gauge",
  },
  {
    key: "indexer_latest_ledger_timestamp",
    name: "payflow_indexer_latest_ledger_timestamp_seconds",
    help: "Unix time the indexer last read the network's latest ledger; 0 when it has tried and never succeeded. The lag is only as fresh as this.",
    type: "gauge",
  },
  {
    key: "indexer_rpc_failovers",
    name: "payflow_indexer_rpc_failovers_total",
    help: "Times the active Soroban RPC endpoint switched since the process started.",
    type: "counter",
  },
  {
    key: "indexer_reorgs",
    name: "payflow_indexer_reorgs_total",
    help: "Ledger reorganisations detected and reconciled by the indexer.",
    type: "counter",
  },
  {
    key: "active_mandates",
    name: "payflow_active_mandates",
    help: "Mandates whose status is active in the projection.",
    type: "gauge",
  },
  {
    key: "active_merchants",
    name: "payflow_active_merchants",
    help: "Merchants with at least one active mandate in the projection.",
    type: "gauge",
  },
  {
    key: "mrr",
    name: "payflow_mrr",
    help: "Monthly recurring revenue of the active mandates, normalised to a 30-day month, in the token's smallest unit.",
    type: "gauge",
  },
  {
    key: "events_applied",
    name: "payflow_events_applied_total",
    help: "Contract events applied to the projection since the process started.",
    type: "counter",
  },
  {
    key: "charges_attempted",
    name: "payflow_charges_attempted_total",
    help: "Charges the keeper attempted to settle on-chain since the process started.",
    type: "counter",
  },
  {
    key: "charges_settled",
    name: "payflow_charges_settled_total",
    help: "Charges the keeper settled on-chain since the process started.",
    type: "counter",
  },
  {
    key: "charges_failed",
    name: "payflow_charges_failed_total",
    help: "Charges the keeper could not settle since the process started.",
    type: "counter",
  },
  {
    key: "keeper_passes",
    name: "payflow_keeper_passes_total",
    help: "Keeper passes run since the process started.",
    type: "counter",
  },
  {
    key: "keeper_backoffs",
    name: "payflow_keeper_backoffs_total",
    help: "Failed charges the keeper scheduled a retry for since the process started, labelled by reason: mandate and permanent grow the mandate's backoff, keeper and infrastructure do not.",
    type: "counter",
  },
  {
    key: "keeper_in_flight",
    name: "payflow_keeper_in_flight",
    help: "Settlement transactions the keeper has in flight right now; never above KEEPER_CONCURRENCY.",
    type: "gauge",
  },
  {
    key: "keeper_low_fee_balance",
    name: "payflow_keeper_low_fee_balance_total",
    help: "Times a keeper signing account XLM balance was observed below the configured minimum threshold.",
    type: "counter",
  },
  {
    key: "keeper_preflight_skips",
    name: "payflow_keeper_preflight_skips_total",
    help: "Mandates skipped before submission because the subscriber's vault balance was below the charge amount.",
    type: "counter",
  },
  {
    key: "http_requests",
    name: "payflow_http_requests_total",
    help: "HTTP requests handled since the process started, labelled by method and status class (2xx, 4xx, 5xx).",
    type: "counter",
  },
  {
    key: "http_errors",
    name: "payflow_http_errors_total",
    help: "HTTP requests that ended with a 5xx status since the process started.",
    type: "counter",
  },
  {
    key: "build_info",
    name: "payflow_build_info",
    help: "Build and version information. Always 1; labels carry version, commit and node_version.",
    type: "gauge",
    maxSeries: 1,
  },
];

/**
 * Default HTTP latency buckets (seconds).
 *
 * Covers sub-millisecond database reads through multi-second slow queries.
 * The same set Prometheus's Go client uses for HTTP handlers.
 */
export const HTTP_DURATION_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

/** Default DB query latency buckets (seconds). */
export const DB_DURATION_BUCKETS = [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5];

/** Histogram definitions used by the service. */
export const HISTOGRAM_DEFINITIONS: HistogramDefinition[] = [
  {
    key: "http_request_duration_seconds",
    name: "payflow_http_request_duration_seconds",
    help: "HTTP request latency in seconds, labelled by method, route and status class.",
    buckets: HTTP_DURATION_BUCKETS,
  },
  {
    key: "db_query_duration_seconds",
    name: "payflow_db_query_duration_seconds",
    help: "Database query latency in seconds, labelled by operation (all/get/run) and dialect.",
    buckets: DB_DURATION_BUCKETS,
  },
];

/**
 * A sample's value: a plain count, or — for a gauge that carries money —
 * the amount's decimal string, kept as the projection computed it so not a
 * single digit is lost to floating-point rounding.
 */
type SampleValue = number | string;

interface Sample {
  definition: MetricDefinition;
  labels: MetricLabels;
  value: SampleValue;
}

/** Escape a label value for the exposition format. */
function escapeLabelValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

/** Escape a HELP text: a backslash and a line break are the only specials. */
function escapeHelp(help: string): string {
  return help.replace(/\\/g, "\\\\").replace(/\n/g, "\\n");
}

/** Render a sample's labels, sorted by name so the output is stable. */
function renderLabels(labels: MetricLabels): string {
  const names = Object.keys(labels).sort();
  if (names.length === 0) return "";
  const parts = names.map((name) => `${name}="${escapeLabelValue(labels[name] ?? "")}"`);
  return `{${parts.join(",")}}`;
}

/** A metric's identity: its definition and its label set. */
function sampleKey(definition: MetricDefinition, labels: MetricLabels): string {
  const names = Object.keys(labels).sort();
  const rendered = names.map((name) => `${name}=${labels[name] ?? ""}`).join(",");
  return `${definition.name}|${rendered}`;
}

/**
 * A registry of counters, gauges and histograms.
 *
 * Counters only go up; gauges are set; histograms accumulate observations.
 * There is no reset: the process's lifetime is the window, and a restart is a
 * new series in Prometheus, which is what an operator wants to see anyway.
 */
export class MetricsRegistry {
  private readonly definitions = new Map<string, MetricDefinition>();
  private readonly samples = new Map<string, Sample>();
  private readonly histogramDefs = new Map<string, HistogramDefinition>();
  private readonly histogramSamples = new Map<string, HistogramSample>();
  /** Count of distinct label sets currently tracked per metric key. */
  private readonly seriesCount = new Map<string, number>();

  constructor(
    definitions: MetricDefinition[] = METRIC_DEFINITIONS,
    histogramDefinitions: HistogramDefinition[] = HISTOGRAM_DEFINITIONS,
  ) {
    for (const definition of definitions) {
      this.definitions.set(definition.key, definition);
    }
    for (const definition of histogramDefinitions) {
      this.histogramDefs.set(definition.key, definition);
    }
  }

  /**
   * Whether a new label combination can be accepted for `definition`.
   *
   * Returns `true` when the sample already exists (an update is always
   * allowed) or when the metric has capacity remaining under its `maxSeries`
   * cap. Returns `false` and logs a warning the first time the cap is hit.
   */
  private canAccept(definition: MetricDefinition, id: string): boolean {
    if (this.samples.has(id)) return true;
    const max = definition.maxSeries ?? DEFAULT_MAX_SERIES;
    const count = this.seriesCount.get(definition.key) ?? 0;
    if (count >= max) {
      logger.warn(
        { metric: definition.key, maxSeries: max },
        "metric cardinality cap reached; new label set dropped",
      );
      return false;
    }
    this.seriesCount.set(definition.key, count + 1);
    return true;
  }

  /** The definition behind a key, or undefined when the key is unknown. */
  definition(key: string): MetricDefinition | undefined {
    return this.definitions.get(key);
  }

  /** Add to a counter. A negative delta is ignored: counters never go down. */
  increment(key: string, value = 1, labels: MetricLabels = {}): void {
    const definition = this.definitions.get(key);
    if (!definition) return;
    if (value <= 0) return;
    const id = sampleKey(definition, labels);
    const existing = this.samples.get(id);
    if (existing) {
      // Counters are always plain numbers; a string amount only ever appears
      // on a gauge set through setAmount, which increment is never used for.
      if (typeof existing.value === "number") existing.value += value;
      return;
    }
    if (!this.canAccept(definition, id)) return;
    this.samples.set(id, { definition, labels: { ...labels }, value });
  }

  /** Set a gauge to a value. */
  set(key: string, value: number, labels: MetricLabels = {}): void {
    const definition = this.definitions.get(key);
    if (!definition) return;
    const id = sampleKey(definition, labels);
    if (!this.canAccept(definition, id)) return;
    this.samples.set(id, { definition, labels: { ...labels }, value });
  }

  /**
   * Set a gauge that carries an amount of money.
   *
   * The amount arrives as the decimal string (or bigint) the projection
   * computed and is stored verbatim — it never becomes a JavaScript number,
   * which would round anything above 2^53. This is the deliberate departure
   * from {@link set} noted in the file's header: Prometheus prints a gauge's
   * value as text, so the exact digits survive all the way to the scrape.
   */
  setAmount(key: string, value: string | bigint, labels: MetricLabels = {}): void {
    const definition = this.definitions.get(key);
    if (!definition) return;
    const id = sampleKey(definition, labels);
    if (!this.canAccept(definition, id)) return;
    this.samples.set(id, { definition, labels: { ...labels }, value: value.toString() });
  }

  /** The current value of one sample, for tests and for the API's own use. */
  value(key: string, labels: MetricLabels = {}): number | string | undefined {
    const definition = this.definitions.get(key);
    if (!definition) return undefined;
    return this.samples.get(sampleKey(definition, labels))?.value;
  }

  /**
   * Record one observation in a histogram.
   *
   * The value is added to the `+Inf` bucket and to every upper-boundary bucket
   * whose bound is ≥ the value, then accumulated in `_sum` and `_count`.
   */
  observe(key: string, value: number, labels: MetricLabels = {}): void {
    const definition = this.histogramDefs.get(key);
    if (!definition) return;
    const id = `${definition.name}|${Object.keys(labels).sort().map((k) => `${k}=${labels[k] ?? ""}`).join(",")}`;
    let sample = this.histogramSamples.get(id);
    if (!sample) {
      sample = { definition, labels: { ...labels }, counts: new Array<number>(definition.buckets.length).fill(0), sum: 0, count: 0 };
      this.histogramSamples.set(id, sample);
    }
    for (let i = 0; i < definition.buckets.length; i++) {
      if (value <= (definition.buckets[i] ?? Infinity)) sample.counts[i] = (sample.counts[i] ?? 0) + 1;
    }
    sample.sum += value;
    sample.count += 1;
  }

  /**
   * The count and sum of one histogram for a label-set, for tests.
   */
  histogramValue(key: string, labels: MetricLabels = {}): { count: number; sum: number } | undefined {
    const definition = this.histogramDefs.get(key);
    if (!definition) return undefined;
    const id = `${definition.name}|${Object.keys(labels).sort().map((k) => `${k}=${labels[k] ?? ""}`).join(",")}`;
    const sample = this.histogramSamples.get(id);
    if (!sample) return undefined;
    return { count: sample.count, sum: sample.sum };
  }

  /** Forget every sample; the next render starts from zero. */
  reset(): void {
    this.samples.clear();
    this.histogramSamples.clear();
    this.seriesCount.clear();
  }

  /**
   * The registry in the Prometheus text exposition format (version 0.0.4).
   *
   * Every metric is announced with its HELP and TYPE lines, even when it has
   * no sample yet: a metric family without samples is valid, and it means a
   * scrape shows the whole set of names the service exports — so an alert on
   * a counter that has never been incremented does not look like a metric
   * that does not exist.
   *
   * Metrics are written in declaration order and samples in label order, so
   * two scrapes of an unchanged service produce byte-identical output.
   */
  render(): string {
    const lines: string[] = [];
    for (const definition of this.definitions.values()) {
      const samples = [...this.samples.values()]
        .filter((sample) => sample.definition.name === definition.name)
        .sort((a, b) => sampleKey(a.definition, a.labels).localeCompare(sampleKey(b.definition, b.labels)));
      lines.push(`# HELP ${definition.name} ${escapeHelp(definition.help)}`);
      lines.push(`# TYPE ${definition.name} ${definition.type}`);
      for (const sample of samples) {
        lines.push(`${definition.name}${renderLabels(sample.labels)} ${sample.value}`);
      }
    }

    // Histograms: each metric family is announced with its HELP/TYPE lines,
    // then each label-set emits its bucket, sum and count lines.
    for (const definition of this.histogramDefs.values()) {
      lines.push(`# HELP ${definition.name} ${escapeHelp(definition.help)}`);
      lines.push(`# TYPE ${definition.name} histogram`);
      const histSamples = [...this.histogramSamples.values()]
        .filter((s) => s.definition.name === definition.name)
        .sort((a, b) =>
          Object.keys(a.labels).sort().map((k) => `${k}=${a.labels[k]}`).join(",")
            .localeCompare(Object.keys(b.labels).sort().map((k) => `${k}=${b.labels[k]}`).join(",")),
        );
      for (const sample of histSamples) {
        const base = renderLabels(sample.labels);
        const baseParts = base.length > 0 ? base.slice(0, -1) : "{";
        const sep = base.length > 0 ? "," : "";
        for (let i = 0; i < definition.buckets.length; i++) {
          const le = String(definition.buckets[i]);
          lines.push(`${definition.name}_bucket${baseParts}${sep}le="${le}"} ${sample.counts[i] ?? 0}`);
        }
        lines.push(`${definition.name}_bucket${baseParts}${sep}le="+Inf"} ${sample.count}`);
        lines.push(`${definition.name}_sum${base} ${sample.sum}`);
        lines.push(`${definition.name}_count${base} ${sample.count}`);
      }
    }

    return lines.length > 0 ? `${lines.join("\n")}\n` : "";
  }
}

/**
 * The registry the service publishes.
 *
 * A module-level singleton, like the logger and the merchant summary cache:
 * the indexer, the keeper and the HTTP layer all need the same numbers, and
 * threading a registry through every constructor would only add ceremony.
 */
export const metrics = new MetricsRegistry();

/** What the gauges about the indexer are read from. */
export interface IndexerProgress {
  /** The ledger up to which events have been projected. */
  cursor: number;
  /** The latest ledger the RPC node reported; 0 until it has reported one. */
  latest: number;
  /**
   * Unix seconds when `latest` was last read; 0 when a pass has tried and none
   * has succeeded, absent or null when no pass has run in this process.
   */
  latestSeenAt?: number | null;
}

/**
 * Publish an indexer's progress.
 *
 * The indexer calls this after every pass, and the metrics endpoint calls it
 * again before it renders: the gauges then always describe the projection as
 * it stands, not as it stood after the last pass.
 *
 * Until the RPC has reported a ledger the lag is unknown, not zero, so the
 * progress gauges stay absent: a zero would read as "caught up" on an indexer
 * that has never reached the network, or in a process that does not run one.
 * `/health` and `/sync` answer `lag: null` in the same state.
 */
export function publishIndexerMetrics(progress: IndexerProgress, network: string): void {
  const labels = { network };
  if (progress.latestSeenAt != null) {
    metrics.set("indexer_latest_ledger_timestamp", progress.latestSeenAt, labels);
  }
  if (progress.latest <= 0) return;
  metrics.set("indexer_cursor", progress.cursor, labels);
  metrics.set("indexer_latest_ledger", progress.latest, labels);
  metrics.set("indexer_lag", Math.max(0, progress.latest - progress.cursor), labels);
}

/** What the business gauges are read from: one pass over the projection. */
export interface BusinessMetrics {
  /** Mandates whose status is `Active`. */
  activeMandates: number;
  /** Distinct merchants holding at least one active mandate. */
  activeMerchants: number;
  /**
   * Monthly recurring revenue: every active mandate with a positive period
   * normalised to a 30-day month. An amount is money, so it is the decimal
   * string of an exact sum — never a JavaScript number.
   */
  mrr: string;
}

/**
 * Read the projection's business numbers in one short, indexed statement.
 *
 * One scan of the active mandates serves all three gauges — the
 * `mandates_due(status, next_charge)` index answers the status filter, and
 * there is no join, no sort and no per-merchant grouping, because
 * `node:sqlite` is synchronous and runs on the API's event loop.
 *
 * The MRR uses the same arithmetic `/api/merchants/:address/summary`
 * reports — `amount × 2592000 / period` per active mandate with a positive
 * period, truncated per mandate — so a dashboard and the API agree. It is
 * summed here in bigint rather than in SQL: SQLite's `SUM` silently
 * promotes the result to a double as soon as `amount × 2592000` leaves int64
 * range (any mandate over ~35,500 units of the token), which would round the
 * very figures this gauge exists to chart. Money stays a string, end to end.
 */
export async function readBusinessMetrics(db: Storage): Promise<BusinessMetrics> {
  const rows = await db.all<{ merchant: string; amount: string; period: number }>(
    "SELECT merchant, amount, period FROM mandates WHERE status = 'Active'",
  );

  const month = BigInt(SECONDS_PER_MONTH);
  const merchants = new Set<string>();
  let mrr = 0n;
  for (const row of rows) {
    merchants.add(row.merchant);
    if (row.period <= 0) continue;
    // `String(...)` keeps the decimal digits exact for BigInt; a mandate
    // billed every 0 seconds contributes nothing, like the API's summary.
    mrr += (BigInt(String(row.amount)) * month) / BigInt(row.period);
  }
  return {
    activeMandates: rows.length,
    activeMerchants: merchants.size,
    mrr: mrr.toString(),
  };
}

/**
 * Publish the build-info gauge once at startup.
 *
 * The gauge is always 1; the labels carry the version, commit and Node.js
 * version so a Prometheus query can correlate scrapes with deployments:
 *
 *   payflow_build_info{version="0.2.0", commit="abc1234", node_version="v22.5.0"}
 *
 * Because `build_info` has `maxSeries: 1` only the first call takes effect.
 * Calling it repeatedly is therefore safe — the gauge is set once and stays.
 */
export function publishBuildInfo(info: { version: string; commit: string; nodeVersion: string }): void {
  metrics.set("build_info", 1, {
    version: info.version,
    commit: info.commit,
    node_version: info.nodeVersion,
  });
}

/**
 * Publish the projection's business gauges for one network.
 *
 * The indexer calls this after every pass, so the series follow the
 * projection as it grows; the metrics endpoint calls it again before it
 * renders, so a scrape sees the projection as it stands (and a deployment
 * whose API serves without an indexer still reports its own database).
 *
 * The gauges are labelled by `network` only — never by merchant, plan or
 * token — so the series count stays bounded however the business grows.
 *
 * A projection that cannot be read (a locked or corrupt database) is logged
 * and left for the next refresh: one bad scrape of business numbers must not
 * take the indexer loop down with it.
 */
export async function publishBusinessMetrics(db: Storage, network: string): Promise<void> {
  try {
    const business = await readBusinessMetrics(db);
    const labels = { network };
    metrics.set("active_mandates", business.activeMandates, labels);
    metrics.set("active_merchants", business.activeMerchants, labels);
    metrics.setAmount("mrr", business.mrr, labels);
  } catch (err) {
    logger.warn({ err, network }, "could not refresh the business metrics");
  }
}
