import { randomUUID } from "node:crypto";
import { enqueue, usesFineract } from "@pangea/ledger";
import { NextRequest } from "next/server";
import { eq, and, desc, ne } from "drizzle-orm";
import { z } from "zod";
import { nextReference, db, webUsers, accounts, customers, currencies } from "@pangea/db";
import { auth } from "@/auth";
import { ok, err, unauthorized } from "@/lib/api/response";
import { resolveCustomerId } from "@/lib/auth/context";

// GET /api/accounts — get accounts for the logged-in customer
export async function GET() {
  const session = await auth();
  if (!session?.user) return unauthorized();

  const [webUser] = await db
    .select()
    .from(webUsers)
    .where(eq(webUsers.id, session.user.id))
    .limit(1);

  const customerId = resolveCustomerId(webUser);
  if (!customerId) return ok([]);

  const [customer] = await db
    .select({ onboardingStatus: customers.onboardingStatus })
    .from(customers)
    .where(eq(customers.id, customerId))
    .limit(1);

  if (customer?.onboardingStatus !== "approved") return ok([]);

  const rows = await db
    .select()
    .from(accounts)
    .where(
      and(
        eq(accounts.customerId, customerId),
        eq(accounts.tenantId, webUser.tenantId)
      )
    )
    .orderBy(desc(accounts.createdAt));

  return ok(rows.length && await usesFineract(webUser.tenantId)
    ? rows.map((account) => ({ ...account, ledgerBacked: true }))
    : rows);
}

const openSchema = z.object({
  currency:    z.string().length(3).toUpperCase(),
  accountType: z.enum(["current", "wallet"]).default("current"),
});

// POST /api/accounts — open a new account
export async function POST(req: NextRequest) {
  const session = await auth();
  if (!session?.user) return unauthorized();

  const [webUser] = await db
    .select()
    .from(webUsers)
    .where(eq(webUsers.id, session.user.id))
    .limit(1);

  const customerId = resolveCustomerId(webUser);
  if (!customerId) return err("No customer profile found", 400);

  const [customer] = await db
    .select({ onboardingStatus: customers.onboardingStatus })
    .from(customers)
    .where(eq(customers.id, customerId))
    .limit(1);

  if (customer?.onboardingStatus !== "approved")
    return err("Your account must be verified before opening accounts", 403);

  const body = await req.json().catch(() => null);
  const parsed = openSchema.safeParse(body);
  if (!parsed.success) return err(parsed.error.issues[0]?.message ?? "Invalid request");

  const { currency, accountType } = parsed.data;

  // Verify the currency is active
  const [cur] = await db
    .select({ code: currencies.code })
    .from(currencies)
    .where(and(eq(currencies.code, currency), eq(currencies.status, "active")))
    .limit(1);

  if (!cur) return err("Currency not available", 400);

  // Prevent duplicate active/pending/blocked/suspended accounts for the same currency
  const [existing] = await db
    .select({ id: accounts.id })
    .from(accounts)
    .where(
      and(
        eq(accounts.customerId, customerId),
        eq(accounts.currency, currency),
        ne(accounts.status, "closed"),
      )
    )
    .limit(1);

  if (existing) return err(`You already have an open ${currency} account`, 409);

  const accountNumber = await nextReference("ACC");

  const newAccount = {
    tenantId:    webUser.tenantId,
    customerId,
    accountNumber,
    accountType,
    currency,
    status:      "pending" as const,
    openDate:    new Date().toISOString().split("T")[0],
  };

  if (await usesFineract(newAccount.tenantId)) {
    const accountId = randomUUID();
    const profile = await db.query.customers.findFirst({
      where: and(eq(customers.id, customerId), eq(customers.tenantId, newAccount.tenantId)),
    });
    if (!profile) return err("Customer not found", 404);
    const customerName = profile.legalEntityName
      || [profile.firstName, profile.lastName].filter(Boolean).join(" ")
      || profile.customerRef;
    await db.transaction(async (tx) => {
      await tx.insert(accounts).values({ ...newAccount, id: accountId, openDate: new Date(newAccount.openDate) });
      await enqueue("openWallet", {
        tenantId: newAccount.tenantId, accountId, customerId: customerId, customerName, currency: newAccount.currency,
      }, `${accountId}:open`, tx);
    });
  } else {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (db.insert(accounts) as any).values(newAccount);
  }

  const [created] = await db
    .select()
    .from(accounts)
    .where(eq(accounts.accountNumber, accountNumber))
    .limit(1);

  return ok(created, 201);
}
