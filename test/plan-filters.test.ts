import assert from "node:assert/strict";
import { test, describe, before, after } from "node:test";
import type { Server } from "node:http";
import { openDatabase } from "../src/lib/db.ts";
import { listPlans } from "../src/lib/queries.ts";
import { asStorage } from "../src/lib/store/index.ts";
import { createApp } from "../src/app.ts";
import type { Config } from "../src/config.ts";
import { testAddress } from "./addresses.ts";

const config = { CORS_ORIGIN: "*" } as unknown as Config;
const MERCHANT = testAddress(71);
const NATIVE = "native";
const OTHER = "C" + "A".repeat(55);

interface PlanListBody {
  plans: { id: number; active: number; token: string }[];
  error: { code: string; details: { path: string; message: string }[] };
}

describe("plan filters: active status and token", () => {
  const db = openDatabase(":memory:");
  let server: Server;
  let base = "";

  before(async () => {
    const insert = db.prepare(
      "INSERT INTO plans (id, merchant, name, token, amount, period, active, ledger) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );
    insert.run(1, MERCHANT, "Active Native", NATIVE, "100", 60, 1, 1);
    insert.run(2, MERCHANT, "Closed Native", NATIVE, "100", 60, 0, 1);
    insert.run(3, MERCHANT, "Active Other", OTHER, "100", 60, 1, 1);
    const app = createApp(db, config);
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

  const get = async (path: string) => {
    const res = await fetch(base + path);
    return { status: res.status, body: (await res.json()) as PlanListBody };
  };

  test("listPlans filters by active and token", async () => {
    const active = await listPlans(asStorage(db), { active: true, limit: 10 });
    assert.deepEqual(active.rows.map((r) => r.id).sort(), [1, 3]);
    const closed = await listPlans(asStorage(db), { active: false, limit: 10 });
    assert.deepEqual(closed.rows.map((r) => r.id), [2]);
    const other = await listPlans(asStorage(db), { token: OTHER, limit: 10 });
    assert.deepEqual(other.rows.map((r) => r.id), [3]);
  });

  test("GET /plans?active= returns only open plans", async () => {
    const { status, body } = await get("/api/plans?active=true");
    assert.equal(status, 200);
    assert.deepEqual(body.plans.map((p) => p.id).sort(), [1, 3]);
    const closed = await get("/api/plans?active=false");
    assert.deepEqual(closed.body.plans.map((p) => p.id), [2]);
  });

  test("GET /plans?token= returns only plans for that token", async () => {
    const { status, body } = await get(`/api/plans?token=${NATIVE}`);
    assert.equal(status, 200);
    assert.deepEqual(body.plans.map((p) => p.id).sort(), [1, 2]);
    const other = await get(`/api/plans?token=${OTHER}`);
    assert.deepEqual(other.body.plans.map((p) => p.id), [3]);
  });

  test("filters combine and apply with sort=subscribers", async () => {
    const combined = await get(`/api/plans?active=true&token=${NATIVE}`);
    assert.deepEqual(combined.body.plans.map((p) => p.id), [1]);
    const sorted = await get(`/api/plans?active=true&token=${NATIVE}&sort=subscribers`);
    assert.equal(sorted.status, 200);
    assert.deepEqual(sorted.body.plans.map((p) => p.id), [1]);
  });

  test("a malformed filter value is a 400 invalid_request", async () => {
    const badActive = await get("/api/plans?active=maybe");
    assert.equal(badActive.status, 400);
    assert.equal(badActive.body.error.code, "invalid_request");
    assert.equal(badActive.body.error.details[0]?.path, "active");
    const badToken = await get(`/api/plans?token=${"C".repeat(129)}`);
    assert.equal(badToken.status, 400);
    assert.equal(badToken.body.error.code, "invalid_request");
    assert.equal(badToken.body.error.details[0]?.path, "token");
  });
});
