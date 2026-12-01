import { randomUUID } from "crypto";
import { sql } from "drizzle-orm";
import { date, decimal, index, mysqlEnum, mysqlTable, text, timestamp, varchar } from "drizzle-orm/mysql-core";
import { accounts } from "./accounts";
import { tenants } from "./tenants";
import { users } from "./users";

export const balanceChangeStatuses = ["pending", "approved", "rejected", "cancelled"] as const;

export const balanceChangeRequests = mysqlTable("balance_change_requests", {
  id:              varchar("id", { length: 36 }).$defaultFn(() => randomUUID()).primaryKey(),
  tenantId:        varchar("tenant_id", { length: 36 }).notNull().references(() => tenants.id),
  accountId:       varchar("account_id", { length: 36 }).notNull().references(() => accounts.id, { onDelete: "restrict" }),
  requestRef:      varchar("request_ref", { length: 30 }).notNull().unique(),
  kind:            mysqlEnum("kind", ["fund", "adjust"]).notNull(),
  direction:       mysqlEnum("direction", ["credit", "debit"]).notNull(),
  amount:          decimal("amount", { precision: 18, scale: 4 }).notNull(),
  currency:        varchar("currency", { length: 3 }).notNull(),
  nostroAccountId: varchar("nostro_account_id", { length: 36 }),
  valueDate:       date("value_date", { mode: "string" }),
  reference:       varchar("reference", { length: 60 }),
  reason:          text("reason").notNull(),
  status:          mysqlEnum("status", balanceChangeStatuses).notNull().default("pending"),
  requestedBy:     varchar("requested_by", { length: 36 }).notNull().references(() => users.id),
  requestedAt:     timestamp("requested_at").notNull().defaultNow(),
  decidedBy:       varchar("decided_by", { length: 36 }).references(() => users.id),
  decidedAt:       timestamp("decided_at"),
  decisionNote:    text("decision_note"),
  createdAt:       timestamp("created_at").notNull().defaultNow(),
  updatedAt:       timestamp("updated_at").notNull().default(sql`CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP`),
}, (table) => [
  index("balance_change_requests_tenant_status_idx").on(table.tenantId, table.status),
]);
