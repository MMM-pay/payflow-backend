/**
 * Shapes of every REST response, defined once and shared three ways: the
 * route handlers annotate their bodies with these (so the API cannot drift
 * from them without failing typecheck), `src/routes/index.ts` re-exports
 * them, and the typed client in `src/client/index.ts` returns them. The
 * frontend consumes them through the client instead of re-declaring types.
 *
 * Amounts are decimal strings in the token's smallest unit (stroops for
 * XLM); they are never JS numbers.
 *
 * The declarations describe v1, where most timestamps are unix integers.
 * `V2Response<T>` is the same shape as `/api/v2` returns it, with every
 * timestamp an RFC 3339 string.
 */

/** The integer timestamp fields v2 returns as RFC 3339 strings (#232). */
export type TimestampField =
  | "at"
  | "attemptedAt"
  | "closeTime"
  | "createdAt"
  | "created_at"
  | "deleted_at"
  | "failedAt"
  | "from"
  | "lastAttempt"
  | "lastSuccessfulRunAt"
  | "lastUsedAt"
  | "last_charge"
  | "nextRetryAt"
  | "next_charge"
  | "now"
  | "pausedUntil"
  | "previousSecretExpiresAt"
  | "retryAt"
  | "time"
  | "to"
  | "until"
  | "updatedAt"
  | "updated_at";

/**
 * The ones v2 may answer with `null` although v1 always has an integer: v1
 * says 0 for "never", or the value can lie beyond year 9999.
 */
export type NullableTimestampField =
  | "created_at"
  | "deleted_at"
  | "from"
  | "last_charge"
  | "next_charge"
  | "to"
  | "updated_at";

/** A v1 response type as `/api/v2` returns it: timestamps are RFC 3339 strings. */
export type V2Response<T> = T extends readonly (infer Item)[]
  ? V2Response<Item>[]
  : T extends object
    ? {
        [K in keyof T]: K extends TimestampField
          ?
              | (T[K] extends infer V ? (V extends number ? string : V) : never)
              | (K extends NullableTimestampField ? null : never)
          : V2Response<T[K]>;
      }
    : T;

/**
 * What a token contract id means. `decimals` says how to scale an amount, and
 * `symbol` is what to label it with; without them an amount of a 6-decimal
 * token is displayed as if it were stroops.
 *
 * Native XLM is reported as XLM/7 without reading the chain, because the
 * network's own asset contract returns `native` as its symbol.
 */
export interface TokenMetadata {
  /** Contract id of the token, as stored in the projection. */
  token: string;
  symbol: string;
  name: string;
  /** Digits after the decimal point; 7 for XLM's stroops. */
  decimals: number;
}

/**
 * One entry of `GET /api/tokens`. `token` is the id exactly as plans store it.
 * The metadata fields are all `null` when the contract could not be read.
 */
export interface KnownToken {
  token: string;
  symbol: string | null;
  name: string | null;
  decimals: number | null;
}

/** `GET /api/tokens`: the tokens plans are priced in, ordered by id. */
export interface TokenPage {
  tokens: KnownToken[];
  /** Opaque cursor to fetch the page after this one; null on the final page. */
  nextCursor: string | null;
}

/**
 * Token metadata joined onto a row's amounts. `null` means the token contract
 * could not be read (RPC unreachable, or the token is not an SAC); the amount
 * stays a string in the token's smallest unit either way, so a consumer must
 * not scale it when these are null.
 */
export interface TokenFields {
  tokenSymbol?: string | null;
  decimals?: number | null;
}

export interface PlanRow extends TokenFields {
  id: number;
  merchant: string;
  name: string;
  token: string;
  /** String amount, token's smallest unit. */
  amount: string;
  period: number;
  active: number;
  /** Distinct subscribers with at least one active mandate on this plan. */
  activeSubscribers: number;
  /**
   * Committed monthly recurring revenue: active mandates on this plan
   * normalised to a 30-day month. Decimal string in the token's smallest unit.
   */
  committedMrr: string;
  /** True while the plan accepts new subscribers (`active` is 1). */
  open?: boolean;
  ledger: number;
  /**
   * The merchant's self-declared display name (see {@link MerchantProfile});
   * null when the merchant has not set a profile. Not verified by anyone.
   */
  merchantName?: string | null;
  /** The plan's self-declared payout address. */
  payoutAddress?: string | null;
  /**
   * Share of the keeper's charge attempts on this plan's mandates that settled
   * over the last 30 days: settled / (settled + failed), between 0 and 1.
   * Skipped attempts (an underfunded vault) count as neither. Null when the
   * window holds no settled or failed attempt.
   */
  charge_success_rate_30d?: number | null;
}

/**
 * A merchant's profile, as the plan registry's `profile_updated` event last
 * set it. Self-declared: the contract stores the name and the URL without
 * verifying either, so they are a claim the merchant makes about itself.
 */
