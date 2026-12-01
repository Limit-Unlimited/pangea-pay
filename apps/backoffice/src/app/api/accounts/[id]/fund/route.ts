import { NextRequest } from "next/server";
import { z } from "zod";
import { eq, and } from "drizzle-orm";
import { db, accounts, nostroAccounts } from "@pangea/db";
import { auth } from "@/auth";
import { requirePermission } from "@/lib/auth/permissions";
import { ok, err, unauthorized, notFound } from "@/lib/api/response";
import { balanceChangeAmount, balanceUnits, createBalanceChangeRequest } from "@/lib/accounts/balance-changes";

const schema = z.object({
  nostroAccountId: z.string().uuid(),
  amount:          balanceChangeAmount,
  valueDate:       z.string().date(),
  reference:       z.string().max(60).optional(),
  reason:          z.string().min(1).max(500),
});

// POST /api/accounts/[id]/fund — request funding from a nostro account
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const session = await auth();
  if (!session?.user) return unauthorized();
  const denied = await requirePermission(session, "wallets.manage");
  if (denied) return denied;

  const tenantId = session.user.tenantId;
  const { id } = await params;

  const [account] = await db
    .select()
    .from(accounts)
    .where(and(eq(accounts.id, id), eq(accounts.tenantId, tenantId)))
    .limit(1);

  if (!account) return notFound("Account");
  if (account.status !== "active") return err("Account must be active to receive funds", 422);

  const body = await req.json().catch(() => null);
  const parsed = schema.safeParse(body);
  if (!parsed.success) return err(parsed.error.issues[0]?.message ?? "Invalid request");

  const { nostroAccountId, amount, valueDate, reference, reason } = parsed.data;

  const [nostro] = await db
    .select()
    .from(nostroAccounts)
    .where(and(eq(nostroAccounts.id, nostroAccountId), eq(nostroAccounts.tenantId, tenantId)))
    .limit(1);

  if (!nostro) return notFound("Nostro account");
  if (nostro.currency !== account.currency) {
    return err(`Nostro currency (${nostro.currency}) does not match account currency (${account.currency})`, 422);
  }

  if (balanceUnits(amount) > balanceUnits(nostro.bookBalance)) {
    return err("Insufficient nostro book balance", 422);
  }

  const request = await createBalanceChangeRequest(session.user, {
    accountId: id, kind: "fund", direction: "credit", amount, currency: account.currency,
    nostroAccountId, valueDate, reference, reason,
  });
  return ok(request, 201);
}
