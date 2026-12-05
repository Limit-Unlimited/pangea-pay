import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { accounts, beneficiaries, customers, fxQuotes, ledgerOutbox, transactions, transactionStatusHistory, webUsers } from "@pangea/db";
import { FineractError } from "@pangea/ledger";
import type { SQL } from "drizzle-orm";
import { MySqlDialect } from "drizzle-orm/mysql-core";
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

vi.mock("../../../../../../../packages/ledger/src/provider", async (importOriginal) => ({
  ...await importOriginal<typeof import("@pangea/ledger")>(),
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
vi.mock("@/lib/auth", () => ({ requireAuth: vi.fn().mockResolvedValue({ tenantId: "tenant" }) }));
vi.mock("@/lib/idempotency", () => ({
  withIdempotency: (_req: unknown, _ctx: unknown, _endpoint: unknown, _body: unknown, create: () => Promise<Response>) => create(),
}));
vi.mock("@/lib/webhook", () => ({ queueWebhookForAll: vi.fn().mockResolvedValue(undefined) }));

const fromAccountId = "6aade881-67cc-47d0-9d72-88b121bc888a";
const beneficiaryId = "2654815e-1154-4160-98c3-1c4583af5e7d";
const account = { id: fromAccountId, tenantId: "tenant", currency: "GBP", status: "active", availableBalance: "100" };
const beneficiary = { id: beneficiaryId, tenantId: "tenant", status: "active", currency: "GBP" };
const quote = {
  id: "adeb8c44-3fba-4c53-8c47-88e849085517",
  status: "pending",
  sendAmount: "50.0000",
  baseCurrency: "GBP",
  quoteCurrency: "GBP",
  receiveAmount: "49.2500",
  rate: "1.0000",
  fee: "0.7500",
};
const request = (quoteId?: string) => new NextRequest("http://localhost/api/payments", {
  method: "POST",
  body: JSON.stringify({ fromAccountId, beneficiaryId, customerRef: "CUST-1", sendAmount: 50, sendCurrency: "GBP", quoteId }),
});

const dialect = new MySqlDialect();
const quoteLookup = vi.fn<(condition: SQL) => { limit: typeof quoteLimit }>();
const quoteLimit = vi.fn<() => Promise<(typeof quote)[]>>();
const values = vi.fn();
const set = vi.fn();
const updateWhere = vi.fn<(condition: SQL) => Promise<{ affectedRows: number }[]>>();
const tx = {
  select: () => ({ from: mocks.read }),
  insert: mocks.insert,
  update: mocks.update,
  query: { ledgerOutbox: { findFirst: mocks.outboxRow } },
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.tenant.mockResolvedValue({ ledgerProvider: "none" });
  mocks.screening.mockResolvedValue({ clear: true, holdReason: null });
  mocks.getLedger.mockResolvedValue({ reserve: mocks.reserve, balance: mocks.balance, transfer: mocks.transfer });
  mocks.reserve.mockResolvedValue({ holdId: "10" });
  mocks.transfer.mockResolvedValue(undefined);
  mocks.balance.mockResolvedValue({ current: "100", available: "49.25", onHold: "50.75" });
  quoteLimit.mockResolvedValue([]);
  quoteLookup.mockReturnValue({ limit: quoteLimit });
  mocks.read.mockImplementation((table: unknown) => {
    if (table === fxQuotes) return { where: quoteLookup };
    const row = table === accounts ? account
      : table === beneficiaries ? beneficiary
      : table === transactions ? { id: "transaction" }
      : table === customers ? { id: "customer", onboardingStatus: "approved" }
      : table === webUsers ? { id: "user", tenantId: "tenant" } : undefined;
    const limit = vi.fn().mockResolvedValue(row ? [row] : []);
    return { where: () => ({ limit, orderBy: () => ({ limit }) }) };
  });
  mocks.transaction.mockImplementation((callback: (executor: typeof tx) => Promise<unknown>) => callback(tx));
  const onDuplicateKeyUpdate = vi.fn().mockResolvedValue(undefined);
  values.mockImplementation((row: { operation?: string }) => {
    if (row.operation) mocks.outboxRow.mockResolvedValue(row);
    return { onDuplicateKeyUpdate };
  });
  mocks.insert.mockReturnValue({ values });
  updateWhere.mockResolvedValue([{ affectedRows: 1 }]);
  set.mockReturnValue({ where: updateWhere });
  mocks.update.mockReturnValue({ set });
});

describe("quoted payments", () => {
  it("claims a matching pending quote and creates the payment", async () => {
    quoteLimit.mockResolvedValue([quote]);

    const response = await POST(request(quote.id));

    expect(response.status).toBe(201);
    expect(mocks.update).toHaveBeenCalledExactlyOnceWith(fxQuotes);
    expect(set).toHaveBeenCalledExactlyOnceWith({ status: "used" });
    expect(updateWhere).toHaveBeenCalledTimes(1);
    const claim = dialect.sqlToQuery(updateWhere.mock.calls[0][0]);
    expect(claim.sql).toBe("(`fx_quotes`.`id` = ? and `fx_quotes`.`status` in (?, ?) and `fx_quotes`.`expires_at` > NOW())");
    expect(claim.params).toEqual([quote.id, "pending", "accepted"]);
    expect(mocks.insert).toHaveBeenCalledWith(transactions);
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ fxQuoteId: quote.id }));
  });

  it("returns 422 and skips the payment insert when the quote claim affects zero rows", async () => {
    quoteLimit.mockResolvedValue([quote]);
    updateWhere.mockResolvedValueOnce([{ affectedRows: 0 }]);

    const response = await POST(request(quote.id));

    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({ error: "This quote has already been used or has expired." });
    expect(updateWhere).toHaveBeenCalledTimes(1);
    expect(mocks.insert).not.toHaveBeenCalledWith(transactions);
  });

  it.each([
    { sendAmount: "51.0000" },
    { baseCurrency: "EUR" },
    { quoteCurrency: "EUR" },
  ])("rejects a quote with mismatched fields %o before claiming it", async (mismatch) => {
    quoteLimit.mockResolvedValue([{ ...quote, ...mismatch }]);

    const response = await POST(request(quote.id));

    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({ error: "The quote amount and currencies must match the payment." });
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it("returns 404 when the quote is missing for the customer", async () => {
    const response = await POST(request(quote.id));

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Quote not found" });
    expect(quoteLookup).toHaveBeenCalledTimes(1);
    const lookup = dialect.sqlToQuery(quoteLookup.mock.calls[0][0]);
    expect(lookup.sql).toBe("(`fx_quotes`.`id` = ? and `fx_quotes`.`customer_id` = ?)");
    expect(lookup.params).toEqual([quote.id, "customer"]);
    expect(mocks.update).not.toHaveBeenCalled();
  });
});

describe("payment ledger routing", () => {
  it("keeps local payments off the ledger", async () => {
    expect((await POST(request())).status).toBe(201);
    expect(mocks.getLedger).not.toHaveBeenCalled();
    expect(mocks.insert).not.toHaveBeenCalledWith(ledgerOutbox);
  });

  it.each([true, false])("reserves the fee-inclusive send amount even when screening clearance is %s", async (clear) => {
    mocks.tenant.mockResolvedValue({ ledgerProvider: "fineract" });
    mocks.screening.mockResolvedValue({ clear, holdReason: clear ? null : "Screening required" });

    expect((await POST(request())).status).toBe(201);
    expect(mocks.reserve).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      tenantId: "tenant", accountId: fromAccountId,
      amount: { amount: "50.0000", currency: "GBP" }, reason: "Payment TXN-000001",
    }));
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ status: clear ? "pending" : "on_hold" }));
    expect(set).toHaveBeenCalledWith({ currentBalance: "100", availableBalance: "49.25", reservedBalance: "50.75" });
  });

  it.each([[422, 400, false, "Insufficient available balance"], [503, 503, true, "Ledger unavailable"]] as const)(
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
