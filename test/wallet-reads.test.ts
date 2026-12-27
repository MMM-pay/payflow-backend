import "./write-nonce.ts";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test, describe, before, after } from "node:test";
import type { Server } from "node:http";
import { Keypair, Networks } from "@stellar/stellar-sdk";
import { openDatabase } from "../src/lib/db.ts";
import { asStorage } from "../src/lib/store/index.ts";
import { rfc3339, withRfc3339Timestamps } from "../src/lib/timestamps.ts";
import { createApp } from "../src/app.ts";
import { PayflowClient } from "../src/client/index.ts";
import { Indexer } from "../src/indexer.ts";
import { Sep10Auth } from "../src/routes/auth.ts";
import type { Config, NetworkConfig } from "../src/config.ts";
import type { DecodedEvent } from "../src/lib/stellar.ts";
import type {
  ChargePage,
  MandatePage,
  MandateRow,
  StatsResponse,
  SubscriberDashboard,
  SubscriberExport,
  V2Response,
} from "../src/routes/types.ts";
import { testAddress } from "./addresses.ts";

/**
 * `next_due_at` (#226), the subscriber dashboard (#222), the status counts on
 * `/stats` (#228) and v2's RFC 3339 timestamps (#232), over one projection.
 */

const MERCHANT = testAddress(140);
const SUBSCRIBER = testAddress(141);
const ERASED = testAddress(142);
const NOBODY = testAddress(143);
const TOKEN_A = "CDQ5EJTVXXX2CBMHWP3BGGUDHSK6D4I25IF5XXH3QGL2TNTBMJUOFKDB";
const TOKEN_B = "CBNQEWSYYQOKNX5KB62OFT6ID5TCVSWN4PS4AXAJK6IWUEXOLVN6DXII";

const OVERDUE_S = 1_700_000_000;
const OVERDUE = "2023-11-14T22:13:20.000Z";
const FUTURE_S = 4_000_000_000;
const FUTURE = "2096-10-02T07:06:40.000Z";
const CHARGED_S = 1_690_000_000;
const CHARGED = "2023-07-22T04:26:40.000Z";

const testnet: NetworkConfig = {
  name: "testnet",
  rpcUrl: "https://rpc.invalid",
  networkPassphrase: Networks.TESTNET,
  planRegistryId: "C".repeat(56),
  vaultId: "C".repeat(56),
  subscriptionId: "C".repeat(56),
  startLedger: 0,
  databasePath: ":memory:",
};
const config = { CORS_ORIGIN: "*", API_RATE_LIMIT_MAX: 1_000 } as unknown as Config;

const JWT_SECRET = "a-jwt-secret-that-is-at-least-32-characters";
const HOME = "payflow.example";
const ISSUER = `https://${HOME}/api/testnet/auth`;

const db = openDatabase(":memory:");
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

function bearer(account: string): { authorization: string } {
  const now = Math.floor(Date.now() / 1000);
  const part = (value: object): string => Buffer.from(JSON.stringify(value)).toString("base64url");
  const body = `${part({ alg: "HS256", typ: "JWT" })}.${part({
    sub: account, iss: ISSUER, iat: now, exp: now + 900, jti: "test",
  })}`;
  const sig = createHmac("sha256", JWT_SECRET).update(body).digest("base64url");
  return { authorization: `Bearer ${body}.${sig}` };
}

let server: Server;
let base = "";

const call = async <T>(
  path: string,
  init: RequestInit = {},
): Promise<{ status: number; body: T }> => {
  const res = await fetch(base + path, init);
  return { status: res.status, body: (await res.json()) as T };
};
const dashboard = (address: string, version = "v1") =>
  call<SubscriberDashboard>(`/api/${version}/subscribers/${address}/dashboard`);

