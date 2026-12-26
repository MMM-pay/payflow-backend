/**
 * Daily active subscribers of a merchant (#456).
 *
 * A subscriber counts on a UTC day when at least one of their mandates with
 * the merchant was active for any part of it. Activity is replayed from
 * `mandate_timeline`, which keeps every pause and resume; `mandate_events`
 * only keeps a mandate's start and departure and would count paused days.
 */

import type { Storage } from "./store/types.ts";
import type { DailyActiveSubscribers } from "../routes/types.ts";

export const DAY_S = 86_400;

interface LifecycleEvent {
  mandate_id: number;
  subscriber: string;
  kind: string;
  at: number;
  details: string;
}

/** Whether a lifecycle event leaves its mandate active. */
function activates(event: LifecycleEvent): boolean {
  if (event.kind === "subscribed") return true;
  if (event.kind !== "pause_changed") return false;
  return (JSON.parse(event.details) as { paused?: unknown }).paused !== true;
}

/**
 * One entry per UTC day touched by [from, to), oldest first, zeros included.
 *
 * Counts use the chain's clock (ledger close times). Subscribers who exercised
 * right-to-erasure still count: no address leaves this function, and aggregate
 * figures are kept across an erasure like the other merchant reports.
 *
 * Mandates that departed before the range are skipped in SQL by primary key,
 * so the rows read are the lifecycle events of mandates that can matter, and
 * the walk is O(rows + mandates x days).
 */
export async function getDailyActiveSubscribers(
  db: Storage,
  merchant: string,
  from: number,
  to: number,
): Promise<DailyActiveSubscribers[]> {
  if (to <= from) return [];
  const firstDay = Math.floor(from / DAY_S);
  const lastDay = Math.floor((to - 1) / DAY_S);
  const days = Array.from({ length: lastDay - firstDay + 1 }, () => new Set<string>());

  // A mandate's `subscribed` sorts first within its ledger, so a pause in the
  // same ledger is applied after the start whatever their hashes.
  const events = await db.all<LifecycleEvent>(
    `SELECT t.mandate_id AS mandate_id, m.subscriber AS subscriber,
            t.kind AS kind, t.at AS at, t.details AS details
       FROM mandates m
       JOIN mandate_timeline t ON t.mandate_id = m.id
      WHERE m.merchant = ?
        AND t.kind IN ('subscribed', 'pause_changed', 'cancelled', 'mandate_ended', 'mandate_completed')
        AND t.at < ?
        AND NOT EXISTS (
          SELECT 1 FROM mandate_events d
           WHERE d.mandate_id = m.id AND d.slot = 'departure' AND d.at < ?
        )
      ORDER BY t.mandate_id, t.ledger,
               CASE WHEN t.kind = 'subscribed' THEN 0 ELSE 1 END, t.tx_hash, t.kind`,
    [merchant, to, firstDay * DAY_S],
  );

  /** Count `subscriber` on every reported day that [start, end) touches. */
  const mark = (subscriber: string, start: number, end: number): void => {
    const first = Math.floor(start / DAY_S);
    // An end at midnight does not touch the day it opens, but a mandate that
    // stopped in the second it started was still active on that day.
    const last = Math.max(first, Math.floor((end - 1) / DAY_S));
    for (let day = Math.max(first, firstDay); day <= Math.min(last, lastDay); day += 1) {
      days[day - firstDay]!.add(subscriber);
    }
  };

  let activeSince: number | null = null;
  for (const [i, event] of events.entries()) {
    if (activates(event)) {
      activeSince ??= event.at;
    } else if (activeSince !== null) {
      mark(event.subscriber, activeSince, event.at);
      activeSince = null;
    }
    // The mandate's last event before `to`: an open interval runs to the end.
    if (events[i + 1]?.mandate_id !== event.mandate_id) {
      if (activeSince !== null) mark(event.subscriber, activeSince, to);
      activeSince = null;
    }
  }

  return days.map((subscribers, i) => ({
    date: new Date((firstDay + i) * DAY_S * 1000).toISOString().slice(0, 10),
    active_subscribers: subscribers.size,
  }));
}
