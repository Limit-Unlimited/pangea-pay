import { accounts, db } from "@pangea/db";
import { and, eq } from "drizzle-orm";
import type { Ledger, LedgerInput } from "./types";

export async function refreshLedgerBalance(ledger: Ledger, input: LedgerInput<"balance">): Promise<void> {
  try {
    const { current, available, onHold } = await ledger.balance(input);
    await db.update(accounts).set({
      currentBalance: current,
      availableBalance: available,
      reservedBalance: onHold,
    }).where(and(eq(accounts.id, input.accountId), eq(accounts.tenantId, input.tenantId)));
  } catch {
    console.error("Could not refresh ledger balance", input.tenantId, input.accountId);
  }
}
