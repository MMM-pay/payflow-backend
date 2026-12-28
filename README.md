<h1 align="center">Payflow — Backend</h1>


<p align="center">
  <strong>Event indexer, settlement keeper, and read API for the Payflow protocol.</strong>
</p>



<p align="center">
  <a href="https://github.com/MMM-pay/payflow-backend/actions/workflows/ci.yml">
    <img alt="CI" src="https://github.com/MMM-pay/payflow-backend/actions/workflows/ci.yml/badge.svg"/>
  </a>
  <img alt="Node" src="https://img.shields.io/badge/node-22-green"/>
  <img alt="TypeScript" src="https://img.shields.io/badge/typescript-5.9-blue"/>
  <img alt="License" src="https://img.shields.io/badge/license-Apache--2.0-green"/>
</p>

> **Live demo:** https://mmm-pay.github.io/payflow-frontend/ ·
> **Docs:** https://mmm-pay.github.io/payflow-docs/ ·
> **Architecture:** [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) ·
> **Database schema:** [docs/DATABASE.md](docs/DATABASE.md) ·
> **Runbook:** [docs/RUNBOOK.md](docs/RUNBOOK.md) ·
> **Keeper operations:** [docs/KEEPER_RUNBOOK.md](docs/KEEPER_RUNBOOK.md) ·
> **Threat model:** [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md) ·
> **API conventions:** [docs/API_CONVENTIONS.md](docs/API_CONVENTIONS.md) ·
> **API changelog:** [API_CHANGELOG.md](API_CHANGELOG.md)


---

## What this does

Soroban contracts can answer "what is the state of mandate 7?" but they cannot
answer "show me every mandate this merchant has, sorted by revenue." That is
what this service is for. It does three jobs:

| Component | Job |
|---|---|
| **Indexer** | Polls Soroban RPC for contract events and projects them into SQLite or PostgreSQL |
| **Keeper** | Finds mandates that have fallen due and calls `charge` on-chain |
| **API** | Serves the projection to the frontend over REST |

### Cache

Merchant summaries and token metadata are cached to reduce repeated projection and RPC work. Without `REDIS_URL`, the service uses a bounded in-memory cache per process. When `REDIS_URL` is set, it uses Redis so multiple API instances can share cache entries. Indexer event application and reconcile repairs invalidate affected merchant summary keys.

### The keeper is not a trust dependency



`charge` is permissionless on-chain. This keeper holds no user funds and has no
privileged role — it only pays the transaction fee to trigger settlement. If it
stops running, merchants and subscribers can settle their own mandates directly.
Nothing is lost but timeliness.

### Indexing is idempotent by construction

The ledger cursor advances only after a batch is applied, so a crash mid-batch
replays that range on restart. Every write is designed for that:

- `plans` and `mandates` are upserts keyed on the on-chain id.
- `charges` is keyed on `(tx_hash, mandate_id)`, so a replayed ledger cannot
  double-count revenue.
- A charge is stamped with the **close time of the ledger it was emitted
  in**, not with the moment the indexer saw it, so a backfill or a restart
  cannot collapse a merchant's history onto one instant.
- Mandate updates are guarded by `WHERE charges_made < ?`, so an out-of-order
  event can never move a mandate backwards.

Every table, and which event writes which rows, is described in
[docs/DATABASE.md](docs/DATABASE.md).


### Mandate lifecycle timeline

`GET /api/mandates/:id/timeline` returns `{ "events": [...] }` in ascending
ledger order (ties ordered by transaction hash and event kind). A missing
mandate returns 404; an invalid ID returns 400. Each entry contains
`mandateId`, `txHash`, `kind`, `ledger`, `at` (ledger close time in
Unix seconds, or null if unavailable), and `details`.

The timeline records every `subscribed`, `charged`, `pause_changed`
(including both pause and resume), `cancelled`, `mandate_ended`, and
`mandate_completed` event. Charged amounts and fees in `details` are
decimal strings in the token's smallest unit, never JavaScript floats.
History is stored idempotently by mandate, transaction and event kind;
replaying an indexed range does not duplicate entries. The existing
`mandate_events` churn aggregation remains unchanged.

```bash
curl 'http://localhost:8080/api/mandates/1/timeline'
```

### Raw contract event feed

`GET /api/events` exposes the original contract events saved by the indexer.
This endpoint depends on the `events` table introduced in **#34**; deploy the
raw event storage migration before enabling this endpoint. No Soroban RPC call
is made by the feed.

| Parameter | Meaning |
|---|---|
| `contract` | Optional exact contract ID filter |
| `name` | Optional event name (decoded from topic 0) |
| `after` | Opaque cursor returned in the previous page's `next` |

Each response contains `{ "events": [...], "next": "..." }`, with at most 50
events per page; `next` is `null` at the end. The ordering is ascending by
`(ledger, event_id)`, which is stable across re-indexes and handles multiple
events in the same ledger. Pass the unchanged `next` value as `after` for
the next page. Invalid parameters return `400 invalid_request`.
A page without `name` reads at most 51 rows, seeking from the cursor through
the `(ledger, event_id)` index, or `(contract_id, ledger, event_id)` with
`contract`, so its cost does not grow with the size of the table. `name` is
matched on the decoded topic, so a filtered page scans in batches of 200.

An event contains `contract`, `ledger`, `txHash`, `index`, `name`,
`topics`, `data`, and `closeTime`. `topics` is an array of base64-encoded
Soroban XDR values and `data` is a base64-encoded Soroban XDR value. Decode
them using the Stellar SDK; monetary amounts are never coerced to floating
point. `name` may be `null` for an unknown topic representation. This is a
lossless feed, not a JSON-native value projection.

Example:

```bash
curl 'http://localhost:8080/api/events?contract=CONTRACT_ID&name=charged'
curl 'http://localhost:8080/api/events?after=CURSOR_FROM_NEXT'
```

On multi-network deployments, the same feed is also available at
`/api/<network>/events`; each network reads its own SQLite database.

## Quick start

Node 22.5 or newer. No database server, Docker or keys are needed: SQLite is
embedded, and the defaults point at the contracts deployed on testnet.

```bash
npm ci
npm run setup             # writes .env from .env.example and generates a local WEBHOOK_ENCRYPTION_KEY
npm run dev               # brings up the full local stack (API, indexer, keeper) on :8080
```

Then `curl localhost:8080/health` and `curl localhost:8080/api/plans`. A fresh
index starts at the oldest ledger the public testnet RPC still serves (about a
week back; `setup` sets `ALLOW_GAPS=true` for that reason) and catches up at
roughly 150 ledgers a second, so plans and mandates fill in within about ten
minutes. The keeper stays idle until you put a funded testnet key in
`KEEPER_SECRET`. Run the frontend with `NEXT_PUBLIC_API_URL=http://localhost:8080`
to see the indexed lists and counters.

```bash
npm test                  # tests run without external network access
npm run test:coverage     # the same tests, with a coverage report and a threshold
```

Index until caught up with the network, then exit (cron, backfills):

```bash
npm run indexer
```

Rebuild projections from locally retained raw events while preserving the
other merchants' projections (stop the API and indexer first):

```bash
npm run rebuild:projections -- --merchant G...
```

Omitting `--merchant` rebuilds every projection. This command can only
reconstruct history still present in the `events` table; it does not fetch
missing history from the network.

Run one settlement pass and exit (needs `KEEPER_SECRET`):

```bash
npm run keeper
```

Preview every due mandate and its estimated inclusion fee without submitting:

```bash
npm run keeper -- --dry-run
```

Set `DRY_RUN=true` for the same JSON-logged report. Each due mandate and the
final count are emitted as separate structured JSON log lines.



