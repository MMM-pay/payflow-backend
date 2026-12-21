import assert from "node:assert/strict";
import { test, describe } from "node:test";
import { openDatabase } from "../src/lib/db.ts";
import { asStorage } from "../src/lib/store/index.ts";
import {
  EXPORT_SCHEMA,
  EXPORT_SCHEMA_VERSION,
  exportMerchant,
} from "../src/lib/merchant-export.ts";
import { planCli, runCli } from "../src/cmd/cli.ts";
import type { Config, NetworkConfig } from "../src/config.ts";
import { testAddress } from "./addresses.ts";

const MERCHANT = testAddress(80);
const OTHER = testAddress(81);
const SUBSCRIBER = testAddress(82);
const TOKEN = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const AT = new Date("2026-01-02T03:04:05.000Z");

interface ExportDoc {
  schema: string;
  schemaVersion: number;
  network: string;
  merchant: string;
  exportedAt: string;
  profile: Record<string, unknown> | null;
  plans: { id: number; merchant: string }[];
  mandates: { id: number; merchant: string; amount: string }[];
  charges: { tx_hash: string; mandate_id: number; merchant: string; amount: string }[];
  analytics: { churnEvents: { mandate_id: number; slot: string; merchant: string }[] };
}

function seed(mandates: number, chargesPerMandate: number) {
  const db = openDatabase(":memory:");
  for (const [id, merchant] of [[1, MERCHANT], [2, OTHER]] as const) {
    db.prepare(
      `INSERT INTO plans (id, merchant, name, token, amount, period, active, ledger)
       VALUES (?, ?, 'plan', ?, '1000', 60, 1, 1)`,
    ).run(id, merchant, TOKEN);
  }
  db.prepare("INSERT INTO merchant_profiles (merchant, name, url, ledger) VALUES (?, 'Acme', 'https://acme.test', 5)").run(MERCHANT);
  for (let id = 1; id <= mandates; id += 1) {
    db.prepare(
      `INSERT INTO mandates (id, subscriber, merchant, plan_id, amount, period, next_charge, ledger)
       VALUES (?, ?, ?, 1, '100000000000000000000', 60, 1000, 1)`,
    ).run(id, SUBSCRIBER, MERCHANT);
    db.prepare("INSERT INTO mandate_events (mandate_id, slot, merchant, kind, at, ledger) VALUES (?, 'start', ?, 'started', 10, 1)").run(id, MERCHANT);
    db.prepare("INSERT INTO mandate_events (mandate_id, slot, merchant, kind, at, ledger) VALUES (?, 'departure', ?, 'cancelled', 20, 2)").run(id, MERCHANT);
    for (let c = 1; c <= chargesPerMandate; c += 1) {
      db.prepare(
        `INSERT INTO charges (tx_hash, mandate_id, subscriber, merchant, amount, fee, charges_made, next_charge, ledger, created_at)
         VALUES (?, ?, ?, ?, '1000', '10', ?, 0, 2, 1000)`,
      ).run(`tx-${id}-${c}`, id, SUBSCRIBER, MERCHANT, c);
    }
  }
  // Another merchant's rows must never appear in MERCHANT's export.
  db.prepare(
    `INSERT INTO mandates (id, subscriber, merchant, plan_id, amount, period, next_charge, ledger)
     VALUES (900, ?, ?, 2, '5', 60, 1000, 1)`,
  ).run(SUBSCRIBER, OTHER);
  db.prepare(
    `INSERT INTO charges (tx_hash, mandate_id, subscriber, merchant, amount, fee, charges_made, next_charge, ledger, created_at)
     VALUES ('tx-other', 900, ?, ?, '5', '0', 1, 0, 2, 1000)`,
  ).run(SUBSCRIBER, OTHER);
  db.prepare("INSERT INTO mandate_events (mandate_id, slot, merchant, kind, at, ledger) VALUES (900, 'start', ?, 'started', 10, 1)").run(OTHER);
  return db;
}

