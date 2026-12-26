/**
 * The operator CLI.
 *
 * The questions an operator asks during an incident — is the projection
 * current, what does mandate 42 look like, what is due right now, force a
 * charge, rebuild the projection — used to need an ad-hoc script or a
 * hand-written SQL query against the projection file. This is the same work
 * behind one command, reading and writing the same tables the service does.
 *
 * Two rules shape it:
 *
 * - **The service's own logic, not a second copy of it.** The commands read
 *   through `lib/queries.ts`, settle through `Keeper` and re-index through
 *   `Indexer`, so the CLI cannot drift away from what the API and the keeper
 *   do. A CLI that re-implemented the queries would be a second projection.
 * - **Nothing destructive happens by accident.** A charge moves a
 *   subscriber's money and a re-index rewrites the projection, so both
 *   refuse to run until the operator says `--yes`.
 *
 * Amounts are printed as the decimal strings the projection stores. A
 * stroop-scale amount does not survive a round trip through a JavaScript
 * number, so it never becomes one.
 *
 * Secrets are never printed. The keeper's public keys are safe to show and
 * its secret seeds are not, so only the former ever reach the output.
 *
 * ### Output is not logging
 *
 * The CLI writes its result to stdout with `process.stdout.write`, not
 * through the pino logger: stdout *is* the interface here, and an operator
 * pipes it into `jq` or reads it in a terminal. The structured logger is for
 * the service's own diagnostics; a CLI whose output is a log line is harder
 * to use than one whose output is a report. Errors go to stderr, so a
 * caller can separate them from the result.
 */
import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import type { DatabaseSync } from "node:sqlite";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { networkConfigs, loadConfig, type Config, type NetworkConfig } from "../config.ts";
import { openDatabase, readCursor, writeCursor, backupDatabase } from "../lib/db.ts";
import { getMigrationStatus } from "../lib/migrations.ts";
import { asStorage, openStorage, type Storage } from "../lib/store/index.ts";
import { HttpArchive, makeRpc, type RpcLike } from "../lib/stellar.ts";
import {
  countDueMandates,
  getMandateById,
  getProtocolStats,
  listDueMandates,
  listLatestVaultBalances,
  listMandateCharges,
  planTokensByIds,
} from "../lib/queries.ts";
import { exportMerchant } from "../lib/merchant-export.ts";
import { addressSchema } from "../routes/validate.ts";
import { Indexer } from "../indexer.ts";
import { Keeper } from "../keeper.ts";
import { MAX_LIMIT } from "../routes/helpers.ts";

/** Writes one line of output. */
export type Writer = (line: string) => void;

/**
 * The RPC calls the CLI makes.
 *
 * `RpcLike` already covers everything the indexer, the keeper and the
 * status probe need, so one client serves all of them.
 */
export type CliRpc = RpcLike;

/** A failure the operator can act on: a bad argument or a failed operation. */
export class CliError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CliError";
  }
}

/** One option a command understands. */
export interface OptionSpec {
  /** Long name, without the leading dashes. */
  name: string;
  /** Other spellings of the option, such as `-h`. */
  aliases?: string[];
  /** Takes a value; a flag does not. */
  value?: boolean;
  /** Placeholder shown next to the option in the help text. */
  placeholder?: string;
  /** One line describing what the option does. */
  description: string;
}

/** A positional argument a command takes. */
export interface PositionalSpec {
  /** Name shown in the usage line. */
  name: string;
  /** One line describing the argument. */
  description: string;
}

/** Everything the parser and the help text need to know about a command. */
export interface CommandSpec {
  /** The word the operator types. */
  name: string;
  /** One line describing the command. */
  summary: string;
  /** The argument part of the usage line. */
  usage: string;
  /** Positional arguments, in order. */
  positionals: PositionalSpec[];
  /** Options the command adds to the common ones. */
  options: OptionSpec[];
  /** Extra lines under the generated help. */
  notes?: string[];
}

/**
 * The collaborators the CLI uses.
 *
 * Every one of them has a production default and can be replaced in a test,
 * so the commands themselves are exercised without a network, a database
 * file or a clock.
 */
export interface CliDeps {
  /** The validated environment configuration. */
  config: Config;
  /** Every network this instance knows about; the first is the default. */
  networks: NetworkConfig[];
  /** Opens a projection database. Defaults to `openDatabase`. */
  openDb?: (path: string) => DatabaseSync;
  /**
   * Opens the configured store, PostgreSQL included. Defaults to
   * `openStorage`. `doctor` uses it for a network whose `DATABASE_URL` is
   * set, where the SQLite opener would inspect the wrong database.
   */
  openStore?: (network: NetworkConfig) => Promise<Storage>;
  /** Builds the RPC client for a network. Defaults to `makeRpc`. */
  rpc?: (network: NetworkConfig) => CliRpc;
  /** The current time, in unix seconds. */
  now?: () => number;
  /** Writes a line of the result. Defaults to stdout. */
  write?: Writer;
  /** Writes a line of diagnostics. Defaults to stderr. */
  writeError?: Writer;
}

/** The options a command understands, after parsing. */
export interface ParsedArgs {
  /** Positional arguments, in the order they were given. */
  positionals: string[];
  /** Option values by long name; `true` for a flag. */
  options: Record<string, string | true>;
}

/** Options every command understands. */
const COMMON_OPTIONS: OptionSpec[] = [
  {
    name: "network",
    value: true,
    placeholder: "<name>",
    description: "Network to operate on (default: the first configured one)",
  },
  {
    name: "database",
    value: true,
    placeholder: "<path>",
    description: "Projection database to read (default: the network's own)",
  },
  { name: "json", description: "Print the result as JSON" },
  { name: "help", aliases: ["-h"], description: "Show this help" },
];

