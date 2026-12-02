import { describe, expect, it } from "vitest";
import { add, compare, format, parse, sub, validate } from "./decimal";

describe("ledger decimals", () => {
  it("handles signed arithmetic without rounding", () => {
    expect(parse("-0.0001")).toBe(-1n);
    expect(format(-1n)).toBe("-0.0001");
    expect(add("99999999999999.9999", "0.0001")).toBe("100000000000000.0000");
    expect(sub("0.1", "0.2")).toBe("-0.1000");
    expect(compare("1.00", "1")).toBe(0);
    expect(compare("1", "2")).toBe(-1);
    expect(compare("2", "1")).toBe(1);
  });

  it.each(["1.12345", "", ".1", "1.", "NaN", "1e2", " 1", "1\n"])("rejects %j", (value) => {
    expect(validate(value)).toBe(false);
    expect(() => parse(value)).toThrow();
  });
});
