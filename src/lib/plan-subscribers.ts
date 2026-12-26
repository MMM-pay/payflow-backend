import { createHash } from "node:crypto";
import type { Storage } from "./store/types.ts";

export interface ActivePlanSubscriber {
  plan_id: number;
  subscriber: string;
  status: string;
}

/** A subscriber's non-identifying key once erased; consistent with erasure(). */
async function subscriberKey(storage: Storage, subscriber: string): Promise<string> {
  const erased = await storage.get<{ erased_at: number }>(
    "SELECT erased_at FROM subscriber_erasures WHERE subscriber = ?",
    [subscriber],
  );
  return erased
    ? `erased:${createHash("sha256").update(subscriber).digest("hex")}`
    : subscriber;
}

/** Keep the distinct active subscriber projection in step with mandate state. */
export async function updateActivePlanSubscriber(
  storage: Storage,
  before: ActivePlanSubscriber | undefined,
  after: ActivePlanSubscriber | undefined,
): Promise<void> {
  const beforeKey = before ? await subscriberKey(storage, before.subscriber) : undefined;
  const afterKey = after ? await subscriberKey(storage, after.subscriber) : undefined;
  const beforeRow = before && beforeKey !== undefined ? { ...before, subscriber: beforeKey } : undefined;
  const afterRow = after && afterKey !== undefined ? { ...after, subscriber: afterKey } : undefined;
  const wasActive = beforeRow?.status === "Active";
  const isActive = afterRow?.status === "Active";
  const sameSubscriber =
    beforeRow?.plan_id === afterRow?.plan_id && beforeRow?.subscriber === afterRow?.subscriber;
  if (sameSubscriber && wasActive === isActive) return;

  if (wasActive && beforeRow) {
    const membership = await storage.get<{ mandate_count: number }>(
      `UPDATE plan_active_subscribers
          SET mandate_count = mandate_count - 1
        WHERE plan_id = ? AND subscriber = ?
      RETURNING mandate_count`,
      [beforeRow.plan_id, beforeRow.subscriber],
    );
    if (membership?.mandate_count === 0) {
      const removed = await storage.get<{ plan_id: number }>(
        `DELETE FROM plan_active_subscribers
          WHERE plan_id = ? AND subscriber = ? AND mandate_count = 0
        RETURNING plan_id`,
        [beforeRow.plan_id, beforeRow.subscriber],
      );
      if (removed) {
        await storage.run(
          "UPDATE plan_subscriber_counts SET active_subscribers = active_subscribers - 1 WHERE plan_id = ?",
          [beforeRow.plan_id],
        );
      }
    }
  }

  if (isActive && afterRow) {
    const membership = await storage.get<{ mandate_count: number }>(
      `INSERT INTO plan_active_subscribers (plan_id, subscriber, mandate_count) VALUES (?, ?, 1)
       ON CONFLICT(plan_id, subscriber) DO UPDATE
         SET mandate_count = plan_active_subscribers.mandate_count + 1
       RETURNING mandate_count`,
      [afterRow.plan_id, afterRow.subscriber],
    );
    if (membership?.mandate_count === 1) {
      await storage.run(
        `INSERT INTO plan_subscriber_counts (plan_id, active_subscribers) VALUES (?, 1)
         ON CONFLICT(plan_id) DO UPDATE
           SET active_subscribers = plan_subscriber_counts.active_subscribers + excluded.active_subscribers`,
        [afterRow.plan_id],
      );
    }
  }
}