/** The commands the CLI offers, in the order the help lists them. */
const COMMAND_LIST: CommandSpec[] = [
  {
    name: "status",
    summary: "Show the indexer's and the API's health for a network",
    usage: "status",
    positionals: [],
    options: [
      {
        name: "api",
        value: true,
        placeholder: "<url>",
        description: "Probe a running API instance's /health and include its answer",
      },
      {
        name: "offline",
        description: "Do not call the RPC; report the projection as it stands",
      },
    ],
    notes: [
      "The projection is read from the database; the RPC is only asked for the",
      "latest ledger, and an unreachable node is reported rather than fatal.",
    ],
  },
  {
    name: "doctor",
    summary: "Check the environment, the database and the RPC",
    usage: "doctor",
    positionals: [],
    options: [],
    notes: [
      "Prints one line per check with its status. A failed check exits",
      "non-zero, so a deployment probe can gate on `npm run cli -- doctor`; a",
      "warning is reported but does not fail the command.",
      "Nothing is charged and no transaction is submitted; an unopened",
      "PostgreSQL database has its empty schema created, as the service does",
      "on startup.",
      "Secrets are never printed.",
    ],
  },
  {
    name: "check",
    summary: "One-shot reachability check of the API, the database and the RPC",
    usage: "check",
    positionals: [],
    options: [
      {
        name: "api",
        value: true,
        placeholder: "<url>",
        description: "Base URL of the API to probe (default: http://127.0.0.1:$PORT)",
      },
    ],
    notes: [
      "Exits 0 when the API's /health answers, the database opens and the",
      "Soroban RPC answers; exits 1 with one line per failed check otherwise.",
      "Unlike `doctor` it also probes the API, and it ignores lag and",
      "configuration warnings: it asks only whether each dependency is",
      "reachable. `--json` prints `{ network, ok, verdict, checks }`.",
      "Suited to a Kubernetes init container or a readiness script.",
      "Nothing is charged and no transaction is submitted.",
    ],
  },
  {
    name: "mandate",
    summary: "Show one mandate and the charges it has settled",
    usage: "mandate <id>",
    positionals: [{ name: "<id>", description: "On-chain mandate id (a positive integer)" }],
    options: [
      {
        name: "limit",
        value: true,
        placeholder: "<n>",
        description: "How many charges to show (default 10, max 200)",
      },
    ],
    notes: [
      "Reads the projection only: no RPC call, no transaction.",
      "Amounts are the decimal strings the projection stores.",
    ],
  },
  {
    name: "due",
    summary: "List the mandates that are due for charging",
    usage: "due",
    positionals: [],
    options: [
      {
        name: "limit",
        value: true,
        placeholder: "<n>",
        description: `How many mandates to list (default 50, max ${MAX_LIMIT})`,
      },
    ],
    notes: [
      "Reads the projection only: no RPC call, no transaction.",
      "`funded` compares the last indexed vault balance with the amount, as",
      "bigints: an amount never round-trips through a JavaScript number.",
    ],
  },
  {
    name: "charge",
    summary: "Trigger a charge for one mandate",
    usage: "charge <id>",
    positionals: [{ name: "<id>", description: "On-chain mandate id (a positive integer)" }],
    options: [{ name: "yes", description: "Confirm: charge the mandate and pay the fee" }],
    notes: [
      "Needs KEEPER_SECRET: the charge is signed with it, exactly as the",
      "keeper signs a scheduled pass. The secret is never printed.",
      "The command refuses to run without --yes, because a charge moves a",
      "subscriber's money and spends a fee.",
      "With KEEPER_DRY_RUN=true the charge is simulated and nothing is",
      "submitted; the command then reports `simulated`.",
    ],
  },
  {
    name: "reindex",
    summary: "Rebuild the indexed projection from a ledger",
    usage: "reindex",
    positionals: [],
    options: [
      {
        name: "from",
        value: true,
        placeholder: "<ledger>",
        description: "Ledger to restart from (default: the network's start ledger)",
      },
      { name: "yes", description: "Confirm: move the cursor back and re-apply events" },
      {
        name: "skip-ahead",
        description: "Allow --from to move the cursor forward, leaving the ledgers in between unapplied",
      },
    ],
    notes: [
      "Re-indexing is safe: every write is an idempotent upsert or an",
      "INSERT OR IGNORE, so applying the same ledger range twice leaves the",
      "projection unchanged. The cursor is written back only after a whole",
      "window is applied, so an interrupted run resumes where it stopped.",
      "The command refuses to run without --yes, because it rewrites the",
      "projection and moves the cursor.",
      "Moving the cursor forward is refused as well: the ledgers in between",
      "would never be applied, and the indexer would not notice the gap it",
      "leaves. --skip-ahead accepts it.",
    ],
  },
  {
    name: "backfill",
    summary: "Reprocess a ledger range without moving the cursor",
    usage: "backfill --from <ledger> --to <ledger>",
    positionals: [],
    options: [
      {
        name: "from",
        value: true,
        placeholder: "<ledger>",
        description: "First ledger to reprocess (required)",
      },
      {
        name: "to",
        value: true,
        placeholder: "<ledger>",
        description: "Last ledger to reprocess, inclusive (required)",
      },
      { name: "yes", description: "Confirm: re-apply the range's events to the projection" },
    ],
    notes: [
      "Recovers events a gap left out, without a full reindex. The range must",
      "lie behind the cursor, which is not moved. Every write is idempotent,",
      "so running the same range twice leaves the projection unchanged.",
      "Ledgers the RPC no longer serves are read from ARCHIVE_URL; without it",
      "such a range is refused.",
      "Uses the network's configured store, PostgreSQL included, unless",
      "--database names a SQLite file. No webhook is sent for recovered events.",
    ],
  },
  {
    name: "backup",
    summary: "Back up the SQLite database to a file",
    usage: "backup <path>",
    positionals: [{ name: "<path>", description: "Destination file for the backup" }],
    options: [],
    notes: [
      "Writes a transactionally consistent snapshot of the database to",
      "`<path>` using SQLite's VACUUM INTO. The running service keeps serving",
      "requests while the backup is taken.",
    ],
  },
  {
    name: "export",
    summary: "Write a merchant's plans, mandates, charges and analytics as one JSON document",
    usage: "export --merchant <address>",
    positionals: [],
    options: [
      {
        name: "merchant",
        value: true,
        placeholder: "<address>",
        description: "The merchant whose state is exported (required)",
      },
    ],
    notes: [
      "Writes one JSON document to stdout (redirect it to a file). Tables are",
      "read in pages and written row by row, so a large merchant is streamed",
      "rather than held in memory. The top-level schema and schemaVersion",
      "identify the format for a future import. Errors go to stderr, and the",
      "output is JSON whether or not --json is given.",
    ],
  },
  {
    name: "migrations",
    summary: "Show applied and pending database migrations",
    usage: "migrations",
    positionals: [],
    options: [],
    notes: [
      "Reads `schema_migrations` from the configured SQLite or PostgreSQL",
      "store and reports which versioned migrations are applied vs pending.",
    ],
  },
];

/** The commands by name. */
const COMMANDS: Map<string, CommandSpec> = new Map(
  COMMAND_LIST.map((spec) => [spec.name, spec]),
);

/** The help text of the CLI itself. */
export function helpText(): string {
  const width = Math.max(...COMMAND_LIST.map((spec) => spec.name.length));
  const commands = COMMAND_LIST.map(
    (spec) => `  ${spec.name.padEnd(width)}  ${spec.summary}`,
  ).join("\n");
  return [
    "Usage: npm run cli -- <command> [options]",
    "",
    "Operator CLI for the Payflow backend: the common incident tasks, without",
    "ad-hoc SQL.",
    "",
    "Commands:",
    commands,
    "",
    "Options:",
    ...COMMON_OPTIONS.map((option) => `  ${optionLine(option)}`),
    "",
    "Run 'npm run cli -- <command> --help' for a command's own arguments.",
    "",
    "Amounts are printed as the decimal strings the projection stores: they are",
    "never converted to JavaScript numbers. Secrets are never printed.",
  ].join("\n");
}

/** The help text of one command. */
export function commandHelp(spec: CommandSpec): string {
  const lines: string[] = [
    `Usage: npm run cli -- ${spec.usage} [options]`,
    "",
    spec.summary,
  ];
  if (spec.positionals.length > 0) {
    lines.push("", "Arguments:");
    const width = Math.max(...spec.positionals.map((p) => p.name.length));
    for (const positional of spec.positionals) {
      lines.push(`  ${positional.name.padEnd(width)}  ${positional.description}`);
    }
  }
  lines.push("", "Options:");
  for (const option of [...spec.options, ...COMMON_OPTIONS]) {
    lines.push(`  ${optionLine(option)}`);
  }
  if (spec.notes && spec.notes.length > 0) {
    lines.push("", ...spec.notes);
  }
  return lines.join("\n");
}

/** One option as it appears in the help text. */
function optionLine(option: OptionSpec): string {
  const spellings = [`--${option.name}`, ...(option.aliases ?? [])].join(", ");
  const flag = `${spellings}${option.value ? ` ${option.placeholder ?? "<value>"}` : ""}`;
  return `${flag.padEnd(24)}${option.description}`;
}

/**
 * Parse a command's arguments.
 *
 * The option names come from the command's spec, so an unknown option is an
 * error rather than a silently ignored typo — and the help text is
 * generated from the same spec, so the two cannot disagree.
 */
