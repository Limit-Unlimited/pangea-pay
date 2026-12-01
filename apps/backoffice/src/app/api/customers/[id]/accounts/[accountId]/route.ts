import { NextRequest } from "next/server";
import { z } from "zod";
import { eq, and, inArray } from "drizzle-orm";
import { auth } from "@/auth";
import { requirePermission } from "@/lib/auth/permissions";
import { db, customers, accounts } from "@pangea/db";
import { ok, err, unauthorized, notFound } from "@/lib/api/response";

type Params = { params: Promise<{ id: string; accountId: string }> };

const updateSchema = z.object({
  notes: z.string().max(500).optional().nullable(),
}).partial();

// GET /api/customers/[id]/accounts/[accountId]
export async function GET(_req: NextRequest, { params }: Params) {
  const session = await auth();
  if (!session?.user) return unauthorized();
  const denied = await requirePermission(session, "wallets.read");
  if (denied) return denied;

  const { id, accountId } = await params;

  const where = and(
    eq(accounts.id, accountId),
    eq(accounts.tenantId, session.user.tenantId),
    eq(accounts.customerId, id),
    inArray(accounts.customerId, db.select({ id: customers.id }).from(customers)
      .where(eq(customers.tenantId, session.user.tenantId))),
  );

  const [account] = await db
    .select()
    .from(accounts)
    .where(where)
    .limit(1);

  if (!account) return notFound("Account");

  return ok(account);
}

// PATCH /api/customers/[id]/accounts/[accountId]
export async function PATCH(req: NextRequest, { params }: Params) {
  const session = await auth();
  if (!session?.user) return unauthorized();
  const denied = await requirePermission(session, "wallets.manage");
  if (denied) return denied;

  const { id, accountId } = await params;

  const where = and(
    eq(accounts.id, accountId),
    eq(accounts.tenantId, session.user.tenantId),
    eq(accounts.customerId, id),
    inArray(accounts.customerId, db.select({ id: customers.id }).from(customers)
      .where(eq(customers.tenantId, session.user.tenantId))),
  );

  const [account] = await db
    .select()
    .from(accounts)
    .where(where)
    .limit(1);

  if (!account) return notFound("Account");

  const body = await req.json().catch(() => null);
  const parsed = updateSchema.safeParse(body);
  if (!parsed.success) return err(parsed.error.issues[0]?.message ?? "Invalid request");

  await db.update(accounts).set(parsed.data as any).where(where);

  return ok({ id: accountId });
}