before(async () => {
  const ix = new Indexer(db, {} as never, {} as never);
  let n = 0;
  const apply = (name: string, topics: unknown[], data: Record<string, unknown>, closeTime = CHARGED_S) =>
    ix.apply({
      name, contractId: "C", ledger: ++n, txHash: `tx-${n}`, topics, data, closeTime,
    } as DecodedEvent);
  const subscribe = (id: bigint, subscriber: string, plan: bigint, amount: bigint, next: number, max = 0n) =>
    apply("subscribed", [id, subscriber, MERCHANT], {
      plan_id: plan, amount, period: 1_000n, next_charge: BigInt(next), max_charges: max, fee_bps: 100n,
    });

  await apply("plan_created", [MERCHANT, 1n], { token: TOKEN_A, amount: 100n, period: 1_000n, name: "a" });
  await apply("plan_created", [MERCHANT, 2n], { token: TOKEN_B, amount: 500n, period: 1_000n, name: "b" });
  // 1: active in the future, charged once. 2: overdue and never charged.
  await subscribe(1n, SUBSCRIBER, 1n, 100n, 1);
  await apply("charged", [1n, SUBSCRIBER, MERCHANT], {
    amount: 99n, fee: 1n, charges_made: 1n, next_charge: BigInt(FUTURE_S),
  });
  await subscribe(2n, SUBSCRIBER, 2n, 500n, OVERDUE_S);
  // 3 cancelled, 4 paused, 5 completed, 6 active with its allowance used up.
  await subscribe(3n, SUBSCRIBER, 1n, 100n, FUTURE_S);
  await apply("cancelled", [3n, SUBSCRIBER], { charges_made: 0 });
  await subscribe(4n, SUBSCRIBER, 1n, 100n, FUTURE_S);
  await subscribe(5n, SUBSCRIBER, 1n, 100n, FUTURE_S);
  await subscribe(6n, SUBSCRIBER, 1n, 100n, FUTURE_S, 1n);
  db.exec("UPDATE mandates SET status = 'Paused' WHERE id = 4");
  db.exec("UPDATE mandates SET status = 'Completed' WHERE id = 5");
  db.exec("UPDATE mandates SET max_charges = 1, charges_made = 1 WHERE id = 6");
  // 7 belongs to a subscriber who erases their data below; charged in token B.
  await subscribe(7n, ERASED, 2n, 500n, 1);
  await apply("charged", [7n, ERASED, MERCHANT], {
    amount: 495n, fee: 5n, charges_made: 1n, next_charge: BigInt(FUTURE_S),
  });
  await apply("deposit", [SUBSCRIBER, TOKEN_A], { amount: 100n, balance: 100n });
  await apply("deposit", [SUBSCRIBER, TOKEN_B], { amount: 499n, balance: 499n });
  await apply("deposit", [ERASED, TOKEN_B], { amount: 499n, balance: 499n });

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

describe("next_due_at on mandates (#226)", () => {
  test("is the due time while a charge is still to come, and null otherwise", async () => {
    const { body } = await call<MandatePage>(`/api/v1/mandates?subscriber=${SUBSCRIBER}`);
    const due = Object.fromEntries(body.mandates.map((m) => [m.id, m.next_due_at]));
    assert.deepEqual(due, { 1: FUTURE, 2: OVERDUE, 3: null, 4: null, 5: null, 6: null });
  });

  test("every route that returns a mandate carries it", async () => {
    const one = await call<MandateRow>("/api/v1/mandates/1");
    const batch = await call<{ mandates: Record<string, MandateRow> }>("/api/v1/mandates/batch", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ids: ["1"] }),
    });
    const summary = await call<{ mandates: MandateRow[] }>(`/api/v1/subscribers/${SUBSCRIBER}/summary`);
    assert.equal(one.body.next_due_at, FUTURE);
    assert.equal(batch.body.mandates["1"]?.next_due_at, FUTURE);
    assert.equal(summary.body.mandates.find((m) => m.id === 1)?.next_due_at, FUTURE);
  });

  test("an unknown mandate is still a 404", async () => {
    assert.equal((await call("/api/v1/mandates/999")).status, 404);
  });
});

