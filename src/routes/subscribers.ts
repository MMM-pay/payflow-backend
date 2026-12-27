import { Router } from "express";
import type { Storage } from "../lib/store/types.ts";
import {
  eraseSubscriberData,
  getSubscriberDashboard,
  getSubscriberExport,
  getSubscriberSummary,
  listSubscriberChargesAfter,
  listSubscriberUpcomingChargeMandates,
  listSubscriberUpcomingMandates,
  planTokensByIds,
  type ChargeKey,
} from "../lib/queries.ts";
import {
  addressSchema,
  daysSchema,
  present,
  queryOnly,
  unixSecondsSchema,
  validate,
} from "./validate.ts";
import { tokenFields } from "./helpers.ts";
import { tokenUnits } from "./merchants.ts";
import type { TokenMetadataService } from "../lib/tokens.ts";
import type {
  SubscriberDashboard,
  SubscriberUpcomingCharge,
  UpcomingCharge,
  UpcomingChargesResponse,
} from "./types.ts";
import { sendApiError } from "./errors.ts";
import { sessionOf, type Sep10Auth } from "./auth.ts";

const DAY_S = 86_400;
const DEFAULT_FORECAST_DAYS = 30;
const MAX_FORECAST_DAYS = 365;
const MAX_UPCOMING_PER_MANDATE = 400;
/** Charges `upcoming-charges` lists. */
export const UPCOMING_CHARGES_COUNT = 3;
/** Rows read per query while streaming the charges CSV. */
const CSV_PAGE = 500;
const CSV_HEADER = "date,merchant,plan,amount,fee,tx_hash";

function daysOf(raw: unknown, fallback = DEFAULT_FORECAST_DAYS): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(Math.trunc(n), MAX_FORECAST_DAYS);
}

