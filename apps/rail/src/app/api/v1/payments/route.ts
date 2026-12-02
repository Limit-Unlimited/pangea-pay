import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { nextReference, db, customers, beneficiaries, fxQuotes, transactions, transactionStatusHistory } from "@pangea/db";
import { eq, and, gt, sql } from "drizzle-orm";
import { checkPaymentScreening } from "@pangea/sanctions";
import { requireAuth, type RailContext } from "@/lib/auth";
import { withIdempotency } from "@/lib/idempotency";
import { queueWebhookForAll } from "@/lib/webhook";
import { randomUUID } from "crypto";

const schema = z.object({
  customerRef:   z.string().min(1),         // Pangea customer reference, e.g. CUST-000001
  beneficiaryId: z.string().uuid(),
  sendAmount:    z.number().positive().max(1_000_000),
  sendCurrency:  z.string().length(3),
  quoteId:       z.string().uuid().optional(),
  purposeCode:   z.string().max(50).optional(),
  externalRef:   z.string().max(100).optional(), // consumer's own reference / reconciliation key

  // Pangea-native vocabulary — provider adapters translate this to their own
  // internal classification (e.g. MTB's WE01/SR02/UR03/GR04). Only required
  // when the resolved beneficiary routes through a provider that needs it.
  remitPurpose: z.enum(["wage_earner", "service_export", "utility_bill", "goods_export"]).optional(),
  beneficiaryRelationship: z.string().max(50).optional(),
  // Per-payment sender demographic overrides — falls back to the customer's
  // own profile (customers.gender/occupation) when omitted; kept here
  // rather than mutating the customer record, since these can legitimately
  // vary payment-to-payment (e.g. occupation at time of sending).
  senderGender:     z.enum(["M", "F", "N"]).optional(),
  senderOccupation: z.string().max(150).optional(),
});

// POST /api/v1/payments — submit a payment
export async function POST(req: NextRequest) {
  const ctx = await requireAuth(req, "payments:write");
  if (ctx instanceof NextResponse) return ctx;

  const body = await req.json().catch(() => null);
  return withIdempotency(req, ctx, "POST /api/v1/payments", body, () => createPayment(ctx, body));
}

