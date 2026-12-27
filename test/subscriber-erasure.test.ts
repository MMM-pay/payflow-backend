import "./write-nonce.ts";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test, describe, before, after } from "node:test";
import type { Server } from "node:http";
import { Keypair, Networks } from "@stellar/stellar-sdk";
import { openDatabase } from "../src/lib/db.ts";
import { asStorage } from "../src/lib/store/index.ts";
import { createApp } from "../src/app.ts";
import { Indexer } from "../src/indexer.ts";
import type { Config, NetworkConfig } from "../src/config.ts";
import type { DecodedEvent } from "../src/lib/stellar.ts";
import { testAddress } from "./addresses.ts";
import { Sep10Auth } from "../src/routes/auth.ts";

/**
 * Right-to-erasure (#459): DELETE /api/subscribers/:address/data.
 *
 * The subscriber authenticates with a SEP-10 JWT, rows are soft-deleted with
 * erased_at, subscriber-facing reads hide them, and merchant revenue totals
 * stay unchanged.
 */

const MERCHANT = testAddress(130);
const SUBSCRIBER = testAddress(132);
const OTHER_SUBSCRIBER = testAddress(133);
const TOKEN = "CDQ5EJTVXXX2CBMHWP3BGGUDHSK6D4I25IF5XXH3QGL2TNTBMJUOFKDB";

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
const config = { CORS_ORIGIN: "*" } as unknown as Config;

const JWT_SECRET = "a-jwt-secret-that-is-at-least-32-characters";
const HOME = "payflow.example";
const ISSUER = `https://${HOME}/api/testnet/auth`;

const db = openDatabase(":memory:");
let server: Server;
let base = "";
const auth = new Sep10Auth({
  signingKey: Keypair.random().secret(),
  jwtSecret: JWT_SECRET,
  homeDomain: HOME,
  webAuthDomain: HOME,
  networkPassphrase: Networks.TESTNET,
  issuer: ISSUER,
  tokenTtlS: 900,
  refreshTtlS: 900,
  loadAccount: async () => null,
  db: asStorage(db),
});

function forge(account: string): string {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({ sub: account, iss: ISSUER, iat: now, exp: now + 900, jti: "test" }),
  ).toString("base64url");
  const sig = createHmac("sha256", JWT_SECRET).update(`${header}.${payload}`).digest("base64url");
  return `${header}.${payload}.${sig}`;
}

const ev = (
  name: string,
  topics: unknown[],
  data: Record<string, unknown>,
  tx = "t",
): DecodedEvent => ({ name, contractId: "C", ledger: 1, txHash: tx, topics, data });

