import { accounts, balanceChangeRequests, ledgerOutbox, nostroAccounts } from "@pangea/db";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { balanceChangeAmount, balanceUnits, decideBalanceChange, formatBalance } from "./balance-changes";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  transaction: vi.fn(),
  audit: vi.fn(),
}));

vi.mock("@pangea/db", async () => ({
  ...await import("@pangea/db/schema"),
  db: { transaction: mocks.transaction },
}));
vi.mock("@/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/audit/audit.service", () => ({ writeAuditLog: mocks.audit }));
vi.mock("@/lib/auth/permissions", () => ({ requirePermission: vi.fn().mockResolvedValue(null) }));

describe("balance amounts", () => {
  it.each([
    ["12", "120000", "12.0000"],
    ["12.3", "123000", "12.3000"],
    ["0.0001", "1", "0.0001"],
    ["0", "0", "0.0000"],
    ["-0.0012", "-12", "-0.0012"],
    ["-12.3456", "-123456", "-12.3456"],
  ])("round-trips %s through integer balance units", (input, units, formatted) => {
    const balance = balanceUnits(input);
    expect(balance).toBe(BigInt(units));
    expect(formatBalance(balance)).toBe(formatted);
  });

  it("accepts four decimal places and pads shorter amounts", () => {
    expect(balanceChangeAmount.parse(1.2345)).toBe("1.2345");
    expect(balanceChangeAmount.parse(1.2)).toBe("1.2000");
  });

  it.each([1.23456, -1.2345])("rejects %s as a balance change amount", (amount) => {
    expect(balanceChangeAmount.safeParse(amount).success).toBe(false);
  });
});

const pendingRequest = {
  requestedBy: "requester",
  reason: "Approved balance change",
  accountId: "account",
  kind: "adjust",
  direction: "debit",
  amount: "10.0000",
  currency: "GBP",
};

const activeAccount = {
  id: "account",
  status: "active",
  currency: "GBP",
  currentBalance: "20.0000",
  availableBalance: "9.9999",
};

function setupTransaction(request = pendingRequest, affectedRows = 1, fineract = false) {
  const rows = new Map<unknown, unknown[]>([
    [balanceChangeRequests, [request]],
    [accounts, [activeAccount]],
    [nostroAccounts, [{ status: "active", currency: "GBP", bookBalance: fineract ? "50.0000" : "9.9999" }]],
  ]);
  const read = vi.fn((table: unknown) => ({
    where: () => ({
      limit: () => table === balanceChangeRequests
        ? Promise.resolve(rows.get(table))
        : { for: vi.fn().mockResolvedValue(rows.get(table)) },
    }),
  }));
  const set = vi.fn(() => ({ where: vi.fn().mockResolvedValue([{ affectedRows }]) }));
  const outbox = vi.fn();
  const values = vi.fn((row: { operation?: string }) => {
    if (row.operation) outbox.mockResolvedValue(row);
    return { onDuplicateKeyUpdate: vi.fn().mockResolvedValue(undefined) };
  });
  const tx = {
    select: () => ({ from: read }),
    update: vi.fn((_table: unknown) => ({ set })),
    insert: vi.fn((_table: unknown) => ({ values })),
    query: {
      tenants: { findFirst: vi.fn().mockResolvedValue({ ledgerProvider: fineract ? "fineract" : "none" }) },
      ledgerOutbox: { findFirst: outbox },
    },
  };
  mocks.transaction.mockImplementation(async (work: (transaction: typeof tx) => Promise<Response>) => work(tx));
  return { tx, set, read, values };
}

function decide(status: Parameters<typeof decideBalanceChange>[2]) {
  return decideBalanceChange(new Request("https://backoffice.example.test/api/balance-changes/request", {
    method: "POST",
    body: "{}",
  }), "request", status);
}

describe("decideBalanceChange", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.auth.mockResolvedValue({ user: { id: "reviewer", tenantId: "tenant" } });
  });

  it.each(["approved", "rejected"] as const)("denies %s by the requester", async (status) => {
    const { tx } = setupTransaction();
    mocks.auth.mockResolvedValue({ user: { id: "requester", tenantId: "tenant" } });

    expect((await decide(status)).status).toBe(403);
    expect(tx.update).not.toHaveBeenCalled();
  });

  it("denies cancellation by another operator", async () => {
    const { tx } = setupTransaction();

    expect((await decide("cancelled")).status).toBe(403);
    expect(tx.update).not.toHaveBeenCalled();
  });

  it("allows the requester to cancel", async () => {
    const { set } = setupTransaction();
    mocks.auth.mockResolvedValue({ user: { id: "requester", tenantId: "tenant" } });

    expect((await decide("cancelled")).status).toBe(200);
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ status: "cancelled" }));
  });

  it("returns 409 when the decision claim affects zero rows", async () => {
    const { tx, read } = setupTransaction(pendingRequest, 0);

    expect((await decide("approved")).status).toBe(409);
    expect(read.mock.calls).toEqual([[balanceChangeRequests]]);
    expect(tx.update.mock.calls).toEqual([[balanceChangeRequests]]);
  });

  it("returns 422 without updating the account when the debit exceeds available balance", async () => {
    const { tx } = setupTransaction();

    const response = await decide("approved");
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({ error: "Debit amount exceeds available balance." });
    expect(tx.update.mock.calls).toEqual([[balanceChangeRequests]]);
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("returns 422 without writing balances or entries when nostro funds are insufficient", async () => {
    const request = {
      ...pendingRequest,
      kind: "fund",
      direction: "credit",
      nostroAccountId: "nostro",
      valueDate: "2026-12-01",
    };
    const { tx } = setupTransaction(request);

    const response = await decide("approved");
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({ error: "Insufficient nostro book balance." });
    expect(tx.update.mock.calls).toEqual([[balanceChangeRequests]]);
    expect(tx.insert).not.toHaveBeenCalled();
  });

  it.each(["fund", "adjust"])("enqueues an approved %s for a Fineract tenant", async (kind) => {
    const request = {
      ...pendingRequest, kind,
      ...(kind === "fund" ? { direction: "credit", nostroAccountId: "nostro", valueDate: "2026-12-01" } : {}),
    };
    const { tx, values } = setupTransaction(request, 1, true);

    expect((await decide("approved")).status).toBe(200);
    expect(tx.insert).toHaveBeenCalledWith(ledgerOutbox);
    expect(tx.update).not.toHaveBeenCalledWith(accounts);
    expect(values).toHaveBeenCalledWith({
      tenantId: "tenant", operation: kind, idempotencyKey: `request:${kind}`,
      payload: {
        tenantId: "tenant", accountId: "account", operationId: "request",
        amount: { amount: "10.0000", currency: "GBP" }, note: "Approved balance change",
        ...(kind === "adjust" ? { direction: "debit" } : {}),
      },
    });
    if (kind === "fund") expect(tx.update).toHaveBeenCalledWith(nostroAccounts);
  });

});