describe("GET /subscribers/:address/dashboard (#222)", () => {
  test("returns active mandates, next charges and vault balances, soonest first", async () => {
    const { status, body } = await dashboard(SUBSCRIBER);
    assert.equal(status, 200);
    assert.equal(body.subscriber, SUBSCRIBER);
    assert.ok(Math.abs(Date.parse(body.generatedAt) - Date.now()) < 10_000);
    // 6 is active but has no charge left, so it is listed without a next charge.
    assert.deepEqual(body.activeMandates.map((m) => m.id), [2, 1, 6]);
    const tokenless = { tokenSymbol: null, decimals: null };
    assert.deepEqual(body.nextCharges, [
      {
        mandateId: 2, planId: 2, merchant: MERCHANT, token: TOKEN_B, amount: "500",
        dueAt: OVERDUE, overdue: true, funded: false, ...tokenless,
      },
      {
        mandateId: 1, planId: 1, merchant: MERCHANT, token: TOKEN_A, amount: "100",
        dueAt: FUTURE, overdue: false, funded: true, ...tokenless,
      },
    ]);
    assert.deepEqual(
      Object.fromEntries(body.vaultBalances.map((b) => [b.token, b.balance])),
      { [TOKEN_A]: "100", [TOKEN_B]: "499" },
    );
  });

  test("the typed client reads it", async () => {
    const body = await new PayflowClient(base).subscriberDashboard(SUBSCRIBER);
    assert.equal(body.nextCharges.length, 2);
  });

  test("an address with no activity gets empty lists", async () => {
    const { status, body } = await dashboard(NOBODY);
    assert.equal(status, 200);
    assert.deepEqual(
      [body.activeMandates, body.nextCharges, body.vaultBalances],
      [[], [], []],
    );
  });

  test("refuses a malformed address and an unknown parameter", async () => {
    for (const path of ["not-an-address/dashboard", `${SUBSCRIBER}/dashboard?days=1`]) {
      const { status, body } = await call<{ error: { code: string } }>(`/api/v1/subscribers/${path}`);
      assert.equal(status, 400, path);
      assert.equal(body.error.code, "invalid_request");
    }
  });

  test("is public, and shows nothing once the subscriber has erased their data", async () => {
    assert.equal((await dashboard(ERASED)).body.activeMandates.length, 1);
    const path = `/api/v1/subscribers/${ERASED}/data`;
    assert.equal((await call(path, { method: "DELETE" })).status, 401);
    assert.equal((await call(path, { method: "DELETE", headers: bearer(SUBSCRIBER) })).status, 403);
    assert.equal((await dashboard(ERASED)).body.activeMandates.length, 1);

    assert.equal((await call(path, { method: "DELETE", headers: bearer(ERASED) })).status, 200);
    const { body } = await dashboard(ERASED);
    assert.deepEqual([body.activeMandates, body.nextCharges, body.vaultBalances], [[], [], []]);
  });
});

describe("GET /stats status counts (#228)", () => {
  test("counts mandates by status and totals charges per token", async () => {
    const { status, body } = await call<StatsResponse>("/api/v1/stats");
    assert.equal(status, 200);
    assert.equal(body.mandates, 7);
    assert.equal(body.activeMandates, 4);
    assert.equal(body.pausedMandates, 1);
    assert.equal(body.cancelledMandates, 1);
    assert.equal(body.completedMandates, 1);
    assert.deepEqual(body.chargedByToken, [
      { token: TOKEN_B, totalCharged: "500", charges: 1 },
      { token: TOKEN_A, totalCharged: "100", charges: 1 },
    ]);
    assert.equal(body.volumeAllTime, "600");
  });

  test("refuses an unknown parameter", async () => {
    assert.equal((await call("/api/v1/stats?status=Active")).status, 400);
  });
});