export interface MerchantProfile {
  merchant: string;
  /** Display name, at most 64 bytes on-chain. */
  name: string;
  /** Website or terms URL, at most 256 bytes on-chain. Not validated. */
  url: string;
  /** The ledger of the profile update the row reflects. */
  ledger: number;
}

export type NotificationEvent = "charged" | "charge.failing" | "charge.recovered" | "monthly_report";

export interface MerchantNotificationPreferences {
  merchant: string;
  events: NotificationEvent[];
  /** Unix seconds; null when the merchant has not saved preferences. */
  updatedAt: number | null;
}

export interface MandateRow extends TokenFields {
  id: number;
  subscriber: string;
  merchant: string;
  plan_id: number;
  /** String amount, token's smallest unit. */
  amount: string;
  period: number;
  next_charge: number;
  /**
   * When the next charge falls due, as an RFC 3339 string in every API
   * version. In the past when the charge is overdue. Null when no further
   * charge is due: the mandate is not `Active`, or it has used up
   * `max_charges`.
   */
  next_due_at: string | null;
  last_charge: number;
  charges_made: number;
  max_charges: number;
  fee_bps: number;
  status: string;
  ended_by: string | null;
  ledger: number;
}

export interface ChargeRow {
  tx_hash: string;
  mandate_id: number;
  subscriber: string;
  merchant: string;
  /** String amount, token's smallest unit. */
  amount: string;
  /** String protocol fee in the same unit. */
  fee: string;
  /** Token contract id (e.g. "native" or SAC id). */
  token: string;
  charges_made: number;
  next_charge: number;
  ledger: number;
  created_at: number;
}

/** A due mandate as the projection holds it; its plan names the token. */
export interface DueMandateRecord {
  id: number;
  subscriber: string;
  merchant: string;
  next_charge: number;
  amount: string;
  /** The plan the mandate was opened against; its token names the vault balance. */
  plan_id: number;
}

/** A mandate from the `/due` list: the chargeable subset of a mandate. */
export interface DueMandateRow {
  id: number;
  subscriber: string;
  merchant: string;
  next_charge: number;
  amount: string;
  /**
   * Whether the last known vault balance covers this charge.
   *
   * The balance is the one the indexer last saw, so it can be behind the
   * chain; the keeper reads the balance from the contract before it settles.
   * A subscriber the projection has never seen holds nothing, so its
   * mandates are reported as not funded.
   */
  funded: boolean;
}

/** A due mandate the last known vault balance cannot cover: one row of a merchant's unpaid report. */
export interface UnpaidMandateRow {
  id: number;
  subscriber: string;
  /** When the charge fell due, in unix seconds. */
  next_charge: number;
  /** The charge, in the token's smallest unit. */
  amount: string;
  /** The last indexed vault balance of the plan's token; "0" when none is indexed. */
  balance: string;
  /** What the balance is missing: amount − balance. */
  shortfall: string;
  /** How long the charge has been due: `now` − `next_charge`, in seconds. */
  overdue_seconds: number;
}

export interface MerchantUnpaidResponse {
  merchant: string;
  /** The instant the report was built, in unix seconds. */
  now: number;
  /** Longest overdue first; ties by mandate id. */
  unpaid: UnpaidMandateRow[];
}

/** One event whose projection threw, captured for inspection. */
export interface DeadLetterRow {
  eventId: string;
  contract: string;
  ledger: number;
  txHash: string;
  index: string;
  /** Decoded event name when the event decoded before failing; otherwise null. */
  name: string | null;
  /** Base64-encoded Soroban XDR topics, as in `/events`. */
  topics: string[];
  /** Base64-encoded Soroban XDR data value. */
  data: string;
  closeTime: number | null;
  /** The projection error message. */
  error: string;
  /** Unix seconds when the failure was recorded. */
  failedAt: number;
  /** How many times this event has been dead-lettered. */
  attempts: number;
}

export interface DeadLetterPage {
  deadLetters: DeadLetterRow[];
  /** Opaque cursor to fetch the page after this one; null on the final page. */
  nextCursor: string | null;
}

export interface PlanPage {
  plans: PlanRow[];
  /** Opaque cursor to fetch the page after this one; null on the final page. */
  nextCursor: string | null;
}

/** Per-plan statistics for comparing plans at a glance. */
export interface PlanStatsResponse {
  planId: number;
  /** Mandates with status `Active`. */
  activeMandates: number;
  /** All mandates for this plan, any status. */
  totalMandates: number;
  /** Mandates with status `Cancelled`. */
  cancellations: number;
  /** String sum of settled charge amounts, token's smallest unit. */
  totalCollected: string;
  /**
   * Committed monthly recurring revenue of this plan's active mandates,
   * normalised to a 30-day month. Decimal string in the token's smallest unit.
   */
  committedMrr: string;
  /** Settled charges across all mandates of this plan. */
  totalCharges: number;
  /** Mean settled charges per mandate (plain division; 0 when no mandates). */
  averageChargesPerMandate: number;
  /**
   * Mean lifetime value per subscriber, net of the protocol fee: what one
   * subscriber has paid the merchant through this plan. Every subscriber with
   * a mandate counts. Decimal string in the token's smallest unit, rounded
   * down; "0" when the plan has no mandates.
   */
  averageLtv: string;
  /** Median lifetime value per subscriber, same units; the floored mean of the middle two when even. */
  medianLtv: string;
}

