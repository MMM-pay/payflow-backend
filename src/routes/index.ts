import { Router } from "express";
import type { EventEmitter } from "node:events";
import type { DatabaseSync } from "node:sqlite";
import type { TokenMetadataService } from "../lib/tokens.ts";
import type { Storage } from "../lib/store/types.ts";
import { asStorage } from "../lib/store/index.ts";
import { auditWrites } from "../lib/audit.ts";
import type { WebhookDispatcher } from "../lib/webhooks.ts";
import { authRouter, type Sep10Auth } from "./auth.ts";
import { mandatesRouter } from "./mandates.ts";
import { rawEventsRouter } from "./events.ts";
import { deadLettersRouter } from "./dead-letters.ts";
import {
  defaultMerchantSummaryCache,
  merchantsRouter,
  MerchantSummaryCache,
} from "./merchants.ts";
import { plansRouter } from "./plans.ts";
import { protocolRouter } from "./protocol.ts";
import { statsRouter } from "./stats.ts";
import { subscribersRouter } from "./subscribers.ts";
import { tokensRouter } from "./tokens.ts";
import { streamRouter } from "./stream.ts";
import { vaultRouter } from "./vault.ts";
import { webhookEventsRouter, webhooksRouter } from "./webhooks.ts";
import { notificationPreferencesRouter } from "./notification-preferences.ts";
import { keysRouter } from "./keys.ts";
import { monthlyReportsRouter } from "./monthly-reports.ts";
import { batchCancelJobsRouter } from "./batch-cancel-jobs.ts";
import { BatchCancelJobs } from "../lib/batch-cancel-jobs.ts";
import type { RpcLike } from "../lib/stellar.ts";

export { defaultMerchantSummaryCache, MerchantSummaryCache };

export interface NetworkRoutes {
  name: string;
  db: Storage | DatabaseSync;
  summaryCache?: MerchantSummaryCache | undefined;
  defaultToken?: string | undefined;
  /** Resolves this network's token contract ids to symbol/name/decimals. */
  tokens: TokenMetadataService;
  events?: EventEmitter | undefined;
  /** Delivers charge events to registered webhooks. */
  webhooks?: WebhookDispatcher | undefined;
  /** SEP-10 sign-in; merchant-only routes accept its JWTs. */
  auth?: Sep10Auth | undefined;
  /** RPC client for merchant-signed cancellation transactions. */
  transactionRpc?: RpcLike | undefined;
  subscriptionId?: string | undefined;
  networkPassphrase?: string | undefined;
}

/**
 * Mount every network's routes. The first entry is the default network: it
 * serves the unprefixed paths, so existing clients are unaffected, and it also
 * answers under its own name. Every other network is reached only through
 * `/api/<name>/...`.
 */
export function buildApiRouter(networks: NetworkRoutes[]): Router {
  const defaultNetwork = networks[0];
  if (!defaultNetwork) {
    throw new Error("at least one network is required");
  }
  const router = Router();
  const jobsByNetwork = new Map<NetworkRoutes, BatchCancelJobs>();
  for (const network of networks) {
    const jobs =
      network.transactionRpc && network.subscriptionId && network.networkPassphrase
        ? new BatchCancelJobs(
            asStorage(network.db),
            network.transactionRpc,
            network.subscriptionId,
            network.networkPassphrase,
          )
        : undefined;
    if (jobs) jobsByNetwork.set(network, jobs);
    jobs?.resumePending();
    router.use(
      `/${network.name}`,
      buildRoutes(
        asStorage(network.db),
        network.tokens,
        network.summaryCache,
        network.defaultToken,
        network.events,
        network.webhooks,
        network.auth,
        jobs,
      ),
    );
  }
  router.use(
    buildRoutes(
      asStorage(defaultNetwork.db),
      defaultNetwork.tokens,
      defaultNetwork.summaryCache,
      defaultNetwork.defaultToken,
      defaultNetwork.events,
      defaultNetwork.webhooks,
      defaultNetwork.auth,
      jobsByNetwork.get(defaultNetwork),
    ),
  );
  return router;
}

/**
 * One router per resource: `plans.ts`, `mandates.ts`, `merchants.ts`,
 * `subscribers.ts`, `stats.ts` and `tokens.ts`, with shared query helpers in
 * `helpers.ts` and response shapes in `types.ts`. This file only composes
 * them, so route ownership is obvious from a path prefix and two features
 * rarely touch the same file.
 *
 * The response types are the backend's single source of truth for the API:
 * handlers annotate their bodies with them and the typed client
 * (`src/client/index.ts`) re-exports them, so types are shared, not copied.
 *
 * `tokens` resolves a token contract id to its symbol/decimals (see
 * `lib/tokens.ts`); the plan and mandate routers join those fields onto their
 * amounts and `tokensRouter` serves them directly.
 */
export function buildRoutes(
  db: Storage,
  tokens: TokenMetadataService,
  summaryCache: MerchantSummaryCache = defaultMerchantSummaryCache,
  defaultToken?: string,
  events?: EventEmitter,
  webhooks?: WebhookDispatcher,
  auth?: Sep10Auth,
  jobs?: BatchCancelJobs,
): Router {
  const r = Router();
  r.use(auditWrites(db));
  r.use((_req, res, next) => {
    res.setHeader("Cache-Control", "public, max-age=5");
    next();
  });
  r.use(rawEventsRouter(db));
  r.use(deadLettersRouter(db));
  r.use(plansRouter(db, tokens));
  r.use(protocolRouter(db));
  r.use(mandatesRouter(db, tokens));
  r.use(merchantsRouter(db, summaryCache, defaultToken));
  r.use(notificationPreferencesRouter(db, auth));
  r.use(subscribersRouter(db, tokens, auth));
  r.use(statsRouter(db));
  r.use(tokensRouter(db, tokens));
  r.use(keysRouter(db, auth));
  if (webhooks) r.use(monthlyReportsRouter(db, webhooks, auth, defaultToken));
  if (jobs) r.use(batchCancelJobsRouter(db, jobs, auth));
  if (events) r.use(streamRouter(events, db));
  if (auth) r.use(authRouter(auth));
  r.use(webhookEventsRouter());
  if (webhooks) r.use(webhooksRouter(db, webhooks, auth));
  r.use(vaultRouter(db));
  return r;
}

export * from "./types.ts";