async function collect(db: ReturnType<typeof openDatabase>, merchant: string, pageSize?: number): Promise<string[]> {
  const lines: string[] = [];
  const options = { merchant, network: "testnet", exportedAt: AT, ...(pageSize ? { pageSize } : {}) };
  for await (const line of exportMerchant(asStorage(db), options)) lines.push(line);
  return lines;
}

describe("exportMerchant", () => {
  test("is one valid JSON document with a versioned header first", async () => {
    const db = seed(3, 2);
    const lines = await collect(db, MERCHANT);
    const doc = JSON.parse(lines.join("\n")) as ExportDoc;
    assert.deepEqual(Object.keys(doc).slice(0, 2), ["schema", "schemaVersion"]);
    assert.equal(doc.schema, EXPORT_SCHEMA);
    assert.equal(doc.schemaVersion, EXPORT_SCHEMA_VERSION);
    assert.equal(doc.network, "testnet");
    assert.equal(doc.merchant, MERCHANT);
    assert.equal(doc.exportedAt, AT.toISOString());
    assert.equal(doc.profile?.name, "Acme");
    assert.deepEqual(doc.plans.map((p) => p.id), [1]);
    assert.deepEqual(doc.mandates.map((m) => m.id), [1, 2, 3]);
    assert.equal(doc.charges.length, 6);
    assert.equal(doc.analytics.churnEvents.length, 6);
    db.close();
  });

  test("amounts stay decimal strings, never rounded through a number", async () => {
    const db = seed(1, 1);
    const doc = JSON.parse((await collect(db, MERCHANT)).join("\n")) as ExportDoc;
    assert.equal(doc.mandates[0]!.amount, "100000000000000000000");
    db.close();
  });

  test("carries only the requested merchant's rows", async () => {
    const db = seed(2, 1);
    const doc = JSON.parse((await collect(db, MERCHANT)).join("\n")) as ExportDoc;
    assert.ok(doc.plans.every((p) => p.merchant === MERCHANT));
    assert.ok(doc.mandates.every((m) => m.merchant === MERCHANT));
    assert.ok(doc.charges.every((c) => c.merchant === MERCHANT));
    assert.ok(doc.analytics.churnEvents.every((e) => e.merchant === MERCHANT));
    assert.ok(!doc.mandates.some((m) => m.id === 900));
    const other = JSON.parse((await collect(db, OTHER)).join("\n")) as ExportDoc;
    assert.deepEqual(other.mandates.map((m) => m.id), [900]);
    assert.equal(other.profile, null);
    db.close();
  });

  test("a merchant with no state exports empty arrays and a null profile", async () => {
    const db = seed(0, 0);
    const doc = JSON.parse((await collect(db, testAddress(99))).join("\n")) as ExportDoc;
    assert.equal(doc.profile, null);
    assert.deepEqual(doc.plans, []);
    assert.deepEqual(doc.mandates, []);
    assert.deepEqual(doc.charges, []);
    assert.deepEqual(doc.analytics, { churnEvents: [] });
    db.close();
  });

  test("pages over every table without dropping or repeating a row", async () => {
    const db = seed(7, 3);
    const whole = JSON.parse((await collect(db, MERCHANT)).join("\n")) as ExportDoc;
    for (const pageSize of [1, 2, 3, 5, 21, 500]) {
      const paged = JSON.parse((await collect(db, MERCHANT, pageSize)).join("\n")) as ExportDoc;
      assert.deepEqual(paged, whole, `page size ${pageSize}`);
    }
    assert.equal(whole.charges.length, 21);
    assert.equal(new Set(whole.charges.map((c) => `${c.tx_hash}/${c.mandate_id}`)).size, 21);
    assert.equal(whole.analytics.churnEvents.length, 14);
    db.close();
  });

  test("streams: each row is its own line, so no line holds the whole table", async () => {
    const db = seed(4, 1);
    const lines = await collect(db, MERCHANT);
    const mandateLines = lines.filter((line) => line.startsWith("{\"id\":") && line.includes("\"plan_id\""));
    assert.equal(mandateLines.length, 4);
    assert.ok(lines.length > 10);
    // The first line is emitted before any table is read.
    const iterator = exportMerchant(asStorage(db), { merchant: MERCHANT, network: "n", exportedAt: AT });
    assert.equal((await iterator.next()).value, "{");
    await iterator.return(undefined);
    db.close();
  });

  test("the export can be re-inserted: rows round-trip into a fresh projection", async () => {
    const db = seed(3, 2);
    const doc = JSON.parse((await collect(db, MERCHANT)).join("\n")) as ExportDoc;
    const copy = openDatabase(":memory:");
    for (const row of doc.mandates as unknown as Record<string, unknown>[]) {
      copy
        .prepare(
          "INSERT INTO mandates (id, subscriber, merchant, plan_id, amount, period, next_charge, ledger) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          ...([row.id, row.subscriber, row.merchant, row.plan_id, row.amount, row.period, row.next_charge, row.ledger] as never[]),
        );
    }
    const count = copy.prepare("SELECT COUNT(*) AS n FROM mandates").get() as { n: number };
    assert.equal(count.n, 3);
    copy.close();
    db.close();
  });
});

