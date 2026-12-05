import { authoriseLedgerPayment, ledgerPaymentFee, LEDGER_AUTHORISING, usesFineract, validate } from "@pangea/ledger";
import { NextRequest } from "next/server";
import { z } from "zod";
import { eq, and, gt, sql } from "drizzle-orm";
import { randomUUID } from "crypto";
import { type Database, nextReference, db, webUsers, customers, accounts, beneficiaries, transactions, transactionStatusHistory, fxQuotes } from "@pangea/db";
import { checkPaymentScreening } from "@pangea/sanctions";
import { auth } from "@/auth";
import { ok, err, unauthorized } from "@/lib/api/response";
import { sendPaymentSubmittedEmail } from "@/lib/email/mailer";
import { resolveCustomerId } from "@/lib/auth/context";
import { resolveRole, canInitiatePayments } from "@/lib/auth/role";

const schema = z.object({
  fromAccountId: z.string().uuid(),
  beneficiaryId: z.string().uuid(),
  sendAmount:    z.number().positive().max(1_000_000),
  sendCurrency:  z.string().length(3),
  quoteId:       z.string().uuid().optional(), // use an accepted FX quote if provided
  purposeCode:   z.string().max(50).optional(),
  customerRef:   z.string().max(100).optional(),
});

// POST /api/payments — initiate a payment
/** Records an internal payment on hold with its first status entry. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function recordHeldPayment(tx: Pick<Database, "insert">, values: Record<string, any>, holdReason: string, authorising = false): Promise<string> {
  const id = randomUUID();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await (tx.insert(transactions) as any).values({ ...values, id, status: "on_hold", holdReason, heldAt: authorising ? null : new Date() });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await (tx.insert(transactionStatusHistory) as any).values({
    transactionId: id,
    tenantId:      values.tenantId,
    fromStatus:    null,
    toStatus:      "on_hold",
    reason:        `Payment initiated by customer. ${holdReason}`,
    performedBy:   null,
  });
  return id;
}

async function claimQuote(tx: Pick<Database, "update">, quoteId: string): Promise<boolean> {
  const [result] = await tx.update(fxQuotes).set({ status: "used" }).where(and(
    eq(fxQuotes.id, quoteId),
    eq(fxQuotes.status, "accepted"),
    gt(fxQuotes.expiresAt, sql`NOW()`),
  ));
  return result.affectedRows === 1;
}

export async function POST(req: NextRequest) {
  const session = await auth();
  if (!session?.user) return unauthorized();

  const [webUser] = await db.select().from(webUsers).where(eq(webUsers.id, session.user.id)).limit(1);
  const customerId = resolveCustomerId(webUser);
  if (!customerId) return err("No active customer account", 403);

  const memberRole = await resolveRole(webUser.id, customerId);
  if (!canInitiatePayments(memberRole)) return err("You do not have permission to initiate payments on this account", 403);

  const [customer] = await db
    .select({ onboardingStatus: customers.onboardingStatus, firstName: customers.firstName, lastName: customers.lastName, email: customers.email })
    .from(customers)
    .where(eq(customers.id, customerId))
    .limit(1);

  if (customer?.onboardingStatus !== "approved") return err("Account not yet approved", 403);

  const body = await req.json().catch(() => null);
  const parsed = schema.safeParse(body);
  if (!parsed.success) return err(parsed.error.issues[0]?.message ?? "Invalid request");

  const d = parsed.data;

  // Validate the funding account belongs to this customer
  const [fromAccount] = await db
    .select()
    .from(accounts)
    .where(and(
      eq(accounts.id, d.fromAccountId),
      eq(accounts.customerId, customerId),
    ))
    .limit(1);

  if (!fromAccount) return err("Account not found", 404);
  if (fromAccount.status !== "active") return err("Account is not active", 422);
  if (fromAccount.currency !== d.sendCurrency.toUpperCase()) return err("Account currency does not match send currency", 422);

  // Validate beneficiary
  const [beneficiary] = await db
    .select()
    .from(beneficiaries)
    .where(and(
      eq(beneficiaries.id, d.beneficiaryId),
      eq(beneficiaries.customerId, customerId),
    ))
    .limit(1);

  if (!beneficiary) return err("Beneficiary not found", 404);
  if (beneficiary.status !== "active") return err("This beneficiary is not available", 422);

  // Sufficient balance check
  const fineract = await usesFineract(webUser.tenantId);
  if (!fineract) {
    const available = parseFloat(fromAccount.availableBalance ?? "0");
    if (d.sendAmount > available) return err("Insufficient available balance", 422);
  } else if (fromAccount.tenantId !== webUser.tenantId || beneficiary.tenantId !== webUser.tenantId) {
    return err("Account or beneficiary not found", 404);
  } else if (!validate(String(d.sendAmount))) {
    return err("Enter an amount with at most four decimal places.", 422);
  }

  let quote: typeof fxQuotes.$inferSelect | undefined;
  if (d.quoteId) {
    const [row] = await db
      .select()
      .from(fxQuotes)
      .where(and(eq(fxQuotes.id, d.quoteId), eq(fxQuotes.customerId, customerId)))
      .limit(1);

    if (!row) return err("Quote not found", 404);
    quote = row;
    if (
      quote.sendAmount !== d.sendAmount.toFixed(4)
      || quote.baseCurrency !== d.sendCurrency.toUpperCase()
      || quote.quoteCurrency !== beneficiary.currency
    ) {
      return err("The quote amount and currencies must match the payment.", 422);
    }
  }

  // Sanctions screening: a payment goes ahead only when both the customer and
  // the beneficiary are clear; otherwise it is created on hold for compliance.
  // The reason is internal and never returned to the customer.
  const screening = await checkPaymentScreening({ tenantId: webUser.tenantId, customerId, beneficiaryId: beneficiary.id });
  const held = !screening.clear;

  // ── Internal Pangea-to-Pangea transfer ──────────────────────────────────
  const destinationAccountId = beneficiary.pangeaAccountId;
  if (destinationAccountId) {
    const [toAccount] = await db
      .select()
      .from(accounts)
      .where(eq(accounts.id, destinationAccountId))
      .limit(1);

    if (!toAccount) return err("Destination account not found", 404);
    if (toAccount.status !== "active") return err("Destination account is not active", 422);
    if (toAccount.currency !== d.sendCurrency.toUpperCase()) {
      return err("Currency mismatch with destination account", 422);
    }

    const referenceNumber = await nextReference("TXN");
    const providerRef     = `INT-${referenceNumber.replace("TXN-", "")}`;

    if (fineract && toAccount.tenantId !== webUser.tenantId) return err("Destination account not found", 404);
    if (fineract && toAccount.id === fromAccount.id) return err("Select a different destination account.", 422);

    const transactionId = await db.transaction(async (tx) => {
      if (quote && !(await claimQuote(tx, quote.id))) return null;

      // A legacy held transfer moves funds on release. A Fineract transfer
      // waits here until the synchronous ledger authorisation finishes.
      if (held || fineract) {
        const heldId = await recordHeldPayment(tx, {
          tenantId:        webUser.tenantId,
          customerId,
          referenceNumber,
          type:            "send",
          fromAccountId:   d.fromAccountId,
          beneficiaryId:   d.beneficiaryId,
          sendAmount:      quote?.sendAmount ?? String(d.sendAmount),
          sendCurrency:    d.sendCurrency.toUpperCase(),
          receiveAmount:   String(d.sendAmount),
          receiveCurrency: d.sendCurrency.toUpperCase(),
          fxQuoteId:       quote?.id ?? null,
          fxRate:          "1",
          fee:             "0",
          feeCurrency:     d.sendCurrency.toUpperCase(),
          payoutMethod:    "internal",
          purposeCode:     d.purposeCode ?? null,
          customerRef:     d.customerRef ?? null,
          providerRef,
          providerName:    "pangea_internal",
        }, fineract ? LEDGER_AUTHORISING : screening.holdReason!, fineract);
        return heldId;
      }

      // Debit sender
      const senderCurrent   = parseFloat(fromAccount.currentBalance ?? "0");
      const senderAvailable = parseFloat(fromAccount.availableBalance ?? "0");
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (tx.update(accounts) as any).set({
        currentBalance:   (senderCurrent   - d.sendAmount).toFixed(4),
        availableBalance: (senderAvailable - d.sendAmount).toFixed(4),
      }).where(eq(accounts.id, d.fromAccountId));

      // Credit recipient
      const recipientCurrent   = parseFloat(toAccount.currentBalance ?? "0");
      const recipientAvailable = parseFloat(toAccount.availableBalance ?? "0");
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (tx.update(accounts) as any).set({
        currentBalance:   (recipientCurrent   + d.sendAmount).toFixed(4),
        availableBalance: (recipientAvailable + d.sendAmount).toFixed(4),
      }).where(eq(accounts.id, destinationAccountId));

      // Record the transaction as completed (internal — no provider latency)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (tx.insert(transactions) as any).values({
        tenantId:        webUser.tenantId,
        customerId,
        referenceNumber,
        type:            "send",
        status:          "completed",
        fromAccountId:   d.fromAccountId,
        beneficiaryId:   d.beneficiaryId,
        sendAmount:      quote?.sendAmount ?? String(d.sendAmount),
        sendCurrency:    d.sendCurrency.toUpperCase(),
        receiveAmount:   String(d.sendAmount),
        receiveCurrency: d.sendCurrency.toUpperCase(),
        fxQuoteId:       quote?.id ?? null,
        fxRate:          "1",
        fee:             "0",
        feeCurrency:     d.sendCurrency.toUpperCase(),
        payoutMethod:    "internal",
        purposeCode:     d.purposeCode ?? null,
        customerRef:     d.customerRef ?? null,
        providerRef,
        providerName:    "pangea_internal",
      });

      const [created] = await tx
        .select({ id: transactions.id })
        .from(transactions)
        .where(eq(transactions.referenceNumber, referenceNumber))
        .limit(1);

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (tx.insert(transactionStatusHistory) as any).values({
        transactionId: created.id,
        tenantId:      webUser.tenantId,
        fromStatus:    null,
        toStatus:      "completed",
        reason:        "Internal Pangea transfer — settled immediately",
        performedBy:   null,
      });

      return created.id;
    });
    if (!transactionId) return err("This quote has already been used or has expired.", 422);
    if (fineract) {
      const failure = await authoriseLedgerPayment({
        tenantId: webUser.tenantId, transactionId, accountId: fromAccount.id, referenceNumber,
        sendAmount: quote?.sendAmount ?? String(d.sendAmount), fee: "0", currency: fromAccount.currency,
        status: held ? "on_hold" : "completed", holdReason: screening.holdReason,
        historyReason: held ? screening.holdReason! : "Internal Pangea transfer settled",
        toAccountId: held ? undefined : destinationAccountId,
      });
      if (failure) return err(failure.message, failure.status);
    }
    return ok({ referenceNumber, transactionId, providerRef }, 201);
  }
  // ── End internal transfer ────────────────────────────────────────────────

  // Resolve FX details from quote if provided
  let receiveAmount: number | null = null;
  let receiveCurrency: string | null = null;
  let fxRate: number | null = null;
  let fee = 0;

  if (quote) {
    receiveAmount    = parseFloat(quote.receiveAmount);
    receiveCurrency  = quote.quoteCurrency;
    fxRate           = parseFloat(quote.rate);
    fee              = parseFloat(quote.fee);
  } else {
    // Same-currency payment — fee only
    fee              = Math.max(d.sendAmount * 0.015, 0.50);
    receiveCurrency  = beneficiary.currency;
  }

  const referenceNumber = await nextReference("TXN");
  const providerRef     = `MOCK-${referenceNumber.replace("TXN-", "")}`;

  const paymentFee = fineract ? ledgerPaymentFee(String(d.sendAmount), quote?.fee) : String(parseFloat(fee.toFixed(4)));
  const initialStatus = held ? "on_hold" : "pending";
  const transactionId = await db.transaction(async (tx) => {
    if (quote && !(await claimQuote(tx, quote.id))) return null;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (tx.insert(transactions) as any).values({
      tenantId:        webUser.tenantId,
      customerId,
      referenceNumber,
      type:            "send",
      status:          fineract ? "on_hold" : initialStatus,
      holdReason:      fineract ? LEDGER_AUTHORISING : screening.holdReason,
      heldAt:          held && !fineract ? new Date() : null,
      fromAccountId:   d.fromAccountId,
      beneficiaryId:   d.beneficiaryId,
      sendAmount:      quote?.sendAmount ?? String(d.sendAmount),
      sendCurrency:    d.sendCurrency.toUpperCase(),
      receiveAmount:   receiveAmount !== null ? String(receiveAmount) : null,
      receiveCurrency: receiveCurrency?.toUpperCase() ?? null,
      fxRate:          fxRate !== null ? String(fxRate) : null,
      fxQuoteId:       d.quoteId ?? null,
      fee:             paymentFee,
      feeCurrency:     d.sendCurrency.toUpperCase(),
      payoutMethod:    "bank_transfer",
      purposeCode:     d.purposeCode ?? null,
      customerRef:     d.customerRef ?? null,
      providerRef,
      providerName:    "mock",
    });

    // Fetch back to get generated id
    const [created] = await tx
      .select({ id: transactions.id })
      .from(transactions)
      .where(eq(transactions.referenceNumber, referenceNumber))
      .limit(1);

    // Write initial status history
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (tx.insert(transactionStatusHistory) as any).values({
      transactionId: created.id,
      tenantId:      webUser.tenantId,
      fromStatus:    null,
      toStatus:      fineract ? "on_hold" : initialStatus,
      reason:        held ? `Payment initiated by customer. ${screening.holdReason}` : "Payment initiated by customer",
      performedBy:   null,
    });

    return created.id;
  });
  if (!transactionId) return err("This quote has already been used or has expired.", 422);

  if (fineract) {
    const failure = await authoriseLedgerPayment({
      tenantId: webUser.tenantId, transactionId, accountId: fromAccount.id, referenceNumber,
      sendAmount: quote?.sendAmount ?? String(d.sendAmount), fee: paymentFee, currency: fromAccount.currency,
      status: initialStatus, holdReason: screening.holdReason, historyReason: "Payment initiated by customer",
    });
    if (failure) return err(failure.message, failure.status);
  }

  // Send payment submitted notification (non-blocking)
  const userEmail = webUser.email ?? customer?.email;
  if (userEmail && customer?.firstName) {
    sendPaymentSubmittedEmail(
      userEmail,
      customer.firstName,
      referenceNumber,
      String(d.sendAmount),
      d.sendCurrency.toUpperCase(),
      receiveAmount !== null ? String(receiveAmount) : null,
      receiveCurrency?.toUpperCase() ?? null,
    ).catch(() => {});
  }

  return ok({ referenceNumber, transactionId, providerRef }, 201);
}