export function parseArgs(argv: string[], spec: CommandSpec): ParsedArgs {
  const byName = new Map<string, OptionSpec>();
  const byAlias = new Map<string, OptionSpec>();
  for (const option of [...spec.options, ...COMMON_OPTIONS]) {
    byName.set(option.name, option);
    for (const alias of option.aliases ?? []) byAlias.set(alias, option);
  }
  const positionals: string[] = [];
  const options: Record<string, string | true> = {};

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (token.startsWith("--")) {
      const body = token.slice(2);
      const equals = body.indexOf("=");
      const name = equals === -1 ? body : body.slice(0, equals);
      const option = byName.get(name);
      if (!option) throw new CliError(`unknown option '--${name}'`);
      if (!option.value) {
        if (equals !== -1) throw new CliError(`option '--${name}' does not take a value`);
        options[option.name] = true;
        continue;
      }
      let value: string;
      if (equals !== -1) {
        value = body.slice(equals + 1);
      } else {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith("--")) {
          throw new CliError(`option '--${name}' needs a value`);
        }
        value = next;
        i += 1;
      }
      options[option.name] = value;
      continue;
    }
    if (token.startsWith("-") && token.length > 1) {
      const option = byAlias.get(token);
      if (!option) throw new CliError(`unknown option '${token}'`);
      if (option.value) throw new CliError(`option '${token}' needs a value`);
      options[option.name] = true;
      continue;
    }
    positionals.push(token);
  }

  return { positionals, options };
}

/** The value of an option, when it is one. */
function optionValue(options: Record<string, string | true>, name: string): string | undefined {
  const value = options[name];
  return typeof value === "string" ? value : undefined;
}

/** Whether a flag was given. */
function flag(options: Record<string, string | true>, name: string): boolean {
  return options[name] === true;
}

/** A positive integer option or positional argument. */
function positiveInt(raw: string, what: string): number {
  if (!/^\d+$/.test(raw)) throw new CliError(`${what} must be a positive integer, got '${raw}'`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new CliError(`${what} must be a positive integer, got '${raw}'`);
  }
  return value;
}

/** A non-negative integer option. */
function nonNegativeInt(raw: string, what: string): number {
  if (!/^\d+$/.test(raw)) throw new CliError(`${what} must be a non-negative integer, got '${raw}'`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw new CliError(`${what} must be a non-negative integer, got '${raw}'`);
  }
  return value;
}

/** A bounded count. */
function boundedInt(raw: string | undefined, what: string, fallback: number, max: number): number {
  if (raw === undefined) return fallback;
  const value = positiveInt(raw, what);
  return Math.min(value, max);
}

/** The network a command operates on. */
function resolveNetwork(deps: CliDeps, options: Record<string, string | true>): NetworkConfig {
  const networks = deps.networks;
  const first = networks[0];
  if (!first) throw new CliError("no network is configured");
  const name = optionValue(options, "network");
  if (name === undefined) return first;
  const found = networks.find((network) => network.name === name);
  if (!found) {
    throw new CliError(
      `unknown network '${name}'; configured networks: ${networks.map((n) => n.name).join(", ")}`,
    );
  }
  return found;
}

/** The projection a command reads. */
function databasePath(network: NetworkConfig, options: Record<string, string | true>): string {
  return optionValue(options, "database") ?? network.databasePath;
}

/** The UTC time of a unix timestamp. */
function isoTime(seconds: number): string {
  return new Date(seconds * 1000).toISOString();
}

/** Everything a command implementation needs. */
interface CommandContext {
  deps: CliDeps;
  spec: CommandSpec;
  args: ParsedArgs;
  write: Writer;
  writeError: Writer;
  network: NetworkConfig;
  now: number;
}

/** Print the result as JSON, when the operator asked for it. */
function emitJson(context: CommandContext, payload: unknown): void {
  context.write(JSON.stringify(payload, null, 2));
}

/**
 * `status`: the indexer's and the API's health for a network.
 *
 * The projection is read from the database, so the command works when the
 * RPC is down — that is exactly when an operator needs it. The RPC is only
 * asked for the latest ledger, and a failure is reported, not fatal.
 */
async function statusCommand(context: CommandContext): Promise<number> {
  const { deps, args, write } = context;
  const openDb = deps.openDb ?? openDatabase;
  const db = openDb(databasePath(context.network, args.options));
  try {
    const storage = asStorage(db);
    const stats = await getProtocolStats(storage, context.now - 86_400);
    const due = await countDueMandates(storage, context.now);
    const cursor = stats.lastIndexedLedger;

    let latest: number | null = null;
    let rpcError: string | null = null;
    const offline = flag(args.options, "offline");
    if (!offline) {
      const rpc = (deps.rpc ?? makeRpc)(context.network);
      try {
        const response = await rpc.getLatestLedger();
        latest = response.sequence;
      } catch (err) {
        rpcError = err instanceof Error ? err.message : String(err);
      }
    }

    const lag = latest === null ? null : Math.max(0, latest - cursor);
    const keeper = keeperSummary(deps, db);

    const apiUrl = optionValue(args.options, "api");
    const api = apiUrl === undefined ? null : await probeApi(apiUrl);

    const payload = {
      network: context.network.name,
      database: databasePath(context.network, args.options),
      rpc: {
        endpoints: rpcEndpoints(context.network),
        latestLedger: latest,
        error: rpcError,
        probed: !offline,
      },
      projection: {
        cursor,
        latestLedger: latest,
        lag,
        status: lag === null ? "unknown" : lag <= 120 ? "ok" : "catching_up",
        dueMandates: due,
      },
      counts: {
        plans: stats.plans,
        mandates: stats.mandates,
        activeMandates: stats.activeMandates,
        charges: stats.charges,
        activeMerchants: stats.activeMerchants,
        volume24h: stats.volume24h,
        volumeAllTime: stats.volumeAllTime,
        totalFees: stats.totalFees,
      },
      keeper,
      api,
    };

    if (flag(args.options, "json")) {
      emitJson(context, payload);
      return 0;
    }

    const endpoints = rpcEndpoints(context.network);
    write(`network:      ${context.network.name}`);
    write(`database:     ${payload.database}`);
    write(`contracts:    plan ${context.network.planRegistryId}`);
    write(`              vault ${context.network.vaultId}`);
    write(`              subscription ${context.network.subscriptionId}`);
    if (offline) {
      write(`rpc:          not probed (--offline)`);
    } else if (rpcError !== null) {
      write(`rpc:          ${endpoints.join(", ")} — unreachable: ${rpcError}`);
    } else {
      write(`rpc:          ${endpoints.join(", ")} — latest ledger ${latest}`);
    }
    write(
      `projection:   cursor ${cursor}` +
        (lag === null ? ", lag unknown" : `, latest ${latest}, lag ${lag} (${payload.projection.status})`),
    );
    write(
      `counts:       ${stats.plans} plans, ${stats.mandates} mandates (${stats.activeMandates} active), ${stats.charges} charges`,
    );
    write(`due now:      ${due}`);
    write(`keeper:       ${keeper.summary}`);
    if (api !== null) {
      write(`api:          ${api.summary}`);
      // The running indexer knows things the projection does not: whether it
      // is held back, what it last failed on, how many events it rejected.
      const live = api.health?.indexer ?? null;
      if (live !== null) {
        write(
          `  indexer:    cursor ${live.cursor ?? "?"}, latest ${live.latestLedger ?? "?"}, lag ${
            live.lag ?? "unknown"
          }${live.paused ? ", paused" : ""}`,
        );
        if (live.freshnessSeconds !== null) {
          write(`  freshness:  ${live.freshnessSeconds}s`);
        }
        if (live.lastRunAt !== null) {
          write(`  last run:   ${live.lastRunAt}`);
        }
        if (live.lastError !== null) {
          write(`  last error: ${live.lastError}`);
        }
        if (live.mismatchedEvents !== null && live.mismatchedEvents > 0) {
          write(`  mismatched: ${live.mismatchedEvents} event(s) failed validation`);
        }
      }
    }
    return 0;
  } finally {
    db.close();
  }
}

