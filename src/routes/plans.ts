import { Router } from "express";
import type { Storage } from "../lib/store/types.ts";
import {
  getPlanById,
  getPlanFunnel,
  getPlanStats,
  getPlansByIds,
  listPlans,
  listPlansBySubscribers,
  merchantNamesByAddress,
  planChargeSuccessRates,
  recordPlanView,
} from "../lib/queries.ts";
import type { TokenMetadataService } from "../lib/tokens.ts";
import { nextCursorOf, tokenFields, withPagination } from "./helpers.ts";
import { sendApiError } from "./errors.ts";
import {
  addressSchema,
  batchIdSchema,
  idSchema,
  present,
  queryOnly,
  unixSecondsSchema,
  validate,
} from "./validate.ts";
import { z } from "zod";
import type { BatchPlansResponse, PlanFunnelResponse, PlanPage, PlanRow, PlanStatsResponse } from "./types.ts";

/** Upper bound on ids in one `POST /plans/batch` request. */
const MAX_BATCH_IDS = 50;

/** The orders `GET /plans?sort=` accepts besides the default, newest first. */
const planSortSchema = z.enum(["subscribers"]);

/** `GET /plans?active=` accepts `true` or `false`. */
const activeSchema = z.enum(["true", "false"]).transform((value) => value === "true");

/** A token contract id filter: `native` or a C... contract address. */
const tokenSchema = z.string().min(1, "must not be empty").max(128);

/**
 * `GET /plans` and `GET /plans/:id`.
 *
 * Each row's amount is in its token's smallest unit, so the response carries
 * the token's `symbol` and `decimals` alongside it (resolved from the token
 * contract, cached). When the contract cannot be read those are `null` and the
 * amount stays a string — the endpoint never fails just because RPC is down.
 * Each row also carries the merchant's self-declared display name, or `null`,
 * and `charge_success_rate_30d`, the share of its keeper charge attempts that
 * settled over the last 30 days (`null` when there were none).
 */
