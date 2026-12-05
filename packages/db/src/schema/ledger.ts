import { sql } from "drizzle-orm";
import { decimal, index, int, json, mysqlEnum, mysqlTable, text, timestamp, varchar } from "drizzle-orm/mysql-core";
import { accounts } from "./accounts";
import { customers } from "./customers";
import { tenants } from "./tenants";
import { transactions } from "./transactions";

const id = () => varchar("id", { length: 36 }).primaryKey().default(sql`(UUID())`);
const tenantId = () => varchar("tenant_id", { length: 36 }).notNull()
  .references(() => tenants.id, { onDelete: "restrict" });
const accountId = () => varchar("account_id", { length: 36 }).notNull()
  .references(() => accounts.id, { onDelete: "restrict" });
const currency = () => varchar("currency", { length: 3 }).notNull();
const createdAt = () => timestamp("created_at").notNull().defaultNow();
const updatedAt = () => timestamp("updated_at").notNull().defaultNow().onUpdateNow();

export const ledgerWallets = mysqlTable("ledger_wallets", {
  id: id(),
  tenantId: tenantId(),
  accountId: accountId().unique(),
  fineractClientId: int("fineract_client_id").notNull(),
  fineractSavingsAccountId: int("fineract_savings_account_id").notNull(),
  currency: currency(),
  createdAt: createdAt(),
});

export const ledgerCustomers = mysqlTable("ledger_customers", {
  id: id(),
  tenantId: tenantId(),
  customerId: varchar("customer_id", { length: 36 }).notNull().unique()
    .references(() => customers.id, { onDelete: "restrict" }),
  fineractClientId: int("fineract_client_id").notNull(),
  createdAt: createdAt(),
});

export const ledgerHolds = mysqlTable("ledger_holds", {
  id: id(),
  tenantId: tenantId(),
  transactionId: varchar("transaction_id", { length: 36 }).notNull().unique()
    .references(() => transactions.id, { onDelete: "restrict" }),
  accountId: accountId(),
  fineractHoldId: int("fineract_hold_id").notNull(),
  amount: decimal("amount", { precision: 18, scale: 4 }).notNull(),
  currency: currency(),
  status: mysqlEnum("status", ["held", "released", "settled"]).notNull(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const ledgerOutbox = mysqlTable("ledger_outbox", {
  id: id(),
  tenantId: tenantId(),
  operation: varchar("operation", { length: 30 }).notNull(),
  payload: json("payload").notNull(),
  idempotencyKey: varchar("idempotency_key", { length: 150 }).notNull().unique(),
  status: mysqlEnum("status", ["pending", "processing", "done", "failed"]).notNull().default("pending"),
  attempts: int("attempts").notNull().default(0),
  nextAttemptAt: timestamp("next_attempt_at").notNull().defaultNow(),
  lastError: text("last_error"),
  result: text("result"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
}, (table) => [index("ledger_outbox_status_next_attempt_idx").on(table.status, table.nextAttemptAt)]);
