/**
 * The webhook event catalogue: every event type a webhook can receive, with a
 * JSON Schema (draft-07) for the body of its delivery.
 *
 * The shapes mirror the payloads built in `lib/webhooks.ts` (`onApplied`,
 * `onChargeStreak`, `onMonthlyReport` and the `ping` sent by
 * `POST /webhooks/:id/test`). A test
 * delivers each event through the dispatcher and validates the captured body
 * against its schema here, so the catalogue cannot drift from what is sent.
 */

export const WEBHOOK_EVENT_SCHEMA_DRAFT = "http://json-schema.org/draft-07/schema#";

/** A JSON Schema draft-07 document. */
export type JsonSchema = Record<string, unknown>;

export interface WebhookEventDefinition {
  /** The `event` value of a delivery body. */
  type: string;
  /** What raises the event. */
  description: string;
  /** Whether a webhook can opt in or out of it with `events`. */
  subscribable: boolean;
  /** JSON Schema draft-07 for the delivery body. */
  schema: JsonSchema;
}

const address = { type: "string", description: "A Stellar account address." };
const amount = {
  type: "string",
  pattern: "^-?[0-9]+$",
  description: "An integer in the token's smallest unit, as a decimal string.",
};

function eventSchema(type: string, properties: Record<string, unknown>, required: string[]): JsonSchema {
  return {
    $schema: WEBHOOK_EVENT_SCHEMA_DRAFT,
    title: type,
    type: "object",
    properties: { event: { type: "string", enum: [type] }, ...properties },
    required: ["event", ...required],
    additionalProperties: false,
  };
}

const streak = {
  mandate_id: { type: "integer", minimum: 0 },
  subscriber: address,
  merchant: address,
  failures: { type: "integer", minimum: 0, description: "Consecutive failed charge attempts." },
};

export const WEBHOOK_EVENTS: readonly WebhookEventDefinition[] = [
  {
    type: "charged",
    description: "A charge on one of the merchant's mandates settled on chain.",
    subscribable: true,
    schema: eventSchema(
      "charged",
      {
        mandate_id: { type: "integer", minimum: 0 },
        subscriber: address,
        merchant: address,
        amount,
        fee: amount,
        ledger: { type: "integer", minimum: 0, description: "The ledger the charge was emitted in." },
      },
      ["mandate_id", "subscriber", "merchant", "amount", "fee", "ledger"],
    ),
  },
  {
    type: "charge.failing",
    description: "A mandate's consecutive failed charge attempts reached the keeper's streak threshold.",
    subscribable: true,
    schema: eventSchema(
      "charge.failing",
      {
        ...streak,
        shortfall: { type: ["string", "null"], description: "How much the vault was short by, when that was the cause." },
        next_retry_at: { type: ["integer", "null"], description: "Unix seconds of the next attempt, if one is scheduled." },
        error_code: { type: ["string", "null"], description: "The keeper's code for the failure, when it has one." },
      },
      ["mandate_id", "subscriber", "merchant", "failures", "shortfall", "next_retry_at", "error_code"],
    ),
  },
  {
    type: "charge.recovered",
    description: "A charge settled after a `charge.failing` streak.",
    subscribable: true,
    schema: eventSchema(
      "charge.recovered",
      { ...streak, tx_hash: { type: ["string", "null"], description: "The settling transaction." } },
      ["mandate_id", "subscriber", "merchant", "failures", "tx_hash"],
    ),
  },
  {
    type: "monthly_report",
    description:
      "The merchant queued a calendar-month summary with `POST /merchants/:address/reports/monthly`; one per merchant per UTC month.",
    subscribable: true,
    schema: eventSchema(
      "monthly_report",
      {
        merchant: address,
        month: { type: "string", pattern: "^[0-9]{4}-[0-9]{2}$", description: "The UTC calendar month the report covers." },
        mrr: amount,
        new_subscribers: { type: "integer", minimum: 0, description: "Mandates that became active during the month." },
        churn: {
          type: "object",
          description: "Mandates that stopped during the month, by reason.",
          properties: {
            cancelled: { type: "integer", minimum: 0 },
            ended: { type: "integer", minimum: 0 },
            completed: { type: "integer", minimum: 0 },
            total: { type: "integer", minimum: 0 },
          },
          required: ["cancelled", "ended", "completed", "total"],
          additionalProperties: false,
        },
        top_plan: {
          type: ["object", "null"],
          description: "The merchant's plan with the most active subscribers, or null when it has none.",
          properties: {
            id: { type: "integer", minimum: 0 },
            name: { type: "string" },
            active_subscribers: { type: "integer", minimum: 0 },
          },
          required: ["id", "name", "active_subscribers"],
          additionalProperties: false,
        },
      },
      ["merchant", "month", "mrr", "new_subscribers", "churn", "top_plan"],
    ),
  },
  {
    type: "ping",
    description: "Sent by `POST /webhooks/:id/test`; always delivered, never subscribed to.",
    subscribable: false,
    schema: eventSchema(
      "ping",
      { webhook_id: { type: "integer", minimum: 0 }, merchant: address },
      ["webhook_id", "merchant"],
    ),
  },
];