/** Every route under `/subscribers/:address`. */
export function subscribersRouter(
  db: Storage,
  tokens: TokenMetadataService,
  auth?: Sep10Auth,
): Router {
  const r = Router();

  r.get("/subscribers/:address/summary", queryOnly(), async (req, res) => {
    const address = validate(req, res, "address", addressSchema, req.params.address);
    if (!address.ok) return;

    const body = await getSubscriberSummary(db, address.value);
    res.json(body);
  });

  /**
   * `GET /subscribers/:address/dashboard` (#222): active mandates, the next
   * charge of each and the vault balances, so a wallet home screen needs one
   * call instead of three. Public like the reads it combines; an address the
   * projection has never seen gets empty lists, not a 404.
   */
  r.get("/subscribers/:address/dashboard", queryOnly(), async (req, res) => {
    const address = validate(req, res, "address", addressSchema, req.params.address);
    if (!address.ok) return;

    const dashboard = await getSubscriberDashboard(
      db,
      address.value,
      Math.floor(Date.now() / 1000),
    );
    const planTokens = await planTokensByIds(db, dashboard.activeMandates.map((row) => row.plan_id));
    const body: SubscriberDashboard = {
      ...dashboard,
      activeMandates: await Promise.all(
        dashboard.activeMandates.map(async (mandate) => ({
          ...mandate,
          ...(await tokenFields(tokens, planTokens.get(mandate.plan_id))),
        })),
      ),
      nextCharges: await Promise.all(
        dashboard.nextCharges.map(async (charge) => ({
          ...charge,
          ...(await tokenFields(tokens, charge.token)),
        })),
      ),
      vaultBalances: await Promise.all(
        dashboard.vaultBalances.map(async (balance) => ({
          ...balance,
          ...(await tokenFields(tokens, balance.token)),
        })),
      ),
    };
    res.json(body);
  });

  /**
   * `GET /subscribers/:address/charges.csv?from=&to=`: every settled charge
   * paid by the subscriber, oldest first, as a CSV download for accounting.
   *
   * `amount` is what the subscriber paid (the charge amount plus the fee),
   * `fee` the protocol's share, each in token units with seven decimals and
   * computed as bigint. `plan` is the mandate's plan id. `date` is the
   * charge's ledger close time in ISO 8601 UTC. Rows are streamed a page at a
   * time, so neither the response nor a single query grows with the history.
   */
  r.get("/subscribers/:address/charges.csv", queryOnly("from", "to"), async (req, res) => {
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

    let after: ChargeKey | null = null;
    for (;;) {
      const rows = await listSubscriberChargesAfter(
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
        const fee = BigInt(row.fee);
        chunk += [
          new Date(row.created_at).toISOString(),
          row.merchant,
          row.plan_id ?? "",
          tokenUnits(BigInt(row.amount) + fee),
          tokenUnits(fee),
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

  /**
   * What this subscriber will be charged over the next `days`.
   *
   * Scheduling rule, matching the contract: a mandate is chargeable when
   * `next_charge <= now`, and a charge sets `next_charge = charge time + period`.
   * A due mandate is therefore projected at `now` — the keeper settles it as
   * soon as it can — and a future one at its `next_charge`; periods it is
   * already late for are not replayed, because the contract jumps to
   * `now + period` rather than walking the ones it skipped. Subsequent
   * occurrences step by `period` while they stay inside `[now, until)`.
   */
  r.get("/subscribers/:address/upcoming", queryOnly("days"), async (req, res) => {
    const address = validate(req, res, "address", addressSchema, req.params.address);
    if (!address.ok) return;
    const days = validate(req, res, "days", daysSchema.optional(), present(req.query.days));
    if (!days.ok) return;

    const subscriber = address.value;
    const window = daysOf(days.value);
    const now = Math.floor(Date.now() / 1000);
    const until = now + window * DAY_S;
    const mandates = await listSubscriberUpcomingMandates(db, subscriber);


    const upcoming: UpcomingCharge[] = [];
    let truncated = false;

    for (const m of mandates) {
      // max_charges of 0 means open-ended; otherwise the remaining allowance
      // caps the count, the same boundary /due uses to stop offering a
      // mandate for settlement.
      const remaining = m.max_charges > 0 ? Math.max(0, m.max_charges - m.charges_made) : Infinity;
      let at = Math.max(m.next_charge, now);
      let emitted = 0;
      while (emitted < remaining && at < until) {
        if (emitted === MAX_UPCOMING_PER_MANDATE) {
          truncated = true;
          break;
        }
        upcoming.push({ mandateId: m.id, merchant: m.merchant, amount: m.amount, at });
        emitted += 1;
        at += m.period;
      }
    }

    upcoming.sort((a, b) => a.at - b.at || a.mandateId - b.mandateId);
    let total = 0n;
    for (const charge of upcoming) total += BigInt(charge.amount);

    const body: UpcomingChargesResponse = {
      subscriber,
      days: window,
      now,
      until,
      upcoming,
      totalUpcoming: total.toString(),
      truncated,
      assumptions: [
        "Only Active mandates are projected; paused, cancelled, and completed mandates are excluded.",
        "A mandate already due is projected at `now` (the next keeper pass settles it), then every `period`; missed periods are not replayed, matching the contract, which sets next_charge = charge time + period.",
        "Occurrences fall in [now, until); one falling due exactly at `until` is excluded.",
        "`amount` is the gross per-charge the subscriber pays, the same figure the contract pulls from the vault; `totalUpcoming` sums the listed occurrences.",
        "A mandate with max_charges > 0 is projected only up to its remaining allowance (max_charges − charges_made).",
        "At most 400 occurrences per mandate are listed; `truncated` says when that cap clipped the output.",
        "Vault funding is not modelled; an underfunded vault will not settle on schedule.",
      ],
    };
    res.json(body);
  });

  /**
   * `GET /subscribers/:address/upcoming-charges`: the subscriber's next three
   * charges across every active mandate, soonest first.
   *
   * Uses the scheduling rule of `/upcoming`. The projection stores each
   * mandate's `next_charge` as unix seconds already (the indexer converts the
   * contract's value when it applies the event), so no ledger-to-time
   * conversion happens here. A mandate already due is listed at the current
   * time; later occurrences step by `period` and stop at the mandate's
   * remaining `max_charges`.
   */
  r.get("/subscribers/:address/upcoming-charges", queryOnly(), async (req, res) => {
    const address = validate(req, res, "address", addressSchema, req.params.address);
    if (!address.ok) return;

    const now = Math.floor(Date.now() / 1000);
    const mandates = await listSubscriberUpcomingChargeMandates(db, address.value);
    const upcoming: SubscriberUpcomingCharge[] = [];
    for (const m of mandates) {
      const remaining = m.max_charges > 0 ? Math.max(0, m.max_charges - m.charges_made) : Infinity;
      const count = Math.min(remaining, UPCOMING_CHARGES_COUNT);
      let at = Math.max(m.next_charge, now);
      for (let i = 0; i < count; i += 1) {
        upcoming.push({
          mandate_id: m.id,
          plan_name: m.plan_name ?? "",
          amount: m.amount,
          token: m.token ?? "",
          expected_at: at,
        });
        at += m.period;
      }
    }
    upcoming.sort((a, b) => a.expected_at - b.expected_at || a.mandate_id - b.mandate_id);
    res.json(upcoming.slice(0, UPCOMING_CHARGES_COUNT));
  });

  /**
   * `GET /subscribers/:address/export`: everything the backend holds about a
   * subscriber, in one JSON response suitable for a GDPR data-access request.
   *
   * The subscriber must authenticate: a valid SEP-10 JWT is required, and its
   * subject must equal the `:address` path parameter. A missing or expired
   * token is answered with 401; a token for a different account is answered
   * with 403.
   *
   * The response is a JSON file download (`Content-Disposition: attachment`)
   * so it can be saved directly by a browser. It contains mandates, settled
   * charges, keeper attempts, total paid, and the timestamp at which the
   * export was generated.
   */
  r.get("/subscribers/:address/export", queryOnly(), async (req, res) => {
    const address = validate(req, res, "address", addressSchema, req.params.address);
    if (!address.ok) return;

    const session = sessionOf(req, res, auth);
    if (!session.ok) return;
    if (session.value === null) {
      sendApiError(res, req, 401, "unauthorized", "A SEP-10 bearer token is required to export subscriber data.");
      return;
    }
    if (session.value !== address.value) {
      sendApiError(res, req, 403, "forbidden", "You may only export your own data.");
      return;
    }

    const body = await getSubscriberExport(db, address.value);
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="payflow-export-${address.value}.json"`,
    );
    res.json(body);
  });

  /**
   * `DELETE /subscribers/:address/data`: right-to-erasure (#459). Soft-deletes
   * the subscriber's rows in the read-side projection by stamping `erased_at`.
   * Aggregate accounting rows stay so merchant revenue does not move; every
   * subscriber-facing read excludes erased rows. Requires a valid SEP-10 JWT
   * whose subject is the address in the path. Nothing is changed on chain.
   */
  r.delete("/subscribers/:address/data", queryOnly(), async (req, res) => {
    const address = validate(req, res, "address", addressSchema, req.params.address);
    if (!address.ok) return;

    const session = sessionOf(req, res, auth);
    if (!session.ok) return;
    if (session.value === null) {
      sendApiError(res, req, 401, "unauthorized", "A SEP-10 bearer token is required to erase subscriber data.");
      return;
    }
    if (session.value !== address.value) {
      sendApiError(res, req, 403, "forbidden", "You may only erase your own data.");
      return;
    }

    res.setHeader("Cache-Control", "no-store");
    res.json(await eraseSubscriberData(db, address.value));
  });

  return r;
}