export interface PlanFunnelResponse {
  views: number;
  subscribes: number;
  /** Subscriptions divided by views; zero when no views were recorded. */
  conversion_rate: number;
}

/** One keeper attempt to charge a mandate. */
export interface ChargeAttemptRow {
  id: number;
  mandateId: number;
  /** When the keeper made the attempt, in unix seconds. */
  attemptedAt: number;
  /** `skipped`: the vault could not cover the charge, so nothing was submitted. */
  result: "settled" | "failed" | "skipped";
  /** Why it did not settle: an RPC status, a transaction result code or a host error. */
  errorCode: string | null;
  txHash: string | null;
  /** For a `skipped` attempt: what the vault was missing, token's smallest unit. */
  shortfall?: string;
  /**
   * The failure streak after this attempt: consecutive failures that are the
   * mandate's own. Network, sequence-number and keeper-signer failures leave
   * it unchanged (#248). 0 once a charge settles.
   */
  failures: number;
  /** When the keeper tries again, in unix seconds; null after a settlement. */
  retryAt: number | null;
}

export interface ChargeAttemptPage {
  /** Newest first. */
  attempts: ChargeAttemptRow[];
  /** Opaque cursor to fetch the page after this one; null on the final page. */
  nextCursor: string | null;
}

export interface MandatePage {
  mandates: MandateRow[];
  /** Opaque cursor to fetch the page after this one; null on the final page. */
  nextCursor: string | null;
}

/** A per-id error in a batch plan lookup. */
export interface BatchPlanError {
  /** Stable error code; `plan_not_found` when no plan has that id. */
  code: string;
  message: string;
}

/**
 * `POST /api/plans/batch`: the plans that exist, keyed by decimal id, plus an
 * error object per id that does not. Deactivated plans are included with
 * `open: false`, as in `GET /api/plans`.
 */
export interface BatchPlansResponse {
  plans: Record<string, PlanRow>;
  errors: Record<string, BatchPlanError>;
}

/** A per-id error in a batch mandate lookup. */
export interface BatchMandateError {
  /** Stable error code; `mandate_not_found` when no mandate has that id. */
  code: string;
  message: string;
}

/**
 * `POST /api/mandates/batch`: a map of id -> mandate object for the ids that
 * exist, plus an error object per id that does not. Keys are the decimal id
 * strings.
 */
export interface BatchMandatesResponse {
  mandates: Record<string, MandateRow>;
  errors: Record<string, BatchMandateError>;
}

export interface ChargeHistoryRow extends ChargeRow {
  /** What the subscriber paid: `amount + fee`, token's smallest unit. */
  gross_amount: string;
  /** What the merchant kept: the charge `amount`, token's smallest unit. */
  net_amount: string;
}

export interface ChargePage {
  charges: ChargeHistoryRow[];
  /** Opaque cursor to fetch the page after this one; null on the final page. */
  nextCursor: string | null;
}

export interface VaultBalance {
  token: string;
  /** Latest on-chain balance in the token's smallest unit. */
  balance: string;
  ledger: number;
}

export interface VaultEventRow {
  tx_hash: string;
  kind: string;
  user: string;
  token: string;
  counterparty: string | null;
  /** Event amount in the token's smallest unit. */
  amount: string;
  /** Post-event balance in the token's smallest unit. */
  balance: string;
  ledger: number;
}

export interface VaultBalancePage {
  address: string;
  balances: VaultBalance[];
}

export interface VaultEventPage {
  address: string;
  events: VaultEventRow[];
}

export interface ProtocolFeeChange {
  tx_hash: string;
  old_fee_bps: number;
  new_fee_bps: number;
  ledger: number;
}

export interface ProtocolResponse {
  /** Null until a fee_changed event has been indexed. */
  fee_bps: number | null;
  history: ProtocolFeeChange[];
  /** The latest code version of each contract that has been upgraded. */
  contract_versions: { contract_id: string; wasm_hash: string; ledger: number }[];
}

/** One bucket of the protocol fee report. */
export interface ProtocolFeeBucket {
  /**
   * The bucket's label: `2025-01-15` for a day, the Monday's date
   * (`2025-01-13`) for a week, and `2025-01` for a month. All in UTC.
   */
  bucket: string;
  /** Fees the protocol collected in the bucket, token's smallest unit. */
  fee: string;
  /** Charges settled in the bucket. */
  charges: number;
}