/** The RPC endpoints of a network. */
function rpcEndpoints(network: NetworkConfig): string[] {
  return typeof network.rpcUrl === "string"
    ? network.rpcUrl.split(",").map((url) => url.trim()).filter(Boolean)
    : [...network.rpcUrl];
}

/** The verdict of one `doctor` check. */
export type CheckStatus = "ok" | "warn" | "fail";

/** One line of `doctor`'s report. */
export interface DoctorCheck {
  /** What was checked, e.g. `database`. */
  name: string;
  /** The verdict. Only `fail` makes the command exit non-zero. */
  status: CheckStatus;
  /** What the check found, on one line. Never a secret. */
  detail: string;
}

/** An error message for the report. */
function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * A URL with its credentials removed, for the report.
 *
 * A PostgreSQL URL may carry a password, and the report is printed to a
 * terminal and piped into a ticket; the user and password are never shown.
 */
function redactUrl(raw: string): string {
  try {
    const url = new URL(raw);
    if (url.username !== "") url.username = "redacted";
    if (url.password !== "") url.password = "redacted";
    return url.toString();
  } catch {
    return raw;
  }
}

/**
 * `doctor`'s environment check.
 *
 * `loadConfig` has already validated the shapes, so this checks the
 * combinations a valid-looking configuration can still get wrong: a
 * contract id that is not a contract, the keeper switched on without a key,
 * and the SEP-10 sign-in half-configured.
 */
function environmentCheck(config: Config, network: NetworkConfig): DoctorCheck {
  const problems: string[] = [];
  const contracts: Array<[string, string]> = [
    ["PLAN_REGISTRY_ID", network.planRegistryId],
    ["VAULT_ID", network.vaultId],
    ["SUBSCRIPTION_ID", network.subscriptionId],
  ];
  for (const [name, id] of contracts) {
    if (!StrKey.isValidContract(id)) problems.push(`${name} is not a valid contract id`);
  }
  if (network.networkPassphrase.trim() === "") problems.push("NETWORK_PASSPHRASE is empty");
  if (config.KEEPER_ENABLED && !config.KEEPER_SECRET) {
    problems.push("KEEPER_ENABLED=true needs KEEPER_SECRET");
  }
  const sep10 = [config.SEP10_SIGNING_KEY, config.SEP10_JWT_SECRET, config.SEP10_HOME_DOMAIN];
  if (sep10.some((value) => value !== undefined) && !sep10.every((value) => value !== undefined)) {
    problems.push(
      "SEP-10 sign-in needs SEP10_SIGNING_KEY, SEP10_JWT_SECRET and SEP10_HOME_DOMAIN together",
    );
  }
  if (problems.length > 0) {
    return { name: "env", status: "fail", detail: problems.join("; ") };
  }
  return {
    name: "env",
    status: "ok",
    detail: `${contracts.length} contract(s) on ${network.name}, passphrase "${network.networkPassphrase}"`,
  };
}

/**
 * `doctor`'s keeper check: is a key configured, and does it derive a public
 * key? The secret seed itself is never put in the report.
 */
function keeperCheck(config: Config): DoctorCheck {
  const dryRun = config.KEEPER_DRY_RUN ? ", dry run on" : "";
  if (!config.KEEPER_SECRET) {
    return {
      name: "keeper",
      status: config.KEEPER_ENABLED ? "fail" : "warn",
      detail: `not configured (no KEEPER_SECRET)${dryRun}`,
    };
  }
  try {
    // The keeper drops duplicate channel keys, so the report counts the
    // distinct signing keys rather than the configured list.
    const keys = new Set<string>();
    for (const raw of [config.KEEPER_SECRET, ...(config.KEEPER_CHANNEL_SECRETS ?? [])]) {
      keys.add(Keypair.fromSecret(raw).publicKey());
    }
    return {
      name: "keeper",
      status: "ok",
      detail: `signing with ${[...keys].join(", ")} (${keys.size} channel(s))${dryRun}`,
    };
  } catch {
    // The SDK's error is not echoed: it should not repeat the seed, but the
    // report never needs the message to name the problem.
    return {
      name: "keeper",
      status: "fail",
      detail: "KEEPER_SECRET is not a valid Stellar secret seed",
    };
  }
}

/** What the database check found, and the cursor it read. */
interface DatabaseCheckResult {
  check: DoctorCheck;
  /** The projection's cursor, or null when it could not be read. */
  cursor: number | null;
}

/**
 * `doctor`'s database check.
 *
 * A network with `DATABASE_URL` is checked through the same store the service
 * uses, so PostgreSQL is covered too. SQLite is opened from its file — and a
 * missing file is a failure rather than something `doctor` creates, because
 * a health check must not leave a new empty projection behind.
 */
async function databaseCheck(context: CommandContext): Promise<DatabaseCheckResult> {
  const { deps, args } = context;
  const network = context.network;
  if (network.databaseUrl !== undefined) {
    const open = deps.openStore ?? openStorage;
    let store: Storage;
    try {
      store = await open(network);
    } catch (err) {
      return {
        check: {
          name: "database",
          status: "fail",
          detail: `postgres ${redactUrl(network.databaseUrl)} — unreachable: ${errorText(err)}`,
        },
        cursor: null,
      };
    }
    try {
      // The store has created its schema by now; reading the cursor proves
      // both connectivity and that the projection is addressable.
      const row = await store.get<{ last_ledger: number }>(
        "SELECT last_ledger FROM cursor WHERE id = 1",
      );
      const cursor = typeof row?.last_ledger === "number" ? row.last_ledger : null;
      return {
        check: {
          name: "database",
          status: "ok",
          detail: `postgres ${redactUrl(network.databaseUrl)} — cursor ${cursor ?? "none"}`,
        },
        cursor,
      };
    } catch (err) {
      return {
        check: {
          name: "database",
          status: "fail",
          detail: `postgres ${redactUrl(network.databaseUrl)} — query failed: ${errorText(err)}`,
        },
        cursor: null,
      };
    } finally {
      await store.close().catch(() => {
        // The connection is already unusable; the check's verdict stands.
      });
    }
  }

  const path = databasePath(network, args.options);
  if (path !== ":memory:" && !existsSync(path)) {
    return {
      check: {
        name: "database",
        status: "fail",
        detail: `sqlite ${path} — no such file; the indexer creates it on its first run`,
      },
      cursor: null,
    };
  }
  const openDb = deps.openDb ?? openDatabase;
  let db: DatabaseSync;
  try {
    db = openDb(path);
  } catch (err) {
    return {
      check: {
        name: "database",
        status: "fail",
        detail: `sqlite ${path} — cannot open: ${errorText(err)}`,
      },
      cursor: null,
    };
  }
  try {
    const mandates = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'mandates'")
      .get();
    if (mandates === undefined) {
      return {
        check: {
          name: "database",
          status: "fail",
          detail: `sqlite ${path} — not a Payflow projection (no mandates table)`,
        },
        cursor: null,
      };
    }
    const row = db.prepare("SELECT last_ledger FROM cursor WHERE id = 1").get() as
      | { last_ledger: number }
      | undefined;
    const cursor = row === undefined ? null : Number(row.last_ledger);
    return {
      check: {
        name: "database",
        status: "ok",
        detail: `sqlite ${path} — cursor ${cursor ?? "none"}`,
      },
      cursor,
    };
  } catch (err) {
    return {
      check: {
        name: "database",
        status: "fail",
        detail: `sqlite ${path} — query failed: ${errorText(err)}`,
      },
      cursor: null,
    };
  } finally {
    db.close();
  }
}

