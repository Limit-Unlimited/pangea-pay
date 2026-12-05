import { enqueue, usesFineract } from "@pangea/ledger";
import { randomUUID } from "crypto";
import { and, eq } from "drizzle-orm";
import type { Session } from "next-auth";
import { z } from "zod";
import { accounts, balanceChangeRequests, db, nextReference, nostroAccounts, nostroEntries } from "@pangea/db";
import { auth } from "@/auth";
import { err, notFound, ok, unauthorized } from "@/lib/api/response";
import { writeAuditLog } from "@/lib/audit/audit.service";
import { requirePermission } from "@/lib/auth/permissions";

type BalanceChangeInsert = typeof balanceChangeRequests.$inferInsert;
type Decision = "approved" | "rejected" | "cancelled";

export const balanceChangeAmount = z.number().positive().max(10_000_000)
  .refine((amount) => /^\d+(\.\d{1,4})?$/.test(String(amount)), "Use up to four decimal places.")
  .transform((amount) => amount.toFixed(4));

export function balanceUnits(amount: string): bigint {
  const [whole, fraction = ""] = amount.split(".");
  return BigInt(whole + fraction.padEnd(4, "0"));
}

export function formatBalance(units: bigint): string {
  const negative = units < BigInt(0);
  const digits = (negative ? -units : units).toString().padStart(5, "0");
  if (digits.length > 18) throw new DecisionError("The resulting balance is outside the supported range.");
  return `${negative ? "-" : ""}${digits.slice(0, -4)}.${digits.slice(-4)}`;
}

export async function createBalanceChangeRequest(
  actor: Session["user"],
  details: Pick<BalanceChangeInsert, "accountId" | "kind" | "direction" | "amount" | "currency" | "reason" |
    "nostroAccountId" | "valueDate" | "reference">,
) {
  return db.transaction(async (tx) => {
    const request = {
      ...details,
      id: randomUUID(),
      tenantId: actor.tenantId,
      requestRef: await nextReference("BCR", 6, tx),
      requestedBy: actor.id,
      status: "pending" as const,
    };
    await tx.insert(balanceChangeRequests).values(request);
    await writeAuditLog({
      tenantId: actor.tenantId,
      actorId: actor.id,
      actorEmail: actor.email ?? undefined,
      action: "balance_change.requested",
      resource: "balance_change_request",
      resourceId: request.id,
      newValue: request,
      reason: request.reason,
    }, tx);
    const [created] = await tx.select().from(balanceChangeRequests)
      .where(and(eq(balanceChangeRequests.id, request.id), eq(balanceChangeRequests.tenantId, actor.tenantId)));
    return created;
  });
}

class DecisionError extends Error {
  constructor(message: string) {
    super(message);
  }
}

const decisionSchema = z.object({ note: z.string().trim().max(500).optional() });

