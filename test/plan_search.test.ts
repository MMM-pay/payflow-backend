import assert from "node:assert/strict";
import { test, describe } from "node:test";
import { openDatabase, migrate } from "../src/lib/db.ts";
import { listPlans } from "../src/lib/queries.ts";
import { asStorage } from "../src/lib/store/index.ts";

describe("plan search by name and LIKE escaping", () => {
  test("% in the query is treated literally", async () => {
    const d = openDatabase(":memory:");
    migrate(d);
    d.prepare("INSERT INTO plans (id, merchant, name, token, amount, period, active, ledger) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(1, "M1", "10% Off Plan", "TOKEN", "100", 60, 1, 1);
    d.prepare("INSERT INTO plans (id, merchant, name, token, amount, period, active, ledger) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(2, "M1", "Normal Plan", "TOKEN", "100", 60, 1, 1);

    const res = await listPlans(asStorage(d), { q: "10%", limit: 10 });
    assert.equal(res.rows.length, 1);
    assert.equal(res.rows[0]?.name, "10% Off Plan");

    const resAll = await listPlans(asStorage(d), { q: "%", limit: 10 });
    assert.equal(resAll.rows.length, 1);
    assert.equal(resAll.rows[0]?.name, "10% Off Plan");
  });

  test("name prefix matches only from the start, case-insensitively, with literal wildcards", async () => {
    const d = openDatabase(":memory:");
    migrate(d);
    const insert = d.prepare("INSERT INTO plans (id, merchant, name, token, amount, period, active, ledger) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
    insert.run(1, "M1", "Pro Monthly", "TOKEN", "100", 60, 1, 1);
    insert.run(2, "M1", "pro Annual", "TOKEN", "100", 60, 1, 1);
    insert.run(3, "M1", "Team Pro", "TOKEN", "100", 60, 1, 1);
    insert.run(4, "M1", "10% Off", "TOKEN", "100", 60, 1, 1);
    const prefix = await listPlans(asStorage(d), { namePrefix: "PRO", limit: 10 });
    assert.deepEqual(prefix.rows.map((r) => r.id).sort(), [1, 2]);
    const literal = await listPlans(asStorage(d), { namePrefix: "10%", limit: 10 });
    assert.deepEqual(literal.rows.map((r) => r.id), [4]);
    const index = d.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='plans_name_lower'").get();
    assert.ok(index);
    d.close();
  });
});
