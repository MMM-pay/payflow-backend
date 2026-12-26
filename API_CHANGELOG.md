# API changelog

Changes to the **HTTP API** — routes, request parameters, response fields,
status codes and error codes — in the order a client meets them.
[CHANGELOG.md](CHANGELOG.md) records changes to the service as a whole (the
indexer, the keeper, the build, the deployment). This file is the one to read
before upgrading an integration.

Both files follow [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and
the project uses [semantic versioning](https://semver.org/). The API version is
the one the service serves at `GET /api/openapi.json` (`info.version`), and it
moves with the service's own.

## Deprecation policy

An integration has to be able to plan an upgrade, so a field, parameter or
route is never removed in the release that deprecates it.

- **One minor release of notice.** A response field, request parameter, route
  or error code that is going away is announced in one minor release and keeps
  working through it. The release that removes it comes after; a major release
  is the usual place, and a minor one may do it only if the deprecation was
  announced at least one minor release earlier.
- **The response says so.** A route that returns a deprecated field, or a
  route that is itself deprecated, answers with:

  - `Deprecation: @<unix seconds>` — the timestamp of the release that
    announced it ([RFC 9745](https://www.rfc-editor.org/rfc/rfc9745.html)).
  - `Sunset: <HTTP date>` — the date after which the field or route may be
    gone, never earlier than that release's announcement plus one minor
    release.
  - `Link: <https://github.com/MMM-pay/payflow-backend/blob/main/API_CHANGELOG.md>; rel="deprecation"`
    — the entry below that names the replacement.

- **The document says so.** A deprecated operation, parameter or schema
  property carries `deprecated: true` in `GET /api/openapi.json`, and its
  `description` names the replacement, so a generated client warns while it is
  being generated instead of failing at runtime.
- **This file says so.** Every deprecation is an entry under `Deprecated` in
  the release that starts the clock, naming what replaces it and the earliest
  release and date the old form may disappear.
- **Additions are not deprecations.** A new optional field, parameter or route
  is not a breaking change and needs no notice; clients are expected to ignore
  fields they do not know. A rename is a removal plus an addition, and follows
  the rules above.
- **A security fix can skip the window.** A field or route that leaks data or
  cannot be made safe may be removed immediately; the entry says which, and
  why. Nothing else skips it.
- **Enum values.** A new value can appear in an existing enum at any time, so
  a client must treat an unknown value as unknown rather than as an error. A
  value that is removed follows the rules above.

The unversioned `/api/...` alias is deprecated in favour of `/api/v1/...`
(see the `Deprecated` section for the current notice). Responses from a
deprecated route carry `Deprecation: @<unix seconds>`, `Sunset: <HTTP date>`
and `Link: <API_CHANGELOG.md>; rel="deprecation"`, and deprecated operations
carry `deprecated: true` in the OpenAPI document.

## Migrating from v1 to v2

The v2 namespace is available alongside v1. To opt in, replace the
`/api/v1` prefix with `/api/v2`; for example, `/api/v1/plans` becomes
`/api/v2/plans`. The unversioned `/api` paths remain aliases of v1.

One thing changes: **every timestamp is an RFC 3339 string in UTC**
(`2026-10-01T00:00:00.000Z`) instead of a unix integer (#232). Before you
switch:

- Parse the timestamp fields as strings. In v1 most are unix seconds, and
  `created_at` is unix milliseconds; in v2 they all have one format.
- Expect `null` where v1 says `0` for "never", such as `last_charge` on a
  mandate that was never charged.
- Requests are unchanged: `from` and `to` still take unix seconds.

[docs/API_CONVENTIONS.md](docs/API_CONVENTIONS.md#timestamps) has the full
convention.

Use `/api/v2/openapi.yaml` (also available at `/v2/openapi.yaml`) to generate
or validate a v2 client. Review this guide and the v2 OpenAPI document when
upgrading to later releases for any v2-specific response changes.

Breaking changes in v2 are listed in
[docs/MIGRATION_V2.md](docs/MIGRATION_V2.md).

## Since 0.2.0 (unreleased)

Compiled from the `[Unreleased]` section of [CHANGELOG.md](CHANGELOG.md); the
release that ships them numbers them here.

### Added

- `GET /api/merchants/:address/dau?from=&to=` — distinct subscribers with an
  active mandate on each UTC day, as an array of `{ date, active_subscribers }`,
  oldest first. `from` and `to` take unix seconds or ISO 8601 dates; the range
  defaults to the last 30 days and a range over 90 days is `400
  invalid_request` (#456).
- `POST /api/plans/batch` — look up up to 50 plans in one request. The body is
  `{ "ids": ["1", "2"] }`; the response is `{ "plans": { "1": {...} }, "errors":
  { "999": { "code": "plan_not_found", "message": "..." } } }`. Deactivated
  plans are included with `open: false`. More than 50 ids is `400
  too_many_ids`; a malformed body or id is `400 invalid_ids` (#233).
- `GET /api/tokens` — the tokens plans are priced in, ordered by id and paged
  with `cursor` and `limit`, each with `symbol`, `name` and `decimals`. All
  three are null while the token contract cannot be read (#234).
- `next_due_at` on every mandate — when the next charge falls due, as an RFC
  3339 string in every API version; null when the mandate is not `Active` or
  has used up `max_charges` (#226).
- `GET /api/subscribers/:address/dashboard` — active mandates, the next charge
  of each and the last indexed vault balances in one call (#222).
- `pausedMandates`, `cancelledMandates`, `completedMandates` and
  `chargedByToken` on `GET /api/stats` (#228).
- `committedMrr` on every plan (`GET /api/plans`, `GET /api/plans/:id`, and
  `GET /api/plans/:id/stats`) — committed monthly recurring revenue computed
  from the plan's active mandates and normalised to a 30-day month, as a
  decimal string in the token's smallest unit (#221).
- `GET /api/dead-letters` — events whose projection threw, newest failure
  first, with the original XDR payload, error, failure time and attempts. The
  indexer moves such events to the `dead_letter_events` table and advances the
  cursor instead of retrying the same ledger forever (#238). `/health` reports
  `indexer.deadLetteredEvents`.
- `Deprecation`, `Sunset` and `Link` response headers on endpoints slated for
  removal, plus `deprecated: true` on their OpenAPI operations (#231).
- `reorgs` and `lastReorgLedger` on `/health`'s `indexer` object — count of
  detected ledger reorganisations and the last canonical ledger kept when the
  projection was reconciled (#236).
- `DELETE /api/subscribers/:address/data` (also under `/api/v1`, `/api/v2` and
  the network aliases) — GDPR right to erasure in the read-side projection.
  Requires a SEP-10 JWT whose subject equals `:address`. Soft-deletes the
  subscriber's rows with an `erased_at` timestamp, excludes them from
  subscriber-facing reads, and keeps aggregate totals for merchant revenue.
  Repeat calls are idempotent and keep the original timestamp (#459).
- `rate` on `GET /api/merchants/:address/churn` — subscriber cancellations
  divided by mandates active at the start of the selected trailing window.
  `?days=` selects 1–3,650 days (default 30); a zero active base reports a
  rate of zero.
- `POST /api/mandates/batch` — look up up to 50 mandates in one request. The
  body is `{ "ids": ["1", "2"] }`; the response is `{ "mandates": { "1": {...} },
  "errors": { "999": { "code": "mandate_not_found", "message": "..." } } }`.
  More than 50 ids is `400` with `error.code = "too_many_ids"`; a malformed
  body or id is `400` with `error.code = "invalid_ids"`.
- `charge_success_rate_30d` on every plan in `/api/plans` and
  `/api/plans/:id` — `settled / (settled + failed)` of the keeper's charge
  attempts on the plan's mandates over the last 30 days, between 0 and 1;
  `null` when there were none.
- `GET /api/merchants/:address/volume?token=&from=&to=&granularity=` — the
  gross amount billed per token as an array of `{ date, token, volume }`
  points, grouped by `hour`, `day` (the default) or `week`.
- `events` on webhook registration — `POST /api/webhooks` accepts an optional
  `events` array (`charged`, `charge.failing`, `charge.recovered`) so a
  webhook can subscribe to specific event types instead of every one (#271).
  Omitted, it receives all three as before; an empty list, an unknown name or
  a duplicate is `400 invalid_request`. The registration response and every
  entry in `GET /api/webhooks` now carry the webhook's `events`.
- `GET` and `PUT /api/merchants/:address/notification-preferences` — read or
  replace the merchant's persisted webhook event preferences. Defaults keep
  all supported notifications enabled; updates accept `charged`,
  `charge.failing`, `charge.recovered` and `monthly_report`, and require a
  merchant signature or a SEP-10 bearer token.
- `POST /api/merchants/:address/reports/monthly` — queue the current UTC
  calendar month's MRR, new subscribers, churn and top plan for subscribed
  webhooks. Requires a merchant signature or SEP-10 bearer token; one report
  per merchant is queued each calendar month.
- `open` on every plan in `/api/plans` — true while the plan accepts new
  subscribers, false once it is closed (#358).
- `410 plan_gone` for `GET /api/plans/:id` and `/stats` on a deactivated
  plan; a plan that never existed stays `404 plan_not_found` (#361).
- `/api/v1/...` — every route under a versioned root (#173). `/api/...`
  keeps answering the same routes as an alias, from the same router and the
  same projection, so existing clients are unaffected. A breaking change
  goes into `/api/v2` rather than altering `/api/v1`.
- `/api/v2/...` — the v2 namespace is served alongside v1 from the same
  handlers, with response contracts selected by version-specific serializers.
  It returns the same fields as v1, with timestamps in RFC 3339.
- `GET /api/v1/merchants/:address/analytics` (also under `/api/v2`) — median
  and p90 mandate tenure, subscriber lifetime value p50 and p90, and the
  30-day cancellation ratio. Values are computed from the current projection
  on each request (#455).
- `POST /api/v1/plans/:id/views` (also under `/api/v2`) — record a page view
  in an atomic per-plan minute bucket.
- `GET /api/v1/plans/:id/funnel?from=&to=` (also under `/api/v2`) — report
  page views, indexed subscriptions and their conversion ratio over a
  half-open Unix-seconds window, defaulting to the previous 30 days (#454).
- `GET /api/v2/openapi.yaml` (also at `/v2/openapi.yaml`) — the OpenAPI
  document for the versioned API in YAML format.
- `GET /api/v1/openapi.json` — the same OpenAPI document as
  `GET /api/openapi.json`, and the document now lists both the versioned
  paths and their unversioned aliases.
- The JSON Schema contract as a CI artifact (#174). `npm run schema` writes
  the OpenAPI document to `api-schema.json`, which CI publishes as
  `api-schema`; a consumer validates its fixtures against the same schemas
  `test/consumer.test.ts` checks the golden responses against.
- `GET /api/openapi.json` — an OpenAPI 3.1 description of every route.
- `GET /api/docs` — a human-readable rendering of that description, with the
  ReDoc bundle self-hosted so it works offline.
- `GET /ready` — a readiness probe answering `503` while the projection trails
  the network by more than 120 ledgers. `/health` stays a liveness probe.
- `GET /metrics` — Prometheus metrics, only when `METRICS_ENABLED=true`.
- `GET /api/plans/:id/stats` — per-plan mandates, cancellations, collected
  amount and average charges per mandate.
- `GET /api/merchants/:address/revenue` — gross, fee and net per `day`, `week`
  or `month` bucket.
- `GET /api/merchants/:address/churn` — mandates started, cancelled, ended and
  completed per bucket, and the net.
- `GET /api/merchants/:address/forecast` — projected charges over the next N
  days, net of fees.
- `GET /api/protocol/fees` — the protocol's fee revenue per `day`, `week` or
  `month` bucket of ledger close time (#149).
- `GET /api/plans?sort=subscribers` — plans ranked by active mandates, ties
  broken by plan id; refuses `cursor` and returns `nextCursor: null` (#148).
- `GET /api/merchants/:address/profile` — the merchant's **self-declared**
  display name and URL; `404 profile_not_found` when none is set. Plan
  responses gained `merchantName` (the same self-declared name, or `null`)
  (#147).
- `GET /api/merchants/:address/unpaid` — due mandates the last known vault
  balance cannot cover, with `balance`, `shortfall` and `overdue_seconds`,
  longest overdue first (#146).
- `GET /api/subscribers/:address/upcoming` — charges due over the next N days,
  with their projected times.
- `GET /api/subscribers/:address/charges.csv` — the subscriber's settled
  payments as a CSV download: date, merchant, plan, amount, fee and tx hash.
  `from`/`to` accept unix seconds.
- `GET /api/mandates?ids=` — up to 100 mandates in one request.
- `GET /api/mandates/:id/charges?from=&to=` — bound the settlement history by
  ledger close time. Each bound accepts unix seconds or an ISO 8601
  date/date-time; a date-only bound covers its whole UTC day. Both are
  inclusive. An invalid value or `from > to` is `400 invalid_request`.
- `POST /api/webhooks` — register a URL for signed `charged` events.
- `POST /api/webhooks/:id/rotate` — replace a webhook's signing secret. During
  the overlap `Payflow-Signature` lists two signatures,
  `sha256=<new>, sha256=<old>`; receivers that compare the whole header with
  one signature must accept any listed one instead.
- `POST /api/webhooks/:id/test` — deliver a signed `ping` event and report the
  attempt's status code and latency. Receivers see a new `event` value,
  `ping`.
- `GET /api/webhooks/:id/deliveries` — paginated history of the webhook's
  last 100 delivery attempts, including request-body hash, bounded response
  snippet and latency.
- `POST /api/webhooks/:id/deliveries/:deliveryId/redeliver` — immediately
  retry a recorded delivery with its original payload and idempotency key.
- `GET /api/auth` and `POST /api/auth` — SEP-10 sign-in. Every webhook route
  also accepts the issued JWT as `Authorization: Bearer <token>`; signed
  messages keep working unchanged.
- `GET /api/merchants/:address/cohorts` — per signup cohort (`day`, `week` or
  `month` of ledger close time), the mandates still active after 1, 2, 3...
  buckets, as `active` and `share` (#142).
- `GET /api/plans/:id/stats` gained `averageLtv` and `medianLtv`, and
  `GET /api/merchants/:address/subscribers` gained `ltv` per subscriber:
  lifetime value net of the protocol fee, as decimal strings. `ltv` equals
  `totalCollected`, which already summed the merchant's net amounts (#143).
- `GET /api/mandates/:id/attempts` — the keeper's charge attempts for the
  mandate over the last 90 days, newest first: `result` (`settled`, `failed`
  or `skipped`), `errorCode`, `txHash`, `shortfall` on a skipped attempt, and
  the backoff that followed (#144).
- Webhooks receive two new `event` values from the keeper: `charge.failing`
  on a mandate's third consecutive failed attempt (with `shortfall`,
  `next_retry_at` and `error_code`) and `charge.recovered` when it next
  settles (with `tx_hash`), each once per streak (#145).
- `/api/<network>/...` — every route again, per configured network.
- `/api/mandates` and `/api/plans` accept `?cursor=` and return `nextCursor`.
- `/api/stats` reports charge volume and fees; `/api/due` gained `funded`;
  `/api/merchants/:address/summary` gained `arr` and per-token totals;
  `/health` reports the active RPC endpoint and the full list.
- `GET /api/webhooks/events` — the webhook event types, each with a JSON
  Schema draft-07 of its delivery body (#481).
- `GET /api/subscribers/:address/upcoming-charges` — the next three charges
  across a subscriber's active mandates (#483).
- `/api/stats` gained `total_active_mandates`, `total_volume_usd_30d`,
  `total_merchants` and `indexed_through_ledger`, and its answer is now cached
  for one minute, so existing fields can trail the projection by that long
  (#484).


### Deprecated

- **The unversioned `/api/...` alias** is deprecated in favour of
  `/api/v1/...` (#231). Announced 2026-12-22 (`Deprecation: @1797897600`), with
  a `Sunset` date of 2027-06-22; it keeps working until then. Replace the
  prefix: `/api/plans` becomes `/api/v1/plans`, and the same for network
  aliases. Responses carry `Deprecation`, `Sunset` and
  `Link: <https://github.com/MMM-pay/payflow-backend/blob/main/API_CHANGELOG.md>; rel="deprecation"`,
  and the alias operations are `deprecated: true` in the OpenAPI document.

### Changed

- **`/api/v2` returns every timestamp as an RFC 3339 string (#232).** `/api/v1`
  and the `/api` alias are unchanged. See
  [Migrating from v1 to v2](#migrating-from-v1-to-v2).
- **`failures` on `GET /api/mandates/:id/attempts` counts only the mandate's
  own failures (#248).** An attempt that failed for a reason outside the
  mandate (the RPC or network, a stale sequence number, a refused keeper
  signer) keeps the streak it found and carries a `retryAt` one base delay
  away; a permanent refusal carries a `retryAt` at the longest backoff. The
  response shape is unchanged.
- **The typed client calls `/api/v1`.** Response types and behaviour are
  unchanged; only the path prefix moves. A client still calling `/api` keeps
  working through the alias (#173).
- **Parameters the API does not accept are now refused.** `400
  invalid_request`, with `error.details` naming the parameter, instead of an
  empty page: a mistyped address (checksum included), an unknown `status`, a
  non-numeric id, an oversized `limit`.
- **An unknown mandate's charges are `404 mandate_not_found`** rather than
  `200` with an empty list.
- **`charges.created_at` is the ledger's close time** in unix milliseconds, not
  the moment the indexer saw the charge. Rows written earlier keep the value
  they were given.

### Fixed

- **The documented totals of the churn, revenue and protocol-fee reports no
  longer claim a `bucket` field.** The runtime responses never carried one;
  the response schemas reused the per-bucket schema, so a consumer validating
  against the document saw a required field that could not exist. Found by
  the new consumer contract test (#174).

## [0.2.0] - 2026-10-09

### Added

- `GET /health` reports `starting`, `ok` or `catching_up`, the indexer cursor,
  its lag behind the network and the last error.
- `mandate_ended` events are projected as `Cancelled`, and a mandate records
  who ended it in `ended_by`.

## [0.1.0] - 2026-09-02

- The first API: `/api/plans`, `/api/mandates`, `/api/merchants/:address/*`,
  `/api/subscribers/:address/*`, `/api/vault/:address*`, `/api/protocol`,
  `/api/due` and `/health`. Every amount is a decimal string in the token's
  smallest unit.
