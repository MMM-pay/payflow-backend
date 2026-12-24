import { Router } from "express";
import { StrKey } from "@stellar/stellar-sdk";
import type { Storage } from "../lib/store/types.ts";
import { listPlanTokens } from "../lib/queries.ts";
import { TokenMetadataUnavailable, type TokenMetadataService } from "../lib/tokens.ts";
import { logger } from "../lib/logger.ts";
import { sendApiError } from "./errors.ts";
import { decodeSortCursor, encodeSortCursor, limitOf } from "./helpers.ts";
import { limitSchema, present, queryOnly, validate } from "./validate.ts";
import { z } from "zod";
import type { TokenMetadata, TokenPage } from "./types.ts";

/** Cursor for the token list: the last token id of the previous page. */
const tokenCursorSchema = z.string().transform((value, ctx) => {
  const token = decodeSortCursor(value)?.token;
  if (typeof token !== "string" || token === "") {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "must be a cursor returned by the API" });
    return z.NEVER;
  }
  return token;
});

/**
 * `GET /tokens` — the tokens plans are priced in, with their metadata.
 * `GET /tokens/:id` — what a token contract id means.
 *
 * The metadata is read from the token contract itself and cached, so a client
 * no longer has to assume XLM and 7 decimals for every amount it displays.
 */
export function tokensRouter(db: Storage, tokens: TokenMetadataService): Router {
  const r = Router();

  r.get("/tokens", queryOnly("cursor", "limit"), async (req, res) => {
    const after = validate(
      req,
      res,
      "cursor",
      tokenCursorSchema.optional(),
      present(req.query.cursor),
    );
    if (!after.ok) return;
    const limit = validate(req, res, "limit", limitSchema.optional(), present(req.query.limit));
    if (!limit.ok) return;

    const page = await listPlanTokens(db, { after: after.value, limit: limitOf(limit.value) });
    const body: TokenPage = {
      // An unreadable contract nulls its own entry instead of failing the list.
      tokens: await Promise.all(
        page.tokens.map(async (token) => {
          const meta = await tokens.resolve(token);
          return {
            token,
            symbol: meta?.symbol ?? null,
            name: meta?.name ?? null,
            decimals: meta?.decimals ?? null,
          };
        }),
      ),
      nextCursor: page.next === null ? null : encodeSortCursor({ token: page.next }),
    };
    res.json(body);
  });

  r.get("/tokens/:id", queryOnly(), async (req, res) => {
    const id = req.params.id;
    if (typeof id !== "string" || (id.toLowerCase() !== "native" && !StrKey.isValidContract(id))) {
      sendApiError(res, req, 400, "invalid_token_id");
      return;
    }

    let body: TokenMetadata;
    try {
      body = await tokens.fetch(id.toLowerCase() === "native" ? "native" : id);
    } catch (err) {
      if (err instanceof TokenMetadataUnavailable) {
        // Transient by definition: the next request reads the contract again.
        logger.warn({ token: id, reason: err.reason }, "token metadata unavailable");
        sendApiError(res, req, 502, "token_metadata_unavailable");
        return;
      }
      throw err;
    }
    res.json(body);
  });

  return r;
}
