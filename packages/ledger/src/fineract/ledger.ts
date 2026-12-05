import {
  accounts, customers, db, ledgerCustomers, ledgerHolds, ledgerWallets, tenants, transactions,
} from "@pangea/db";
import { and, eq } from "drizzle-orm";
import { compare, format, parse, sub } from "../decimal";
import type { Ledger, LedgerInput, Money } from "../types";
import { FineractClient, FineractError } from "./client";

export interface FineractLedgerConfig {
  officeId: number;
  legalFormId: number;
  savingsProductIdByCurrency: Readonly<Record<string, number>>;
  paymentTypeIds: { deposit: number; withdrawal: number; fee: number };
}

type Wallet = typeof ledgerWallets.$inferSelect;
type Hold = typeof ledgerHolds.$inferSelect;
type ResourceIds = { resourceId?: number; savingsId?: number; clientId?: number };
type BalanceFields = {
  accountBalance?: string | number;
  savingsAmountOnHold?: string | number;
  onHoldFunds?: string | number;
};

const dateOptions = { dateFormat: "yyyy-MM-dd", locale: "en" };
const today = () => new Date().toISOString().slice(0, 10);
const savingsPath = (wallet: Wallet) => `/savingsaccounts/${wallet.fineractSavingsAccountId}`;

function resourceId(value: number | undefined): number {
  if (value === undefined || !Number.isInteger(value) || value < 1 || value > 2_147_483_647) {
    throw new FineractError("Missing or invalid Fineract resource ID", null, null, false);
  }
  return value;
}

function checkMoney(money: Money, currency: string, allowZero = false): bigint {
  if (money.currency !== currency) throw new Error("Amount currency does not match the wallet");
  const units = parse(money.amount);
  if (units < BigInt(0) || (!allowZero && units === BigInt(0)) || units > BigInt("999999999999999999")) {
    throw new Error("Amount is outside the supported range");
  }
  return units;
}

function balanceDecimal(value: string | number | undefined): string {
  // Older runtimes parse bare JSON numbers as floats. Accept only a range that retains four places.
  if (value === undefined || (typeof value === "number" && Math.abs(value) >= 2 ** 39)) {
    throw new Error("Missing or imprecise Fineract balance");
  }
  // Fineract writes amounts with six decimal places (1000.000000). Drop trailing zeros beyond four
  // places; any other digit there would be a sub-unit amount, which parse() still rejects.
  return format(parse(String(value).replace(/^(-?\d+\.\d{4})0+$/, "$1")));
}

export class FineractLedger implements Ledger {
  constructor(private readonly client: FineractClient, private readonly config: FineractLedgerConfig) {
    if (config.paymentTypeIds.withdrawal === config.paymentTypeIds.fee) {
      throw new Error("Principal and fee withdrawals require different Fineract payment types");
    }
  }

  async openWallet(input: LedgerInput<"openWallet">): Promise<{ externalAccountId: string }> {
    const { tenantId, accountId, customerId, customerName, currency } = input;
    const tenant = await this.tenant(tenantId);
    const account = await db.query.accounts.findFirst({
      where: and(eq(accounts.tenantId, tenantId), eq(accounts.id, accountId)),
    });
    if (!account || account.customerId !== customerId || account.currency !== currency) {
      throw new Error("Account does not match the tenant, customer and currency");
    }
    const existing = await this.findWallet(tenantId, accountId);
    if (existing) return { externalAccountId: String(existing.fineractSavingsAccountId) };

    const productId = this.config.savingsProductIdByCurrency[currency];
    if (!Number.isSafeInteger(productId) || productId <= 0) throw new Error("No savings product for wallet currency");
    const date = today();
    const clientId = await this.getOrCreateClient(tenant, tenantId, customerId, customerName, date);
    const response = await this.client.request<ResourceIds>(tenant, "POST", "/savingsaccounts", {
      clientId, productId, externalId: accountId, submittedOnDate: date, ...dateOptions,
    }, `${accountId}:wallet:create`);
    const savingsId = resourceId(response?.resourceId ?? response?.savingsId);
    const path = `/savingsaccounts/${savingsId}`;
    await this.client.request(tenant, "POST", `${path}?command=approve`, {
      approvedOnDate: date, ...dateOptions,
    }, `${accountId}:wallet:approve`);
    await this.client.request(tenant, "POST", `${path}?command=activate`, {
      activatedOnDate: date, ...dateOptions,
    }, `${accountId}:wallet:activate`);
    await db.insert(ledgerWallets).values({
      tenantId, accountId, fineractClientId: clientId, fineractSavingsAccountId: savingsId, currency,
    }).onDuplicateKeyUpdate({ set: { accountId } });
    return { externalAccountId: String(savingsId) };
  }