export async function decideBalanceChange(req: Request, id: string, status: Decision) {
  const session = await auth();
  if (!session?.user) return unauthorized();
  const denied = await requirePermission(session, "wallets.manage");
  if (denied) return denied;

  const parsed = decisionSchema.safeParse(status === "cancelled" ? {} : await req.json().catch(() => null));
  if (!parsed.success) return err(parsed.error.issues[0]?.message ?? "Invalid request");

  const { id: actorId, tenantId, email } = session.user;
  const decisionNote = parsed.data.note || null;
  const scope = and(eq(balanceChangeRequests.id, id), eq(balanceChangeRequests.tenantId, tenantId));

  try {
    return await db.transaction(async (tx) => {
      const [request] = await tx.select().from(balanceChangeRequests).where(scope).limit(1);
      if (!request) return notFound("Balance change request");

      const ownRequest = request.requestedBy === actorId;
      if (status === "approved" && ownRequest) return err("A different person must approve this request.", 403);
      if (status === "rejected" && ownRequest) return err("A different person must reject this request.", 403);
      if (status === "cancelled" && !ownRequest) return err("Only the requester can cancel this request.", 403);

      const decision = { status, decisionNote, decidedBy: actorId, decidedAt: new Date() };
      const [claim] = await tx.update(balanceChangeRequests).set(decision)
        .where(and(scope, eq(balanceChangeRequests.status, "pending")));
      if (claim.affectedRows !== 1) return err("This request is no longer pending.", 409);

      const audit = {
        tenantId,
        actorId,
        actorEmail: email ?? undefined,
        reason: request.reason,
      };
      const decisionDetails = {
        requestId: id,
        requestRef: request.requestRef,
        requestedBy: request.requestedBy,
        decidedBy: actorId,
        decisionNote,
      };

      if (status !== "approved") {
        await writeAuditLog({
          ...audit,
          action: status === "rejected" ? "balance_change.rejected" : "balance_change.cancelled",
          resource: "balance_change_request",
          resourceId: id,
          oldValue: { status: "pending" },
          newValue: { status, ...decisionDetails },
        }, tx);
        return ok({ id, ...decision });
      }

      const accountScope = and(eq(accounts.id, request.accountId), eq(accounts.tenantId, tenantId));
      const [account] = await tx.select().from(accounts).where(accountScope).limit(1).for("update");
      if (!account || account.status !== "active") throw new DecisionError("Account must be active to change its balance.");
      if (account.currency !== request.currency) throw new DecisionError("The account currency has changed.");

      const fineract = await usesFineract(tenantId, tx);
      const amount = balanceUnits(request.amount);
      let balances;
      if (!fineract) {
        const available = balanceUnits(account.availableBalance);
        const delta = request.direction === "credit" ? amount : -amount;
        if (request.direction === "debit" && amount > available) {
          throw new DecisionError("Debit amount exceeds available balance.");
        }
        balances = {
          currentBalance: formatBalance(balanceUnits(account.currentBalance) + delta),
          availableBalance: formatBalance(available + delta),
        };
      }

      if (request.kind === "fund") {
        if (!request.nostroAccountId || !request.valueDate || request.direction !== "credit") {
          throw new DecisionError("Invalid funding request.");
        }
        const nostroScope = and(eq(nostroAccounts.id, request.nostroAccountId), eq(nostroAccounts.tenantId, tenantId));
        const [nostro] = await tx.select().from(nostroAccounts).where(nostroScope).limit(1).for("update");
        if (!nostro || nostro.status !== "active") throw new DecisionError("Nostro account must be active.");
        if (nostro.currency !== request.currency) throw new DecisionError("Nostro currency does not match account currency.");

        const bookBalance = balanceUnits(nostro.bookBalance);
        if (amount > bookBalance) throw new DecisionError("Insufficient nostro book balance.");
        const runningBalance = formatBalance(bookBalance - amount);

        await tx.insert(nostroEntries).values({
          nostroAccountId: nostro.id,
          tenantId,
          entryRef: request.reference,
          valueDate: new Date(request.valueDate),
          direction: "debit",
          amount: request.amount,
          currency: nostro.currency,
          runningBalance,
          description: Array.from(`Fund customer account ${account.accountNumber} — ${request.reason}`).slice(0, 500).join(""),
          recordedBy: actorId,
        });
        await tx.update(nostroAccounts).set({ bookBalance: runningBalance }).where(nostroScope);
      }

      if (balances) {
        await tx.update(accounts).set(balances).where(accountScope);
      } else {
        const operation = {
          tenantId, accountId: account.id, operationId: id,
          amount: { amount: request.amount, currency: request.currency },
          note: request.reason,
        };
        if (request.kind === "fund") await enqueue("fund", operation, `${id}:fund`, tx);
        else await enqueue("adjust", { ...operation, direction: request.direction }, `${id}:adjust`, tx);
      }
      await writeAuditLog({
        ...audit,
        action: "account.balance_adjusted",
        resource: "account",
        resourceId: account.id,
        oldValue: { currentBalance: account.currentBalance, availableBalance: account.availableBalance },
        newValue: {
          ...decisionDetails,
          ...balances,
          approvedBy: actorId,
          amount: request.amount,
          direction: request.direction,
          ...(request.kind === "fund" ? { fundedFrom: request.nostroAccountId } : {}),
        },
      }, tx);
      return ok({ id, ...decision });
    });
  } catch (error) {
    if (error instanceof DecisionError) return err(error.message, 422);
    throw error;
  }
}
