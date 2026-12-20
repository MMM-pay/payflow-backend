/**
 * Typed contract events.
 *
 * The RPC layer hands the indexer a `DecodedEvent`: a name, an untyped list of
 * topics and an untyped bag of data. This module gives every event the
 * contract spec (`event_spec.json`) covers, plus the admin `upgraded` event, its
 * own interface, and joins them into one discriminated union keyed on `name`.
 * A handler that takes one of these interfaces reads named, typed fields, and a
 * `switch` over the union is checked for exhaustiveness by the compiler, so a
 * new event type cannot be added to the union without a handler for it.
 *
 * The types describe events that already passed `specProblems`; `classifyEvent`
 * only narrows by name and does not validate a payload again. Any name outside
 * the union is returned as `unknown` so the indexer can log and skip it.
 *
 * Integer fields are `Numeric` because the decoder yields numbers for small
 * values, bigints for large ones and, from some decoders, decimal strings.
 */
import type { DecodedEvent } from "./stellar.ts";

/** An integer as the decoder may deliver it. */
export type Numeric = number | bigint | string;

/** A decoded event narrowed to one event type's name, topics and data. */
export interface TypedEvent<N extends string, T extends readonly unknown[], D>
  extends Omit<DecodedEvent, "name" | "topics" | "data"> {
  name: N;
  topics: T;
  data: D;
}

export type PlanCreatedEvent = TypedEvent<
  "plan_created",
  [merchant: string, planId: Numeric],
  { token: string; amount: Numeric; period: Numeric; name?: string }
>;
export type PlanStatusChangedEvent = TypedEvent<
  "plan_status_changed",
  [merchant: string, planId: Numeric],
  { active: boolean }
>;
export type ProfileUpdatedEvent = TypedEvent<
  "profile_updated",
  [merchant: string],
  { name: string; url: string }
>;
export type SubscribedEvent = TypedEvent<
  "subscribed",
  [mandateId: Numeric, subscriber: string, merchant: string],
  {
    plan_id: Numeric;
    amount: Numeric;
    period: Numeric;
    next_charge: Numeric;
    max_charges?: Numeric;
    fee_bps?: Numeric;
  }
>;
export type ChargedEvent = TypedEvent<
  "charged",
  [mandateId: Numeric, subscriber: string, merchant: string],
  { amount: Numeric; fee: Numeric; charges_made: Numeric; next_charge: Numeric }
>;
export type CancelledEvent = TypedEvent<
  "cancelled",
  [mandateId: Numeric, subscriber: string],
  { charges_made?: Numeric }
>;
export type MandateEndedEvent = TypedEvent<
  "mandate_ended",
  [mandateId: Numeric, merchant: string],
  { subscriber?: string; charges_made?: Numeric }
>;
export type MandateCompletedEvent = TypedEvent<
  "mandate_completed",
  [mandateId: Numeric, subscriber?: string],
  { charges_made?: Numeric }
>;
export type PauseChangedEvent = TypedEvent<
  "pause_changed",
  [mandateId: Numeric, subscriber: string],
  { paused: boolean }
>;
export type FeeChangedEvent = TypedEvent<
  "fee_changed",
  [admin: string],
  { old_fee_bps: Numeric; new_fee_bps: Numeric }
>;
/** `deposit`, `withdraw` and `debit` share one shape. */
export type VaultEvent<N extends "deposit" | "withdraw" | "debit"> = TypedEvent<
  N,
  [user: string, token: string, counterparty?: string],
  { amount: Numeric; balance: Numeric }
>;
export type DepositEvent = VaultEvent<"deposit">;
export type WithdrawEvent = VaultEvent<"withdraw">;
export type DebitEvent = VaultEvent<"debit">;
/** Emitted by a contract's admin-gated upgrade; not part of `event_spec.json`. */
export type UpgradedEvent = TypedEvent<
  "upgraded",
  readonly unknown[],
  { new_wasm_hash?: Uint8Array | string }
>;

/** Every event the indexer knows how to project. */
export type KnownEvent =
  | PlanCreatedEvent
  | PlanStatusChangedEvent
  | ProfileUpdatedEvent
  | SubscribedEvent
  | ChargedEvent
  | CancelledEvent
  | MandateEndedEvent
  | MandateCompletedEvent
  | PauseChangedEvent
  | FeeChangedEvent
  | DepositEvent
  | WithdrawEvent
  | DebitEvent
  | UpgradedEvent;

/** The names in `KnownEvent`. */
export type KnownEventName = KnownEvent["name"];

/** Every name in the union, as a runtime set; the type below keeps it complete. */
const KNOWN_NAMES: Record<KnownEventName, true> = {
  plan_created: true,
  plan_status_changed: true,
  profile_updated: true,
  subscribed: true,
  charged: true,
  cancelled: true,
  mandate_ended: true,
  mandate_completed: true,
  pause_changed: true,
  fee_changed: true,
  deposit: true,
  withdraw: true,
  debit: true,
  upgraded: true,
};

/** Is `name` one of the events the indexer projects? */
export function isKnownEventName(name: string): name is KnownEventName {
  return Object.prototype.hasOwnProperty.call(KNOWN_NAMES, name);
}

/** The result of narrowing a decoded event. */
export type ClassifiedEvent =
  | { known: true; event: KnownEvent }
  | { known: false; event: DecodedEvent };

/**
 * Narrow a decoded event to the discriminated union by its name. The payload
 * is assumed to have passed `specProblems` already.
 */
export function classifyEvent(e: DecodedEvent): ClassifiedEvent {
  if (isKnownEventName(e.name)) return { known: true, event: e as unknown as KnownEvent };
  return { known: false, event: e };
}

/** Compile-time exhaustiveness check for a `switch` over `KnownEvent`. */
export function assertNever(value: never): never {
  throw new Error(`unhandled event type: ${JSON.stringify(value)}`);
}
