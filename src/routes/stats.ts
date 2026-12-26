import { Router } from "express";
import type { Storage } from "../lib/store/types.ts";
import { getProtocolStats, getProtocolStatsExtras } from "../lib/queries.ts";
import { tokenUnits } from "./merchants.ts";
import type { StatsResponse } from "./types.ts";
import { queryOnly } from "./validate.ts";

/** Window for /api/stats' recent-volume figure. */
const DAY_MS = 86_400_000;
/** Window for the 30-day volume figure. */
const THIRTY_DAYS_MS = 30 * DAY_MS;
/** How long a computed answer is reused. */
export const STATS_CACHE_TTL_MS = 60_000;

/** `GET /stats`, answered from a one-minute cache. `now` is a test seam. */
export function statsRouter(db: Storage, now: () => number = Date.now): Router {
  const r = Router();
  let cached: { body: StatsResponse; expiresAt: number } | null = null;
  let inflight: Promise<StatsResponse> | null = null;

  async function compute(): Promise<StatsResponse> {
    // Volume is gross: the merchant's net amount plus the protocol fee. The
    // windows use created_at, which is the close time of the ledger the
    // charge was emitted in -- the chain's clock, not the indexer's.
    const at = now();
    const [stats, extras] = await Promise.all([
      getProtocolStats(db, at - DAY_MS),
      getProtocolStatsExtras(db, at - THIRTY_DAYS_MS),
    ]);
    return {
      ...stats,
      total_active_mandates: stats.activeMandates,
      total_volume_usd_30d: tokenUnits(extras.volumeRaw30d),
      total_merchants: extras.totalMerchants,
      indexed_through_ledger: stats.lastIndexedLedger,
    };
  }

  r.get("/stats", queryOnly(), async (_req, res) => {
    if (cached === null || cached.expiresAt <= now()) {
      // Concurrent misses share one computation.
      inflight ??= compute().finally(() => {
        inflight = null;
      });
      cached = { body: await inflight, expiresAt: now() + STATS_CACHE_TTL_MS };
    }
    res.json(cached.body);
  });

  return r;
}
