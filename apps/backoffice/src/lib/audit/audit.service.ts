import { db, auditLogs, type NewAuditLog } from "@pangea/db";

export type AuditAction =
  | "auth.login.success"
  | "auth.login.failed"
  | "auth.logout"
  | "auth.mfa.enrolled"
  | "auth.mfa.verified"
  | "auth.mfa.failed"
  | "auth.password.reset_requested"
  | "auth.password.reset_completed"
  | "auth.password.changed"
  | "auth.account.locked"
  | "auth.account.unlocked"
  | "user.created"
  | "user.updated"
  | "user.status_changed"
  | "role.assigned"
  | "role.removed"
  | "customer.created"
  | "customer.updated"
  | "customer.status_changed"
  | "customer.blacklisted"
  | "customer.blacklist_removed"
  | "customer.document_added"
  | "customer.document_accepted"
  | "customer.document_rejected"
  | "customer.risk_assessed"
  | "customer.screened"
  | "customer.screening_hit_decided"
  | "customer.linked_user_added"
  | "customer.sar_created"
  | "customer.commission_added"
  | "account.opened"
  | "account.status_changed"
  | "account.balance_adjusted"
  | "balance_change.requested"
  | "balance_change.rejected"
  | "balance_change.cancelled"
  | "beneficiary.flagged"
  | "beneficiary.blocked"
  | "beneficiary.unflagged"
  | "transaction.created"
  | "transaction.status_changed"
  | "transaction.held"
  | "transaction.released"
  | "transaction.cancelled"
  | "transaction.refund_initiated"
  | "compliance.alert.reviewed"
  | "compliance.alert.escalated"
  | "compliance.alert.cleared"
  | "compliance.case.created"
  | "compliance.case.updated"
  | "compliance.case.closed"
  | "compliance.case.escalated_to_sar"
  | "compliance.case.note_added"
  | "treasury.nostro.created"
  | "treasury.nostro.entry_added"
  | "treasury.nostro.reconciled"
  | "treasury.prefunding.recorded"
  | "accounting.journal.posted"
  | "accounting.journal.reversed"
  | "accounting.coa.account_added"
  | "api_consumer.created"
  | "api_consumer.updated"
  | "api_consumer.active"
  | "api_consumer.suspended"
  | "api_consumer.revoked"
  | "reconciliation.uploaded"
  | "sanctions.list.update_requested"
  | "sanctions.list.file_uploaded";

interface AuditParams {
  tenantId?: string;
  actorId?: string;
  actorEmail?: string;
  action: AuditAction;
  resource: string;
  resourceId?: string;
  oldValue?: Record<string, unknown>;
  newValue?: Record<string, unknown>;
  reason?: string;
  ipAddress?: string;
  userAgent?: string;
}

export async function writeAuditLog(
  params: AuditParams,
  transaction?: Pick<typeof db, "insert">,
): Promise<void> {
  const entry: NewAuditLog = {
    tenantId:   params.tenantId ?? null,
    actorId:    params.actorId ?? null,
    actorEmail: params.actorEmail ?? null,
    action:     params.action,
    resource:   params.resource,
    resourceId: params.resourceId ?? null,
    oldValue:   params.oldValue ?? null,
    newValue:   params.newValue ?? null,
    reason:     params.reason ?? null,
    ipAddress:  params.ipAddress ?? null,
    userAgent:  params.userAgent ?? null,
  };

  if (transaction) {
    await transaction.insert(auditLogs).values(entry);
    return;
  }

  try {
    await db.insert(auditLogs).values(entry);
  } catch (err) {
    console.error("[audit] Failed to write audit log:", err);
  }
}