export interface ProtocolFeesResponse {
  /** The bucket size the report is grouped by. */
  bucket: RevenueBucketSize;
  /** The buckets, oldest first. */
  buckets: ProtocolFeeBucket[];
  /** The same figures summed over every bucket in the report. */
  totals: Omit<ProtocolFeeBucket, "bucket">;
}

export interface KeeperPassSummary {
  time: number;
  attempted: number;
  settled: number;
  failures: { mandateId: number; error: string }[];
  /**
   * Mandates the keeper did not try to settle because the subscriber's vault
   * could not cover the charge. Every amount is a decimal string in the
   * token's smallest unit.
   */
  skipped?: {
    mandateId: number;
    /** The amount the charge needs. */
    required: string;
    /** The balance the vault holds; absent when a charge simulation proved the shortfall. */
    balance?: string;
    /** What is missing; absent when a charge simulation proved the shortfall. */
    shortfall?: string;
    /** Where the shortfall is known from: the preflight vault check or a charge simulation. */
    reason?: "preflight_skip" | "simulation";
    /** The simulation's refusal, for a `simulation` skip. */
    error?: string;
  }[];
  backoff: { mandateId: number; failures: number; retryAt: number; retryIn: number }[];
}

/** What a due charge would do if the keeper submitted it. */
export type KeeperDryRunOutcome =
  /** The simulation accepted the charge. */
  | "ready"
  /** The vault cannot cover it: it would be skipped, not submitted. */
  | "insufficient_balance"
  /** The simulation refused the charge for some other reason. */
  | "would_fail"
  /** The RPC cannot simulate, so the report cannot say; a real pass would try. */
  | "unverified";

/** One due mandate in a keeper dry-run report (#250). */
export interface KeeperDryRunRow {
  mandateId: number;
  subscriber: string;
  merchant: string;
  planId: number;
  /** The intended charge, in the token's smallest unit. */
  amount: string;
  /** When the charge fell due, in unix seconds. */
  nextCharge: number;
  /** The vault balance the check read; null when it could not be read. */
  balance: string | null;
  /** What the balance is missing when it cannot cover the charge; otherwise null. */
  shortfall: string | null;
  outcome: KeeperDryRunOutcome;
  /** The simulation's refusal, for `insufficient_balance` and `would_fail`. */
  error?: string;
}

/** What a keeper dry run would charge right now, without submitting anything (#250). */
export interface KeeperDryRunReport {
  /** Unix seconds the report was built for. */
  now: number;
  /** The due mandates the pass would consider, in its own order. */
  due: KeeperDryRunRow[];
  /** How many the pass would attempt to charge. */
  chargeable: number;
  /** How many it would skip before submitting. */
  skipped: number;
}

export interface KeeperHistoryResponse {
  passes: KeeperPassSummary[];
  /**
   * Unix timestamp (seconds) when the keeper last completed a pass without
   * throwing. Null until the first successful pass, or when the keeper is
   * not running. A watchdog can alert when this is null or too far in the
   * past relative to `KEEPER_INTERVAL_MS` (#258).
   */
  lastSuccessfulRunAt: number | null;
}

export interface DuePage {
  now: number;
  due: DueMandateRow[];
  /** Opaque cursor to fetch the page after this one; null on the final page. */
  nextCursor: string | null;
}

export interface TokenRevenue {
  token: string;
  totalCollected: string;
  mrr: string;
}

export interface MerchantSummary {
  merchant: string;
  activeMandates: number;
  /** String sum of charged amounts, token's smallest unit. */
  totalCollected: string;
  chargeCount: number;
  /** String MRR: active mandates normalised to a 30-day month. */
  mrr: string;
  /** String ARR: active mandates normalised to a 365-day year. */
  arr: string;
  tokens: TokenRevenue[];
}

export interface MerchantAnalyticsResponse {
  merchant: string;
  avg_mandate_tenure_days: {
    median: number;
    p90: number;
  };
  /** Median subscriber lifetime value, in the token's smallest unit. */
  ltv_p50: string;
  /** Nearest-rank 90th percentile lifetime value, in the token's smallest unit. */
  ltv_p90: string;
  /** Cancellations in the last 30 days divided by the current active mandate count. */
  churn_rate_30d: number;
}

export interface ForecastResponse {
  merchant: string;
  days: number;
  from: number;
  to: number;
  forecast: string;
  mandateCount: number;
  assumptions: string[];
}

export interface SubscriberSummary {
  subscriber: string;
  mandates: MandateRow[];
  /** String sum of amount + fee paid, token's smallest unit. */
  totalPaid: string;
}