async function createPayment(ctx: RailContext, body: unknown) {
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Invalid request" }, { status: 400 });
  }

  const d = parsed.data;

  const [customer] = await db
    .select({ id: customers.id, onboardingStatus: customers.onboardingStatus, isBlacklisted: customers.isBlacklisted })
    .from(customers)
    .where(and(
      eq(customers.customerRef, d.customerRef.toUpperCase()),
      eq(customers.tenantId, ctx.tenantId),
    ))
    .limit(1);

  if (!customer) {
    return NextResponse.json({ error: "Customer not found" }, { status: 404 });
  }
  if (customer.onboardingStatus !== "approved") {
    return NextResponse.json({ error: "Customer account is not approved" }, { status: 422 });
  }
  if (customer.isBlacklisted) {
    return NextResponse.json({ error: "Customer is not eligible for payments" }, { status: 422 });
  }

  const [beneficiary] = await db
    .select()
    .from(beneficiaries)
    .where(and(
      eq(beneficiaries.id, d.beneficiaryId),
      eq(beneficiaries.customerId, customer.id),
    ))
    .limit(1);

  if (!beneficiary) {
    return NextResponse.json({ error: "Beneficiary not found" }, { status: 404 });
  }
  if (beneficiary.status !== "active") {
    return NextResponse.json({ error: "Beneficiary is not active" }, { status: 422 });
  }

  let quote: typeof fxQuotes.$inferSelect | undefined;
  if (d.quoteId) {
    const [row] = await db
      .select()
      .from(fxQuotes)
      .where(and(
        eq(fxQuotes.id, d.quoteId),
        eq(fxQuotes.customerId, customer.id),
      ))
      .limit(1);

    if (!row) return NextResponse.json({ error: "Quote not found" }, { status: 404 });
    quote = row;
    if (
      quote.sendAmount !== d.sendAmount.toFixed(4)
      || quote.baseCurrency !== d.sendCurrency.toUpperCase()
      || quote.quoteCurrency !== beneficiary.currency
    ) {
      return NextResponse.json({ error: "The quote amount and currencies must match the payment." }, { status: 422 });
    }
  }

  let receiveAmount: number | null = null;
  let receiveCurrency: string | null = null;
  let fxRate: number | null = null;
  let fee = 0;

  if (quote) {
    receiveAmount   = parseFloat(quote.receiveAmount);
    receiveCurrency = quote.quoteCurrency;
    fxRate          = parseFloat(quote.rate);
    fee             = parseFloat(quote.fee);
  } else {
    fee             = Math.max(d.sendAmount * 0.015, 0.50);
    receiveCurrency = beneficiary.currency;
  }

  const referenceNumber = await nextReference("TXN");
  const txnId           = randomUUID();

  // The provider actually configured for this deployment. "mock" keeps its
  // existing immediate-fake-ref behaviour (unchanged, zero regression risk);
  // any real provider (e.g. "mtb") leaves providerRef null — it's populated
  // once the provider's own submission step actually runs asynchronously
  // (for MTB: apps/backoffice's /api/payments/mtb/process route), since
  // fabricating a fake ref up front would be actively misleading.
  const providerName = process.env.PAYOUT_PROVIDER ?? "mock";
  const providerRef  = providerName === "mock" ? `MOCK-${referenceNumber.replace("TXN-", "")}` : null;

  const remitTypeByPurpose: Record<string, string> = {
    wage_earner: "WE01", service_export: "SR02", utility_bill: "UR03", goods_export: "GR04",
  };
  const senderOverride = (d.senderGender || d.senderOccupation)
    ? { senderOverride: { gender: d.senderGender, occupation: d.senderOccupation } }
    : null;

  // Sanctions screening: the payment goes ahead only when the customer and
  // beneficiary are both clear; otherwise it is created on hold for
  // compliance. The consumer sees the on_hold status, never the reason.
  const screening = await checkPaymentScreening({ tenantId: ctx.tenantId, customerId: customer.id, beneficiaryId: d.beneficiaryId });
  const initialStatus = screening.clear ? "pending" : "on_hold";

  const created = await db.transaction(async (tx) => {
    if (quote) {
      const [result] = await tx.update(fxQuotes).set({ status: "used" }).where(and(
        eq(fxQuotes.id, quote.id),
        eq(fxQuotes.status, "accepted"),
        gt(fxQuotes.expiresAt, sql`NOW()`),
      ));
      if (result.affectedRows !== 1) return null;
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (tx.insert(transactions) as any).values({
      id:              txnId,
      tenantId:        ctx.tenantId,
      customerId:      customer.id,
      referenceNumber,
      type:            "send",
      status:          initialStatus,
      holdReason:      screening.holdReason,
      heldAt:          screening.clear ? null : new Date(),
      beneficiaryId:   d.beneficiaryId,
      sendAmount:      quote?.sendAmount ?? String(d.sendAmount),
      sendCurrency:    d.sendCurrency.toUpperCase(),
      receiveAmount:   receiveAmount !== null ? String(receiveAmount) : null,
      receiveCurrency: receiveCurrency?.toUpperCase() ?? null,
      fxRate:          fxRate !== null ? String(fxRate) : null,
      fxQuoteId:       d.quoteId ?? null,
      fee:             String(parseFloat(fee.toFixed(4))),
      feeCurrency:     d.sendCurrency.toUpperCase(),
      payoutMethod:    "bank_transfer",
      purposeCode:     d.purposeCode ?? null,
      customerRef:     d.externalRef ?? null,
      remitType:       d.remitPurpose ? remitTypeByPurpose[d.remitPurpose] : null,
      beneficiaryRelationship: d.beneficiaryRelationship ?? null,
      providerMetadata: senderOverride ? JSON.stringify(senderOverride) : null,
      providerRef,
      providerName,
    });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (tx.insert(transactionStatusHistory) as any).values({
      transactionId: txnId,
      tenantId:      ctx.tenantId,
      fromStatus:    null,
      toStatus:      initialStatus,
      reason:        screening.clear ? "Payment submitted via Rail API" : `Payment submitted via Rail API. ${screening.holdReason}`,
      performedBy:   null,
    });

    return txnId;
  });
  if (!created) return NextResponse.json({ error: "This quote has already been used or has expired." }, { status: 422 });

  // Queue webhook
  queueWebhookForAll(ctx.tenantId, "payment.submitted", txnId, {
    referenceNumber,
    customerRef: d.customerRef.toUpperCase(),
    sendAmount: d.sendAmount,
    sendCurrency: d.sendCurrency.toUpperCase(),
    status: initialStatus,
  }).catch(() => null);

  const responseBody = JSON.stringify({
    data: {
      referenceNumber,
      transactionId: txnId,
      providerRef,
      status: initialStatus,
    },
  });

  return new NextResponse(responseBody, {
    status: 201,
    headers: { "Content-Type": "application/json" },
  });
}
