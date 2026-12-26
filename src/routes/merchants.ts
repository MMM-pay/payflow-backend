import { Router } from "express";
import type { Storage } from "../lib/store/types.ts";
import {
  getMerchantProfile,
  getMerchantAnalytics,
  getMerchantSummary,
  listMerchantChargesAfter,
  listMerchantForecastMandates,
  listMerchantUnpaidMandates,
  getMerchantChurn,
  getMerchantCohorts,
  getMerchantRevenue,
  getMerchantVolume,
  listMerchantTokenRevenue,
} from "../lib/queries.ts";
import { listMerchantSubscribersPage } from "../lib/pagination.ts";
import { DAY_S, getDailyActiveSubscribers } from "../lib/active-subscribers.ts";
import { churnBucketSize } from "../lib/churn.ts";
import { sendApiError } from "./errors.ts";
import type {
  DailyActiveSubscribers,
  ForecastResponse,
  MerchantChurnResponse,
  MerchantCohortsResponse,
  MerchantAnalyticsResponse,
  MerchantProfile,
  MerchantRevenueResponse,
  MerchantSubscribersResponse,
  MerchantSummary,
  MerchantUnpaidResponse,
  VolumePoint,
} from "./types.ts";
import {
  decodeSortCursor,
  DEFAULT_REVENUE_BUCKETS,
  encodeSortCursor,
  limitOf,
  MAX_CHURN_BUCKETS,
  MAX_REVENUE_BUCKETS,
  MAX_VOLUME_POINTS,
} from "./helpers.ts";
import { z } from "zod";
import {
  addressSchema,
  bucketSchema,
  contractIdSchema,
  dateBoundSchema,
  daysSchema,
  granularitySchema,
  limitSchema,
  present,
  queryOnly,
  unixSecondsSchema,
  validate,
} from "./validate.ts";

import type { CacheStore } from "../lib/cache.ts";
import { MemoryCache } from "../lib/cache.ts";

/**
 * Cache for merchant summary responses. Defaults to a bounded in-memory LRU;
 * a Redis-backed CacheStore can be injected for multi-instance deployments.
 */
export class MerchantSummaryCache {
  private readonly store: CacheStore<MerchantSummary>;
  readonly memory: MemoryCache<MerchantSummary> | undefined;

  constructor(store?: CacheStore<MerchantSummary> | number) {
    if (typeof store === "number" || store === undefined) {
      const mem = new MemoryCache<MerchantSummary>(typeof store === "number" ? store : 1_000);
      this.store = mem;
      this.memory = mem;
    } else {
      this.store = store;
      this.memory = store instanceof MemoryCache ? store : undefined;
    }
  }

  async get(merchant: string): Promise<MerchantSummary | undefined> {
    return this.store.get(merchant);
  }

  async set(merchant: string, summary: MerchantSummary, ttlMs?: number): Promise<void> {
    await this.store.set(merchant, summary, ttlMs);
  }

  async invalidate(merchant: string): Promise<void> {
    await this.store.delete(merchant);
  }

  async clear(): Promise<void> {
    await this.store.clear();
  }

  get size(): number {
    return this.memory?.size ?? 0;
  }
}

export const defaultMerchantSummaryCache = new MerchantSummaryCache();

/** Rows read per query while streaming the charges CSV. */
const CSV_PAGE = 500;
/** Every token Payflow settles in has seven decimals, as XLM does. */
const TOKEN_DECIMALS = 7n;
const TOKEN_SCALE = 10n ** TOKEN_DECIMALS;

/** A smallest-unit amount in token units with seven decimals: 12500000 → 1.2500000. */
export function tokenUnits(raw: bigint): string {
  const sign = raw < 0n ? "-" : "";
  const abs = raw < 0n ? -raw : raw;
  const fraction = (abs % TOKEN_SCALE).toString().padStart(Number(TOKEN_DECIMALS), "0");
  return `${sign}${abs / TOKEN_SCALE}.${fraction}`;
}

const CSV_HEADER = "date,mandate,subscriber,gross,fee,net,tx_hash";