/** What the RPC check found, and the network's latest ledger. */
interface RpcCheckResult {
  check: DoctorCheck;
  /** The network's latest ledger, or null when the RPC did not answer. */
  latestLedger: number | null;
}

/**
 * `doctor`'s RPC check.
 *
 * `getHealth` is the probe because the failover client asks every configured
 * endpoint and adopts the freshest node, so the report covers the whole RPC
 * cluster rather than whichever endpoint happens to be first.
 */
async function rpcCheck(context: CommandContext): Promise<RpcCheckResult> {
  const endpoints = rpcEndpoints(context.network);
  const listed = endpoints.length === 0 ? "no endpoint configured" : endpoints.join(", ");
  let rpc: CliRpc;
  try {
    rpc = (context.deps.rpc ?? makeRpc)(context.network);
  } catch (err) {
    return {
      check: { name: "rpc", status: "fail", detail: `${listed} — cannot build the client: ${errorText(err)}` },
      latestLedger: null,
    };
  }
  const started = performance.now();
  try {
    const health = await rpc.getHealth();
    const elapsed = Math.max(0, Math.round(performance.now() - started));
    const latest =
      typeof health.latestLedger === "number" ? health.latestLedger : null;
    return {
      check: {
        name: "rpc",
        status: "ok",
        detail: `${listed} — latest ledger ${latest ?? "unknown"} (${elapsed} ms)`,
      },
      latestLedger: latest,
    };
  } catch (err) {
    return {
      check: { name: "rpc", status: "fail", detail: `${listed} — unreachable: ${errorText(err)}` },
      latestLedger: null,
    };
  }
}

/**
 * `doctor`'s projection check: how far the cursor trails the network.
 *
 * A warning rather than a failure: a node that is catching up is healthy,
 * and the command should only fail when something is actually broken.
 */
function projectionCheck(cursor: number | null, latestLedger: number | null): DoctorCheck {
  if (cursor === null) {
    return { name: "projection", status: "warn", detail: "lag unknown: the cursor could not be read" };
  }
  if (latestLedger === null) {
    return { name: "projection", status: "warn", detail: "lag unknown: the RPC did not answer" };
  }
  const lag = latestLedger - cursor;
  if (lag < 0) {
    return {
      name: "projection",
      status: "warn",
      detail: `cursor ${cursor} is ahead of the network's latest ledger ${latestLedger}; the RPC may be behind, or the projection belongs to another network`,
    };
  }
  if (lag <= 120) {
    return { name: "projection", status: "ok", detail: `lag ${lag}` };
  }
  return { name: "projection", status: "warn", detail: `lag ${lag} — catching up` };
}

/**
 * `doctor`: is this deployment put together correctly, and can it reach what
 * it needs?
 *
 * The checks are read-only and independent: a database that cannot be opened
 * is one failed line, not the end of the report, so an operator sees every
 * problem at once. A failed check exits non-zero; a warning does not, so the
 * command can gate a deployment without failing over a node that is merely
 * behind.
 */
async function doctorCommand(context: CommandContext): Promise<number> {
  const { deps, args, write } = context;
  const database = await databaseCheck(context);
  const rpc = await rpcCheck(context);
  const checks: DoctorCheck[] = [
    environmentCheck(deps.config, context.network),
    keeperCheck(deps.config),
    database.check,
    rpc.check,
    projectionCheck(database.cursor, rpc.latestLedger),
  ];
  const failures = checks.filter((check) => check.status === "fail").length;
  const warnings = checks.filter((check) => check.status === "warn").length;
  const ok = failures === 0;
  const verdict = ok
    ? warnings === 0
      ? "ok"
      : `ok (${warnings} warning${warnings === 1 ? "" : "s"})`
    : `failed (${failures} check${failures === 1 ? "" : "s"})`;

  if (flag(args.options, "json")) {
    emitJson(context, {
      network: context.network.name,
      ok,
      verdict,
      lag: database.cursor === null || rpc.latestLedger === null ? null : rpc.latestLedger - database.cursor,
      checks,
    });
    return ok ? 0 : 1;
  }

  write(`network:      ${context.network.name}`);
  for (const check of checks) {
    write(`${`${check.name}:`.padEnd(14)}${check.status.toUpperCase().padEnd(6)}${check.detail}`);
  }
  write(`check:        ${verdict}`);
  return ok ? 0 : 1;
}

/**
 * `check`: are the API, the database and the RPC all reachable?
 *
 * A subset of `doctor` built for gating: the three probes run side by side,
 * a failed one is a line saying what failed, and the exit code is the only
 * verdict a script needs. Lag and configuration are not judged here.
 */
async function checkCommand(context: CommandContext): Promise<number> {
  const { deps, args, write } = context;
  const apiUrl = optionValue(args.options, "api") ?? `http://127.0.0.1:${deps.config.PORT}`;
  const [probe, database, rpc] = await Promise.all([
    probeApi(apiUrl),
    databaseCheck(context),
    rpcCheck(context),
  ]);
  const checks: DoctorCheck[] = [
    { name: "api", status: probe.reachable ? "ok" : "fail", detail: probe.summary },
    database.check,
    rpc.check,
  ];
  const failures = checks.filter((check) => check.status === "fail");
  const ok = failures.length === 0;
  const verdict = ok
    ? "ok"
    : `failed: ${failures.map((check) => check.name).join(", ")} unreachable`;

  if (flag(args.options, "json")) {
    emitJson(context, { network: context.network.name, ok, verdict, checks });
    return ok ? 0 : 1;
  }
  write(`network:      ${context.network.name}`);
  for (const check of checks) {
    write(`${`${check.name}:`.padEnd(14)}${check.status.toUpperCase().padEnd(6)}${check.detail}`);
  }
  write(`check:        ${verdict}`);
  return ok ? 0 : 1;
}

/** What the keeper is configured to do, without naming a secret. */
function keeperSummary(
  deps: CliDeps,
  db: DatabaseSync,
): { configured: boolean; summary: string; publicKey: string | null; channels: number | null; dryRun: boolean } {
  const dryRun = deps.config.KEEPER_DRY_RUN;
  if (!deps.config.KEEPER_SECRET) {
    return {
      configured: false,
      summary: `not configured (no KEEPER_SECRET)${dryRun ? ", dry run on" : ""}`,
      publicKey: null,
      channels: null,
      dryRun,
    };
  }
  try {
    // The keeper's own view of its channels: the public key it signs with
    // and how many signing lanes it has. The secret itself is never read
    // out of the config here.
    const keeper = new Keeper(db, {} as CliRpc, deps.config);
    const summary = `${keeper.channelCount} channel(s), signing with ${keeper.publicKey}${
      dryRun ? ", dry run on" : ""
    }`;
    return {
      configured: true,
      summary,
      publicKey: keeper.publicKey,
      channels: keeper.channelCount,
      dryRun,
    };
  } catch (err) {
    return {
      configured: false,
      summary: `unusable (${err instanceof Error ? err.message : String(err)})`,
      publicKey: null,
      channels: null,
      dryRun,
    };
  }
}

/**
 * The live indexer's health, as the API reports it.
 *
 * The running service is the only place this exists: the projection holds
 * the cursor, but not whether the indexer is paused, what it last failed on
 * or how many events failed validation.
 */
