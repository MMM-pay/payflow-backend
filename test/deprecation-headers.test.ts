import assert from "node:assert/strict";
import { test, describe, before, after } from "node:test";
import type { Server } from "node:http";
import { openDatabase } from "../src/lib/db.ts";
import { createApp } from "../src/app.ts";
import type { Config } from "../src/config.ts";
import { PayflowClient } from "../src/client/index.ts";

const config = { CORS_ORIGIN: "*" } as unknown as Config;
const MERCHANT = "GB343X4K4TIYARSAAQZ55RIZY2YLFNOQCM3LNQSRBV56TMVGIF55WCOH";

describe("deprecation headers (#231)", () => {
  const db = openDatabase(":memory:");
  let server: Server;
  let base = "";

  before(async () => {
    const app = createApp([{ config: { name: "testnet", rpcUrl: "", networkPassphrase: "", planRegistryId: "", vaultId: "", subscriptionId: "", startLedger: 0, databasePath: ":memory:" }, db }], config);
    await new Promise<void>((resolve) => {
      server = app.listen(0, () => {
        const addr = server.address();
        base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
        resolve();
      });
    });
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
  });

  test("every unversioned /api route carries Deprecation and Sunset headers", async () => {
    const res = await fetch(`${base}/api/plans`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("deprecation") ?? "", /^@\d+$/);
    const sunset = res.headers.get("sunset");
    assert.ok(sunset, "Sunset header must be present");
    assert.match(sunset, /^\w{3}, \d{2} \w{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/);
    assert.ok(new Date(sunset).getTime() > Date.now());
  });

  test("the /api/v1 and /api/v2 routes do not carry the headers", async () => {
    for (const version of ["v1", "v2"]) {
      const res = await fetch(`${base}/api/${version}/plans`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("deprecation"), null);
      assert.equal(res.headers.get("sunset"), null);
    }
  });

  test("a network-qualified unversioned alias also carries the headers", async () => {
    const res = await fetch(`${base}/api/testnet/plans`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("deprecation") ?? "", /^@\d+$/);
    assert.ok(res.headers.get("sunset"));
  });

  test("the client still works through the versioned path without deprecation", async () => {
    const client = new PayflowClient({ baseUrl: base });
    const plans = await client.plans();
    assert.ok(Array.isArray(plans.plans));
  });

  test("404s on the unversioned alias still carry the headers", async () => {
    const res = await fetch(`${base}/api/nope`);
    assert.equal(res.status, 404);
    assert.match(res.headers.get("deprecation") ?? "", /^@\d+$/);
    assert.ok(res.headers.get("sunset"));
  });
});