/** Cursor for the subscriber list: the last row's (total collected, address). */
const subscriberCursorSchema = z.string().transform((value, ctx) => {
  const d = decodeSortCursor(value);
  if (
    !d ||
    typeof d.totalCollected !== "string" ||
    !/^\d+$/.test(d.totalCollected) ||
    typeof d.subscriber !== "string"
  ) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "must be a cursor returned by the API" });
    return z.NEVER;
  }
  return { totalCollected: d.totalCollected, subscriber: d.subscriber };
});
/** Longest forecast horizon, to keep the arithmetic bounded. */
const MAX_FORECAST_DAYS = 365;
/** Longest trailing window accepted for the merchant churn rate. */
const MAX_CHURN_WINDOW_DAYS = 3_650;
/** Buckets reported by the churn endpoint, and cohorts by the cohort endpoint, when the caller does not say. */
const DEFAULT_CHURN_BUCKETS = 12;
/** Longest range the daily active subscriber report covers. */
const MAX_DAU_DAYS = 90;
/** Days it reports when the caller gives no `from`. */
const DEFAULT_DAU_DAYS = 30;
const churnWindowDaysSchema = daysSchema.refine(
  (days) => days <= MAX_CHURN_WINDOW_DAYS,
  `must be at most ${MAX_CHURN_WINDOW_DAYS}`,
);

function daysOf(raw: unknown, fallback = 30): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(Math.trunc(n), MAX_FORECAST_DAYS);
}

/**
 * How many times a mandate will charge in [from, to).
 *
 * Occurrences are `next_charge + k × period`; a `max_charges` of 0 means the
 * mandate never expires, otherwise the remaining allowance caps the count.
 * Occurrences before `from` are not re-counted here: a charge already due is
 * the keeper's business, not a projection.
 */
function occurrencesIn(
  m: { next_charge: number; period: number; charges_made: number; max_charges: number },
  from: number,
  to: number,
): number {
  if (m.period <= 0 || to <= from) return 0;
  const kStart = m.next_charge < from ? Math.ceil((from - m.next_charge) / m.period) : 0;
  let kEnd = Math.floor((to - 1 - m.next_charge) / m.period);
  if (m.max_charges > 0) kEnd = Math.min(kEnd, m.max_charges - m.charges_made - 1);
  return kEnd < kStart ? 0 : kEnd - kStart + 1;
}

