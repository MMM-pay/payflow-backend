import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { nativeToScVal, rpc } from "@stellar/stellar-sdk";
import type { NetworkConfig } from "../src/config.ts";
import { openDatabase } from "../src/lib/db.ts";
import { reindex } from "../src/lib/reindex.ts";
import { Indexer, type IndexerRpc } from "../src/indexer.ts";
import { testAddress } from "./addresses.ts";

const MERCHANT = "GB343X4K4TIYARSAAQZ55RIZY2YLFNOQCM3LNQSRBV56TMVGIF55WCOH";
const SUBSCRIBER = "GAIJKXL3Q45ZR32QRDVPUDD4DPLT5GYCHJFESQPHHWJRYX4YZCG25JJR";
const OTHER_SUBSCRIBER = testAddress(77);
const CONTRACT = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

const dir = mkdtempSync(join(tmpdir(), "payflow-reindex-parity-"));
after(() => rmSync(dir, { recursive: true, force: true }));

let n = 0;
function dbPath(): string {
  n += 1;
  return join(dir, `parity-${n}.db`);
}

function net(databasePath: string, startLedger = 100): NetworkConfig {
  return {
    name: "testnet",
    rpcUrl: "https://rpc.invalid",
    networkPassphrase: "Test SDF Network ; September 2015",
    planRegistryId: CONTRACT,
    vaultId: CONTRACT,
    subscriptionId: CONTRACT,
    startLedger,
    databasePath,
  };
}

/** A raw RPC event in the shape decodeEvent consumes. */
function rawEvent(
  name: string,
  ledger: number,
  id: string,
  topics: unknown[],
  data: unknown,
  closeTime: string,
  contractId = CONTRACT,
): rpc.Api.EventResponse {
  return {
    ledger,
    ledgerClosedAt: closeTime,
    id,
    txHash: `tx-${id}`,
    contractId,
    topic: [
      nativeToScVal(name, { type: "symbol" }),
      ...topics.map((topic) => topic as never),
    ],
    value: data as never,
  } as unknown as rpc.Api.EventResponse;
}

const address = (value: string) => nativeToScVal(value, { type: "address" });
const u64 = (value: bigint) => nativeToScVal(value, { type: "u64" });
const map = (value: Record<string, unknown>, type: Record<string, [string, string]>) =>
  nativeToScVal(value, { type: type as never });

