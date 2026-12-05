import { beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { accounts, apiConsumers, auditLogs, customers } from "@pangea/db";
import { POST } from "./route";

const mocks = vi.hoisted(() => ({
  select: vi.fn(),
  token: vi.fn(),
  transaction: vi.fn(),
  insert: vi.fn(),
  values: vi.fn(),
  usesFineract: vi.fn(),
  walletCurrencies: vi.fn(() => ["GBP", "EUR"]),
  enqueue: vi.fn(),
  screen: vi.fn(),
  idempotency: vi.fn((_req, _ctx, _endpoint, _body, create: () => Promise<Response>) => create()),
}));

vi.mock("@pangea/db", async () => ({
  ...await import("@pangea/db/schema"),
  db: { select: mocks.select, transaction: mocks.transaction },
  nextReference: vi.fn(async (prefix: string) => `${prefix}-000001`),
}));
vi.mock("@pangea/ledger", () => ({
  usesFineract: mocks.usesFineract, enqueue: mocks.enqueue, fineractWalletCurrencies: mocks.walletCurrencies,
}));
vi.mock("@pangea/sanctions", () => ({ screenAutomatically: mocks.screen }));
vi.mock("@/lib/idempotency", () => ({ withIdempotency: mocks.idempotency }));

const tx = { insert: mocks.insert };
const individual = { type: "individual", firstName: "Ada", lastName: "Lovelace", nationality: "GB", countryOfResidence: "GB" };
const request = (body: unknown) => new NextRequest("http://localhost/api/v1/customers", {
  method: "POST",
  headers: { authorization: "Bearer token", "idempotency-key": "create-customer" },
  body: JSON.stringify(body),
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.token.mockResolvedValue([{
    consumerId: "consumer", tenantId: "tenant", scopes: "customers:write", consumerStatus: "active",
  }]);
  const tokenQuery = { where: () => ({ limit: mocks.token }) };
  mocks.select.mockReturnValue({ from: (table: unknown) => table === apiConsumers
    ? { where: () => ({ limit: async () => [{ rateLimitPerMin: 1000 }] }) }
    : { leftJoin: () => tokenQuery },
  });
  mocks.transaction.mockImplementation((write: (executor: typeof tx) => Promise<void>) => write(tx));
  mocks.insert.mockImplementation((table: unknown) => ({
    values: (row: unknown) => mocks.values(table, row),
  }));
  mocks.screen.mockResolvedValue(null);
});

it.each([false, true])("creates a pending wallet with Fineract enabled: %s", async (fineract) => {
  mocks.usesFineract.mockResolvedValue(fineract);
  const body = fineract
    ? { type: "business", legalEntityName: "Example Ltd", registrationNumber: "123", incorporationCountry: "GB", currency: "eur" }
    : { ...individual, dateOfBirth: "1990-01-01", externalRef: "partner-1" };
  const req = request(body);
  const response = await POST(req);
  expect(response.status).toBe(201);
  const { data } = await response.json();
  const currency = fineract ? "EUR" : "GBP";
  expect(data).toEqual({
    id: expect.any(String), customerRef: "CUST-000001", onboardingStatus: "pending",
    account: { id: expect.any(String), accountNumber: "ACC-000001", currency, status: "pending" },
  });
  expect(mocks.idempotency).toHaveBeenCalledExactlyOnceWith(
    req, expect.objectContaining({ tenantId: "tenant" }), "POST /v1/customers", body, expect.any(Function),
  );
  expect(mocks.values).toHaveBeenCalledWith(customers, expect.objectContaining({
    id: data.id, tenantId: "tenant", onboardingStatus: "pending", type: body.type,
  }));
  expect(mocks.values).toHaveBeenCalledWith(accounts, expect.objectContaining({
    id: data.account.id, tenantId: "tenant", customerId: data.id, accountType: "wallet", currency, status: "pending",
  }));
  expect(mocks.values).toHaveBeenCalledWith(auditLogs, expect.objectContaining({
    tenantId: "tenant", action: "customer.created", resourceId: data.id,
    newValue: expect.objectContaining({ externalRef: fineract ? null : "partner-1" }),
  }));
  expect(mocks.screen).toHaveBeenCalledExactlyOnceWith({ customerId: data.id }, "tenant", "customer_created");
  if (fineract) {
    expect(mocks.enqueue).toHaveBeenCalledExactlyOnceWith("openWallet", {
      tenantId: "tenant", accountId: data.account.id, customerId: data.id, customerName: "Example Ltd", currency,
    }, `${data.account.id}:open`, tx);
  } else {
    expect(mocks.enqueue).not.toHaveBeenCalled();
  }
});

it.each([
  { ...individual, lastName: "" },
  { ...individual, dateOfBirth: "2025-02-29" },
  { ...individual, currency: "123" },
  { ...individual, externalRef: "a".repeat(101) },
])("rejects invalid customer input", async (body) => {
  const response = await POST(request(body));
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ error: expect.any(String) });
  expect(mocks.transaction).not.toHaveBeenCalled();
});

it("refuses a wallet currency with no Fineract product before writing anything", async () => {
  mocks.usesFineract.mockResolvedValue(true);
  const response = await POST(request({ ...individual, currency: "JPY" }));
  expect(response.status).toBe(422);
  expect(await response.json()).toEqual({ error: "Wallets in JPY are not available" });
  expect(mocks.transaction).not.toHaveBeenCalled();
});

it("rejects a consumer without the write scope before processing the request", async () => {
  mocks.token.mockResolvedValue([{
    consumerId: "consumer", tenantId: "tenant", scopes: "customers:read", consumerStatus: "active",
  }]);
  const response = await POST(request(individual));
  expect(response.status).toBe(403);
  expect(await response.json()).toEqual({ error: "Insufficient scope" });
  expect(mocks.idempotency).not.toHaveBeenCalled();
  expect(mocks.transaction).not.toHaveBeenCalled();
});
