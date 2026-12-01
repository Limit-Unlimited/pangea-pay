import { idempotencyKeys } from "@pangea/db";
import { eq } from "drizzle-orm";
import { NextRequest, NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { withIdempotency } from "./idempotency";

const mocks = vi.hoisted(() => ({
  insert: vi.fn(),
  insertValues: vi.fn(),
  select: vi.fn(),
  existing: vi.fn(),
  update: vi.fn(),
  updateSet: vi.fn(),
  updateWhere: vi.fn(),
  delete: vi.fn(),
  deleteWhere: vi.fn(),
}));

vi.mock("@pangea/db", async () => ({
  ...await import("@pangea/db/schema"),
  db: { insert: mocks.insert, select: mocks.select, update: mocks.update, delete: mocks.delete },
}));

const endpoint = "/v1/payments";
const key = "payment-1";
const context = { consumerId: "consumer", tenantId: "tenant" };
const body = { amount: 10, currency: "GBP" };
const payment = { reference: "PAY-000001" };

function request(idempotencyKey?: string) {
  return new NextRequest(new URL(endpoint, "https://rail.example.test"), {
    method: "POST",
    headers: idempotencyKey ? { "Idempotency-Key": idempotencyKey } : undefined,
  });
}

function duplicateClaim(responseStatus: number | null, responseBody: string | null) {
  const duplicate = Object.assign(new Error("Duplicate entry"), { code: "ER_DUP_ENTRY" });
  mocks.insertValues.mockRejectedValueOnce(new Error("Insert failed", { cause: duplicate }));
  mocks.existing.mockImplementationOnce(async () => {
    const [originalClaim] = mocks.insertValues.mock.calls[0];
    return [{ requestHash: originalClaim.requestHash, responseStatus, responseBody }];
  });
}

function insertedClaimScope() {
  const [claim] = mocks.insertValues.mock.calls[0];
  return eq(idempotencyKeys.id, claim.id);
}

describe("withIdempotency", () => {
  const handler = vi.fn<() => Promise<NextResponse>>();

  beforeEach(() => {
    vi.resetAllMocks();
    handler.mockImplementation(async () => NextResponse.json(payment, { status: 201 }));
    mocks.insert.mockReturnValue({ values: mocks.insertValues });
    mocks.insertValues.mockResolvedValue(undefined);
    mocks.select.mockReturnValue({ from: () => ({ where: () => ({ limit: mocks.existing }) }) });
    mocks.update.mockReturnValue({ set: mocks.updateSet });
    mocks.updateSet.mockReturnValue({ where: mocks.updateWhere });
    mocks.delete.mockReturnValue({ where: mocks.deleteWhere });
  });

  it("runs the handler without accessing the database when the key is missing", async () => {
    const response = await withIdempotency(request(), context, endpoint, body, handler);

    expect(response.status).toBe(201);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(mocks.insert).not.toHaveBeenCalled();
    expect(mocks.select).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.delete).not.toHaveBeenCalled();
  });

  it("claims the key before running the handler and stores the response", async () => {
    const response = await withIdempotency(request(key), context, endpoint, body, handler);

    expect(mocks.insert).toHaveBeenCalledWith(idempotencyKeys);
    expect(mocks.insertValues).toHaveBeenCalledWith(expect.objectContaining({
      ...context,
      endpoint,
      idempotencyKey: key,
      requestHash: expect.stringMatching(/^[0-9a-f]{64}$/),
    }));
    expect(mocks.insertValues.mock.invocationCallOrder[0]).toBeLessThan(handler.mock.invocationCallOrder[0]);
    expect(mocks.update).toHaveBeenCalledWith(idempotencyKeys);
    expect(mocks.updateSet).toHaveBeenCalledWith({
      responseStatus: 201,
      responseBody: JSON.stringify(payment),
    });
    expect(mocks.updateWhere).toHaveBeenCalledExactlyOnceWith(insertedClaimScope());
    expect(await response.json()).toEqual(payment);
  });

  it("replays the stored response for a duplicate with the same hash", async () => {
    await withIdempotency(request(key), context, endpoint, body, handler);
    duplicateClaim(201, JSON.stringify(payment));

    const replay = await withIdempotency(request(key), context, endpoint, body, handler);

    expect(replay.status).toBe(201);
    expect(replay.headers.get("X-Idempotent-Replayed")).toBe("true");
    expect(replay.headers.get("Idempotency-Key")).toBe(key);
    expect(await replay.json()).toEqual(payment);
    expect(handler).toHaveBeenCalledOnce();
  });

  it("returns 422 when the key is reused with a different body", async () => {
    await withIdempotency(request(key), context, endpoint, body, handler);
    duplicateClaim(201, JSON.stringify(payment));

    const response = await withIdempotency(request(key), context, endpoint, { ...body, amount: 11 }, handler);

    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ code: "idempotency_key_reused" });
    expect(handler).toHaveBeenCalledOnce();
  });

  it("returns 409 when a matching claim has no response yet", async () => {
    await withIdempotency(request(key), context, endpoint, body, handler);
    duplicateClaim(null, null);

    const response = await withIdempotency(request(key), context, endpoint, body, handler);

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "request_in_progress" });
    expect(handler).toHaveBeenCalledOnce();
  });

  it("deletes the claim and propagates a handler error", async () => {
    const error = new Error("Handler failed");
    handler.mockRejectedValueOnce(error);

    await expect(withIdempotency(request(key), context, endpoint, body, handler)).rejects.toBe(error);

    expect(mocks.delete).toHaveBeenCalledExactlyOnceWith(idempotencyKeys);
    expect(mocks.deleteWhere).toHaveBeenCalledExactlyOnceWith(insertedClaimScope());
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it("deletes the claim and returns the handler's 5xx response", async () => {
    const failure = NextResponse.json({ error: "Unavailable" }, { status: 503 });
    handler.mockResolvedValueOnce(failure);

    expect(await withIdempotency(request(key), context, endpoint, body, handler)).toBe(failure);

    expect(mocks.delete).toHaveBeenCalledExactlyOnceWith(idempotencyKeys);
    expect(mocks.deleteWhere).toHaveBeenCalledExactlyOnceWith(insertedClaimScope());
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it("replays when top-level and nested object keys are reordered", async () => {
    const original = { ...body, items: [{ reference: "item", quantity: 2 }] };
    const reordered = { items: [{ quantity: 2, reference: "item" }], currency: "GBP", amount: 10 };
    await withIdempotency(request(key), context, endpoint, original, handler);
    duplicateClaim(201, JSON.stringify(payment));

    const replay = await withIdempotency(request(key), context, endpoint, reordered, handler);

    expect(replay.status).toBe(201);
    expect(replay.headers.get("X-Idempotent-Replayed")).toBe("true");
    expect(handler).toHaveBeenCalledOnce();
  });
});
