/**
 * Cursor-paginated list queries for the remaining list endpoints (#215).
 *
 * Each function returns at most `limit` rows plus the sort key of the last
 * returned row when a further page exists, so the route can hand back an
 * opaque `nextCursor` and a client can walk the whole result set without
 * offsets, skips or repeats.
 */
import type { Storage } from "./store/types.ts";
import type {
  ChargeAttemptRow,
  ChargeRow,
  DueMandateRecord,
} from "../routes/types.ts";
import type { MerchantSubscriberAggregate } from "./queries.ts";

/** Sort key of a mandate charge in (ledger DESC, tx_hash DESC) order. */
export interface ChargeCursor {
  ledger: number;
  tx_hash: string;
}

/** Sort key of a merchant subscriber in (total_collected DESC, subscriber ASC) order. */
export interface SubscriberCursor {
  totalCollected: string;
  subscriber: string;
}

/** Sort key of a due mandate in (next_charge ASC, id ASC) order. */
export interface DueCursor {
  next_charge: number;
  id: number;
}

/** One page of a mandate's charges, newest first (by ledger, then tx hash). */
export async function listMandateChargesPage(
  db: Storage,
  mandateId: number,
  limit: number,
  from?: number,
  to?: number,
  cursor?: ChargeCursor,
): Promise<{ rows: ChargeRow[]; nextCursor: ChargeCursor | null }> {
  const where = ["mandate_id = ?", "erased_at IS NULL"];
  const args: unknown[] = [mandateId];
  if (from !== undefined) {
    where.push("created_at >= ?");
    args.push(from * 1000);
  }
  if (to !== undefined) {
    where.push("created_at < ?");
    args.push((to + 1) * 1000);
  }
  if (cursor !== undefined) {
    where.push("(ledger < ? OR (ledger = ? AND tx_hash < ?))");
    args.push(cursor.ledger, cursor.ledger, cursor.tx_hash);
  }
  args.push(limit + 1);
  const rows = await db.all<ChargeRow>(
    `SELECT * FROM charges WHERE ${where.join(" AND ")} ORDER BY ledger DESC, tx_hash DESC LIMIT ?`,
    args,
  );
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const last = page[page.length - 1];
  return {
    rows: page,
    nextCursor: hasMore && last ? { ledger: last.ledger, tx_hash: last.tx_hash } : null,
  };
}

/** One page of a mandate's keeper charge attempts, newest first by id. */
export async function listChargeAttemptsPage(
  db: Storage,
  mandateId: number,
  limit: number,
  cursor?: number,
): Promise<{ rows: ChargeAttemptRow[]; nextCursorId: number | null }> {
  const where = ["mandate_id = ?"];
  const args: unknown[] = [mandateId];
  if (cursor !== undefined) {
    where.push("id < ?");
    args.push(cursor);
  }
  args.push(limit + 1);
  const rows = await db.all<{
    id: number;
    mandate_id: number;
    attempted_at: number;
    result: ChargeAttemptRow["result"];
    error_code: string | null;
    tx_hash: string | null;
    shortfall: string | null;
    failures: number;
    retry_at: number | null;
  }>(
    `SELECT id, mandate_id, attempted_at, result, error_code, tx_hash, shortfall, failures, retry_at
       FROM charge_attempts
      WHERE ${where.join(" AND ")} AND erased_at IS NULL
      ORDER BY id DESC
      LIMIT ?`,
    args,
  );
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const mapped = page.map((row) => ({
    id: row.id,
    mandateId: row.mandate_id,
    attemptedAt: row.attempted_at,
    result: row.result,
    errorCode: row.error_code,
    txHash: row.tx_hash,
    ...(row.shortfall === null ? {} : { shortfall: row.shortfall }),
    failures: row.failures,
    retryAt: row.retry_at,
  }));
  const last = mapped[mapped.length - 1];
  return {
    rows: mapped,
    nextCursorId: hasMore && last ? last.id : null,
  };
}

/** One page of a merchant's subscribers, by lifetime value descending. */
export async function listMerchantSubscribersPage(
  db: Storage,
  merchant: string,
  limit: number,
  cursor?: SubscriberCursor,
): Promise<{ rows: MerchantSubscriberAggregate[]; nextCursor: SubscriberCursor | null }> {
  const args: unknown[] = [merchant];
  let having = "";
  if (cursor !== undefined) {
    having =
      `HAVING (COALESCE(SUM(CAST(c.amount AS INTEGER)), 0) < CAST(? AS INTEGER)` +
      ` OR (COALESCE(SUM(CAST(c.amount AS INTEGER)), 0) = CAST(? AS INTEGER) AND m.subscriber > ?))`;
    args.push(cursor.totalCollected, cursor.totalCollected, cursor.subscriber);
  }
  args.push(limit + 1);
  const rows = await db.all<{
    subscriber: string;
    mandate_count: number;
    charge_count: number;
    total_collected: bigint;
  }>(
    // The address is a bound parameter, so no request data reaches the SQL text.
    `SELECT m.subscriber AS subscriber,
            COUNT(DISTINCT m.id) AS mandate_count,
            COUNT(c.tx_hash) AS charge_count,
            COALESCE(SUM(CAST(c.amount AS INTEGER)), 0) AS total_collected
       FROM mandates m
       LEFT JOIN charges c ON c.mandate_id = m.id AND c.merchant = m.merchant
      WHERE m.merchant = ? AND m.erased_at IS NULL
      GROUP BY m.subscriber
      ${having}
      ORDER BY total_collected DESC, m.subscriber
      LIMIT ?`,
    args,
  );
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const mapped = page.map((row) => ({
    subscriber: row.subscriber,
    mandateCount: Number(row.mandate_count),
    chargeCount: Number(row.charge_count),
    totalCollected: BigInt(row.total_collected),
  }));
  const last = mapped[mapped.length - 1];
  return {
    rows: mapped,
    nextCursor:
      hasMore && last
        ? { totalCollected: last.totalCollected.toString(), subscriber: last.subscriber }
        : null,
  };
}

/** One page of due mandates, earliest next_charge first, ties by mandate id. */
export async function listDueMandatesPage(
  db: Storage,
  now: number,
  limit: number,
  cursor?: DueCursor,
): Promise<{ rows: DueMandateRecord[]; nextCursor: DueCursor | null }> {
  const args: unknown[] = [now];
  let after = "";
  if (cursor !== undefined) {
    after = "AND (next_charge > ? OR (next_charge = ? AND id > ?))";
    args.push(cursor.next_charge, cursor.next_charge, cursor.id);
  }
  args.push(limit + 1);
  const rows = await db.all<DueMandateRecord>(
    `SELECT id, subscriber, merchant, plan_id, next_charge, amount
       FROM mandates
      WHERE status = 'Active' AND next_charge <= ?
        AND erased_at IS NULL
        AND (max_charges = 0 OR charges_made < max_charges)
        ${after}
      ORDER BY next_charge ASC, id ASC
      LIMIT ?`,
    args,
  );
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const last = page[page.length - 1];
  return {
    rows: page,
    nextCursor:
      hasMore && last ? { next_charge: last.next_charge, id: last.id } : null,
  };
}
