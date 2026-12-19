import assert from "node:assert/strict";
import { test, describe } from "node:test";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { openDatabase, writeCursor } from "../src/lib/db.ts";
import { logger } from "../src/lib/logger.ts";
import { planCli, runCli, type CliDeps, type CliRpc } from "../src/cmd/cli.ts";
import type { Config, NetworkConfig } from "../src/config.ts";

logger.level = "silent";

const CONTRACT = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

const config = {
  PLAN_REGISTRY_ID: CONTRACT,
  VAULT_ID: CONTRACT,
  SUBSCRIPTION_ID: CONTRACT,
  PORT: 8080,
} as unknown as Config;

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

const healthyRpc = (): CliRpc =>
  ({ getHealth: async () => ({ latestLedger: 500, oldestLedger: 1 }) }) as unknown as CliRpc;
const downRpc = (): CliRpc =>
  ({
    getHealth: async () => {
      throw new Error("rpc unreachable");
    },
  }) as unknown as CliRpc;

async function withApi(status: number, run: (url: string) => Promise<void>): Promise<void> {
  const server = createServer((_req, res) => {
    res.statusCode = status;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ status: "ok", network: "testnet" }));
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    server.close();
  }
}

async function check(argv: string[], deps: Partial<CliDeps> = {}) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runCli(["check", ...argv], {
    config,
    networks: [network],
    openDb: () => {
      const db = openDatabase(":memory:");
      writeCursor(db, 42);
      return db;
    },
    rpc: healthyRpc,
    ...deps,
    write: (line) => stdout.push(line),
    writeError: (line) => stderr.push(line),
  });
  return { code, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
}

describe("cli check", () => {
  test("is listed and documented", () => {
    const overview = planCli(["--help"]);
    assert.match(overview.kind === "help" ? overview.text : "", /\bcheck\b/);
    const help = planCli(["check", "--help"]);
    assert.equal(help.kind, "help");
    const text = help.kind === "help" ? help.text : "";
    assert.match(text, /--api/);
    assert.match(text, /--json/);
    assert.match(text, /init container/);
  });

  test("exits 0 when the API, database and RPC are all reachable", async () => {
    await withApi(200, async (url) => {
      const result = await check(["--api", url]);
      assert.equal(result.code, 0);
      assert.match(result.stdout, /^api:\s+OK\s+.*\/health — ok on testnet$/m);
      assert.match(result.stdout, /^database:\s+OK/m);
      assert.match(result.stdout, /^rpc:\s+OK/m);
      assert.match(result.stdout, /^check:\s+ok$/m);
      assert.equal(result.stderr, "");
    });
  });

  test("exits 1 and names the unreachable API", async () => {
    // Nothing listens on port 1.
    const result = await check(["--api", "http://127.0.0.1:1"]);
    assert.equal(result.code, 1);
    assert.match(result.stdout, /^api:\s+FAIL\s+.*unreachable/m);
    assert.match(result.stdout, /^database:\s+OK/m);
    assert.match(result.stdout, /^check:\s+failed: api unreachable$/m);
  });

  test("an API answering with an error status is a failure", async () => {
    await withApi(503, async (url) => {
      const result = await check(["--api", url]);
      assert.equal(result.code, 1);
      assert.match(result.stdout, /^api:\s+FAIL/m);
    });
  });

  test("reports every failure at once when the database and RPC are down too", async () => {
    const result = await check(["--api", "http://127.0.0.1:1"], {
      rpc: downRpc,
      openDb: () => {
        throw new Error("unable to open database file");
      },
    });
    assert.equal(result.code, 1);
    assert.match(result.stdout, /^database:\s+FAIL\s+.*cannot open: unable to open database file/m);
    assert.match(result.stdout, /^rpc:\s+FAIL\s+.*rpc unreachable/m);
    assert.match(result.stdout, /^check:\s+failed: api, database, rpc unreachable$/m);
  });

  test("an RPC that is behind is still reachable: lag is not judged", async () => {
    await withApi(200, async (url) => {
      const result = await check(["--api", url], {
        rpc: () => ({ getHealth: async () => ({ latestLedger: 9_999_999 }) }) as unknown as CliRpc,
      });
      assert.equal(result.code, 0);
    });
  });

  test("--json is machine-readable on success and on failure", async () => {
    await withApi(200, async (url) => {
      const ok = await check(["--api", url, "--json"]);
      assert.equal(ok.code, 0);
      const body = JSON.parse(ok.stdout) as {
        network: string;
        ok: boolean;
        verdict: string;
        checks: Array<{ name: string; status: string; detail: string }>;
      };
      assert.equal(body.network, "testnet");
      assert.equal(body.ok, true);
      assert.equal(body.verdict, "ok");
      assert.deepEqual(body.checks.map((c) => [c.name, c.status]), [
        ["api", "ok"],
        ["database", "ok"],
        ["rpc", "ok"],
      ]);
    });
    const bad = await check(["--api", "http://127.0.0.1:1", "--json"], { rpc: downRpc });
    assert.equal(bad.code, 1);
    const body = JSON.parse(bad.stdout) as { ok: boolean; verdict: string; checks: Array<{ name: string; status: string }> };
    assert.equal(body.ok, false);
    assert.equal(body.verdict, "failed: api, rpc unreachable");
    assert.deepEqual(body.checks.filter((c) => c.status === "fail").map((c) => c.name), ["api", "rpc"]);
  });

  test("probes http://127.0.0.1:$PORT when --api is not given", async () => {
    await withApi(200, async (url) => {
      const port = Number(new URL(url).port);
      const result = await check([], { config: { ...config, PORT: port } as unknown as Config });
      assert.equal(result.code, 0);
      assert.ok(result.stdout.includes(`http://127.0.0.1:${port}/health`));
    });
  });
});
