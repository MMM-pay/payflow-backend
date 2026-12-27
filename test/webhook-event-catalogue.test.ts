import "./write-nonce.ts";
import assert from "node:assert/strict";
import { test, describe, before, after } from "node:test";
import type { Server } from "node:http";
import { Keypair } from "@stellar/stellar-sdk";
import { openDatabase } from "../src/lib/db.ts";
import { createApp } from "../src/app.ts";
import { PayflowClient } from "../src/client/index.ts";
import { WebhookDispatcher } from "../src/lib/webhooks.ts";
import { NOTIFICATION_EVENTS } from "../src/lib/notification-preferences.ts";
import { WEBHOOK_EVENTS, WEBHOOK_EVENT_SCHEMA_DRAFT } from "../src/lib/webhook-events.ts";
import type { Config } from "../src/config.ts";
import type { DecodedEvent } from "../src/lib/stellar.ts";
import type { WebhookEventsResponse } from "../src/routes/types.ts";

interface Schema {
  type?: string | string[];
  enum?: unknown[];
  pattern?: string;
  minimum?: number;
  required?: string[];
  properties?: Record<string, Schema>;
  additionalProperties?: boolean;
}

/** The draft-07 keywords the catalogue uses: enough to check a delivery body. */
function validate(schema: Schema, value: unknown, path = "$"): string[] {
  const errors: string[] = [];
  const types = schema.type === undefined ? [] : ([] as string[]).concat(schema.type);
  const kind = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
  if (types.length > 0) {
    const fits = types.some((t) => t === kind || (t === "integer" && Number.isInteger(value)));
    if (!fits) return [`${path}: expected ${types.join("|")}, got ${kind}`];
  }
  if (schema.enum && !schema.enum.includes(value)) errors.push(`${path}: not in enum`);
  if (typeof value === "string" && schema.pattern && !new RegExp(schema.pattern).test(value)) {
    errors.push(`${path}: does not match ${schema.pattern}`);
  }
  if (typeof value === "number" && schema.minimum !== undefined && value < schema.minimum) {
    errors.push(`${path}: below minimum`);
  }
  if (kind === "object") {
    const obj = value as Record<string, unknown>;
    for (const key of schema.required ?? []) {
      if (!(key in obj)) errors.push(`${path}.${key}: required`);
    }
    for (const [key, v] of Object.entries(obj)) {
      const sub = schema.properties?.[key];
      if (sub) errors.push(...validate(sub, v, `${path}.${key}`));
      else if (schema.additionalProperties === false) errors.push(`${path}.${key}: not allowed`);
    }
  }
  return errors;
}

const merchantKey = Keypair.random();
const merchant = merchantKey.publicKey();
const subscriber = Keypair.random().publicKey();
const config = { CORS_ORIGIN: "*", PORT: 0 } as unknown as Config;
const network = {
  name: "testnet",
  rpcUrl: "https://rpc.invalid",
  networkPassphrase: "Test SDF Network ; September 2015",
  planRegistryId: "C".repeat(56),
  vaultId: "C".repeat(56),
  subscriptionId: "C".repeat(56),
  startLedger: 0,
  databasePath: ":memory:",
};

