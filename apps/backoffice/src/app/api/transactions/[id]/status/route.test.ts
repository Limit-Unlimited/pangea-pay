import { NextRequest } from "next/server";
import { accounts, beneficiaries, ledgerOutbox, transactions, transactionStatusHistory } from "@pangea/db";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PATCH } from "./route";

const mocks = vi.hoisted(() => ({
  read: vi.fn(), update: vi.fn(), insert: vi.fn(), transaction: vi.fn(), tenant: vi.fn(), outboxRow: vi.fn(),
}));

vi.mock("@pangea/db", async () => ({
  ...await import("@pangea/db/schema"),
  db: {
    select: () => ({ from: mocks.read }),
    update: mocks.update,
    insert: mocks.insert,
    transaction: mocks.transaction,
    query: { tenants: { findFirst: mocks.tenant } },
  },
}));
vi.mock("@/auth", () => ({ auth: vi.fn().mockResolvedValue({ user: { id: "operator", tenantId: "tenant" } }) }));
vi.mock("@/lib/auth/permissions", () => ({ requirePermission: vi.fn().mockResolvedValue(null) }));
vi.mock("@/lib/audit/audit.service", () => ({ writeAuditLog: vi.fn() }));
vi.mock("@/lib/payout/mock.adapter", () => ({ getPayoutAdapter: vi.fn() }));
vi.mock("@/lib/email/mailer", () => ({ sendPaymentCompletedEmail: vi.fn(), sendPaymentFailedEmail: vi.fn() }));
vi.mock("@pangea/sanctions", () => ({ isSanctionsHold: () => false }));

const txn = {
  id: "payment", tenantId: "tenant", customerId: "customer", fromAccountId: "source",
  sendAmount: "100.0025", sendCurrency: "GBP", fee: "1.5000",
};
const values = vi.fn();
const set = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  mocks.tenant.mockResolvedValue({ ledgerProvider: "none" });
  const tx = {
    insert: mocks.insert, update: mocks.update, select: () => ({ from: mocks.read }),
    query: { ledgerOutbox: { findFirst: mocks.outboxRow } },
  };
  mocks.transaction.mockImplementation((work: (executor: typeof tx) => Promise<unknown>) => work(tx));
  values.mockImplementation((row: { operation?: string }) => {
    if (row.operation) mocks.outboxRow.mockResolvedValue(row);
    return { onDuplicateKeyUpdate: vi.fn().mockResolvedValue(undefined) };
  });
  mocks.insert.mockReturnValue({ values });
  set.mockReturnValue({ where: vi.fn().mockResolvedValue([{ affectedRows: 1 }]) });
  mocks.update.mockReturnValue({ set });
});

function decide(action: string, fromStatus: string, fields = {}) {
  let accountIndex = 0;
  const rows = (table: unknown) => {
    if (table === transactions) return [{ ...txn, status: fromStatus, ...fields }];
    if (table === beneficiaries) return [{ pangeaAccountId: "destination" }];
    if (table === accounts) return [{ id: accountIndex++ === 0 ? "source" : "destination", currency: "GBP", status: "active" }];
    return [];
  };
  mocks.read.mockImplementation((table: unknown) => ({
    where: () => ({ limit: async () => rows(table) }),
  }));
  return PATCH(new NextRequest("http://localhost/api/transactions/payment/status", {
    method: "PATCH", body: JSON.stringify({ action, reason: "Provider decision" }),
  }), { params: Promise.resolve({ id: txn.id }) });
}

describe("payment status ledger routing", () => {
  it.each(["complete", "fail", "cancel"])("keeps the local %s path off the ledger", async (action) => {
    expect((await decide(action, "pending")).status).toBe(200);
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.insert).not.toHaveBeenCalledWith(ledgerOutbox);
  });

  it("enqueues settlement with the fee taken out of the send amount on completion", async () => {
    mocks.tenant.mockResolvedValue({ ledgerProvider: "fineract" });
    expect((await decide("complete", "processing")).status).toBe(200);
    expect(mocks.transaction).toHaveBeenCalledOnce();
    expect(mocks.insert).toHaveBeenCalledWith(transactionStatusHistory);
    expect(values).toHaveBeenCalledWith({
      tenantId: "tenant", operation: "settle", idempotencyKey: "payment:settle",
      payload: {
        tenantId: "tenant", transactionId: "payment", accountId: "source",
        principal: { amount: "98.5025", currency: "GBP" }, fee: { amount: "1.5000", currency: "GBP" },
      },
    });
  });

  it.each(["cancel", "fail"])("enqueues release in the transaction on %s", async (action) => {
    mocks.tenant.mockResolvedValue({ ledgerProvider: "fineract" });
    expect((await decide(action, "pending")).status).toBe(200);
    expect(mocks.transaction).toHaveBeenCalledOnce();
    expect(values).toHaveBeenCalledWith({
      tenantId: "tenant", operation: "release", idempotencyKey: "payment:release",
      payload: { tenantId: "tenant", transactionId: "payment", accountId: "source", reason: "Provider decision" },
    });
  });

  it("enqueues release and then transfer when clearing a held internal payment", async () => {
    mocks.tenant.mockResolvedValue({ ledgerProvider: "fineract" });
    expect((await decide("release", "on_hold", {
      payoutMethod: "internal", providerName: "pangea_internal", beneficiaryId: "beneficiary",
    })).status).toBe(200);

    expect(mocks.transaction).toHaveBeenCalledOnce();
    expect(mocks.update).not.toHaveBeenCalledWith(accounts);
    expect(values.mock.calls.map(([row]) => row.operation)).toEqual(["release", "transfer", undefined]);
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ status: "completed" }));
  });

  it("blocks decisions while payment authorisation is in progress", async () => {
    mocks.tenant.mockResolvedValue({ ledgerProvider: "fineract" });
    expect((await decide("cancel", "on_hold", { holdReason: "Authorising funds" })).status).toBe(409);
    expect(mocks.update).not.toHaveBeenCalled();
  });

});