  async reserve(input: LedgerInput<"reserve">): Promise<{ holdId: string }> {
    const { tenantId, transactionId, accountId, amount, reason } = input;
    const { tenant, wallet } = await this.context(tenantId, accountId);
    const units = checkMoney(amount, wallet.currency);
    if (!reason.trim()) throw new Error("A hold requires a reason");
    const transaction = await db.query.transactions.findFirst({
      where: and(eq(transactions.tenantId, tenantId), eq(transactions.id, transactionId)),
    });
    if (!transaction) throw new Error("Transaction does not belong to the tenant");
    const existing = await this.findHold(tenantId, transactionId);
    if (existing) {
      if (existing.accountId !== accountId || existing.currency !== amount.currency || parse(existing.amount) !== units) {
        throw new Error("Transaction already has a different hold");
      }
      return { holdId: String(existing.fineractHoldId) };
    }
    const result = await this.client.request<ResourceIds>(
      tenant, "POST", `${savingsPath(wallet)}/transactions?command=holdAmount`, {
        transactionDate: transaction.createdAt.toISOString().slice(0, 10),
        ...dateOptions, transactionAmount: amount.amount, reasonForBlock: reason,
      }, `${transactionId}:reserve`,
    );
    // Fineract 1.16.1 returns the hold transaction ID as resourceId: {officeId, clientId, savingsId, resourceId}.
    const fineractHoldId = resourceId(result?.resourceId);
    await db.insert(ledgerHolds).values({
      tenantId, transactionId, accountId, fineractHoldId, amount: amount.amount, currency: amount.currency, status: "held",
    }).onDuplicateKeyUpdate({ set: { transactionId } });
    return { holdId: String(fineractHoldId) };
  }

  async settle(input: LedgerInput<"settle">): Promise<void> {
    const { tenantId, transactionId, accountId, principal, fee } = input;
    const { tenant, wallet } = await this.context(tenantId, accountId);
    checkMoney(principal, wallet.currency);
    const feeUnits = checkMoney(fee, wallet.currency, true);
    const hold = await this.requireHold(tenantId, transactionId, accountId);
    if (hold.status === "settled") return;
    if (hold.status === "released") throw new Error("Cannot settle a released hold");

    await this.releaseRemote(tenant, wallet, hold);
    // Keep the hold record until both writes succeed so a retry can replay each step.
    await this.postMovement(tenant, wallet, "withdrawal", principal.amount, this.config.paymentTypeIds.withdrawal,
      `${transactionId}:settle:withdraw-principal`);
    if (feeUnits > BigInt(0)) {
      await this.postMovement(tenant, wallet, "withdrawal", fee.amount, this.config.paymentTypeIds.fee,
        `${transactionId}:settle:withdraw-fee`);
    }
    await this.finishHold(hold, "settled");
  }

  async release({ tenantId, transactionId, accountId, reconcileReserve }: LedgerInput<"release">): Promise<void> {
    let hold = await this.findHold(tenantId, transactionId);
    if (!hold && reconcileReserve) {
      // A reserve can succeed remotely before its response or local hold record is lost.
      // Replay the same key to recover the hold ID, then release it.
      await this.reserve({ tenantId, transactionId, accountId, ...reconcileReserve });
      hold = await this.requireHold(tenantId, transactionId, accountId);
    }
    if (!hold) return;
    if (hold.accountId !== accountId) throw new Error("Hold belongs to another account");
    if (hold.status !== "held") return;
    const { tenant, wallet } = await this.context(tenantId, accountId);
    await this.releaseRemote(tenant, wallet, hold);
    await this.finishHold(hold, "released");
  }

  async fund({ tenantId, operationId, accountId, amount, note }: LedgerInput<"fund">): Promise<void> {
    const { tenant, wallet } = await this.context(tenantId, accountId);
    checkMoney(amount, wallet.currency);
    await this.postMovement(tenant, wallet, "deposit", amount.amount, this.config.paymentTypeIds.deposit,
      `${operationId}:fund`, note);
  }

  async adjust({ tenantId, operationId, accountId, amount, direction, note }: LedgerInput<"adjust">): Promise<void> {
    if (direction !== "credit" && direction !== "debit") throw new Error("Invalid adjustment direction");
    const { tenant, wallet } = await this.context(tenantId, accountId);
    checkMoney(amount, wallet.currency);
    const command = direction === "credit" ? "deposit" : "withdrawal";
    await this.postMovement(tenant, wallet, command, amount.amount, this.config.paymentTypeIds[command],
      `${operationId}:adjust`, note);
  }

  async transfer(input: LedgerInput<"transfer">): Promise<void> {
    const { tenantId, transactionId, fromAccountId, toAccountId, amount } = input;
    if (fromAccountId === toAccountId) throw new Error("Transfer requires different accounts");
    const { tenant, wallet: from } = await this.context(tenantId, fromAccountId);
    const to = await this.requireWallet(tenantId, toAccountId);
    checkMoney(amount, from.currency);
    checkMoney(amount, to.currency);
    await this.client.request(tenant, "POST", "/accounttransfers", {
      fromOfficeId: this.config.officeId, fromClientId: from.fineractClientId,
      fromAccountId: from.fineractSavingsAccountId, fromAccountType: 2,
      toOfficeId: this.config.officeId, toClientId: to.fineractClientId,
      toAccountId: to.fineractSavingsAccountId, toAccountType: 2,
      transferDate: today(), transferAmount: amount.amount, transferDescription: `Pangea transfer ${transactionId}`,
      ...dateOptions,
    }, `${transactionId}:transfer`);
  }

