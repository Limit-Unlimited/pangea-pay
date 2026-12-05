import { db, transactions, transactionStatusHistory } from "@pangea/db";
import { and, eq, isNull } from "drizzle-orm";
import { refreshLedgerBalance } from "./balance-cache";
import { compare, format, parse, sub } from "./decimal";
import { FineractError } from "./fineract/client";
import { getLedgerForTenant } from "./provider";
import { enqueue } from "./outbox";
import type { Ledger } from "./types";

export const LEDGER_AUTHORISING = "Authorising funds";

type Payment = {
  tenantId: string;
  transactionId: string;
  accountId: string;
  referenceNumber: string;
  sendAmount: string;
  fee: string;
  currency: string;
  status: "pending" | "on_hold" | "completed";
  holdReason?: string | null;
  historyReason: string;
  toAccountId?: string;
};

export async function authoriseLedgerPayment(payment: Payment): Promise<{ message: string; status: 422 | 503 } | null> {
  const { tenantId, transactionId, accountId, referenceNumber, currency, toAccountId } = payment;
  const input = { tenantId, transactionId, accountId };
  // Quotes show the fee inside the send amount ("You send 100, fee 1.50, recipient gets 98.50
  // converted"), so the customer's wallet is debited the send amount only: principal plus fee.
  const reserve = toAccountId ? undefined : {
    amount: { amount: format(parse(payment.sendAmount)), currency }, reason: `Payment ${referenceNumber}`,
  };
  let reserveAttempted = false;
  let authorisedLedger: Ledger | undefined;
  let failure: { message: string; status: 422 | 503 } | null = null;
  if (!toAccountId && compare(payment.fee, payment.sendAmount) >= 0) {
    failure = { message: "Amount is too small to cover the fee", status: 422 };
  } else try {
    const ledger = await getLedgerForTenant(tenantId);
    if (!ledger) throw new Error("Ledger is unavailable");
    if (toAccountId) {
      await ledger.transfer({
        tenantId, transactionId, fromAccountId: accountId, toAccountId,
        amount: { amount: payment.sendAmount, currency },
      });
    } else if (reserve) {
      reserveAttempted = true;
      await ledger.reserve({ ...input, ...reserve });
    }
    authorisedLedger = ledger;
  } catch (error) {
    const rejected = error instanceof FineractError && !error.retryable
      && error.status !== null && error.status >= 400 && error.status < 500;
    failure = rejected
      ? { message: "Insufficient available balance", status: 422 }
      : { message: "Ledger unavailable", status: 503 };
  }

  await db.transaction(async (tx) => {
    const status = failure ? "failed" : payment.status;
    const now = new Date();
    const [claim] = await tx.update(transactions).set({
      status,
      holdReason: payment.holdReason ?? null,
      heldAt: payment.holdReason ? now : null,
      ...(failure ? { failedAt: now, failureReason: failure.message } : {}),
      ...(status === "completed" ? { completedAt: now } : {}),
    }).where(and(
      eq(transactions.id, transactionId), eq(transactions.tenantId, tenantId),
      eq(transactions.status, "on_hold"), eq(transactions.holdReason, LEDGER_AUTHORISING), isNull(transactions.heldAt),
    ));
    if (claim.affectedRows !== 1) throw new Error("Payment authorisation status has changed");
    await tx.insert(transactionStatusHistory).values({
      transactionId, tenantId, fromStatus: "on_hold", toStatus: status,
      reason: failure?.message ?? payment.historyReason, performedBy: null,
    });
    if (failure?.status === 503 && !toAccountId) {
      await enqueue("release", {
        ...input, reason: failure.message, ...(reserveAttempted && reserve ? { reconcileReserve: reserve } : {}),
      }, `${transactionId}:release`, tx);
    }
  });
  if (authorisedLedger) {
    await Promise.all([
      refreshLedgerBalance(authorisedLedger, { tenantId, accountId }),
      ...(toAccountId ? [refreshLedgerBalance(authorisedLedger, { tenantId, accountId: toAccountId })] : []),
    ]);
  }
  return failure;
}

export async function enqueuePaymentOutcome(
  txn: typeof transactions.$inferSelect,
  status: string,
  reason: string,
  tx: Parameters<typeof enqueue>[3],
): Promise<void> {
  if (!["completed", "failed", "cancelled", "refunded"].includes(status)) return;
  if (!txn.fromAccountId) throw new Error("Ledger payment has no funding account");
  const input = { tenantId: txn.tenantId, transactionId: txn.id, accountId: txn.fromAccountId };
  if (status === "completed") {
    await enqueue("settle", {
      ...input,
      // The fee is inside the send amount, so the payout principal is the remainder.
      principal: { amount: sub(txn.sendAmount, txn.fee), currency: txn.sendCurrency },
      fee: { amount: txn.fee, currency: txn.sendCurrency },
    }, `${txn.id}:settle`, tx);
  } else {
    await enqueue("release", { ...input, reason }, `${txn.id}:release`, tx);
  }
}

export function ledgerPaymentFee(sendAmount: string, quotedFee?: string): string {
  if (quotedFee !== undefined) return quotedFee;
  const percentage = (parse(sendAmount) * BigInt(15) + BigInt(500)) / BigInt(1000);
  return format(percentage < BigInt(5000) ? BigInt(5000) : percentage);
}
