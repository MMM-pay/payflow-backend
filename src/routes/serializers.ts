import type { RequestHandler } from "express";
import { withRfc3339Timestamps } from "../lib/timestamps.ts";

export type ApiVersion = "v1" | "v2";

type ResponseSerializer = (body: unknown) => unknown;

const responseSerializers: Record<ApiVersion, ResponseSerializer> = {
  v1: (body) => body,
  // Every integer timestamp becomes an RFC 3339 string (#232).
  v2: withRfc3339Timestamps,
};

export function serializeApiResponses(version: ApiVersion): RequestHandler {
  const serialize = responseSerializers[version];
  return (_req, res, next) => {
    const json = res.json.bind(res);
    res.json = (body: unknown) => json(serialize(body));
    next();
  };
}
