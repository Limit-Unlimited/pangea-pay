import { NextRequest } from "next/server";
import { and, asc, eq, getTableColumns } from "drizzle-orm";
import { z } from "zod";
import { accounts, balanceChangeRequests, balanceChangeStatuses, db, nostroAccounts, users } from "@pangea/db";
import { auth } from "@/auth";
import { err, forbidden, ok, unauthorized } from "@/lib/api/response";
import { getUserPermissions } from "@/lib/auth/permissions";

export async function GET(req: NextRequest) {
  const session = await auth();
  if (!session?.user) return unauthorized();
  const { id, tenantId } = session.user;
  if (!id || !tenantId) return forbidden();
  const permissions = await getUserPermissions(id, tenantId);
  if (!permissions.has("wallets.read")) return forbidden();

  const status = z.enum(balanceChangeStatuses).safeParse(req.nextUrl.searchParams.get("status") ?? "pending");
  if (!status.success) return err("Invalid balance change status.");

  const rows = await db.select({
    ...getTableColumns(balanceChangeRequests),
    accountNumber: accounts.accountNumber,
    firstName: users.firstName,
    lastName: users.lastName,
    nostroRef: nostroAccounts.accountRef,
  }).from(balanceChangeRequests)
    .innerJoin(accounts, and(eq(accounts.id, balanceChangeRequests.accountId), eq(accounts.tenantId, tenantId)))
    .innerJoin(users, and(eq(users.id, balanceChangeRequests.requestedBy), eq(users.tenantId, tenantId)))
    .leftJoin(nostroAccounts, and(eq(nostroAccounts.id, balanceChangeRequests.nostroAccountId), eq(nostroAccounts.tenantId, tenantId)))
    .where(and(eq(balanceChangeRequests.tenantId, tenantId), eq(balanceChangeRequests.status, status.data)))
    .orderBy(asc(balanceChangeRequests.requestedAt), asc(balanceChangeRequests.id));

  return ok({
    canManage: permissions.has("wallets.manage"),
    data: rows.map(({ firstName, lastName, ...request }) => ({
      ...request,
      requesterName: `${firstName} ${lastName}`,
      isOwnRequest: request.requestedBy === id,
    })),
  });
}
