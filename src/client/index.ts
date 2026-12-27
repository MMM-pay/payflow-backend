/**
 * Typed API client for the Payflow backend.
 *
 * Response types are re-exported from `src/routes/types.ts` — the same
 * declarations the route handlers annotate their bodies with — so the
 * frontend and any other consumer depend on these instead of re-declaring
 * them by hand. Import it from the built package:
 *
 * ```ts
 * import { PayflowClient } from "payflow-backend/client";
 * const api = new PayflowClient("http://localhost:8080");
 * const { plans } = await api.plans({ merchant });
 * ```
 */
import type {
  BatchMandatesResponse,
  BatchPlansResponse,
  AuthTokenResponse,
  ChargeAttemptPage,
  ChargePage,
  DeadLetterPage,
  ChurnBucketSize,
  DailyActiveSubscribers,
  DuePage,
  ForecastResponse,
  HealthResponse,
  KeeperHistoryResponse,
  MandatePage,
  MandateRow,
  MerchantAnalyticsResponse,
  MerchantChurnResponse,
  MerchantNotificationPreferences,
  MerchantRevenueResponse,
  MerchantSubscribersResponse,
  MerchantSummary,
  NotificationEvent,
  PlanPage,
  PlanFunnelResponse,
  PlanRow,
  PlanStatsResponse,
  ProtocolResponse,
  StatsResponse,
  SubscriberDashboard,
  SubscriberErasure,
  SubscriberSummary,
  SubscriberUpcomingCharge,
  TokenMetadata,
  TokenPage,
  UpcomingChargesResponse,
  WebhookEventsResponse,
  VaultBalancePage,
  VaultEventPage,
  VolumeGranularity,
  VolumePoint,
  WebhookDeliveriesResponse,
  WebhookListResponse,
  WebhookRegistration,
  WebhookRotation,
  WebhookTestResult,
} from "../routes/types.ts";

// Types shared with the backend, not copied: one declaration in
// src/routes/types.ts serves the handlers, this client and every consumer.
export type {
  ApiErrorResponse,
  BatchMandateError,
  BatchMandatesResponse,
  BatchPlanError,
  BatchPlansResponse,
  AuthTokenResponse,
  ApiKeyCreateResponse,
  ApiKeyListResponse,
  ChargeAttemptPage,
  ChargeAttemptRow,
  ChargeHistoryRow,
  ChargePage,
  ChargeRow,
  ChurnBucket,
  DeadLetterPage,
  ChurnBucketSize,
  DailyActiveSubscribers,
  DueMandateRow,
  DuePage,
  ForecastResponse,
  HealthResponse,
  HealthStatus,
  KeeperHistoryResponse,
  KeeperPassSummary,
  MandatePage,
  MandateRow,
  MerchantApiKey,
  MerchantAnalyticsResponse,
  MerchantChurnResponse,
  MerchantNotificationPreferences,
  MerchantRevenueResponse,
  MerchantSubscriber,
  MerchantSubscribersResponse,
  MerchantSummary,
  NextCharge,
  NotificationEvent,
  PlanPage,
  PlanFunnelResponse,
  PlanRow,
  PlanStatsResponse,
  ProtocolFeeChange,
  ProtocolResponse,
  RevenueBucket,
  RevenueBucketSize,
  StatsResponse,
  SubscriberDashboard,
  SubscriberErasure,
  SubscriberSummary,
  TimestampField,
  TokenChargeTotal,
  TokenFields,
  KnownToken,
  TokenMetadata,
  TokenPage,
  TokenRevenue,
  UpcomingCharge,
  SubscriberUpcomingCharge,
  UpcomingChargesResponse,
  WebhookEventsResponse,
  V2Response,
  VaultBalance,
  VaultBalancePage,
  VaultEventPage,
  VaultEventRow,
  VolumeGranularity,
  VolumePoint,
  WebhookDeliveriesResponse,
  WebhookListResponse,
  WebhookRegistration,
  WebhookRotation,
  WebhookTestResult,
} from "../routes/types.ts";

/**
 * The canonical, versioned API root. The service also answers the same routes
 * under `/api`, but a client built against this version names the version it
 * expects so a later breaking change cannot silently reach it.
 */
const API_PATH = "/api/v1";