Answer the questions an incident asks, without writing SQL (see
[the operator CLI](#the-operator-cli)):

```bash
npm run cli -- status
npm run cli -- mandate 42
npm run cli -- due
```

### The operator CLI

`npm run cli -- <command>` is the same projection the API serves, read and
written through the same code, so it cannot drift from what the service does.

| Command | What it does |
|---|---|
| `status` | The indexer's and the API's health for a network: cursor, lag, counts, due mandates, keeper channels |
| `doctor` | One line per check — environment, keeper key, database reachability, RPC connectivity and projection lag |
| `check` | Whether the API, database and Soroban RPC are reachable; exit 0 or 1, `--json` for machines. `--api <url>` sets the API to probe (default `http://127.0.0.1:$PORT`), so an init container can point it at the service |
| `mandate <id>` | One mandate, its plan, its token and the charges it has settled |
| `due` | The mandates that are due for charging, each with the `funded` flag the last indexed vault balance gives |
| `charge <id>` | Trigger a charge for one mandate, through the keeper |
| `reindex` | Rebuild the projection from a ledger |
| `backfill --from <ledger> --to <ledger>` | Reprocess one ledger range, inclusive, without moving the cursor |
| `export --merchant <address>` | One merchant's profile, plans, mandates, charges and churn log as a single JSON document on stdout, streamed in pages; carries `schema` and `schemaVersion` |

Every command has its own help:

```bash
npm run cli -- --help
npm run cli -- charge --help
```

Two rules shape it:

- **Nothing destructive happens by accident.** `charge` moves a subscriber's
  money, and `reindex` and `backfill` write to the projection, so all three
  refuse to run until `--yes` says so. `reindex --from` also refuses to move the cursor *forward*,
  because the ledgers in between would never be applied; `--skip-ahead` is
  how an operator accepts that gap on purpose.
- **Amounts stay strings.** An amount is printed as the decimal string the
  projection stores and compared as a bigint; it never becomes a JavaScript
  number, so a stroop-scale amount keeps every digit. Secrets are never
  printed: the keeper's public keys are shown, its secret seeds are not.

`status`, `mandate` and `due` read the projection only and need no network;
`--offline` keeps `status` from asking the RPC for the latest ledger at all.
`charge`, `reindex` and `backfill` need the network, and `charge` needs `KEEPER_SECRET`.

`doctor` is the pre-flight check: it validates the environment, opens the
projection (SQLite or, through the same store the service uses, PostgreSQL),
probes the RPC and reports the lag. A failed check exits non-zero, so a
deployment can gate on it; a warning does not:

```bash
npm run cli -- doctor
```

```text
network:      testnet
env:          OK    3 contract(s) on testnet, passphrase "Test SDF Network ; September 2015"
keeper:       WARN  not configured (no KEEPER_SECRET)
database:     OK    sqlite ./payflow.db — cursor 4286195
rpc:          OK    https://soroban-testnet.stellar.org — latest ledger 4286201 (84 ms)
projection:   OK    lag 6
check:        ok (1 warning)
```

Point `status` at a running API to see what the service thinks of itself:

```bash
npm run cli -- status --api http://127.0.0.1:3000
```

That adds the API's verdict and the *live* indexer's health — whether it is
paused, how far it trails, what it last failed on and how many events it
rejected — which the projection file on its own does not hold.

### Running it in Docker

[`docker-compose.yml`](docker-compose.yml) brings up the whole service the way
it runs in production: PostgreSQL, the API, and the indexer as their own
containers, all from one image. A checkout and a `.env` are all it takes:

```bash
cp .env.example .env              # the same file the compose file reads
docker compose up --build --wait  # returns once every service is healthy
curl localhost:8080/health
docker compose logs -f api indexer
```

| Service | What it runs | Started |
| --- | --- | --- |
| `postgres` | `postgres:16` (the version CI uses), data in the `pgdata` volume, published on `127.0.0.1:${POSTGRES_PORT:-5432}` | always |
| `api` | the HTTP API on `:8080` (`RUN_API` only) | always |
| `indexer` | the indexer loop (`RUN_INDEXER` only) | always |
| `keeper` | the keeper loop; needs `KEEPER_SECRET` in `.env` | `--profile keeper` |
| `redis` | `redis:7`, shared rate limiting through `REDIS_URL` | `--profile redis` |

```bash
docker compose --profile keeper up -d   # also run the keeper
docker compose --profile redis up -d    # also run Redis (set REDIS_URL=redis://redis:6379)
```

`/ready` answers `503` until the indexer has finished its first pass, so a
fresh stack reports healthy before it reports ready. `docker compose down`
removes the containers and keeps the data in `pgdata`, so the indexer picks up
where it left off; `docker compose down -v` removes the data too.

The compose file used to run one SQLite service with the `payflow-data`
volume. It now uses PostgreSQL, and that volume is no longer read; a stack
that should keep using SQLite can run the image directly, as in
[Deployment](#deployment).

The image runs `node dist/index.js` as the unprivileged `node` user, and
[`Dockerfile`](Dockerfile) builds it in two stages: `npm ci && npm run build`
in the builder, production dependencies only in the final image.

### How the loops behave

- **No overlapping passes.** Each loop schedules its next pass only after the
  current one finishes, so a slow backfill cannot race itself on the cursor
  and the keeper cannot submit two transactions with the same sequence number.
- **Where indexing starts.** The saved cursor; with none, `INDEXER_START_LEDGER`
  (the ledger the contracts were deployed at); with neither, the oldest ledger
  the RPC node still serves. A cursor older than the node's retention window is
  moved forward with a warning, since RPC rejects ranges that start before it.
- **Exact ranges.** Each pass reads `[cursor, cursor + INDEXER_BATCH_SIZE)`
  batches and never a ledger the RPC node is still closing. Up to
  `INDEXER_FETCH_CONCURRENCY` batches are fetched at once, but they are
  applied in ledger order and the cursor advances only after a batch is
  applied. Paging continues until a page is empty or passes the range end: a
  short page does not mean the range is exhausted.
- **One transaction per batch.** A batch's raw events, its projection rows and
  its cursor are written in one transaction, and within it each ledger is
  written together: one multi-row `INSERT OR IGNORE` carries a ledger's raw
  events instead of one round trip per event. An event whose projection throws is recorded in the `dead_letter_events` table with its original XDR payload and the error, then marked projected and skipped, so the loop keeps advancing instead of retrying the same ledger forever; `/health` reports `indexer.deadLetteredEvents` and `GET /api/dead-letters` lists them. Batching the whole pass into one transaction was rejected on purpose: a fetch failure after some batches have
  been applied must leave their cursor in place, so the next pass resumes at the
  failed one instead of re-reading everything.
- **Catch-up progress is logged at a steady cadence.** Each time the cursor
  moves `INDEXER_PROGRESS_LEDGERS` ledgers (default 10,000) the indexer logs
  one `indexer progress` line with `network`, `cursor`, `latest`, `behind`,
  the `ledgers` and `events` (and spec-`mismatched` events) since the last
  line, and `ledgersPerSecond`. A long backfill shows movement even through
  ranges with no events, and a caught-up indexer, which advances a few ledgers
  per pass, stays quiet. `0` turns it off.
- **Failing mandates back off.** A mandate whose charge fails (usually an
  empty vault) is retried after 1 minute, then 2, 4 and so on up to 6 hours. A
  success clears it. Without this, 25 underfunded mandates at the front of the
  queue would block every other mandate. See
  [Per-mandate backoff](#per-mandate-backoff) for the formula, its settings and
  which failures count.
- **Dry run before the first real pass.** `KEEPER_DRY_RUN=true` makes a pass
  rehearse settlement: every due charge is built and simulated exactly as a
  real pass would — account lookup, inclusion fee, vault-balance skips and
  key rotation included — but nothing is signed or submitted, and no
  backoff, pass history or metrics change. Each mandate is logged as
  `simulated`, carrying the simulation's error when the charge would fail, so
  a new deployment can be exercised before it costs a fee. Set it back to
  `false` (or edit the env and send `SIGHUP`) to settle for real.
- **A mandate the vault cannot cover is skipped, not charged.** Before it
  settles anything, the keeper reads `vault.balance(subscriber, token)` from
  the contract — a read-only simulation, no transaction and no fee. One read
  per subscriber and token per pass, so a subscriber with several mandates
  costs one read, not one each. A mandate whose amount the vault cannot cover
  is skipped, and the skip is logged once per pass with the shortfall. The
  other mandates of the pass settle as usual, and a balance that cannot be
  read (RPC down) is not treated as a shortfall: the charge decides, exactly
  as before.
- **Batch settlement when the contract supports it.** Due mandates are
  grouped into one `charge_many` transaction of up to `KEEPER_BATCH_SIZE`
  mandates (default 10) instead of one `charge` each, so a pass pays one fee
  for the whole group. Support is detected from the contract itself: the
  first simulation that reports no `charge_many` switches the keeper to
  single charges for the rest of the process (a `SIGHUP` reload re-detects,
  for a redeployed contract), and a batch that cannot run — refused in
  simulation, rejected, or failed on chain — falls back to single charges
  for that group in that pass. The contract's per-id `Vec<bool>` result
  still fails and backs off skipped mandates individually, and
  `KEEPER_BATCH=false` disables batching entirely.
- **Events are validated against the contract spec.** Every decoded event is
  checked against `src/lib/event_spec.json` before it is projected. A renamed
  or retyped contract field makes the event fail validation: it is logged with
  the exact problems, counted in `/health`'s `indexer.mismatchedEvents`, and
  never silently stored as zeros. Update the spec file together with the
  contracts.

### Per-mandate backoff

A mandate whose charge keeps failing — most often a vault that stays short of
funds — is not retried on every pass. After its *n*-th failure in a row it
waits

```
delay = min(KEEPER_BACKOFF_BASE_S × KEEPER_BACKOFF_MULTIPLIER^(n−1), KEEPER_BACKOFF_MAX_S)
```

seconds, less a random share of up to `KEEPER_BACKOFF_JITTER` of that delay,
so mandates that failed in the same pass do not all come back at the same
instant. Jitter only shortens a wait, so the cap always holds. With the
defaults (`60`, `2`, `21600`, `0.1`) the waits are about 1, 2, 4, 8 … minutes,
up to 6 hours. A settlement resets the streak, and the next failure starts
from the base delay again.

The state lives in the database, not in the keeper's memory: every attempt is
a row in `charge_attempts` carrying the mandate's streak (`failures`) and
next attempt (`retry_at`), with the reason (`error_code`) and time
(`attempted_at`). The due query leaves out any mandate whose newest row names
a `retry_at` still ahead, so a backed-off mandate never takes a place in the
batch, and a restarted keeper, or another keeper on the same database, honours
the same backoff. The keeper's claim on the charge is held until the same
`retry_at`.

Not every failure is the mandate's fault, so not every failure grows it:

| Failure | Examples | Streak | Next attempt |
|---|---|---|---|
| The mandate's own | vault shortfall (`INSUFFICIENT_BALANCE`), the vault's `InsufficientBalance` / allowance errors, any other contract refusal, a transaction that failed on chain, anything unrecognised | +1 | the schedule above |
| Permanent | `MandateNotFound`, `MandateNotActive`, `MaxChargesReached`, `PlanNotFound` | +1 | `KEEPER_BACKOFF_MAX_S` at once |
| The keeper's signer | `Error(Auth, …)`, `txBadAuth`, `txInsufficientBalance`, a missing or unfunded keeper account | unchanged | `KEEPER_BACKOFF_BASE_S` |
| Infrastructure | RPC unreachable or timing out, `TRY_AGAIN_LATER`, `NOT_FOUND` after polling, `txBadSeq` after its retries, `txInsufficientFee`, `ProtocolPaused` | unchanged | `KEEPER_BACKOFF_BASE_S` |

- **Infrastructure failures do not count** so an RPC outage cannot push every
  mandate hours into the future: each keeps coming back after the base delay,
  and settles on the first pass after the network recovers.
- **Keeper-signer failures do not count either.** `charge` is permissionless,
  so a refused authorization or an unusable keeper account means the keeper is
  misconfigured, and every mandate would fail the same way. Penalising each
  of them would delay every subscriber by hours after the operator fixes the
  key. These are logged at `error` level so the cause is obvious. They cost
  nothing to retry, because they fail before anything is submitted.
- **Permanent refusals wait the cap.** The projection still lists the mandate
  as active, but the contract says otherwise. The indexer drops it from the due
  list as soon as it projects the cancellation or completion (and the
  reconciler repairs one it missed), so the keeper stops asking instead of
  repeating the refusal. No new mandate status is introduced.
- A failure that does not grow the streak never sends `charge.failing` again.

There is no grace period or attempt limit to respect: the contract accepts a
charge any time after `next_charge` and sets the next one to `now + period`,
so a late charge delays billing but never skips a period. Each backoff is
logged (`mandate backing off after a failed charge`, with `mandateId`,
`failures`, `reason`, `errorCode` and `retryAt`) and counted in
`payflow_keeper_backoffs_total` by `reason`. `GET /api/mandates/:id/attempts`
shows each attempt's streak and next retry, and `GET /admin/keeper/backoff`
lists the mandates waiting.

### Reconciling the projection with the chain

Idempotent indexing repairs replays, but it cannot repair a missed event: an
RPC gap or a bug can leave the projection wrong forever. Every
`RECONCILE_INTERVAL_MS` the reconciler samples `RECONCILE_SAMPLE_SIZE` active
mandates from the projection, re-reads each one from the subscription
contract through a read-only `get_mandate` simulation, and compares `status`,
`charges_made` and `next_charge`. Anything that differs is rewritten in place,
keyed on the mandate id, so re-running the pass is a no-op once the row
matches the chain. A failed RPC read is logged and retried on the next pass;
it never crashes the loop. Corrections are logged and reported on `/health`
under `indexer.reconciliations` and `indexer.corrections`.

### Recovering a ledger range

When the projection is missing events from a known range, reprocess only that
range instead of reindexing everything:

```bash
npm run cli -- backfill --from 1200000 --to 1200500 --yes
```

Both ends are inclusive, and the range must lie behind the cursor, which does
not move. Events are applied idempotently, and later lifecycle events of the
plans and mandates involved are re-applied from the local `events` table, so
recovered history cannot override newer state. Later events already pruned by
`RAW_EVENT_RETENTION_DAYS` cannot be re-applied; for a range older than that,
use a full reindex. Ledgers the RPC no longer serves need `ARCHIVE_URL`. No
webhooks are sent for recovered events. The command exits non-zero when any
event in the range could not be projected.

### Rebuilding the projection from scratch

When the database is corrupted, stop the server and run:

```bash
npm run reindex
```

For every configured network it moves the SQLite file (with its `-wal` and
`-shm` files) aside to `<DATABASE_PATH>.bak-<UTC timestamp>`, creates a fresh
database and catches up from `INDEXER_START_LEDGER`. The old file is never
deleted; remove the backup yourself once the new projection checks out.

The running server holds `<DATABASE_PATH>.lock` (its PID), and `reindex`
refuses to run while that process is alive, so it cannot move a database out
from under a live server. A lock left by a crashed process is detected by its
dead PID and taken over.

### Configurable fee account

By default the keeper signing key pays each settlement transaction's fee. Set
`KEEPER_FEE_ACCOUNT` to a Stellar account address (`G...`) to pay fees from a
dedicated fee account instead, keeping fee funding independent from the
signing keys. The keeper wraps each built transaction in a fee-bump whose fee
source is that account; the channel signing key still sources and signs the
inner transaction and signs the fee-bump envelope (so it must be an authorized
signer on the fee account). The fee account only pays the fee: the inner
transaction sequence still comes from the channel account, so parallel channel
settlement keeps working. The fee account is checked for the configured
`KEEPER_CHANNEL_MIN_XLM` balance with the other channels each pass; if it is
missing or underfunded the pass is skipped and logged.

### Rotating the keeper key without downtime

`charge` is permissionless, so the keeper key is only a fee payer — but losing
it used to mean an outage until someone edited the config and restarted. It no
longer does:

1. Fund a new testnet account and set `KEEPER_SECRET_NEXT` to its `S...` key.
   The keeper keeps signing with `KEEPER_SECRET`.
2. If the primary key becomes unusable (unfunded, deleted, or compromised and
   drained), the keeper switches to the standby key and retries the same
   mandate within the same pass. Once a pass settles with the new key, the log
   line `keeper settled with the rotated key; the previous key can now be
   retired` names both public keys.
3. Promote the standby: make it `KEEPER_SECRET`, drop `KEEPER_SECRET_NEXT`,
   and send the process `SIGHUP` (`kill -HUP <pid>`). Node re-reads `.env`,
   the config is re-validated and the running keeper swaps its signing keys —
   no restart, and the next successful pass confirms the old key can be
   retired. A leaked key can be abandoned mid-pass the same way; nothing is
   lost but a few seconds of timeliness.

Secrets are never logged; rotation logs only public keys.

### Settling in parallel with channel accounts

A single account can only have one transaction in flight — the next `charge`
has to wait for the previous one's sequence number — so one key settles a few
charges per minute and large merchants get billed hours late. List extra
signing accounts in `KEEPER_CHANNEL_SECRETS` (comma-separated `S...` keys) and
one pass distributes the due mandates across them:

- Each channel signs and sequences **its own** transactions and pays its own
  fees, so sequence numbers live on separate accounts and cannot collide.
  Channel keys need only XLM for fees: `charge` is permissionless, so no
  channel key holds user funds or any on-chain authority.
- Due mandates are pulled from one shared queue by a bounded pool of workers
  (see [the concurrency cap](#the-concurrency-cap-and-double-settlement)).
  Each in-flight transaction leases one channel and returns it when the
  transaction is finished, so a channel never has two transactions in flight —
  strictly one at a time *within* a channel, several channels in parallel.
  With a single channel the pass is exactly the old sequential behaviour, and
  `KEEPER_SECRET` is always the first channel.
- Before distributing, each channel's account is checked with one `getAccount`.
  A channel that cannot pay (unfunded, deleted) is skipped for the pass —
  logged by public key — and its share settles through the live channels
  instead of backing off against a dead key. `KEEPER_SECRET_NEXT` rotation
  still applies to the primary channel, before and during the pass.

A fee-bump design (main key pays every fee) was deliberately rejected: a
Stellar fee-bump consumes the *fee source's* sequence number, so every
transaction would sequence against the one main account and serialize again.

#### The concurrency cap and double settlement

`KEEPER_CONCURRENCY` caps how many settlement transactions one pass keeps in
flight. Unset, it is one per channel — the behaviour before the cap existed.

- **Cap versus channels.** Every in-flight transaction needs its own channel,
  so the cap can never exceed the number of channels: `KEEPER_SECRET` plus each
  distinct `KEEPER_CHANNEL_SECRETS` key (`KEEPER_SECRET_NEXT` is a standby in
  the primary channel, not an extra channel). A larger cap, or a cap below 1,
  is a configuration error and the service refuses to start (a `SIGHUP` reload
  with such a cap is refused and the running keeper keeps its old settings). A
  cap *below* the channel count is fine: the workers rotate over every channel,
  so fees spread across all of them. When a channel is skipped for a pass
  because it cannot pay, that pass runs with fewer workers.
- **No double settlement.** Before a transaction is built, the keeper claims
  each mandate's due charge (the mandate at its current `next_charge`) in the
  `keeper_claims` table with one atomic upsert, on SQLite and PostgreSQL alike.
  A charge another worker or another keeper process already holds is skipped,
  so several keepers can share one database without charging a mandate twice.
  After an attempt the claim is held until the backoff's retry time (failure)
  or for `KEEPER_CLAIM_TTL_S` (settlement, while the indexer catches up). A
  claim left behind by a crashed keeper lapses after `KEEPER_CLAIM_TTL_S`
  (default 300 s), and the mandate becomes eligible again.
- **Sequence numbers.** Each channel uses its own account sequence, read from
  the network before every transaction. A submission refused with `txBadSeq`
  (something else used the account) re-reads the sequence and resubmits, at
  most twice; after that the mandate fails and retries after the base delay,
  without growing its backoff ([why](#per-mandate-backoff)).
- **Failures stay isolated.** A failed charge (contract error, network error,
  timeout, refused authorization) is recorded in `charge_attempts` with its
  code and backs off ([per its cause](#per-mandate-backoff)); its channel
  goes back to the pool and the other workers carry on. `charge` is
  permissionless, so the keeper supplies no Soroban authorization; a refused
  authorization is recorded with its host error (for example
  `Error(Auth, InvalidAction)`) and waits the base delay rather than retrying
  in a loop.
- **Shutdown.** On `SIGTERM`/`SIGINT` the keeper takes no new mandates; the
  transactions in flight finish and are recorded before the process exits
  (bounded by `SHUTDOWN_TIMEOUT_MS`). This holds for the long-running process
  (including a pass triggered from `/admin`) and for the one-shot
  `npm run keeper` command. Charges claimed but not yet submitted when the
  signal lands are released at once, so another keeper can settle them
  without waiting out `KEEPER_CLAIM_TTL_S`; a charge still stuck at the
  deadline is abandoned, the one-shot command exits non-zero, and its claim
  lapses after the TTL.

`payflow_keeper_in_flight` reports the transactions in flight right now, and
each `mandate settled` log line names the channel (public key) that signed it.

#### Creating and funding channel accounts

A channel is an ordinary Stellar account that only pays fees, so it needs the
minimum balance plus fee money and nothing else.

- **Testnet:** generate and fund each account with Friendbot, for example with
  the Stellar CLI the dev container installs:

  ```bash
  stellar keys generate channel-1 --network testnet --fund
  stellar keys show channel-1      # the S... secret for KEEPER_CHANNEL_SECRETS
  ```

- **Mainnet:** create each account with a `create_account` operation from an
  account you control (any wallet, or `stellar tx new create-account`),
  starting with a few XLM: the 1 XLM base reserve plus fees. Keep each funded
  like the main keeper key; a channel that runs dry is skipped for the pass
  and logged by public key.

Then list the secrets and, optionally, a cap:

```bash
KEEPER_CHANNEL_SECRETS=SA...,SB...   # two channels besides KEEPER_SECRET
KEEPER_CONCURRENCY=2                 # at most 3 here; unset means 3
```

Treat channel secrets like `KEEPER_SECRET`: they are redacted from logs and
pass history, and only public keys are ever logged.

## API

The API is served under `/api/v1` and `/api/v2` from shared handlers. v2 returns
every timestamp as an RFC 3339 string, v1 keeps its unix integers, and nothing
else differs (see [API conventions](docs/API_CONVENTIONS.md#timestamps)).
`/api` remains an alias for v1, so existing clients keep working. The v2 OpenAPI document is at `/api/v2/openapi.yaml` (also
`/v2/openapi.yaml`). All amounts are strings in the token's smallest unit
(stroops for XLM) to avoid JavaScript float precision loss.

`/health` is a **liveness** probe and always answers 200, so a slow backfill
does not get the service restarted. `/ready` is a **readiness** probe: it
answers 503 (`starting` until the indexer's first pass, then `catching_up`)
while the projection trails the network by more than 120 ledgers, and 200
`ready` once it is within that threshold. Point orchestration readiness
checks at `/ready` and liveness checks at `/health`.

When extra networks are configured (see below), every route also answers under
`/api/v1/<network>/...` — `/api/v1/mainnet/plans`, `/api/v1/testnet/stats` —
while `/api/v1/...` keeps serving the default network unchanged. The
unversioned `/api/<network>/...` paths remain as aliases.

| Method | Path | Returns |
|---|---|---|
| `GET` | `/v1/info` (also `/api/v1/info`, `/api/info`) | Backend version, default network, deployed contract addresses, and indexer lag |
| `GET` | `/health` | Status (`starting`, `ok`, `catching_up`), indexer cursor, lag, `paused` state, data freshness (`freshnessSeconds`), spec-mismatch count, contract IDs, active RPC endpoint |
| `GET` | `/ready` | Readiness probe: `200 ready` once caught up, `503` (`starting`/`catching_up`) while behind |
| `GET` | `/metrics` | Prometheus metrics: the indexer's gauges, the business gauges (active mandates, active merchants, MRR per network) and the keeper's counters (only when `METRICS_ENABLED=true`) |
| `GET` | `/api/openapi.json` | The OpenAPI 3.1 description of this API |
| `GET` | `/api/docs` | Human-readable API reference, rendered by a self-hosted ReDoc bundle |
| `GET` | `/api/plans?merchant=&limit=` | Published plans |
| `GET` | `/api/plans?merchant=&limit=&sort=` | Published plans, each with its merchant's self-declared `merchantName` and distinct `activeSubscribers`; `sort=subscribers` ranks them by that maintained count (ties by plan id) |
| `GET` | `/api/plans/:id` | One plan |
| `GET` | `/api/plans/:id/stats` | Per-plan statistics: active and total mandates, cancellations, total collected, average charges per mandate, average and median lifetime value per subscriber net of fee |
| `POST` | `/api/plans/:id/mandates/cancel-all` | Queue merchant-signed `end_mandate` transactions for every active mandate on a deprecated plan; requires SEP-10 or a `mandates:write` API key |
| `GET` | `/api/jobs/:id` | Read a batch cancellation job and per-mandate transaction outcomes; merchant-only |
| `GET` | `/api/plans?merchant=&limit=` | Published plans, each with `activeSubscribers` and `committedMrr` (active mandates normalised to a 30-day month) |
| `GET` | `/api/plans?merchant=&limit=&sort=` | Published plans, each with its merchant's self-declared `merchantName`, distinct `activeSubscribers` and `committedMrr`; `sort=subscribers` ranks them by that maintained count (ties by plan id) |
| `GET` | `/api/plans/:id` | One plan, including `committedMrr`. Every plan, here and in the list, carries `charge_success_rate_30d`: settled / (settled + failed) of the keeper's charge attempts over the last 30 days (0 to 1), or `null` when there were none |
| `GET` | `/api/plans/:id/stats` | Per-plan statistics: active and total mandates, cancellations, total collected, `committedMrr`, average charges per mandate, average and median lifetime value per subscriber net of fee |
| `GET` | `/api/dead-letters?limit=&cursor=` | Events whose projection failed, kept in the dead-letter table for inspection |
| `POST` | `/api/plans/batch` | Look up up to 50 plan ids in one request; returns found plans and per-id errors, keyed by id |
| `POST` | `/api/plans/:id/views` | Record a page view in a per-plan minute bucket |
| `GET` | `/api/plans/:id/funnel?from=&to=` | Views, indexed subscriptions and conversion ratio for a Unix-seconds window (defaults to the previous 30 days) |
| `GET` | `/api/mandates?ids=&subscriber=&merchant=&status=&cursor=&limit=` | Mandates, newest first; `subscriber` is served by an index, and adding `merchant` scopes a subscriber's mandates to one merchant |
| `GET` | `/api/mandates/:id` | One mandate |
| `POST` | `/api/mandates/batch` | Look up up to 50 mandate ids in one request; returns found mandates and per-id errors, keyed by id |
| `GET` | `/api/mandates/:id/charges?from=&to=` | Settlement history, optionally bounded by ledger close time |
| `GET` | `/api/mandates/:id/attempts?limit=` | The keeper's charge attempts over the last 90 days, newest first: result (`settled`, `failed`, `skipped`), error code, tx hash, vault shortfall, failure streak and next retry |
| `GET` | `/api/stream?merchant=&subscriber=` | Server-sent `charged`, `subscribed`, `cancelled` and `mandate_ended` events (25-second heartbeat) |
| `POST` | `/api/webhooks` | Register a URL to receive signed merchant notifications; proves control of the merchant address with a signature |
| `GET` / `PUT` | `/api/merchants/:address/notification-preferences` | Read or set the webhook events enabled for a merchant (`charged`, `charge.failing`, `charge.recovered`, `monthly_report`); signed merchant proof or SEP-10 bearer token required |
| `POST` | `/api/merchants/:address/reports/monthly` | Queue the current UTC month's MRR, new subscribers, churn and top plan for subscribed webhooks; one report per merchant per month |
| `POST` | `/api/webhooks/:id/rotate` | Replace a webhook's signing secret; both secrets sign during the overlap |
| `POST` | `/api/webhooks/:id/test` | Send a signed `ping` through the normal delivery path; returns status code and latency |
| `GET` | `/api/webhooks/:id/deliveries?cursor=&limit=` | Paginated history of the webhook's last 100 attempts, including request hash, response snippet and latency |
| `POST` | `/api/webhooks/:id/deliveries/:deliveryId/redeliver` | Immediately retry a recorded delivery |
| `GET` / `POST` | `/api/auth` | SEP-10 challenge, and a JWT for a signed challenge (only when `SEP10_SIGNING_KEY` is set) |
| `GET` | `/api/vault/:address` | Latest balance per token |
| `GET` | `/api/vault/:address/events?limit=` | Vault deposit, withdrawal and debit history, newest first |
| `GET` | `/api/tokens?cursor=&limit=` | The tokens plans are priced in, each with `symbol`, `name` and `decimals` (null while the contract cannot be read) |
| `GET` | `/api/tokens/:id` | One token's `symbol`, `name` and `decimals`, by contract id or `native` |
| `GET` | `/api/protocol` | Current protocol fee (`fee_bps`) and fee-change history |
| `GET` | `/api/protocol/fees?bucket=month&limit=` | Protocol fee revenue per `day`, `week` or `month` bucket of ledger close time |
| `GET` | `/api/keeper` | Last 20 keeper passes, failures, skipped mandates and mandate backoff (only when enabled) |
| `GET` | `/api/due` | Mandates chargeable right now, each with a `funded` flag |
| `GET` | `/api/merchants/:address/summary` | Active mandates, revenue, MRR and ARR |
| `GET` | `/api/merchants/:address/analytics` | Median/p90 mandate tenure, subscriber LTV p50/p90, and 30-day cancellation ratio |
| `GET` | `/api/merchants/:address/profile` | The merchant's **self-declared** display name and URL, from the plan registry's `set_profile`; not verified by the contract or this API |
| `GET` | `/api/merchants/:address/unpaid?limit=` | Due mandates the last known vault balance cannot cover (`/api/due`'s `funded: false`), with the shortfall and time overdue, longest overdue first |
| `GET` | `/api/merchants/:address/subscribers?limit=` | The merchant's distinct subscribers, grouped by lifetime value, each with `ltv` net of fee |
| `GET` | `/api/merchants/:address/churn?bucket=month&limit=` | Per-bucket churn: mandates started, cancelled, ended and completed, and the net |
| `GET` | `/api/merchants/:address/cohorts?bucket=month&limit=` | Cohort retention: per signup bucket, the share of mandates still active after 1, 2, 3... buckets |
| `GET` | `/api/merchants/:address/dau?from=&to=` | Distinct subscribers with an active mandate on each UTC day, as an array of `{date, active_subscribers}`; at most 90 days, the last 30 by default |
| `GET` | `/api/merchants/:address/revenue?bucket=day&from=&to=` | Revenue over time: gross, fee and net per bucket |
| `GET` | `/api/merchants/:address/volume?token=&from=&to=&granularity=day` | Billed volume per token over time: an array of `{date, token, volume}` per `hour`, `day` or `week` bucket |
| `GET` | `/api/merchants/:address/forecast?days=30` | Projected charges over the next N days, net of fees |
| `GET` | `/api/subscribers/:address/summary` | Mandates and total paid |
| `GET` | `/api/subscribers/:address/dashboard` | A wallet home screen in one call: active mandates, the next charge of each (`dueAt`, `overdue`, `funded`) and the last indexed vault balances |
| `GET` | `/api/subscribers/:address/charges.csv?from=&to=` | CSV of the subscriber's payments: date, merchant, plan, amount, fee and tx hash |
| `GET` | `/api/subscribers/:address/upcoming?days=30` | Charges due over the next N days, with projected times |
| `GET` | `/api/subscribers/:address/upcoming-charges` | The next three charges across all active mandates: `mandate_id`, `plan_name`, `amount`, `token`, `expected_at` (unix seconds) |
| `GET` | `/api/webhooks/events` | Every webhook event type with the JSON Schema (draft-07) of its delivery body |
| `DELETE` | `/api/subscribers/:address/data` | Soft-delete the subscriber's personal data from the projection (right to erasure; SEP-10 JWT required) |
| `GET` | `/api/stats` | Protocol totals for a status page: mandates by status (active, paused, cancelled, completed), total charged per token, charge volume, fees and last indexed ledger, plus `total_active_mandates`, `total_volume_usd_30d` (tokens summed at par, no price feed), `total_merchants` and `indexed_through_ledger`; cached for one minute |

Merchant webhook preferences default to all supported events:
`charged`, `charge.failing`, `charge.recovered` and `monthly_report`. `PUT
/api/merchants/:address/notification-preferences` replaces that list (an empty
array disables deliveries); `GET` reads it. Both endpoints require either a
SEP-10 bearer token for the merchant or a fresh ed25519 signature. The signed
GET message is
`payflow-notification-preferences:get:v1:<merchant>:<timestamp>`; the signed
PUT message is
`payflow-notification-preferences:set:v1:<merchant>:<sorted comma-separated events>:<timestamp>`.

The monthly report endpoint requires a SEP-10 bearer token for the merchant or
a fresh ed25519 signature over
`payflow-monthly-report:v1:<merchant>:<timestamp>`. Reports cover the current
UTC calendar month to date and are sent only to webhooks subscribed to
`monthly_report` while that event is enabled in the merchant's notification
preferences. A repeat request in the same month returns `already_queued`
without sending another report.

To batch-cancel a deprecated plan, send one merchant-signed transaction XDR
calling the subscription contract's `end_mandate` function for every active
mandate to `POST /api/plans/:id/mandates/cancel-all`. The API verifies the
network, contract, merchant signature and mandate arguments, then submits
transactions in account-sequence order as a background job. Check progress at
`GET /api/jobs/:id`; only the merchant that queued the job can read it. Both
routes accept a SEP-10 bearer token or an API key created with the
`mandates:write` scope. The body is limited to 8 MB.
Every mandate carries `next_due_at`, the RFC 3339 time its next charge falls
due. It is in the past when the charge is overdue, and null when no charge is
due any more: the mandate is not `Active`, or it has used up `max_charges`.

`/api/mandates` also accepts `ids`, a comma-separated batch of up to 100
mandate ids (`?ids=1,2,3`). Ids that do not exist are omitted; more than 100
ids returns `400` with `error.code = "too_many_ids"` and a non-numeric id
returns `400` with `error.code = "invalid_ids"`.

`POST /api/mandates/batch` looks up up to 50 mandate ids in one request. The
body is `{ "ids": ["1", "2"] }` (positive integer strings or integers); the
response is `{ "mandates": { "1": { ... } }, "errors": { "999": { "code":
"mandate_not_found", "message": "..." } } }`, keyed by decimal id. Repeated
ids are de-duped. More than 50 ids returns `400` with `error.code =
"too_many_ids"`; a malformed body or id returns `400` with `error.code =
"invalid_ids"`. Like `/api/mandates`, it is a public read endpoint and needs no
credentials. It is also served under `/api/v1/mandates/batch` and
`/api/<network>/mandates/batch`.

`POST /api/plans/batch` is the same lookup for plans: the body is
`{ "ids": ["1", "2"] }` with at most 50 ids, and the response is
`{ "plans": { "1": { ... } }, "errors": { "999": { "code": "plan_not_found",
"message": "..." } } }`. A deactivated plan is returned with `open: false`, as
in `/api/plans`, where `/api/plans/:id` answers `410`. It uses the same error
codes and needs no credentials.

`/api/mandates/:id/charges` accepts `from` and `to`, either as unix seconds or
as an ISO 8601 date/date-time (`2026-10-01` covers that whole UTC day). Both
bounds are **inclusive**, and `to` covers the whole second. A `from` later than
`to`, or a value that is neither form, is `400 invalid_request` with the
parameter named in `error.details`.

`/api/subscribers/:address/charges.csv` streams every payment the subscriber
made as a CSV download, oldest first: `date`, `merchant`, `plan`, `amount`,
`fee` and `tx_hash`. `amount` is what the subscriber paid (the charge plus the
fee), `fee` is the protocol's share, and both have seven decimals. `plan` is
the plan id. `from` and `to` are optional unix-second bounds, half-open like
the merchant export.

`DELETE /api/subscribers/:address/data` implements the GDPR right to erasure
for the read-side projection. The subscriber authenticates with a SEP-10
bearer JWT whose subject is the address in the path. Rows identifying the
subscriber are soft-deleted with an `erased_at` timestamp and excluded from
subscriber-facing reads; aggregate counts and monetary totals stay so merchant
revenue and protocol statistics do not change. A repeat call is idempotent and
keeps the first timestamp. Nothing is changed on chain. See
[docs/THREAT_MODEL.md](docs/THREAT_MODEL.md) section 7.16.

Every address the API takes is checked as a Stellar StrKey — an account
(`G...`) or a contract (`C...`) — so a mistyped address is a `400
invalid_request` rather than an empty page. The checksum is checked too: a
one-character typo has the right shape but the wrong checksum, and it names
no merchant.

### The OpenAPI description

`GET /api/v1/openapi.json` (also at `GET /api/openapi.json`) serves an
[OpenAPI 3.1](https://spec.openapis.org/oas/v3.1.0) document describing every
route above, with the parameters each one takes, the responses it answers and
the schema of each body. Both the versioned paths and their unversioned
aliases are documented. Amounts are documented as decimal strings in the
token's smallest unit, so a generated client knows not to read them as
numbers.

The document is served by the instance it belongs to, so it lists the routes
that instance actually has: the operator endpoints (`/admin/...`), the metrics
endpoint and the keeper history are in it whatever the configuration says,
and each says in its description what has to be true for it to answer.

```bash
curl -s localhost:8080/api/openapi.json | jq '.paths | keys'
```

`GET /api/docs` renders that document in a browser. The page, its bootstrap
and ReDoc's standalone bundle are all served by this service, so it works
offline and needs no third-party CDN. The only CSP addition it needs is
`worker-src 'self' blob:` for ReDoc's search worker; every other directive is
helmet's default (`script-src 'self'`, `style-src 'self' https:
'unsafe-inline'`, `img-src 'self' data:`).

A test compares the document with the routes Express registers, so a route
that is added without being documented fails the build.

The same document is the consumer contract. `npm run schema` writes it to
`api-schema.json`, and CI publishes that file as the `api-schema` artifact, so
the frontend or any other consumer can validate its fixtures against exactly
the schemas this service is tested against. `test/consumer.test.ts` does that
for the golden response fixtures here; a field the document does not describe,
or a required field that disappears, fails before it reaches a consumer.

The document's `externalDocs` points at
[API_CHANGELOG.md](API_CHANGELOG.md), which records what changed in the API
between releases and how long a deprecated field or route keeps working before
it is removed — one minor release of notice, announced in the response with
`Deprecation` and `Sunset` headers.

### Metrics

With `METRICS_ENABLED=true` the service serves `/metrics` in the Prometheus
text format. It is off by default: the numbers are operational data, and a
deployment that does not scrape them should not expose them.

| Metric | Type | What it says |
|---|---|---|
| `payflow_indexer_cursor` | gauge | The ledger up to which events have been projected |
| `payflow_indexer_reorgs_total` | counter | Ledger reorganisations detected and reconciled by the indexer |
| `payflow_indexer_latest_ledger` | gauge | The latest ledger the RPC node reported |
| `payflow_indexer_lag` | gauge | How many ledgers the projection trails the network by; absent until the latest ledger is known |
| `payflow_indexer_latest_ledger_timestamp_seconds` | gauge | When the latest ledger was last read (unix seconds); `0` when no read has succeeded yet. An old value means the lag is frozen, not current |
| `payflow_active_mandates` | gauge | Mandates currently active in the projection |
| `payflow_active_merchants` | gauge | Merchants with at least one active mandate |
| `payflow_mrr` | gauge | Monthly recurring revenue of the active mandates, normalised to a 30-day month |
| `payflow_events_applied_total` | counter | Contract events applied to the projection |
| `payflow_charges_attempted_total` | counter | Charges the keeper attempted to settle on-chain |
| `payflow_charges_settled_total` | counter | Charges the keeper settled |
| `payflow_charges_failed_total` | counter | Charges the keeper could not settle |
| `payflow_keeper_passes_total` | counter | Keeper passes run |
| `payflow_keeper_backoffs_total` | counter | Failed charges given a retry time, by `reason`: `mandate` and `permanent` grow the mandate's backoff, `keeper` and `infrastructure` do not |
| `payflow_keeper_in_flight` | gauge | Settlement transactions in flight right now; never above `KEEPER_CONCURRENCY` |
| `payflow_keeper_preflight_skips_total` | counter | Mandates skipped before submission because the vault balance was below the charge amount |

Every gauge carries a `network` label — and only that label, so the series
stay bounded however many merchants there are — so an instance that serves
testnet and mainnet reports both. The three business gauges are re-read from
the projection after every indexer pass (and again before each scrape), so a
dashboard's growth charts follow the indexer. `payflow_mrr` uses the same
arithmetic as `GET /api/merchants/:address/summary` (`amount × 2592000 /
period` summed over active mandates) and is exported as the exact decimal
string the projection computed, in the token's smallest unit — an amount
never becomes a JavaScript number. The counters are the process's own totals:
they reset when the process restarts, which is what Prometheus expects.

#### Grafana dashboard

[`deploy/grafana/payflow.json`](deploy/grafana/payflow.json) is a Grafana 11
dashboard for the metrics above, so turning metrics on does not also mean
building the dashboard from scratch.

To import it:

1. Enable `METRICS_ENABLED=true`, point Prometheus at the service's `/metrics`
   endpoint, and add that Prometheus to Grafana as a data source.
2. In Grafana, open **Dashboards → New → Import**, upload
   `deploy/grafana/payflow.json`, and pick the Prometheus data source when
   Grafana asks for it.
3. Select **Import**. The dashboard's `Network` variable filters every panel
   and defaults to all networks, so one dashboard covers a single-network and a
   multi-network deployment.

The dashboard is deliberately small; each row answers one operator question.

| Row | What it shows |
|---|---|
| Overview | Indexer lag, indexed ledger, keeper success rate, active mandates, active merchants and MRR at a glance |
| Indexer | Lag over time, the projected cursor against the latest ledger, and events applied per second |
| Keeper | Passes, settled and failed charges per second, the keeper failure ratio, and the process's settled/failed/pass totals |
| Webhooks | Delivery attempts by result (delivered/failed), failed deliveries per second, and the delivery success rate |
| HTTP requests | p50/p95/p99 request latency per route, requests per second by status, and the 5xx error ratio |
| Business | Active mandates, active merchants and MRR per network |

The dashboard is the reference consumer for the business gauges added by #166
(`payflow_active_mandates`, `payflow_active_merchants`, `payflow_mrr`) and for
the HTTP histogram added by #286
(`payflow_http_request_duration_seconds{route,status}`); the webhook row reads
`payflow_webhook_deliveries_total{result}`. Those panels stay empty until the
corresponding instrumentation is deployed, and the rest of the dashboard works
with the metrics in the table above. Shipping the queries now means neither
instrumentation needs a follow-up dashboard change.

### The due list and the vault balance

`GET /api/due` lists the mandates that can be charged right now. Each one
carries a `funded` flag: whether the last vault balance the indexer saw covers
the charge.

```json
{
  "now": 1750000000,
  "due": [
    {
      "id": 7,
      "subscriber": "GAIJKXL3Q45ZR32QRDVPUDD4DPLT5GYCHJFESQPHHWJRYX4YZCG25JJR",
      "merchant": "GB343X4K4TIYARSAAQZ55RIZY2YLFNOQCM3LNQSRBV56TMVGIF55WCOH",
      "next_charge": 1749999940,
      "amount": "10000000",
      "funded": true
    }
  ]
}
```

The balance is the one the indexer last saw, so it can be behind the chain: a
subscriber who has just funded their vault is reported as not funded until the
deposit is indexed. The keeper does not rely on it — it reads
`vault.balance(subscriber, token)` from the contract before it settles
anything, and skips a mandate the vault cannot cover. A skipped mandate is
logged once per pass with the shortfall, and it does not take the pass's place:
the other mandates settle as usual.

### Merchant churn

`GET /api/merchants/:address/churn` reports how a merchant's mandate base
moved over time: how many mandates started, how many departed (cancelled by
the subscriber, ended by the merchant, or completed their full charge count),
and the net of the two.

```json
{
  "merchant": "GB343X4K4TIYARSAAQZ55RIZY2YLFNOQCM3LNQSRBV56TMVGIF55WCOH",
  "bucket": "month",
  "buckets": [
    {
      "bucket": "2025-01",
      "started": 3,
      "cancelled": 1,
      "ended": 0,
      "completed": 2,
      "net": 0
    }
  ],
  "totals": { "started": 3, "cancelled": 1, "ended": 0, "completed": 2, "net": 0 }
}
```

- `bucket` picks the period: `day`, `week` or `month` (the default). Buckets
  are calendar periods in UTC — a month bucket is labelled `2025-01`, a day
  bucket `2025-01-15`, and a week bucket carries the Monday's date.
- `limit` caps how many of the most recent buckets are reported (12 by
  default, 120 at most). Every bucket in the range is present, so a chart has
  no gaps in it.
- `net` is `started` minus the departures, i.e. the growth of the mandate
  base in that bucket.

The counts are bucketed by the **ledger close time** of each event, so they
describe the chain's own history rather than when the indexer happened to
index it. Replaying a ledger range therefore leaves the report unchanged.

### Merchant revenue

`GET /api/merchants/:address/revenue` reports what a merchant took in, what
the protocol took and what was left, over time — the time series behind the
lifetime totals of `/summary`.

```json
{
  "merchant": "GB343X4K4TIYARSAAQZ55RIZY2YLFNOQCM3LNQSRBV56TMVGIF55WCOH",
  "bucket": "day",
  "from": null,
  "to": null,
  "buckets": [
    {
      "bucket": "2025-01-15",
      "gross": "10000000",
      "fee": "100000",
      "net": "9900000",
      "charges": 1
    }
  ],
  "totals": { "gross": "10000000", "fee": "100000", "net": "9900000", "charges": 1 }
}
```

- `bucket` picks the period: `day`, `week` or `month` (the default). Buckets
  are calendar periods in UTC, labelled like the churn report's.
- `from` and `to` bound the range in unix seconds, half-open: a charge
  exactly at `to` is excluded. Without them the report covers the merchant's
  whole history, and the response echoes the range it was given (`null` when
  it was unbounded).
- `limit` caps how many of the most recent buckets are reported (366 by
  default, 1000 at most). Every bucket between the first and the last one
  with data is present, so a chart has no gaps in it.
- `gross` is what the subscribers paid (the charge amount plus the fee),
  `fee` is the protocol's share of it and `net` is what the merchant kept,
  so `gross − fee = net`. All three are decimal strings in the token's
  smallest unit, like every other amount in this API.
- The buckets are taken from the **ledger close time** of each charge, not
  from when the indexer saw it, so the report is the chain's own history and
  replaying a ledger range leaves it unchanged.

### Merchant volume per token

`GET /api/merchants/:address/volume` shows how much of each token a merchant
billed over time, as an array of points:

```json
[
  { "date": "2025-01-15", "token": "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC", "volume": "10000000" }
]
```

- `granularity` is `hour`, `day` (the default) or `week`. Buckets are UTC
  calendar periods of the charge's ledger close time. `date` is the bucket
  start: `2025-01-15` for a day, the Monday's date for a week and
  `2025-01-15T09:00:00Z` for an hour.
- `volume` is the gross amount billed in the bucket, the charge amount plus
  the protocol fee (what the subscribers paid), as a decimal string in the
  token's smallest unit. A charge's token is its plan's token.
- `token` keeps one token (a `C...` contract id); without it every token the
  merchant billed in appears, one point per bucket and token. `from` and `to`
  bound the range in unix seconds, half-open, and `to` must be after `from`.
- Only buckets that hold a charge appear, oldest first and by token within a
  bucket; there is no zero-filling, so an hourly series stays small. `limit`
  keeps the most recent points (1000 by default and at most).

### Plan charge success rate

Every plan from `GET /api/plans` and `GET /api/plans/:id` carries
`charge_success_rate_30d`: `settled / (settled + failed)` over the keeper's
charge attempts (`charge_attempts`) on the plan's mandates in the last 30
days, a number from 0 to 1. Each attempt counts, so a mandate that fails and
is retried is counted for each try; an attempt skipped because the vault could
not cover the charge counts as neither. It is `null` when the window holds no
settled or failed attempt. The attempts are recorded by the keeper that
shares this database, and are kept for `CHARGE_ATTEMPT_RETENTION_DAYS`
(90 by default), longer than the window.

### Error responses

Every non-2xx response uses one structured envelope, so a client can branch on
a stable `code` and show the human-readable `message` without parsing prose:

```json
{
  "error": {
    "code": "plan_not_found",
    "message": "No plan exists with that id.",
    "requestId": "b1e4..."
  }
}
```

- `code` is machine-readable and stable per condition (the closed set below);
  new variants are added, never renamed.
- `message` is safe to display. It never carries an exception string, a bound
  SQL value, or an RPC URL — `internal_error` always uses fixed copy.
- `requestId` echoes the response's `X-Request-Id` header so a report can be
  tied to the matching server log line. It is `null` only if no id was minted.
- `details` is present for `invalid_request` only: one entry per parameter
  that was wrong, naming it and saying what was expected.

> **Migration note.** This envelope replaces the earlier `{ "error": "<code>" }`
> string body. Consumers that read the error must now read `error.code`.

> **Migration note (parameters).** A parameter the API does not accept is now
> answered with `400 invalid_request` instead of being ignored: a mistyped
> address, an unknown `status`, a non-numeric id, a malformed `limit`, `days`
> or `bucket`. Before, those were cast and quietly matched nothing, so a
> client bug looked like an empty page. Valid requests are unaffected; an
> empty value (`?merchant=`) still means "no filter".

> **Migration note (charges).** `GET /api/mandates/:id/charges` now answers
> `404 mandate_not_found` for a mandate that does not exist, like
> `GET /api/mandates/:id` does. Before, it answered `200` with an empty
> list, so "no such mandate" and "no charges yet" looked the same.

### Webhooks

Merchants can register a URL to receive signed `POST`s whenever one of their
mandates charges, instead of polling. `POST /api/webhooks` registers a URL,
and the caller proves control of the merchant's Stellar address with an
ed25519 signature over `payflow-webhook:v1:<merchant>:<url>:<timestamp>`
(signatures older than ten minutes are refused). The response carries the
HMAC-SHA256 secret used to sign deliveries; treat it as a secret and never
log it.

A registration may also carry `events`, an array of the event types that
webhook should receive: `charged`, `charge.failing`, `charge.recovered` and/or
`monthly_report`.
Omitting it subscribes the webhook to all three, the behaviour before
filtering existed. An empty list, an unknown name or a duplicate is a `400
invalid_request`. A webhook that does not list an event is never enqueued for
it, so the filtered event never appears in its delivery history either; an
explicit `POST /api/webhooks/:id/test` ping is always delivered regardless of
the filter. `GET /api/webhooks` reports each webhook's `events`, and the
registration response echoes them.

Webhook targets must resolve only to public IP addresses. Registration checks
all resolved addresses, and each delivery checks DNS again and connects to the
checked address. Loopback, private, link-local, cloud metadata and other
non-public addresses are rejected; redirects are not followed. Existing
webhooks that resolve to an internal address will fail delivery until their
target is changed to a public endpoint.

Every delivery is a `POST` to the registered URL carrying:

- `Idempotency-Key`: a UUID reused across retries, so receivers can collapse
  duplicate attempts (delivery is at-least-once).
- `X-Payflow-Signature: sha256=<hex>`: an HMAC-SHA256 over the request body
  using the webhook's secret, so the merchant can verify the request came
  from this service. The legacy `Payflow-Signature` header is also sent for
  compatibility.
- The charge event as a JSON body (`event`, `mandate_id`, `subscriber`,
  `merchant`, `amount`, `fee`, `ledger`).

Verify the signature against the exact raw request bytes before parsing the
JSON. During secret rotation the header contains one signature per active
secret; accepting any valid value lets a receiver switch secrets without
missing deliveries:

```js
import express from "express";
import { createHmac, timingSafeEqual } from "node:crypto";

const app = express();
const webhookSecret = process.env.PAYFLOW_WEBHOOK_SECRET;
if (!webhookSecret) throw new Error("PAYFLOW_WEBHOOK_SECRET is required");

function verifyWebhook(rawBody, header, secret) {
  if (!Buffer.isBuffer(rawBody) || typeof header !== "string") return false;
  const expected = createHmac("sha256", secret).update(rawBody).digest();
  return header.split(",").some((part) => {
    const match = /^\s*sha256=([0-9a-f]{64})\s*$/i.exec(part);
    if (!match) return false;
    const supplied = Buffer.from(match[1], "hex");
    return supplied.length === expected.length && timingSafeEqual(supplied, expected);
  });
}

app.post("/webhook", express.raw({ type: "application/json" }), (req, res) => {
  if (!verifyWebhook(req.body, req.get("X-Payflow-Signature"), webhookSecret)) {
    return res.sendStatus(401);
  }
  const event = JSON.parse(req.body.toString("utf8"));
  // Process the verified event; use Idempotency-Key to collapse retries.
  res.sendStatus(204);
});
```

Keep the secret out of logs and source control. Reject the request when
verification fails; do not parse or process it first. The same delivery keeps
its `Idempotency-Key` across retries, so handlers should deduplicate that key.

Failing deliveries retry up to `WEBHOOK_MAX_RETRIES` times (five by default),
with delays of 10 seconds, 30 seconds, 2 minutes, 10 minutes and 30 minutes.
The 30-minute delay repeats if more than five retries are configured. After
the final failed attempt the delivery is marked `failed`. Retries keep the same
idempotency key and appear individually in the delivery history.
After `WEBHOOK_CIRCUIT_FAILURE_THRESHOLD` consecutive failures (five by
default), the endpoint circuit opens for `WEBHOOK_CIRCUIT_COOLDOWN_S` seconds
(15 minutes by default), pausing new deliveries. Already scheduled retries
keep their back-off schedule. Undelivered deliveries are retried on a short
cadence, so a silent indexer still makes delivery progress.

`GET /api/webhooks?merchant=<G...>&timestamp=<unix s>&signature=<base64>`
lists the merchant's webhooks, newest first, signed over
`payflow-webhook-list:v1:<merchant>:<timestamp>`. Secrets are never returned
again: each entry shows only `secretLast4`. `DELETE /api/webhooks/:id` removes
one, with `{ merchant, timestamp, signature }` as a JSON body (or the same
three query parameters) signed over
`payflow-webhook-delete:v1:<merchant>:<id>:<timestamp>`; a deleted webhook gets
no further deliveries and its scheduled retries are dropped. Each action has
its own message prefix, so a signature for one cannot be replayed as another.
A wrong, malformed or expired (older than ten minutes) signature is a `401
unauthorized`.

`POST /api/webhooks/:id/rotate` (signed over
`payflow-webhook-rotate:v1:<merchant>:<id>:<timestamp>`) replaces a webhook's
secret and returns the new one once. For `WEBHOOK_SECRET_OVERLAP_S` (one day
by default; `0` retires the old secret at once, for a leak) every delivery
carries both signatures, `X-Payflow-Signature: sha256=<new>, sha256=<old>`;
receivers should accept a request when any listed signature matches a secret
they hold. After the overlap only the new secret signs.

`POST /api/webhooks/:id/test` (signed over
`payflow-webhook-test:v1:<merchant>:<id>:<timestamp>`) delivers
`{ "event": "ping", "webhook_id", "merchant" }` through the normal path — same
headers, same signatures, same retries — and answers with the attempt's
`status`, `statusCode`, `latencyMs`, `error` and `nextRetryAt`.

`GET /api/webhooks/:id/deliveries` (signed over
`payflow-webhook-deliveries:v1:<merchant>:<id>:<timestamp>`, as query
parameters) lists the webhook's last 100 delivery attempts, newest first. It
uses `limit` (default 100, maximum 100) and the opaque `nextCursor` as `cursor`
to fetch subsequent pages. A delivery that failed and was retried shows each
attempt, including its status code, error, scheduled retry, SHA-256 hash of the
exact request body, response-body snippet (at most 512 bytes), and latency in
milliseconds. Older attempts are pruned as new ones are written.

`POST /api/webhooks/:id/deliveries/:deliveryId/redeliver` (signed over
`payflow-webhook-redeliver:v1:<merchant>:<id>:<deliveryId>:<timestamp>`)
immediately retries that delivery using the original payload and idempotency
key, and returns the same status, status code, latency, error and retry fields
as the test-event endpoint. A deleted webhook cannot be redelivered.

#### SEP-10 sign-in

Instead of signing a message for every call, a merchant can sign in once with
[SEP-10](https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0010.md):
`GET /api/auth?account=<G...>` returns a challenge transaction, the wallet
signs it, and `POST /api/auth` with `{ "transaction": "<signed XDR>" }` (JSON
or form-encoded) returns `{ "token": "<JWT>" }`. Every webhook route accepts
that token as `Authorization: Bearer <token>` in place of `merchant`,
`timestamp` and `signature`. Tokens last `SEP10_JWT_TTL_S` (an hour by
default), are valid only on the network that issued them, and each challenge
yields one token. An account that exists must sign with signers meeting its
medium threshold; one that does not must sign with its master key. Publish
the server's public key as `SIGNING_KEY` and the endpoint as
`WEB_AUTH_ENDPOINT` in the home domain's `stellar.toml`.

| `error.code` | HTTP | Where |
|---|---|---|
| `not_found` | 404 | An unknown path, or a method/path the API does not expose |
| `plan_not_found` | 404 | `GET /api/plans/:id` or `GET /api/plans/:id/stats` with no such plan |
| `plan_gone` | 410 | `GET /api/plans/:id` or `GET /api/plans/:id/stats` for a plan that was deactivated; a plan that never existed is `plan_not_found` (404). Plans in lists carry `open`, false once closed to new subscribers |
| `mandate_not_found` | 404 | `GET /api/mandates/:id` or `GET /api/mandates/:id/charges` with no such mandate |
| `profile_not_found` | 404 | `GET /api/merchants/:address/profile` for a merchant that has not set a profile |
| `invalid_ids` | 400 | `?ids=` contains a non-positive-integer token, or a `POST /api/mandates/batch` or `POST /api/plans/batch` body is malformed |
| `too_many_ids` | 400 | `?ids=` lists more than 100 ids, or a `POST /api/mandates/batch` or `POST /api/plans/batch` body lists more than 50 ids |
| `invalid_request` | 400 | A query or path parameter is not valid; `error.details` says which |
| `conflict` | 409 | A webhook delivery is already being redelivered |
| `payload_too_large` | 413 | A JSON or SEP-10 form request body exceeds the 64 KB limit |
| `invalid_token_id` | 400 | `GET /api/tokens/:id` with a malformed contract id |
| `token_metadata_unavailable` | 502 | `GET /api/tokens/:id` while the token contract cannot be read |
| `rate_limited` | 429 | API request exceeded the configured per-IP limit; includes `Retry-After` |
| `stream_limit` | 503 | `GET /api/stream` when the concurrent stream cap is reached |
| `unauthorized` | 401 | A `/admin/*` request without a valid bearer token, or a webhook management request with a wrong or expired signature or an invalid or expired SEP-10 token |
| `reindex_unavailable` | 503 | `POST /admin/reindex` on a process without an indexer |
| `indexer_unavailable` | 503 | `/admin/indexer/pause`/`resume` on a process without an indexer |
| `keeper_unavailable` | 503 | A keeper endpoint while `KEEPER_ENABLED=false` |
| `reindex_failed` | 500 | `POST /admin/reindex` threw (operator message retained) |
| `keeper_pass_failed` | 500 | `POST /admin/keeper/run` threw (operator message retained) |
| `internal_error` | 500 | Any unhandled failure at the API boundary |

Example:

```bash
curl localhost:8080/api/merchants/GB343X.../summary
{
  "merchant": "GB343X...",
  "activeMandates": 1,
  "totalCollected": "19800000",
  "chargeCount": 2,
  "arr": "5256000000000",
  "tokens": [
    { "token": "CDLZFC...", "totalCollected": "19800000", "mrr": "432000000000" }
  ]
}
```

`mrr` and `arr` normalise every active mandate's own period to a 30-day month
(2,592,000 s) and a 365-day year (31,536,000 s) respectively:

```
mrr = sum(amount Ã— 2592000 / period)   over active mandates
arr = sum(amount Ã— 31536000 / period)  over active mandates
```

A yearly plan of 120,000000 stroops therefore reports `arr` of 120000000 and
an `mrr` of 9863013. A short-period demo plan produces a very large figure;
that is arithmetic, not a bug.

### Golden response fixtures

`test/golden.test.ts` captures every route's JSON for a seeded in-memory
database and compares it against a checked-in snapshot in `test/fixtures/`.
Because the comparison is a full deep-equal, a renamed field, a dropped field,
or a changed value fails the test even when the targeted assertions still pass
— this is what stops a response shape drifting silently out from under the
frontend.

The capture is deterministic by construction: the clock is frozen for the whole
run, the indexer status is fixed, and a fixed `x-request-id` header is echoed
into every error envelope. No test touches the network.

Update the snapshots **intentionally** when a response change is meant to land:

```bash
UPDATE_GOLDEN=1 npm test         # rewrites test/fixtures/*.json from the API
git diff test/fixtures           # review it like any other contract change
```

A snapshot should only move because you asked it to; an unexpected diff is the
regression the fixture exists to catch.

### Typed API client

Response shapes are declared once, in `src/routes/types.ts`. The route
handlers annotate their bodies with those types, one router per resource
lives in `src/routes/*.ts`, and the client in `src/client/index.ts`
re-exports the same declarations — types are shared, not copied, so backend
and frontend cannot drift.

```ts
import { PayflowClient, PayflowApiError } from "@mmm-pay/payflow-client";

const api = new PayflowClient("http://localhost:8080");
const { plans } = await api.plans({ merchant });
const summary = await api.merchantSummary(merchant); // MerchantSummary, typed
try {
  await api.plan(999);
} catch (err) {
  if (err instanceof PayflowApiError && err.status === 404) { /* ... */ }
}
```

Every endpoint is covered: `health`, `plans`, `plan`, `planStats`, `mandates`,
`mandate`, `charges`, `chargeAttempts`, `due`, `merchantSummary`,
`merchantForecast`, `merchantSubscribers`, `merchantChurn`, `merchantDailyActiveSubscribers`, `merchantRevenue`,
`subscriberSummary`, `subscriberUpcoming`, `subscriberUpcomingCharges`,
`webhookEvents`, `stats`, `protocol`, `vault`,
`vaultEvents`, and `keeper`.
The client calls the versioned `/api/v1` paths; `health` stays at the service
root.

The client is published independently as
[`@mmm-pay/payflow-client`](https://www.npmjs.com/package/@mmm-pay/payflow-client).
It has no runtime dependencies and its own version and changelog under
`client/`. `npm run build:client` compiles it; a `client-v*` tag runs the
release workflow, which checks the tag against `client/package.json` and
publishes it to npm with provenance.

`tokens` breaks the same revenue down per token, joined through each charge's
mandate and plan. With `TOKEN_ID` configured, the flat `totalCollected` and
`mrr` cover that default token only, so a merchant's other tokens cannot
inflate them; without one they keep their previous all-token meaning.
`chargeCount` always counts every token's charges.

`upcoming` projects each active mandate's charges over the next `days`
(default 30, capped at 365). A mandate already due is projected at `now` — the
keeper settles it on its next pass — and then every `period`; a future one
starts at its `next_charge`. Missed periods are not replayed, matching the
contract, which sets `next_charge = charge time + period` rather than walking
the ones it skipped. A `max_charges` cap limits the count to the remaining
allowance, charges are listed oldest-first inside `[now, until)`, `amount` is
the gross per-charge the subscriber pays, and `truncated` marks output clipped
by the per-mandate cap of 400 occurrences.

`forecast` sums the charges active mandates will produce in the next `days`
(default 30, capped at 365), each occurrence net of the mandate's `fee_bps`.
Occurrence times are `next_charge + k × period`; a `max_charges` of 0 means no
expiry, otherwise the remaining allowance caps the count. The response carries
its `assumptions` (window bounds, fee normalisation, vault funding ignored)
so consumers do not have to infer them.

### Operator endpoints

`/admin/*` exists only when `ADMIN_TOKEN` is set, and every request needs
`Authorization: Bearer <token>`, compared in constant time. Without the
variable the paths are absent and 404 like any other unknown route.

| Method | Path | Action |
|---|---|---|
| `POST` | `/admin/reindex` | Run one indexer pass now |
| `POST` | `/admin/indexer/pause` | Hold the indexer loop back without stopping the API |
| `POST` | `/admin/indexer/resume` | Let indexer passes run again |
| `POST` | `/admin/keeper/run` | Run one settlement pass now |
| `GET` | `/admin/keeper/backoff` | Mandates backing off after failed charges |

Triggered passes share one serialized runner with the scheduled loops, so a
trigger queues behind a pass that is still running instead of overlapping it —
overlap would race the cursor and, for the keeper, the account sequence
number. The keeper endpoints answer `503 keeper_unavailable` when the keeper
is off (`KEEPER_ENABLED=false`). A pass that fails answers 500 and the failure
is logged; the next scheduled pass retries as usual.

Pausing the indexer makes each scheduled pass a no-op: no RPC reads, no
writes, and the saved cursor is preserved, so resuming continues exactly where
it left off. The API keeps serving the projection as it stands throughout, and
`/health` reports `indexer.paused: true` while held back. This is the runtime
investigation switch — it does not stop the process, so a bad event can be
examined without API downtime.

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `SOROBAN_RPC_URLS` | `https://soroban-testnet.stellar.org` | RPC endpoint list, comma-separated; the client fails over between endpoints |
| `SOROBAN_RPC_URL` | — | Legacy alias used only when `SOROBAN_RPC_URLS` is unset |
| `NETWORK_PASSPHRASE` | `Test SDF Network ; September 2015` | Network id |
| `PLAN_REGISTRY_ID` | — | Deployed registry contract |
| `VAULT_ID` | — | Deployed vault contract |
| `SUBSCRIPTION_ID` | — | Deployed subscription contract |
| `TOKEN_ID` | — | Default token for the flat merchant-summary amounts. Unset, they span every token |
| `NETWORKS` | *(empty)* | Extra networks to serve, comma-separated (see below) |
| `KEEPER_ENABLED` | `false` | Turn on automatic settlement |
| `RUN_API`, `RUN_INDEXER`, `RUN_KEEPER` | `true` | Set one to `false` to leave that part out of this process, so the API, the indexer and the keeper can run as separate processes on the same database. Only the process running the indexer takes the database lock. Several API processes need Postgres; with SQLite run one |
| `KEEPER_DRY_RUN` | `false` | Rehearse each pass: simulate every due charge and log the outcome without signing or submitting anything |
| `DRY_RUN` | `false` | Make the one-shot `npm run keeper` command log all due mandates and estimated fees as JSON without submitting transactions |
| `KEEPER_SECRET` | — | `S...` key that pays settlement fees. Required when the keeper is on |
| `KEEPER_SECRET_NEXT` | — | Standby `S...` key for zero-downtime rotation; see [Rotating the keeper key](#rotating-the-keeper-key-without-downtime) |
| `KEEPER_CHANNEL_SECRETS` | *(empty)* | Extra `S...` channel keys, comma-separated: each settles in parallel with its own sequence and fees; see [Settling in parallel with channel accounts](#settling-in-parallel-with-channel-accounts) |
| `KEEPER_CONCURRENCY` | *(one per channel)* | Most settlement transactions in flight at once (at least 1). May not exceed the number of channels (`KEEPER_SECRET` plus distinct `KEEPER_CHANNEL_SECRETS`); a larger value fails startup. See [the concurrency cap](#the-concurrency-cap-and-double-settlement) |
| `KEEPER_CLAIM_TTL_S` | `300` | Seconds a keeper's claim on a due charge lasts (at least 60); a claim left by a crashed keeper lapses after this |
| `KEEPER_BACKOFF_BASE_S` | `60` | Wait after a mandate's first failed charge, in seconds (at least 1). Also the retry delay for failures that are not the mandate's own. See [Per-mandate backoff](#per-mandate-backoff) |
| `KEEPER_BACKOFF_MULTIPLIER` | `2` | Growth of the wait per consecutive failure (at least 1; fractions allowed) |
| `KEEPER_BACKOFF_MAX_S` | `21600` | Longest wait, in seconds: at least `KEEPER_BACKOFF_BASE_S`, at most 604800 (7 days), and within `CHARGE_ATTEMPT_RETENTION_DAYS` |
| `KEEPER_BACKOFF_JITTER` | `0.1` | Largest share of a wait taken off at random (0–0.5); `0` turns jitter off |
| `KEEPER_CHANNEL_MIN_XLM` | `2` | Minimum total XLM balance to keep a channel account in rotation; at most 7 decimal places. Raise it for additional account reserves or fee headroom |
| `KEEPER_INTERVAL_MS` | `60000` | Settlement poll interval |
| `KEEPER_ORDER` | `oldest` | Order for due mandates: `oldest` (due date ascending) or `largest` (amount descending) |
| `KEEPER_MERCHANTS` | *(empty)* | Only settle mandates payable to these merchants, comma-separated `G...` addresses. Empty settles every merchant |
| `KEEPER_FEE_PERCENTILE` | `90` | Soroban inclusion-fee percentile used for charge transactions (`50`, `60`, `70`, `80`, `90`, `95`, or `99`) |
| `KEEPER_MAX_FEE` | `100000` | Maximum inclusion fee in stroops; congestion retries cannot exceed this cap |
| `KEEPER_BATCH` | `true` | Settle due mandates through the contract's `charge_many` in groups, falling back to single `charge` transactions when the contract does not support it |
| `KEEPER_BATCH_SIZE` | `10` | Mandates per `charge_many` call (2–25); keep it at or below the contract's list cap |
| `KEEPER_MAX_CHARGES_PER_RUN` | `25` | Most mandates one keeper pass settles, across every channel and batch (1–1000). A large backlog is spread over later passes |
| `INDEXER_INTERVAL_MS` | `10000` | Indexing poll interval |
| `INDEXER_LAG_ALERT_LEDGERS` | `100` | Log a stdout warning when the projected cursor falls this many ledgers behind the RPC; one warning per lag episode |
| `INDEXER_BATCH_SIZE` | `8000` | Ledgers one batch reads and applies before the cursor moves (1–8000, the RPC's getEvents window) |
| `INDEXER_FETCH_CONCURRENCY` | `4` | Ledger batches one pass may fetch at once (max 16). Applied in order; `1` is sequential |
| `INDEXER_PROGRESS_LEDGERS` | `10000` | Ledgers between two `indexer progress` log lines (cursor, lag, events, ledgers per second); `0` turns them off |
| `INDEXER_START_LEDGER` | `0` | Where to start with no saved cursor. `0` starts from the oldest ledger RPC still serves |
| `RECONCILE_INTERVAL_MS` | `600000` | How often the reconciler re-checks a sample of active mandates against the contract state, in ms |
| `ARCHIVE_URL` | *(empty)* | Full-history archive URL used to backfill the gap between the stored cursor and the oldest ledger the RPC still serves |
| `ALLOW_GAPS` | `false` | Advance the cursor past a gap the RPC cannot serve, accepting lost history; without it the indexer refuses to advance past a gap |
| `RECONCILE_SAMPLE_SIZE` | `25` | Active mandates sampled per reconcile pass; each sample costs one read-only RPC simulation |
| `DATABASE_URL` | — | `postgres://` or `postgresql://` connection string; when set, PostgreSQL is used instead of SQLite |
| `DATABASE_POOL_MAX` | `10` | PostgreSQL connections per process (1–100); every API, indexer and keeper process holds its own pool |
| `DATABASE_ACQUIRE_TIMEOUT_MS` | `10000` | How long a query waits for a free connection before failing with a `DATABASE_ACQUIRE_TIMEOUT_MS` error |
| `DATABASE_STATEMENT_TIMEOUT_MS` | `30000` | `statement_timeout` sent to PostgreSQL with every connection, so a runaway query is cancelled server-side |
| `REDIS_URL` | — | Optional `redis://`/`rediss://` shared cache for merchant summaries and token metadata; defaults to in-memory cache |
| `DATABASE_PATH` | `./payflow.db` | SQLite file |
| `PORT` | `8080` | HTTP port |
| `API_RATE_LIMIT_WINDOW_MS` | `60000` | Per-IP API rate-limit window in milliseconds |
| `API_RATE_LIMIT_MAX` | `120` | Maximum requests per IP in each API rate-limit window |
| `METRICS_ENABLED` | `false` | Serve the Prometheus metrics at `/metrics` |
| `CORS_ORIGINS` | *(empty)* | Comma-separated exact browser origins allowed to call the API (`https://app.example`). Empty refuses cross-origin reads (same-origin only); `*` allows every origin. SEP-10 always answers `*`. `CORS_ORIGIN` is accepted as an alias |
| `REQUIRE_HTTPS` | on when `NODE_ENV=production` | Reject plaintext requests with `403 forbidden`, judged by the proxy's `X-Forwarded-Proto`. `/health`, `/ready` and `/metrics` are exempt for platform probes |
| `HSTS_MAX_AGE_S` | `31536000` | `Strict-Transport-Security` max-age (with `includeSubDomains`); `0` drops the header |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | — | OTLP/HTTP collector base URL. Unset disables tracing at no cost |
| `SHUTDOWN_TIMEOUT_MS` | `15000` | How long shutdown waits for in-flight passes |
| `ADMIN_TOKEN` | — | Bearer token for `/admin`. Unset keeps those routes disabled |
| `WEBHOOK_SECRET_OVERLAP_S` | `86400` | Seconds a rotated webhook secret keeps signing beside the new one (0–604800) |
| `WEBHOOK_ENCRYPTION_KEY` | — | Required base64-encoded 32-byte key for encrypting webhook secrets at rest; keep it outside the database and stable across restarts and replicas |
| `WEBHOOK_MAX_RETRIES` | `5` | Number of webhook retries after the initial delivery attempt (0-100) |
| `WEBHOOK_CIRCUIT_FAILURE_THRESHOLD` | `5` | Consecutive failures that pause deliveries to one webhook endpoint (1–100) |
| `WEBHOOK_CIRCUIT_COOLDOWN_S` | `900` | Seconds an open webhook circuit is paused before a half-open retry (1–604800) |
| `RESPONSE_SIGNING_KEY` | — | HMAC-SHA256 key for `X-Payflow-Response-Signature` on sensitive read responses (vault balances, subscriber receipts). Keep it separate from webhook secrets; unset uses an ephemeral per-process key |
| `SEP10_SIGNING_KEY` | — | Secret seed of the SEP-10 server account. Unset keeps `/api/auth` disabled |
| `SEP10_JWT_SECRET` | — | HMAC key for SEP-10 JWTs, at least 32 characters; required with `SEP10_SIGNING_KEY` |
| `SEP10_HOME_DOMAIN` | — | Home domain of the challenge (`<home domain> auth`); required with `SEP10_SIGNING_KEY` |
| `SEP10_WEB_AUTH_DOMAIN` | `SEP10_HOME_DOMAIN` | Domain serving `/api/auth`, the challenge's `web_auth_domain` |
| `SEP10_JWT_TTL_S` | `3600` | JWT lifetime in seconds (60–86400) |

Startup refuses `KEEPER_ENABLED=true` without `KEEPER_SECRET`, and refuses a
configured `SEP10_SIGNING_KEY` without `SEP10_JWT_SECRET` and
`SEP10_HOME_DOMAIN`. The webhook dispatcher also requires
`WEBHOOK_ENCRYPTION_KEY`; generate it once with `openssl rand -base64 32`,
then keep it stable, shared across replicas, and stored outside the database.

Setting `OTEL_EXPORTER_OTLP_ENDPOINT` exports OpenTelemetry spans for every
RPC call (`rpc.<method>`), indexer and keeper pass, and HTTP request. Every
response carries an `X-Request-Id` (a caller-supplied id is reused), which also
appears in the request logs. Secrets such as `KEEPER_SECRET` are redacted from
logs.

To try tracing locally, start any OTLP/HTTP collector (for example the
Jaeger all-in-one image, which accepts OTLP on port 4318) and run:

```bash
OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318 npm run dev
```

Spans are batched and sent to `<endpoint>/v1/traces` every few seconds and on
shutdown. Without the variable, tracing does nothing and costs nothing.

The keeper is **off** by default. Turning it on requires funding
`KEEPER_SECRET` with XLM for transaction fees.

`SOROBAN_RPC_URLS` accepts one endpoint or a comma-separated fallback list.
`SOROBAN_RPC_URL` remains supported as a legacy alias when the plural variable
is unset. Calls go to the active endpoint (reported under `rpc.active` on
`/health`). If a call fails, the next endpoint is tried and takes over, so an
outage at one provider does not stop indexing or settlement; each switch is
logged and counted by `payflow_indexer_rpc_failovers_total`. A lagging endpoint
— one that answers but from an older ledger — loses to the freshest endpoint
the health probe finds. Reads get a 15-second timeout, so a hung provider
fails over instead of stalling a pass forever.

### Serving testnet and mainnet from one instance

Everything above describes the default network. To serve additional networks
beside it, list them in `NETWORKS` and configure each one with `<NAME>_`
prefixed variables:

```bash
NETWORKS=mainnet
MAINNET_SOROBAN_RPC_URL=https://mainnet.sorobanrpc.example
MAINNET_NETWORK_PASSPHRASE=Public Global Stellar Network ; September 2015
MAINNET_PLAN_REGISTRY_ID=C...
MAINNET_VAULT_ID=C...
MAINNET_SUBSCRIPTION_ID=C...
MAINNET_INDEXER_START_LEDGER=5110418
```

Each network runs its own indexer with its own cursor, projection and poll
cadence: `<NAME>_INDEXER_INTERVAL_MS` and `<NAME>_INDEXER_BATCH_SIZE` override
the defaults for that network only, so a busy mainnet indexer can keep the
8,000-ledger batches while a quiet testnet polls less often. With
`DATABASE_URL`, each network is isolated in its own PostgreSQL schema; otherwise
it uses a SQLite file derived from `DATABASE_PATH` (`./payflow.db` becomes
`./payflow-mainnet.db`) unless `<NAME>_DATABASE_PATH` says otherwise. Ledger
numbers, replay windows and outages on one network never affect the other.
The unprefixed `/api/v1/...` routes always serve the default network
(`STELLAR_NETWORK`), and everything is also reachable under
`/api/v1/<name>/...`; the unversioned `/api/...` and `/api/<name>/...` paths
are aliases. The keeper settles the default network only.


## Deployment

**API.** `render.yaml` is a Render blueprint for the free plan: Node 22 and
`/health` as the health check. The free plan has no disk, so the SQLite
projection is rebuilt from `INDEXER_START_LEDGER` after each restart, which
takes seconds while the deployment ledger is within RPC retention (about 7
days on testnet). Use `DATABASE_URL` for persistent PostgreSQL storage and
horizontal API instances, or add a disk and point `DATABASE_PATH` at it.

**Config variables.** The following environment variables control the
service's behaviour and are documented here for reference:

| Variable | Default | Description |
|---|---|---|
| `INDEXER_POLL_INTERVAL_MS` | `5000` | How often the indexer loop runs a pass, in milliseconds. Logs a
warning if set below 1000 ms. |
| `KEEPER_LIVENESS_TIMEOUT` | `120` | Seconds without a completed keeper pass before `/healthz` reports the
keeper as stalled. Used by orchestrators' liveness probes. |

**Keeper.** [`.github/workflows/keeper.yml`](.github/workflows/keeper.yml)
settles due testnet mandates roughly every 15 minutes from GitHub Actions,
using the `KEEPER_SECRET` repository secret, and caches its projection between
runs. A free web service sleeps when idle, so it is not a reliable place for
the keeper. The key only pays fees: if the workflow stops, anyone can still
call `charge`.

**Fly.io.** [`fly.toml`](fly.toml) deploys the container image with a 1 GB
volume mounted at `/data` for the SQLite file, so the projection survives
restarts, plus `/health` checks and small-instance autostop. From a checkout:

```bash
fly auth login
fly apps create payflow-backend        # pick another name if taken, then update fly.toml
fly volumes create payflow_data --region sjc --size 1
fly secrets set KEEPER_SECRET=S...     # optional; only to settle due mandates
fly deploy
curl https://payflow-backend.fly.dev/health
```

`fly.toml` ships with the deployed testnet contract IDs and
`DATABASE_PATH=/data/payflow.db`; override either with
`fly secrets set`. The image's entrypoint runs the app as a non-root user and
takes ownership of the data directory, which a fresh root-owned volume
requires.

**Container image.** [`Dockerfile`](Dockerfile) builds a multi-stage image
(`npm ci && npm run build`, then production dependencies only) that serves the
API and runs the indexer loop on `node dist/index.js` as a non-root user.
Pushing a `vX.Y.Z` tag builds it for `linux/amd64` and `linux/arm64`, scans
both with Trivy (a fixable `CRITICAL` vulnerability stops the release), and
publishes `ghcr.io/mmm-pay/payflow-backend` with the semver tags (`X.Y.Z`,
`X.Y`, `X`) via
[`.github/workflows/release.yml`](.github/workflows/release.yml):

```bash
docker run --env-file .env -v payflow_data:/data ghcr.io/mmm-pay/payflow-backend:0.2.0
```

For local work, [`docker-compose.yml`](docker-compose.yml) runs the same
image with PostgreSQL next to it (see [Running it in
Docker](#running-it-in-docker)).

## Related repositories

| Repo | Role |
|---|---|
| [payflow-contract](https://github.com/MMM-pay/payflow-contract) | Soroban contracts this service indexes |
| [payflow-backend](https://github.com/MMM-pay/payflow-backend) | This repo |
| [payflow-frontend](https://github.com/MMM-pay/payflow-frontend) | Consumes this API |
| [payflow-docs](https://github.com/MMM-pay/payflow-docs) | Protocol documentation |

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md), including how to bring up the full
local stack with a single command. CI runs `lint`, `typecheck`, `test`,
`build`, a container build and a production `audit`; all six must pass, and
Dependabot keeps dependencies current. Changes are recorded in
[CHANGELOG.md](CHANGELOG.md), and changes to the API surface in
[API_CHANGELOG.md](API_CHANGELOG.md).

## Security

See [SECURITY.md](SECURITY.md). Unaudited, testnet only. The API's trust
boundaries, authentication model and known risks are in
[docs/THREAT_MODEL.md](docs/THREAT_MODEL.md).

## Maintainers

| Name | Role | Contact |
|---|---|---|
| Victor Adeleke | Lead maintainer | [@titilope12](https://github.com/titilope12) |

## Contributors

<a href="https://github.com/MMM-pay/payflow-backend/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=MMM-pay/payflow-backend"/>
</a>

## License

Apache-2.0.
