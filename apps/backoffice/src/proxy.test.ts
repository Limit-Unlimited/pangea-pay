import { NextRequest } from "next/server";
import type { NextAuthRequest } from "next-auth";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import proxy from "./proxy";

vi.mock("next-auth", () => ({
  default: () => ({ auth: (callback: unknown) => callback }),
}));

const user = {
  id: "operator",
  tenantId: "tenant",
  email: "operator@example.test",
  firstName: "Test",
  lastName: "Operator",
  status: "active",
  mfaEnabled: false,
  mfaVerified: false,
  mustChangePassword: false,
};

async function access(path: string, flags: Partial<typeof user> = {}) {
  const request = Object.assign(new NextRequest(new URL(path, "https://backoffice.example.test")), {
    auth: { user: { ...user, ...flags }, expires: "2030-01-01T00:00:00Z" },
  }) satisfies NextAuthRequest;
  const run = proxy as unknown as (request: NextAuthRequest) => Response;
  return run(request);
}

function expectRedirect(response: Response, path: string) {
  expect(response.status).toBe(307);
  expect(response.headers.get("location")).toBe(new URL(path, "https://backoffice.example.test").href);
}

function expectAllowed(response: Response) {
  expect(response.headers.get("x-middleware-next")).toBe("1");
}

describe("Backoffice proxy access", () => {
  beforeEach(() => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("BACKOFFICE_MFA_OPTIONAL", undefined);
  });

  afterEach(() => vi.unstubAllEnvs());

  it("allows only a correctly authenticated ledger cron POST without a session", () => {
    vi.stubEnv("CRON_SECRET", "cron-test");
    const run = proxy as unknown as (request: NextAuthRequest) => Response;
    const call = (method: string, secret: string) => run(Object.assign(new NextRequest(
      "https://backoffice.example.test/api/ledger/outbox/process",
      { method, headers: { "x-cron-secret": secret } },
    ), { auth: null }) satisfies NextAuthRequest);

    expectAllowed(call("POST", "cron-test"));
    expectRedirect(call("POST", "incorrect"), "/login");
    expectRedirect(call("GET", "cron-test"), "/login");
  });

  it("redirects a page to MFA setup when MFA is disabled", async () => {
    expectRedirect(await access("/dashboard"), "/setup-mfa");
  });

  it("returns 403 for an API request when MFA is disabled", async () => {
    const response = await access("/api/accounts");
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: "Set up two-factor authentication before continuing.",
    });
  });

  it.each(["/setup-mfa", "/api/auth", "/api/auth/session", "/api/auth/setup-mfa"])(
    "allows %s during MFA setup",
    async (path) => expectAllowed(await access(path)),
  );

  it.each([
    ["development", "true", true],
    ["development", "false", false],
    ["development", undefined, false],
    ["production", "true", false],
    ["test", "true", false],
  ] as const)("applies the MFA escape hatch in %s with flag %s", async (env, flag, allowed) => {
    vi.stubEnv("NODE_ENV", env);
    vi.stubEnv("BACKOFFICE_MFA_OPTIONAL", flag);

    const response = await access("/dashboard");
    if (allowed) expectAllowed(response);
    else expectRedirect(response, "/setup-mfa");
  });

  it("still requires verification for enrolled users with the escape hatch enabled", async () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("BACKOFFICE_MFA_OPTIONAL", "true");

    expectRedirect(await access("/dashboard", { mfaEnabled: true }), "/verify-mfa");
  });

  it("requires a password change after MFA verification", async () => {
    const flags = { mfaEnabled: true, mfaVerified: true, mustChangePassword: true };
    expectRedirect(await access("/dashboard", flags), "/change-password");

    const response = await access("/api/accounts", flags);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "Change your password before continuing." });
  });

  it.each(["/change-password", "/api/auth/change-password"])(
    "allows %s when a password change is required, including before MFA setup",
    async (path) => {
      expectAllowed(await access(path, { mustChangePassword: true }));
      expectAllowed(await access(path, { mfaEnabled: true, mfaVerified: true, mustChangePassword: true }));
    },
  );

  it("requires MFA setup on other pages when a password change is also required", async () => {
    expectRedirect(await access("/dashboard", { mustChangePassword: true }), "/setup-mfa");
  });
});
