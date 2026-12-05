import { NextRequest, NextResponse } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "./route";

const mocks = vi.hoisted(() => ({ process: vi.fn(), auth: vi.fn(), permission: vi.fn() }));
vi.mock("@pangea/ledger", () => ({ processOutbox: mocks.process }));
vi.mock("@/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/auth/permissions", () => ({ requirePermission: mocks.permission }));

const counts = { processed: 2, succeeded: 1, retried: 1, failed: 0 };
const request = (secret?: string) => new NextRequest("https://backoffice.example.test/api/ledger/outbox/process", {
  method: "POST", headers: secret === undefined ? undefined : { "x-cron-secret": secret },
});

describe("ledger outbox trigger", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv("CRON_SECRET", "cron-test");
    mocks.process.mockResolvedValue(counts);
  });
  afterEach(() => vi.unstubAllEnvs());

  it("runs the all-tenant batch with a valid cron secret", async () => {
    const response = await POST(request("cron-test"));
    expect(await response.json()).toEqual(counts);
    expect(mocks.process).toHaveBeenCalledExactlyOnceWith({ limit: 50 });
    expect(mocks.auth).not.toHaveBeenCalled();
  });

  it("requires accounting.manage for a session", async () => {
    const session = { user: { id: "operator", tenantId: "tenant" } };
    mocks.auth.mockResolvedValue(session);
    mocks.permission.mockResolvedValueOnce(NextResponse.json({}, { status: 403 })).mockResolvedValueOnce(null);

    expect((await POST(request())).status).toBe(403);
    expect(mocks.process).not.toHaveBeenCalled();
    expect((await POST(request())).status).toBe(200);
    expect(mocks.permission).toHaveBeenLastCalledWith(session, "accounting.manage");
  });

  it("rejects an empty configured secret for anonymous requests", async () => {
    vi.stubEnv("CRON_SECRET", "");
    expect((await POST(request(""))).status).toBe(401);
    expect(mocks.process).not.toHaveBeenCalled();
  });
});
