import { afterEach, describe, expect, it, vi } from "vitest";
import { FineractClient, FineractError, fineractIdempotencyKey } from "./client";

const baseUrl = "https://example.invalid/fineract-provider/api/v1";
const mockClient = (fetchImpl: typeof fetch, options: { timeoutMs?: number; maxAttempts?: number } = {}) =>
  new FineractClient({ baseUrl, username: "service", password: "secret", fetchImpl, ...options });

afterEach(() => vi.useRealTimers());

describe("Fineract client", () => {
  it("sends tenant, Basic authentication and idempotency headers and accepts cached results", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response('{"entityId":42}', { headers: { "x-served-from-cache": "true" } }),
    );
    await expect(mockClient(fetchImpl).request("branch", "POST", "/clients", { active: true }, "c:create"))
      .resolves.toEqual({ entityId: 42 });
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe(baseUrl + "/clients");
    expect(init).toMatchObject({ method: "POST", redirect: "error", body: '{"active":true}' });
    const headers = new Headers(init?.headers);
    expect(headers.get("Fineract-Platform-TenantId")).toBe("branch");
    expect(headers.get("Idempotency-Key")).toBe(fineractIdempotencyKey("c:create"));
    expect(headers.get("Authorization")).toBe("Basic " + Buffer.from("service:secret").toString("base64"));
    expect(headers.get("Content-Type")).toBe("application/json");
  });

  it("sends a 43-character key that fits Fineract's 50-character column", () => {
    const long = `${"a".repeat(36)}:settle:withdraw-principal`;
    expect(fineractIdempotencyKey(long)).toHaveLength(43);
    expect(fineractIdempotencyKey(long)).toBe(fineractIdempotencyKey(long));
    expect(fineractIdempotencyKey(long)).not.toBe(fineractIdempotencyKey(`${long}x`));
  });

  it.each([500, 503, 425])("retries HTTP %i with the same write key", async (status) => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("try again", { status }))
      .mockResolvedValueOnce(new Response("{}", { status: 200 }));
    const result = mockClient(fetchImpl).request("tenant", "POST", "/clients", {}, "fixed");
    await vi.runAllTimersAsync();
    await expect(result).resolves.toEqual({});
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls.map(([, init]) => new Headers(init?.headers).get("Idempotency-Key")))
      .toEqual([fineractIdempotencyKey("fixed"), fineractIdempotencyKey("fixed")]);
  });

  it("retries a network error and caps attempts", async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(new TypeError("connection reset"));
    const result = expect(mockClient(fetchImpl, { maxAttempts: 2 }).request("tenant", "GET", "/clients"))
      .rejects.toMatchObject({ status: null, retryable: true });
    await vi.runAllTimersAsync();
    await result;
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it.each([400, 401, 404, 429])("preserves HTTP %i without retrying", async (status) => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response('{"reason":"rejected"}', { status }));
    const request = mockClient(fetchImpl).request("tenant", "GET", "/clients");
    await expect(request).rejects.toBeInstanceOf(FineractError);
    await expect(request).rejects.toMatchObject({ status, body: { reason: "rejected" }, retryable: false });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("aborts a stalled response body and retries", async () => {
    vi.useFakeTimers();
    const stalled = new Response(new ReadableStream());
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(stalled).mockResolvedValueOnce(new Response("{}"));
    const result = mockClient(fetchImpl, { timeoutMs: 20, maxAttempts: 2 }).request("tenant", "GET", "/clients");
    await vi.runAllTimersAsync();
    await expect(result).resolves.toEqual({});
    expect(fetchImpl.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(fetchImpl.mock.calls[1][1]?.signal?.aborted).toBe(false);
  });

  it("does not retry a 400 with a stalled response body", async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(new ReadableStream(), { status: 400 }),
    );
    const result = expect(mockClient(fetchImpl, { timeoutMs: 20 }).request("tenant", "GET", "/clients"))
      .rejects.toMatchObject({ status: 400, retryable: false });
    await vi.runAllTimersAsync();
    await result;
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("preserves a balance that exceeds JavaScript's exact decimal range", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response('{"summary":{"accountBalance":99999999999999.9999}}'),
    );
    await expect(mockClient(fetchImpl).request("tenant", "GET", "/savingsaccounts/1"))
      .resolves.toEqual({ summary: { accountBalance: "99999999999999.9999" } });
  });
});
