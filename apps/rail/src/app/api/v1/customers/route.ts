import { randomUUID } from "node:crypto";
import { accounts, auditLogs, customers, db, nextReference } from "@pangea/db";
import { enqueue, fineractWalletCurrencies, usesFineract } from "@pangea/ledger";
import { screenAutomatically } from "@pangea/sanctions";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireAuth, type RailContext } from "@/lib/auth";
import { withIdempotency } from "@/lib/idempotency";

const countryCode = z.string().toUpperCase().regex(/^[A-Z]{2}$/, "Use a two-letter country code");
const currencyCodes = new Set(Intl.supportedValuesOf("currency"));

const common = z.object({
  email: z.email().max(255).optional(),
  phone: z.string().max(30).optional(),
  country: countryCode.optional(),
  city: z.string().max(100).optional(),
  externalRef: z.string().max(100).optional(),
  currency: z.string().toUpperCase()
    .refine((code) => currencyCodes.has(code), "Use an ISO 4217 currency code")
    .default("GBP"),
});

const schema = z.discriminatedUnion("type", [
  common.extend({
    type: z.literal("individual"),
    firstName: z.string().trim().min(1).max(100),
    lastName: z.string().trim().min(1).max(100),
    dateOfBirth: z.iso.date().optional(),
    nationality: countryCode,
    countryOfResidence: countryCode,
  }),
  common.extend({
    type: z.literal("business"),
    legalEntityName: z.string().trim().min(1).max(255),
    tradingName: z.string().max(255).optional(),
    registrationNumber: z.string().trim().min(1).max(100),
    incorporationCountry: countryCode,
  }),
]);

export async function POST(req: NextRequest) {
  const ctx = await requireAuth(req, "customers:write");
  if (ctx instanceof NextResponse) return ctx;

  const body = await req.json().catch(() => null);
  return withIdempotency(req, ctx, "POST /v1/customers", body, () => createCustomer(req, ctx, body));
}

async function createCustomer(req: NextRequest, ctx: RailContext, body: unknown) {
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Invalid request" }, { status: 400 });
  }

  const data = parsed.data;
  const { tenantId, consumerId } = ctx;
  const fineract = await usesFineract(tenantId);
  if (fineract && !fineractWalletCurrencies().includes(data.currency)) {
    return NextResponse.json({ error: `Wallets in ${data.currency} are not available` }, { status: 422 });
  }
  const customerRef = await nextReference("CUST");
  const accountNumber = await nextReference("ACC");
  const customerId = randomUUID();
  const account = { id: randomUUID(), accountNumber, currency: data.currency, status: "pending" as const };
  const onboardingStatus = "pending" as const;
  const profile = data.type === "individual"
    ? {
        firstName: data.firstName,
        lastName: data.lastName,
        dateOfBirth: data.dateOfBirth ? new Date(data.dateOfBirth) : null,
        nationality: data.nationality,
        countryOfResidence: data.countryOfResidence,
      }
    : {
        legalEntityName: data.legalEntityName,
        tradingName: data.tradingName,
        registrationNumber: data.registrationNumber,
        incorporationCountry: data.incorporationCountry,
      };

  await db.transaction(async (tx) => {
    await tx.insert(customers).values({
      id: customerId,
      tenantId,
      customerRef,
      type: data.type,
      status: "prospect",
      onboardingStatus,
      ...profile,
      email: data.email,
      phone: data.phone,
      country: data.country,
      city: data.city,
    });

    await tx.insert(accounts).values({
      ...account,
      tenantId,
      customerId,
      accountType: "wallet",
      openDate: new Date(),
    });

    if (fineract) {
      const customerName = data.type === "business" ? data.legalEntityName : `${data.firstName} ${data.lastName}`;
      await enqueue("openWallet", {
        tenantId, accountId: account.id, customerId, customerName, currency: account.currency,
      }, `${account.id}:open`, tx);
    }

    await tx.insert(auditLogs).values({
      tenantId,
      action: "customer.created",
      resource: "customer",
      resourceId: customerId,
      newValue: { customerRef, type: data.type, consumerId, externalRef: data.externalRef ?? null },
      ipAddress: req.headers.get("x-forwarded-for")?.split(",")[0]?.trim().slice(0, 45) || "unknown",
      userAgent: req.headers.get("user-agent") ?? "",
    });
  });

  await screenAutomatically({ customerId }, tenantId, "customer_created");

  return NextResponse.json({ data: { id: customerId, customerRef, onboardingStatus, account } }, { status: 201 });
}