export function plansRouter(db: Storage, tokens: TokenMetadataService): Router {
  const r = Router();

  /** Join the token metadata and the merchant's display name onto a page of plans. */
  const enrich = async (rows: PlanRow[]): Promise<PlanRow[]> => {
    const names = await merchantNamesByAddress(db, rows.map((row) => row.merchant));
    const rates = await planChargeSuccessRates(db, rows.map((row) => row.id));
    return Promise.all(
      rows.map(async (row) => ({
        ...row,
        ...(await tokenFields(tokens, row.token)),
        open: row.active === 1,
        merchantName: names.get(row.merchant) ?? null,
        charge_success_rate_30d: rates.get(row.id) ?? null,
      })),
    );
  };

  r.get("/plans", queryOnly("merchant", "q", "name_prefix", "active", "token", "cursor", "limit", "sort"), withPagination(async (req, res, paging) => {
    const merchant = validate(
      req,
      res,
      "merchant",
      addressSchema.optional(),
      present(req.query.merchant),
    );
    if (!merchant.ok) return;
    const q = validate(
      req,
      res,
      "q",
      z.string().max(256, "must be at most 256 characters").optional(),
      present(req.query.q),
    );
    if (!q.ok) return;
    const namePrefix = validate(
      req,
      res,
      "name_prefix",
      z.string().min(1, "must not be empty").max(256, "must be at most 256 characters").optional(),
      present(req.query.name_prefix),
    );
    if (!namePrefix.ok) return;
    const active = validate(req, res, "active", activeSchema.optional(), present(req.query.active));
    if (!active.ok) return;
    const token = validate(req, res, "token", tokenSchema.optional(), present(req.query.token));
    if (!token.ok) return;
    const sort = validate(req, res, "sort", planSortSchema.optional(), present(req.query.sort));
    if (!sort.ok) return;

    // The most popular plans: one ranked page of `limit` plans. A cursor names
    // a position in the newest-first order, which this ranking does not have,
    // so combining the two is refused rather than silently ignored.
    if (sort.value === "subscribers") {
      if (paging.cursor !== undefined) {
        sendApiError(res, req, 400, "invalid_request", undefined, [
          { path: "cursor", message: "is not supported with sort=subscribers" },
        ]);
        return;
      }
      const rows = await listPlansBySubscribers(db, {
        merchant: merchant.value,
        q: q.value,
        namePrefix: namePrefix.value,
        active: active.value,
        token: token.value,
        limit: paging.limit,
      });
      const body: PlanPage = { plans: await enrich(rows), nextCursor: null };
      res.json(body);
      return;
    }

    const page = await listPlans(db, {
      merchant: merchant.value,
      q: q.value,
      namePrefix: namePrefix.value,
      active: active.value,
      token: token.value,
      cursor: paging.cursor,
      limit: paging.limit,
    });
    const body: PlanPage = {
      plans: await enrich(page.rows),
      nextCursor: nextCursorOf(page.nextCursorId),
    };
    res.json(body);
  }));

  /**
   * `POST /plans/batch`: look up up to 50 plans in one request.
   *
   * The body is `{ "ids": ["1", "2"] }`. An unknown id gets an entry in
   * `errors` rather than failing the batch. A deactivated plan is returned
   * with `open: false`, as in the list, so a UI can still label the mandates
   * that belong to it.
   */
  r.post("/plans/batch", queryOnly(), async (req, res) => {
    const rawIds = (req.body as { ids?: unknown } | undefined)?.ids;
    if (Array.isArray(rawIds) && rawIds.length > MAX_BATCH_IDS) {
      sendApiError(
        res,
        req,
        400,
        "too_many_ids",
        `The \`ids\` field accepts at most ${MAX_BATCH_IDS} plan ids.`,
      );
      return;
    }
    const parsed = z.array(batchIdSchema).safeParse(rawIds);
    if (!parsed.success) {
      sendApiError(
        res,
        req,
        400,
        "invalid_ids",
        "The `ids` field must be an array of positive integers.",
      );
      return;
    }
    const plans = await enrich(await getPlansByIds(db, parsed.data));
    const found = new Map(plans.map((plan) => [plan.id, plan]));
    const body: BatchPlansResponse = { plans: {}, errors: {} };
    for (const id of new Set(parsed.data)) {
      const plan = found.get(id);
      if (plan) body.plans[String(id)] = plan;
      else {
        body.errors[String(id)] = {
          code: "plan_not_found",
          message: "No plan exists with that id.",
        };
      }
    }
    res.json(body);
  });

  r.get("/plans/:id", queryOnly(), async (req, res) => {
    const id = validate(req, res, "id", idSchema, req.params.id);
    if (!id.ok) return;

    const row = await getPlanById(db, id.value);
    if (!row) {
      sendApiError(res, req, 404, "plan_not_found");
      return;
    }
    if (row.active !== 1) {
      sendApiError(res, req, 410, "plan_gone");
      return;
    }
    const [plan] = await enrich([row]);
    res.json(plan);
  });

  /** `GET /plans/:id/stats`: active and total mandates, cancellations, gross
   * collected, average charges per mandate, and the average and median
   * lifetime value per subscriber net of fee. */
  r.get("/plans/:id/stats", queryOnly(), async (req, res) => {
    const id = validate(req, res, "id", idSchema, req.params.id);
    if (!id.ok) return;
    const planId = id.value;

    const plan = await getPlanById(db, planId);
    if (!plan) {
      sendApiError(res, req, 404, "plan_not_found");
      return;
    }
    if (plan.active !== 1) {
      sendApiError(res, req, 410, "plan_gone");
      return;
    }
    const stats = await getPlanStats(db, planId);
    const body: PlanStatsResponse = {
      planId,
      activeMandates: stats.activeMandates,
      totalMandates: stats.totalMandates,
      cancellations: stats.cancellations,
      totalCollected: String(stats.totalCollected),
      committedMrr: String(stats.committedMrr),
      totalCharges: stats.totalCharges,
      // A plan with no mandates has no average; report 0 rather than NaN.
      averageChargesPerMandate:
        stats.totalMandates === 0 ? 0 : stats.totalCharges / stats.totalMandates,
      averageLtv: String(stats.averageLtv),
      medianLtv: String(stats.medianLtv),
    };
    res.json(body);
  });

  r.post("/plans/:id/views", queryOnly(), async (req, res) => {
    const id = validate(req, res, "id", idSchema, req.params.id);
    if (!id.ok) return;

    const plan = await getPlanById(db, id.value);
    if (!plan) {
      sendApiError(res, req, 404, "plan_not_found");
      return;
    }
    if (plan.active !== 1) {
      sendApiError(res, req, 410, "plan_gone");
      return;
    }

    const minute = Math.floor(Date.now() / 60_000) * 60;
    await recordPlanView(db, id.value, minute);
    res.setHeader("Cache-Control", "no-store");
    res.status(204).end();
  });

  r.get("/plans/:id/funnel", queryOnly("from", "to"), async (req, res) => {
    const id = validate(req, res, "id", idSchema, req.params.id);
    if (!id.ok) return;
    const fromParam = validate(
      req,
      res,
      "from",
      unixSecondsSchema.optional(),
      present(req.query.from),
    );
    if (!fromParam.ok) return;
    const toParam = validate(
      req,
      res,
      "to",
      unixSecondsSchema.optional(),
      present(req.query.to),
    );
    if (!toParam.ok) return;

    const plan = await getPlanById(db, id.value);
    if (!plan) {
      sendApiError(res, req, 404, "plan_not_found");
      return;
    }
    if (plan.active !== 1) {
      sendApiError(res, req, 410, "plan_gone");
      return;
    }

    const to = toParam.value ?? Math.floor(Date.now() / 1000);
    const from = fromParam.value ?? to - 30 * 86_400;
    if (from > to) {
      sendApiError(res, req, 400, "invalid_request", "The date range is not valid.", [
        { path: "from", message: "must not be after `to`" },
      ]);
      return;
    }

    const body: PlanFunnelResponse = await getPlanFunnel(
      db,
      id.value,
      plan.merchant,
      from,
      to,
    );
    res.setHeader("Cache-Control", "no-store");
    res.json(body);
  });

  return r;
}
