import { beforeEach, describe, expect, it, vi } from "vitest";
import { FineractClient } from "./client";
import { FineractLedger } from "./ledger";
import { getLedgerForTenant } from "../index";

const mocks = vi.hoisted(() => ({
  query: {
    tenants: { findFirst: vi.fn() },
    accounts: { findFirst: vi.fn() },
    customers: { findFirst: vi.fn() },
    transactions: { findFirst: vi.fn() },
    ledgerWallets: { findFirst: vi.fn() },
    ledgerCustomers: { findFirst: vi.fn() },
    ledgerHolds: { findFirst: vi.fn() },
  },
  insert: vi.fn(), values: vi.fn(), upsert: vi.fn(),
  update: vi.fn(), set: vi.fn(), where: vi.fn(),
}));

vi.mock("@pangea/db", async () => ({
  ...await import("../../../db/src/schema/index"),
  db: { query: mocks.query, insert: mocks.insert, update: mocks.update },
}));

const client = new FineractClient({ baseUrl: "https://example.invalid/api/v1", username: "u", password: "p" });
const request = vi.spyOn(client, "request");
const ledger = new FineractLedger(client, {
  officeId: 1, legalFormId: 1, savingsProductIdByCurrency: { GBP: 3 },
  paymentTypeIds: { deposit: 4, withdrawal: 5, fee: 6 },
});
const base = { tenantId: "pangea", accountId: "wallet" };
const transaction = { ...base, transactionId: "txn" };
const amount = { amount: "10.1234", currency: "GBP" };
const date = "2026-12-02";
const dateOptions = { dateFormat: "yyyy-MM-dd", locale: "en" };
const wallet = { accountId: "wallet", fineractClientId: 7, fineractSavingsAccountId: 8, currency: "GBP" };
const hold = { id: "hold", ...transaction, fineractHoldId: 9, amount: amount.amount, currency: "GBP", status: "held" };
const movement = (transactionAmount: string, paymentTypeId: number) =>
  ({ transactionDate: date, transactionAmount, paymentTypeId, ...dateOptions });

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(date + "T10:00:00Z"));
  mocks.query.tenants.findFirst.mockResolvedValue({ ledgerProvider: "fineract", fineractTenantIdentifier: "tenant" });
  mocks.query.accounts.findFirst.mockResolvedValue({ customerId: "customer", currency: "GBP" });
  mocks.query.customers.findFirst.mockResolvedValue({ id: "customer" });
  mocks.query.transactions.findFirst.mockResolvedValue({ id: "txn", createdAt: new Date(date) });
  mocks.query.ledgerWallets.findFirst.mockResolvedValue(wallet);
  mocks.query.ledgerHolds.findFirst.mockResolvedValue(hold);
  mocks.insert.mockReturnValue({ values: mocks.values });
  mocks.values.mockReturnValue({ onDuplicateKeyUpdate: mocks.upsert });
  mocks.update.mockReturnValue({ set: mocks.set });
  mocks.set.mockReturnValue({ where: mocks.where });
  request.mockResolvedValue({});
});

