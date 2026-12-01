import { describe, expect, it, vi } from "vitest";
import { nextReference } from "./references";

vi.mock("./client", () => ({ db: { execute: vi.fn() } }));

function fakeExecutor(insertId: number) {
  return {
    execute: vi.fn().mockResolvedValue([{ insertId }, []]),
  } satisfies NonNullable<Parameters<typeof nextReference>[2]>;
}

describe("nextReference", () => {
  it("uses the prefix and the default six-digit padding", async () => {
    const executor = fakeExecutor(42);

    expect(await nextReference("PAY", undefined, executor)).toBe("PAY-000042");
    expect(executor.execute).toHaveBeenCalledOnce();
  });

  it("honours a custom padding width", async () => {
    expect(await nextReference("BCR", 4, fakeExecutor(7))).toBe("BCR-0007");
  });

  it("preserves digits beyond the padding width", async () => {
    expect(await nextReference("PAY", 6, fakeExecutor(1234567))).toBe("PAY-1234567");
  });

  it("interprets a negative insert ID as an unsigned 64-bit value", async () => {
    expect(await nextReference("PAY", 6, fakeExecutor(-1))).toBe("PAY-18446744073709551615");
  });
});
