/**
 * Replay-attack prevention for write requests (#469).
 *
 * Every POST, PUT, PATCH and DELETE under `/api` must carry a fresh
 * `X-Payflow-Nonce` and an `X-Payflow-Timestamp` (unix seconds). A timestamp
 * outside the five-minute window is refused, and a nonce is remembered for
 * that same window so it can be used at most once. Duplicate nonces answer
 * `400 replay`.
 *
 * Nonces live in a bounded in-memory LRU by default, or in Redis with `SET NX`
 * when `REDIS_URL` is configured so several instances share the replay window.
 */
import type { NextFunction, Request, RequestHandler, Response } from "express";
import { createClient, type RedisClientType } from "redis";
import { logger } from "./logger.ts";
import { sendApiError } from "../routes/errors.ts";

/** Requests whose timestamp may not be further than this from the server clock. */
export const NONCE_WINDOW_S = 300;

/** How long a nonce is remembered: the whole timestamp window. */
export const NONCE_TTL_MS = NONCE_WINDOW_S * 1_000;

/** Entries kept by the in-memory store before the oldest is evicted. */
export const DEFAULT_MAX_NONCES = 10_000;

const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export interface NonceStore {
  /** Record a nonce. Resolves true when it is fresh, false when it was reused. */
  claim(nonce: string, ttlMs?: number): Promise<boolean>;
  close(): Promise<void>;
}

/** Bounded LRU of nonces with a per-entry expiry. */
export class MemoryNonceStore implements NonceStore {
  private readonly max: number;
  private readonly entries = new Map<string, number>();

  constructor(max = DEFAULT_MAX_NONCES) {
    this.max = max;
  }

  async claim(nonce: string, ttlMs = NONCE_TTL_MS): Promise<boolean> {
    const now = Date.now();
    // Insertion order tracks expiry closely: drop expired entries from the front.
    for (const [key, expiresAt] of this.entries) {
      if (expiresAt > now) break;
      this.entries.delete(key);
    }
    const existing = this.entries.get(nonce);
    if (existing !== undefined) {
      if (existing > now) return false;
      this.entries.delete(nonce);
    }
    if (this.entries.size >= this.max) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(nonce, now + ttlMs);
    return true;
  }

  async close(): Promise<void> {}

  get size(): number {
    return this.entries.size;
  }
}

/** Redis-backed replay store using `SET NX PX`, with an in-memory fallback. */
export class RedisNonceStore implements NonceStore {
  private readonly client: RedisClientType;
  private readonly prefix: string;
  private readonly ready: Promise<void>;
  private readonly fallback = new MemoryNonceStore();

  constructor(url: string, prefix = "payflow:nonces") {
    this.prefix = prefix;
    this.client = createClient({ url });
    this.client.on("error", (err) => {
      const message = err instanceof Error ? err.message : String(err);
      logger.warn({ err: { message, name: err instanceof Error ? err.name : "Error" } }, "redis nonce store error");
    });
    this.ready = this.client.connect().then(() => undefined);
  }

  async claim(nonce: string, ttlMs = NONCE_TTL_MS): Promise<boolean> {
    try {
      await this.ready;
      const result = await this.client.set(`${this.prefix}:${nonce}`, "1", {
        PX: Math.max(1, Math.trunc(ttlMs)),
        NX: true,
      });
      return result === "OK";
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.warn(
        { err: { message, name: err instanceof Error ? err.name : "Error" }, op: "claim" },
        "redis nonce operation failed; using in-memory store",
      );
      return this.fallback.claim(nonce, ttlMs);
    }
  }

  async close(): Promise<void> {
    try {
      await this.ready;
      await this.client.quit();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.warn({ err: { message, name: err instanceof Error ? err.name : "Error" } }, "redis nonce close failed");
    }
  }
}

export function createNonceStore(redisUrl?: string): NonceStore {
  return redisUrl ? new RedisNonceStore(redisUrl) : new MemoryNonceStore();
}

function isApiPath(path: string): boolean {
  return path === "/api" || path.startsWith("/api/");
}

/**
 * Middleware that enforces the replay headers on API write requests.
 *
 * The timestamp is checked before the nonce is claimed, so a stale request
 * cannot burn a nonce for a later valid one.
 */
export function writeNonceGuard(
  store: NonceStore,
  now: () => number = () => Math.floor(Date.now() / 1_000),
): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!WRITE_METHODS.has(req.method) || !isApiPath(req.path)) {
      next();
      return;
    }

    const nonce = req.headers["x-payflow-nonce"];
    if (typeof nonce !== "string" || !/^[\x21-\x7e]{1,256}$/.test(nonce)) {
      sendApiError(res, req, 400, "invalid_request", undefined, [
        { path: "X-Payflow-Nonce", message: "is required and must be 1 to 256 printable characters" },
      ]);
      return;
    }

    const timestampHeader = req.headers["x-payflow-timestamp"];
    const rawTimestamp = typeof timestampHeader === "string" ? timestampHeader.trim() : "";
    if (!/^\d+$/.test(rawTimestamp)) {
      sendApiError(res, req, 400, "invalid_request", undefined, [
        { path: "X-Payflow-Timestamp", message: "is required and must be a unix timestamp in seconds" },
      ]);
      return;
    }
    const timestamp = Number(rawTimestamp);
    if (!Number.isSafeInteger(timestamp) || Math.abs(now() - timestamp) > NONCE_WINDOW_S) {
      sendApiError(
        res,
        req,
        400,
        "invalid_request",
        `The request timestamp must be within ${NONCE_WINDOW_S} seconds of the server clock.`,
        [{ path: "X-Payflow-Timestamp", message: `must be within ${NONCE_WINDOW_S} seconds of the server clock` }],
      );
      return;
    }

    store
      .claim(nonce)
      .then((fresh) => {
        if (!fresh) {
          sendApiError(res, req, 400, "replay", "Replay detected: this nonce has already been used.");
          return;
        }
        next();
      })
      .catch(next);
  };
}
