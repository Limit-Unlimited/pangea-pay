/**
 * End-to-end trial of the Fineract ledger against a running Fineract (see infra/fineract).
 * Development databases only: creates a separate "Fineract Trial" tenant with two customers,
 * then funds, pays, releases, transfers and retries, checking every balance against Fineract.
 *
 *   FINERACT_BASE_URL=... (and the other FINERACT_* settings) pnpm --filter @pangea/ledger trial
 */
import { randomUUID } from "crypto";
import { accounts, customers, db, tenants, transactions } from "@pangea/db";
import { eq } from "drizzle-orm";
import { FineractError } from "../src/fineract/client";
import { getLedgerForTenant } from "../src/provider";

const TRIAL_SLUG = "fineract-trial";
const FINERACT_TENANT = process.env.FINERACT_TRIAL_TENANT ?? "default";
const run = randomUUID().slice(0, 8);
let failures = 0;

function check(label: string, actual: unknown, expected: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${ok ? "" : `: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`}`);
}

async function trialTenant(): Promise<string> {
  const existing = await db.query.tenants.findFirst({ where: eq(tenants.slug, TRIAL_SLUG) });
  if (existing) {
    await db.update(tenants).set({ ledgerProvider: "fineract", fineractTenantIdentifier: FINERACT_TENANT })
      .where(eq(tenants.id, existing.id));
    return existing.id;
  }
  const id = randomUUID();
  await db.insert(tenants).values({
    id, name: "Fineract Trial", slug: TRIAL_SLUG, ledgerProvider: "fineract", fineractTenantIdentifier: FINERACT_TENANT,
  });
  return id;
}

async function customerWithAccount(tenantId: string, first: string, last: string) {
  const customerId = randomUUID();
  const accountId = randomUUID();
  await db.insert(customers).values({
    id: customerId, tenantId, customerRef: `TRIAL-${run}-${first}`.slice(0, 30), type: "individual",
    firstName: first, lastName: last,
  });
  await db.insert(accounts).values({
    id: accountId, tenantId, customerId, accountNumber: `TRIAL-${run}-${first}`.slice(0, 30),
    accountType: "wallet", currency: "GBP", status: "active",
  });
  return { customerId, accountId, name: `${first} ${last}` };
}

async function payment(tenantId: string, customerId: string, label: string, amount: string) {
  const id = randomUUID();
  await db.insert(transactions).values({
    id, tenantId, customerId, referenceNumber: `TRIAL-${run}-${label}`.slice(0, 30), type: "send",
    sendAmount: amount, sendCurrency: "GBP", feeCurrency: "GBP",
  });
  return id;
}

const gbp = (amount: string) => ({ amount, currency: "GBP" });

async function main() {
  const tenantId = await trialTenant();
  const ledger = await getLedgerForTenant(tenantId);
  if (!ledger) throw new Error("Trial tenant is not using Fineract");
  const balance = (accountId: string) => ledger.balance({ tenantId, accountId });

  const alice = await customerWithAccount(tenantId, "Alice", "Trial");
  const bob = await customerWithAccount(tenantId, "Bob", "Trial");
  for (const c of [alice, bob]) {
    const { externalAccountId } = await ledger.openWallet({
      tenantId, accountId: c.accountId, customerId: c.customerId, customerName: c.name, currency: "GBP",
    });
    console.log(`      ${c.name}: Fineract savings account ${externalAccountId}`);
  }
  check("Re-opening a wallet returns the same Fineract account",
    (await ledger.openWallet({ tenantId, accountId: alice.accountId, customerId: alice.customerId, customerName: alice.name, currency: "GBP" })).externalAccountId,
    (await ledger.openWallet({ tenantId, accountId: alice.accountId, customerId: alice.customerId, customerName: alice.name, currency: "GBP" })).externalAccountId);

  const fundId = randomUUID();
  await ledger.fund({ tenantId, operationId: fundId, accountId: alice.accountId, amount: gbp("1000.00"), note: "Trial funding" });
  await ledger.fund({ tenantId, operationId: fundId, accountId: alice.accountId, amount: gbp("1000.00"), note: "Trial funding" });
  check("Funding 1,000 twice with one ID credits once", await balance(alice.accountId),
    { current: "1000.0000", onHold: "0.0000", available: "1000.0000" });

  const t1 = await payment(tenantId, alice.customerId, "T1", "100.00");
  const hold1 = await ledger.reserve({ tenantId, transactionId: t1, accountId: alice.accountId, amount: gbp("102.50"), reason: "Trial payment T1" });
  check("Repeating a reserve returns the same hold",
    (await ledger.reserve({ tenantId, transactionId: t1, accountId: alice.accountId, amount: gbp("102.50"), reason: "Trial payment T1" })).holdId, hold1.holdId);
  check("Reserving 100 + 2.50 fee holds 102.50", await balance(alice.accountId),
    { current: "1000.0000", onHold: "102.5000", available: "897.5000" });
  await ledger.settle({ tenantId, transactionId: t1, accountId: alice.accountId, principal: gbp("100.00"), fee: gbp("2.50") });
  await ledger.settle({ tenantId, transactionId: t1, accountId: alice.accountId, principal: gbp("100.00"), fee: gbp("2.50") });
  check("Settling debits principal and fee once", await balance(alice.accountId),
    { current: "897.5000", onHold: "0.0000", available: "897.5000" });

  const t2 = await payment(tenantId, alice.customerId, "T2", "50.00");
  await ledger.reserve({ tenantId, transactionId: t2, accountId: alice.accountId, amount: gbp("51.00"), reason: "Trial payment T2" });
  await ledger.release({ tenantId, transactionId: t2, accountId: alice.accountId, reason: "Payout failed" });
  check("Releasing a failed payment restores the funds", await balance(alice.accountId),
    { current: "897.5000", onHold: "0.0000", available: "897.5000" });

  const t3 = await payment(tenantId, alice.customerId, "T3", "5000.00");
  let refused = "accepted";
  try {
    await ledger.reserve({ tenantId, transactionId: t3, accountId: alice.accountId, amount: gbp("5000.00"), reason: "Trial overdraw" });
  } catch (error) {
    refused = error instanceof FineractError && !error.retryable ? "refused" : `error: ${(error as Error).message}`;
  }
  check("Reserving more than the balance is refused", refused, "refused");
  check("A refused reserve leaves the balance unchanged", await balance(alice.accountId),
    { current: "897.5000", onHold: "0.0000", available: "897.5000" });

  const t4 = await payment(tenantId, alice.customerId, "T4", "200.00");
  await ledger.transfer({ tenantId, transactionId: t4, fromAccountId: alice.accountId, toAccountId: bob.accountId, amount: gbp("200.00") });
  await ledger.transfer({ tenantId, transactionId: t4, fromAccountId: alice.accountId, toAccountId: bob.accountId, amount: gbp("200.00") });
  check("Transfer of 200 applied once (sender)", (await balance(alice.accountId)).current, "697.5000");
  check("Transfer of 200 applied once (recipient)", (await balance(bob.accountId)).current, "200.0000");

  console.log(failures === 0 ? "\nAll checks passed." : `\n${failures} check(s) failed.`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
