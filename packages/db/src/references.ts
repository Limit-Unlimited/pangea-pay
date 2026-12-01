import { sql } from "drizzle-orm";
import type { ResultSetHeader } from "mysql2";
import { db } from "./client";

export async function nextReference(
  prefix: string,
  width = 6,
  executor: Pick<typeof db, "execute"> = db,
): Promise<string> {
  const [result] = await executor.execute(sql`
    INSERT INTO reference_sequences (name, value) VALUES (${prefix}, LAST_INSERT_ID(1))
    ON DUPLICATE KEY UPDATE value = LAST_INSERT_ID(value + 1)
  `);
  // mysql2 decodes the insert ID as signed, even for unsigned counters.
  const value = BigInt.asUintN(64, BigInt(String((result as ResultSetHeader).insertId)));
  return `${prefix}-${value.toString().padStart(width, "0")}`;
}