/** The next charge of one active mandate, on the subscriber dashboard. */
export interface NextCharge extends TokenFields {
  mandateId: number;
  planId: number;
  merchant: string;
  /** Token contract id the charge is paid in; null when the plan is not indexed. */
  token: string | null;
  /** The gross charge the subscriber pays, token's smallest unit. */
  amount: string;
  /** When the charge falls due, RFC 3339. */
  dueAt: string;
  /** True once `dueAt` has passed and the charge has not settled. */
  overdue: boolean;
  /**
   * Whether the last known vault balance covers this charge on its own; the
   * same test as `funded` on `/due`. Charges sharing a token are not added up.
   */
  funded: boolean;
}

/** `GET /subscribers/:address/dashboard`: a wallet home screen in one call. */
export interface SubscriberDashboard {
  subscriber: string;
  /** When the dashboard was built, RFC 3339. */
  generatedAt: string;
  /** Mandates with status `Active`, soonest due first. */
  activeMandates: MandateRow[];
  /** One entry per active mandate with a charge still to come, soonest first. */
  nextCharges: NextCharge[];
  /** The last indexed vault balance of each token the subscriber holds. */
  vaultBalances: (VaultBalance & TokenFields)[];
}

/** Full GDPR-style data export for one subscriber. */
export interface SubscriberExport {
  subscriber: string;
  exportedAt: string;
  mandates: MandateRow[];
  /** Every settled charge, oldest first. */
  charges: ChargeRow[];
  /** Every keeper attempt for every mandate, newest first per mandate. */
  chargeAttempts: ChargeAttemptRow[];
  /** Sum of (amount + fee) across all settled charges, token's smallest unit. */
  totalPaid: string;
}

/** Counts of soft-deleted rows from a right-to-erasure request. */
export interface SubscriberErasureCounts {
  mandates: number;
  charges: number;
  vaultEvents: number;
  chargeAttempts: number;
  planActiveSubscribers: number;
  mandateEvents: number;
  mandateTimeline: number;
}

/** Result of erasing a subscriber's data from the read-side projection. */
export interface SubscriberErasure {
  subscriber: string;
  /** When the erasure was recorded, ISO 8601 UTC. */
  erasedAt: string;
  /** How many rows were soft-deleted by this call; zero on a repeat call. */
  erased: SubscriberErasureCounts;
  /** True when this subscriber had already been erased before this call. */
  alreadyErased: boolean;
  /** What was deliberately kept for accounting. */
  retained: string[];
}

/** One subscriber of a merchant, grouped across all of that subscriber's mandates with the merchant. */
export interface MerchantSubscriber {
  /** Subscriber address. */
  subscriber: string;
  /** Distinct mandates this subscriber holds with this merchant. */
  mandateCount: number;
  /** Charges settled from this subscriber to this merchant. */
  chargeCount: number;
  /** Sum of the charge amounts collected from this subscriber, token's smallest unit. */
  totalCollected: string;
  /**
   * Lifetime value net of the protocol fee: what this subscriber has paid the
   * merchant, token's smallest unit. A charge's `amount` is already the
   * merchant's share, so this equals `totalCollected`; `ltv` is the field
   * that names it.
   */
  ltv: string;
}

export interface MerchantSubscribersResponse {
  merchant: string;
  /** Subscribers with at least one mandate, ordered by lifetime value descending. */
  subscribers: MerchantSubscriber[];
  /** Opaque cursor to fetch the page after this one; null on the final page. */
  nextCursor: string | null;
}

/** The time buckets a churn report can be grouped by. */
export type ChurnBucketSize = "day" | "week" | "month";

/** One bucket of a merchant's churn report. */
export interface ChurnBucket {
  /**
   * The bucket's label: `2025-01` for a month, `2025-01-15` for a day, and
   * the Monday's date (`2025-01-13`) for a week. All in UTC.
   */
  bucket: string;
  /** Mandates that started in the bucket. */
  started: number;
  /** Mandates the subscriber cancelled in the bucket. */
  cancelled: number;
  /** Mandates the merchant ended in the bucket. */
  ended: number;
  /** Mandates that completed their full charge count in the bucket. */
  completed: number;
  /** `started` minus the departures: the net growth of the mandate base. */
  net: number;
}

export interface MerchantChurnResponse {
  merchant: string;
  /** The bucket size the report is grouped by. */
  bucket: ChurnBucketSize;
  /** Churn over the trailing window, measured against mandates active at its start. */
  rate: {
    /** Length of the trailing window in days. */
    days: number;
    /** Subscriber cancellations within the window. */
    cancelled: number;
    /** Mandates active at the start of the window. */
    active: number;
    /** `cancelled` ÷ `active`, or zero when no mandates were active. */
    value: number;
  };
  /** The buckets, oldest first. */
  buckets: ChurnBucket[];
  /** The same counts summed over every bucket in the report. */
  totals: Omit<ChurnBucket, "bucket">;
}

/** How much of a cohort was still active a number of buckets after it started. */
export interface CohortRetention {
  /** Buckets after the cohort's own: 1 is the start of the next bucket. */
  period: number;
  /** Mandates of the cohort with no departure before that instant. */
  active: number;
  /** `active` ÷ the cohort's size, from 0 to 1. */
  share: number;
}

