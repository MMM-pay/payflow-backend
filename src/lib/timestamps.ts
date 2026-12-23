/**
 * The API's timestamp convention (#232).
 *
 * The projection stores times as integers: unix seconds for everything the
 * contracts and the keeper report, unix milliseconds for a row's `created_at`.
 * v1 returns those integers as they are, because changing a field's type is a
 * breaking change. v2 returns every one of them as an RFC 3339 string in UTC.
 *
 * `TIMESTAMP_FIELDS` is the single list both halves of v2 are built from: the
 * response serializer (`src/routes/serializers.ts`) converts these fields, and
 * the OpenAPI document (`src/routes/openapi.ts`) describes them as
 * `date-time` strings. A new integer timestamp only has to be added here.
 */
import type { NullableTimestampField, TimestampField } from "../routes/types.ts";

export interface TimestampSpec {
  /** What the stored integer counts. */
  unit: "s" | "ms";
  /** The column defaults to 0 for "never"; v2 says `null` instead of 1970. */
  zeroIsUnset?: true;
}

export const TIMESTAMP_FIELDS: Readonly<Record<TimestampField, TimestampSpec>> = {
  at: { unit: "s" },
  attemptedAt: { unit: "s" },
  closeTime: { unit: "s" },
  createdAt: { unit: "s" },
  created_at: { unit: "ms", zeroIsUnset: true },
  deleted_at: { unit: "s", zeroIsUnset: true },
  failedAt: { unit: "s" },
  from: { unit: "s" },
  lastAttempt: { unit: "s" },
  lastSuccessfulRunAt: { unit: "s" },
  lastUsedAt: { unit: "s" },
  last_charge: { unit: "s", zeroIsUnset: true },
  nextRetryAt: { unit: "s" },
  next_charge: { unit: "s" },
  now: { unit: "s" },
  pausedUntil: { unit: "s" },
  previousSecretExpiresAt: { unit: "s" },
  retryAt: { unit: "s" },
  time: { unit: "s" },
  to: { unit: "s" },
  until: { unit: "s" },
  updatedAt: { unit: "s" },
  updated_at: { unit: "ms", zeroIsUnset: true },
};

/** Fields v2 may answer with `null` even where v1 always has an integer. */
export const NULLABLE_TIMESTAMP_FIELDS: Readonly<Record<NullableTimestampField, true>> = {
  created_at: true,
  deleted_at: true,
  from: true,
  last_charge: true,
  next_charge: true,
  to: true,
  updated_at: true,
};

export function isTimestampField(name: string): name is TimestampField {
  return Object.hasOwn(TIMESTAMP_FIELDS, name);
}

/** The last millisecond of year 9999, the latest instant RFC 3339 can write. */
const MAX_RFC3339_MS = 253_402_300_799_999;

/**
 * An instant as an RFC 3339 string in UTC (`2026-10-01T00:00:00.000Z`).
 *
 * Null when RFC 3339 cannot express it. A plan's period is a u64 its merchant
 * picks, so `next_charge` can lie past year 9999, where `toISOString` writes a
 * non-RFC form and then throws; one such mandate must not fail a whole list.
 */
export function rfc3339(value: number, unit: TimestampSpec["unit"] = "s"): string | null {
  const ms = unit === "s" ? value * 1000 : value;
  return ms >= 0 && ms <= MAX_RFC3339_MS ? new Date(ms).toISOString() : null;
}

/** Copy a JSON body with every integer timestamp field written as RFC 3339. */
export function withRfc3339Timestamps(body: unknown): unknown {
  if (Array.isArray(body)) return body.map(withRfc3339Timestamps);
  if (body === null || typeof body !== "object") return body;
  return Object.fromEntries(
    Object.entries(body).map(([name, value]) => {
      if (typeof value !== "number" || !isTimestampField(name)) {
        return [name, withRfc3339Timestamps(value)];
      }
      const { unit, zeroIsUnset } = TIMESTAMP_FIELDS[name];
      return [name, zeroIsUnset && value === 0 ? null : rfc3339(value, unit)];
    }),
  );
}
