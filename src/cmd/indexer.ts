/** Index every configured network until caught up, then exit. For cron and backfills. */
import { loadConfig, loadDotEnv, networkConfigs } from "../config.ts";
import { openStorage } from "../lib/store/index.ts";
import { makeRpc } from "../lib/stellar.ts";
import { Indexer } from "../indexer.ts";
import { logger } from "../lib/logger.ts";

loadDotEnv();
const config = loadConfig();
let failed = false;

for (const network of networkConfigs(config)) {
  const db = await openStorage(network);
  const indexer = new Indexer(db, makeRpc(network), network);
  try {
    const events = await indexer.catchUp();
    logger.info({ network: network.name, events }, "backfill complete");
  } catch (err) {
    failed = true;
    logger.error({ err, network: network.name }, "backfill failed");
  } finally {
    await db.close();
  }
}

if (failed) process.exitCode = 1;
