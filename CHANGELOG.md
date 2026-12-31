# Changelog

All notable changes to payflow-backend. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[semantic versioning](https://semver.org/).

## [Unreleased]

### Changed
- **Runs against the v0.3.x contracts.** The bundled event spec, indexer and
  keeper follow the suite deployed on testnet on 2026-12-31, and the shipped
  configuration points at it. The keeper calls `charge(keeper, mandate_id)`, so
  its own address earns the plan's keeper tip, and reads the per-contract error
  codes (vault 2xx, subscription 3xx). The indexer projects plan changes,
  mandate transfers, charge-cap changes and contract upgrades, and stores the
  protocol fee, keeper tip and referral share together as a charge's `fee`.

### Fixed
- **Reorg detection works on testnet.** Ledger hashes were read 64 at a time,
  tens of megabytes of metadata that ran into the RPC timeout, so none was ever
  stored. Pages are now 10 ledgers, only missing ledgers are read, and the
  whole window is compared only when the newest stored hash has changed.

### Added
- **Monthly merchant summary webhook (#460).**
  `POST /api/merchants/:address/reports/monthly` queues the current UTC month's
  MRR, new subscribers, churn and top plan to webhooks subscribed to
  `monthly_report`; merchant notification preferences can enable or disable
  the event, and a merchant/month receipt prevents duplicate sends. The
  endpoint accepts a fresh merchant signature or a SEP-10 bearer token.
- **Trustworthy indexer lag metric (#239).** `payflow_indexer_lag` is now absent
  until the chain head is known instead of reporting `0`, and no longer spikes
  to the whole chain height during the first pass after a restart. The new
  `payflow_indexer_latest_ledger_timestamp_seconds` gauge says when the head was
  last read, and the `PayflowIndexerHeadUnseen` alert fires when the lag is
  frozen because the RPC is down or the indexer is paused.
- **Backfill a ledger range on demand (#237).** `npm run cli -- backfill --from
  <ledger> --to <ledger> --yes` reprocesses one range behind the cursor, without
  moving it, to recover from a gap without a full reindex. Ledgers past the
  RPC's retention are read from `ARCHIVE_URL`. Later lifecycle events are
  re-applied afterwards, so recovered history never overrides newer state.
- **Token list (#234).** `GET /api/tokens` lists the tokens plans are priced in
  with their symbol, name and decimals, next to the existing
  `GET /api/tokens/:id`.
- **Bulk plan lookup (#233).** `POST /api/plans/batch` returns up to 50 plans in
  one call, with a per-id error for ids that do not exist.
- **`HttpArchive` decodes what it reads.** Archive answers carry base64 XDR,
  which was handed to the indexer unparsed; it is now parsed like an RPC
  answer, and a paged request no longer sends `startLedger=undefined`.
- **`axios` is overridden to 1.21 or later**, which fixes GHSA-6746-99mh-37fc;
  `@stellar/stellar-sdk` pins the affected 1.20.0.
- **Daily active subscribers (#456).** `GET /api/merchants/:address/dau` returns
  the distinct subscribers with an active mandate on each UTC day, for up to 90
  days. Paused time does not count.
- **RFC 3339 timestamps in `/api/v2` (#232).** The v2 serializer writes every
  integer timestamp as an RFC 3339 UTC string, and the OpenAPI document
  describes v2 with its own `…V2` schemas. Both are built from the list in
  `src/lib/timestamps.ts`. v1 responses are unchanged.
- **Next due time on mandates (#226).** Every mandate response carries
  `next_due_at`.
- **Subscriber dashboard (#222).** `GET /api/subscribers/:address/dashboard`
  returns active mandates, next charges and vault balances in one call.
- **Mandate counts by status on `/api/stats` (#228)**, with the total charged
  per token.
- **Tests: `Retry-After` follows the rate-limit window (#475).** The header is
  checked against a 5 s and a 90 s window and must agree with `RateLimit`.
- **Docker Compose runs the full stack (#476).** `docker-compose.yml` starts
  PostgreSQL, the API and the indexer as separate services with health checks,
  and the keeper and Redis behind the `keeper` and `redis` profiles. The
  default storage moves from SQLite to PostgreSQL; the old `payflow-data`
  volume is no longer used.
- **`docs/MIGRATION_V2.md` (#477).** How v1 and v2 coexist, the entry format
  for each breaking change, and the checklist for landing one. The list is
  empty until the first one lands.
- **Release images for `linux/amd64` and `linux/arm64`, gated by Trivy
  (#479).** The release workflow scans each platform and publishes only if no
  fixable `CRITICAL` vulnerability is found, with semver tags.
- **GDPR right-to-erasure endpoint (#459).** `DELETE /api/v1/subscribers/:address/data`
  (also under the versioned and network aliases) lets a subscriber erase their
  personal data from the read-side projection after proving their address with
  a SEP-10 JWT. Subscriber-linked rows are soft-deleted with an `erased_at`
  timestamp; subscriber-facing reads exclude them, while aggregate totals and
  counts stay for merchant revenue and protocol statistics. A `subscriber_erasures`
  registry keeps erasure idempotent and reapplies it after a projection rebuild.
  Nothing is removed from chain or the raw event archive. Documented in
  `docs/THREAT_MODEL.md`.
- **Batch mandate status lookup (#453).** `POST /api/mandates/batch` takes up to
  50 ids in one request and returns a map of id to mandate object, with a
  per-id error for ids that do not exist; more than 50 ids is
  `400 too_many_ids`. Documented in the OpenAPI spec.
- **Merchant volume per token (#486).** `GET /api/merchants/:address/volume`
  returns `{ date, token, volume }` points of the gross amount billed per
  `hour`, `day` or `week` bucket, optionally for one `token` and a `from`/`to`
  range. It is in the OpenAPI document and the typed client.
- **Per-plan charge success rate (#482).** Plans carry
  `charge_success_rate_30d`, the share of the keeper's charge attempts that
  settled over the last 30 days (`null` when there were none).
- **Response-time SLO in CI (#480).** A `perf` job runs
  `benchmarks/slo.ts` against a seeded database and fails when the p99 of
  `/plans`, `/mandates` or a merchant's revenue report exceeds the limits in
  `benchmarks/slo.json`.
- **Keeper stall runbook (#478).** `docs/KEEPER_RUNBOOK.md` gains a
  `Keeper stall` section: how to spot a stalled keeper, how to restart it
  without double-charging and how to check that no mandate was missed.
- **Graceful keeper shutdown finishes in-flight charges (#255).** `Keeper.stop()`
  now returns a promise that resolves once every running pass — scheduled or
  triggered from `/admin` — has finished, and the API process's shutdown waits
  on it (bounded by `SHUTDOWN_TIMEOUT_MS`). The one-shot `npm run keeper`
  command, which used to die mid-transaction on `SIGTERM`, now stops picking
  up mandates, lets the charges in flight confirm and be recorded, and closes
  the database afterwards; past the deadline it exits non-zero. Charges a
  worker had claimed but not yet submitted when the signal landed are released
  immediately instead of being held for `KEEPER_CLAIM_TTL_S`. The HTTP API is
  unchanged.
- **Tests: a failed transfer never advances a mandate's due date (#256).** A
  charge that fails on chain, is rejected on submission, is refused by the
  contract or by authorization, never confirms, or cannot reach the RPC leaves
  the mandate row untouched and the same due charge is retried once its
  backoff lapses — including the failing member of a `charge_many`.
- **Configurable indexing batch size and poll interval (#241).**
  `INDEXER_BATCH_SIZE` sets how many ledgers one batch reads and applies
  before the cursor moves (default 8,000, the RPC's getEvents window; 1–8,000),
  replacing the hard-coded window, and each network may pace itself with
  `<NAME>_INDEXER_BATCH_SIZE` and `<NAME>_INDEXER_INTERVAL_MS`. A smaller batch
  commits more often and replays less after a crash; a larger one still starts
  no later than the RPC allows. Responses are unchanged.
- **PostgreSQL pooling is sized and bounded (#263).**
  `DATABASE_POOL_MAX` (default 10) caps the connections one process holds,
  `DATABASE_ACQUIRE_TIMEOUT_MS` (default 10,000) bounds the wait for a free
  connection — a saturated pool fails with an error naming that variable
  instead of queueing forever — and `DATABASE_STATEMENT_TIMEOUT_MS`
  (default 30,000) is sent as `statement_timeout` with every connection, so
  PostgreSQL cancels a runaway query instead of pinning the connection. The
  schema-creation connection at startup uses one connection and the same
  timeouts.
- **Concurrent settlement with a bounded worker pool (#249).**
  `KEEPER_CONCURRENCY` caps the settlement transactions a keeper pass keeps in
  flight (default: one per channel account; a cap above the number of channels
  fails startup). Each in-flight transaction leases its own channel account
  from a pool, so no account ever has two transactions in flight, and a
  `txBadSeq` re-reads the channel's sequence and resubmits up to twice. Before
  submitting, each due charge is claimed in the new `keeper_claims` table with
  one atomic upsert, so two workers or two keeper processes sharing a database
  never settle the same mandate; an abandoned claim lapses after
  `KEEPER_CLAIM_TTL_S` (default 300 s). On shutdown the keeper starts nothing
  new and lets in-flight settlements finish. New gauge:
  `payflow_keeper_in_flight`. The HTTP API is unchanged.
- **A versioned API (#173).** Every route is served under `/api/v1/...` and
  `/api/...` remains an alias, mounted from the same router, so an existing
  client keeps working and a breaking change lands in the next version. The
  OpenAPI document lists both surfaces, and the typed client calls `/api/v1`.
- **A consumer schema artifact (#174).** `npm run schema` writes the OpenAPI
  3.1 document to `api-schema.json` and CI publishes it as the `api-schema`
  artifact. `test/consumer.test.ts` validates the golden response fixtures
  against the documented response schemas, so the published contract and the
  responses the tests see cannot drift apart.
- **A dev container (#176).** `.devcontainer/` uses Node 22, runs `npm ci`,
  installs the Stellar CLI and recommends the project's editor extensions, so
  a Codespace needs no host setup.
- **A readable API reference (#162).** `GET /api/docs` renders the OpenAPI
  document with ReDoc. The page, its bootstrap and the ReDoc bundle are all
  served by the service, so the reference works offline with no third-party
  CDN. The CSP is widened only with `worker-src 'self' blob:` for ReDoc's
  search worker; every other directive stays helmet's default.
- **The typed client as a standalone npm package (#163).**
  `@mmm-pay/payflow-client` is built from the same response types as the
  backend and has no runtime dependencies. It keeps its own version and
  changelog under `client/`, and `client-v*` releases publish it with npm
  provenance.
- **A mandate's charges can be filtered by date (#164).**
  `GET /api/mandates/:id/charges` accepts `from` and `to`, as unix seconds or
  ISO 8601 dates (a date covers its whole UTC day), and returns only charges
  whose ledger close time falls in the inclusive range. A `from` after `to` is
  `400 invalid_request`, and the filter is served by a
  `(mandate_id, created_at)` index.
- **A subscriber's payments can be exported as CSV (#165).**
  `GET /api/subscribers/:address/charges.csv` streams every settled charge
  oldest first, with date, merchant, plan, amount, fee and tx hash. Amounts
  are decimal strings in token units, and `from`/`to` bound the range.
- **Protocol fee revenue over time (#149).** `GET /api/protocol/fees` sums
  charge fees per `day`, `week` or `month` bucket of ledger close time,
  reading only the requested window through a covering index on
  `charges(created_at, fee)`.
- **Most popular plans (#148).** `GET /api/plans?sort=subscribers` ranks plans
  by active mandates, ties broken by plan id, counting each plan through a
  covering index on `mandates(plan_id, status)`.
- **Merchant profiles (#147).** The plan registry's `profile_updated` event is
  in the spec and projected into `merchant_profiles` (replay-safe: an older
  event never overwrites a newer profile), served at
  `GET /api/merchants/:address/profile` and joined onto plans as
  `merchantName`. The profile is self-declared and unverified.
- **Unpaid mandates report (#146).** `GET /api/merchants/:address/unpaid` lists
  the merchant's due mandates whose last known vault balance cannot cover the
  charge, using the same funded test as `/api/due`, with the shortfall and
  time overdue, longest overdue first.
- **SEP-10 sign-in for merchant-only endpoints (#141).** `GET /api/auth` issues
  a SEP-10 challenge signed with `SEP10_SIGNING_KEY`, and `POST /api/auth`
  verifies the signed challenge and returns a short-lived JWT. Webhook routes
  accept it as a bearer token beside their signed messages.
- **Webhook delivery history (#140).** Every delivery attempt is logged, the
  newest 100 per webhook, and served at `GET /api/webhooks/:id/deliveries`.
- **Webhook secret rotation (#139).** `POST /api/webhooks/:id/rotate` returns a
  new secret once; both secrets sign for `WEBHOOK_SECRET_OVERLAP_S`.
- **Webhook test events (#138).** `POST /api/webhooks/:id/test` delivers a
  signed `ping` through the normal path and reports status code and latency.
- **A coverage report with a minimum threshold (#49).** `npm run test:coverage`
  runs the tests with Node's own coverage and writes an lcov report to
  `lcov.info`, which CI uploads as an artifact. The `coverage` job
  fails when the line coverage of `src/` falls below the threshold
  `--test-coverage-lines` sets: 94%, the measured baseline of 96.63% minus
  two percentage points. No coverage tool is added as a dependency — the test
  runner already knows how to measure itself.
- **An operator CLI (#41).** `npm run cli -- <command>` answers the questions an
  incident asks — is the projection current, what does mandate 42 look like,
  what is due, settle this mandate, rebuild the projection — without an ad-hoc
  script or a hand-written SQL query. `status`, `mandate` and `due` read the
  projection only and need no network; `charge` and `reindex` use the keeper and
  the indexer themselves, so the CLI cannot drift from what the service does.
  Every command has its own `--help`. The two commands that change something
  refuse to run until `--yes` says so, amounts are printed as the decimal
  strings the projection stores, and no secret is ever printed. `status --api`
  adds the running instance's verdict and the live indexer's health — whether
  it is paused, what it last failed on, how many events it rejected — which the
  projection file on its own does not hold. `reindex --from` refuses to move
  the cursor *forwards*, because the ledgers in between would never be applied;
  `--skip-ahead` is how an operator accepts that gap on purpose.
- **A `doctor` command (#300).** `npm run cli -- doctor` is the pre-flight
  check: it validates the environment, validates the keeper's signing keys
  (printing only public keys), opens the projection — SQLite from its file, or
  PostgreSQL through the same store the service uses — probes every configured
  RPC endpoint through the failover client, and reports the projection's lag.
  Each check is its own line with `OK`, `WARN` or `FAIL`; a failure exits
  non-zero so a deployment probe can gate on it, while a warning (no keeper
  key, or a node that is catching up) does not. `--json` prints the same
  report as a machine-readable object, and secrets and PostgreSQL passwords
  never reach either form.
- **The error envelope is checked across routes (#297).** `test/error-envelope.test.ts`
  exercises one error path from every mounted router — plans, mandates,
  merchants, the fallthrough 404 and the unauthenticated admin 401 — and
  asserts the single documented `{ error: { code, message, requestId } }`
  shape, the status code, the JSON content type and the echoed request id on
  both `/api/v1` and its `/api` alias.
- **A raised, enforced coverage gate (#298).** `npm run test:coverage` now
  fails below 95% lines, 90% functions and 85% branches of `src/` instead of
  the line-only 94% gate, so a new branch or handler without a test is caught
  by CI rather than by review.
- **Simultaneous writes are tested (#299).** `test/concurrency.test.ts` sends
  a burst of parallel PUTs to the notification-preferences endpoint — across
  merchants and to one merchant — and asserts every write lands, the upsert
  leaves exactly one row per merchant, each stored set is one complete
  submission rather than a torn mixture, and a burst of badly signed writes
  is refused with 401 and leaves nothing behind.
- **An API changelog and a deprecation policy (#172).** `API_CHANGELOG.md`
  records what changed in the HTTP API apart from the service's own changelog,
  and states how long a deprecated field or route keeps working: one minor
  release of notice, announced in the response with `Deprecation` and `Sunset`
  headers and in the OpenAPI document with `deprecated: true`. The document's
  `externalDocs` links the file, and a test reads it to prove the link and the
  policy are both there.
- **Keeper dry-run mode (#38).** `KEEPER_DRY_RUN=true` makes a settlement pass
  rehearse instead of settle: every due charge is built and simulated against
  the RPC exactly as a real pass would — account lookup, inclusion fee,
  vault-balance skips and key rotation included — but the keeper stops after
  the simulation: nothing is signed, `sendTransaction` is never called, and
  backoff, pass history and metrics are left untouched. Each mandate answers
  `simulated`, carrying the simulation's error when the charge would fail, so
  an operator can exercise a first run on a new deployment before it costs a
  fee. The new variable is in the README's configuration table.
- **An OpenAPI description of the API (#7).** `GET /api/openapi.json` serves an
  OpenAPI 3.1 document covering every route and `/health`, with the parameters
  each route takes, the responses it answers and the schema of each body.
  Amounts are documented as decimal strings in the token's smallest unit, so a
  generated client knows not to read them as numbers. A test compares the
  document with the routes Express registers, so a route that is added without
  being documented fails the build.
- **Prometheus metrics (#9).** With `METRICS_ENABLED=true` the service serves
  `/metrics` in the Prometheus text format: gauges for the indexer's cursor,
  the latest ledger and the lag, and counters for the events applied, the
  charges settled, the charges failed and the keeper passes. The endpoint is
  off by default; the new variable is in `.env.example` and the README's
  configuration table.
- **The keeper skips mandates the vault cannot cover (#8).** Before it settles
  anything, the keeper reads `vault.balance(subscriber, token)` from the
  contract — a read-only simulation, no transaction and no fee — and skips a
  mandate whose amount the vault does not hold, logging the shortfall once per
  pass. A balance that cannot be read is not treated as a shortfall, so an RPC
  hiccup never stops a settlement. `GET /api/due` gained a `funded` flag per
  mandate, computed from the last vault balance the indexer saw.
- **Merchant revenue over time (#12).** `GET /api/merchants/:address/revenue`
  reports what a merchant took in, what the protocol took and what was left,
  in `day`, `week` or `month` buckets: `gross`, `fee` and `net` per bucket,
  all decimal strings in the token's smallest unit. The buckets come from the
  close time of the ledger each charge was emitted in, so the report is the
  chain's own history and replaying a ledger range leaves it unchanged. The
  typed client gained `merchantRevenue`.
- **Request validation (#14).** Query and path parameters are validated with
  zod instead of being cast: an address must be a real Stellar StrKey (an
  account `G...` or a contract `C...`, checksum included), a `status` must be
  one the projection writes, an id must be a positive integer and a `limit`,
  `days` or `bucket` must be a value the API knows. A bad one is answered
  with `400 invalid_request` and an `error.details` list naming it, so a
  client bug looks like an error instead of an empty page. Valid requests are
  unaffected.
- **Local development with Docker (#11).** `docker-compose.yml` runs the
  service from the same `Dockerfile` the deployment uses, reads `.env` and
  keeps the projection on a named volume, so `docker compose up` is enough to
  run the backend. CI builds the image (and pushes nothing), so a Dockerfile
  that no longer builds is caught before it reaches a deployment.
- **Parallel settlement with keeper channel accounts (#36).** Extra signing
  accounts listed in `KEEPER_CHANNEL_SECRETS` become parallel settlement
  channels: due mandates are pulled from one shared queue by one worker per
  channel, so every account sequences its own transactions (paying its own
  fees) while channels settle concurrently — a single key manages only a few
  charges per minute and large merchants were billed hours late. A channel
  whose account cannot pay is skipped for the pass (logged by public key) and
  its share settles through the live channels instead of backing off against
  a dead key; with one channel the pass is the old sequential behaviour and
  makes no extra RPC call. A fee-bump design was rejected because a fee bump
  consumes the *fee source's* sequence number, which would serialize every
  transaction against the main key again. Tested with three channels: no
  sequence-number collisions, all channels sign, results keep due order.
- **Merchant churn metrics (#30).** `GET /api/merchants/:address/churn` reports
  how a merchant's mandate base moved over time: mandates started, cancelled
  by the subscriber, ended by the merchant, and completed, plus the net, in
  `day`, `week` or `month` buckets. The indexer records each lifecycle event
  in a new `mandate_events` log stamped with the ledger's close time, so the
  buckets are the chain's calendar and not the indexer's wall clock, and
  replaying a ledger range leaves the report unchanged.
- **Per-plan statistics (#29).** `GET /api/plans/:id/stats` reports a plan's
  active and total mandates, cancellations, gross amount collected and the
  average number of settled charges per mandate, so merchants can compare
  plans side by side. The collected total stays a decimal string in the
  token's smallest unit, and an unknown plan is `404 plan_not_found`.
- **Zero-downtime keeper key rotation (#71).** The keeper accepts a standby
  key in `KEEPER_SECRET_NEXT`: if the active key's source account is unusable
  it rotates mid-pass and retries the same mandate, and after a pass settles
  with the new key it logs that the previous key can be retired. Secrets are
  reloaded on `SIGHUP` (`.env` re-read, config re-validated) so promotion of
  the standby needs no restart. Tested by swapping keys between passes.
- **Typed API client (#72).** `src/client/index.ts` is a small typed fetch
  client for every endpoint, returning the same response types the route
  handlers annotate their bodies with (`src/routes/types.ts`) — shared, not
  copied. Exposed as the `payflow-backend/client` subpath after `npm run
  build` and tested against the HTTP test server.
- **Spec-driven event decoding (#73).** Event shapes live in the committed
  contract spec `src/lib/event_spec.json`. The indexer validates every
  decoded event before projecting it: mismatches (renamed fields, wrong
  types, extra data or topics) are logged with the exact problems, counted
  per pass in `TickResult.mismatched` and in `/health`'s
  `indexer.mismatchedEvents`, and never stored as zeros.
- **`arr` on the merchant summary.** `/api/merchants/:address/summary` now
  reports annual recurring revenue next to `mrr`: every active mandate
  normalised to a 365-day year. Both formulas are documented in the README.
- **Parallel window backfill (#59).** The indexer fetches up to
  `INDEXER_FETCH_CONCURRENCY` (default 4, max 16) 8,000-ledger windows at
  once and applies them in ledger order. The cursor advances only after a
  window is applied, so a failed later window resumes at the last applied
  one; `1` restores strictly sequential reads.
- **Batch mandate lookup (#61).** `/api/mandates?ids=1,2,3` returns up to 100
  mandates in one request. Unknown ids are omitted, more than 100 ids is
  `400 too_many_ids`, and a non-numeric id is `400 invalid_ids`. The typed
  client's `MandatesQuery` gained `ids`.
- **SQL template lint rule (#65).** ESLint rejects `prepare()` calls whose
  SQL is an interpolated template literal. Vetted static fragments carry an
  explained `eslint-disable-next-line` comment, and a test runs the real
  config against a deliberately bad query to prove the rule fires.
- **Volume and fee statistics (#55).** `/api/stats` reports 24-hour and all-time
  charge volume (gross: net amount plus protocol fee), total fees and the
  number of merchants with an active mandate, alongside the existing counts.
  Amounts are decimal strings.
- **RPC endpoint failover (#60).** `SOROBAN_RPC_URL` now accepts a comma-separated
  list. Calls go to the active endpoint and switch to the next when one fails;
  a health probe prefers the endpoint with the freshest ledger, so a reachable
  but lagging node does not hold the indexer back either. `/health` reports the
  active endpoint and the full list under `rpc`.
- **`/api/subscribers/:address/upcoming` (#62).** Projects each active mandate's
  charges over the next `days` (default 30, capped at 365), following the
  contract's scheduling rule — a due mandate at `now`, a future one at its
  `next_charge`, then every `period` — and stops at a mandate's remaining
  `max_charges` allowance. Each entry is the gross per-charge the subscriber
  pays, with the projected time; `truncated` flags the per-mandate cap.
- **`/ready` readiness probe (#58).** Answers 503 (`starting`, then `catching_up`)
  until the indexer's projection trails the network by no more than 120
  ledgers, so orchestrators do not route traffic to an instance that is still
  backfilling. `/health` stays a liveness probe answering 200.
- **Merchant revenue forecast (#63).** `/api/merchants/:address/forecast` projects
  the charges a merchant's active mandates will produce over the next `days`
  (default 30, capped at 365), each occurrence net of the mandate's fee, and
  returns the window and assumptions it used.
- **Token-protected `/admin` operator endpoints (#64).** Trigger an indexer pass,
  run a keeper pass, or read the keeper's backoff list. They exist only when
  `ADMIN_TOKEN` is set, require `Authorization: Bearer`, and the token is
  compared in constant time. Triggered passes queue behind any pass already
  running rather than overlapping it.
- **Dependabot and an audit gate**: weekly npm and GitHub Actions updates, and
  CI now fails on high or critical advisories in production dependencies
  (`npm audit --omit=dev --audit-level=high`).
- **Container image on release**: pushing a `v*` tag builds the Dockerfile and
  publishes `ghcr.io/mmm-pay/payflow-backend:<version>` to GHCR.
- **A Dockerfile and Fly.io configuration**: a multi-stage image that runs the
  API and indexer as a non-root user, and a `fly.toml` with a volume for the
  SQLite file, `/health` checks and autostop.
- **Several networks from one instance**: `NETWORKS` lists extra networks
  beside the default one. Each gets its own indexer, cursor and SQLite
  database, and its routes under `/api/<name>/...`; unprefixed routes keep
  serving the default network unchanged. `/health` reports every network.
- A route test suite for two configured networks.
- **Cursor pagination for list endpoints (#3).** `GET /api/plans` and
  `GET /api/mandates` accept an opaque `?cursor=` and return `nextCursor`,
  keyed on the primary key (`id DESC`) instead of an offset, so clients can
  page past the 200-row cap. `nextCursor` is `null` on the final page, the
  existing `limit` behaviour is unchanged (capped at 200), and an invalid
  cursor is answered `400 invalid_request`. The typed client gained `cursor`
  on `PlansQuery` and `MandatesQuery`, and the OpenAPI document gained the
  parameter and `nextCursor` on both pages.
- **Full-history archive backfill (#4).** The indexer detects when the stored
  cursor falls behind the oldest ledger the RPC still serves, logs a
  structured warning naming the exact missing ledger range, and refuses to
  advance the cursor past the gap unless `ALLOW_GAPS=true` is set. With
  `ARCHIVE_URL` configured, an `HttpArchive` backfills the gap with
  idempotent event application before indexing continues, so a service
  offline longer than RPC retention does not silently under-report. Both
  variables are in `.env.example` and the README's configuration table.
- **Webhook dispatcher for charge events (#5).** Merchants register a URL
  with `POST /api/webhooks`, proving control of their Stellar address with an
  ed25519 signature. Each `charged` event dispatches a signed `POST`
  (`Payflow-Signature: sha256=<hex>` HMAC, `Idempotency-Key` for at-least-once
  delivery) per registered webhook. Failing deliveries retry with exponential
  backoff for at most five attempts before the webhook is marked failed. The
  indexer's `events` feed drives delivery, and a short-cadence retry pass
  makes progress between indexer passes.
- **Replay test against recorded testnet events (#6).** `test/fixtures/replay-events.json`
  records five real `getEvents` responses from the deployed contracts, and
  `test/replay.test.ts` replays them through `decodeEvent` and the projection,
  asserts the resulting database state matches a committed snapshot, and proves
  that replaying the fixture twice leaves the database unchanged.
- **Structured indexer progress every N ledgers (#359).** Each time the cursor
  moves `INDEXER_PROGRESS_LEDGERS` ledgers (default 10,000; `0` turns it off)
  the indexer logs one `indexer progress` line with the network, cursor,
  latest ledger, how far behind it is, the ledgers and events since the last
  line and the rate in ledgers per second, so a long catch-up shows movement
  even through ranges with no events.
- **The typed client reads charge attempts (#363).** The keeper already
  records every attempt with its outcome and reason in `charge_attempts`
  (#144); `PayflowClient.chargeAttempts` now reads them from
  `GET /api/v1/mandates/:id/attempts`, and the route is listed in the README.
- **A threat model for the public API (#360).** `docs/THREAT_MODEL.md`
  describes the assets, actors and trust boundaries, every entry point with
  how it authenticates, the merchant, SEP-10 and operator authorization
  model, the controls in place, and fifteen known risks with the code they
  live in and what contains them. It is linked from the README and
  SECURITY.md.
- **Webhook event catalogue (#481).** `GET /api/webhooks/events` lists every
  event type a delivery can carry (`charged`, `charge.failing`,
  `charge.recovered`, `ping`) with a JSON Schema draft-07 for its body.
- **A subscriber's next three charges (#483).**
  `GET /api/subscribers/:address/upcoming-charges` returns
  `{mandate_id, plan_name, amount, token, expected_at}` across all active
  mandates, soonest first.
- **Protocol health on `/api/stats` (#484).** The existing response gained
  `total_active_mandates`, `total_volume_usd_30d`, `total_merchants` and
  `indexed_through_ledger`, and is now cached for one minute. The USD figure
  sums tokens at par; there is no price feed.
- **`check` CLI command (#487).** `npm run cli -- check [--api <url>] [--json]`
  exits 0 when the API, database and Soroban RPC are all reachable, else 1.
- **`export --merchant <address>` writes a merchant's whole state as JSON
  (#488).** `npm run cli -- export --merchant G...` streams one JSON document
  to stdout: the merchant's profile, plans, mandates, charges and the churn log
  under `analytics`. Each table is read in keyset pages and written a row at a
  time, so a large merchant is never held in memory. The first keys are
  `schema` (`payflow-merchant-export`) and `schemaVersion` (`1`), so a future
  `import` can recognise the format; rows are the projection's own rows with
  every column. Webhooks (which hold secrets), derived tables and raw chain
  events are not exported.
- **Tests: `GET /api/mandates?subscriber=` (#485).** The subscriber filter was
  already served and documented; it now has tests for scoping by subscriber
  alone and together with `merchant`, pagination under the filter, an unknown
  subscriber and a malformed address, and a query-plan test that it is served
  by the `mandates_subscriber` index. The OpenAPI description says how to scope
  a subscriber's mandates to one merchant.

### Changed

- **The indexer writes a batch in one transaction, ledger by ledger (#247).**
  A batch's raw events, projection rows and cursor still commit together in a
  single transaction, and inside it each ledger is now written as a group: one
  multi-row `INSERT OR IGNORE` retains a ledger's raw events instead of one
  statement per event, then that ledger's decoded events are applied. One
  transaction per pass was rejected deliberately — a fetch failure after some
  batches have been applied has to leave their cursor in place, so the next
  pass resumes at the failed batch. Retain statements for a 4,000-event window
  drop from 4,000 to 400 (`npm run bench:indexer`), and indexing the same
  window through the real indexer went from 8,193 ms to 3,517 ms on PostgreSQL
  16 (2.33×) and from 730 ms to 541 ms on file-backed SQLite (1.35×).
  Responses and cursor semantics are unchanged.

- **The raw event feed reads one page per request (#364).** `GET /api/events`
  without a `name` filter now asks the database for one page plus one row
  (51) instead of a 200-row batch, and a `contract` filter is served by a new
  `(contract_id, ledger, event_id)` index, created on startup for SQLite and
  PostgreSQL alike, instead of walking every contract's events from the
  cursor. On 200,000 events, a page for a contract with 50 of them went from a
  91 ms parallel sequential scan to a 0.24 ms index scan on PostgreSQL 16, and
  from 99 ms to 5 ms through the route on SQLite. Responses, page sizes and
  cursors are unchanged.

- **The indexer's idempotency is tested under random orderings (#48).** The
  projection was checked against a handful of hand-written replays. A seeded
  generator now builds a random history across several mandates, plans and
  vault rows, applies it in ledger order, and applies the same history again
  as a shuffled, repeated replay; the two projections have to be identical.
  The seed is part of the test, so a failure is reproducible. The two orderings
  the projection does not survive — an update that arrives before the row it
  updates, and a pause that arrives after the unpause that followed it — are
  pinned down by their own tests, so what the property relies on is written
  down rather than assumed.

- **The test files are type-checked (#50).** `tsconfig.json` only covered
  `src/`, so a type error in a test was never reported: it surfaced as a
  confusing runtime failure, or not at all. A `tsconfig.test.json` now covers
  `test/` as well, the CI typecheck job runs it, and `npm run typecheck` runs
  both. The types that were wrong are fixed, not worked around.
- **A mandate that does not exist has no charges (#10).**
  `GET /api/mandates/:id/charges` used to answer `200` with an empty list for
  an unknown id, so "no such mandate" and "no charges yet" looked the same. It
  now answers `404 mandate_not_found`, like `GET /api/mandates/:id` does.
- **A charge is stamped with the chain's clock (#13).** `charges.created_at`
  was the moment the indexer happened to see the charge, so every charge
  indexed in one backfill shared one timestamp and any time-based view of the
  history was wrong after a redeploy. It is now the close time of the ledger
  the charge was emitted in, in unix milliseconds. The row is still written
  with `INSERT OR IGNORE`, so replaying a ledger range leaves the stored value
  untouched — which also means a row written before this change keeps the
  timestamp it was given. A charge whose event carried no close time falls
  back to the indexer's wall clock, and says so in the log.
- **Parameters the API does not accept are refused (#14).** `?status=whatever`,
  `/api/plans/abc`, a mistyped address and a malformed `limit` used to be
  cast and quietly matched nothing, so a client bug looked like an empty
  page. They are now `400 invalid_request`, with `error.details` naming the
  parameter and what was expected. Valid requests are unaffected, and an
  empty value (`?merchant=`) still means "no filter".
- **An empty `OTEL_EXPORTER_OTLP_ENDPOINT` means tracing is off.** The shipped
  `.env.example` leaves the variable blank, and a container that reads that
  file used to refuse to start over a URL that is not there.
- **Summary query indexes (#66).** Covering indexes for the merchant and
  subscriber summary aggregates (`mandates(merchant, status, period, amount)`,
  `charges(merchant, amount)`, `charges(subscriber, amount, fee)`) are added
  through the startup migration, so existing databases gain them without a
  rebuild. `EXPLAIN QUERY PLAN` now reports covering-index searches instead
  of table lookups.
- **One router per resource (#74).** `src/routes/index.ts` is split into
  `plans.ts`, `mandates.ts`, `merchants.ts`, `subscribers.ts` and `stats.ts`
  with shared query helpers in `helpers.ts`. No change in behaviour: paths,
  query handling and response shapes are identical and the existing API
  tests pass unchanged.

- **Express 5 (#77).** `express` and `@types/express` move to 5.x. No removed
  API was in use — no `app.del`, no `res.send(status)`, no wildcard or
  regex paths for path-to-regexp v8 to reject — so routes and response shapes
  are untouched and payflow-frontend needs no migration note. What does change
  is where a failure lands: Express 5 awaits a handler's result and forwards a
  rejected promise to the error middleware, so an `async` route no longer needs
  a manual `try`/`catch` to avoid leaving the caller hanging with an unhandled
  rejection. The four-argument handler in `src/app.ts` is now the single
  boundary for every failure, is exported as `errorHandler`, hands back errors
  whose response has already started, and logs `loggableError(err)` (type,
  message, status, stack) instead of the raw error — `body-parser` hangs the
  caller's request body off its `SyntaxError`, and that must not reach a log
  line.
- **The indexer routes events through a typed discriminated union (#489).**
  `src/lib/events.ts` gives every event the contract spec covers (and the
  admin `upgraded` event) its own interface with named, typed topics and
  data, joined into `KnownEvent`. `Indexer.apply` classifies each event, and
  its `switch` is checked for exhaustiveness by the compiler, so a new event
  type cannot be added without a handler. A name outside the union goes to one
  catch-all handler that logs it and skips it. Projection behaviour is
  unchanged.
- **List endpoints share one `withPagination` wrapper (#490).** `GET
  /api/plans` and `GET /api/mandates` validated `cursor` and `limit` and built
  `nextCursor` separately; both now use `withPagination` and `nextCursorOf`
  from `routes/helpers.ts`. Pagination behaviour is unchanged. When a request
  has several invalid parameters, an invalid `cursor` or `limit` is now
  reported before the others.

### Fixed
- **A `charge_many` fallback no longer collides on its own channel (#249).**
  When a batch fell back to single charges, they were submitted side by side
  from the same account and raced for one sequence number; they now go one
  after another.
- **Merchant totals no longer mix tokens (#56).** `/api/merchants/:address/summary`
  summed every charge into one figure even when the merchant's plans used
  several tokens. Revenue and MRR are now also grouped per token in a `tokens`
  array, and the flat fields report the default token (`TOKEN_ID`) when one is
  configured — without one they keep their previous all-token meaning.
- **`src/routes/auth.ts` imported `node:crypto` twice.** The two duplicate
  imports broke compilation; they are now one import.

### Security

- **No PII in logs at info level (#285).** Subscriber and merchant accounts
  are masked to `GABC...WXYZ` in access lines and in keeper, reconciler and
  webhook lines; client IPs are cut to their /24 or /48, `Forwarded`, `Cookie`
  and `Set-Cookie` are redacted, and webhook failures log the endpoint's host
  instead of its URL. Log searches that matched a full account must match the
  masked form; see SECURITY.md.
- **The bearer-token check is fuzzed (#284).** `test/auth-fuzz.test.ts` feeds
  `Sep10Auth.verify` and the `Authorization` header on merchant routes
  thousands of seeded malformed, expired, tampered and foreign tokens and
  asserts every one is refused the same way.
- Patched transitive advisories in `proxy-addr` (critical) and `qs`
  (moderate) with `npm audit fix`; the production audit is clean.


## [0.2.0] - 2026-10-09

Points at the v0.2.0 contract suite on testnet.

### Fixed

- **The keeper could stall behind failing mandates.** Every pass retried the
  25 oldest due mandates first, so 25 underfunded vaults blocked every other
  mandate indefinitely. A failed charge now backs off (1 minute, doubling, up
  to 6 hours) and a success clears it.
- **Passes could overlap.** Indexer and keeper ran on `setInterval`, so a pass
  slower than the interval ran alongside the next one. Overlapping indexer
  passes could move the cursor backwards; overlapping keeper passes submitted
  transactions with the same sequence number. Each loop now waits for its pass
  to finish.
- **A fresh indexer saw only the last ~11 hours.** With no cursor it started
  8,000 ledgers back. It now starts at `INDEXER_START_LEDGER` or, if unset, the
  oldest ledger the RPC node serves, and moves a cursor that fell out of
  retention forward instead of failing.
- **Ranges could end early.** A page with fewer than 200 events was taken to
  mean the range was exhausted. Paging now continues until a page is empty or
  passes the end of the range, which is passed to RPC as `endLedger`.
- **`npm run indexer` indexed one window and exited.** It now runs until it has
  caught up.
- **`npm run lint` could not run**: ESLint was not installed. ESLint 9 with
  typescript-eslint is configured and CI enforces it.
- **The Render blueprint could not deploy on the free plan**, which has no
  persistent disk. It now rebuilds the projection from the deployment ledger.

### Added

- `mandate_ended` events (a merchant ending a mandate) are projected as
  `Cancelled`, and mandates record who ended them in `ended_by`.
- `/health` reports `starting`, `ok` or `catching_up`, the indexer cursor, its
  lag behind the network, and the last error.
- A scheduled GitHub Actions keeper that settles due testnet mandates without
  an always-on server.

### Changed

- `@stellar/stellar-sdk` 13 → 17, for testnet's current protocol.
- 24 → 39 tests, including indexer sync against a fake RPC node, keeper
  backoff, and loop overlap.

## [0.1.0] - 2026-09-02

Event indexer, settlement keeper and read API for the first testnet
deployment.

[Unreleased]: https://github.com/MMM-pay/payflow-backend/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/MMM-pay/payflow-backend/releases/tag/v0.2.0
