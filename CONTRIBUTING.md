# Contributing to the Payflow Backend

## Setup

```bash
npm install
cp .env.example .env
npm test
```

Node 22.5+ is required — the service uses the built-in `node:sqlite` module and
native TypeScript execution.

A dev container is checked in for GitHub Codespaces and VS Code: it uses
Node 22, runs `npm ci`, and installs the Stellar CLI when it is created, so no
host setup is needed. Open the repository in a Codespace and run `npm test`.
The same service runs in a container, with the projection on a named volume:

```bash
cp .env.example .env
docker compose up
```

## Running the full local stack

A single command brings up the full local stack for contributors — the REST
API, the indexer and the settlement keeper, all in one process:

```bash
npm run dev
```

`npm run dev` runs `src/index.ts` with `RUN_API`, `RUN_INDEXER` and
`RUN_KEEPER` all enabled by default, so the API serves on `:8080` while the
indexer catches up with the testnet contracts and the keeper settles due
mandates. `cp .env.example .env` is all the configuration it needs; leave
`KEEPER_ENABLED=false` (the default) to run without settlement.

The same stack runs in a container:

```bash
cp .env.example .env
docker compose up         # builds the image and serves the API on :8080
```

## What CI enforces

| Job | Command |
|---|---|
| `lint` | `npm run lint` |
| `prometheus rules` | `promtool check rules deploy/prometheus/alerts.yml` (in the official Prometheus image) |
| `typecheck` | `npm run typecheck` (the sources and the tests) |
| `test` | `npm test` |
| `coverage` | `npm run test:coverage` (the tests, with a coverage threshold) |
| `perf` | `npm run perf` (p99 response-time SLO, limits in `benchmarks/slo.json`) |
| `build` | `npm run build` |
| `docker build` | builds the image, pushes nothing |
| `audit` | `npm audit --omit=dev --audit-level=high` |

The typecheck job runs `tsc` twice: once over `src/` and once over `test/`
(`tsconfig.test.json`). A test that no longer type-checks is a build
failure, not a surprise at run time — a broken test type usually means the
API it exercises has changed shape.

## Coverage

`npm run test:coverage` runs the tests with Node's own coverage
(`--experimental-test-coverage`) and writes an lcov report to `lcov.info`,
which the `coverage` job uploads as an artifact. No coverage tool is added
as a dependency: the test runner already knows how to measure itself.

The job fails when the line coverage of `src/` falls below the threshold
`--test-coverage-lines` sets. The threshold is **94%**, which is the
measured baseline of **96.63%** minus two percentage points. The baseline
is a measurement, not a guess, and it moves: re-measure it with
`npm run test:coverage` and raise the threshold when the code is better
covered. Lowering it needs a reason in the pull request.

The measurement wobbles by about 0.03 points between runs, because a
handful of lines in `src/indexer.ts` are covered only when a test happens
to take a particular path. The threshold has enough room for that.

## Response-time SLO

The `perf` job (`npm run perf`, `benchmarks/slo.ts`) seeds a deterministic
in-memory database (one merchant with 200 plans, 1000 mandates, 3000 charges
and 1000 keeper charge attempts), serves the real API from it and fails when
the p99 latency of a key endpoint is not under its limit in
`benchmarks/slo.json`, or when any response is not a 2xx:

| Endpoint | p99 limit |
|---|---|
| `GET /api/v1/plans` | 200 ms |
| `GET /api/v1/mandates` | 200 ms |
| `GET /api/v1/merchants/:address/revenue?bucket=day` | 500 ms |

The merchant analytics limit is the heaviest report: it aggregates every
charge of the merchant. The API has no route named `analytics`; the revenue
report is the merchant analytics endpoint that scans the charges table.

The limits are the ones the SLO asks for, and the job is built so they do not
flake:

- the data is generated, not random, and the request count is fixed (300
  measured requests per endpoint after 30 warm-up requests), so every run
  does the same work and the job takes the same time;
- requests run one at a time, so the p99 measures the endpoint and not a
  queue, and the p99 of 300 samples is an observed value, not an
  interpolation;
- the limits leave room for a slow runner: on the seeded data the p99 measured
  at 30 to 100 ms on a loaded four-core development machine (about 5 ms of
  that is the HTTP round trip itself), two to ten times under the limits,
  while a missing index or an accidental full scan over the charges still
  crosses the line;
- nothing is compared with a stored baseline, so there is nothing to drift.

To tune the SLO edit `benchmarks/slo.json`; lowering a limit needs a measured
reason in the pull request, raising one needs the cause of the regression.
Run it locally with `npm run perf`; the report is also written to the job
summary in CI.

Dependencies are kept current by [Dependabot](.github/dependabot.yml), which
opens weekly updates for npm packages and GitHub Actions.

## Code standards

- **Pin actions to a commit SHA.** Write `uses: owner/action@<sha> # v1.2.3`,
  never a tag: a tag can be moved, and a moved tag runs someone else's code
  with the workflow's token. Dependabot updates the SHA and the comment.
- **Give every workflow and job the least permissions it needs.** List them
  explicitly with a comment saying what each one is for.
- **Strict TypeScript.** `strict`, `noUncheckedIndexedAccess`, and
  `exactOptionalPropertyTypes` are on. Do not weaken them; fix the type.
- **No TypeScript parameter properties.** Node's type stripping rejects them.
  Declare fields explicitly and assign in the constructor body.
- **Import with `.ts` extensions.** `rewriteRelativeImportExtensions` converts
  them on build, and Node needs them at runtime.
- **Money is never a JS number.** i128 values arrive as `bigint` and are stored
  as `TEXT`. Use the `big()` helper. A float here is a bug.
- **Database migrations are forward-only.** Startup migrations may add columns
  and indexes, but must preserve existing columns and rows. A change that
  needs data removal or transformation needs a separately planned migration
  and rollout, with compatibility retained until existing deployments have
  crossed it. Cover upgrades from a legacy schema and repeated application in
  `test/db.test.ts`.
- **Every indexer write must be idempotent.** Re-indexing a ledger range twice
  must not change the result. Add a replay test for any new event.
- **Structured logging only.** `logger.info({ field }, "message")` — never
  `console.log`, and never interpolate values into the message string.

## Tests

`node:test` with `node:assert/strict`. Indexer tests construct `DecodedEvent`
objects directly and need no network. API tests bind an ephemeral port.

Name tests by behaviour: `out-of-order charges never move a mandate backwards`.

## Commits

Conventional commits, one logical change each:

```
feat(api): add merchant revenue summary endpoint
fix(indexer): derive last_charge from next_charge and period
test(indexer): cover replayed charge idempotency
```
