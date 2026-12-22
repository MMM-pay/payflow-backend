import assert from "node:assert/strict";
import { test, describe } from "node:test";
import { Account, FeeBumpTransaction, Keypair, Transaction, rpc } from "@stellar/stellar-sdk";
import { loadConfig } from "../src/config.ts";
import type { Config } from "../src/config.ts";
import { openDatabase } from "../src/lib/db.ts";
import { Keeper, type KeeperRpc } from "../src/keeper.ts";

const CONTRACT = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const MERCHANT = "GB343X4K4TIYARSAAQZ55RIZY2YLFNOQCM3LNQSRBV56TMVGIF55WCOH";
const SUBSCRIBER = "GAIJKXL3Q45ZR32QRDVPUDD4DPLT5GYCHJFESQPHHWJRYX4YZCG25JJR";
const BASE = {
  PLAN_REGISTRY_ID: CONTRACT,
  VAULT_ID: CONTRACT,
  SUBSCRIPTION_ID: CONTRACT,
};

function testConfig(overrides: Record<string, unknown> = {}): Config {
  return {
    PLAN_REGISTRY_ID: CONTRACT,
    VAULT_ID: CONTRACT,
    SUBSCRIPTION_ID: CONTRACT,
    NETWORK_PASSPHRASE: "Test SDF Network ; September 2015",
    KEEPER_SECRET: Keypair.random().secret(),
    KEEPER_FEE_PERCENTILE: "90",
    KEEPER_MAX_FEE: "100000",
    KEEPER_BATCH: false,
    KEEPER_BATCH_SIZE: 10,
    KEEPER_BACKOFF_JITTER: 0,
    ...overrides,
  } as unknown as Config;
}

describe("KEEPER_FEE_ACCOUNT configuration", () => {
  test("is unset by default and accepts a Stellar account address", () => {
    assert.equal(loadConfig({ ...BASE }).KEEPER_FEE_ACCOUNT, undefined);
    assert.equal(loadConfig({ ...BASE, KEEPER_FEE_ACCOUNT: "" }).KEEPER_FEE_ACCOUNT, undefined);
    const account = Keypair.random().publicKey();
    assert.equal(
      loadConfig({ ...BASE, KEEPER_FEE_ACCOUNT: account }).KEEPER_FEE_ACCOUNT,
      account,
    );
  });

  test("rejects a malformed address, a contract id and a secret seed", () => {
    assert.throws(
      () => loadConfig({ ...BASE, KEEPER_FEE_ACCOUNT: "not-an-address" }),
      /KEEPER_FEE_ACCOUNT/,
    );
    assert.throws(
      () => loadConfig({ ...BASE, KEEPER_FEE_ACCOUNT: CONTRACT }),
      /KEEPER_FEE_ACCOUNT/,
    );
    assert.throws(
      () => loadConfig({ ...BASE, KEEPER_FEE_ACCOUNT: Keypair.random().secret() }),
      /KEEPER_FEE_ACCOUNT/,
    );
  });
});

function feeAccountRpc(
  submitted: Array<Transaction | FeeBumpTransaction>,
  options: { missingFeeAccount?: boolean } = {},
): KeeperRpc {
  return {
    getFeeStats: async () => ({ sorobanInclusionFee: { p90: "1000" } }) as never,
    getAccount: async (address: string) => new Account(address, "1") as never,
    prepareTransaction: async (tx) => tx as Transaction,
    sendTransaction: async (tx) => {
      submitted.push(tx);
      return {
        status: "PENDING",
        hash: Buffer.from((tx as Transaction).hash()).toString("hex"),
      } as never;
    },
    getTransaction: async () =>
      ({ status: rpc.Api.GetTransactionStatus.SUCCESS }) as never,
    ...(options.missingFeeAccount
      ? { getLedgerEntries: async () => ({ entries: [], latestLedger: 1 }) as never }
      : {}),
  };
}

