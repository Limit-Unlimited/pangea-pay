import { sql } from "drizzle-orm";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FineractError } from "./fineract/client";
import { getLedgerForTenant } from "./provider";
import { enqueue, processOutbox } from "./outbox";
import type { Ledger } from "./types";

const mocks = vi.hoisted(() => ({
  select: vi.fn(), from: vi.fn(), selectWhere: vi.fn(), orderBy: vi.fn(), limit: vi.fn(),
  update: vi.fn(), set: vi.fn(), updateWhere: vi.fn(),
  insert: vi.fn(), values: vi.fn(), upsert: vi.fn(), findFirst: vi.fn(),
}));

vi.mock("@pangea/db", async () => ({
  ...await import("../../db/src/schema/index"),
  db: { select: mocks.select, update: mocks.update, query: { ledgerOutbox: { findFirst: mocks.findFirst } } },
}));

vi.mock("./provider", () => ({ getLedgerForTenant: vi.fn() }));

const ledger = {
  openWallet: vi.fn<Ledger["openWallet"]>(),
  reserve: vi.fn<Ledger["reserve"]>(),
  settle: vi.fn<Ledger["settle"]>(),
  release: vi.fn<Ledger["release"]>(),
  fund: vi.fn<Ledger["fund"]>(),
  adjust: vi.fn<Ledger["adjust"]>(),
  transfer: vi.fn<Ledger["transfer"]>(),
  balance: vi.fn<Ledger["balance"]>(),
} satisfies Ledger;
const now = new Date("2026-12-02T10:00:00Z");
const payload = { tenantId: "a", transactionId: "txn", accountId: "wallet",
  amount: { amount: "1", currency: "GBP" }, reason: "Payout" };
const row = { id: "row", tenantId: "a", operation: "reserve", payload, status: "pending", attempts: 0 };
const run = () => processOutbox({ ledger, limit: 5, now });
const dialect = new MySqlDialect();

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  mocks.select.mockImplementation((fields?: unknown) => fields
    ? { from: () => ({ where: (predicate: unknown) => sql`select 1 where ${predicate}` }) }
    : { from: mocks.from });
  mocks.from.mockReturnValue({ where: mocks.selectWhere });
  mocks.selectWhere.mockReturnValue({ orderBy: mocks.orderBy });
  mocks.orderBy.mockReturnValue({ limit: mocks.limit });
  mocks.limit.mockResolvedValue([row]);
  mocks.update.mockReturnValue({ set: mocks.set });
  mocks.set.mockReturnValue({ where: mocks.updateWhere });
  mocks.updateWhere.mockResolvedValue([{ affectedRows: 1 }]);
  mocks.insert.mockReturnValue({ values: mocks.values });
  mocks.values.mockReturnValue({ onDuplicateKeyUpdate: mocks.upsert });
  mocks.findFirst.mockResolvedValue(row);
  ledger.reserve.mockResolvedValue({ holdId: "9" });
  ledger.balance.mockResolvedValue({ current: "5.0000", available: "4.0000", onHold: "1.0000" });
});

afterEach(() => vi.useRealTimers());

