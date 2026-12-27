/**
 * Test helper: add the replay-prevention headers to API write requests made by
 * the existing tests. New tests for the guard itself call `fetch` directly
 * without this helper so they can exercise missing, stale and reused headers.
 */
import { randomUUID } from "node:crypto";

const originalFetch = globalThis.fetch;
let installed = false;

const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function install(): void {
  if (installed) return;
  installed = true;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const method = (
      init?.method ?? (input instanceof Request ? input.method : "GET")
    ).toUpperCase();
    if (!WRITE_METHODS.has(method)) return originalFetch(input, init);

    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    let path: string;
    try {
      path = new URL(url, "http://localhost").pathname;
    } catch {
      path = url;
    }
    if (path !== "/api" && !path.startsWith("/api/")) {
      return originalFetch(input, init);
    }

    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    if (!headers.has("x-payflow-nonce")) headers.set("x-payflow-nonce", randomUUID());
    if (!headers.has("x-payflow-timestamp")) {
      headers.set("x-payflow-timestamp", String(Math.floor(Date.now() / 1_000)));
    }
    return originalFetch(input, { ...init, method, headers });
  }) as typeof fetch;
}

install();