/** The mandates that started in one bucket. */
export interface Cohort {
  /** The bucket's label, as in the churn report. All in UTC. */
  cohort: string;
  /** Mandates that started in the bucket. */
  size: number;
  /** One entry per bucket that has begun since, oldest first. */
  retention: CohortRetention[];
}

/** One day of `GET /merchants/:address/dau`; the response is an array of these. */
export interface DailyActiveSubscribers {
  /** The UTC day, `YYYY-MM-DD`. */
  date: string;
  /** Distinct subscribers with a mandate active for any part of the day. */
  active_subscribers: number;
}

export interface MerchantCohortsResponse {
  merchant: string;
  /** The bucket size cohorts and periods are measured in. */
  bucket: ChurnBucketSize;
  /** Cohorts with at least one mandate, oldest first. */
  cohorts: Cohort[];
}

/**
 * The time buckets a revenue report can be grouped by. The same calendar
 * periods the churn report uses, so a chart can put both on one axis.
 */
export type RevenueBucketSize = ChurnBucketSize;

/** One bucket of a merchant's revenue report. */
export interface RevenueBucket {
  /**
   * The bucket's label: `2025-01-15` for a day, the Monday's date
   * (`2025-01-13`) for a week, and `2025-01` for a month. All in UTC.
   */
  bucket: string;
  /** Gross collected from subscribers: the charge amount plus the fee. */
  gross: string;
  /** The protocol's share of that gross. */
  fee: string;
  /** What the merchant kept: gross minus the fee. */
  net: string;
  /** Charges settled in the bucket. */
  charges: number;
}

export interface MerchantRevenueResponse {
  merchant: string;
  /** The bucket size the report is grouped by. */
  bucket: RevenueBucketSize;
  /** Start of the requested range in unix seconds; null when unbounded. */
  from: number | null;
  /** End of the requested range in unix seconds (exclusive); null when unbounded. */
  to: number | null;
  /** The buckets, oldest first. */
  buckets: RevenueBucket[];
  /** The same figures summed over every bucket in the report. */
  totals: Omit<RevenueBucket, "bucket">;
}

/** The sizes a volume series can be grouped by. */
export type VolumeGranularity = "hour" | "day" | "week";

/** One point of a merchant's per-token volume series. */
export interface VolumePoint {
  /**
   * The start of the bucket, in UTC: `2025-01-15` for a day, the Monday's date
   * (`2025-01-13`) for a week and `2025-01-15T09:00:00Z` for an hour.
   */
  date: string;
  /** The token's contract id. */
  token: string;
  /** What was billed in the bucket (charge amount plus fee), token's smallest unit. */
  volume: string;
}

export interface UpcomingCharge {
  mandateId: number;
  merchant: string;
  amount: string;
  at: number;
}

export interface UpcomingChargesResponse {
  subscriber: string;
  days: number;
  now: number;
  until: number;
  upcoming: UpcomingCharge[];
  totalUpcoming: string;
  truncated: boolean;
  assumptions: string[];
}

/** One entry of `GET /webhooks/events`. */
export interface WebhookEventCatalogueEntry {
  /** The `event` value of a delivery body. */
  type: string;
  description: string;
  /** Whether a webhook can opt in or out of it with `events`. */
  subscribable: boolean;
  /** JSON Schema draft-07 for the delivery body. */
  schema: Record<string, unknown>;
}

export interface WebhookEventsResponse {
  events: WebhookEventCatalogueEntry[];
}

/** One entry of `GET /subscribers/:address/upcoming-charges`. */
export interface SubscriberUpcomingCharge {
  mandate_id: number;
  /** The plan's name; empty when the plan has none. */
  plan_name: string;
  /** Gross amount per charge, token's smallest unit. */
  amount: string;
  /** Token contract id. */
  token: string;
  /** Unix seconds the charge is expected. */
  expected_at: number;
}

/** A registered webhook destination for charge events, returned to the
 *  merchant at registration (including the HMAC signing secret). */
export interface WebhookRegistration {
  id: number;
  merchant: string;
  url: string;
  /** HMAC-SHA256 key used to sign delivery requests. */
  secret: string;
  /** Event types this webhook receives (#271); every type when omitted. */
  events: NotificationEvent[];
  active: boolean;
}

/** A registered webhook as `GET /api/webhooks` lists it: never the secret. */
export interface WebhookSummary {
  id: number;
  merchant: string;
  url: string;
  /** The signing secret's last four characters, to tell secrets apart. */
  secretLast4: string;
  /** Event types this webhook receives (#271). */
  events: NotificationEvent[];
  /** True once deliveries gave up after repeated failures. */
  failed: boolean;
  failures: number;
  /** Unix seconds of the last failed delivery attempt, if any. */
  lastAttempt: number | null;
  lastStatus: number | null;
  /** True while this endpoint's circuit is open and deliveries are paused. */
  paused: boolean;
  /** Unix seconds when the cooldown ends; null while closed or in half-open state. */
  pausedUntil: number | null;
  /** The endpoint circuit: open, half-open after cooldown, or closed. */
  circuitState: "open" | "half-open" | "closed";
  /** Unix seconds. */
  createdAt: number;
}

