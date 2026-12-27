import "./write-nonce.ts";
import assert from "node:assert/strict";
import { test, before, after } from "node:test";
import type { Server } from "node:http";
import { Keypair } from "@stellar/stellar-sdk";
import { createApp } from "../src/app.ts";
import type { Config, NetworkConfig } from "../src/config.ts";
import { openDatabase } from "../src/lib/db.ts";
import { WebhookDispatcher } from "../src/lib/webhooks.ts";

const merchantKey = Keypair.random();
const merchant = merchantKey.publicKey();
const subscriber = Keypair.random().publicKey();
const config = { CORS_ORIGIN: "*" } as unknown as Config;
const network: NetworkConfig = {
  name: "testnet",
  rpcUrl: "https://rpc.invalid",
  networkPassphrase: "Test SDF Network ; September 2015",
  planRegistryId: "C".repeat(56),
  vaultId: "C".repeat(56),
  subscriptionId: "C".repeat(56),
  startLedger: 0,
  databasePath: ":memory:",
};
const db = openDatabase(":memory:");
const calls: string[] = [];
const payloads: string[] = [];
const dispatcher = new WebhookDispatcher({
  db,
  encryptionKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
  lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
  fetchImpl: async (_input, init) => {
    calls.push("delivery");
    payloads.push(String(init?.body));
    return new Response("", { status: 200 });
  },
});

let server: Server;
let base = "";

before(async () => {
  const app = createApp([{ config: network, db, webhooks: dispatcher }], config);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      const address = server.address();
      base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
      resolve();
    });
  });
});

after(() => {
  server.close();
  db.close();
});

test("monthly report includes metrics and queues only once per merchant and month", async () => {
  const now = new Date();
  const month = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
  const from = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1) / 1000;
  const to = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1) / 1000;
  db.prepare(
    "INSERT INTO plans (id, merchant, name, token, amount, period, ledger) VALUES (1, ?, 'Monthly', 'native', '1000', 2592000, 1)",
  ).run(merchant);
  db.prepare(
    "INSERT INTO mandates (id, subscriber, merchant, plan_id, amount, period, next_charge, ledger) VALUES (1, ?, ?, 1, '1000', 2592000, ?, 1)",
  ).run(subscriber, merchant, to);
  db.prepare("INSERT INTO plan_subscriber_counts (plan_id, active_subscribers) VALUES (1, 1)").run();
  db.prepare(
    "INSERT INTO mandate_events (mandate_id, slot, merchant, kind, at, ledger) VALUES (1, 'start', ?, 'started', ?, 1)",
  ).run(merchant, from + 10);
  db.prepare(
    "INSERT INTO mandate_events (mandate_id, slot, merchant, kind, at, ledger) VALUES (2, 'departure', ?, 'cancelled', ?, 1)",
  ).run(merchant, from + 20);
  await dispatcher.register(merchant, "https://merchant.example/reports", "secret", ["monthly_report"]);
  const timestamp = Math.floor(Date.now() / 1000);
  db.prepare(
    `INSERT INTO merchant_notification_preferences (merchant, events, updated_at)
     VALUES (?, '[]', ?)`,
  ).run(merchant, timestamp);

  const message = `payflow-monthly-report:v1:${merchant}:${timestamp}`;
  const body = JSON.stringify({
    timestamp,
    signature: Buffer.from(merchantKey.sign(Buffer.from(message, "utf8"))).toString("base64"),
  });
  const url = `${base}/api/v1/merchants/${merchant}/reports/monthly`;
  const disabled = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  });
  assert.equal((await disabled.json()).status, "disabled");
  assert.equal(calls.length, 0);
  db.prepare(
    "UPDATE merchant_notification_preferences SET events = '[\"monthly_report\"]' WHERE merchant = ?",
  ).run(merchant);

  const first = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  });
  assert.equal(first.status, 202);
  const result = await first.json() as Record<string, unknown>;
  assert.equal(result.status, "queued");
  assert.equal(result.month, month);
  assert.equal(result.mrr, "1000");
  assert.equal(result.newSubscribers, 1);
  assert.deepEqual(result.churn, { cancelled: 1, ended: 0, completed: 0, total: 1 });
  assert.deepEqual(result.topPlan, { id: 1, name: "Monthly", activeSubscribers: 1 });

  const duplicate = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  });
  assert.equal(duplicate.status, 200);
  assert.equal((await duplicate.json()).status, "already_queued");
  assert.equal(calls.length, 1);

  const webhookPayload = JSON.parse(payloads[0] ?? "{}") as Record<string, unknown>;
  assert.equal(webhookPayload.event, "monthly_report");
  assert.equal(webhookPayload.month, month);
});