/** `GET /merchants/:address/summary`. */
export function merchantsRouter(
  db: Storage,
  cache: MerchantSummaryCache = defaultMerchantSummaryCache,
  defaultToken?: string,
): Router {
  const r = Router();

  r.get("/merchants/:address/summary", queryOnly(), async (req, res) => {
    const address = validate(req, res, "address", addressSchema, req.params.address);
    if (!address.ok) return;

    const cacheKey = defaultToken ? `${address.value}:${defaultToken}` : address.value;
    const cached = await cache.get(cacheKey);
    if (cached !== undefined) {
      res.json(cached);
      return;
    }

    const body = await getMerchantSummary(db, address.value, defaultToken);
    await cache.set(cacheKey, body);
    res.json(body);
  });

  r.get("/merchants/:address/analytics", queryOnly(), async (req, res) => {
    const address = validate(req, res, "address", addressSchema, req.params.address);
    if (!address.ok) return;

    const body: MerchantAnalyticsResponse = await getMerchantAnalytics(db, address.value);
    res.setHeader("Cache-Control", "no-store");
    res.json(body);
  });

  /**
   * `GET /merchants/:address/profile`: the display name and URL the merchant
   * last set through the plan registry's `set_profile`. Self-declared: the
   * contract does not verify either, so neither does this route.
   */
  r.get("/merchants/:address/profile", queryOnly(), async (req, res) => {
    const address = validate(req, res, "address", addressSchema, req.params.address);
    if (!address.ok) return;

    const body: MerchantProfile | undefined = await getMerchantProfile(db, address.value);
    if (!body) {
      sendApiError(res, req, 404, "profile_not_found");
      return;
    }
    res.json(body);
  });

  /**
   * `GET /merchants/:address/unpaid`: the merchant's due mandates whose last
   * known vault balance cannot cover the charge, with the shortfall and how
   * long each has been due, longest overdue first. The same funded test as
   * `/due`, so the balance can trail the chain the same way.
   */
  r.get("/merchants/:address/unpaid", queryOnly("limit"), async (req, res) => {
    const address = validate(req, res, "address", addressSchema, req.params.address);
    if (!address.ok) return;
    const limit = validate(req, res, "limit", limitSchema.optional(), present(req.query.limit));
    if (!limit.ok) return;

    const now = Math.floor(Date.now() / 1000);
    const body: MerchantUnpaidResponse = {
      merchant: address.value,
      now,
      unpaid: await listMerchantUnpaidMandates(db, address.value, now, limitOf(limit.value)),
    };
    res.json(body);
  });

  /** The merchant's distinct subscribers, grouped by lifetime value. */
  r.get("/merchants/:address/subscribers", queryOnly("limit", "cursor"), async (req, res) => {
    const address = validate(req, res, "address", addressSchema, req.params.address);
    if (!address.ok) return;
    const limit = validate(req, res, "limit", limitSchema.optional(), present(req.query.limit));
    if (!limit.ok) return;
    const cursor = validate(
      req,
      res,
      "cursor",
      subscriberCursorSchema.optional(),
      present(req.query.cursor),
    );
    if (!cursor.ok) return;

    const page = await listMerchantSubscribersPage(
      db,
      address.value,
      limitOf(limit.value),
      cursor.value,
    );
    const body: MerchantSubscribersResponse = {
      merchant: address.value,
      subscribers: page.rows.map(
        (sub) => {
          // A charge's amount is the merchant's share, so the collected sum
          // is already the lifetime value net of fee.
          const ltv = sub.totalCollected.toString();
          return { ...sub, totalCollected: ltv, ltv };
        },
      ),
      nextCursor: page.nextCursor === null ? null : encodeSortCursor(page.nextCursor),
    };
    res.json(body);
  });

  /**
   * `GET /merchants/:address/cohorts?bucket=month`: mandates grouped by the
   * bucket they started in, with the share still active after each later
   * bucket. Both the cohort and the departures follow ledger close times;
   * `limit` keeps the most recent cohorts.
   */
  r.get("/merchants/:address/cohorts", queryOnly("bucket", "limit"), async (req, res) => {
    const address = validate(req, res, "address", addressSchema, req.params.address);
    if (!address.ok) return;
    const bucket = validate(req, res, "bucket", bucketSchema.optional(), present(req.query.bucket));
    if (!bucket.ok) return;
    const limit = validate(req, res, "limit", limitSchema.optional(), present(req.query.limit));
    if (!limit.ok) return;

    const body: MerchantCohortsResponse = await getMerchantCohorts(
      db,
      address.value,
      churnBucketSize(bucket.value),
      Math.min(limitOf(limit.value, DEFAULT_CHURN_BUCKETS), MAX_CHURN_BUCKETS),
      Math.floor(Date.now() / 1000),
    );
    res.json(body);
  });

  /**
   * `GET /merchants/:address/dau?from=&to=`: distinct subscribers with an
   * active mandate on each UTC day, oldest first, days without any included.
   *
   * The range is half-open and at most 90 days long. `to` defaults to now and
   * `from` to 30 days ending with `to`'s day. Days that have not begun are
   * left out: nobody knows yet who will be active on them.
   */
  r.get("/merchants/:address/dau", queryOnly("from", "to"), async (req, res) => {
    const address = validate(req, res, "address", addressSchema, req.params.address);
    if (!address.ok) return;
    const from = validate(req, res, "from", dateBoundSchema("from").optional(), present(req.query.from));
    if (!from.ok) return;
    const to = validate(req, res, "to", dateBoundSchema("to").optional(), present(req.query.to));
    if (!to.ok) return;

    const now = Math.floor(Date.now() / 1000);
    const end = to.value ?? now;
    const start =
      from.value ?? Math.max(0, (Math.floor((end - 1) / DAY_S) - DEFAULT_DAU_DAYS + 1) * DAY_S);
    // A `from` in the future without a `to` is a valid, empty range.
    if (to.value !== undefined && end <= start) {
      sendApiError(res, req, 400, "invalid_request", undefined, [
        { path: "to", message: "must be after from" },
      ]);
      return;
    }
    if (end - start > MAX_DAU_DAYS * DAY_S) {
      sendApiError(res, req, 400, "invalid_request", undefined, [
        { path: "from", message: `the range must be at most ${MAX_DAU_DAYS} days` },
      ]);
      return;
    }

    const body: DailyActiveSubscribers[] = await getDailyActiveSubscribers(
      db,
      address.value,
      start,
      Math.min(end, now),
    );
    res.json(body);
  });

  /**
   * `GET /merchants/:address/churn?bucket=month&days=30`: how many mandates
   * started and departed in each time bucket, plus cancellations over the
   * trailing window divided by mandates active at its start.
   *
   * `bucket` picks the period (`day`, `week` or `month`; `month` by default)
   * and `limit` how many of the most recent buckets to report. `days` selects
   * the trailing rate window (30 by default; at most 3,650). The counts are
   * bucketed by ledger close time, so they are the chain's own history rather
   * than the indexer's view of it.
   */
  r.get("/merchants/:address/churn", queryOnly("bucket", "limit", "days"), async (req, res) => {
    const address = validate(req, res, "address", addressSchema, req.params.address);
    if (!address.ok) return;
    const bucket = validate(req, res, "bucket", bucketSchema.optional(), present(req.query.bucket));
    if (!bucket.ok) return;
    const limit = validate(req, res, "limit", limitSchema.optional(), present(req.query.limit));
    if (!limit.ok) return;
    const days = validate(
      req,
      res,
      "days",
      churnWindowDaysSchema.optional(),
      present(req.query.days),
    );
    if (!days.ok) return;

    const body: MerchantChurnResponse = await getMerchantChurn(
      db,
      address.value,
      churnBucketSize(bucket.value),
      Math.min(limitOf(limit.value, DEFAULT_CHURN_BUCKETS), MAX_CHURN_BUCKETS),
      days.value ?? 30,
    );
    res.json(body);
  });

  /**
   * `GET /merchants/:address/revenue?bucket=day|week&from=&to=`: what the
   * merchant took in, what the protocol took and what was left, over time.
   *
   * The buckets are calendar periods in UTC, taken from the close time of
   * the ledger each charge was emitted in, so the report is the chain's own
   * history rather than the indexer's view of it. `from` and `to` bound the
   * range in unix seconds; without them the report covers the merchant's
   * whole history.
   */
  r.get("/merchants/:address/revenue", queryOnly("bucket", "from", "to", "limit"), async (req, res) => {
    const address = validate(req, res, "address", addressSchema, req.params.address);
    if (!address.ok) return;
    const bucket = validate(req, res, "bucket", bucketSchema.optional(), present(req.query.bucket));
    if (!bucket.ok) return;
    const from = validate(req, res, "from", unixSecondsSchema.optional(), present(req.query.from));
    if (!from.ok) return;
    const to = validate(req, res, "to", unixSecondsSchema.optional(), present(req.query.to));
    if (!to.ok) return;
    const limit = validate(req, res, "limit", limitSchema.optional(), present(req.query.limit));
    if (!limit.ok) return;

    const body: MerchantRevenueResponse = await getMerchantRevenue(
      db,
      address.value,
      churnBucketSize(bucket.value),
      from.value,
      to.value,
      limit.value === undefined
        ? DEFAULT_REVENUE_BUCKETS
        : Math.min(limit.value, MAX_REVENUE_BUCKETS),
    );
    res.json(body);
  });

  /**
   * `GET /merchants/:address/volume?token=&from=&to=&granularity=day`: how
   * much of each token the merchant billed over time, as an array of
   * `{ date, token, volume }`.
   *
   * `volume` is the gross amount (charge plus protocol fee) of the settled
   * charges in the bucket, in the token's smallest unit. `granularity` is
   * `hour`, `day` (the default) or `week`; the buckets are UTC calendar
   * periods of the ledger close time. `token` keeps one token, `from` and
   * `to` bound the range in unix seconds (half-open) and `limit` keeps the
   * most recent points. Only buckets with charges appear.
   */
  r.get(
    "/merchants/:address/volume",
    queryOnly("token", "from", "to", "granularity", "limit"),
    async (req, res) => {
      const address = validate(req, res, "address", addressSchema, req.params.address);
      if (!address.ok) return;
      const token = validate(req, res, "token", contractIdSchema.optional(), present(req.query.token));
      if (!token.ok) return;
      const from = validate(req, res, "from", unixSecondsSchema.optional(), present(req.query.from));
      if (!from.ok) return;
      const to = validate(req, res, "to", unixSecondsSchema.optional(), present(req.query.to));
      if (!to.ok) return;
      const granularity = validate(
        req,
        res,
        "granularity",
        granularitySchema.optional(),
        present(req.query.granularity),
      );
      if (!granularity.ok) return;
      const limit = validate(req, res, "limit", limitSchema.optional(), present(req.query.limit));
      if (!limit.ok) return;
      if (from.value !== undefined && to.value !== undefined && to.value <= from.value) {
        sendApiError(res, req, 400, "invalid_request", undefined, [
          { path: "to", message: "must be after from" },
        ]);
        return;
      }

      const body: VolumePoint[] = await getMerchantVolume(
        db,
        address.value,
        granularity.value ?? "day",
        { token: token.value, from: from.value, to: to.value },
        limit.value === undefined
          ? MAX_VOLUME_POINTS
          : Math.min(limit.value, MAX_VOLUME_POINTS),
      );
      res.json(body);
    },
  );

  /**
   * `GET /merchants/:address/charges.csv?from=&to=`: every settled charge
   * for the merchant, oldest first, as a CSV download for accounting.
   *
   * `gross` is what the subscriber paid, `fee` the protocol's share and
   * `net` what the merchant kept (gross − fee = net), each in token units
   * with seven decimals and computed as bigint. `date` is the charge's
   * ledger close time in ISO 8601 UTC. Rows are streamed a page at a time,
   * so neither the response nor a single query grows with the history.
   */
  r.get("/merchants/:address/charges.csv", queryOnly("from", "to"), async (req, res) => {
    const address = validate(req, res, "address", addressSchema, req.params.address);
    if (!address.ok) return;
    const from = validate(req, res, "from", unixSecondsSchema.optional(), present(req.query.from));
    if (!from.ok) return;
    const to = validate(req, res, "to", unixSecondsSchema.optional(), present(req.query.to));
    if (!to.ok) return;

    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="payflow-charges-${address.value}.csv"`,
    );
    res.write(`${CSV_HEADER}\r\n`);

    let after: Parameters<typeof listMerchantChargesAfter>[2] = null;
    for (;;) {
      const rows = await listMerchantChargesAfter(
        db,
        address.value,
        after,
        CSV_PAGE,
        from.value === undefined ? undefined : from.value * 1000,
        to.value === undefined ? undefined : to.value * 1000,
      );
      if (rows.length === 0) break;
      let chunk = "";
      for (const row of rows) {
        const net = BigInt(row.amount);
        const fee = BigInt(row.fee);
        chunk += [
          new Date(row.created_at).toISOString(),
          row.mandate_id,
          row.subscriber,
          tokenUnits(net + fee),
          tokenUnits(fee),
          tokenUnits(net),
          row.tx_hash,
        ].join(",") + "\r\n";
      }
      // Respect backpressure from a slow client, and stop if it went away.
      if (!res.write(chunk)) {
        await new Promise<void>((resolve) => {
          const done = (): void => {
            res.off("drain", done);
            res.off("close", done);
            resolve();
          };
          res.on("drain", done);
          res.on("close", done);
        });
      }
      if (res.destroyed) return;
      if (rows.length < CSV_PAGE) break;
      after = rows[rows.length - 1]!;
    }
    res.end();
  });

  /** Projected charges over the next `days`, net of the protocol fee. */
  r.get("/merchants/:address/forecast", queryOnly("days", "from"), async (req, res) => {
    const address = validate(req, res, "address", addressSchema, req.params.address);
    if (!address.ok) return;
    const days = validate(req, res, "days", daysSchema.optional(), present(req.query.days));
    if (!days.ok) return;

    const window = daysOf(days.value);
    const fromParam = validate(req, res, "from", unixSecondsSchema.optional(), present(req.query.from));
    if (!fromParam.ok) return;
    const from = fromParam.value ?? Math.floor(Date.now() / 1000);
    const to = from + window * DAY_S;

    const mandates = await listMerchantForecastMandates(db, address.value);

    let net = 0n;
    let counted = 0;
    for (const m of mandates) {
      const occurrences = occurrencesIn(m, from, to);
      if (occurrences === 0) continue;
      const perCharge = (BigInt(m.amount) * BigInt(10_000 - m.fee_bps)) / 10_000n;
      net += perCharge * BigInt(occurrences);
      counted += 1;
    }

    const body: ForecastResponse = {
      merchant: address.value,
      days: window,
      from,
      to,
      forecast: net.toString(),
      mandateCount: counted,
      assumptions: [
        "Only Active mandates are projected; paused, cancelled, and completed mandates are excluded.",
        "Charges count where they fall due in [from, to); one falling due exactly at `to` is excluded.",
        "Charges already due before `from` are not counted here — see /api/due and the charge history.",
        "Each occurrence is net of the mandate's fee_bps: amount × (10000 − fee_bps) ÷ 10000.",
        "Vault funding is not modelled; an underfunded vault will not settle on schedule.",
        "A mandate with max_charges > 0 stops being projected once charges_made reaches the cap.",
      ],
    };
    res.json(body);
  });

  /**
   * `GET /merchants/:address/revenue/tokens`: revenue split per settlement
   * token for merchants running multi-token catalogues.
   *
   * Returns the total collected amount and MRR (monthly recurring revenue)
   * broken down by token, drawn from settled charges and active mandates.
   */
  r.get("/merchants/:address/revenue/tokens", async (req, res) => {
    const address = validate(req, res, "address", addressSchema, req.params.address);
    if (!address.ok) return;

    const body = await listMerchantTokenRevenue(db, address.value);
    res.json({ tokens: body });
  });

  return r;
}