  async balance({ tenantId, accountId }: LedgerInput<"balance">) {
    const { tenant, wallet } = await this.context(tenantId, accountId);
    const response = await this.client.request<BalanceFields & { summary?: BalanceFields }>(
      tenant, "GET", savingsPath(wallet),
    );
    const current = balanceDecimal(response?.summary?.accountBalance);
    // Each supported hold field is assumed to report the total held. Missing fields imply zero.
    const onHold = balanceDecimal(response.savingsAmountOnHold ?? response.onHoldFunds
      ?? response.summary?.savingsAmountOnHold ?? response.summary?.onHoldFunds ?? "0");
    if (compare(onHold, "0") < 0) throw new Error("Invalid negative Fineract hold balance");
    return { current, onHold, available: sub(current, onHold) };
  }

  private async tenant(tenantId: string): Promise<string> {
    const row = await db.query.tenants.findFirst({ where: eq(tenants.id, tenantId) });
    if (row?.ledgerProvider !== "fineract" || !row.fineractTenantIdentifier?.trim()) {
      throw new Error("Tenant has no Fineract ledger configured");
    }
    return row.fineractTenantIdentifier;
  }

  private findWallet(tenantId: string, accountId: string) {
    return db.query.ledgerWallets.findFirst({
      where: and(eq(ledgerWallets.tenantId, tenantId), eq(ledgerWallets.accountId, accountId)),
    });
  }

  private async requireWallet(tenantId: string, accountId: string): Promise<Wallet> {
    const wallet = await this.findWallet(tenantId, accountId);
    if (!wallet) throw new FineractError("Wallet is not yet mapped to Fineract", null, null, true);
    return wallet;
  }

  private async context(tenantId: string, accountId: string) {
    const tenant = await this.tenant(tenantId);
    const wallet = await this.requireWallet(tenantId, accountId);
    return { tenant, wallet };
  }

  private findHold(tenantId: string, transactionId: string) {
    return db.query.ledgerHolds.findFirst({
      where: and(eq(ledgerHolds.tenantId, tenantId), eq(ledgerHolds.transactionId, transactionId)),
    });
  }

  private async requireHold(tenantId: string, transactionId: string, accountId: string): Promise<Hold> {
    const hold = await this.findHold(tenantId, transactionId);
    if (!hold || hold.accountId !== accountId) throw new Error("Transaction has no hold for this wallet");
    return hold;
  }

  private async getOrCreateClient(
    tenant: string, tenantId: string, customerId: string, customerName: string, date: string,
  ): Promise<number> {
    const existing = await db.query.ledgerCustomers.findFirst({
      where: and(eq(ledgerCustomers.tenantId, tenantId), eq(ledgerCustomers.customerId, customerId)),
    });
    if (existing) return existing.fineractClientId;
    const customer = await db.query.customers.findFirst({
      where: and(eq(customers.tenantId, tenantId), eq(customers.id, customerId)),
    });
    if (!customer) throw new Error("Customer does not belong to the tenant");
    const names = customerName.trim().split(/\s+/);
    if (!names[0]) throw new Error("Customer name is required");
    // Fineract legal form 1 is a person. A single name is sent as the surname.
    const name = this.config.legalFormId === 1
      ? { ...(names.length > 1 ? { firstname: names.slice(0, -1).join(" ") } : {}), lastname: names[names.length - 1] }
      : { fullname: customerName.trim() };
    const result = await this.client.request<ResourceIds>(tenant, "POST", "/clients", {
      officeId: this.config.officeId, legalFormId: this.config.legalFormId, ...name, externalId: customerId,
      active: true, activationDate: date, submittedOnDate: date, ...dateOptions,
    }, `${customerId}:client:create`);
    const fineractClientId = resourceId(result?.resourceId ?? result?.clientId);
    await db.insert(ledgerCustomers).values({ tenantId, customerId, fineractClientId })
      .onDuplicateKeyUpdate({ set: { customerId } });
    return fineractClientId;
  }

  private async releaseRemote(tenant: string, wallet: Wallet, hold: Hold): Promise<void> {
    await this.client.request(tenant, "POST",
      `${savingsPath(wallet)}/transactions/${hold.fineractHoldId}?command=releaseAmount`,
      {}, `${hold.transactionId}:release`);
  }

  private async finishHold(hold: Hold, status: "released" | "settled"): Promise<void> {
    await db.update(ledgerHolds).set({ status }).where(and(
      eq(ledgerHolds.id, hold.id), eq(ledgerHolds.tenantId, hold.tenantId), eq(ledgerHolds.status, "held"),
    ));
  }

  private async postMovement(
    tenant: string, wallet: Wallet, command: "deposit" | "withdrawal", amount: string,
    paymentTypeId: number, key: string, note?: string,
  ): Promise<void> {
    await this.client.request(tenant, "POST", `${savingsPath(wallet)}/transactions?command=${command}`, {
      transactionDate: today(), transactionAmount: amount, paymentTypeId, ...dateOptions,
      ...(note !== undefined ? { note } : {}),
    }, key);
  }
}
