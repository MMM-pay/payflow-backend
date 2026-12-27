import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test, describe, before, after } from "node:test";
import type { Server } from "node:http";
import { openDatabase } from "../src/lib/db.ts";
import { createApp } from "../src/app.ts";
import { Indexer } from "../src/indexer.ts";
import type { Config, NetworkConfig } from "../src/config.ts";
import type { DecodedEvent } from "../src/lib/stellar.ts";
import {
  RESPONSE_SIGNATURE_HEADER,
  isSignedResponsePath,
  signResponseBody,
  verifyResponseSignature,
} from "../src/lib/response-signing.ts";
import { testAddress } from "./addresses.ts";

/**
 * Signed response payloads (#467): sensitive read responses carry
 * `X-Payflow-Response-Signature: sha256=<hex>`, an HMAC-SHA256 over the exact
 * response bytes under a key separate from webhook secrets.
 */

const MERCHANT = testAddress(70);
const SUBSCRIBER = testAddress(71);
const TOKEN = "CDQ5EJTVXXX2CBMHWP3BGGUDHSK6D4I25IF5XXH3QGL2TNTBMJUOFKDB";
const SIGNING_KEY = "response-signing-test-key-at-least-32-chars";
const WEBHOOK_SECRET = "webhook-secret-that-must-not-sign-responses";

const testnet: NetworkConfig = {
  name: "testnet",
  rpcUrl: "https://rpc.invalid",
  networkPassphrase: "Test SDF Network ; September 2015",
  planRegistryId: "C".repeat(56),
  vaultId: "C".repeat(56),
  subscriptionId: "C".repeat(56),
  startLedger: 0,
  databasePath: ":memory:",
};

const config = {
  CORS_ORIGIN: "*",
  RESPONSE_SIGNING_KEY: SIGNING_KEY,
} as unknown as Config;

const ev = (name: string, topics: unknown[], data: Record<string, unknown>, tx = "t"): DecodedEvent => ({
  name,
  contractId: "C",
  ledger: 1,
  txHash: tx,
  topics,
  data,
});

const db = openDatabase(":memory:");
let server: Server;
let base = "";

before(async () => {
  const ix = new Indexer(db, {} as never, {} as never);
  await ix.apply(ev("plan_created", [MERCHANT, 1n], {
    token: TOKEN, amount: 10_000_000n, period: 2_592_000n, name: "monthly",
  }, "p1"));
  await ix.apply(ev("subscribed", [1n, SUBSCRIBER, MERCHANT], {
    plan_id: 1n, amount: 10_000_000n, period: 2_592_000n, next_charge: 1n,
  }, "s1"));
  await ix.apply(ev("charged", [1n, SUBSCRIBER, MERCHANT], {
    amount: 9_900_000n, fee: 100_000n, charges_made: 1n, next_charge: 4_000_000_000n,
  }, "tx1"));
  await ix.apply({ ...ev("deposit", [SUBSCRIBER, TOKEN], {
    amount: 20_000_000n, balance: 20_000_000n,
  }, "v1"), ledger: 2 });

  const app = createApp([{ config: testnet, db, indexer: ix.status }], config);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      const addr = server.address();
      base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
      resolve();
    });
  });
});

after(() => {
  server.close();
  db.close();
});

const hex = (body: string, key: string): string =>
  `sha256=${createHmac("sha256", Buffer.from(key, "utf8")).update(body).digest("hex")}`;

describe("response signing (#467)", () => {
  test("vault balances carry a verifiable signature over the exact body", async () => {
    const res = await fetch(`${base}/api/v1/vault/${SUBSCRIBER}`);
    assert.equal(res.status, 200);
    const header = res.headers.get(RESPONSE_SIGNATURE_HEADER.toLowerCase());
    assert.match(header ?? "", /^sha256=[0-9a-f]{64}$/);
    const body = await res.text();
    assert.equal(header, hex(body, SIGNING_KEY));
    assert.equal(verifyResponseSignature(body, header ?? undefined, SIGNING_KEY), true);
    assert.equal(verifyResponseSignature(`${body} `, header ?? undefined, SIGNING_KEY), false, "a tampered body fails");
    assert.equal(verifyResponseSignature(body, header ?? undefined, WEBHOOK_SECRET), false, "a webhook secret does not verify");
  });

  test("subscriber receipt CSV carries a signature over the CSV bytes", async () => {
    const res = await fetch(`${base}/api/v1/subscribers/${SUBSCRIBER}/charges.csv`);
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.match(body, /date,merchant,plan,amount,fee,tx_hash/);
    const header = res.headers.get("x-payflow-response-signature");
    assert.equal(header, hex(body, SIGNING_KEY));
  });

  test("subscriber summary, dashboard and mandate charges are signed too", async () => {
    for (const path of [
      `/api/v1/subscribers/${SUBSCRIBER}/summary`,
      `/api/v1/subscribers/${SUBSCRIBER}/dashboard`,
      `/api/v1/subscribers/${SUBSCRIBER}/upcoming-charges`,
      `/api/mandates/1/charges`,
    ]) {
      const res = await fetch(base + path);
      assert.equal(res.status, 200, path);
      const body = await res.text();
      const header = res.headers.get("x-payflow-response-signature");
      assert.equal(header, hex(body, SIGNING_KEY), path);
    }
  });

  test("the v2 serialized body is what gets signed", async () => {
    const res = await fetch(`${base}/api/v2/mandates/1/charges`);
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.equal(res.headers.get("x-payflow-response-signature"), hex(body, SIGNING_KEY));
  });

  test("non-sensitive reads do not carry the header", async () => {
    const res = await fetch(`${base}/api/v1/plans`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-payflow-response-signature"), null);
    await res.body?.cancel();
  });

  test("the signature header is exposed to browsers through CORS", async () => {
    const res = await fetch(`${base}/api/v1/vault/${SUBSCRIBER}`, {
      headers: { Origin: "http://localhost:3000" },
    });
    assert.match(res.headers.get("access-control-expose-headers") ?? "", /x-payflow-response-signature/i);
    await res.body?.cancel();
  });

  test("signing key helpers sign and verify bodies", () => {
    const sig = signResponseBody("hello", SIGNING_KEY);
    assert.equal(sig, hex("hello", SIGNING_KEY));
    assert.equal(verifyResponseSignature("hello", sig, SIGNING_KEY), true);
    assert.equal(verifyResponseSignature("hell0", sig, SIGNING_KEY), false);
    assert.equal(verifyResponseSignature("hello", undefined, SIGNING_KEY), false);
  });

  test("signed path matching covers versions and network prefixes", () => {
    for (const path of [
      `/api/vault/${SUBSCRIBER}`,
      `/api/v1/vault/${SUBSCRIBER}`,
      `/api/v2/testnet/vault/${SUBSCRIBER}/events`,
      `/api/subscribers/${SUBSCRIBER}/charges.csv`,
      `/api/v2/mainnet/subscribers/${SUBSCRIBER}/export`,
      "/api/mandates/1/charges",
    ]) {
      assert.equal(isSignedResponsePath(path), true, path);
    }
    for (const path of ["/api/plans", `/api/v1/mandates/1`, "/health"]) {
      assert.equal(isSignedResponsePath(path), false, path);
    }
  });
});
