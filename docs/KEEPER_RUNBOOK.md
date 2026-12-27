# Settlement Keeper Runbook

Use this runbook when scheduled settlements are late, a keeper pass appears
stalled, or settlement attempts repeatedly fail. The keeper triggers the
permissionless on-chain `charge` operation; it holds no subscriber funds, but
every submitted transaction is a real production transaction and spends XLM
on fees.

## What the keeper does

The keeper reads active due mandates from the local projection, checks vault
funding and its persisted retry backoff, claims each due charge, simulates the
contract call, then signs and submits it through Soroban RPC. A successful
settlement is reflected in the projection after the indexer processes its
event. A failed attempt is recorded in `charge_attempts`; its backoff is
restored from that table on restart.

The long-running service runs a pass every `KEEPER_INTERVAL_MS` (60 seconds by
default) when `KEEPER_ENABLED=true`. `npm run keeper` runs one pass and exits.
The repository's testnet scheduler is
[`.github/workflows/keeper.yml`](../.github/workflows/keeper.yml): it indexes
first, then runs the keeper every 15 minutes, preserving the projection in an
Actions cache. Other deployments should use their configured process or
scheduler; do not assume that workflow monitors production.

## Symptoms and first checks

Common symptoms:

- Due mandates remain due while `payflow_charges_settled_total` does not move.
- `payflow_charges_failed_total` increases, or a mandate repeatedly appears in
  the keeper backoff list.
- A keeper process stops logging pass completion, or
  `payflow_keeper_in_flight` remains non-zero without progress.
- A scheduled Actions run fails, times out, or does not run.

Start with read-only checks:

```bash
# Projection, due counts, and configured keeper channels (no secrets printed)
npm run cli -- status

# Environment, database, RPC reachability and projection-lag preflight
npm run cli -- doctor

# Current due mandates and their last indexed funding status
npm run cli -- due

# On a running API, inspect keeper history (present when the keeper is enabled)
curl -fsS http://localhost:8080/api/keeper | jq .

# Indexer/RPC state; `keeper.lastSuccessfulRunAt` is the keeper's liveness
# when the keeper runs in the same process as the API (see "Keeper stall").
curl -fsS http://localhost:8080/health | jq .
curl -fsS http://localhost:8080/ready | jq .
```

`/metrics` is available only when `METRICS_ENABLED=true`. The keeper-related
metrics are process-local counters/gauges, not durable history:

| Metric | What to check |
|---|---|
| `payflow_keeper_passes_total` | Whether passes are running |
| `payflow_charges_settled_total` | Whether charges are completing |
| `payflow_charges_failed_total` | Whether attempts are failing |
| `payflow_keeper_in_flight` | Transactions currently awaiting completion |

## Liveness probe

The `/healthz` endpoint answers `200 OK` while the keeper loop is running
and `503` if the loop has not completed a tick within `KEEPER_LIVENESS_TIMEOUT`
seconds (default 120). This allows orchestrators (Kubernetes, Fly.io) to detect
when the keeper has stalled.

```bash
# The /healthz endpoint
curl -fsS http://localhost:8080/healthz
```

Set `KEEPER_LIVENESS_TIMEOUT` to adjust the stall detection threshold.

| Variable | Default | Description |
|---|---|---|
| `KEEPER_LIVENESS_TIMEOUT` | `120` | Seconds without a completed keeper pass before `/healthz` reports
the keeper as stalled. |

`/metrics` is available only when `METRICS_ENABLED=true`. The keeper-related
metrics are process-local counters/gauges, not durable history:

| Metric | What to check |
|---|---|
| `payflow_keeper_passes_total` | Whether passes are running |
| `payflow_charges_settled_total` | Whether charges are completing |
| `payflow_charges_failed_total` | Whether attempts are failing |
| `payflow_keeper_in_flight` | Transactions currently awaiting completion |

For Compose deployments, inspect the combined service logs:

```bash
docker compose logs --tail=200 api
```

Look for `keeper enabled`, `keeper pass`, `keeper pass failed`, `charge skipped`,
`charge failed`, RPC errors and the public `mandateId`/transaction hash. On the
repository's scheduled testnet runner, inspect the `Keeper` workflow run and
its `Index` and `Settle due mandates` steps in GitHub Actions. Never copy
authorization headers, environment dumps, or secret key material into logs or
incident reports.

### Keeper stall

A stall is a keeper that has stopped completing passes (a hung or dead
process, a wedged RPC call, a scheduler that no longer fires), as opposed to a
keeper that runs and fails charges, which the sections below cover. Tell them
apart first.

**Identify the stall**

The keeper has no dedicated lag metric. Its liveness is the time since the
last completed pass, and its lag is how long due mandates have been waiting.

