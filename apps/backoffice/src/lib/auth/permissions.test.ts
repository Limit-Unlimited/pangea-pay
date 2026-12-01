import type { Session } from "next-auth";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@pangea/db";
import { requireGrantablePermissions, requirePermission } from "./permissions";

vi.mock("@pangea/db", async () => ({
  ...await import("@pangea/db/schema"),
  db: { select: vi.fn(), selectDistinct: vi.fn() },
}));

const session: Session = {
  user: {
    id: "operator",
    tenantId: "tenant",
    email: "operator@example.test",
    firstName: "Test",
    lastName: "Operator",
    status: "active",
    mfaEnabled: true,
    mfaVerified: true,
    mustChangePassword: false,
  },
  expires: "2030-01-01T00:00:00Z",
};

beforeEach(() => {
  const query = {
    from: vi.fn().mockReturnThis(),
    innerJoin: vi.fn().mockReturnThis(),
    where: vi.fn().mockResolvedValue([{ key: "wallets.view" }]),
  };
  vi.mocked(db.selectDistinct).mockReturnValue(query as unknown as ReturnType<typeof db.selectDistinct>);
});

describe("requirePermission", () => {
  it("allows access when one of the listed keys is granted", async () => {
    expect(await requirePermission(session, ["wallets.manage", "wallets.view"])).toBeNull();
  });

  it("returns 403 when no listed key is granted", async () => {
    expect((await requirePermission(session, ["wallets.manage", "users.manage"]))?.status).toBe(403);
  });
});

describe("requireGrantablePermissions", () => {
  it("returns 403 when a requested permission is outside the actor's grants", async () => {
    const query = {
      from: vi.fn().mockReturnThis(),
      where: vi.fn().mockResolvedValue([{ key: "wallets.view" }, { key: "wallets.manage" }]),
    };
    vi.mocked(db.select).mockReturnValue(query as unknown as ReturnType<typeof db.select>);

    expect((await requireGrantablePermissions(session, ["view-id", "manage-id"]))?.status).toBe(403);
  });
});
