import { NextRequest } from "next/server";
import { db, transactions, transactionStatusHistory, customers, accounts, users } from "@pangea/db";
import { eq, and, desc } from "drizzle-orm";
import { auth } from "@/auth";
import { requirePermission } from "@/lib/auth/permissions";
import { ok, err, unauthorized } from "@/lib/api/response";

type Params = { params: Promise<{ id: string }> };

// GET /api/transactions/[id] — full transaction detail with history
export async function GET(_req: NextRequest, { params }: Params) {
  const session = await auth();
  if (!session?.user) return unauthorized();
  const denied = await requirePermission(session, "payments.read");
  if (denied) return denied;

  const { id } = await params;

  const [txn] = await db
    .select()
    .from(transactions)
    .where(and(eq(transactions.id, id), eq(transactions.tenantId, session.user.tenantId)))
    .limit(1);

  if (!txn) return err("Transaction not found", 404);

  const [customer] = await db
    .select({ firstName: customers.firstName, lastName: customers.lastName, customerRef: customers.customerRef, id: customers.id })
    .from(customers)
    .where(and(eq(customers.id, txn.customerId), eq(customers.tenantId, session.user.tenantId)))
    .limit(1);

  let fromAccount = null;
  if (txn.fromAccountId) {
    const [acc] = await db
      .select({ accountNumber: accounts.accountNumber, currency: accounts.currency, accountType: accounts.accountType })
      .from(accounts)
      .where(and(eq(accounts.id, txn.fromAccountId), eq(accounts.tenantId, session.user.tenantId)))
      .limit(1);
    fromAccount = acc ?? null;
  }

  const history = await db
    .select({
      id:          transactionStatusHistory.id,
      fromStatus:  transactionStatusHistory.fromStatus,
      toStatus:    transactionStatusHistory.toStatus,
      reason:      transactionStatusHistory.reason,
      performedBy: transactionStatusHistory.performedBy,
      createdAt:   transactionStatusHistory.createdAt,
      actorName:   users.firstName,
    })
    .from(transactionStatusHistory)
    .leftJoin(users, and(eq(transactionStatusHistory.performedBy, users.id), eq(users.tenantId, session.user.tenantId)))
    .where(and(eq(transactionStatusHistory.transactionId, id), eq(transactionStatusHistory.tenantId, session.user.tenantId)))
    .orderBy(desc(transactionStatusHistory.createdAt));

  return ok({ txn, customer, fromAccount, history });
}
