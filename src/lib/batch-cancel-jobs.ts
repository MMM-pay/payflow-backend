import { randomUUID } from "node:crypto";
import {
  Keypair,
  rpc,
  scValToNative,
  StrKey,
  Transaction,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import type { RpcLike } from "./stellar.ts";
import type { Storage } from "./store/types.ts";
import { logger } from "./logger.ts";

export interface SignedMandateCancellation {
  mandateId: number;
  transaction: string;
}

export class InvalidCancellationTransaction extends Error {}

export function validateCancellationTransaction(
  input: SignedMandateCancellation,
  merchant: string,
  subscriptionId: string,
  networkPassphrase: string,
): string {
  let tx: Transaction;
  try {
    const parsed = TransactionBuilder.fromXDR(input.transaction, networkPassphrase);
    if (!(parsed instanceof Transaction)) {
      throw new Error("fee-bump transactions are not accepted");
    }
    tx = parsed;
  } catch (error) {
    throw new InvalidCancellationTransaction("transaction XDR is invalid for this network", { cause: error });
  }

  const merchantKeypair = Keypair.fromPublicKey(merchant);
  const merchantHint = merchantKeypair.signatureHint();
  const merchantSigned = tx.signatures.some((signature) => {
    const hint = signature.hint.toBytes();
    return hint.every((byte, index) => byte === merchantHint[index])
      && merchantKeypair.verify(tx.hash(), signature.signature.toBytes());
  });
  if (tx.source !== merchant || !merchantSigned) {
    throw new InvalidCancellationTransaction("transaction must be signed by the merchant account");
  }
  if (tx.operations.length !== 1 || tx.operations[0]?.type !== "invokeHostFunction") {
    throw new InvalidCancellationTransaction("transaction must contain one end_mandate contract call");
  }
  const hostFunction = tx.operations[0].func;
  if (!("invokeContract" in hostFunction)) {
    throw new InvalidCancellationTransaction("transaction must contain one end_mandate contract call");
  }
  const call = hostFunction.invokeContract;
  if (call.contractAddress.type !== "scAddressTypeContract") {
    throw new InvalidCancellationTransaction("transaction must call the subscription contract");
  }
  const contractId = StrKey.encodeContract(call.contractAddress.contractId.toBytes());
  const args = call.args.map((arg) => scValToNative(arg));
  if (
    contractId !== subscriptionId
    || call.functionName.toString() !== "end_mandate"
    || args[0] !== merchant
    || args[1] !== BigInt(input.mandateId)
  ) {
    throw new InvalidCancellationTransaction(
      "transaction must call end_mandate for this merchant and mandate",
    );
  }
  return tx.toXDR();
}

export interface BatchCancellationJob {
  jobId: string;
  planId: number;
  status: "queued" | "running" | "completed" | "partial_failure" | "failed";
  createdAt: number;
  updatedAt: number;
  transactions: Array<{
    mandateId: number;
    status: "pending" | "submitted" | "completed" | "failed";
    txHash: string | null;
    error: string | null;
  }>;
}

const CONFIRMATION_ATTEMPTS = 60;
const CONFIRMATION_DELAY_MS = 1_000;
const JOB_LEASE_SECONDS = 120;

export class BatchCancelJobs {
  private readonly running = new Set<string>();
  private readonly workerId = randomUUID();
  private readonly db: Storage;
  private readonly server: RpcLike;
  private readonly subscriptionId: string;
  private readonly networkPassphrase: string;

  constructor(
    db: Storage,
    server: RpcLike,
    subscriptionId: string,
    networkPassphrase: string,
  ) {
    this.db = db;
    this.server = server;
    this.subscriptionId = subscriptionId;
    this.networkPassphrase = networkPassphrase;
  }

  async create(
    merchant: string,
    planId: number,
    transactions: SignedMandateCancellation[],
  ): Promise<string> {
    const ordered = transactions.map((transaction) => {
      const transactionXdr = validateCancellationTransaction(
        transaction,
        merchant,
        this.subscriptionId,
        this.networkPassphrase,
      );
      const parsed = TransactionBuilder.fromXDR(transactionXdr, this.networkPassphrase);
      if (!(parsed instanceof Transaction)) {
        throw new InvalidCancellationTransaction("fee-bump transactions are not accepted");
      }
      return {
        mandateId: transaction.mandateId,
        transactionXdr,
        sequence: BigInt(parsed.sequence),
      };
    }).sort((left, right) => left.sequence < right.sequence ? -1 : left.sequence > right.sequence ? 1 : 0);
    if (ordered.some((transaction, index) => transaction.sequence === ordered[index - 1]?.sequence)) {
      throw new InvalidCancellationTransaction("each transaction must use a unique account sequence number");
    }
    if (ordered.some((transaction, index) =>
      index > 0 && transaction.sequence !== ordered[index - 1]!.sequence + 1n
    )) {
      throw new InvalidCancellationTransaction("transactions must use consecutive account sequence numbers");
    }

    const jobId = randomUUID();
    const now = Math.floor(Date.now() / 1000);
    await this.db.transaction(async (storage) => {
      await storage.run(
        `INSERT INTO merchant_jobs (id, merchant, plan_id, status, created_at, updated_at)
         VALUES (?, ?, ?, 'queued', ?, ?)`,
        [jobId, merchant, planId, now, now],
      );
      for (const [position, transaction] of ordered.entries()) {
        await storage.run(
          `INSERT INTO merchant_job_transactions
             (job_id, mandate_id, transaction_xdr, position, status, updated_at)
           VALUES (?, ?, ?, ?, 'pending', ?)`,
          [jobId, transaction.mandateId, transaction.transactionXdr, position, now],
        );
      }
    });
    this.start(jobId);
    return jobId;
  }

  async get(jobId: string, merchant: string): Promise<BatchCancellationJob | null> {
    const job = await this.db.get<{
      id: string;
      plan_id: number;
      status: BatchCancellationJob["status"];
      created_at: number;
      updated_at: number;
    }>(
      "SELECT id, plan_id, status, created_at, updated_at FROM merchant_jobs WHERE id = ? AND merchant = ?",
      [jobId, merchant],
    );
    if (!job) return null;
    const rows = await this.db.all<{
      mandate_id: number;
      status: BatchCancellationJob["transactions"][number]["status"];
      tx_hash: string | null;
      error: string | null;
    }>(
      `SELECT mandate_id, status, tx_hash, error
         FROM merchant_job_transactions
        WHERE job_id = ?
        ORDER BY mandate_id`,
      [jobId],
    );
    return {
      jobId: job.id,
      planId: job.plan_id,
      status: job.status,
      createdAt: job.created_at,
      updatedAt: job.updated_at,
      transactions: rows.map((row) => ({
        mandateId: row.mandate_id,
        status: row.status,
        txHash: row.tx_hash,
        error: row.error,
      })),
    };
  }

  resumePending(): void {
    void this.db.all<{ id: string }>(
      `SELECT id FROM merchant_jobs
        WHERE status = 'queued'
           OR (status = 'running' AND lease_until <= ?)
        ORDER BY created_at`,
      [Math.floor(Date.now() / 1000)],
    ).then((jobs) => {
      for (const job of jobs) this.start(job.id);
    }).catch((error: unknown) => {
      logger.error({ err: error }, "could not resume queued cancellation jobs");
    });
  }

  private start(jobId: string): void {
    if (this.running.has(jobId)) return;
    this.running.add(jobId);
    void this.process(jobId)
      .catch((error: unknown) => {
        logger.error({ err: error, jobId }, "batch mandate cancellation job failed");
        const retry = setTimeout(() => this.start(jobId), JOB_LEASE_SECONDS * 1_000);
        retry.unref();
      })
      .finally(() => this.running.delete(jobId));
  }

  private async process(jobId: string): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    const claimed = await this.db.get<{ id: string }>(
      `UPDATE merchant_jobs
          SET status = 'running', lease_owner = ?, lease_until = ?, updated_at = ?
        WHERE id = ?
          AND (status = 'queued' OR (status = 'running' AND lease_until <= ?))
        RETURNING id`,
      [this.workerId, now + JOB_LEASE_SECONDS, now, jobId, now],
    );
    if (!claimed) return;

    const transactions = await this.db.all<{
      mandate_id: number;
      transaction_xdr: string;
      status: string;
    }>(
      `SELECT mandate_id, transaction_xdr, status
         FROM merchant_job_transactions
        WHERE job_id = ?
        ORDER BY position`,
      [jobId],
    );
    for (const item of transactions) {
      if (item.status === "completed" || item.status === "failed") continue;
      try {
        await this.submit(jobId, item.mandate_id, item.transaction_xdr);
      } catch (error) {
        await this.renewLease(jobId);
        await this.db.run(
          `UPDATE merchant_job_transactions
              SET status = 'failed', error = ?, updated_at = ?
            WHERE job_id = ? AND mandate_id = ?`,
          [safeError(error), Math.floor(Date.now() / 1000), jobId, item.mandate_id],
        );
      }
    }

    const counts = await this.db.get<{
      total: number;
      completed: number;
      failed: number;
    }>(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed,
              SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed
         FROM merchant_job_transactions
        WHERE job_id = ?`,
      [jobId],
    );
    const completed = Number(counts?.completed ?? 0);
    const failed = Number(counts?.failed ?? 0);
    const status: BatchCancellationJob["status"] =
      failed === 0 ? "completed" : completed === 0 ? "failed" : "partial_failure";
    await this.db.run(
      `UPDATE merchant_jobs
          SET status = ?, lease_owner = NULL, lease_until = 0, updated_at = ?
        WHERE id = ? AND lease_owner = ?`,
      [status, Math.floor(Date.now() / 1000), jobId, this.workerId],
    );
  }

  private async submit(jobId: string, mandateId: number, transactionXdr: string): Promise<void> {
    await this.renewLease(jobId);
    const tx = TransactionBuilder.fromXDR(transactionXdr, this.networkPassphrase);
    if (!(tx instanceof Transaction)) {
      throw new Error("stored cancellation transaction is not a standard transaction");
    }
    const txHash = Buffer.from(tx.hash()).toString("hex");
    const now = Math.floor(Date.now() / 1000);
    await this.db.run(
      `UPDATE merchant_job_transactions
          SET status = 'submitted', tx_hash = ?, error = NULL, updated_at = ?
        WHERE job_id = ? AND mandate_id = ?`,
      [txHash, now, jobId, mandateId],
    );

    const sent = await this.server.sendTransaction(tx);
    if (sent.status !== "PENDING" && sent.status !== "DUPLICATE") {
      throw new Error(`Soroban RPC did not accept the transaction (${sent.status})`);
    }
    for (let attempt = 0; attempt < CONFIRMATION_ATTEMPTS; attempt += 1) {
      await this.renewLease(jobId);
      const result = await this.server.getTransaction(txHash);
      if (result.status === rpc.Api.GetTransactionStatus.SUCCESS) {
        await this.db.run(
          `UPDATE merchant_job_transactions
              SET status = 'completed', error = NULL, updated_at = ?
            WHERE job_id = ? AND mandate_id = ?`,
          [Math.floor(Date.now() / 1000), jobId, mandateId],
        );
        return;
      }
      if (result.status === rpc.Api.GetTransactionStatus.FAILED) {
        throw new Error("the cancellation transaction failed on chain");
      }
      if (attempt + 1 < CONFIRMATION_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, CONFIRMATION_DELAY_MS));
      }
    }
    throw new Error("timed out waiting for cancellation transaction confirmation");
  }

  private async renewLease(jobId: string): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    const lease = await this.db.get<{ id: string }>(
      `UPDATE merchant_jobs
          SET lease_until = ?, updated_at = ?
        WHERE id = ? AND status = 'running' AND lease_owner = ?
        RETURNING id`,
      [now + JOB_LEASE_SECONDS, now, jobId, this.workerId],
    );
    if (!lease) throw new Error("cancellation job lease is no longer owned by this worker");
  }
}

function safeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 256).replace(/\s+/g, " ");
}
