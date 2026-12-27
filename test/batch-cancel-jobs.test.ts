import "./write-nonce.ts";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { after, before, test } from "node:test";
import type { Server } from "node:http";
import {
  Account,
  Keypair,
  Networks,
  Operation,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
} from "@stellar/stellar-sdk";
import { createApp } from "../src/app.ts";
import type { Config, NetworkConfig } from "../src/config.ts";
import {
  InvalidCancellationTransaction,
  validateCancellationTransaction,
} from "../src/lib/batch-cancel-jobs.ts";
import { openDatabase } from "../src/lib/db.ts";
import { asStorage } from "../src/lib/store/index.ts";
import type { RpcLike } from "../src/lib/stellar.ts";
import { Sep10Auth } from "../src/routes/auth.ts";

const merchant = Keypair.random();
const subscriptionId = StrKey.encodeContract(Buffer.alloc(32, 12));
const otherMerchant = Keypair.random().publicKey();
const jwtSecret = "batch-cancel-test-jwt-secret-32chars";
const issuer = "https://api.payflow.example/api/testnet/auth";
const database = openDatabase(":memory:");
const storage = asStorage(database);
const network: NetworkConfig = {
  name: "testnet",
  rpcUrl: "https://rpc.invalid",
  networkPassphrase: Networks.TESTNET,
  planRegistryId: StrKey.encodeContract(Buffer.alloc(32, 14)),
  vaultId: StrKey.encodeContract(Buffer.alloc(32, 15)),
  subscriptionId,
  startLedger: 0,
  databasePath: ":memory:",
};
const config = { CORS_ORIGIN: "*" } as unknown as Config;
const auth = new Sep10Auth({
  signingKey: Keypair.random().secret(),
  jwtSecret,
  homeDomain: "payflow.example",
  webAuthDomain: "api.payflow.example",
  networkPassphrase: Networks.TESTNET,
  issuer,
  tokenTtlS: 900,
  loadAccount: async () => ({ signers: [], mediumThreshold: 1 }),
  refreshTtlS: 86_400,
  db: storage,
});
let server: Server;
let base = "";
let submitted = 0;
const submittedSequences: string[] = [];

function forgeJwt(account: string): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(JSON.stringify({
    iss: issuer,
    sub: account,
    iat: now,
    exp: now + 900,
    jti: `${account}-${now}`,
  })).toString("base64url");
  const body = `${header}.${payload}`;
  const signature = createHmac("sha256", jwtSecret).update(body).digest("base64url");
  return `${body}.${signature}`;
}

before(async () => {
  const rpc = {
    sendTransaction: async (tx: { hash(): Uint8Array; sequence: string }) => {
      submitted += 1;
      submittedSequences.push(tx.sequence);
      return { status: "PENDING", hash: Buffer.from(tx.hash()).toString("hex") };
    },
    getTransaction: async () => ({ status: "SUCCESS" }),
  } as unknown as RpcLike;
  const app = createApp([{ config: network, db: database, auth, transactionRpc: rpc }], config);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      const address = server.address();
      base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
      resolve();
    });
  });
});

after(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
  await database.close();
});

