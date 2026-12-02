export type Money = { amount: string; currency: string };

type TenantInput = { tenantId: string };
type WalletInput = TenantInput & { accountId: string };
type TransactionInput = WalletInput & { transactionId: string };
type FundInput = WalletInput & { operationId: string; amount: Money; note: string };

/**
 * Callers choose one terminal action per transaction, either settle or release.
 * Retries reuse the original Pangea ID and monetary amounts.
 */
export interface Ledger {
  openWallet(input: WalletInput & {
    customerId: string;
    customerName: string;
    currency: string;
  }): Promise<{ externalAccountId: string }>;
  reserve(input: TransactionInput & { amount: Money; reason: string }): Promise<{ holdId: string }>;
  settle(input: TransactionInput & { principal: Money; fee: Money }): Promise<void>;
  release(input: TransactionInput & {
    reason: string;
    reconcileReserve?: { amount: Money; reason: string };
  }): Promise<void>;
  fund(input: FundInput): Promise<void>;
  adjust(input: FundInput & { direction: "credit" | "debit" }): Promise<void>;
  transfer(input: TenantInput & {
    transactionId: string;
    fromAccountId: string;
    toAccountId: string;
    amount: Money;
  }): Promise<void>;
  balance(input: WalletInput): Promise<{ current: string; available: string; onHold: string }>;
}

export type LedgerInput<Operation extends keyof Ledger> = Parameters<Ledger[Operation]>[0];