describe("webhook event catalogue", () => {
  const db = openDatabase(":memory:");
  const bodies: string[] = [];
  const dispatcher = new WebhookDispatcher({
    db,
    encryptionKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
    lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
    fetchImpl: async (_url, init) => {
      bodies.push(String(init?.body));
      return new Response("", { status: 200 });
    },
  });
  let server: Server;
  let base = "";

  before(async () => {
    const app = createApp([{ config: network, db, webhooks: dispatcher }], config);
    await new Promise<void>((resolve) => {
      server = app.listen(0, () => {
        const a = server.address();
        base = `http://127.0.0.1:${typeof a === "object" && a ? a.port : 0}`;
        resolve();
      });
    });
  });
  after(() => {
    server.close();
    db.close();
  });

  test("GET /webhooks/events lists every event type with a draft-07 schema", async () => {
    const res = await fetch(`${base}/api/v1/webhooks/events`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as WebhookEventsResponse;
    assert.deepEqual(body.events.map((e) => e.type), ["charged", "charge.failing", "charge.recovered", "monthly_report", "ping"]);
    for (const event of body.events) {
      assert.equal(event.schema.$schema, WEBHOOK_EVENT_SCHEMA_DRAFT);
      assert.equal(event.schema.type, "object");
      assert.deepEqual((event.schema as Schema).properties?.event?.enum, [event.type]);
      assert.ok((event.schema.required as string[]).includes("event"));
      assert.equal(typeof event.description, "string");
    }
  });

  test("every subscribable type is catalogued, and only those", () => {
    const subscribable = WEBHOOK_EVENTS.filter((e) => e.subscribable).map((e) => e.type);
    assert.deepEqual(subscribable, [...NOTIFICATION_EVENTS]);
    assert.equal(WEBHOOK_EVENTS.find((e) => e.type === "ping")?.subscribable, false);
  });

  test("is public, needs no webhook dispatcher, and is on the unversioned alias", async () => {
    const bare = openDatabase(":memory:");
    const app = createApp(bare, config, {
      cursor: 1, latest: 1, lastRunAt: Date.now(), lastError: null, mismatchedEvents: 0,
    });
    const s: Server = await new Promise((resolve) => {
      const x = app.listen(0, () => resolve(x));
    });
    try {
      const a = s.address();
      const url = `http://127.0.0.1:${typeof a === "object" && a ? a.port : 0}`;
      const res = await fetch(`${url}/api/webhooks/events`);
      assert.equal(res.status, 200);
      assert.equal(((await res.json()) as WebhookEventsResponse).events.length, 5);
    } finally {
      s.close();
      bare.close();
    }
  });

  test("other methods are the shared 404, not a webhook id error", async () => {
    const res = await fetch(`${base}/api/v1/webhooks/events`, { method: "DELETE" });
    assert.equal(res.status, 404);
    assert.equal(((await res.json()) as { error: { code: string } }).error.code, "not_found");
  });

  test("rejects unknown query parameters like its siblings", async () => {
    const res = await fetch(`${base}/api/v1/webhooks/events?x=1`);
    assert.equal(res.status, 400);
  });

  test("the typed client reads it", async () => {
    const body = await new PayflowClient({ baseUrl: base }).webhookEvents();
    assert.equal(body.events.length, 5);
  });

  test("the schemas describe the bodies the dispatcher actually delivers", async () => {
    const hook = await dispatcher.register(merchant, "https://merchant.example/hook", "secret");
    const charged: DecodedEvent = {
      name: "charged", contractId: "C", ledger: 77, txHash: "tx-cat",
      topics: [5n, subscriber, merchant],
      data: { amount: 9_900_000n, fee: 100_000n, charges_made: 1n, next_charge: 1n },
    };
    bodies.length = 0;
    await dispatcher.onApplied(charged);
    await dispatcher.onChargeStreak({
      kind: "charge.failing", mandateId: 5, subscriber, merchant, failures: 3, attemptId: 1,
      shortfall: "400", nextRetryAt: 1_900_000_000, errorCode: null,
    });
    await dispatcher.onChargeStreak({
      kind: "charge.failing", mandateId: 6, subscriber, merchant, failures: 3, attemptId: 2,
      shortfall: null, nextRetryAt: 1_900_000_000, errorCode: "SIM_FAILED",
    });
    await dispatcher.onChargeStreak({
      kind: "charge.recovered", mandateId: 5, subscriber, merchant, failures: 3, attemptId: 3, txHash: "abc",
    });
    await dispatcher.onChargeStreak({
      kind: "charge.recovered", mandateId: 5, subscriber, merchant, failures: 3, attemptId: 4, txHash: null,
    });
    await dispatcher.onMonthlyReport(merchant, {
      month: "2026-01",
      mrr: "9900000",
      newSubscribers: 2,
      churn: { cancelled: 1, ended: 0, completed: 1, total: 2 },
      topPlan: { id: 5, name: "Pro Monthly", activeSubscribers: 3 },
    });
    await dispatcher.ping(merchant, hook.id);

    assert.equal(bodies.length, 7);
    const seen = new Set<string>();
    for (const raw of bodies) {
      const payload = JSON.parse(raw) as { event: string };
      const entry = WEBHOOK_EVENTS.find((e) => e.type === payload.event);
      assert.ok(entry, `${payload.event} is catalogued`);
      assert.deepEqual(validate(entry.schema as Schema, payload), [], raw);
      seen.add(payload.event);
    }
    assert.deepEqual([...seen].sort(), WEBHOOK_EVENTS.map((e) => e.type).sort());
  });

  test("the schemas reject malformed bodies", () => {
    const charged = WEBHOOK_EVENTS[0]!.schema as Schema;
    const good = {
      event: "charged", mandate_id: 1, subscriber, merchant, amount: "10", fee: "1", ledger: 5,
    };
    assert.deepEqual(validate(charged, good), []);
    assert.ok(validate(charged, { ...good, amount: 10 }).length > 0, "amounts are strings");
    assert.ok(validate(charged, { ...good, extra: true }).length > 0, "unknown fields are refused");
    const { fee: _fee, ...missing } = good;
    assert.ok(validate(charged, missing).length > 0, "required fields are enforced");
    assert.ok(validate(charged, { ...good, event: "ping" }).length > 0);
  });
});