export interface WebhookListResponse {
  merchant: string;
  webhooks: WebhookSummary[];
}

/** `POST /api/webhooks/:id/rotate`: the new secret, returned this once. */
export interface WebhookRotation {
  id: number;
  /** HMAC-SHA256 key that signs deliveries from now on. */
  secret: string;
  /** Unix seconds until which the previous secret also signs; null when it was dropped at once. */
  previousSecretExpiresAt: number | null;
}

/** The state of a delivery after an attempt. */
export type WebhookDeliveryStatus = "delivered" | "pending" | "failed";

/** `POST /api/webhooks/:id/test`: how the ping's first attempt went. */
export interface WebhookTestResult {
  deliveryId: number;
  /** `pending` means the attempt failed and a retry is scheduled at `nextRetryAt`. */
  status: WebhookDeliveryStatus;
  /** The endpoint's HTTP status; null when no response arrived. */
  statusCode: number | null;
  latencyMs: number;
  /** Sanitized failure category; never contains receiver or transport text. */
  error: string | null;
  nextRetryAt: number | null;
}

/** One delivery attempt, as `GET /api/webhooks/:id/deliveries` lists it. */
export interface WebhookDelivery {
  id: number;
  /** The delivery the attempt belongs to; its retries share it. */
  deliveryId: number;
  /** `charge:<tx hash>` or `ping:<uuid>`. */
  eventId: string;
  attempt: number;
  status: WebhookDeliveryStatus;
  statusCode: number | null;
  /** Sanitized failure category; never contains receiver or transport text. */
  error: string | null;
  /** Unix seconds of the retry this attempt scheduled; null unless `pending`. */
  nextRetryAt: number | null;
  /** Unix seconds. */
  attemptedAt: number;
  /** SHA-256 of the exact JSON request body, or null for attempts predating this field. */
  requestBodyHash: string | null;
  /** At most 512 bytes of the endpoint's response body; null if no response arrived. */
  responseBodySnippet: string | null;
  /** Round-trip time in milliseconds, or null for attempts predating this field. */
  latencyMs: number | null;
}

export interface WebhookDeliveriesResponse {
  webhookId: number;
  deliveries: WebhookDelivery[];
  /** Opaque cursor to fetch the next page; null on the final page. */
  nextCursor: string | null;
}

/** `GET /api/auth`: a SEP-10 challenge transaction for the client to sign. */
export interface AuthChallengeResponse {
  /** Base64 XDR transaction envelope. */
  transaction: string;
  network_passphrase: string;
}

/** `POST /api/auth`: a SEP-10 JWT, sent as `Authorization: Bearer <token>`. */
export interface AuthTokenResponse {
  /** A JWT to send as `Authorization: Bearer <token>` to merchant-only routes. */
  token: string;
  /** A refresh token, returned once: rotate it at `POST /api/auth/rotate` for a new JWT and the next refresh token. */
  refresh_token: string;
}

/** What subscribers have been charged in one token, across the protocol. */
export interface TokenChargeTotal {
  /** Token contract id. */
  token: string;
  /** String gross sum (amount + fee) of settled charges, token's smallest unit. */
  totalCharged: string;
  /** Settled charges in this token. */
  charges: number;
}

export interface StatsResponse {
  plans: number;
  /** All mandates; the sum of the four status counts below. */
  mandates: number;
  activeMandates: number;
  pausedMandates: number;
  /** Mandates ended early, by the subscriber or by the merchant. */
  cancelledMandates: number;
  /** Mandates that ran their full charge count. */
  completedMandates: number;
  charges: number;
  /**
   * Total charged per token, ordered by token id. `volumeAllTime` adds up
   * every token's smallest units; use this when tokens differ in decimals.
   */
  chargedByToken: TokenChargeTotal[];
  /** String gross charge volume in the last 24h, token's smallest unit. */
  volume24h: string;
  /** String gross charge volume all-time, token's smallest unit. */
  volumeAllTime: string;
  /** String sum of fees collected all-time, token's smallest unit. */
  totalFees: string;
  /** Count of distinct merchants with at least one active mandate. */
  activeMerchants: number;
  lastIndexedLedger: number;
  /** Same figure as `activeMandates`. */
  total_active_mandates: number;
  /**
   * Gross charge volume over the last 30 days as a decimal in token units
   * (seven decimals). Charges are summed across tokens at par: the backend
   * has no price feed, so this is a USD figure only when every token is a
   * USD-pegged stablecoin.
   */
  total_volume_usd_30d: string;
  /** Distinct merchants that have created a plan. */
  total_merchants: number;
  /** Same figure as `lastIndexedLedger`. */
  indexed_through_ledger: number;
}