export interface PlansQuery {
  merchant?: string;
  /** Case-insensitive substring match on the plan name. */
  q?: string;
  /** Case-insensitive name-prefix match for discovery search (#225). */
  name_prefix?: string;
  /** Only plans with this active status: `true` for open plans, `false` for deactivated ones. */
  active?: boolean;
  /** Only plans for this token: `native` or a contract address. */
  token?: string;
  /** Opaque cursor from a previous page; fetch the page after it. */
  cursor?: string;
  limit?: number;
  /** Rank plans by their maintained active subscriber count. */
  sort?: "subscribers";
}

export interface MandatesQuery {
  /** Batch lookup; at most 100 ids, serialised as `1,2,3`. */
  ids?: number[];
  subscriber?: string;
  merchant?: string;
  status?: string;
  /** Opaque cursor from a previous page; fetch the page after it. */
  cursor?: string;
  limit?: number;
}

export interface PageQuery {
  limit?: number;
}

export interface TokensQuery extends PageQuery {
  /** Opaque cursor from a previous page; fetch the page after it. */
  cursor?: string;
}

export interface PlanFunnelQuery {
  /** Inclusive start of the window in Unix seconds. */
  from?: number;
  /** Exclusive end of the window in Unix seconds. */
  to?: number;
}

export interface ChargesQuery extends PageQuery {
  /** Opaque cursor from a previous page; fetch the page after it. */
  cursor?: string;
  /** Start of the range, inclusive: unix seconds or an ISO 8601 date. */
  from?: number | string;
  /** End of the range, inclusive: unix seconds or an ISO 8601 date. */
  to?: number | string;
}

export interface NotificationPreferencesProof {
  /** Unix seconds, within ten minutes of the API's clock. */
  timestamp: number;
  /** Base64 ed25519 signature of the endpoint's documented message. */
  signature: string;
}

export interface PayflowClientOptions {
  /** Base URL of the API, e.g. `https://payflow-backend.onrender.com`. */
  baseUrl: string;
  /** Override fetch for testing; defaults to the global implementation. */
  fetch?: typeof globalThis.fetch;
}

/** The rate-limit window reported by a response's standard headers. */
export interface RateLimitInfo {
  /** Requests left in this window, or null when the header is absent. */
  remaining: number | null;
  /** Seconds until the window resets, or null when the header is absent. */
  resetSeconds: number | null;
  /** Requests allowed per window, or null when the policy header is absent. */
  limit: number | null;
  /** Window length in seconds, or null when the policy header is absent. */
  windowSeconds: number | null;
}

/** Read a draft-8 `RateLimit` / `RateLimit-Policy` parameter from the response. */
function rateLimitOf(headers: Headers): RateLimitInfo {
  const limit = headers.get("ratelimit") ?? "";
  const policy = headers.get("ratelimit-policy") ?? "";
  const policyValue = /;\s*q=(\d+)/.exec(policy)?.[1];
  const windowValue = /;\s*w=(\d+)/.exec(policy)?.[1];
  const remainingValue = /;\s*r=(\d+)/.exec(limit)?.[1];
  const resetValue = /;\s*t=(\d+)/.exec(limit)?.[1];
  return {
    remaining: remainingValue === undefined ? null : Number(remainingValue),
    resetSeconds: resetValue === undefined ? null : Number(resetValue),
    limit: policyValue === undefined ? null : Number(policyValue),
    windowSeconds: windowValue === undefined ? null : Number(windowValue),
  };
}

