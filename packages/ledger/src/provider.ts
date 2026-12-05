import { db, tenants, type Database } from "@pangea/db";
import { eq } from "drizzle-orm";
import { FineractClient } from "./fineract/client";
import { FineractLedger } from "./fineract/ledger";
import type { Ledger } from "./types";

function required(name: string): string {
  const value = process.env[name];
  if (!value?.trim()) throw new Error(`Missing ${name}`);
  return value;
}

function positiveInteger(value: unknown, name: string): number {
  if (typeof value === "string" && /^\d+$/.test(value)) value = Number(value);
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647) {
    throw new Error(`Invalid ${name}`);
  }
  return value;
}

function savingsProducts(): Record<string, number> {
  const raw = required("FINERACT_SAVINGS_PRODUCTS");
  let products: unknown;
  try {
    products = JSON.parse(raw);
  } catch {
    throw new Error("Invalid FINERACT_SAVINGS_PRODUCTS");
  }
  if (!products || typeof products !== "object" || Array.isArray(products)) {
    throw new Error("Invalid FINERACT_SAVINGS_PRODUCTS");
  }
  return Object.fromEntries(Object.entries(products).map(([currency, id]) => {
    if (!/^[A-Z]{3}$/.test(currency) || typeof id !== "number") throw new Error("Invalid FINERACT_SAVINGS_PRODUCTS");
    return [currency, positiveInteger(id, "FINERACT_SAVINGS_PRODUCTS")];
  }));
}

/** Currencies with a Fineract wallet product configured, for validating new wallet accounts. */
export function fineractWalletCurrencies(): string[] {
  return Object.keys(savingsProducts());
}

export async function getLedgerForTenant(tenantId: string): Promise<Ledger | null> {
  const tenant = await db.query.tenants.findFirst({ where: eq(tenants.id, tenantId) });
  if (!tenant) throw new Error("Unknown ledger tenant");
  if (tenant.ledgerProvider === "none") return null;
  if (!tenant.fineractTenantIdentifier?.trim()) throw new Error("Tenant has no Fineract tenant identifier");
  const timeout = process.env.FINERACT_TIMEOUT_MS;
  const client = new FineractClient({
    baseUrl: required("FINERACT_BASE_URL"),
    username: required("FINERACT_USERNAME"),
    password: required("FINERACT_PASSWORD"),
    timeoutMs: timeout?.trim() ? positiveInteger(timeout, "FINERACT_TIMEOUT_MS") : undefined,
  });
  return new FineractLedger(client, {
    officeId: positiveInteger(required("FINERACT_OFFICE_ID"), "FINERACT_OFFICE_ID"),
    legalFormId: positiveInteger(required("FINERACT_LEGAL_FORM_ID"), "FINERACT_LEGAL_FORM_ID"),
    savingsProductIdByCurrency: savingsProducts(),
    paymentTypeIds: {
      deposit: positiveInteger(required("FINERACT_PAYMENT_TYPE_DEPOSIT"), "FINERACT_PAYMENT_TYPE_DEPOSIT"),
      withdrawal: positiveInteger(required("FINERACT_PAYMENT_TYPE_WITHDRAWAL"), "FINERACT_PAYMENT_TYPE_WITHDRAWAL"),
      fee: positiveInteger(required("FINERACT_PAYMENT_TYPE_FEE"), "FINERACT_PAYMENT_TYPE_FEE"),
    },
  });
}

export async function usesFineract(tenantId: string, executor: Pick<Database, "query"> = db): Promise<boolean> {
  const tenant = await executor.query.tenants.findFirst({
    columns: { ledgerProvider: true },
    where: eq(tenants.id, tenantId),
  });
  return tenant?.ledgerProvider === "fineract";
}