1. Liveness probe. When the keeper runs in the API process
   (`KEEPER_ENABLED=true`), `GET /health` reports
   `keeper.lastSuccessfulRunAt`, the unix-second time of the last completed
   pass; `GET /api/keeper` reports the same value next to the last 20 passes.
   The keeper is stalled when that timestamp is older than a few multiples of
   `KEEPER_INTERVAL_MS` (60 seconds by default), or stays `null` after
   startup. `keeper` is `null` in `/health` when this process does not run
   the keeper, and `/api/keeper` is a 404 when `KEEPER_ENABLED=false`: use the
   metrics or the scheduler's own run history instead. A dry run
   (`KEEPER_DRY_RUN=true`) records no pass and does not move this value.
2. Pass counter. With `METRICS_ENABLED=true`, `payflow_keeper_passes_total`
   grows by one for every completed pass, including a pass with nothing due.
   A flat counter for several intervals means no pass is completing:

   ```bash
   curl -fsS http://localhost:8080/metrics | grep -E '^payflow_(keeper_passes_total|keeper_in_flight|charges_settled_total)'
   ```

   Sample it twice, a few intervals apart. A `payflow_keeper_in_flight` that
   stays above zero (at `KEEPER_CONCURRENCY` when it is at the cap) while the
   counter is flat means a pass is hung on an RPC call or a transaction that
   never confirms. Counters reset when the process restarts, so a compare
   across a restart is meaningless.
3. Logs. A healthy keeper logs `keeper pass` (with `settled` and `attempted`)
   after any pass that attempted a charge, and `keeper pass settling due
   mandates` when it starts submitting. `keeper pass` is not logged for a pass
   with nothing due, so its absence alone is not a stall. `keeper pass failed`
   (an error log) means passes run and crash; that is a failure, not a stall.
4. Lag. Run `npm run cli -- due`. Mandates that stay due for much longer than
   `KEEPER_INTERVAL_MS`, with funded vaults, while the pass counter is flat,
   are the stall's cost. Check `payflow_indexer_lag` or
   `indexer.lag` in `/health` too: an indexer that is behind makes the keeper
   work from an old projection, which looks like missed mandates but is not a
   stall of the keeper.

**Restart without double-charging**

The keeper submits only mandates that the local projection shows as due and
that it has claimed in `keeper_claims`; a claim is held while a charge is in
flight and for `KEEPER_CLAIM_TTL_S` (300 seconds) after a settlement, while
the indexer catches up. The risk on restart is therefore a charge that was
submitted before the stall and has not yet reached the projection.

1. Do not start a second keeper next to the stalled one. Confirm which
   process or scheduled run owns the keeper, and stop it through the platform
   first: `SIGTERM` stops new work and waits for in-flight settlements until
   `SHUTDOWN_TIMEOUT_MS`. Watch for `keeper stopping: in-flight settlements
   will finish, no new ones start` and for a shutdown timeout before using a
   hard kill.
2. Before restarting, record what may be in flight: the mandate ids and
   transaction hashes from the last log lines and from
   `GET /api/mandates/<id>/attempts`. Look up any hash that has no outcome on
   chain (an approved Stellar explorer or RPC `getTransaction`). A transaction
   that is still pending or already succeeded must not be re-submitted.
3. Make sure the indexer is current (`indexer.lag` in `/health` is small,
   `payflow_indexer_lag` is not growing). A charge that settled on chain but
   is not yet indexed still looks due; with a stale projection a restart can
   offer it again once its claim has expired.
4. Restart through the normal process (or let the scheduler fire). Do not
   delete `keeper_claims` or `charge_attempts` rows and do not rebuild the
   projection: the claims and the persisted backoff are what keep the new
   process from repeating work. A mandate that was backing off stays backed
   off after restart, and its claim lapses on its own.
5. Do not use `npm run cli -- charge <id> --yes` or `POST /admin/keeper/run`
   to catch up until the passes are confirmed healthy; both submit live
   transactions. If a manual `POST /admin/keeper/run` is needed, use
   `GET /admin/keeper/dry-run` first to see what it would charge.

**Verify no mandates were missed**

1. `/health` shows a fresh `keeper.lastSuccessfulRunAt`, `GET /api/keeper`
   lists new passes, and `payflow_keeper_passes_total` is growing again.
2. `npm run cli -- due` (or `GET /api/due`) shrinks to nothing that is funded
   once the indexer catches up. A mandate that stays due is either
   underfunded (`funded: false`; logged as `keeper skipped a mandate the vault
   cannot cover`), backing off after a failure
   (`GET /admin/keeper/backoff`), or still under a claim.
3. For each mandate that was due during the stall, check
   `GET /api/mandates/<id>/attempts` and `GET /api/mandates/<id>`: a
   `settled` attempt, an advanced `next_charge` and a higher `charges_made`
   mean it was charged exactly once. Compare `charges_made` with the count of
   charges listed for that mandate to catch a repeat.
4. `GET /admin/past-due` (admin credentials) lists mandates the indexer has
   marked past due; each should clear after its next successful charge.
5. Charges missed during the stall are not lost: a mandate stays due until it
   is settled, so the next healthy passes pick it up in due order. Confirm
   with step 2 that the due set is draining, and escalate as described below
   if it does not.

