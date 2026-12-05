import { usesFineract } from "@pangea/ledger";
import { NextRequest } from "next/server";
import { z } from "zod";
import { eq, and } from "drizzle-orm";
import { db, accounts } from "@pangea/db";
import { auth } from "@/auth";
import { requirePermission } from "@/lib/auth/permissions";
import { ok, err, unauthorized, notFound } from "@/lib/api/response";
import { balanceChangeAmount, balanceUnits, createBalanceChangeRequest } from "@/lib/accounts/balance-changes";

const schema = z.object({
  amount:    balanceChangeAmount,
  direction: z.enum(["credit", "debit"]),
  reason:    z.string().min(1).max(500),
});

// POST /api/accounts/[id]/adjust
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const session = await auth();
  if (!session?.user) return unauthorized();
  const denied = await requirePermission(session, "wallets.manage");
  if (denied) return denied;

  const { id } = await params;

  const [account] = await db
    .select()
    .from(accounts)
    .where(and(eq(accounts.id, id), eq(accounts.tenantId, session.user.tenantId)))
    .limit(1);

  if (!account) return notFound("Account");

  const body = await req.json().catch(() => null);
  const parsed = schema.safeParse(body);
  if (!parsed.success) return err(parsed.error.issues[0]?.message ?? "Invalid request");

  const { amount, direction, reason } = parsed.data;

  if (direction === "debit" && balanceUnits(amount) > balanceUnits(account.availableBalance)
      && !await usesFineract(session.user.tenantId)) {
    return err("Debit amount exceeds available balance", 422);
  }

  const request = await createBalanceChangeRequest(session.user, {
    accountId: id, kind: "adjust", direction, amount, currency: account.currency, reason,
  });
  return ok(request, 201);
}
