import { Router } from "express";
import type { Storage } from "../lib/store/types.ts";
import { listDeadLetters } from "../lib/queries.ts";
import type { DeadLetterPage } from "./types.ts";
import { sendApiError } from "./errors.ts";
import { limitSchema, present, queryOnly, validate } from "./validate.ts";

/** Maximum dead-letter rows returned in one page. */
const MAX_LIMIT = 200;

function parseCursor(value: string): { failedAt: number; eventId: string } | null {
  try {
    const decoded = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as unknown;
    if (
      typeof decoded === "object" &&
      decoded !== null &&
      !Array.isArray(decoded)
    ) {
      const record = decoded as { failedAt?: unknown; eventId?: unknown };
      if (
        typeof record.failedAt === "number" &&
        Number.isSafeInteger(record.failedAt) &&
        record.failedAt >= 0 &&
        typeof record.eventId === "string" &&
        record.eventId.length > 0 &&
        record.eventId.length <= 512
      ) {
        return { failedAt: record.failedAt, eventId: record.eventId };
      }
    }
  } catch {
    // Not a cursor this route issued.
  }
  return null;
}

/** `GET /dead-letters`: events whose projection failed, newest first. */
export function deadLettersRouter(db: Storage): Router {
  const router = Router();
  router.get("/dead-letters", queryOnly("limit", "cursor"), async (req, res) => {
    const limit = validate(req, res, "limit", limitSchema.optional(), present(req.query.limit));
    if (!limit.ok) return;
    const rawCursor = req.query.cursor;
    if (
      rawCursor !== undefined &&
      (typeof rawCursor !== "string" || rawCursor.length > 1024 || !/^[A-Za-z0-9_-]+$/.test(rawCursor))
    ) {
      sendApiError(res, req, 400, "invalid_request", undefined, [
        { path: "cursor", message: "must be a cursor returned by this endpoint" },
      ]);
      return;
    }
    const cursor = rawCursor === undefined ? null : parseCursor(rawCursor as string);
    if (rawCursor !== undefined && cursor === null) {
      sendApiError(res, req, 400, "invalid_request", undefined, [
        { path: "cursor", message: "must be a cursor returned by this endpoint" },
      ]);
      return;
    }
    const page = await listDeadLetters(db, Math.min(limit.value ?? 50, MAX_LIMIT), cursor);
    const body: DeadLetterPage = {
      deadLetters: page.rows,
      nextCursor:
        page.nextCursor === null
          ? null
          : Buffer.from(JSON.stringify(page.nextCursor), "utf8").toString("base64url"),
    };
    res.json(body);
  });
  return router;
}