describe("v2 timestamps are RFC 3339 (#232)", () => {
  test("seconds, milliseconds and unset values are converted; v1 keeps integers", async () => {
    const v1 = (await call<MandateRow>("/api/v1/mandates/1")).body;
    const v2 = (await call<V2Response<MandateRow>>("/api/v2/mandates/1")).body;
    assert.equal(v1.next_charge, FUTURE_S);
    assert.equal(v2.next_charge, FUTURE);
    assert.equal(v2.next_due_at, v1.next_due_at);

    const never = (await call<V2Response<MandateRow>>("/api/v2/mandates/2")).body;
    assert.equal(never.last_charge, null, "a mandate never charged has no last charge");

    const charges1 = (await call<ChargePage>("/api/v1/mandates/1/charges")).body;
    const charges2 = (await call<V2Response<ChargePage>>("/api/v2/mandates/1/charges")).body;
    assert.equal(charges1.charges[0]?.created_at, CHARGED_S * 1000);
    assert.equal(charges2.charges[0]?.created_at, CHARGED);
  });

  test("no v2 response carries an epoch integer, and durations stay numbers", async () => {
    const epochs = (value: unknown, at: string): string[] => {
      if (typeof value === "number") return value >= 1_000_000_000 ? [`${at}=${value}`] : [];
      if (value === null || typeof value !== "object") return [];
      return Object.entries(value).flatMap(([key, child]) => epochs(child, `${at}.${key}`));
    };
    for (const path of [
      "/mandates", "/mandates/1/charges", "/mandates/1/timeline", "/mandates/1/attempts", "/due",
      "/plans", "/stats", "/events",
      `/merchants/${MERCHANT}/unpaid`,
      `/merchants/${MERCHANT}/forecast`,
      `/merchants/${MERCHANT}/revenue?from=1600000000&to=1800000000`,
      `/subscribers/${SUBSCRIBER}/summary`,
      `/subscribers/${SUBSCRIBER}/upcoming`,
      `/subscribers/${SUBSCRIBER}/dashboard`,
      `/testnet/mandates`,
    ]) {
      const { status, body } = await call(`/api/v2${path}`);
      assert.equal(status, 200, path);
      assert.deepEqual(epochs(body, path), []);
    }
    assert.equal((await call<MandateRow>("/api/v2/mandates/1")).body.period, 1_000);
  });

  test("an authenticated route converts too, and its refusals are unchanged", async () => {
    const path = `/api/v2/subscribers/${SUBSCRIBER}/export`;
    const refused = await call<{ error: { code: string } }>(path);
    assert.equal(refused.status, 401);
    assert.equal(refused.body.error.code, "unauthorized");
    assert.equal((await call(path, { headers: bearer(NOBODY) })).status, 403);

    const { status, body } = await call<V2Response<SubscriberExport>>(path, { headers: bearer(SUBSCRIBER) });
    assert.equal(status, 200);
    assert.equal(body.charges[0]?.created_at, CHARGED);
    assert.equal(body.mandates.find((m) => m.id === 2)?.next_charge, OVERDUE);
  });

  test("a due time past year 9999 is null instead of failing the list", async () => {
    db.exec("UPDATE mandates SET next_charge = 900000000000000 WHERE id = 1");
    try {
      const { status, body } = await call<V2Response<MandatePage>>("/api/v2/mandates");
      assert.equal(status, 200);
      const mandate = body.mandates.find((m) => m.id === 1);
      assert.equal(mandate?.next_charge, null);
      assert.equal(mandate?.next_due_at, null);
      assert.equal((await dashboard(SUBSCRIBER)).status, 200);
    } finally {
      db.exec(`UPDATE mandates SET next_charge = ${FUTURE_S} WHERE id = 1`);
    }
  });

  test("the converter handles its boundaries and leaves its input alone", () => {
    assert.equal(rfc3339(0), "1970-01-01T00:00:00.000Z");
    assert.equal(rfc3339(253_402_300_799), "9999-12-31T23:59:59.000Z");
    assert.equal(rfc3339(253_402_300_800), null);
    assert.equal(rfc3339(-1), null);
    const input = { from: 0, last_charge: 0, retryAt: null, at: "1", rows: [{ now: 1 }], period: 5 };
    const copy = structuredClone(input);
    assert.deepEqual(withRfc3339Timestamps(input), {
      from: "1970-01-01T00:00:00.000Z", last_charge: null, retryAt: null, at: "1",
      rows: [{ now: "1970-01-01T00:00:01.000Z" }], period: 5,
    });
    assert.deepEqual(input, copy);
  });
});
