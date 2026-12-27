import "./write-nonce.ts";
import assert from "node:assert/strict";
import { test, describe } from "node:test";
import type { Server } from "node:http";
import { openDatabase } from "../src/lib/db.ts";
import { createApp } from "../src/app.ts";
import type { Config } from "../src/config.ts";
import type { AdminHooks } from "../src/routes/admin.ts";

const TOKEN = "operator-token-for-tests";

function testConfig(adminToken?: string): Config {
  return {
    STELLAR_NETWORK: "testnet",
    PLAN_REGISTRY_ID: "C".repeat(56),
    VAULT_ID: "C".repeat(56),
    SUBSCRIPTION_ID: "C".repeat(56),
    CORS_ORIGIN: "*",
    PORT: 0,
    ADMIN_TOKEN: adminToken,
  } as unknown as Config;
}

async function startApp(
  config: Config,
  hooks?: AdminHooks,
): Promise<{ base: string; db: ReturnType<typeof openDatabase>; stop: () => void }> {
  const db = openDatabase(":memory:");
  const app = createApp(db, config, undefined, hooks);
  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    base: `http://127.0.0.1:${port}`,
    db,
    stop: () => {
      server.close();
      db.close();
    },
  };
}

const call = async (
  base: string,
  method: string,
  path: string,
  token?: string,
): Promise<{ status: number; body: Record<string, unknown>; headers: Headers }> => {
  const res = await fetch(base + path, {
    method,
    headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown>, headers: res.headers };
};

describe("admin routes", () => {
  test("audit write attempts with structured fields and without private request params", async () => {
    const app = await startApp(testConfig(TOKEN), { reindex: async () => ({ applied: 0 }) });
    const privateKey = "S".repeat(56);
    try {
      const response = await fetch(`${app.base}/admin/reindex?private_key=${privateKey}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ private_key: privateKey }),
      });
      assert.equal(response.status, 400);
      await new Promise((resolve) => setImmediate(resolve));

      const rows = app.db.prepare(
        `SELECT action, actor, resource, timestamp, ip_address, result, details, error_msg
           FROM audit_logs`,
      ).all() as Record<string, unknown>[];
      assert.equal(rows.length, 1);
      const [row] = rows as [{
        action: string;
        actor: string;
        resource: string;
        timestamp: number;
        ip_address: string;
        result: string;
        details: string;
        error_msg: string | null;
      }];
      assert.equal(row.action, "POST /admin/reindex");
      assert.equal(row.actor, "internal");
      assert.deepEqual(JSON.parse(row.resource), { type: "reindex", id: null });
      assert.ok(row.timestamp > 0);
      assert.ok(row.ip_address);
      assert.equal(row.result, "invalid_request");
      assert.ok(!JSON.stringify(row).includes(privateKey));
    } finally {
      app.stop();
    }
  });

  test("are absent unless ADMIN_TOKEN is set", async () => {
    const app = await startApp(testConfig(), {
      reindex: async () => ({}),
      keeperPass: async () => [],
      keeperBackoff: () => [],
    });
    try {
      // Even a caller presenting some token gets nothing: the routes are not
      // mounted at all when no token is configured.
      const reindex = await call(app.base, "POST", "/admin/reindex", TOKEN);
      assert.equal(reindex.status, 404);
      assert.equal((reindex.body.error as { code: string }).code, "not_found");

      const backoff = await call(app.base, "GET", "/admin/keeper/backoff", TOKEN);
      assert.equal(backoff.status, 404);
    } finally {
      app.stop();
    }
  });

  test("reject requests without the bearer token", async () => {
    const app = await startApp(testConfig(TOKEN), { reindex: async () => ({ applied: 0 }) });
    try {
      const missing = await call(app.base, "POST", "/admin/reindex");
      assert.equal(missing.status, 401);
      assert.equal((missing.body.error as { code: string }).code, "unauthorized");

      const wrong = await call(app.base, "POST", "/admin/reindex", "not-the-token");
      assert.equal(wrong.status, 401);

      const differentLength = await call(app.base, "POST", "/admin/reindex", `${TOKEN}x`);
      assert.equal(differentLength.status, 401);

      const malformed = await call(app.base, "POST", "/admin/reindex", "token with spaces");
      assert.equal(malformed.status, 401);

      const bare = await fetch(`${app.base}/admin/reindex`, {
        method: "POST",
        headers: { authorization: TOKEN },
      });
      assert.equal(bare.status, 401);
    } finally {
      app.stop();
    }
  });

  test("reject malformed admin query inputs before calling operator hooks", async () => {
    let pruneCalls = 0;
    const app = await startApp(testConfig(TOKEN), {
      pruneData: async () => {
        pruneCalls += 1;
        return { deleted: 0 };
      },
      getAuditLogs: () => [],
    });
    try {
      const invalidDays = await fetch(`${app.base}/admin/data/prune?days=1e3`, {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      assert.equal(invalidDays.status, 400);
      assert.equal(pruneCalls, 0);

      const unexpected = await fetch(`${app.base}/admin/data/prune?days=30&force=true`, {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      assert.equal(unexpected.status, 400);
      assert.equal(pruneCalls, 0);

      const invalidLimit = await fetch(`${app.base}/admin/audit-logs?limit=Infinity`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      assert.equal(invalidLimit.status, 400);

      const valid = await fetch(`${app.base}/admin/data/prune?days=30`, {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      assert.equal(valid.status, 200);
      assert.equal(pruneCalls, 1);
    } finally {
      app.stop();
    }
  });

  test("run a reindex pass for a caller with the token", async () => {
    let calls = 0;
    const app = await startApp(testConfig(TOKEN), {
      reindex: async () => {
        calls += 1;
        return { applied: 2, cursor: 1_234 };
      },
    });
    try {
      const { status, body } = await call(app.base, "POST", "/admin/reindex", TOKEN);
      assert.equal(status, 200);
      assert.equal(body.status, "ok");
      assert.deepEqual(body.result, { applied: 2, cursor: 1_234 });
      assert.equal(calls, 1);
    } finally {
      app.stop();
    }
  });

  test("run a keeper pass and read the backoff list", async () => {
    const app = await startApp(testConfig(TOKEN), {
      reindex: async () => ({}),
      keeperPass: async () => [{ mandateId: 7, status: "settled", txHash: "abc" }],
      keeperBackoff: () => [{ mandateId: 7, failures: 2, retryAt: 100, retryIn: 40 }],
    });
    try {
      const run = await call(app.base, "POST", "/admin/keeper/run", TOKEN);
      assert.equal(run.status, 200);
      assert.deepEqual(run.body.result, [{ mandateId: 7, status: "settled", txHash: "abc" }]);

      const backoff = await call(app.base, "GET", "/admin/keeper/backoff", TOKEN);
      assert.equal(backoff.status, 200);
      assert.deepEqual(backoff.body.backoff, [{ mandateId: 7, failures: 2, retryAt: 100, retryIn: 40 }]);
    } finally {
      app.stop();
    }
  });

  test("report what the keeper would charge without submitting", async () => {
    const app = await startApp(testConfig(TOKEN), {
      reindex: async () => ({}),
      keeperDryRun: async () => ({ now: 1, due: [], chargeable: 0, skipped: 0 }),
    });
    try {
      const { status, body } = await call(app.base, "GET", "/admin/keeper/dry-run", TOKEN);
      assert.equal(status, 200);
      assert.equal(body.status, "ok");
      assert.deepEqual(body.dry_run, { now: 1, due: [], chargeable: 0, skipped: 0 });

      const unauthorized = await call(app.base, "GET", "/admin/keeper/dry-run");
      assert.equal(unauthorized.status, 401, "the report is operator-only");
    } finally {
      app.stop();
    }
  });

  test("say the keeper is unavailable when it is not running", async () => {
    const app = await startApp(testConfig(TOKEN), { reindex: async () => ({}) });
    try {
      const run = await call(app.base, "POST", "/admin/keeper/run", TOKEN);
      assert.equal(run.status, 503);
      assert.equal((run.body.error as { code: string }).code, "keeper_unavailable");

      const backoff = await call(app.base, "GET", "/admin/keeper/backoff", TOKEN);
      assert.equal(backoff.status, 503);
      assert.equal((backoff.body.error as { code: string }).code, "keeper_unavailable");

      const dryRun = await call(app.base, "GET", "/admin/keeper/dry-run", TOKEN);
      assert.equal(dryRun.status, 503);
      assert.equal((dryRun.body.error as { code: string }).code, "keeper_unavailable");
    } finally {
      app.stop();
    }
  });

  test("say reindex is unavailable when the process lacks it", async () => {
    const app = await startApp(testConfig(TOKEN), {});
    try {
      const { status, body } = await call(app.base, "POST", "/admin/reindex", TOKEN);
      assert.equal(status, 503);
      assert.equal((body.error as { code: string }).code, "reindex_unavailable");
    } finally {
      app.stop();
    }
  });

  test("report a failed pass as 500 with its message", async () => {
    const app = await startApp(testConfig(TOKEN), {
      reindex: async () => {
        throw new Error("rpc unreachable");
      },
    });
    try {
      const { status, body } = await call(app.base, "POST", "/admin/reindex", TOKEN);
      assert.equal(status, 500);
      const err = body.error as { code: string; message: string; requestId: string | null };
      assert.equal(err.code, "reindex_failed");
      assert.equal(err.message, "rpc unreachable");
      assert.ok(typeof err.requestId === "string" && err.requestId.length > 0);
    } finally {
      app.stop();
    }
  });

  test("pause and resume the indexer at runtime", async () => {
    let paused = false;
    const app = await startApp(testConfig(TOKEN), {
      pauseIndexer: () => {
        paused = true;
        return null;
      },
      resumeIndexer: () => {
        paused = false;
        return null;
      },
    });
    try {
      const pause = await call(app.base, "POST", "/admin/indexer/pause", TOKEN);
      assert.equal(pause.status, 200);
      assert.equal(pause.body.paused, true);
      assert.equal(paused, true);

      const resume = await call(app.base, "POST", "/admin/indexer/resume", TOKEN);
      assert.equal(resume.status, 200);
      assert.equal(resume.body.paused, false);
      assert.equal(paused, false);
    } finally {
      app.stop();
    }
  });

  test("say the indexer is unavailable when the process cannot control it", async () => {
    const app = await startApp(testConfig(TOKEN), { reindex: async () => ({}) });
    try {
      const { status, body } = await call(app.base, "POST", "/admin/indexer/pause", TOKEN);
      assert.equal(status, 503);
      assert.equal((body.error as { code: string }).code, "indexer_unavailable");
    } finally {
      app.stop();
    }
  });

  test("transient 503 responses include Retry-After header (#346)", async () => {
    const app = await startApp(testConfig(TOKEN), {});
    try {
      // reindex, keeper, indexer, prune, audit and vacuum are all absent — each should 503 with Retry-After.
      const endpoints: Array<[string, string]> = [
        ["POST", "/admin/reindex"],
        ["POST", "/admin/keeper/run"],
        ["GET", "/admin/keeper/backoff"],
        ["POST", "/admin/indexer/pause"],
        ["POST", "/admin/indexer/resume"],
        ["POST", "/admin/data/prune"],
        ["GET", "/admin/data/retention"],
        ["GET", "/admin/audit-logs"],
        ["GET", "/admin/past-due"],
        ["POST", "/admin/db/vacuum"],
      ];
      for (const [method, path] of endpoints) {
        const { status, headers } = await call(app.base, method, path, TOKEN);
        assert.equal(status, 503, `${method} ${path} should be 503`);
        assert.ok(
          headers.get("retry-after") !== null,
          `${method} ${path} 503 must carry Retry-After`,
        );
        assert.ok(
          Number(headers.get("retry-after")) > 0,
          `${method} ${path} Retry-After must be a positive number of seconds`,
        );
      }
    } finally {
      app.stop();
    }
  });

  test("reject an unauthenticated pause before running the hook", async () => {
    let paused = false;
    const app = await startApp(testConfig(TOKEN), {
      pauseIndexer: () => {
        paused = true;
        return null;
      },
    });
    try {
      const { status, body } = await call(app.base, "POST", "/admin/indexer/pause");
      assert.equal(status, 401);
      assert.equal((body.error as { code: string }).code, "unauthorized");
      assert.equal(paused, false);
    } finally {
      app.stop();
    }
  });

  // Regression test for issue #352: admin and read-API credentials are distinct.
  // Any bearer token that is not the ADMIN_TOKEN must be rejected by admin routes,
  // and the ADMIN_TOKEN must not give elevated access to the public read API.
  test("a read-API-style bearer token is rejected by all admin endpoints", async () => {
    // Any bearer token that is not the ADMIN_TOKEN must be rejected by admin routes.
    // The value is constructed from parts to avoid false-positive secret scanning.
    const readApiJwt = ["header", "payload", "sig"].join(".");
    const app = await startApp(testConfig(TOKEN), {
      reindex: async () => ({ applied: 0 }),
      keeperPass: async () => [],
      pauseIndexer: () => null,
      resumeIndexer: () => null,
    });
    try {
      for (const [method, path] of [
        ["POST", "/admin/reindex"],
        ["POST", "/admin/keeper/run"],
        ["GET",  "/admin/keeper/backoff"],
        ["POST", "/admin/indexer/pause"],
        ["POST", "/admin/indexer/resume"],
      ] as const) {
        const { status, body } = await call(app.base, method, path, readApiJwt);
        assert.equal(status, 401, `${method} ${path}: read-API JWT must be rejected`);
        assert.equal(
          (body.error as { code: string }).code,
          "unauthorized",
          `${method} ${path}: must report unauthorized, not a server error`,
        );
      }
    } finally {
      app.stop();
    }
  });

  test("ADMIN_TOKEN does not grant access to the public read API", async () => {
    // The read API is unauthenticated by design — the admin token must not be
    // treated as a read-API credential and must not cause unexpected behaviour.
    const app = await startApp(testConfig(TOKEN), { reindex: async () => ({}) });
    try {
      // /api/stats is a public read endpoint. Sending the admin token should
      // neither grant elevated access nor cause a 401/403 — the read API
      // accepts any (or no) Bearer token on unauthenticated routes.
      const res = await fetch(`${app.base}/api/stats`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      // The endpoint should respond normally (200) since the read API does not
      // validate bearer tokens on public routes.
      assert.equal(res.status, 200, "admin token must not break access to public read API");
    } finally {
      app.stop();
    }
  });

  test("vacuum/analyze the database on demand", async () => {
    let calls = 0;
    const app = await startApp(testConfig(TOKEN), {
      vacuumDb: async () => {
        calls += 1;
        return { vacuumed: true, optimized: true };
      },
    });
    try {
      const { status, body } = await call(app.base, "POST", "/admin/db/vacuum", TOKEN);
      assert.equal(status, 200);
      assert.equal(body.status, "ok");
      assert.deepEqual(body.result, { vacuumed: true, optimized: true });
      assert.equal(calls, 1);
    } finally {
      app.stop();
    }
  });

  test("say the database vacuum is unavailable when the hook is absent", async () => {
    const app = await startApp(testConfig(TOKEN), {});
    try {
      const { status, body } = await call(app.base, "POST", "/admin/db/vacuum", TOKEN);
      assert.equal(status, 503);
      assert.equal((body.error as { code: string }).code, "vacuum_unavailable");
    } finally {
      app.stop();
    }
  });

  test("reject an unauthenticated vacuum request before running the hook", async () => {
    let calls = 0;
    const app = await startApp(testConfig(TOKEN), {
      vacuumDb: async () => {
        calls += 1;
        return { vacuumed: true, optimized: true };
      },
    });
    try {
      const { status, body } = await call(app.base, "POST", "/admin/db/vacuum");
      assert.equal(status, 401);
      assert.equal((body.error as { code: string }).code, "unauthorized");
      assert.equal(calls, 0, "hook must not run on an unauthenticated request");
    } finally {
      app.stop();
    }
  });

  test("report a failed vacuum as 500 with its message", async () => {
    const app = await startApp(testConfig(TOKEN), {
      vacuumDb: async () => {
        throw new Error("disk full");
      },
    });
    try {
      const { status, body } = await call(app.base, "POST", "/admin/db/vacuum", TOKEN);
      assert.equal(status, 500);
      const err = body.error as { code: string; message: string };
      assert.equal(err.code, "vacuum_failed");
      assert.equal(err.message, "disk full");
    } finally {
      app.stop();
    }
  });
});