export interface ApiIndexerHealth {
  /** The ledger the indexer has applied up to. */
  cursor: number | null;
  /** The ledger the network is on. */
  latestLedger: number | null;
  /** How far behind the indexer is. */
  lag: number | null;
  /** True when the indexer loop is held back at runtime. */
  paused: boolean;
  /** How long ago the network's last ledger closed. */
  freshnessSeconds: number | null;
  /** When the indexer last ran. */
  lastRunAt: string | null;
  /** The last error the indexer ran into. */
  lastError: string | null;
  /** Contract events that failed validation. */
  mismatchedEvents: number | null;
  /** Reconcile passes run. */
  reconciliations: number | null;
  /** Mandate rows the reconciler corrected. */
  corrections: number | null;
}

/** What the API's `/health` says, as far as the CLI reads it. */
export interface ApiHealth {
  /** The API's own verdict: `ok`, `catching_up` or `starting`. */
  status: string;
  /** The network the API serves. */
  network: string | null;
  /** The live indexer's health, when the API runs one. */
  indexer: ApiIndexerHealth | null;
}

/** A number in a JSON body, when the body holds one. */
function jsonNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** A string in a JSON body, when the body holds one. */
function jsonString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/**
 * Read the API's `/health` body.
 *
 * The body is the API's own `HealthResponse`, but the CLI reads it from an
 * HTTP response whose shape it does not control: an older API, a proxy or a
 * different service may answer with something else. Every field is therefore
 * optional, and a body that is not a health report at all yields the API's
 * verdict alone.
 */
export function parseApiHealth(body: unknown): ApiHealth {
  const raw = (
    typeof body === "object" && body !== null ? body : {}
  ) as Record<string, unknown>;
  const rawIndexer =
    typeof raw.indexer === "object" && raw.indexer !== null
      ? (raw.indexer as Record<string, unknown>)
      : null;
  return {
    status: jsonString(raw.status) ?? "unknown",
    network: jsonString(raw.network),
    indexer:
      rawIndexer === null
        ? null
        : {
            cursor: jsonNumber(rawIndexer.cursor),
            latestLedger: jsonNumber(rawIndexer.latestLedger),
            lag: jsonNumber(rawIndexer.lag),
            paused: rawIndexer.paused === true,
            freshnessSeconds: jsonNumber(rawIndexer.freshnessSeconds),
            lastRunAt: jsonString(rawIndexer.lastRunAt),
            lastError: jsonString(rawIndexer.lastError),
            mismatchedEvents: jsonNumber(rawIndexer.mismatchedEvents),
            reconciliations: jsonNumber(rawIndexer.reconciliations),
            corrections: jsonNumber(rawIndexer.corrections),
          },
  };
}

/**
 * Ask a running API instance how it sees itself.
 *
 * The probe is best effort: an API that is not running is a fact the
 * operator wants to know, not a failure of the command.
 */
async function probeApi(url: string): Promise<{
  url: string;
  reachable: boolean;
  summary: string;
  health: ApiHealth | null;
}> {
  const target = url.endsWith("/health") ? url : `${url.replace(/\/$/, "")}/health`;
  try {
    const response = await fetch(target, { signal: AbortSignal.timeout(5_000) });
    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      // A body that is not JSON is not a health report; the verdict below is
      // all that can be said about it.
    }
    const health = parseApiHealth(body);
    const summary = `${health.status}${health.network ? ` on ${health.network}` : ""}`;
    return { url: target, reachable: response.ok, summary: `${target} — ${summary}`, health };
  } catch (err) {
    return {
      url: target,
      reachable: false,
      summary: `${target} — unreachable: ${err instanceof Error ? err.message : String(err)}`,
      health: null,
    };
  }
}

/**
 * `mandate <id>`: one mandate and the charges it has settled.
 *
 * Reads the projection only: no RPC call, no transaction.
 */
async function mandateCommand(context: CommandContext): Promise<number> {
  const { deps, args, write } = context;
  const id = positiveInt(context.args.positionals[0] ?? "", "the mandate id");
  const openDb = deps.openDb ?? openDatabase;
  const db = openDb(databasePath(context.network, args.options));
  try {
    const storage = asStorage(db);
    const mandate = await getMandateById(storage, id);
    if (!mandate) {
      throw new CliError(`no mandate ${id} in the ${context.network.name} projection`);
    }
    const token = (await planTokensByIds(storage, [mandate.plan_id])).get(mandate.plan_id) ?? null;
    const limit = boundedInt(optionValue(args.options, "limit"), "--limit", 10, MAX_LIMIT);
    const charges = await listMandateCharges(storage, id, limit);

    const payload = {
      network: context.network.name,
      mandate: { ...mandate, token },
      charges,
    };
    if (flag(args.options, "json")) {
      emitJson(context, payload);
      return Promise.resolve(0);
    }

    write(`mandate ${mandate.id}`);
    write(`  subscriber:   ${mandate.subscriber}`);
    write(`  merchant:     ${mandate.merchant}`);
    write(`  plan:         ${mandate.plan_id}${token ? ` (token ${token})` : ""}`);
    write(`  amount:       ${mandate.amount}`);
    write(`  period:       ${mandate.period} seconds`);
    write(`  fee:          ${mandate.fee_bps} bps`);
    write(`  status:       ${mandate.status}${mandate.ended_by ? ` (ended by ${mandate.ended_by})` : ""}`);
    write(
      `  charges:      ${mandate.charges_made} made${
        mandate.max_charges > 0 ? ` of at most ${mandate.max_charges}` : ""
      }`,
    );
    write(`  next charge:  ${mandate.next_charge} (${isoTime(mandate.next_charge)})`);
    write(`  last charge:  ${mandate.last_charge}`);
    write(`  ledger:       ${mandate.ledger}`);
    if (charges.length === 0) {
      write("  charges:      none");
    } else {
      write(`  charges (${charges.length}):`);
      for (const charge of charges) {
        write(
          `    ${charge.tx_hash}  amount ${charge.amount}  fee ${charge.fee}  ledger ${charge.ledger}  ${isoTime(
            Math.floor(charge.created_at / 1000),
          )}`,
        );
      }
    }
    return Promise.resolve(0);
  } finally {
    db.close();
  }
}

/**
 * `due`: the mandates that are due for charging.
 *
 * The same rows the API's `/due` returns: the projection's due mandates,
 * each with the `funded` flag the last indexed vault balance gives.
 */
async function dueCommand(context: CommandContext): Promise<number> {
  const { deps, args, write } = context;
  const openDb = deps.openDb ?? openDatabase;
  const db = openDb(databasePath(context.network, args.options));
  try {
    const limit = boundedInt(optionValue(args.options, "limit"), "--limit", 50, MAX_LIMIT);
    const storage = asStorage(db);
    const rows = await listDueMandates(storage, context.now, limit);
    const tokens = await planTokensByIds(storage, rows.map((row) => row.plan_id));
    const balances = await listLatestVaultBalances(storage, rows.map((row) => row.subscriber));

    const due = rows.map((row) => {
      const token = tokens.get(row.plan_id);
      const balance = token ? balances.get(row.subscriber)?.get(token) : undefined;
      return {
        id: row.id,
        subscriber: row.subscriber,
        merchant: row.merchant,
        next_charge: row.next_charge,
        amount: row.amount,
        // Amounts are compared as bigints: a balance is a decimal string in
        // the token's smallest unit and must never round-trip through a
        // JavaScript number.
        funded: balance !== undefined && BigInt(balance) >= BigInt(row.amount),
      };
    });

    if (flag(args.options, "json")) {
      emitJson(context, { network: context.network.name, now: context.now, due });
      return Promise.resolve(0);
    }

    if (due.length === 0) {
      write("no mandate is due for charging");
      return Promise.resolve(0);
    }
    write(`${due.length} mandate(s) due for charging:`);
    for (const row of due) {
      write(
        `  ${row.id}  ${row.subscriber}  ${row.merchant}  amount ${row.amount}  due ${row.next_charge} (${isoTime(
          row.next_charge,
        )})  funded ${row.funded ? "yes" : "no"}`,
      );
    }
    return Promise.resolve(0);
  } finally {
    db.close();
  }
}

