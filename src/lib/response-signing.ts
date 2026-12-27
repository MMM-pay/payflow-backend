/**
 * Signed response payloads for sensitive endpoints (#467).
 *
 * High-value read responses (subscriber receipts and vault balances) carry
 * `X-Payflow-Response-Signature: sha256=<hex>`, an HMAC-SHA256 over the exact
 * response body bytes. The client recomputes the HMAC with the shared
 * `RESPONSE_SIGNING_KEY` and compares it to the header, so a proxy or attacker
 * that changes the body in transit cannot make it verify.
 *
 * The response signing key is dedicated to this purpose and is never a
 * webhook secret: webhook secrets live per merchant in the database to sign
 * outbound deliveries, while this key signs API responses and comes from the
 * server's own configuration.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { NextFunction, Request, RequestHandler, Response } from "express";

export const RESPONSE_SIGNATURE_HEADER = "X-Payflow-Response-Signature";

/**
 * Paths whose responses are signed. They cover vault balances/history,
 * subscriber receipts and exports, and a mandate's charge history under every
 * API version and network prefix.
 */
const SIGNED_PATH =
  /^\/api(?:\/v[12])?(?:\/[a-z][a-z0-9-]+)?\/(?:vault\/[^/]+(?:\/events)?|subscribers\/[^/]+\/(?:summary|dashboard|charges\.csv|upcoming|upcoming-charges|export)|mandates\/[^/]+\/charges)$/;

/** Whether a GET path answers a response that must carry a signature. */
export function isSignedResponsePath(path: string): boolean {
  return SIGNED_PATH.test(path);
}

/** HMAC-SHA256 of the exact response body bytes as `sha256=<hex>`. */
export function signResponseBody(body: string | Buffer, key: string): string {
  const digest = createHmac("sha256", Buffer.from(key, "utf8"))
    .update(typeof body === "string" ? Buffer.from(body, "utf8") : body)
    .digest("hex");
  return `sha256=${digest}`;
}

/**
 * Verify a response signature in constant time. `body` must be the exact
 * bytes the server sent, before parsing.
 */
export function verifyResponseSignature(
  body: string | Buffer,
  header: string | undefined,
  key: string,
): boolean {
  if (typeof header !== "string" || !header.startsWith("sha256=")) return false;
  const expected = signResponseBody(body, key);
  const given = Buffer.from(header, "utf8");
  const wanted = Buffer.from(expected, "utf8");
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}

/**
 * A configured signing key, or a random per-process key when none is set.
 * The fallback keeps the header present for local development and tests;
 * clients that verify responses should configure `RESPONSE_SIGNING_KEY`.
 */
export function responseSigningKey(configured?: string): string {
  if (configured && configured.length > 0) return configured;
  return ephemeralResponseSigningKey;
}

const ephemeralResponseSigningKey = randomBytes(32).toString("hex");

function toBuffer(chunk: unknown, encoding?: unknown): Buffer {
  if (Buffer.isBuffer(chunk)) return chunk;
  if (chunk instanceof Uint8Array) return Buffer.from(chunk);
  const enc = typeof encoding === "string" ? encoding : "utf8";
  return Buffer.from(String(chunk), enc as BufferEncoding);
}

/**
 * Middleware that buffers the response for a signed path, computes its HMAC,
 * sets the signature header, then sends the body unchanged. It runs after the
 * v1/v2 serializers, so the signature covers the exact bytes the client gets.
 */
export function signResponses(key: string): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (req.method !== "GET" || !isSignedResponsePath(req.path)) {
      next();
      return;
    }

    const originalEnd = res.end.bind(res);
    const chunks: Buffer[] = [];
    let ended = false;

    res.write = ((chunk: unknown, encoding?: unknown, callback?: unknown): boolean => {
      if (chunk !== undefined && chunk !== null) chunks.push(toBuffer(chunk, encoding));
      if (typeof callback === "function") (callback as () => void)();
      return true;
    }) as Response["write"];

    res.end = ((chunk?: unknown, encoding?: unknown, callback?: unknown): Response => {
      if (typeof chunk === "function") {
        callback = chunk;
        chunk = undefined;
        encoding = undefined;
      } else if (typeof encoding === "function") {
        callback = encoding;
        encoding = undefined;
      }
      if (ended) return originalEnd(chunk as never, encoding as never, callback as never);
      ended = true;
      if (chunk !== undefined && chunk !== null) chunks.push(toBuffer(chunk, encoding));
      const body = Buffer.concat(chunks);
      res.setHeader(RESPONSE_SIGNATURE_HEADER, signResponseBody(body, key));
      if (body.length === 0) return originalEnd(callback as never);
      return originalEnd(body, callback as never);
    }) as Response["end"];

    next();
  };
}