describe("DELETE /api/subscribers/:address/data", () => {
  before(async () => {
    const ix = new Indexer(db, {} as never, {} as never);
    ix.apply(
      ev("plan_created", [MERCHANT, 1n], {
        token: TOKEN,
        amount: 10_000_000n,
        period: 2_592_000n,
        name: "monthly",
      }, "ep1"),
    );
    ix.apply(
      ev("subscribed", [1n, SUBSCRIBER, MERCHANT], {
        plan_id: 1n,
        amount: 10_000_000n,
        period: 2_592_000n,
        next_charge: 1n,
        fee_bps: 100n,
      }, "es1"),
    );
    ix.apply(
      ev("subscribed", [2n, OTHER_SUBSCRIBER, MERCHANT], {
        plan_id: 1n,
        amount: 5_000_000n,
        period: 2_592_000n,
        next_charge: 1n,
        fee_bps: 100n,
      }, "es2"),
    );
    ix.apply(
      ev("charged", [1n, SUBSCRIBER, MERCHANT], {
        amount: 9_900_000n,
        fee: 100_000n,
        charges_made: 1n,
        next_charge: 2n,
      }, "ech1"),
    );
    ix.apply(
      ev("charged", [2n, OTHER_SUBSCRIBER, MERCHANT], {
        amount: 4_900_000n,
        fee: 100_000n,
        charges_made: 1n,
        next_charge: 2n,
      }, "ech2"),
    );
    ix.apply(
      ev("deposit", [SUBSCRIBER, TOKEN], { amount: 20_000_000n, balance: 20_000_000n }, "ev1"),
    );
    db.prepare(
      `INSERT INTO charge_attempts
         (mandate_id, attempted_at, result, error_code, tx_hash, shortfall, failures, retry_at)
       VALUES (1, 100, 'settled', NULL, 'ech1', NULL, 0, NULL)`,
    ).run();

    const app = createApp([{ config: testnet, db, auth }], config);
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

  const del = (path: string, token?: string) =>
    fetch(`${base}${path}`, {
      method: "DELETE",
      headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
    });

  test("requires a SEP-10 token and the subscriber's own address", async () => {
    assert.equal((await del(`/api/subscribers/${SUBSCRIBER}/data`)).status, 401);
    assert.equal((await del("/api/subscribers/not-an-address/data", forge(SUBSCRIBER))).status, 400);
    assert.equal(
      (await del(`/api/subscribers/${SUBSCRIBER}/data`, forge(OTHER_SUBSCRIBER))).status,
      403,
    );
  });

  test("soft-deletes the subscriber's rows with erased_at and keeps totals", async () => {
    const revenueBefore = await fetch(
      `${base}/api/merchants/${MERCHANT}/revenue`,
    ).then((res) => res.json()) as { totals: { gross: string; charges: number } };
    const summaryBefore = await fetch(
      `${base}/api/merchants/${MERCHANT}/summary`,
    ).then((res) => res.json()) as Record<string, unknown>;

    const res = await del(`/api/subscribers/${SUBSCRIBER}/data`, forge(SUBSCRIBER));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const body = await res.json() as {
      subscriber: string;
      erasedAt: string;
      alreadyErased: boolean;
      erased: { mandates: number; charges: number; vaultEvents: number; chargeAttempts: number };
    };
    assert.equal(body.subscriber, SUBSCRIBER);
    assert.equal(body.alreadyErased, false);
    assert.ok(Date.parse(body.erasedAt) > 0);
    assert.equal(body.erased.mandates, 1);
    assert.equal(body.erased.charges, 1);
    assert.equal(body.erased.vaultEvents, 1);
    assert.equal(body.erased.chargeAttempts, 1);

    const mandates = db
      .prepare("SELECT erased_at FROM mandates WHERE subscriber = ?")
      .all(SUBSCRIBER) as { erased_at: number | null }[];
    assert.equal(mandates.length, 1);
    assert.ok(mandates[0]?.erased_at);
    const charges = db
      .prepare("SELECT erased_at FROM charges WHERE subscriber = ?")
      .all(SUBSCRIBER) as { erased_at: number | null }[];
    assert.equal(charges.length, 1);
    assert.ok(charges[0]?.erased_at);
    const vault = db
      .prepare('SELECT erased_at FROM vault_events WHERE "user" = ?')
      .all(SUBSCRIBER) as { erased_at: number | null }[];
    assert.equal(vault.length, 1);
    assert.ok(vault[0]?.erased_at);
    const attempts = db
      .prepare("SELECT erased_at FROM charge_attempts WHERE mandate_id = 1")
      .all() as { erased_at: number | null }[];
    assert.ok(attempts[0]?.erased_at);

    // Subscriber-facing reads no longer expose the erased data.
    const subscriber = await fetch(
      `${base}/api/subscribers/${SUBSCRIBER}/summary`,
    ).then((res) => res.json()) as { mandates: unknown[]; totalPaid: string };
    assert.deepEqual(subscriber.mandates, []);
    assert.equal(subscriber.totalPaid, "0");
    assert.equal((await fetch(`${base}/api/mandates/1`)).status, 404);
    assert.equal(
      ((await fetch(`${base}/api/mandates?subscriber=${SUBSCRIBER}`).then((res) =>
        res.json(),
      )) as { mandates: unknown[] }).mandates.length,
      0,
    );
    const vaultBalance = await fetch(`${base}/api/vault/${SUBSCRIBER}`).then((res) =>
      res.json(),
    ) as { balances: unknown[] };
    assert.deepEqual(vaultBalance.balances, []);

    // Merchant aggregates and the other subscriber are unchanged.
    const revenueAfter = await fetch(
      `${base}/api/merchants/${MERCHANT}/revenue`,
    ).then((res) => res.json()) as { totals: { gross: string; charges: number } };
    assert.deepEqual(revenueAfter.totals, revenueBefore.totals);
    const summaryAfter = await fetch(
      `${base}/api/merchants/${MERCHANT}/summary`,
    ).then((res) => res.json()) as Record<string, unknown>;
    assert.equal(summaryAfter.totalCollected, summaryBefore.totalCollected);
    assert.equal(summaryAfter.chargeCount, summaryBefore.chargeCount);
    const subscribers = await fetch(
      `${base}/api/merchants/${MERCHANT}/subscribers`,
    ).then((res) => res.json()) as { subscribers: { subscriber: string }[] };
    assert.deepEqual(subscribers.subscribers.map((row) => row.subscriber), [OTHER_SUBSCRIBER]);
  });

  test("is idempotent and keeps the original erased_at", async () => {
    const before = db
      .prepare("SELECT erased_at FROM subscriber_erasures WHERE subscriber = ?")
      .get(SUBSCRIBER) as { erased_at: number };
    const res = await del(`/api/subscribers/${SUBSCRIBER}/data`, forge(SUBSCRIBER));
    assert.equal(res.status, 200);
    const body = await res.json() as {
      erasedAt: string;
      alreadyErased: boolean;
      erased: { mandates: number };
    };
    assert.equal(body.alreadyErased, true);
    assert.equal(body.erased.mandates, 0);
    assert.equal(body.erasedAt, new Date(before.erased_at * 1000).toISOString());
  });

  test("keeps the erasure applied when later events for the subscriber are projected", async () => {
    const ix = new Indexer(db, {} as never, {} as never);
    await ix.apply(
      ev("subscribed", [3n, SUBSCRIBER, MERCHANT], {
        plan_id: 1n,
        amount: 10_000_000n,
        period: 2_592_000n,
        next_charge: 1n,
        fee_bps: 100n,
      }, "es3"),
    );
    await ix.apply(
      ev("charged", [3n, SUBSCRIBER, MERCHANT], {
        amount: 9_900_000n,
        fee: 100_000n,
        charges_made: 1n,
        next_charge: 2n,
      }, "ech3"),
    );
    await ix.apply(
      ev("deposit", [SUBSCRIBER, TOKEN], { amount: 1n, balance: 1n }, "ev3"),
    );
    const mandate = db
      .prepare("SELECT erased_at FROM mandates WHERE id = 3")
      .get() as { erased_at: number | null } | undefined;
    assert.ok(mandate?.erased_at);
    const charge = db
      .prepare("SELECT erased_at FROM charges WHERE mandate_id = 3")
      .get() as { erased_at: number | null } | undefined;
    assert.ok(charge?.erased_at);
    const deposit = db
      .prepare("SELECT erased_at FROM vault_events WHERE tx_hash = 'ev3'")
      .get() as { erased_at: number | null } | undefined;
    assert.ok(deposit?.erased_at);
    assert.equal((await fetch(`${base}/api/mandates/3`)).status, 404);
  });
});