/** Write methods that must carry the replay-prevention headers. */
const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** A fresh random nonce for one write request. */
function writeNonce(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/** Merge the required replay headers into a write request's headers. */
function withWriteNonce(headers?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = {};
  if (headers instanceof Headers) {
    headers.forEach((value, key) => { out[key] = value; });
  } else if (Array.isArray(headers)) {
    for (const [key, value] of headers) out[key] = value;
  } else if (headers) {
    Object.assign(out, headers);
  }
  if (out["x-payflow-nonce"] === undefined && out["X-Payflow-Nonce"] === undefined) {
    out["x-payflow-nonce"] = writeNonce();
  }
  if (out["x-payflow-timestamp"] === undefined && out["X-Payflow-Timestamp"] === undefined) {
    out["x-payflow-timestamp"] = String(Math.floor(Date.now() / 1_000));
  }
  return out;
}

/** Raised when the API answers with a non-2xx status. */
export class PayflowApiError extends Error {
  readonly status: number;
  /** Parsed JSON body when it was valid JSON, otherwise the raw text. */
  readonly body: unknown;
  /** The rate-limit window the response reported, when it carried the headers. */
  readonly rateLimit: RateLimitInfo;

  constructor(status: number, body: unknown, rateLimit?: RateLimitInfo) {
    super(`payflow api responded with status ${status}`);
    this.name = "PayflowApiError";
    this.status = status;
    this.body = body;
    this.rateLimit = rateLimit ?? {
      remaining: null,
      resetSeconds: null,
      limit: null,
      windowSeconds: null,
    };
  }
}

/** Typed wrapper over the Payflow REST API. */
export class PayflowClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof globalThis.fetch;

  constructor(options: PayflowClientOptions | string) {
    const opts = typeof options === "string" ? { baseUrl: options } : options;
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.fetchImpl = opts.fetch ?? globalThis.fetch;
  }

  private async get<T>(path: string, query?: object): Promise<T> {
    const url = new URL(this.baseUrl + path);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    return this.request<T>(url);
  }

  private async request<T>(url: URL, init?: RequestInit): Promise<T> {
    const method = (init?.method ?? "GET").toUpperCase();
    const withHeaders = WRITE_METHODS.has(method)
      ? { ...init, method, headers: withWriteNonce(init?.headers) }
      : init;
    const res = await this.fetchImpl(url.toString(), withHeaders);
    const text = await res.text();
    let body: unknown = null;
    if (text) {
      try {
        body = JSON.parse(text) as unknown;
      } catch {
        body = text;
      }
    }
    if (!res.ok) {
      throw new PayflowApiError(res.status, body, rateLimitOf(res.headers));
    }
    return body as T;
  }

  private async post<T>(path: string, payload: unknown): Promise<T> {
    const res = await this.fetchImpl(this.baseUrl + path, {
      method: "POST",
      headers: withWriteNonce({ "content-type": "application/json" }),
      body: JSON.stringify(payload),
    });
    const text = await res.text();
    let body: unknown = null;
    if (text) {
      try {
        body = JSON.parse(text) as unknown;
      } catch {
        body = text;
      }
    }
    if (!res.ok) {
      throw new PayflowApiError(res.status, body);
    }
    return body as T;
  }

  private put<T>(path: string, body: unknown): Promise<T> {
    return this.request<T>(new URL(this.baseUrl + path), {
      method: "PUT",
      headers: withWriteNonce({ "content-type": "application/json" }),
      body: JSON.stringify(body),
    });
  }

  health(): Promise<HealthResponse> {
    return this.get<HealthResponse>("/health");
  }

  plans(query: PlansQuery = {}): Promise<PlanPage> {
    return this.get<PlanPage>(`${API_PATH}/plans`, query);
  }

  plan(id: number): Promise<PlanRow> {
    return this.get<PlanRow>(`${API_PATH}/plans/${id}`);
  }

  /** Look up up to 50 plans in one request; missing ids carry a per-id error. */
  batchPlans(ids: (number | string)[]): Promise<BatchPlansResponse> {
    return this.post<BatchPlansResponse>(`${API_PATH}/plans/batch`, { ids });
  }

  /** The tokens plans are priced in, with their symbol, name and decimals. */
  tokens(query: TokensQuery = {}): Promise<TokenPage> {
    return this.get<TokenPage>(`${API_PATH}/tokens`, query);
  }

  /** One token's metadata, by contract id or `native`. */
  token(id: string): Promise<TokenMetadata> {
    return this.get<TokenMetadata>(`${API_PATH}/tokens/${encodeURIComponent(id)}`);
  }

  planStats(id: number): Promise<PlanStatsResponse> {
    return this.get<PlanStatsResponse>(`${API_PATH}/plans/${id}/stats`);
  }

  planFunnel(
    id: number,
    query: PlanFunnelQuery = {},
  ): Promise<PlanFunnelResponse> {
    return this.get<PlanFunnelResponse>(`${API_PATH}/plans/${id}/funnel`, query);
  }

  recordPlanView(id: number): Promise<void> {
    return this.request<void>(new URL(`${API_PATH}/plans/${id}/views`, this.baseUrl), {
      method: "POST",
    });
  }

  mandates(query: MandatesQuery = {}): Promise<MandatePage> {
    return this.get<MandatePage>(`${API_PATH}/mandates`, query);
  }

  /** Look up up to 50 mandates in one request; missing ids carry a per-id error. */
  batchMandates(ids: (number | string)[]): Promise<BatchMandatesResponse> {
    return this.post<BatchMandatesResponse>("/api/mandates/batch", { ids });
  }

  mandate(id: number): Promise<MandateRow> {
    return this.get<MandateRow>(`${API_PATH}/mandates/${id}`);
  }

  charges(mandateId: number, query: ChargesQuery = {}): Promise<ChargePage> {
    return this.get<ChargePage>(`${API_PATH}/mandates/${mandateId}/charges`, query);
  }

  /**
   * The keeper's attempts to charge a mandate over the last 90 days, newest
   * first: how each one ended (`settled`, `failed`, or `skipped` when the
   * vault could not cover it), its error code, transaction hash, shortfall
   * and the backoff that followed.
   */
  chargeAttempts(mandateId: number, query: PageQuery = {}): Promise<ChargeAttemptPage> {
    return this.get<ChargeAttemptPage>(`${API_PATH}/mandates/${mandateId}/attempts`, query);
  }

  due(query: PageQuery = {}): Promise<DuePage> {
    return this.get<DuePage>(`${API_PATH}/due`, query);
  }

  /** Events whose projection failed, kept in the dead-letter table for inspection. */
  deadLetters(query: PageQuery & { cursor?: string } = {}): Promise<DeadLetterPage> {
    return this.get<DeadLetterPage>(`${API_PATH}/dead-letters`, query);
  }

  merchantSummary(address: string): Promise<MerchantSummary> {
    return this.get<MerchantSummary>(`${API_PATH}/merchants/${encodeURIComponent(address)}/summary`);
  }

  merchantAnalytics(address: string): Promise<MerchantAnalyticsResponse> {
    return this.get<MerchantAnalyticsResponse>(
      `${API_PATH}/merchants/${encodeURIComponent(address)}/analytics`,
    );
  }

  /** Read notification preferences using the merchant's signed GET proof. */
  merchantNotificationPreferences(
    address: string,
    proof: NotificationPreferencesProof,
  ): Promise<MerchantNotificationPreferences> {
    return this.get<MerchantNotificationPreferences>(
      `${API_PATH}/merchants/${encodeURIComponent(address)}/notification-preferences`,
      proof,
    );
  }

  /**
   * Replace the webhook event types enabled for this merchant. Sign
   * `payflow-notification-preferences:set:v1:<merchant>:<sorted events>:<timestamp>`.
   */
  setMerchantNotificationPreferences(
    address: string,
    events: NotificationEvent[],
    proof: NotificationPreferencesProof,
  ): Promise<MerchantNotificationPreferences> {
    return this.put<MerchantNotificationPreferences>(
      `${API_PATH}/merchants/${encodeURIComponent(address)}/notification-preferences`,
      { events, ...proof },
    );
  }

  merchantForecast(address: string, days?: number): Promise<ForecastResponse> {
    return this.get<ForecastResponse>(
      `${API_PATH}/merchants/${encodeURIComponent(address)}/forecast`,
      days !== undefined ? { days } : undefined,
    );
  }

  merchantSubscribers(address: string, query: PageQuery = {}): Promise<MerchantSubscribersResponse> {
    return this.get<MerchantSubscribersResponse>(
      `${API_PATH}/merchants/${encodeURIComponent(address)}/subscribers`,
      query,
    );
  }

  /** The merchant's churn report: starts and departures per time bucket. */
  merchantChurn(
    address: string,
    query: { bucket?: ChurnBucketSize; limit?: number; days?: number } = {},
  ): Promise<MerchantChurnResponse> {
    return this.get<MerchantChurnResponse>(
      `${API_PATH}/merchants/${encodeURIComponent(address)}/churn`,
      query,
    );
  }

  /**
   * Distinct subscribers with an active mandate on each UTC day, oldest first.
   *
   * `from` and `to` are unix seconds or ISO 8601 dates, at most 90 days apart;
   * without them the report covers the last 30 days.
   */
  merchantDailyActiveSubscribers(
    address: string,
    query: { from?: number | string; to?: number | string } = {},
  ): Promise<DailyActiveSubscribers[]> {
    return this.get<DailyActiveSubscribers[]>(
      `${API_PATH}/merchants/${encodeURIComponent(address)}/dau`,
      query,
    );
  }

  /**
   * The merchant's revenue over time: gross, fee and net per time bucket.
   *
   * `from` and `to` bound the range in unix seconds; without them the
   * report covers the merchant's whole history.
   */
  merchantRevenue(
    address: string,
    query: { bucket?: ChurnBucketSize; from?: number; to?: number; limit?: number } = {},
  ): Promise<MerchantRevenueResponse> {
    return this.get<MerchantRevenueResponse>(
      `${API_PATH}/merchants/${encodeURIComponent(address)}/revenue`,
      query,
    );
  }

  /**
   * How much of each token the merchant billed over time: one `{ date, token,
   * volume }` point per bucket and token that holds a charge, oldest first.
   */
  merchantVolume(
    address: string,
    query: {
      token?: string;
      from?: number;
      to?: number;
      granularity?: VolumeGranularity;
      limit?: number;
    } = {},
  ): Promise<VolumePoint[]> {
    return this.get<VolumePoint[]>(
      `${API_PATH}/merchants/${encodeURIComponent(address)}/volume`,
      query,
    );
  }

  subscriberSummary(address: string): Promise<SubscriberSummary> {
    return this.get<SubscriberSummary>(`${API_PATH}/subscribers/${encodeURIComponent(address)}/summary`);
  }

  /**
   * A wallet home screen in one call: the subscriber's active mandates, the
   * next charge of each, and the last indexed vault balances.
   */
  subscriberDashboard(address: string): Promise<SubscriberDashboard> {
    return this.get<SubscriberDashboard>(
      `${API_PATH}/subscribers/${encodeURIComponent(address)}/dashboard`,
    );
  }

  /**
   * The charges this subscriber will be billed over the next `days`, merged
   * across every active mandate and ordered by when each one falls due.
   *
   * A mandate already due is projected at `now` (the keeper settles it on its
   * next pass), then every `period`; `days` defaults to 30 and is capped at
   * 365. `truncated` marks output clipped by the per-mandate cap.
   */
  subscriberUpcoming(address: string, days?: number): Promise<UpcomingChargesResponse> {
    return this.get<UpcomingChargesResponse>(
      `${API_PATH}/subscribers/${encodeURIComponent(address)}/upcoming`,
      days !== undefined ? { days } : undefined,
    );
  }

  /** The subscriber's next three charges across all active mandates, soonest first. */
  subscriberUpcomingCharges(address: string): Promise<SubscriberUpcomingCharge[]> {
    return this.get<SubscriberUpcomingCharge[]>(
      `${API_PATH}/subscribers/${encodeURIComponent(address)}/upcoming-charges`,
    );
  }

  /** Every webhook event type with the JSON Schema (draft-07) of its delivery body. */
  webhookEvents(): Promise<WebhookEventsResponse> {
    return this.get<WebhookEventsResponse>(`${API_PATH}/webhooks/events`);
  }

  /**
   * Erase this subscriber's personal data from the read-side projection
   * (GDPR right-to-erasure). Requires the subscriber's SEP-10 bearer token;
   * the token's subject must equal `address`.
   */
  eraseSubscriberData(address: string, bearerToken: string): Promise<SubscriberErasure> {
    return this.request<SubscriberErasure>(
      new URL(`${API_PATH}/subscribers/${encodeURIComponent(address)}/data`, this.baseUrl),
      {
        method: "DELETE",
        headers: { authorization: `Bearer ${bearerToken}` },
      },
    );
  }

  stats(): Promise<StatsResponse> {
    return this.get<StatsResponse>(`${API_PATH}/stats`);
  }

  protocol(): Promise<ProtocolResponse> {
    return this.get<ProtocolResponse>(`${API_PATH}/protocol`);
  }

  vault(address: string): Promise<VaultBalancePage> {
    return this.get<VaultBalancePage>(`${API_PATH}/vault/${encodeURIComponent(address)}`);
  }

  vaultEvents(address: string, query: PageQuery = {}): Promise<VaultEventPage> {
    return this.get<VaultEventPage>(
      `${API_PATH}/vault/${encodeURIComponent(address)}/events`,
      query,
    );
  }

  keeper(): Promise<KeeperHistoryResponse> {
    return this.get<KeeperHistoryResponse>(`${API_PATH}/keeper`);
  }

  /** Exchange a signed SEP-10 challenge for a short-lived JWT and a refresh token. */
  auth(transaction: string): Promise<AuthTokenResponse> {
    return this.request<AuthTokenResponse>(new URL(`${API_PATH}/auth`, this.baseUrl), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ transaction }),
    });
  }

  /**
   * Rotate a refresh token: returns a new short-lived JWT and the next refresh
   * token. The consumed refresh token is revoked, so it cannot be used again.
   */
  rotateAuthToken(refreshToken: string): Promise<AuthTokenResponse> {
    return this.request<AuthTokenResponse>(new URL(`${API_PATH}/auth/rotate`, this.baseUrl), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ refresh_token: refreshToken }),
    });
  }

  /** Register a webhook: proves control of the merchant address with a signed message. */
  registerWebhook(
    merchant: string,
    url: string,
    proof: WebhookProof,
    secret?: string,
  ): Promise<WebhookRegistration> {
    return this.request<WebhookRegistration>(new URL(`${API_PATH}/webhooks`, this.baseUrl), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...proof, merchant, url, secret }),
    });
  }

  /** List a merchant's webhooks, newest first, without their secrets. */
  listWebhooks(merchant: string, proof: WebhookProof): Promise<WebhookListResponse> {
    return this.get<WebhookListResponse>(
      `${API_PATH}/webhooks`,
      { ...proof, merchant },
    );
  }

  /** Delete a merchant's webhook and drop its scheduled retries. */
  deleteWebhook(id: number, proof: WebhookProof): Promise<void> {
    return this.request<unknown>(new URL(`${API_PATH}/webhooks/${id}`, this.baseUrl), {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(proof),
    }).then(() => undefined);
  }

  /** Rotate a webhook's signing secret: returns the new secret once. */
  rotateWebhookSecret(id: number, proof: WebhookProof): Promise<WebhookRotation> {
    return this.request<WebhookRotation>(new URL(`${API_PATH}/webhooks/${id}/rotate`, this.baseUrl), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(proof),
    });
  }

  /** Send a webhook a signed `ping` through the normal delivery path. */
  testWebhook(id: number, proof: WebhookProof): Promise<WebhookTestResult> {
    return this.request<WebhookTestResult>(new URL(`${API_PATH}/webhooks/${id}/test`, this.baseUrl), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(proof),
    });
  }

  /** List a webhook's last 100 delivery attempts, newest first. */
  listWebhookDeliveries(
    id: number,
    proof: WebhookProof,
    page: WebhookDeliveryPage = {},
  ): Promise<WebhookDeliveriesResponse> {
    return this.get<WebhookDeliveriesResponse>(
      `${API_PATH}/webhooks/${id}/deliveries`,
      { ...proof, ...page },
    );
  }

  /** Immediately redeliver one of the webhook's recorded deliveries. */
  redeliverWebhookDelivery(
    id: number,
    deliveryId: number,
    proof: WebhookProof,
  ): Promise<WebhookTestResult> {
    return this.request<WebhookTestResult>(
      new URL(`${API_PATH}/webhooks/${id}/deliveries/${deliveryId}/redeliver`, this.baseUrl),
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(proof),
      },
    );
  }
}

/** Proof of control of a merchant address for webhook management endpoints. */
export interface WebhookProof {
  /** Merchant address for signed requests; may be omitted with a SEP-10 bearer token. */
  merchant?: string;
  /** Unix seconds, within ten minutes of the API's clock. */
  timestamp: number;
  /** Base64 ed25519 signature of the endpoint's documented message. */
  signature: string;
}

/** Keyset pagination for webhook delivery history. */
export interface WebhookDeliveryPage {
  /** Opaque nextCursor returned by the previous page. */
  cursor?: string;
  /** Number of attempts to return (maximum 100). */
  limit?: number;
}
