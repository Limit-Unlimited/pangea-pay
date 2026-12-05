/* global beforeEach, describe, expect, it, vi */
import { NextRequest } from "next/server";
import { accounts, beneficiaries, customers, ledgerOutbox, transactions, transactionStatusHistory, webUsers } from "@pangea/db";
import { FineractError } from "@pangea/ledger";
import { POST } from "./route";

const mocks = vi.hoisted(() => ({
  getLedger: vi.fn(),
  tenant: vi.fn(),
  screening: vi.fn(),
  reserve: vi.fn(),
  transfer: vi.fn(),
  balance: vi.fn(),
  read: vi.fn(),
  insert: vi.fn(),
  update: vi.fn(),
  transaction: vi.fn(),
  outboxRow: vi.fn(),
}));

vi.mock("../../../../../../packages/ledger/src/provider", async (importOriginal) => ({
  ...await importOriginal(),
  getLedgerForTenant: mocks.getLedger,
}));
vi.mock("@pangea/db", async () => ({
  ...await import("@pangea/db/schema"),
  nextReference: vi.fn().mockResolvedValue("TXN-000001"),
  db: {
    select: () => ({ from: mocks.read }),
    transaction: mocks.transaction,
    update: mocks.update,
    query: { tenants: { findFirst: mocks.tenant } },
  },
}));
vi.mock("@pangea/sanctions", () => ({ checkPaymentScreening: mocks.screening }));
vi.mock("@/auth", () => ({ auth: vi.fn().mockResolvedValue({ user: { id: "user" } }) }));
vi.mock("@/lib/auth/context", () => ({ resolveCustomerId: () => "customer" }));
vi.mock("@/lib/auth/role", () => ({ resolveRole: vi.fn(), canInitiatePayments: () => true }));
vi.mock("@/lib/email/mailer", () => ({ sendPaymentSubmittedEmail: vi.fn().mockResolvedValue(undefined) }));

const fromAccountId = "6aade881-67cc-47d0-9d72-88b121bc888a";
const beneficiaryId = "2654815e-1154-4160-98c3-1c4583af5e7d";
const account = { id: fromAccountId, tenantId: "tenant", currency: "GBP", status: "active", availableBalance: "100" };
const beneficiary = { id: beneficiaryId, tenantId: "tenant", status: "active", currency: "GBP" };
const toAccount = { ...account, id: "destination" };
let internal;
const request = () => new NextRequest("http://localhost/api/payments", {
  method: "POST",
  body: JSON.stringify({ fromAccountId, beneficiaryId, customerRef: "CUST-1", sendAmount: 50, sendCurrency: "GBP" }),
});

const values = vi.fn();
const set = vi.fn();
const tx = {
  select: () => ({ from: mocks.read }),
  insert: mocks.insert,
  update: mocks.update,
  query: { ledgerOutbox: { findFirst: mocks.outboxRow } },
};

beforeEach(() => {
  vi.clearAllMocks();
  internal = false;
  account.availableBalance = "100";
  mocks.tenant.mockResolvedValue({ ledgerProvider: "none" });
  mocks.screening.mockResolvedValue({ clear: true, holdReason: null });
  mocks.getLedger.mockResolvedValue({ reserve: mocks.reserve, balance: mocks.balance, transfer: mocks.transfer });
  mocks.reserve.mockResolvedValue({ holdId: "10" });
  mocks.transfer.mockResolvedValue(undefined);
  mocks.balance.mockResolvedValue({ current: "100", available: "49.25", onHold: "50.75" });
  mocks.read.mockImplementation((table) => {
    const row = table === accounts ? account
      : table === beneficiaries ? { ...beneficiary, ...(internal ? { pangeaAccountId: toAccount.id } : {}) }
      : table === transactions ? { id: "transaction" }
      : table === customers ? { id: "customer", onboardingStatus: "approved" }
      : table === webUsers ? { id: "user", tenantId: "tenant" } : undefined;
    const limit = vi.fn().mockResolvedValue(row ? [row] : []);
    return { where: () => ({ limit, orderBy: () => ({ limit }) }) };
  });
  mocks.transaction.mockImplementation((callback) => callback(tx));
  const onDuplicateKeyUpdate = vi.fn().mockResolvedValue(undefined);
  values.mockImplementation((row) => {
    if (row.operation) mocks.outboxRow.mockResolvedValue(row);
    return { onDuplicateKeyUpdate };
  });
  mocks.insert.mockReturnValue({ values });
  set.mockReturnValue({ where: vi.fn().mockResolvedValue([{ affectedRows: 1 }]) });
  mocks.update.mockReturnValue({ set });
});