export type HealthStatus = "starting" | "ok" | "catching_up";

/** `GET /v1/info`: release, network wiring and indexer progress. */
export interface ServerInfoResponse {
  version: string;
  network: string;
  contracts: {
    planRegistry: string;
    vault: string;
    subscription: string;
  };
  /** Null until the indexer has received its first latest-ledger value. */
  indexer_lag_ledgers: number | null;
}

export interface HealthResponse {
  status: HealthStatus;
  network: string;
  indexer: {
    cursor: number;
    latestLedger: number;
    lag: number | null;
    /** True when the indexer loop is held back at runtime (see /admin/indexer/pause). */
    paused: boolean;
    freshnessSeconds: number | null;
    lastRunAt: string | null;
    lastError: string | null;
    /** Contract events that failed spec validation since process start. */
    mismatchedEvents: number;
    /** Reconcile passes run since process start. */
    reconciliations: number;
    /** Mandate rows the reconciler has brought back in line with the chain. */
    corrections: number;
    /** Events whose projection threw and was dead-lettered since process start. */
    deadLetteredEvents: number;
    /** Last ledger the raw event stream reaches. */
    eventsLedger: number;
    /** Ledgers the projection trails the raw event stream by. */
    eventsLag: number;
    /**
     * Days raw events are kept before they are pruned. Zero means indefinite.
     * Null when the indexer has not reported the policy yet.
     */
    rawEventRetentionDays: number | null;
    /** Unix seconds when the last automatic prune completed; null until the first prune. */
    lastPrunedAt: number | null;
    /** Ledger reorganisations detected and reconciled since process start. */
    reorgs: number;
    /** Last ledger kept as canonical when a reorg was reconciled, or null. */
    lastReorgLedger: number | null;
  } | null;
  rpc?: {
    active: string;
    endpoints: readonly string[];
  } | null;
  contracts: {
    planRegistry: string;
    vault: string;
    subscription: string;
  };
  /**
   * Keeper staleness information. Present when the keeper is running in this
   * process; null when the keeper is disabled or not attached (#258).
   */
  keeper?: {
    /**
     * Unix timestamp (seconds) when the keeper last completed a pass without
     * throwing. Null until the first successful pass.
     */
    lastSuccessfulRunAt: number | null;
  } | null;
  networks?: Record<string, HealthResponse>;
}

/**
 * `GET /sync`: how far behind the indexer is relative to the tip of the chain.
 *
 * `indexer_ledger` is the last ledger the indexer has fully processed;
 * `chain_ledger` is the latest ledger the network has closed. When the
 * indexer status is not available (a read-only replica with no attached
 * indexer, for example) `chain_ledger` and `lag` are null and `in_sync` is
 * false — the caller should fall back to `/health` for a richer picture.
 */
export interface SyncResponse {
  /** Last ledger the indexer has committed to the projection. */
  indexer_ledger: number;
  /** Latest ledger the network has closed; null when unavailable. */
  chain_ledger: number | null;
  /** `chain_ledger − indexer_ledger`; null when `chain_ledger` is null. */
  lag: number | null;
  /** True when `lag` is known and within the acceptable threshold (120 ledgers). */
  in_sync: boolean;
  /** Last ledger the raw event stream reaches. */
  events_ledger: number;
  /** Ledgers the projection trails the raw event stream by. */
  events_lag: number;
}

/**
 * Error bodies are the structured envelope `{ error: { code, message, requestId } }`;
 * `code` is stable per endpoint (see `src/routes/errors.ts` for the closed set
 * and how to extend it). This replaces the previous `{ error: <code> }` string
 * body — consumers now read `error.code`.
 */
export type { ApiErrorBody as ApiErrorResponse, ApiErrorCode } from "./errors.ts";

/** A per-merchant API key, as listed (the raw key is never returned after creation). */
export interface MerchantApiKey {
  id: number;
  merchant: string;
  /** First 12 characters of the key — enough to identify it, not enough to authenticate. */
  keyPrefix: string;
  name: string;
  /** The operations this key permits; currently only "read". */
  scopes: MerchantApiKeyScope[];
  /** Unix seconds. */
  createdAt: number;
  /** Unix seconds of the last authenticated request; null if never used. */
  lastUsedAt: number | null;
}

/** `POST /merchants/:address/keys`: the new key, returned this once only. */
export type MerchantApiKeyScope = "read" | "mandates:write";

export interface ApiKeyCreateResponse extends MerchantApiKey {
  /** The full raw API key. Store it now — it cannot be recovered later. */
  key: string;
}

/** `GET /merchants/:address/keys`: all active API keys for the merchant. */
export interface ApiKeyListResponse {
  merchant: string;
  keys: MerchantApiKey[];
}
