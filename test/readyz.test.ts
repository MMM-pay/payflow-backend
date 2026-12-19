import assert from "node:assert/strict";
import { test, describe, before, after } from "node:test";
import type { Server } from "node:http";
import { openDatabase } from "../src/lib/db.ts";
import { createApp } from "../src/app.ts";
import type { Config, NetworkConfig } from "../src/config.ts";
import type { Storage } from "../src/lib/store/types.ts";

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

interface ReadyBody {
  status: string;
  checks: { db: boolean; rpc: boolean };
}

describe("/healthz and /readyz", () => {
  describe("with reachable dependencies", () => {
    const db = openDatabase(":memory:");
    let server: Server;
    let base = "";

    before(async () => {
      const rpc = {
        active: network.rpcUrl,
        endpoints: [network.rpcUrl],
        getHealth: async () => ({ status: "healthy" }),
      };
      const app = createApp(db, config, undefined, rpc as never);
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

    test("/healthz answers 200 when the process is up", async () => {
      const res = await fetch(`${base}/healthz`);
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { status: "ok" });
    });

    test("/readyz answers 200 when the database and RPC answer", async () => {
      const res = await fetch(`${base}/readyz`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as ReadyBody;
      assert.equal(body.status, "ready");
      assert.deepEqual(body.checks, { db: true, rpc: true });
    });

    test("a caller-supplied request id is echoed, and one is generated otherwise", async () => {
      const given = await fetch(`${base}/healthz`, { headers: { "x-request-id": "trace-1" } });
      assert.equal(given.headers.get("x-request-id"), "trace-1");
      const generated = await fetch(`${base}/healthz`);
      const id = generated.headers.get("x-request-id") ?? "";
      assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    });
  });

  test("/readyz answers 503 with failing checks when RPC is down", async () => {
    const db = openDatabase(":memory:");
    const rpc = {
      active: network.rpcUrl,
      endpoints: [network.rpcUrl],
      getHealth: async () => {
        throw new Error("rpc down");
      },
    };
    const app = createApp(db, config, undefined, rpc as never);
    const server = await new Promise<Server>((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });
    const addr = server.address();
    const base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
    try {
      const res = await fetch(`${base}/readyz`);
      assert.equal(res.status, 503);
      const body = (await res.json()) as ReadyBody;
      assert.equal(body.status, "not_ready");
      assert.deepEqual(body.checks, { db: true, rpc: false });
    } finally {
      server.close();
      db.close();
    }
  });

  test("/readyz answers 503 when the database fails", async () => {
    const failingDb = {
      dialect: "sqlite",
      all: async () => {
        throw new Error("db down");
      },
      get: async () => {
        throw new Error("db down");
      },
      run: async () => {
        throw new Error("db down");
      },
      transaction: async () => {
        throw new Error("db down");
      },
      close: async () => {},
    } as unknown as Storage;
    const rpc = {
      active: network.rpcUrl,
      endpoints: [network.rpcUrl],
      getHealth: async () => ({ status: "healthy" }),
    };
    const app = createApp(
      [{ config: network, db: failingDb, rpc: rpc as never }],
      config,
      undefined,
    );
    const server = await new Promise<Server>((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });
    const addr = server.address();
    const base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
    try {
      const res = await fetch(`${base}/readyz`);
      assert.equal(res.status, 503);
      const body = (await res.json()) as ReadyBody;
      assert.equal(body.status, "not_ready");
      assert.deepEqual(body.checks, { db: false, rpc: true });
    } finally {
      server.close();
    }
  });
});