describe("Fineract ledger", () => {
  it("returns null for a tenant with the ledger disabled", async () => {
    mocks.query.tenants.findFirst.mockResolvedValue({ ledgerProvider: "none" });
    await expect(getLedgerForTenant("pangea")).resolves.toBeNull();
  });

  it("creates the client, then creates, approves and activates a savings wallet", async () => {
    mocks.query.ledgerWallets.findFirst.mockResolvedValue(undefined);
    request.mockResolvedValueOnce({ resourceId: 7 }).mockResolvedValueOnce({ savingsId: 8 });
    await expect(ledger.openWallet({
      ...base, customerId: "customer", customerName: "Mary Jane Doe", currency: "GBP",
    })).resolves.toEqual({ externalAccountId: "8" });

    expect(request.mock.calls).toEqual([
      ["tenant", "POST", "/clients", {
        officeId: 1, legalFormId: 1, firstname: "Mary Jane", lastname: "Doe", externalId: "customer",
        active: true, activationDate: date, submittedOnDate: date, ...dateOptions,
      }, "customer:client:create"],
      ["tenant", "POST", "/savingsaccounts", {
        clientId: 7, productId: 3, externalId: "wallet", submittedOnDate: date, ...dateOptions,
      }, "wallet:wallet:create"],
      ["tenant", "POST", "/savingsaccounts/8?command=approve", { approvedOnDate: date, ...dateOptions }, "wallet:wallet:approve"],
      ["tenant", "POST", "/savingsaccounts/8?command=activate", { activatedOnDate: date, ...dateOptions }, "wallet:wallet:activate"],
    ]);
    expect(mocks.values).toHaveBeenNthCalledWith(1, { tenantId: "pangea", customerId: "customer", fineractClientId: 7 });
    expect(mocks.values).toHaveBeenNthCalledWith(2, { tenantId: "pangea", ...wallet });
  });

  it("reuses a mapped client and skips wallet provisioning for a mapped account", async () => {
    mocks.query.ledgerWallets.findFirst.mockResolvedValueOnce(undefined);
    mocks.query.ledgerCustomers.findFirst.mockResolvedValue({ fineractClientId: 7 });
    request.mockResolvedValueOnce({ resourceId: 8 });
    const input = { ...base, customerId: "customer", customerName: "Mary Doe", currency: "GBP" };
    await ledger.openWallet(input);
    await expect(ledger.openWallet(input)).resolves.toEqual({ externalAccountId: "8" });
    expect(request.mock.calls.map(([, , path]) => path)).toEqual([
      "/savingsaccounts", "/savingsaccounts/8?command=approve", "/savingsaccounts/8?command=activate",
    ]);
  });

  it("reserves funds and stores the hold transaction ID", async () => {
    mocks.query.ledgerHolds.findFirst.mockResolvedValueOnce(undefined);
    // The response shape Fineract 1.16.1 returns for holdAmount.
    request.mockResolvedValueOnce({ officeId: 1, clientId: 7, savingsId: 8, resourceId: 9 });
    await expect(ledger.reserve({ ...transaction, amount, reason: "Payout" })).resolves.toEqual({ holdId: "9" });
    expect(request).toHaveBeenCalledExactlyOnceWith("tenant", "POST", "/savingsaccounts/8/transactions?command=holdAmount", {
      transactionDate: date, ...dateOptions, transactionAmount: "10.1234", reasonForBlock: "Payout",
    }, "txn:reserve");
    const { id: _id, ...stored } = hold;
    expect(mocks.values).toHaveBeenCalledWith(stored);
  });

  it("treats release without a hold as a no-op", async () => {
    mocks.query.ledgerHolds.findFirst.mockResolvedValue(undefined);
    await expect(ledger.release({ ...transaction, reason: "Cancelled" })).resolves.toBeUndefined();
    expect(request).not.toHaveBeenCalled();
  });

  it("replays the original reserve to recover an unrecorded hold and releases it", async () => {
    mocks.query.ledgerHolds.findFirst.mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined);
    vi.setSystemTime(new Date("2026-12-03T10:00:00Z"));
    request.mockResolvedValueOnce({ officeId: 1, clientId: 7, savingsId: 8, resourceId: 9 });
    await ledger.release({
      ...transaction, reason: "Ledger unavailable", reconcileReserve: { amount, reason: "Payout" },
    });
    expect(request).toHaveBeenNthCalledWith(1, "tenant", "POST", "/savingsaccounts/8/transactions?command=holdAmount", {
      transactionDate: date, ...dateOptions, transactionAmount: amount.amount, reasonForBlock: "Payout",
    }, "txn:reserve");
    expect(request).toHaveBeenNthCalledWith(2, "tenant", "POST",
      "/savingsaccounts/8/transactions/9?command=releaseAmount", {}, "txn:release");
  });

  it("releases using the stored hold ID and marks the hold released", async () => {
    await ledger.release({ ...transaction, reason: "Cancelled" });
    expect(request).toHaveBeenCalledExactlyOnceWith("tenant", "POST",
      "/savingsaccounts/8/transactions/9?command=releaseAmount", {}, "txn:release");
    expect(mocks.set).toHaveBeenCalledExactlyOnceWith({ status: "released" });
  });

  it("releases then withdraws principal and fee with distinct payment types and keys", async () => {
    await ledger.settle({ ...transaction, principal: amount, fee: { amount: "0.50", currency: "GBP" } });
    expect(request.mock.calls).toEqual([
      ["tenant", "POST", "/savingsaccounts/8/transactions/9?command=releaseAmount", {}, "txn:release"],
      ["tenant", "POST", "/savingsaccounts/8/transactions?command=withdrawal", movement("10.1234", 5), "txn:settle:withdraw-principal"],
      ["tenant", "POST", "/savingsaccounts/8/transactions?command=withdrawal", movement("0.50", 6), "txn:settle:withdraw-fee"],
    ]);
    expect(mocks.set).toHaveBeenCalledExactlyOnceWith({ status: "settled" });
  });

  it("replays the same steps after a partial settlement", async () => {
    request.mockResolvedValueOnce({}).mockResolvedValueOnce({}).mockRejectedValueOnce(new Error("offline"));
    const input = { ...transaction, principal: amount, fee: { amount: "1", currency: "GBP" } };
    await expect(ledger.settle(input)).rejects.toThrow("offline");
    expect(mocks.set).not.toHaveBeenCalled();
    await ledger.settle(input);
    expect(request.mock.calls.slice(0, 3)).toEqual(request.mock.calls.slice(3, 6));
    expect(mocks.set).toHaveBeenCalledExactlyOnceWith({ status: "settled" });
  });

  it("skips zero fee withdrawals", async () => {
    await ledger.settle({ ...transaction, principal: amount, fee: { amount: "0", currency: "GBP" } });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("funds by depositing a decimal string with the deposit payment type", async () => {
    await ledger.fund({ ...base, operationId: "op", amount, note: "Funding" });
    expect(request).toHaveBeenCalledExactlyOnceWith("tenant", "POST", "/savingsaccounts/8/transactions?command=deposit",
      { ...movement("10.1234", 4), note: "Funding" }, "op:fund");
  });

  it.each([["credit", "deposit", 4], ["debit", "withdrawal", 5]] as const)(
    "posts a %s adjustment as %s", async (direction, command, paymentTypeId) => {
      await ledger.adjust({ ...base, operationId: "op", amount, note: "Correction", direction });
      expect(request).toHaveBeenCalledExactlyOnceWith("tenant", "POST",
        `/savingsaccounts/8/transactions?command=${command}`,
        { ...movement("10.1234", paymentTypeId), note: "Correction" }, "op:adjust");
    },
  );

  it("transfers between the two mapped savings accounts", async () => {
    mocks.query.ledgerWallets.findFirst.mockResolvedValueOnce(wallet)
      .mockResolvedValueOnce({ ...wallet, fineractClientId: 11, fineractSavingsAccountId: 12 });
    await ledger.transfer({ tenantId: "pangea", transactionId: "txn", fromAccountId: "wallet", toAccountId: "target", amount });
    expect(request).toHaveBeenCalledExactlyOnceWith("tenant", "POST", "/accounttransfers", {
      fromOfficeId: 1, fromClientId: 7, fromAccountId: 8, fromAccountType: 2,
      toOfficeId: 1, toClientId: 11, toAccountId: 12, toAccountType: 2,
      transferDate: date, transferAmount: "10.1234", transferDescription: "Pangea transfer txn", ...dateOptions,
    }, "txn:transfer");
  });

  it.each([
    [{ savingsAmountOnHold: "0.1", summary: { accountBalance: "0.3" } }, "0.1000", "0.2000"],
    [{ onHoldFunds: "0.2", summary: { accountBalance: "0.3" } }, "0.2000", "0.1000"],
    [{ summary: { accountBalance: "0.3", onHoldFunds: 0.1 } }, "0.1000", "0.2000"],
    [{ summary: { accountBalance: "0.3" } }, "0.0000", "0.3000"],
    // Fineract's own format: six decimal places.
    [{ savingsAmountOnHold: "0.100000", summary: { accountBalance: "0.300000" } }, "0.1000", "0.2000"],
  ])("reads balance response %j", async (response, onHold, available) => {
    request.mockResolvedValueOnce(response);
    await expect(ledger.balance(base)).resolves.toEqual({ current: "0.3000", onHold, available });
    expect(request).toHaveBeenCalledExactlyOnceWith("tenant", "GET", "/savingsaccounts/8");
  });

  it("rejects a balance with a non-zero digit beyond four decimal places", async () => {
    request.mockResolvedValueOnce({ summary: { accountBalance: "0.300001" } });
    await expect(ledger.balance(base)).rejects.toThrow("four fractional digits");
  });

  it("rejects currency mismatches before any remote write", async () => {
    await expect(ledger.fund({ ...base, operationId: "op", amount: { ...amount, currency: "USD" }, note: "Funding" }))
      .rejects.toThrow("currency");
    expect(request).not.toHaveBeenCalled();
  });
});