/** A known event history that exercises every projection handler. */
function seededEvents(): rpc.Api.EventResponse[] {
  const events: rpc.Api.EventResponse[] = [];
  let ledger = 110;
  const at = () => `2025-01-01T00:${String(ledger - 100).padStart(2, "0")}:00Z`;
  const push = (name: string, id: string, topics: unknown[], data: unknown, contractId = CONTRACT) => {
    events.push(rawEvent(name, ledger, id, topics, data, at(), contractId));
    ledger += 1;
  };

  push("plan_created", "plan-1", [address(MERCHANT), u64(1n)], map(
    { token: CONTRACT, amount: 10_000_000n, period: 2_592_000n, name: "Pro Monthly" },
    { token: ["symbol", "address"], amount: ["symbol", "i128"], period: ["symbol", "u64"], name: ["symbol", "string"] },
  ));
  push("plan_created", "plan-2", [address(MERCHANT), u64(2n)], map(
    { token: CONTRACT, amount: 25_000_000n, period: 2_592_000n, name: "Scale Monthly" },
    { token: ["symbol", "address"], amount: ["symbol", "i128"], period: ["symbol", "u64"], name: ["symbol", "string"] },
  ));
  push("profile_updated", "profile-1", [address(MERCHANT)], map(
    { name: "Pro Merchant", url: "https://pro.example" },
    { name: ["symbol", "string"], url: ["symbol", "string"] },
  ));
  push("subscribed", "sub-1", [u64(1n), address(SUBSCRIBER), address(MERCHANT)], map(
    { plan_id: 1n, amount: 10_000_000n, period: 2_592_000n, next_charge: 1_800_000_000n, max_charges: 0, fee_bps: 100 },
    {
      plan_id: ["symbol", "u64"], amount: ["symbol", "i128"], period: ["symbol", "u64"],
      next_charge: ["symbol", "timepoint"], max_charges: ["symbol", "u32"], fee_bps: ["symbol", "u32"],
    },
  ));
  push("subscribed", "sub-2", [u64(2n), address(MERCHANT), address(MERCHANT)], map(
    { plan_id: 2n, amount: 25_000_000n, period: 2_592_000n, next_charge: 1_800_000_000n, max_charges: 0, fee_bps: 100 },
    {
      plan_id: ["symbol", "u64"], amount: ["symbol", "i128"], period: ["symbol", "u64"],
      next_charge: ["symbol", "timepoint"], max_charges: ["symbol", "u32"], fee_bps: ["symbol", "u32"],
    },
  ));
  push("deposit", "deposit-1", [address(SUBSCRIBER), address(CONTRACT), address(MERCHANT)], map(
    { amount: 50_000_000n, balance: 50_000_000n },
    { amount: ["symbol", "i128"], balance: ["symbol", "i128"] },
  ), CONTRACT);
  push("charged", "charge-1", [u64(1n), address(SUBSCRIBER), address(MERCHANT)], map(
    { amount: 9_900_000n, fee: 100_000n, charges_made: 1, next_charge: 1_802_592_000n },
    {
      amount: ["symbol", "i128"], fee: ["symbol", "i128"],
      charges_made: ["symbol", "u32"], next_charge: ["symbol", "timepoint"],
    },
  ));
  push("debit", "debit-1", [address(SUBSCRIBER), address(CONTRACT), address(MERCHANT)], map(
    { amount: 9_900_000n, balance: 40_100_000n },
    { amount: ["symbol", "i128"], balance: ["symbol", "i128"] },
  ));
  push("pause_changed", "pause-1", [u64(1n), address(SUBSCRIBER)], map(
    { paused: true },
    { paused: ["symbol", "boolean"] },
  ));
  push("pause_changed", "resume-1", [u64(1n), address(SUBSCRIBER)], map(
    { paused: false },
    { paused: ["symbol", "boolean"] },
  ));
  push("charged", "charge-2", [u64(1n), address(SUBSCRIBER), address(MERCHANT)], map(
    { amount: 9_900_000n, fee: 100_000n, charges_made: 2, next_charge: 1_805_184_000n },
    {
      amount: ["symbol", "i128"], fee: ["symbol", "i128"],
      charges_made: ["symbol", "u32"], next_charge: ["symbol", "timepoint"],
    },
  ));
  push("cancelled", "cancel-1", [u64(1n), address(SUBSCRIBER)], map(
    { charges_made: 2 },
    { charges_made: ["symbol", "u32"] },
  ));
  push("mandate_ended", "ended-1", [u64(2n), address(MERCHANT)], map(
    { subscriber: MERCHANT, charges_made: 0 },
    { subscriber: ["symbol", "address"], charges_made: ["symbol", "u32"] },
  ));
  push("subscribed", "sub-3", [u64(3n), address(SUBSCRIBER), address(MERCHANT)], map(
    { plan_id: 1n, amount: 10_000_000n, period: 2_592_000n, next_charge: 1_800_000_000n, max_charges: 2, fee_bps: 100 },
    {
      plan_id: ["symbol", "u64"], amount: ["symbol", "i128"], period: ["symbol", "u64"],
      next_charge: ["symbol", "timepoint"], max_charges: ["symbol", "u32"], fee_bps: ["symbol", "u32"],
    },
  ));
  // Two lifecycle events in one ledger with ids in the reverse of chain order.
  // The projection must be the same whatever order the events arrive in.
  events.push(rawEvent("pause_changed", ledger, "z-pause", [u64(3n), address(SUBSCRIBER)], map(
    { paused: true },
    { paused: ["symbol", "boolean"] },
  ), at()));
  events.push(rawEvent("cancelled", ledger, "a-cancel", [u64(3n), address(SUBSCRIBER)], map(
    { charges_made: 2 },
    { charges_made: ["symbol", "u32"] },
  ), at()));
  ledger += 1;
  push("mandate_completed", "completed-1", [u64(3n), address(SUBSCRIBER)], map(
    { charges_made: 2 },
    { charges_made: ["symbol", "u32"] },
  ));
  push("fee_changed", "fee-1", [address(MERCHANT)], map(
    { old_fee_bps: 100, new_fee_bps: 125 },
    { old_fee_bps: ["symbol", "u32"], new_fee_bps: ["symbol", "u32"] },
  ));
  push("plan_status_changed", "status-1", [address(MERCHANT), u64(2n)], map(
    { active: false },
    { active: ["symbol", "boolean"] },
  ));
  push("withdraw", "withdraw-1", [address(OTHER_SUBSCRIBER), address(CONTRACT), address(MERCHANT)], map(
    { amount: 5_000_000n, balance: 10_000_000n },
    { amount: ["symbol", "i128"], balance: ["symbol", "i128"] },
  ));
  push("contract_upgraded", "upgrade-1", [address(MERCHANT)], map(
    { new_wasm_hash: Buffer.from("ab".repeat(32), "hex") },
    { new_wasm_hash: ["symbol", "bytes"] },
  ));

  return events;
}

