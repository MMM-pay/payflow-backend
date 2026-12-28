/**
 * Prepare a local `.env` for the testnet demo, so the quick start is two
 * commands: `npm run setup && npm run dev`.
 *
 * - Copies `.env.example` (which already points at the deployed testnet
 *   contracts) when there is no `.env` yet.
 * - Fills an empty `WEBHOOK_ENCRYPTION_KEY` with a fresh random 32-byte key.
 *   The service refuses to start without one; it is generated locally and
 *   never leaves this machine.
 * - Sets `ALLOW_GAPS=true`, because the public testnet RPC keeps only about a
 *   week of events, so the deployment's start ledger is no longer served and
 *   a fresh local index must start from the oldest ledger still available.
 *
 * An existing `.env` is only ever completed, never overwritten: values that
 * are already set are kept.
 *
 * Usage: npm run setup
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";

/** The keys `setup` fills, and the value each gets when it is empty. */
export function setupDefaults(generateKey: () => string = () => randomBytes(32).toString("base64")) {
  return {
    WEBHOOK_ENCRYPTION_KEY: generateKey,
    ALLOW_GAPS: () => "true",
  } as const;
}

/**
 * Return `envText` with every key from `defaults` that is missing or empty
 * set to its default. Keys with a value are left exactly as they are; for
 * ALLOW_GAPS the shipped `false` counts as unset, since it is the example
 * file's value rather than a choice the operator made.
 */
export function completeEnv(
  envText: string,
  defaults: Record<string, () => string> = setupDefaults(),
  fromExample = true,
): { text: string; changed: string[] } {
  const changed: string[] = [];
  let text = envText;
  for (const [key, make] of Object.entries(defaults)) {
    const line = new RegExp(`^${key}=(.*)$`, "m");
    const match = line.exec(text);
    const current = match?.[1]?.trim() ?? "";
    const isPlaceholder = current === "" || (fromExample && key === "ALLOW_GAPS" && current === "false");
    if (!isPlaceholder) continue;
    const value = make();
    text = match ? text.replace(line, `${key}=${value}`) : `${text.replace(/\n?$/, "\n")}${key}=${value}\n`;
    changed.push(key);
  }
  return { text, changed };
}

export function setup(envPath = ".env", examplePath = ".env.example"): string[] {
  const exists = existsSync(envPath);
  const source = exists ? readFileSync(envPath, "utf8") : readFileSync(examplePath, "utf8");
  const { text, changed } = completeEnv(source, setupDefaults(), !exists);
  if (!exists || changed.length > 0) writeFileSync(envPath, text);
  return exists ? changed : [`created ${envPath} from ${examplePath}`, ...changed];
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  const changes = setup();
  if (changes.length === 0) {
    console.log(".env is already complete; nothing to change.");
  } else {
    for (const change of changes) console.log(`setup: ${change.startsWith("created") ? change : `set ${change}`}`);
  }
  console.log("Next: npm run dev   (API on http://localhost:8080; the indexer catches up with testnet in a few minutes)");
}