function signedTransaction(
  key: Keypair,
  contract = subscriptionId,
  mandateId = 12n,
  sign = true,
  argumentMerchant = key.publicKey(),
  sequence = "1",
): string {
  const tx = new TransactionBuilder(new Account(key.publicKey(), sequence), {
    fee: "100",
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(Operation.invokeContractFunction({
      contract,
      function: "end_mandate",
      args: [
        nativeToScVal(argumentMerchant, { type: "address" }),
        nativeToScVal(mandateId, { type: "u64" }),
      ],
    }))
    .setTimeout(300)
    .build();
  if (sign) tx.sign(key);
  return tx.toXDR();
}

test("validates a merchant-signed end_mandate transaction for the expected contract and mandate", () => {
  const transaction = signedTransaction(merchant);
  assert.equal(
    validateCancellationTransaction(
      { mandateId: 12, transaction },
      merchant.publicKey(),
      subscriptionId,
      Networks.TESTNET,
    ),
    transaction,
  );
});

test("rejects unsigned, wrong-signer, wrong-contract, wrong-mandate and invalid-network transactions", () => {
  const valid = signedTransaction(merchant);
  const unsigned = signedTransaction(merchant, subscriptionId, 12n, false);
  const wrongSigner = signedTransaction(Keypair.random());
  const wrongContract = signedTransaction(merchant, StrKey.encodeContract(Buffer.alloc(32, 13)));
  const wrongMandate = signedTransaction(merchant, subscriptionId, 13n);
  const wrongAccountArgument = signedTransaction(merchant, subscriptionId, 12n, true, otherMerchant);

  for (const transaction of [
    unsigned,
    wrongSigner,
    wrongContract,
    wrongMandate,
    wrongAccountArgument,
  ]) {
    assert.throws(
      () => validateCancellationTransaction(
        { mandateId: 12, transaction },
        merchant.publicKey(),
        subscriptionId,
        Networks.TESTNET,
      ),
      InvalidCancellationTransaction,
    );
  }
  assert.throws(
    () => validateCancellationTransaction(
      { mandateId: 12, transaction: valid },
      merchant.publicKey(),
      subscriptionId,
      Networks.PUBLIC,
    ),
    InvalidCancellationTransaction,
  );
});

test("batch cancellation requires a deprecated owned plan, exact active coverage and a scoped credential", async () => {
  database.prepare(
    "INSERT INTO plans (id, merchant, name, token, amount, period, active, ledger) VALUES (1, ?, 'Plan', 'native', '100', 60, 1, 1)",
  ).run(merchant.publicKey());
  for (const id of [12, 13]) {
    database.prepare(
      "INSERT INTO mandates (id, subscriber, merchant, plan_id, amount, period, next_charge, ledger) VALUES (?, ?, ?, 1, '100', 60, 0, 1)",
    ).run(id, Keypair.random().publicKey(), merchant.publicKey());
  }
  const jwt = forgeJwt(merchant.publicKey());
  const headers = (token: string) => ({
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
  });
  const post = (token: string, transactions: Array<{ mandateId: number; transaction: string }>) =>
    fetch(`${base}/api/plans/1/mandates/cancel-all`, {
      method: "POST",
      headers: headers(token),
      body: JSON.stringify({ transactions }),
    });
  const transactions = [
    { mandateId: 13, transaction: signedTransaction(merchant, subscriptionId, 13n, true, merchant.publicKey(), "2") },
    { mandateId: 12, transaction: signedTransaction(merchant, subscriptionId, 12n, true, merchant.publicKey(), "1") },
  ];

  assert.equal((await post(jwt, transactions)).status, 409);
  database.prepare("UPDATE plans SET active = 0 WHERE id = 1").run();
  assert.equal((await post(jwt, transactions.slice(0, 1))).status, 400);
  assert.equal((await post(jwt, Array.from({ length: 150 }, () => transactions[0]!))).status, 400);

  const createKey = async (scopes: string[]) => {
    const response = await fetch(`${base}/api/merchants/${merchant.publicKey()}/keys`, {
      method: "POST",
      headers: headers(jwt),
      body: JSON.stringify({ scopes }),
    });
    assert.equal(response.status, 201);
    return (await response.json() as { key: string }).key;
  };
  const readKey = await createKey(["read"]);
  assert.equal((await post(readKey, transactions)).status, 403);
  const writeKey = await createKey(["mandates:write"]);
  const invalid = [...transactions];
  invalid[1] = { mandateId: 13, transaction: signedTransaction(Keypair.random(), subscriptionId, 13n) };
  assert.equal((await post(writeKey, invalid)).status, 400);
  assert.equal((await post(writeKey, [
    transactions[0]!,
    { mandateId: 12, transaction: signedTransaction(merchant, subscriptionId, 12n, true, merchant.publicKey(), "2") },
  ])).status, 400);

  const accepted = await post(writeKey, transactions);
  assert.equal(accepted.status, 202);
  const { jobId } = await accepted.json() as { jobId: string };
  const denied = await fetch(`${base}/api/jobs/${jobId}`, {
    headers: headers(forgeJwt(otherMerchant)),
  });
  assert.equal(denied.status, 404);
  assert.equal((await fetch(`${base}/api/jobs/${jobId}`, { headers: headers(readKey) })).status, 403);

  let job: { status: string; transactions: Array<{ status: string }> } | undefined;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const response = await fetch(`${base}/api/jobs/${jobId}`, { headers: headers(writeKey) });
    assert.equal(response.status, 200);
    job = await response.json() as typeof job;
    if (job?.status === "completed") break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(job?.status, "completed");
  assert.deepEqual(job?.transactions.map((transaction) => transaction.status), ["completed", "completed"]);
  assert.equal(submitted, 2);
  assert.deepEqual(submittedSequences, ["2", "3"]);
});