function fakeRpc(events: rpc.Api.EventResponse[], latest: number): IndexerRpc {
  return {
    getLatestLedger: async () => ({ sequence: latest }) as never,
    getHealth: async () => ({ oldestLedger: 1, latestLedger: latest }) as never,
    getEvents: async (request: Record<string, unknown>) => {
      const start = (request.startLedger as number | undefined) ?? 0;
      const end = (request.endLedger as number | undefined) ?? Infinity;
      const page = request.cursor === undefined
        ? events.filter((event) => event.ledger >= start && event.ledger < end)
        : [];
      return { events: page, cursor: "end", latestLedger: latest } as never;
    },
  } as unknown as IndexerRpc;
}

const TABLES = [
  "cursor",
  "plans",
  "plan_active_subscribers",
  "plan_subscriber_counts",
  "mandates",
  "charges",
  "vault_events",
  "fee_history",
  "mandate_events",
  "mandate_timeline",
  "contract_upgrades",
  "merchant_profiles",
] as const;

/** Columns whose value is wall-clock time, not chain-derived state. */
const TIMESTAMP_COLUMNS = new Set(["created_at", "updated_at"]);

/** The whole projection as one deterministic string, timestamps excluded. */
function snapshot(database: ReturnType<typeof openDatabase>): string {
  const tables: Record<string, string[]> = {};
  for (const table of TABLES) {
    // Table names come from the fixed list above, never from input.
    // eslint-disable-next-line no-restricted-syntax
    const rows = database.prepare(`SELECT * FROM ${table}`).all() as Record<string, unknown>[];
    tables[table] = rows
      .map((row) =>
        JSON.stringify(
          Object.keys(row)
            .filter((key) => !TIMESTAMP_COLUMNS.has(key))
            .sort()
            .map((key) => [key, row[key]]),
        ),
      )
      .sort();
  }
  return JSON.stringify(tables);
}

describe("reindex projection parity", () => {
  test("seeded events, a local rebuild and a fresh reindex give byte-for-byte identical projections", async () => {
    const events = seededEvents();
    const rpc = fakeRpc(events, 200);

    const incremental = openDatabase(":memory:");
    let expected: string;
    try {
      const indexer = new Indexer(incremental, rpc, net(":memory:", 100));
      await indexer.ready;
      const applied = await indexer.catchUp();
      assert.ok(applied > 0, "the seeded events projected");
      expected = snapshot(incremental);

      const rebuiltCount = await indexer.rebuildProjections();
      assert.ok(rebuiltCount > 0, "the local rebuild replayed the retained events");
      assert.equal(snapshot(incremental), expected, "a triggered rebuild matches the seeded projection");
    } finally {
      incremental.close();
    }

    const path = dbPath();
    const result = await reindex(net(path, 100), rpc, new Date("2026-01-01T00:00:00Z"));
    assert.equal(result.backup, null);
    assert.ok(result.events > 0, "the fresh index applied the seeded events");

    const fresh = openDatabase(path);
    try {
      assert.equal(snapshot(fresh), expected, "a fresh index matches the seeded projection");
    } finally {
      fresh.close();
    }
  });
});