/**
 * `charge <id>`: settle one mandate now.
 *
 * The charge is built, signed and submitted by the keeper itself, so it
 * goes through the same code path as a scheduled pass — the same fee
 * selection, the same key rotation, the same scrubbing of secrets from
 * errors. The command adds the confirmation gate and the report.
 */
async function chargeCommand(context: CommandContext): Promise<number> {
  const { deps, args, write } = context;
  const id = positiveInt(context.args.positionals[0] ?? "", "the mandate id");
  if (!flag(args.options, "yes")) {
    throw new CliError(
      "refusing to charge without --yes: a charge moves a subscriber's money and spends a fee",
    );
  }
  if (!deps.config.KEEPER_SECRET) {
    throw new CliError("KEEPER_SECRET is not set; the charge cannot be signed");
  }

  const openDb = deps.openDb ?? openDatabase;
  const db = openDb(databasePath(context.network, args.options));
  const asJson = flag(args.options, "json");
  try {
    const mandate = await getMandateById(asStorage(db), id);
    if (!mandate) {
      throw new CliError(`no mandate ${id} in the ${context.network.name} projection`);
    }
    // The report is JSON when the operator asked for it, so nothing else is
    // written to stdout: the output has to stay parseable.
    if (!asJson) {
      if (mandate.next_charge > context.now) {
        write(
          `note: mandate ${id} is not due until ${mandate.next_charge} (${isoTime(mandate.next_charge)}); the contract may refuse the charge`,
        );
      }
      write(
        `charging mandate ${id} (${mandate.subscriber} -> ${mandate.merchant}, amount ${mandate.amount})`,
      );
    }
    const rpc = (deps.rpc ?? makeRpc)(context.network);
    // The keeper signs with the key the environment holds, but it charges the
    // contracts of the network the command operates on.
    const keeper = new Keeper(db, rpc, keeperConfigFor(deps.config, context.network));
    const result = await keeper.settle(id);

    if (asJson) {
      emitJson(context, {
        network: context.network.name,
        mandateId: id,
        // The amount stays the string the projection stores.
        amount: mandate.amount,
        nextCharge: mandate.next_charge,
        status: result.status,
        txHash: result.txHash ?? null,
        error: result.error ?? null,
      });
      return result.status === "failed" ? 1 : 0;
    }

    if (result.status === "settled") {
      write(`settled: ${result.txHash ?? "no transaction hash"}`);
      return 0;
    }
    if (result.status === "simulated") {
      write(`simulated: nothing was submitted${result.error ? ` (${result.error})` : ""}`);
      return 0;
    }
    write(`failed: ${result.error ?? "the charge did not settle"}`);
    return 1;
  } finally {
    db.close();
  }
}

/**
 * The keeper's configuration for one network.
 *
 * The keeper reads the contracts and the passphrase it charges from the
 * configuration, so a command that operates on another network needs that
 * network's contracts — otherwise it would charge the default network's
 * contract with another network's projection. The signing keys stay the ones
 * the environment holds: the keeper signs with the same key on every network.
 */
function keeperConfigFor(config: Config, network: NetworkConfig): Config {
  return {
    ...config,
    VAULT_ID: network.vaultId,
    SUBSCRIPTION_ID: network.subscriptionId,
    NETWORK_PASSPHRASE: network.networkPassphrase,
  };
}

/**
 * `reindex`: rebuild the projection from a ledger.
 *
 * The cursor is moved back and the indexer is run until it has caught up
 * again. Every write the indexer makes is an idempotent upsert or an
 * INSERT OR IGNORE, so re-applying a ledger range leaves the projection
 * exactly as it was — which is what makes this safe to run.
 */
async function reindexCommand(context: CommandContext): Promise<number> {
  const { deps, args, write } = context;
  if (!flag(args.options, "yes")) {
    throw new CliError(
      "refusing to re-index without --yes: the projection is rewritten and the cursor moves back",
    );
  }
  const openDb = deps.openDb ?? openDatabase;
  const db = openDb(databasePath(context.network, args.options));
  try {
    const from = optionValue(args.options, "from");
    const start = from === undefined ? context.network.startLedger : nonNegativeInt(from, "--from");
    const before = readCursor(db, 0);

    // Moving the cursor forward would leave the ledgers in between unapplied:
    // the indexer starts at the cursor, so it would never see them and the
    // projection would carry a gap nobody is told about. Re-indexing *back*
    // is safe — the events are re-applied — but skipping forward is a loss,
    // so the operator has to accept it out loud.
    if (before > 0 && start > before && !flag(args.options, "skip-ahead")) {
      throw new CliError(
        `refusing to move the cursor forward from ${before} to ${start}: the ledgers in between would never be applied; re-index from ${before} or lower, or pass --skip-ahead to accept the gap`,
      );
    }

    writeCursor(db, start);
    const rpc = (deps.rpc ?? makeRpc)(context.network);
    const archive = context.network.archiveUrl ? new HttpArchive(context.network.archiveUrl) : undefined;
    const indexer = new Indexer(db, rpc, context.network, undefined, archive);
    const applied = await indexer.catchUp();
    const cursor = readCursor(db, 0);

    if (flag(args.options, "json")) {
      emitJson(context, {
        network: context.network.name,
        from: start,
        previousCursor: before,
        cursor,
        applied,
      });
      return 0;
    }
    write(
      `re-indexed ${context.network.name} from ledger ${start} (cursor was ${before}): ${applied} event(s) applied, cursor now ${cursor}`,
    );
    return 0;
  } finally {
    db.close();
  }
}

/** A required, positive ledger option. */
function ledgerOption(options: Record<string, string | true>, name: string): number {
  const raw = optionValue(options, name);
  if (raw === undefined) throw new CliError(`--${name} <ledger> is required`);
  return positiveInt(raw, `--${name}`);
}

/** `backfill`: reprocess one ledger range, leaving the cursor where it is. */
async function backfillCommand(context: CommandContext): Promise<number> {
  const { deps, args, write, network } = context;
  const from = ledgerOption(args.options, "from");
  const to = ledgerOption(args.options, "to");
  if (from > to) throw new CliError(`--from (${from}) must not be after --to (${to})`);
  if (!flag(args.options, "yes")) {
    throw new CliError(
      "refusing to backfill without --yes: the range's events are re-applied to the projection",
    );
  }
  const usePostgres =
    network.databaseUrl !== undefined && optionValue(args.options, "database") === undefined;
  const sqlite = usePostgres
    ? undefined
    : (deps.openDb ?? openDatabase)(databasePath(network, args.options));
  const db = sqlite ? asStorage(sqlite) : await (deps.openStore ?? openStorage)(network);
  try {
    const rpc = (deps.rpc ?? makeRpc)(network);
    const archive = network.archiveUrl ? new HttpArchive(network.archiveUrl) : undefined;
    const indexer = new Indexer(db, rpc, network, undefined, archive);
    const result = await indexer.backfillRange(from, to);
    if (flag(args.options, "json")) {
      emitJson(context, { network: network.name, from, to, ...result });
    } else {
      write(
        `backfilled ${network.name} ledgers ${from}-${to}: ${result.events} event(s) read, ${result.recovered} recovered, ${result.mismatched} mismatched, ${result.deadLettered} dead-lettered`,
      );
    }
    // An event that could not be projected leaves the gap partly open.
    return result.mismatched + result.deadLettered > 0 ? 1 : 0;
  } finally {
    await db.close();
  }
}