## Diagnose the failure

1. **Configuration and network.** Confirm the intended `STELLAR_NETWORK`,
   `NETWORK_PASSPHRASE`, subscription contract ID and `SOROBAN_RPC_URL` are
   configured for the keeper's default network. In a multi-network service,
   the keeper settles only the default network. `doctor` checks the
   configuration, database and RPC. `/health` reports the active RPC endpoint
   when one is available.
2. **Signing account and fees.** `KEEPER_ENABLED=true` requires
   `KEEPER_SECRET`. Confirm the configured account is funded with enough XLM
   for fees using an approved Stellar account/balance tool. Only public keys
   may be shared for diagnosis; never reveal or paste `KEEPER_SECRET`,
   `KEEPER_SECRET_NEXT`, or channel secrets. The keeper needs fee funds, not
   user funds.
3. **Mandate and vault.** Run `npm run cli -- mandate <id>` and
   `npm run cli -- due`. The projected funding flag may lag the chain; the
   keeper reads the vault before settlement. An underfunded vault is skipped,
   not repaired by restarting the keeper.
4. **Attempt and retry state.** Read
   `GET /api/mandates/<id>/attempts` for the recent recorded outcomes. With
   admin credentials, `GET /admin/keeper/backoff` shows failures and the next
   retry time; `GET /admin/past-due` lists past-due mandates. These routes are
   absent unless the corresponding admin/keeper capabilities are configured.
   The initial failure backoff is one minute, doubles per failure, and caps at
   six hours. Success clears the backoff. Charge attempts are retained for 90
   days by default.
5. **RPC or transaction errors.** Check RPC availability and configured
   endpoint/network alignment before changing keys or retrying. Simulation
   errors often identify contract, authorization, sequence or resource issues;
   submission results may identify fee congestion or a stale sequence. The
   keeper retries a stale sequence a bounded number of times and retries
   congestion once with a higher fee up to `KEEPER_MAX_FEE`. Do not raise the
   fee cap or rotate keys without confirming the actual failure and approved
   operating limits.
6. **A stuck claim or in-flight transaction.** Claims prevent two keeper
   instances from settling the same due charge. A claim expires after
   `KEEPER_CLAIM_TTL_S` (300 seconds by default); a process crash can therefore
   delay another attempt until expiry. Do not delete `keeper_claims` rows or
   manually clear retry state. Wait for the in-flight RPC operation or claim
   to expire, then verify the on-chain state and recorded attempt before
   retrying.

## Safe recovery

1. Check that the mandate is still due, inspect its attempts/backoff, and
   confirm no other scheduled or long-running keeper is working on the same
   database. The database claim protects shared-store workers, but do not
   start overlapping jobs against independent projections.
2. Fix the cause first: restore RPC connectivity, correct the network/contract
   configuration, replenish the fee account through the approved funding
   process, or resolve vault underfunding with the account owner.
3. If the keeper process is unhealthy, use the deployment platform's normal
   graceful restart/redeploy procedure. `SIGTERM`/`SIGINT` stop the keeper from
   taking new mandates and allow in-flight settlements to finish until
   `SHUTDOWN_TIMEOUT_MS`; check logs for shutdown timeout before forcing a
   kill. Do not delete or rebuild the projection to recover a keeper.
4. Let the normal schedule retry after its persisted backoff, or—only after
   checking the due set and ensuring no overlapping pass—use the authenticated
   `POST /admin/keeper/run` operator endpoint or the configured one-shot
   `npm run keeper` process. Both can submit live transactions. Do not use
   `npm run cli -- charge <id> --yes` as a generic retry; that command directly
   submits a charge and bypasses the normal scheduled queue/backoff flow.
5. Do not reset the database, remove claims, or manually replay settlements.
   The contract/indexer flow is idempotent for projection replay, but that is
   not permission to submit duplicate transactions. Check the transaction
   hash/on-chain result and whether the indexer has applied the event before
   any manual action. `keeper_claims` protects workers sharing a database;
   independently provisioned databases do not share that protection.

## Verify recovery and escalate

Confirm that the keeper logs a completed pass, in-flight work returns to zero,
pass history advances, and success/failure counters behave as expected.
Re-check `npm run cli -- due` and the affected mandate's attempt history; a
settled charge should disappear from the due set after the indexer catches up.
For recurring deployments, confirm the next scheduled run also succeeds.

If recovery fails, escalate through the on-call/maintainer process with:

- deployment, version, network and public contract/account identifiers;
- UTC incident window, keeper process/job run ID, and sanitized relevant logs;
- `doctor` output, health/RPC state, due/backoff state and affected mandate IDs;
- attempt error codes and transaction hashes, plus whether each transaction is
  present on-chain.

Do not include secret seeds, admin tokens, bearer headers, `.env` files, or
unredacted credentials. Avoid manual production settlement until the
maintainer/on-call owner has confirmed the on-chain state and retry plan.