const CONTRACT = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const network: NetworkConfig = {
  name: "testnet",
  rpcUrl: "https://rpc.invalid",
  networkPassphrase: "Test SDF Network ; September 2015",
  planRegistryId: CONTRACT,
  vaultId: CONTRACT,
  subscriptionId: CONTRACT,
  startLedger: 0,
  databasePath: ":memory:",
};

async function cli(argv: string[]): Promise<{ code: number; stdout: string; stderr: string; closed: boolean }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  let closed = false;
  const code = await runCli(argv, {
    config: {} as unknown as Config,
    networks: [network],
    now: () => Math.floor(AT.getTime() / 1000),
    openDb: () => {
      const db = seed(2, 1);
      const close = db.close.bind(db);
      db.close = () => {
        closed = true;
        close();
      };
      return db;
    },
    write: (line) => stdout.push(line),
    writeError: (line) => stderr.push(line),
  });
  return { code, stdout: stdout.join("\n"), stderr: stderr.join("\n"), closed };
}

describe("cli export", () => {
  test("writes the merchant's state as one JSON document and closes the database", async () => {
    const result = await cli(["export", "--merchant", MERCHANT]);
    assert.equal(result.code, 0, result.stderr);
    const doc = JSON.parse(result.stdout) as ExportDoc;
    assert.equal(doc.schema, EXPORT_SCHEMA);
    assert.equal(doc.network, "testnet");
    assert.equal(doc.exportedAt, AT.toISOString());
    assert.deepEqual(doc.mandates.map((m) => m.id), [1, 2]);
    assert.equal(result.closed, true);
  });

  test("accepts --merchant=<address>", async () => {
    const result = await cli(["export", `--merchant=${MERCHANT}`]);
    assert.equal(result.code, 0);
    assert.equal((JSON.parse(result.stdout) as ExportDoc).merchant, MERCHANT);
  });

  test("--json changes nothing: the output is JSON either way", async () => {
    const plain = await cli(["export", "--merchant", MERCHANT]);
    const json = await cli(["export", "--merchant", MERCHANT, "--json"]);
    assert.equal(json.stdout, plain.stdout);
  });

  test("requires --merchant", async () => {
    const result = await cli(["export"]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /--merchant <address> is required/);
    assert.equal(result.stdout, "");
  });

  test("refuses a value that is not a Stellar address", async () => {
    const result = await cli(["export", "--merchant", "not-an-address"]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /must be a Stellar address/);
    assert.equal(result.stdout, "");
  });

  test("refuses a stray positional argument", async () => {
    const result = await cli(["export", MERCHANT]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /takes 0 argument/);
  });

  test("is listed in the help with its option", () => {
    const overview = planCli(["--help"]);
    assert.match(overview.kind === "help" ? overview.text : "", /\bexport\b/);
    const plan = planCli(["export", "--help"]);
    assert.equal(plan.kind, "help");
    const text = plan.kind === "help" ? plan.text : "";
    assert.match(text, /npm run cli -- export/);
    assert.match(text, /--merchant/);
    assert.match(text, /schemaVersion/);
  });
});
