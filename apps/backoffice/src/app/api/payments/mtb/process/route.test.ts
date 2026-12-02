import { NextRequest } from "next/server";
import { customers, ledgerOutbox, transactions } from "@pangea/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "./route";

const mocks = vi.hoisted(() => ({
  read: vi.fn(), insert: vi.fn(), update: vi.fn(), transaction: vi.fn(), tenant: vi.fn(),
  outbox: vi.fn(), submit: vi.fn(), getStatus: vi.fn(),
}));

vi.mock("@pangea/db", async () => ({
  ...await import("@pangea/db/schema"),
  db: {
    select: () => ({ from: mocks.read }), insert: mocks.insert, update: mocks.update,
    transaction: mocks.transaction, query: { tenants: { findFirst: mocks.tenant } },
  },
}));
vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/auth/permissions", () => ({ requirePermission: vi.fn() }));
vi.mock("@/lib/payout/mock.adapter", () => ({
  getPayoutAdapter: () => ({ submit: mocks.submit, getStatus: mocks.getStatus }),
}));
vi.mock("@/lib/webhook-enqueue", () => ({ queueWebhookForAll: vi.fn().mockResolvedValue(undefined) }));

const payment = {
  id: "payment", tenantId: "tenant", customerId: "customer", beneficiaryId: "beneficiary", fromAccountId: "wallet",
  sendAmount: "100.0000", sendCurrency: "GBP", fee: "1.5000", referenceNumber: "TXN-1", status: "pending",
};
const values = vi.fn();
const run = () => POST(new NextRequest("http://localhost/api/payments/mtb/process", {
  method: "POST", headers: { "x-cron-secret": "cron-test", "x-tenant-id": "tenant" },
}));

function scenarios(pending: unknown[], inFlight: unknown[]) {
  let transactionReads = 0;
  mocks.read.mockImplementation((table: unknown) => {
    if (table === transactions) return { where: async () => transactionReads++ === 0 ? pending : inFlight };
    const rows = table === customers ? [{ firstName: "Customer" }] : [{ displayName: "Beneficiary" }];
    return { where: () => ({ limit: async () => rows }) };
  });
}

describe("MTB ledger outcomes", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv("CRON_SECRET", "cron-test");
    mocks.tenant.mockResolvedValue({ ledgerProvider: "fineract" });
    values.mockImplementation((row: { operation?: string }) => {
      if (row.operation) mocks.outbox.mockResolvedValue(row);
      return { onDuplicateKeyUpdate: vi.fn() };
    });
    mocks.insert.mockReturnValue({ values });
    mocks.update.mockReturnValue({ set: () => ({ where: async () => [{ affectedRows: 1 }] }) });
    const tx = {
      insert: mocks.insert, update: mocks.update,
      query: { ledgerOutbox: { findFirst: mocks.outbox } },
    };
    mocks.transaction.mockImplementation((work: (executor: typeof tx) => Promise<unknown>) => work(tx));
  });
  afterEach(() => vi.unstubAllEnvs());

  it.each([["completed", "settle"], ["failed", "release"], ["cancelled", "release"], ["refunded", "release"]])(
    "enqueues %s as %s after polling", async (status, operation) => {
      scenarios([], [{ ...payment, providerRef: "mtb-ref" }]);
      mocks.getStatus.mockResolvedValue({ status });

      expect(await (await run()).json()).toEqual({ submitted: 0, updated: 1 });
      expect(mocks.transaction).toHaveBeenCalledOnce();
      expect(mocks.insert).toHaveBeenCalledWith(ledgerOutbox);
      expect(values).toHaveBeenCalledWith(expect.objectContaining({
        operation, idempotencyKey: `payment:${operation}`,
      }));
    },
  );

  it("releases the hold after a rejected submission", async () => {
    scenarios([payment], []);
    mocks.submit.mockResolvedValue({ providerRef: "", status: "failed" });

    expect(await (await run()).json()).toEqual({ submitted: 1, updated: 0 });
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ operation: "release" }));
  });

  it("leaves local status updates off the ledger", async () => {
    mocks.tenant.mockResolvedValue({ ledgerProvider: "none" });
    scenarios([], [{ ...payment, providerRef: "mtb-ref" }]);
    mocks.getStatus.mockResolvedValue({ status: "completed" });

    expect(await (await run()).json()).toEqual({ submitted: 0, updated: 1 });
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.insert).not.toHaveBeenCalledWith(ledgerOutbox);
  });
});
