/**
 * Sets up a customer in the "Fineract Trial" tenant for an end-to-end run through the apps.
 * Development databases only. Run the trial (pnpm --filter @pangea/ledger trial) and
 * seed-tenant for SEED_TENANT_SLUG=fineract-trial first. Safe to run again.
 *
 * Creates an approved customer with a Web login, a GBP account with a Fineract wallet funded
 * with GBP 1,000, and a EUR beneficiary.
 *
 *   TRIAL_WEB_EMAIL=... TRIAL_WEB_PASSWORD=... pnpm --filter @pangea/ledger demo-seed
 */
import bcrypt from "bcryptjs";
import { randomUUID } from "crypto";
import {
  accounts, beneficiaries, customers, db, nextReference, tenants, webUserCustomerLinks, webUsers,
} from "@pangea/db";
import { and, eq } from "drizzle-orm";
import { refreshLedgerBalance } from "../src/balance-cache";
import { getLedgerForTenant } from "../src/provider";

const EMAIL = (process.env.TRIAL_WEB_EMAIL ?? "trial.customer@pangea.local").toLowerCase();
const PASSWORD = process.env.TRIAL_WEB_PASSWORD ?? "Customer123!";

async function main() {
  const tenant = await db.query.tenants.findFirst({ where: eq(tenants.slug, "fineract-trial") });
  if (!tenant) throw new Error("Run the Fineract trial first to create the fineract-trial tenant");
  if (tenant.ledgerProvider !== "fineract") throw new Error("The fineract-trial tenant is not using Fineract");
  const tenantId = tenant.id;

  let user = await db.query.webUsers.findFirst({ where: eq(webUsers.email, EMAIL) });
  let customerId = user?.customerId ?? null;
  if (user && user.tenantId !== tenantId) throw new Error(`${EMAIL} belongs to another tenant`);

  if (!customerId) {
    customerId = randomUUID();
    await db.insert(customers).values({
      id: customerId, tenantId, customerRef: await nextReference("CUST"), type: "individual",
      firstName: "Tara", lastName: "Trial", email: EMAIL, onboardingStatus: "approved",
    });
  }
  if (!user) {
    const id = randomUUID();
    await db.insert(webUsers).values({
      id, tenantId, customerId, activeCustomerId: customerId, email: EMAIL, emailVerified: true,
      passwordHash: await bcrypt.hash(PASSWORD, 12), status: "active", tcVersion: "trial", tcAcceptedAt: new Date(),
    });
    await db.insert(webUserCustomerLinks).values({ userId: id, customerId, role: "owner", isPrimary: true });
    user = await db.query.webUsers.findFirst({ where: eq(webUsers.id, id) });
  }

  let account = await db.query.accounts.findFirst({
    where: and(eq(accounts.tenantId, tenantId), eq(accounts.customerId, customerId), eq(accounts.currency, "GBP")),
  });
  if (!account) {
    const id = randomUUID();
    await db.insert(accounts).values({
      id, tenantId, customerId, accountNumber: await nextReference("ACC"), accountType: "wallet",
      currency: "GBP", status: "active",
    });
    account = await db.query.accounts.findFirst({ where: eq(accounts.id, id) });
  }
  if (!account) throw new Error("Account was not created");

  const ledger = await getLedgerForTenant(tenantId);
  if (!ledger) throw new Error("No ledger for the trial tenant");
  const { externalAccountId } = await ledger.openWallet({
    tenantId, accountId: account.id, customerId, customerName: "Tara Trial", currency: "GBP",
  });
  // A fixed operation ID, so running this again does not fund the wallet twice.
  await ledger.fund({
    tenantId, operationId: `${account.id}-opening`, accountId: account.id,
    amount: { amount: "1000.00", currency: "GBP" }, note: "Trial opening balance",
  });
  await refreshLedgerBalance(ledger, { tenantId, accountId: account.id });

  const existingBeneficiary = await db.query.beneficiaries.findFirst({
    where: and(eq(beneficiaries.tenantId, tenantId), eq(beneficiaries.customerId, customerId)),
  });
  if (!existingBeneficiary) {
    await db.insert(beneficiaries).values({
      tenantId, customerId, displayName: "Hana Trial", payoutType: "bank_account", currency: "EUR", country: "DE",
      status: "active", screeningStatus: "clear",
    });
  }

  const balance = await ledger.balance({ tenantId, accountId: account.id });
  console.log(`Web login:        ${EMAIL} / ${PASSWORD}`);
  console.log(`Account:          ${account.accountNumber} (Fineract savings account ${externalAccountId})`);
  console.log(`Fineract balance: GBP ${balance.current}, available ${balance.available}`);
  process.exit(0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
