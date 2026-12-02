import { isDeepStrictEqual } from "node:util";
import { db, ledgerOutbox, type Database } from "@pangea/db";
import { and, asc, eq, lte, or, sql } from "drizzle-orm";
import { FineractError } from "./fineract/client";
import type { Ledger, LedgerInput } from "./types";

type Operation = Exclude<keyof Ledger, "balance">;
type Executor = Pick<Database, "insert" | "query">;
type OutboxRow = typeof ledgerOutbox.$inferSelect;
const maxAttempts = 10;
const leaseMs = 10 * 60_000;

export async function enqueue<Op extends Operation>(
  operation: Op,
  payload: LedgerInput<NoInfer<Op>>,
  idempotencyKey: string,
  executor: Executor = db,
): Promise<void> {
  if (!idempotencyKey.trim() || idempotencyKey.length > 150) throw new Error("Invalid ledger outbox idempotency key");
  await executor.insert(ledgerOutbox).values({
    tenantId: payload.tenantId, operation, payload, idempotencyKey,
  }).onDuplicateKeyUpdate({ set: { id: sql`${ledgerOutbox.id}` } });
  const stored = await executor.query.ledgerOutbox.findFirst({
    where: eq(ledgerOutbox.idempotencyKey, idempotencyKey),
  });
  if (!stored || stored.tenantId !== payload.tenantId || stored.operation !== operation
      || !isDeepStrictEqual(stored.payload, payload)) {
    throw new Error("Ledger outbox key already identifies a different operation");
  }
}

function dispatch(ledger: Ledger, row: OutboxRow) {
  const payload = row.payload as { tenantId?: string } | null;
  if (payload?.tenantId !== row.tenantId) throw new Error("Invalid ledger outbox tenant");
  switch (row.operation) {
    case "openWallet": return ledger.openWallet(payload as LedgerInput<"openWallet">);
    case "reserve": return ledger.reserve(payload as LedgerInput<"reserve">);
    case "settle": return ledger.settle(payload as LedgerInput<"settle">);
    case "release": return ledger.release(payload as LedgerInput<"release">);
    case "fund": return ledger.fund(payload as LedgerInput<"fund">);
    case "adjust": return ledger.adjust(payload as LedgerInput<"adjust">);
    case "transfer": return ledger.transfer(payload as LedgerInput<"transfer">);
    default: throw new Error("Unknown ledger outbox operation");
  }
}

function retryable(error: unknown): boolean {
  if (error instanceof FineractError) return error.retryable;
  // Drizzle wraps the driver error as its cause.
  const failure = error as { code?: string; cause?: { code?: string } } | null;
  const code = failure?.cause?.code ?? failure?.code;
  return code !== undefined && [
    "ER_LOCK_DEADLOCK", "ER_LOCK_WAIT_TIMEOUT", "PROTOCOL_CONNECTION_LOST",
    "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EPIPE",
  ].includes(code);
}

export async function processOutbox({ ledger, limit = 50, now = new Date() }: {
  ledger: Ledger;
  limit?: number;
  now?: Date;
}): Promise<void> {
  if (!Number.isSafeInteger(limit) || limit < 0) throw new Error("Invalid ledger outbox limit");
  if (limit === 0) return;
  const staleBefore = new Date(now.getTime() - leaseMs);
  const pendingDue = and(eq(ledgerOutbox.status, "pending"), lte(ledgerOutbox.nextAttemptAt, now));
  const stale = and(eq(ledgerOutbox.status, "processing"), lte(ledgerOutbox.updatedAt, staleBefore));
  const rows = await db.select().from(ledgerOutbox).where(or(pendingDue, stale))
    .orderBy(asc(ledgerOutbox.nextAttemptAt), asc(ledgerOutbox.id)).limit(limit);
  const started = Date.now();

  for (const row of rows) {
    const claimTime = new Date(now.getTime() + (Date.now() - started));
    const reclaiming = row.status === "processing";
    const claimable = and(eq(ledgerOutbox.id, row.id), eq(ledgerOutbox.attempts, row.attempts),
      reclaiming ? stale : pendingDue);
    if (row.attempts >= maxAttempts) {
      await db.update(ledgerOutbox).set({ status: "failed", lastError: "Final ledger outbox attempt expired" })
        .where(claimable);
      continue;
    }
    const attempts = row.attempts + 1;
    const [claim] = await db.update(ledgerOutbox).set({ status: "processing", attempts, updatedAt: claimTime })
      .where(claimable);
    if (claim.affectedRows !== 1) continue;

    // The attempt number fences off a worker whose lease expired while it was dispatching.
    const owned = and(eq(ledgerOutbox.id, row.id), eq(ledgerOutbox.status, "processing"), eq(ledgerOutbox.attempts, attempts));
    let result: Awaited<ReturnType<typeof dispatch>>;
    try {
      result = await dispatch(ledger, row);
    } catch (error) {
      const retry = retryable(error) && attempts < maxAttempts;
      const nextAttemptAt = new Date(now.getTime() + (Date.now() - started)
        + Math.min(1_000 * 2 ** (attempts - 1), 60_000));
      // Persist a controlled message for Fineract and database errors. Their bodies may contain customer data.
      const lastError = error instanceof FineractError
        ? error.message : retryable(error) ? "Temporary ledger database failure" : "Ledger operation failed";
      await db.update(ledgerOutbox).set({
        status: retry ? "pending" : "failed",
        ...(retry ? { nextAttemptAt } : {}),
        lastError,
      }).where(owned);
      continue;
    }
    await db.update(ledgerOutbox).set({
      status: "done", result: result === undefined ? null : JSON.stringify(result), lastError: null,
    }).where(owned);
  }
}
