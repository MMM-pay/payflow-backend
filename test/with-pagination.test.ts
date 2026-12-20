import assert from "node:assert/strict";
import { test, describe, before, after } from "node:test";
import type { Server } from "node:http";
import express from "express";
import { nextCursorOf, encodeCursor, withPagination, MAX_LIMIT } from "../src/routes/helpers.ts";
import { queryOnly } from "../src/routes/validate.ts";

let server: Server;
let base = "";

before(async () => {
  const app = express();
  app.get(
    "/echo",
    queryOnly("cursor", "limit"),
    withPagination((_req, res, page) => {
      res.json(page);
    }),
  );
  app.get(
    "/async",
    queryOnly("cursor", "limit"),
    withPagination(async (_req, res, page) => {
      await Promise.resolve();
      res.json({ ...page, next: nextCursorOf(page.limit === 1 ? 5 : null) });
    }),
  );
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve());
  });
  const addr = server.address();
  base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
});

after(() => {
  server.close();
});

async function get(path: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${base}${path}`);
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

describe("withPagination", () => {
  test("defaults the limit and leaves the cursor absent", async () => {
    const { status, body } = await get("/echo");
    assert.equal(status, 200);
    assert.equal(body.limit, 50);
    assert.equal(body.cursor, undefined);
  });

  test("passes a valid cursor and limit to the handler", async () => {
    const { body } = await get(`/echo?cursor=${encodeCursor(42)}&limit=10`);
    assert.deepEqual(body, { cursor: 42, limit: 10 });
  });

  test("caps the limit at MAX_LIMIT", async () => {
    const { body } = await get(`/echo?limit=${MAX_LIMIT + 1000}`);
    assert.equal(body.limit, MAX_LIMIT);
  });

  test("treats empty values as absent", async () => {
    const { status, body } = await get("/echo?cursor=&limit=");
    assert.equal(status, 200);
    assert.equal(body.limit, 50);
    assert.equal(body.cursor, undefined);
  });

  test("rejects a malformed cursor with 400 invalid_request", async () => {
    const { status, body } = await get("/echo?cursor=not-a-cursor");
    assert.equal(status, 400);
    assert.equal((body.error as { code: string }).code, "invalid_request");
    assert.deepEqual((body.error as { details: unknown[] }).details, [
      { path: "cursor", message: "must be a cursor returned by the API" },
    ]);
  });

  test("rejects a bad limit with 400 invalid_request", async () => {
    for (const limit of ["0", "-1", "abc", "1.5"]) {
      const { status, body } = await get(`/echo?limit=${limit}`);
      assert.equal(status, 400, limit);
      assert.equal((body.error as { code: string }).code, "invalid_request");
    }
  });

  test("an async handler runs and its response is sent", async () => {
    const { status, body } = await get("/async?limit=1");
    assert.equal(status, 200);
    assert.equal(body.next, encodeCursor(5));
  });

  test("nextCursorOf is null on the last page", () => {
    assert.equal(nextCursorOf(null), null);
    assert.equal(nextCursorOf(9), encodeCursor(9));
  });
});
