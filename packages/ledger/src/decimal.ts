const scale = 10_000n;
const decimal = /^-?\d+(?:\.\d{1,4})?$(?![\s\S])/;

export function validate(value: string): boolean {
  return typeof value === "string" && decimal.test(value);
}

export function parse(value: string): bigint {
  if (!validate(value)) throw new Error("Expected a decimal with at most four fractional digits");
  const negative = value.startsWith("-");
  const [whole, fraction = ""] = (negative ? value.slice(1) : value).split(".");
  const units = BigInt(whole) * scale + BigInt(fraction.padEnd(4, "0"));
  return negative ? -units : units;
}

export function format(units: bigint): string {
  const magnitude = units < 0n ? -units : units;
  return `${units < 0n ? "-" : ""}${magnitude / scale}.${String(magnitude % scale).padStart(4, "0")}`;
}

export function add(left: string, right: string): string {
  return format(parse(left) + parse(right));
}

export function sub(left: string, right: string): string {
  return format(parse(left) - parse(right));
}

export function compare(left: string, right: string): -1 | 0 | 1 {
  const difference = parse(left) - parse(right);
  return difference < 0n ? -1 : difference > 0n ? 1 : 0;
}