describe("payment ledger routing", () => {
  it("keeps local payments off the ledger", async () => {
    expect((await POST(request())).status).toBe(201);
    expect(mocks.getLedger).not.toHaveBeenCalled();
    expect(mocks.insert).not.toHaveBeenCalledWith(ledgerOutbox);
  });

  it.each([true, false])("reserves the fee-inclusive send amount even when screening clearance is %s", async (clear) => {
    mocks.tenant.mockResolvedValue({ ledgerProvider: "fineract" });
    account.availableBalance = "0";
    mocks.screening.mockResolvedValue({ clear, holdReason: clear ? null : "Screening required" });

    expect((await POST(request())).status).toBe(201);
    expect(mocks.reserve).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      tenantId: "tenant", accountId: fromAccountId,
      amount: { amount: "50.0000", currency: "GBP" }, reason: "Payment TXN-000001",
    }));
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ status: clear ? "pending" : "on_hold" }));
    expect(set).toHaveBeenCalledWith({ currentBalance: "100", availableBalance: "49.25", reservedBalance: "50.75" });
  });

  it("transfers internally before completion and refreshes both accounts", async () => {
    internal = true;
    mocks.tenant.mockResolvedValue({ ledgerProvider: "fineract" });
    const read = mocks.read.getMockImplementation();
    let accountsRead = 0;
    mocks.read.mockImplementation((table) => {
      if (table !== accounts || accountsRead++ === 0) return read(table);
      return { where: () => ({ limit: async () => [toAccount] }) };
    });

    expect((await POST(request())).status).toBe(201);
    expect(mocks.reserve).not.toHaveBeenCalled();
    expect(mocks.transfer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      fromAccountId, toAccountId: toAccount.id, amount: { amount: "50", currency: "GBP" },
    }));
    expect(mocks.balance).toHaveBeenCalledWith({ tenantId: "tenant", accountId: toAccount.id });
    expect(mocks.balance).toHaveBeenCalledWith({ tenantId: "tenant", accountId: fromAccountId });
    const completion = set.mock.calls.findIndex(([fields]) => fields.status === "completed");
    expect(completion).toBeGreaterThanOrEqual(0);
    expect(mocks.transfer.mock.invocationCallOrder[0]).toBeLessThan(set.mock.invocationCallOrder[completion]);
  });

  it.each([[422, 400, false, "Insufficient available balance"], [503, 503, true, "Ledger unavailable"]])(
    "returns %i and records a failed payment when the ledger rejects the reserve",
    async (status, httpStatus, retryable, message) => {
      mocks.tenant.mockResolvedValue({ ledgerProvider: "fineract" });
      mocks.reserve.mockRejectedValue(new FineractError("Rejected", httpStatus, null, retryable));

      const response = await POST(request());
      expect(response.status).toBe(status);
      expect(await response.json()).toEqual({ error: message });
      expect(set).toHaveBeenCalledWith(expect.objectContaining({ status: "failed", failureReason: message }));
      expect(mocks.insert).toHaveBeenCalledWith(transactionStatusHistory);
      expect(values).toHaveBeenCalledWith(expect.objectContaining({ toStatus: "failed", reason: message }));
      if (retryable) {
        expect(values).toHaveBeenCalledWith(expect.objectContaining({
          operation: "release", idempotencyKey: expect.stringMatching(/:release$/),
        }));
      } else {
        expect(mocks.insert).not.toHaveBeenCalledWith(ledgerOutbox);
      }
    },
  );
});
