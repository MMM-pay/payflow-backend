# Changelog

All notable changes to `@mmm-pay/payflow-client`. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the package uses
[semantic versioning](https://semver.org/).

## [Unreleased]

### Added

- `merchantDailyActiveSubscribers(address, { from, to })` for
  `GET /api/v1/merchants/:address/dau`: distinct subscribers with an active
  mandate per UTC day, with the `DailyActiveSubscribers` type.
- `batchPlans(ids)` for `POST /api/v1/plans/batch`: up to 50 plans in one
  request, with the `BatchPlansResponse` and `BatchPlanError` types.
- `tokens({ cursor, limit })` for `GET /api/v1/tokens` and `token(id)` for
  `GET /api/v1/tokens/:id`, with the `TokenPage` and `KnownToken` types.
- `subscriberDashboard(address)` for
  `GET /api/v1/subscribers/:address/dashboard`: active mandates, next charges
  and vault balances in one call, with the `SubscriberDashboard` and
  `NextCharge` types.
- `next_due_at` on `MandateRow`, and the status counts and `chargedByToken` on
  `StatsResponse`.
- `V2Response<T>`: a response type as `/api/v2` returns it, with timestamps as
  RFC 3339 strings. The client itself still calls `/api/v1`.
- `subscriberUpcoming(address, days?)` for
  `GET /api/v1/subscribers/:address/upcoming`: the charges a subscriber will
  be billed over the next `days`, merged across every active mandate, with
  `UpcomingCharge` and `UpcomingChargesResponse` exported as shared types.
- `activeSubscribers` on plan responses and `sort: "subscribers"` in `plans()`:
  counts distinct subscribers with at least one active mandate per plan.
- `chargeAttempts(mandateId, { limit })` for `GET /api/v1/mandates/:id/attempts`:
  the keeper's attempts to charge a mandate, with the result, error code,
  transaction hash and shortfall of each, and the `ChargeAttemptPage` and
  `ChargeAttemptRow` types.

## [0.1.0] - 2026-10-22

### Added

- The typed client as a standalone package, built from the same response
  types the backend routes use. It has no runtime dependencies: `fetch` is
  the only API it needs, so it runs in Node.js, Bun, Deno, and browsers.
- `PayflowClient` for the read-only endpoints: health, plans, mandates,
  charges, due mandates, merchant and subscriber summaries, merchant churn
  and revenue, stats, protocol, vault, and keeper history.
- `PayflowApiError`, which carries the HTTP status and the parsed error
  envelope.