async function backupCommand(context: CommandContext): Promise<number> {
  const { deps, args, write } = context;
  const openDb = deps.openDb ?? openDatabase;
  const db = openDb(databasePath(context.network, args.options));
  try {
    const path = args.positionals[0] as string;
    backupDatabase(db, path);
    write(`backed up ${context.network.name} to ${path}`);
    return 0;
  } finally {
    db.close();
  }
}

/** The export command: stream one merchant's state as a single JSON document. */
async function exportCommand(context: CommandContext): Promise<number> {
  const { deps, args, write } = context;
  const merchant = optionValue(args.options, "merchant");
  if (merchant === undefined) throw new CliError("--merchant <address> is required");
  if (!addressSchema.safeParse(merchant).success) {
    throw new CliError("--merchant must be a Stellar address (a G... account or a C... contract)");
  }
  const openDb = deps.openDb ?? openDatabase;
  const db = openDb(databasePath(context.network, args.options));
  try {
    const lines = exportMerchant(asStorage(db), {
      merchant,
      network: context.network.name,
      exportedAt: new Date(context.now * 1000),
    });
    for await (const line of lines) write(line);
    return 0;
  } finally {
    db.close();
  }
}

/** Show applied and pending database migrations for the configured store. */
async function migrationsCommand(context: CommandContext): Promise<number> {
  const { deps, args, write } = context;
  const openDb = deps.openDb ?? openDatabase;
  const db = openDb(databasePath(context.network, args.options));
  try {
    const storage = asStorage(db);
    const status = await getMigrationStatus(storage);
    if (flag(args.options, "json")) {
      write(JSON.stringify(status, null, 2));
    } else {
      write(`dialect: ${status.dialect}`);
      write(`applied (${status.applied.length}):`);
      for (const m of status.applied) {
        write(`  v${m.version}  ${m.name}  [applied]`);
      }
      write(`pending (${status.pending.length}):`);
      for (const m of status.pending) {
        write(`  v${m.version}  ${m.name}  [pending]`);
      }
    }
    return 0;
  } finally {
    db.close();
  }
}

/** Run one command. */
async function runCommand(context: CommandContext): Promise<number> {
  switch (context.spec.name) {
    case "status":
      return statusCommand(context);
    case "doctor":
      return doctorCommand(context);
    case "check":
      return checkCommand(context);
    case "mandate":
      return mandateCommand(context);
    case "due":
      return dueCommand(context);
    case "charge":
      return chargeCommand(context);
    case "reindex":
      return reindexCommand(context);
    case "backfill":
      return backfillCommand(context);
    case "backup":
      return backupCommand(context);
    case "export":
      return exportCommand(context);
    case "migrations":
      return migrationsCommand(context);
    default:
      throw new CliError(`unknown command '${context.spec.name}'`);
  }
}

/** What the command line asks for. */
export type CliPlan =
  /** The operator asked for help; the text is what to print. */
  | { kind: "help"; text: string }
  /** The command line is wrong; the message says what is wrong with it. */
  | { kind: "error"; message: string; hint?: string }
  /** A command to run, with its arguments parsed. */
  | { kind: "run"; spec: CommandSpec; args: ParsedArgs };

/**
 * Work out what a command line asks for.
 *
 * The answer needs no configuration and no database, so `--help` works even
 * when the environment is broken: an operator asking what the CLI can do
 * must get an answer, not a validation error about a contract id.
 */
export function planCli(argv: string[]): CliPlan {
  const first = argv[0];
  if (first === undefined) {
    return {
      kind: "error",
      message: "no command given",
      hint: "Run 'npm run cli -- --help' for the list of commands.",
    };
  }
  if (first === "--help" || first === "-h") {
    return { kind: "help", text: helpText() };
  }
  if (first === "help") {
    const target = argv[1];
    if (target === undefined) return { kind: "help", text: helpText() };
    const spec = COMMANDS.get(target);
    if (!spec) {
      return {
        kind: "error",
        message: `unknown command '${target}'`,
        hint: `Known commands: ${COMMAND_LIST.map((command) => command.name).join(", ")}.`,
      };
    }
    return { kind: "help", text: commandHelp(spec) };
  }

  const spec = COMMANDS.get(first);
  if (!spec) {
    return {
      kind: "error",
      message: `unknown command '${first}'`,
      hint: `Known commands: ${COMMAND_LIST.map((command) => command.name).join(", ")}. Run 'npm run cli -- --help' for usage.`,
    };
  }

  let args: ParsedArgs;
  try {
    args = parseArgs(argv.slice(1), spec);
  } catch (err) {
    return {
      kind: "error",
      message: err instanceof Error ? err.message : String(err),
      hint: `Run 'npm run cli -- ${spec.name} --help' for usage.`,
    };
  }
  if (flag(args.options, "help")) {
    return { kind: "help", text: commandHelp(spec) };
  }
  if (args.positionals.length !== spec.positionals.length) {
    return {
      kind: "error",
      message: `'${spec.name}' takes ${spec.positionals.length} argument(s), got ${args.positionals.length}`,
      hint: `Run 'npm run cli -- ${spec.name} --help' for usage.`,
    };
  }
  return { kind: "run", spec, args };
}

/** Run a planned command. */
async function execute(plan: { spec: CommandSpec; args: ParsedArgs }, deps: CliDeps): Promise<number> {
  const write = deps.write ?? ((line: string) => process.stdout.write(`${line}\n`));
  const writeError =
    deps.writeError ?? ((line: string) => process.stderr.write(`${line}\n`));
  try {
    const context: CommandContext = {
      deps,
      spec: plan.spec,
      args: plan.args,
      write,
      writeError,
      network: resolveNetwork(deps, plan.args.options),
      now: (deps.now ?? (() => Math.floor(Date.now() / 1000)))(),
    };
    return await runCommand(context);
  } catch (err) {
    writeError(`error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

/**
 * Run the CLI and answer the exit code.
 *
 * Nothing here throws: an invalid argument and a failed operation both come
 * back as a message on stderr and a non-zero exit code, which is what a
 * shell script driving the CLI needs.
 */
export async function runCli(argv: string[], deps: CliDeps): Promise<number> {
  const write = deps.write ?? ((line: string) => process.stdout.write(`${line}\n`));
  const writeError =
    deps.writeError ?? ((line: string) => process.stderr.write(`${line}\n`));

  const plan = planCli(argv);
  if (plan.kind === "help") {
    write(plan.text);
    return 0;
  }
  if (plan.kind === "error") {
    writeError(`error: ${plan.message}`);
    if (plan.hint) writeError(plan.hint);
    return 1;
  }
  return execute(plan, deps);
}

/** The script's entry point: read the environment, then run the CLI. */
async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const write = (line: string): void => {
    process.stdout.write(`${line}\n`);
  };
  const writeError = (line: string): void => {
    process.stderr.write(`${line}\n`);
  };
  try {
    const plan = planCli(argv);
    if (plan.kind === "help") {
      write(plan.text);
      return;
    }
    if (plan.kind === "error") {
      writeError(`error: ${plan.message}`);
      if (plan.hint) writeError(plan.hint);
      process.exitCode = 1;
      return;
    }
    // The same `.env` the service reads on SIGHUP: an operator who copied
    // `.env.example` to `.env` gets the configuration the service runs with.
    // Variables already in the environment win, so an exported value always
    // beats the file.
    try {
      process.loadEnvFile();
    } catch {
      // No `.env` file: the process environment is the source of truth.
    }
    const config = loadConfig();
    const networks = networkConfigs(config);
    process.exitCode = await execute(plan, { config, networks, write, writeError });
  } catch (err) {
    writeError(`error: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}

// Only run when this file is the program, not when a test imports it.
const entry = process.argv[1];
if (entry !== undefined && pathToFileURL(entry).href === import.meta.url) {
  await main();
}
