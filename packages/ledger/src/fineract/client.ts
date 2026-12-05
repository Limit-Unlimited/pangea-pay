import { createHash } from "crypto";

/**
 * Fineract stores idempotency keys in a VARCHAR(50) column. Send a fixed-length digest of the
 * caller's key (43 characters) so long keys fit and retries of the same key still match.
 */
export function fineractIdempotencyKey(key: string): string {
  return createHash("sha256").update(key).digest("base64url");
}

export interface FineractClientOptions {
  baseUrl: string;
  username: string;
  password: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxAttempts?: number;
}

export class FineractError extends Error {
  constructor(
    message: string,
    public readonly status: number | null,
    public readonly body: unknown,
    public readonly retryable: boolean,
  ) {
    super(message);
    this.name = "FineractError";
  }
}

type Method = "GET" | "POST";
function httpError(status: number, body: unknown = null): FineractError {
  return new FineractError(`Fineract returned HTTP ${status}`, status, body, status === 425 || status >= 500);
}

const decimalFields = new Set(["accountBalance", "savingsAmountOnHold", "onHoldFunds"]);

export class FineractClient {
  private readonly baseUrl: string;
  private readonly authorization: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxAttempts: number;

  constructor(options: FineractClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    const url = new URL(this.baseUrl);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error("Invalid Fineract base URL");
    }
    this.authorization = `Basic ${Buffer.from(`${options.username}:${options.password}`).toString("base64")}`;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.maxAttempts = options.maxAttempts ?? 4;
    for (const value of [this.timeoutMs, this.maxAttempts]) {
      if (!Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647) {
        throw new Error("Invalid Fineract timeout or attempt limit");
      }
    }
  }

  async request<T = unknown>(
    tenantIdentifier: string,
    method: Method,
    path: string,
    body?: object,
    idempotencyKey?: string,
  ): Promise<T> {
    if (method === "POST" && !idempotencyKey) throw new Error("Fineract writes require an idempotency key");
    if (!path.startsWith("/") || path.startsWith("//")) throw new Error("Invalid Fineract request path");

    const headers = new Headers({
      Authorization: this.authorization,
      "Fineract-Platform-TenantId": tenantIdentifier,
      Accept: "application/json",
      "Content-Type": "application/json",
    });
    if (idempotencyKey) headers.set("Idempotency-Key", fineractIdempotencyKey(idempotencyKey));
    const encoded = body === undefined ? undefined : JSON.stringify(body);

    for (let attempt = 1; ; attempt++) {
      try {
        return await this.send<T>(path, { method, headers, body: encoded, redirect: "error" });
      } catch (error) {
        if (!(error instanceof FineractError) || !error.retryable || attempt >= this.maxAttempts) throw error;
        const delay = Math.min(100 * 2 ** (attempt - 1), 5_000);
        await new Promise((resolve) => setTimeout(resolve, delay * (0.5 + Math.random() / 2)));
      }
    }
  }

  private async send<T>(path: string, init: RequestInit): Promise<T> {
    const controller = new AbortController();
    let failedStatus: number | undefined;
    const transportError = (message: string) => failedStatus === undefined
      ? new FineractError(message, null, null, true)
      : httpError(failedStatus);
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timeout = setTimeout(() => {
        reject(transportError("Fineract request timed out"));
        controller.abort();
      }, this.timeoutMs);
    });
    try {
      const response = this.readResponse<T>(path, { ...init, signal: controller.signal }, (status) => {
        failedStatus = status;
      });
      return await Promise.race([response, deadline]);
    } catch (error) {
      if (error instanceof FineractError) throw error;
      throw transportError("Fineract network request failed");
    } finally {
      clearTimeout(timeout);
    }
  }

  private async readResponse<T>(path: string, init: RequestInit, onFailure: (status: number) => void): Promise<T> {
    const response = await this.fetchImpl(this.baseUrl + path, init);
    if (!response.ok) onFailure(response.status);
    const raw = await response.text();
    let body: unknown = null;
    if (raw) {
      try {
        // Preserve the original amount on runtimes that expose the JSON number token.
        body = JSON.parse(raw, ((key: string, value: unknown, context?: { source: string }) =>
          typeof value === "number" && decimalFields.has(key) && context ? context.source : value) as Parameters<typeof JSON.parse>[1]);
      } catch {
        if (response.ok) throw new FineractError("Invalid Fineract JSON response", response.status, null, false);
        body = raw;
      }
    }
    if (!response.ok) throw httpError(response.status, body);
    return body as T;
  }
}
