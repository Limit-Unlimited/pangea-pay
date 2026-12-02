export const LEDGER_OUTBOX_PATH = "/api/ledger/outbox/process";

export function hasLedgerCronSecret(headers: Headers): boolean {
  const secret = process.env.CRON_SECRET;
  return !!secret && headers.get("x-cron-secret") === secret;
}