describe("keeper fee-paying account (#449)", () => {
  test("wraps a charge in a fee bump whose fee source is KEEPER_FEE_ACCOUNT", async () => {
    const signer = Keypair.random();
    const feeAccount = Keypair.random().publicKey();
    const config = testConfig({
      KEEPER_SECRET: signer.secret(),
      KEEPER_FEE_ACCOUNT: feeAccount,
    });
    const db = openDatabase(":memory:");
    const submitted: Array<Transaction | FeeBumpTransaction> = [];
    const keeper = new Keeper(db, feeAccountRpc(submitted), config);

    const result = await keeper.settle(7, 1_000n);

    assert.equal(result.status, "settled");
    assert.equal(submitted.length, 1);
    const sent = submitted[0]!;
    assert.ok(sent instanceof FeeBumpTransaction, "the submitted transaction is a fee bump");
    assert.equal(sent.feeSource, feeAccount, "the configured account pays the fee");
    assert.equal(
      sent.innerTransaction.source,
      signer.publicKey(),
      "the signing key remains the inner transaction source",
    );
    assert.equal(sent.innerTransaction.signatures.length, 1);
    assert.equal(sent.signatures.length, 1);
  });

  test("without KEEPER_FEE_ACCOUNT the plain transaction source pays the fee", async () => {
    const signer = Keypair.random();
    const config = testConfig({ KEEPER_SECRET: signer.secret() });
    const db = openDatabase(":memory:");
    const submitted: Array<Transaction | FeeBumpTransaction> = [];
    const keeper = new Keeper(db, feeAccountRpc(submitted), config);

    const result = await keeper.settle(8, 1_000n);

    assert.equal(result.status, "settled");
    const sent = submitted[0]!;
    assert.ok(sent instanceof Transaction, "no fee bump without a fee account");
    assert.equal(sent.source, signer.publicKey());
  });

  test("a missing fee account skips the pass without submitting a charge", async () => {
    const signer = Keypair.random();
    const feeAccount = Keypair.random().publicKey();
    const config = testConfig({
      KEEPER_SECRET: signer.secret(),
      KEEPER_FEE_ACCOUNT: feeAccount,
    });
    const db = openDatabase(":memory:");
    db.prepare(
      `INSERT INTO mandates (id, subscriber, merchant, plan_id, amount, period, next_charge, status, ledger)
       VALUES (1, ?, ?, 1, '10', 60, 1, 'Active', 1)`,
    ).run(SUBSCRIBER, MERCHANT);
    const submitted: Array<Transaction | FeeBumpTransaction> = [];
    const keeper = new Keeper(
      db,
      feeAccountRpc(submitted, { missingFeeAccount: true }),
      config,
    );

    const results = await keeper.tick(1_000);

    assert.deepEqual(results, []);
    assert.equal(submitted.length, 0);
    assert.equal(keeper.passHistory()[0]?.attempted, 0);
  });

  test("charge_many is also submitted as a fee bump", async () => {
    const signer = Keypair.random();
    const feeAccount = Keypair.random().publicKey();
    const config = testConfig({
      KEEPER_SECRET: signer.secret(),
      KEEPER_FEE_ACCOUNT: feeAccount,
      KEEPER_BATCH: true,
    });
    const db = openDatabase(":memory:");
    const submitted: Array<Transaction | FeeBumpTransaction> = [];
    const keeper = new Keeper(db, feeAccountRpc(submitted), config);

    // Two due mandates with no plan token are charged through charge_many.
    db.prepare(
      `INSERT INTO mandates (id, subscriber, merchant, plan_id, amount, period, next_charge, status, ledger)
       VALUES (1, ?, ?, 1, '10', 60, 1, 'Active', 1), (2, ?, ?, 1, '10', 60, 1, 'Active', 1)`,
    ).run(SUBSCRIBER, MERCHANT, SUBSCRIBER, MERCHANT);
    const batch = await keeper.tick(1_000);
    assert.equal(batch.length, 2);
    assert.equal(submitted.length, 1);
    const sent = submitted[0]!;
    assert.ok(sent instanceof FeeBumpTransaction);
    assert.equal(sent.feeSource, feeAccount);
    assert.equal(sent.innerTransaction.source, signer.publicKey());
  });
});
