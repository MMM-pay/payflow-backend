/**
 * Run a single settlement pass on the default network and exit.
 *
 * SIGTERM/SIGINT mid-pass stop it gracefully (#255): no new mandate is picked
 * up, in-flight charges finish and are recorded, and the database is closed
 * only after that — or after `SHUTDOWN_TIMEOUT_MS`, whichever comes first.
 */
import { loadConfig, loadDotEnv, networkConfigs } from "../config.ts";
import { openStorage } from "../lib/store/index.ts";
import { makeRpc } from "../lib/stellar.ts";
import { Keeper, settleOnce } from "../keeper.ts";
import { logger, maskAccount } from "../lib/logger.ts";

loadDotEnv();
const config = loadConfig();
const network = networkConfigs(config)[0]!;
const db = await openStorage(network);
const keeper = new Keeper(db, makeRpc(network), config);

const dryRun =
  process.argv.includes("--dry-run") || config.DRY_RUN || config.KEEPER_DRY_RUN;

if (dryRun) {
  try {
    const now = Math.floor(Date.now() / 1000);
    // The operator report covers every due mandate, not just this pass's cap.
    const due = await keeper.findDue(now, Number.MAX_SAFE_INTEGER);
    const estimatedFee = due.length > 0
      ? (await keeper.estimateInclusionFee()).toString()
      : null;
    for (const mandate of due) {
      logger.info(
        {
          event: "keeper_dry_run_mandate",
          network: network.name,
          mandate_id: mandate.id,
          subscriber: maskAccount(mandate.subscriber),
          merchant: maskAccount(mandate.merchant),
          plan_id: mandate.plan_id,
          amount: mandate.amount,
          next_charge: mandate.next_charge,
          estimated_fee_stroops: estimatedFee,
        },
        "due mandate (dry run; not submitted)",
      );
    }
    logger.info(
      {
        event: "keeper_dry_run_complete",
        network: network.name,
        due: due.length,
        estimated_fee_stroops: estimatedFee,
      },
      "keeper dry run complete; no transactions submitted",
    );
  } catch (err) {
    logger.error({ err }, "keeper dry run failed");
    process.exitCode = 1;
  }
  await db.close();
} else {
  const outcome = await settleOnce(keeper, { timeoutMs: config.SHUTDOWN_TIMEOUT_MS });
  if (outcome.error !== undefined) {
    logger.error({ err: outcome.error }, "settlement pass failed");
    process.exitCode = 1;
  } else if (outcome.timedOut) {
    // In-flight charges are abandoned, not lost: their claims lapse after
    // KEEPER_CLAIM_TTL_S and the indexer records whatever landed on chain.
    process.exitCode = 1;
  } else {
    logger.info(
      { results: outcome.results, ...(outcome.signal ? { stoppedBy: outcome.signal } : {}) },
      outcome.signal ? "settlement pass stopped early; in-flight charges finished" : "settlement pass complete",
    );
  }
  if (outcome.timedOut) {
    // A stuck RPC call may still hold the event loop open; leave without it.
    process.exit();
  }
  await db.close();
}
