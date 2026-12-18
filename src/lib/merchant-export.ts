/**
 * Full-state export of one merchant.
 *
 * `exportMerchant` produces a single JSON document as a sequence of lines, so
 * a caller can write it to a pipe or a file without holding the merchant's
 * history in memory: each table is read in keyset pages of `pageSize` rows
 * and one row is formatted at a time. The lines, joined with newlines, are one
 * valid JSON document; the newlines are insignificant whitespace.
 *
 * ### Format (`schemaVersion` 1)
 *
 * ```
 * {
 *   "schema": "payflow-merchant-export",
 *   "schemaVersion": 1,
 *   "network": "testnet",
 *   "merchant": "G...",
 *   "exportedAt": "2026-01-01T00:00:00.000Z",
 *   "profile": { ... } | null,
 *   "plans": [ ... ],
 *   "mandates": [ ... ],
 *   "charges": [ ... ],
 *   "analytics": { "churnEvents": [ ... ] }
 * }
 * ```
 *
 * Every row is the projection's own row for its table, with every column and
 * with amounts as the decimal strings the projection stores, so a future
 * importer can insert them back as they are. The top-level `schema` and
 * `schemaVersion` are the first keys; a change that an importer must know
 * about bumps the version.
 *
 * What it does not carry: tables derived from these (the plan subscriber
 * counts, summaries, caches), which are rebuilt from the rows; webhooks, whose
 * secrets must not leave the service; and raw chain events.
 */
import type { Storage } from "./store/types.ts";

/** The `schema` value of every export. */
export const EXPORT_SCHEMA = "payflow-merchant-export";

/** The format version. Bump it when an importer must change. */
export const EXPORT_SCHEMA_VERSION = 1;

/** Rows read per query. */
export const EXPORT_PAGE_SIZE = 500;

export interface ExportOptions {
  /** The merchant address whose state is exported. */
  merchant: string;
  /** The network the projection belongs to, recorded in the header. */
  network: string;
  /** When the export was taken. */
  exportedAt: Date;
  /** Rows per query; defaults to `EXPORT_PAGE_SIZE`. */
  pageSize?: number;
}

/** Read a table in keyset pages; query gets the last row of the previous page. */
async function* rowsOf(
  pageSize: number,
  query: (after: Record<string, unknown> | undefined) => Promise<Record<string, unknown>[]>,
): AsyncGenerator<Record<string, unknown>> {
  let last: Record<string, unknown> | undefined;
  for (;;) {
    const page = await query(last);
    for (const row of page) yield row;
    if (page.length < pageSize) return;
    last = page[page.length - 1];
  }
}

/**
 * Format rows as the lines of a JSON array body: one row per line, with a
 * trailing comma on every row but the last. Looks one row ahead, which is the
 * only buffering the export does.
 */
async function* arrayLines(rows: AsyncIterable<unknown>): AsyncGenerator<string> {
  let previous: unknown;
  let has = false;
  for await (const row of rows) {
    if (has) yield `${JSON.stringify(previous)},`;
    previous = row;
    has = true;
  }
  if (has) yield JSON.stringify(previous);
}

/** The lines of the export, in order. */
export async function* exportMerchant(
  db: Storage,
  options: ExportOptions,
): AsyncGenerator<string> {
  const { merchant } = options;
  const pageSize = options.pageSize ?? EXPORT_PAGE_SIZE;

  yield "{";
  yield `"schema":${JSON.stringify(EXPORT_SCHEMA)},`;
  yield `"schemaVersion":${EXPORT_SCHEMA_VERSION},`;
  yield `"network":${JSON.stringify(options.network)},`;
  yield `"merchant":${JSON.stringify(merchant)},`;
  yield `"exportedAt":${JSON.stringify(options.exportedAt.toISOString())},`;

  const profile = await db.get<Record<string, unknown>>(
    "SELECT * FROM merchant_profiles WHERE merchant = ?",
    [merchant],
  );
  yield `"profile":${JSON.stringify(profile ?? null)},`;

  yield '"plans":[';
  yield* arrayLines(
    rowsOf(pageSize, (after) =>
      db.all(
        `SELECT * FROM plans WHERE merchant = ? AND id > ? ORDER BY id LIMIT ?`,
        [merchant, after ? Number(after.id) : 0, pageSize],
      ),
    ),
  );
  yield "],";

  yield '"mandates":[';
  yield* arrayLines(
    rowsOf(pageSize, (after) =>
      db.all(
        `SELECT * FROM mandates WHERE merchant = ? AND id > ? ORDER BY id LIMIT ?`,
        [merchant, after ? Number(after.id) : 0, pageSize],
      ),
    ),
  );
  yield "],";

  // Charges are keyed on (tx_hash, mandate_id); page on the same pair.
  yield '"charges":[';
  yield* arrayLines(
    rowsOf(pageSize, (after) =>
      after === undefined
        ? db.all(
            `SELECT * FROM charges WHERE merchant = ? ORDER BY tx_hash, mandate_id LIMIT ?`,
            [merchant, pageSize],
          )
        : db.all(
            `SELECT * FROM charges
              WHERE merchant = ? AND (tx_hash > ? OR (tx_hash = ? AND mandate_id > ?))
              ORDER BY tx_hash, mandate_id LIMIT ?`,
            [merchant, String(after.tx_hash), String(after.tx_hash), Number(after.mandate_id), pageSize],
          ),
    ),
  );
  yield "],";

  yield '"analytics":{';
  yield '"churnEvents":[';
  yield* arrayLines(
    rowsOf(pageSize, (after) =>
      after === undefined
        ? db.all(
            `SELECT * FROM mandate_events WHERE merchant = ? ORDER BY mandate_id, slot LIMIT ?`,
            [merchant, pageSize],
          )
        : db.all(
            `SELECT * FROM mandate_events
              WHERE merchant = ? AND (mandate_id > ? OR (mandate_id = ? AND slot > ?))
              ORDER BY mandate_id, slot LIMIT ?`,
            [merchant, Number(after.mandate_id), Number(after.mandate_id), String(after.slot), pageSize],
          ),
    ),
  );
  yield "]";
  yield "}";
  yield "}";
}
