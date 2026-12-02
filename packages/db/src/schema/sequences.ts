import { sql } from "drizzle-orm";
import { bigint, mysqlTable, varchar } from "drizzle-orm/mysql-core";

export const referenceSequences = mysqlTable("reference_sequences", {
  name:  varchar("name", { length: 30 }).primaryKey(),
  value: bigint("value", { mode: "bigint", unsigned: true }).notNull().default(sql`0`),
});
