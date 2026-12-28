import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { completeEnv, setup, setupDefaults } from "../src/cmd/setup.ts";
import { isValidWebhookEncryptionKey } from "../src/lib/webhook-secrets.ts";

const fixed = { WEBHOOK_ENCRYPTION_KEY: () => "KEY", ALLOW_GAPS: () => "true" };

describe("npm run setup", () => {
  it("fills an empty webhook key and turns on ALLOW_GAPS in the example file", () => {
    const { text, changed } = completeEnv("A=1\nWEBHOOK_ENCRYPTION_KEY=\nALLOW_GAPS=false\n", fixed);
    assert.equal(text, "A=1\nWEBHOOK_ENCRYPTION_KEY=KEY\nALLOW_GAPS=true\n");
    assert.deepEqual(changed, ["WEBHOOK_ENCRYPTION_KEY", "ALLOW_GAPS"]);
  });

  it("never overwrites a value an operator set in an existing .env", () => {
    const input = "WEBHOOK_ENCRYPTION_KEY=mine\nALLOW_GAPS=false\n";
    const { text, changed } = completeEnv(input, fixed, false);
    assert.equal(text, input);
    assert.deepEqual(changed, []);
  });

  it("appends a key the file does not mention", () => {
    const { text } = completeEnv("A=1", fixed);
    assert.equal(text, "A=1\nWEBHOOK_ENCRYPTION_KEY=KEY\nALLOW_GAPS=true\n");
  });

  it("generates a key the service accepts", () => {
    assert.ok(isValidWebhookEncryptionKey(setupDefaults().WEBHOOK_ENCRYPTION_KEY()));
  });

  it("creates .env from the example once, then leaves it alone", () => {
    const dir = mkdtempSync(join(tmpdir(), "payflow-setup-"));
    try {
      const env = join(dir, ".env");
      const example = join(dir, ".env.example");
      writeFileSync(example, "SUBSCRIPTION_ID=C1\nWEBHOOK_ENCRYPTION_KEY=\nALLOW_GAPS=false\n");
      const first = setup(env, example);
      assert.match(first[0] ?? "", /^created /);
      const written = readFileSync(env, "utf8");
      assert.match(written, /^SUBSCRIPTION_ID=C1$/m);
      assert.match(written, /^ALLOW_GAPS=true$/m);
      assert.doesNotMatch(written, /^WEBHOOK_ENCRYPTION_KEY=$/m);
      assert.deepEqual(setup(env, example), []);
      assert.equal(readFileSync(env, "utf8"), written);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