describe("ledger outbox", () => {
  const executor = {
    insert: mocks.insert,
    query: { ledgerOutbox: { findFirst: mocks.findFirst } },
  } as unknown as NonNullable<Parameters<typeof enqueue>[3]>;

  it("enqueues through the caller's transaction executor", async () => {
    await enqueue("reserve", payload, "txn:reserve", executor);
    expect(mocks.values).toHaveBeenCalledExactlyOnceWith({
      tenantId: "a", operation: "reserve", payload, idempotencyKey: "txn:reserve",
    });
    expect(mocks.upsert).toHaveBeenCalledOnce();
  });

  it("rejects reuse of a key for a different payload", async () => {
    await expect(enqueue("reserve", { ...payload, reason: "Different" }, "txn:reserve", executor))
      .rejects.toThrow("different operation");
  });

  it("claims due rows, dispatches, and stores the result", async () => {
    expect(await run()).toEqual({ processed: 1, succeeded: 1, failed: 0, retried: 0 });
    expect(mocks.limit).toHaveBeenCalledExactlyOnceWith(5);
    expect(mocks.set.mock.calls).toEqual([
      [{ status: "processing", attempts: 1, updatedAt: now }],
      [{ status: "done", result: '{"holdId":"9"}', lastError: null }],
      [{ currentBalance: "5.0000", availableBalance: "4.0000", reservedBalance: "1.0000" }],
    ]);
    const selected = dialect.sqlToQuery(mocks.selectWhere.mock.calls[0][0]);
    expect(selected.params).toEqual(["pending", "2026-12-02 10:00:00.000", "processing", "2026-12-02 09:50:00.000", "transfer", "pending", "processing"]);
    const claim = dialect.sqlToQuery(mocks.updateWhere.mock.calls[0][0]);
    expect(claim.params).toEqual(["row", 0, "pending", "2026-12-02 10:00:00.000"]);
    expect(ledger.reserve).toHaveBeenCalledExactlyOnceWith(payload);
  });

  it("resolves each queued operation against its own tenant ledger", async () => {
    const otherLedger = { ...ledger, reserve: vi.fn().mockResolvedValue({ holdId: "10" }) };
    mocks.limit.mockResolvedValue([row, { ...row, id: "row-b", tenantId: "b", payload: { ...payload, tenantId: "b" } }]);
    vi.mocked(getLedgerForTenant).mockResolvedValueOnce(ledger).mockResolvedValueOnce(otherLedger);

    await expect(processOutbox({ now })).resolves.toEqual({ processed: 2, succeeded: 2, failed: 0, retried: 0 });
    expect(getLedgerForTenant).toHaveBeenNthCalledWith(1, "a");
    expect(getLedgerForTenant).toHaveBeenNthCalledWith(2, "b");
    expect(ledger.reserve).toHaveBeenCalledWith(payload);
    expect(otherLedger.reserve).toHaveBeenCalledWith({ ...payload, tenantId: "b" });
  });

  it("does not transfer after a failed hold release", async () => {
    mocks.limit.mockResolvedValue([{ ...row, operation: "transfer", payload: {
      tenantId: "a", transactionId: "txn", fromAccountId: "wallet", toAccountId: "destination", amount: payload.amount,
    } }]);
    mocks.findFirst.mockResolvedValue({ status: "failed" });
    await expect(run()).resolves.toEqual({ processed: 1, succeeded: 0, failed: 1, retried: 0 });
    expect(ledger.transfer).not.toHaveBeenCalled();
  });

  it("skips a row claimed by another worker", async () => {
    mocks.updateWhere.mockResolvedValueOnce([{ affectedRows: 0 }]);
    await run();
    expect(ledger.reserve).not.toHaveBeenCalled();
    expect(mocks.set).toHaveBeenCalledOnce();
  });

  it("reclaims expired processing rows and fences completion by attempt", async () => {
    mocks.limit.mockResolvedValue([{ ...row, status: "processing", attempts: 2 }]);
    await run();
    const claim = dialect.sqlToQuery(mocks.updateWhere.mock.calls[0][0]);
    expect(claim.params).toEqual(["row", 2, "processing", "2026-12-02 09:50:00.000"]);
    const finish = dialect.sqlToQuery(mocks.updateWhere.mock.calls[1][0]);
    expect(finish.params).toEqual(["row", "processing", 3]);
    expect(ledger.reserve).toHaveBeenCalledOnce();
  });

  it("reschedules retryable failures with exponential backoff", async () => {
    mocks.limit.mockResolvedValue([{ ...row, attempts: 2 }]);
    ledger.reserve.mockRejectedValue(new FineractError("Fineract returned HTTP 425", 425, {}, true));
    await run();
    expect(mocks.set).toHaveBeenLastCalledWith({
      status: "pending", nextAttemptAt: new Date(now.getTime() + 4_000), lastError: "Fineract returned HTTP 425",
    });
  });

  it.each([[0, false], [9, true]])("fails permanently after %i prior attempts with retryability %s",
    async (attempts, retryable) => {
      mocks.limit.mockResolvedValue([{ ...row, attempts }]);
      ledger.reserve.mockRejectedValue(new FineractError("Fineract rejected the request", 400, {}, retryable));
      await run();
      expect(mocks.set).toHaveBeenNthCalledWith(1, { status: "processing", attempts: attempts + 1, updatedAt: now });
      expect(mocks.set).toHaveBeenNthCalledWith(2, { status: "failed", lastError: "Fineract rejected the request" });
    },
  );

  it("fails an expired final attempt without dispatching again", async () => {
    mocks.limit.mockResolvedValue([{ ...row, status: "processing", attempts: 10 }]);
    await run();
    expect(mocks.set).toHaveBeenCalledExactlyOnceWith({ status: "failed", lastError: "Final ledger outbox attempt expired" });
    expect(ledger.reserve).not.toHaveBeenCalled();
  });
});
