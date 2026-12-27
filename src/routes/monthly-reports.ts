import { Keypair } from "@stellar/stellar-sdk";
import { Router } from "express";
import { z } from "zod";
import type { Storage } from "../lib/store/types.ts";
import { getMerchantMonthlyReport } from "../lib/queries.ts";
import { WebhookDispatcher } from "../lib/webhooks.ts";
import { sessionOf, type Sep10Auth } from "./auth.ts";
import { sendApiError } from "./errors.ts";
import { addressSchema, queryOnly, validate } from "./validate.ts";

const signedRequestSchema = z.object({
  timestamp: z.coerce.number().int().safe(),
  signature: z.string().min(1).max(128),
}).strict();
const emptyBodySchema = z.object({}).strict();
const SIGNATURE_TOLERANCE_S = 10 * 60;

function fresh(timestamp: number): boolean {
  return Math.abs(Math.floor(Date.now() / 1000) - timestamp) <= SIGNATURE_TOLERANCE_S;
}

function signedMessage(merchant: string, timestamp: number): string {
  return `payflow-monthly-report:v1:${merchant}:${timestamp}`;
}

export function monthlyReportsRouter(
  db: Storage,
  dispatcher: WebhookDispatcher,
  auth?: Sep10Auth,
  defaultToken?: string,
): Router {
  const r = Router();

  r.post("/merchants/:address/reports/monthly", queryOnly(), async (req, res) => {
    const address = validate(req, res, "address", addressSchema, req.params.address);
    if (!address.ok) return;

    const session = sessionOf(req, res, auth);
    if (!session.ok) return;
    if (session.value !== null) {
      if (session.value !== address.value) {
        sendApiError(res, req, 403, "forbidden", "You can only request reports for your own merchant account.");
        return;
      }
      const body = validate(req, res, "body", emptyBodySchema, req.body ?? {});
      if (!body.ok) return;
    } else {
      const proof = validate(req, res, "body", signedRequestSchema, req.body);
      if (!proof.ok) return;
      if (!fresh(proof.value.timestamp)) {
        sendApiError(res, req, 401, "unauthorized", "The signature has expired; sign a fresh timestamp.");
        return;
      }
      const signature = Buffer.from(proof.value.signature, "base64");
      if (
        signature.length !== 64
        || !Keypair.fromPublicKey(address.value).verify(
          Buffer.from(signedMessage(address.value, proof.value.timestamp), "utf8"),
          signature,
        )
      ) {
        sendApiError(res, req, 401, "unauthorized", "The signature does not prove control of the merchant address.");
        return;
      }
    }

    const now = new Date();
    const month = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
    const from = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1) / 1000;
    const to = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1) / 1000;
    const report = await getMerchantMonthlyReport(
      db,
      address.value,
      month,
      from,
      to,
      defaultToken,
    );
    const status = await dispatcher.onMonthlyReport(address.value, report);
    res.setHeader("Cache-Control", "no-store");
    res.status(status === "queued" ? 202 : 200).json({ status, ...report });
  });

  return r;
}
