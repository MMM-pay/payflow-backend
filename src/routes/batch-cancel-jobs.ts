import { Router } from "express";
import { z } from "zod";
import type { Storage } from "../lib/store/types.ts";
import {
  BatchCancelJobs,
  InvalidCancellationTransaction,
} from "../lib/batch-cancel-jobs.ts";
import { resolveSession, type Sep10Auth } from "./auth.ts";
import { sendApiError } from "./errors.ts";
import { idSchema, queryOnly, validate } from "./validate.ts";

const cancellationBodySchema = z.object({
  transactions: z.array(z.object({
    mandateId: z.coerce.number().int().positive().safe(),
    transaction: z.string().min(1).max(16_384),
  }).strict()).min(1),
}).strict();
const jobIdSchema = z.string().uuid();

export function batchCancelJobsRouter(
  db: Storage,
  jobs: BatchCancelJobs,
  auth?: Sep10Auth,
): Router {
  const r = Router();

  r.post(
    "/plans/:id/mandates/cancel-all",
    queryOnly(),
    async (req, res) => {
      const planId = validate(req, res, "id", idSchema, req.params.id);
      if (!planId.ok) return;
      const session = await resolveSession(req, res, auth, db, "mandates:write");
      if (!session.ok) return;
      if (session.value === null) {
        sendApiError(res, req, 401, "unauthorized", "Merchant authentication is required.");
        return;
      }

      const body = validate(req, res, "body", cancellationBodySchema, req.body);
      if (!body.ok) return;
      const plan = await db.get<{ id: number; merchant: string; active: number }>(
        "SELECT id, merchant, active FROM plans WHERE id = ?",
        [planId.value],
      );
      if (!plan) {
        sendApiError(res, req, 404, "plan_not_found");
        return;
      }
      if (plan.merchant !== session.value) {
        sendApiError(res, req, 403, "forbidden", "You can only cancel mandates for your own plans.");
        return;
      }
      if (plan.active !== 0) {
        sendApiError(res, req, 409, "invalid_request", "The plan must be deprecated before its mandates can be cancelled.");
        return;
      }

      const active = await db.all<{ id: number }>(
        `SELECT id FROM mandates
          WHERE plan_id = ? AND merchant = ? AND status = 'Active'
          ORDER BY id`,
        [planId.value, session.value],
      );
      const activeIds = new Set(active.map((mandate) => mandate.id));
      const submittedIds = new Set<number>();
      for (const transaction of body.value.transactions) {
        if (submittedIds.has(transaction.mandateId)) {
          sendApiError(res, req, 400, "invalid_request", "Each active mandate must have exactly one transaction.");
          return;
        }
        submittedIds.add(transaction.mandateId);
        if (!activeIds.has(transaction.mandateId)) {
          sendApiError(res, req, 400, "invalid_request", "Transactions must cover only active mandates for this plan.");
          return;
        }
      }
      if (submittedIds.size !== activeIds.size) {
        sendApiError(res, req, 400, "invalid_request", "A signed transaction is required for every active mandate.");
        return;
      }

      let jobId: string;
      try {
        jobId = await jobs.create(session.value, planId.value, body.value.transactions);
      } catch (error) {
        if (error instanceof InvalidCancellationTransaction) {
          sendApiError(res, req, 400, "invalid_request", error.message);
          return;
        }
        throw error;
      }
      res.setHeader("Cache-Control", "no-store");
      res.status(202).json({ jobId, status: "queued", planId: planId.value, total: activeIds.size });
    },
  );

  r.get("/jobs/:id", queryOnly(), async (req, res) => {
    const jobId = validate(req, res, "id", jobIdSchema, req.params.id);
    if (!jobId.ok) return;
    const session = await resolveSession(req, res, auth, db, "mandates:write");
    if (!session.ok) return;
    if (session.value === null) {
      sendApiError(res, req, 401, "unauthorized", "Merchant authentication is required.");
      return;
    }

    const job = await jobs.get(jobId.value, session.value);
    if (!job) {
      sendApiError(res, req, 404, "not_found", "The job was not found.");
      return;
    }
    res.setHeader("Cache-Control", "no-store");
    res.json(job);
  });

  return r;
}
