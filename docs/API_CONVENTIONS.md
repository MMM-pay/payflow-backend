# API Conventions

This document describes the shared query conventions that apply across the
Payflow REST API. Every endpoint that lists, filters or sorts resources follows
these rules, so a caller can apply the same pattern everywhere.

The API is served under `/api/v1` and `/api/v2`. The unversioned `/api` path
is a permanent alias for v1. Both versions return the same fields; they differ
only in how [timestamps](#timestamps) are written.

---

## Pagination

List endpoints use **cursor-based pagination** keyed on the row's internal
integer `id`. Cursor pages never skip or repeat a row when records are inserted
or deleted between page fetches, unlike offset pagination.

### Parameters

| Parameter | Type | Description |
|---|---|---|
| `cursor` | integer | The last `id` from the previous page. Rows with `id < cursor` are returned. Omit on the first request. |
| `limit` | integer | Maximum rows to return. Capped per endpoint (see table below). |

### Response shape

A paginated response includes a `nextCursor` field:

```json
{
  "rows": [...],
  "nextCursor": 1234
}
```

`nextCursor` is `null` when there are no further rows.

### Limits

| Endpoint | Default `limit` | Maximum `limit` |
|---|---|---|
| `GET /plans` | 50 | 200 |
| `GET /mandates` | 50 | 200 |
| `GET /merchants/:address/subscribers` | 50 | 200 |

Pass `limit=1` to probe whether any rows exist without fetching them all.

---

## Filtering

Filters are query string parameters. Only rows matching **all** supplied filters
are returned; omitting a filter means "no restriction on that field."

### Common filters

| Parameter | Applies to | Description |
|---|---|---|
| `merchant` | Plans, mandates | The merchant's Stellar address (`G...`). |
| `subscriber` | Mandates | The subscriber's Stellar address (`G...`). |
| `status` | Mandates | One of `Active`, `Cancelled`, `Completed`, `Ended`. |
| `q` | Plans | Case-insensitive substring match on the plan's `name`. |

### Address format

Every address parameter must be a valid Stellar ed25519 public key (`G...`,
56 characters). The API returns `400 invalid_request` with a field-level error
when an address is malformed.

---

## Sorting

List endpoints return rows **newest first**: descending by the internal `id`,
which monotonically increases with on-chain order. The sort is total and
stable: a tie on `id` is impossible because it is a primary key.

Time-based endpoints (`/revenue`, `/churn`, `/cohorts`, `/dau`) sort their buckets
**oldest first** within the response window so they can be rendered directly
as a time series.

---

## Time ranges and buckets

Endpoints that aggregate over time share these parameters:

| Parameter | Type | Description |
|---|---|---|
| `bucket` | string | The period size: `day`, `week` or `month`. Defaults to `month`. |
| `from` | integer | Range start, unix seconds (inclusive). |
| `to` | integer | Range end, unix seconds (exclusive). |
| `limit` | integer | Maximum number of buckets to return (most recent). |

Buckets are anchored to calendar UTC: a `day` bucket starts at UTC midnight,
a `week` bucket on Monday at UTC midnight, and a `month` bucket on the first
of the month. The bucket label for a `day` is `YYYY-MM-DD`; for a `week` it
is the Monday's date; for a `month` it is `YYYY-MM`.

All timestamps in time-range parameters are in **unix seconds**, in v1 and v2
alike. See [Timestamps](#timestamps) for the ones in responses.
The plan funnel's page views are aggregated into minute buckets; its window
includes buckets whose start falls in `[from, to)`.

The window always covers every bucket between the first and last one that have
data, so a chart has no gaps. The `limit` trims the window to the most recent
N buckets.

---

## Error responses

Routes validate path parameters, supported query parameters and request bodies
before doing downstream work. Query parameters not listed for an endpoint,
repeated query values, malformed JSON, and unexpected body fields are rejected
with `400 invalid_request`. Numeric query values must use their documented
decimal form; the API does not parse exponent or hexadecimal notation.

All errors share the same envelope:

```json
{
  "error": {
    "code": "invalid_request",
    "message": "Human-readable description",
    "requestId": "uuid",
    "details": [
      { "path": "limit", "message": "must be a positive integer" }
    ]
  }
}
```

`details` is present only on `400 invalid_request` responses and lists each
invalid parameter. Common codes:

| HTTP status | `code` | Meaning |
|---|---|---|
| 400 | `invalid_request` | A parameter is malformed or out of range. |
| 401 | `unauthorized` | A protected route received no token or a bad one. |
| 403 | `unauthorized` | A scoped token lacks permission for this operation. |
| 404 | `not_found` | No resource at this path or id. |
| 400 | `replay` | The request nonce was already used (replay attack). |
| 429 | `rate_limited` | Too many requests; back off and retry. |
| 500 | `internal_error` | An unexpected server error; report if it persists. |
| 503 | `*_unavailable` | An optional subsystem (keeper, indexer) is not running. |

---

## Replay protection

Every write request (`POST`, `PUT`, `PATCH` and `DELETE`) under `/api` —
including `/api/v1`, `/api/v2` and network-prefixed routes — must carry two
headers:

| Header | Type | Description |
|---|---|---|
| `X-Payflow-Nonce` | string | A unique value for this request: 1 to 256 printable characters. |
| `X-Payflow-Timestamp` | integer | Unix time of the request in seconds. |

The server rejects a write request when:

- either header is missing or malformed — `400 invalid_request` with the
  offending header named in `details`;
- the timestamp is more than five minutes (300 seconds) away from the server
  clock — `400 invalid_request`;
- the nonce was already used within the last five minutes — `400 replay`.

A nonce is kept for the five-minute timestamp window in an in-memory LRU
store, or in Redis when `REDIS_URL` is set, so every instance shares the same
replay window. Reusing a nonce on another write endpoint is also refused.

Read requests (`GET`, `HEAD`) do not need these headers.

---

## Timestamps

**`/api/v2` returns every timestamp as an RFC 3339 string in UTC**, with
milliseconds and a `Z` offset: `2026-10-01T00:00:00.000Z`.

`/api/v1` and its `/api` alias keep the unix integers they have always
returned, because changing a field's type is a breaking change:

| Field | v1 | v2 |
|---|---|---|
| `next_charge`, `last_charge`, `now`, `from`, `to`, `until`, `at`, `time`, `closeTime`, `attemptedAt`, `retryAt`, `createdAt` and the other `…At` integers | unix **seconds** | RFC 3339 |
| `created_at`, `updated_at` | unix **milliseconds** | RFC 3339 |
| `next_due_at`, `dueAt`, `generatedAt`, `exportedAt`, `erasedAt` | RFC 3339 | RFC 3339 |

The rules behind the table:

- **A new field is RFC 3339 in every version.** Never add another integer
  timestamp. If one is unavoidable, list it in `src/lib/timestamps.ts`: the v2
  serializer and the v2 OpenAPI schemas are both built from that list.
- **`null` means there is no such time.** Where v1 says `0` for "never"
  (`last_charge` on a mandate that was never charged), v2 says `null`. A time
  past year 9999, which RFC 3339 cannot express, is `null` too.
- **Durations are not timestamps.** `period`, `overdue_seconds`, `retryIn` and
  `latencyMs` stay numbers.
- **Bucket labels are not timestamps.** `2026-10` and `2026-10-01` name a UTC
  calendar period.

Outside the versioned JSON responses nothing changes: requests, `/health` and
`/admin`, webhook payloads, and the raw contract events on `/stream`. CSV
exports already write their `date` column in this format.

---

## Amounts

Every amount in the API is a **decimal string** in the token's smallest unit
(stroops for XLM, which has seven decimal places). JavaScript's `number` type
cannot represent all amounts exactly; always keep them as strings or `BigInt`.

The pattern throughout the API:

- `amount`: what the merchant receives per charge, net of the fee.
- `fee`: the protocol's share.
- `gross`: `amount + fee` — what the subscriber pays.
- `net`: `gross − fee` — the merchant's share (same as `amount`).

---

## Versioning

The API roots are `/api/v1` and `/api/v2`. The unversioned `/api` alias is a
permanent alias for `v1` and will not be removed until `v1` is retired under
the deprecation policy in `API_CHANGELOG.md`. Breaking changes are made in a
new version (`/api/v2`), never in-place.

---

## Verifying webhook signatures

Every webhook POST includes `X-Payflow-Signature: sha256=<hex>`, an
HMAC-SHA256 of the exact request body using the endpoint's secret. Verify the
raw bytes before parsing JSON, and use a constant-time comparison. During
secret rotation, the comma-separated header contains signatures for both the
new and previous secret; accept the request if either one matches.

```js
import { createHmac, timingSafeEqual } from "node:crypto";

function verifyPayflowWebhook(rawBody, header, secrets) {
  if (!Buffer.isBuffer(rawBody) || typeof header !== "string") return false;
  const signatures = header.split(",").map((part) => {
    const match = /^\s*sha256=([0-9a-f]{64})\s*$/i.exec(part);
    return match ? Buffer.from(match[1], "hex") : null;
  });
  return secrets.some((secret) => {
    const expected = createHmac("sha256", secret).update(rawBody).digest();
    return signatures.some((signature) =>
      signature !== null &&
      signature.length === expected.length &&
      timingSafeEqual(signature, expected)
    );
  });
}
```

In Express, use `express.raw({ type: "application/json" })` on the webhook
route so verification receives the original bytes. Keep endpoint secrets out
of logs and source control.
