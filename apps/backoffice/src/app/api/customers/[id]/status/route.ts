import { NextRequest } from "next/server";
import { z } from "zod";
import { eq, and } from "drizzle-orm";
import { auth } from "@/auth";
import { requirePermission } from "@/lib/auth/permissions";
import { db, customers, webUsers } from "@pangea/db";
import { checkApprovalScreening } from "@pangea/sanctions";
import { writeAuditLog } from "@/lib/audit/audit.service";
import { ok, err, unauthorized } from "@/lib/api/response";
import { sendOnboardingStatusEmail } from "@/lib/email/mailer";

// Valid lifecycle transitions
const TRANSITIONS: Record<string, string[]> = {
  prospect:   ["onboarding", "archived"],
  onboarding: ["active", "archived"],
  active:     ["suspended", "closed"],
  suspended:  ["active", "closed"],
  closed:     ["archived"],
  archived:   [],
};

const ONBOARDING_TRANSITIONS: Record<string, string[]> = {
  pending:      ["under_review"],
  under_review: ["approved", "rejected"],
  approved:     [],
  rejected:     ["pending"],
};

const schema = z.object({
  status:          z.enum(["prospect", "onboarding", "active", "suspended", "closed", "archived"]).optional(),
  onboardingStatus: z.enum(["pending", "under_review", "approved", "rejected"]).optional(),
  reason:          z.string().max(500).optional(),
});

type Params = { params: Promise<{ id: string }> };

export async function PATCH(req: NextRequest, { params }: Params) {
  const session = await auth();
  if (!session?.user) return unauthorized();
  const denied = await requirePermission(session, ["customers.edit", "customers.kyc"]);
  if (denied) return denied;

  const body = await req.json().catch(() => null);
  const parsed = schema.safeParse(body);
  if (!parsed.success) return err(parsed.error.issues[0]?.message ?? "Invalid request");

  const { status, onboardingStatus, reason } = parsed.data;
  if (!status && !onboardingStatus) return err("Provide status or onboardingStatus");

  if (status) {
    const statusDenied = await requirePermission(session, "customers.edit");
    if (statusDenied) return statusDenied;
  }
  if (onboardingStatus) {
    const kycDenied = await requirePermission(session, "customers.kyc");
    if (kycDenied) return kycDenied;
  }

  const { id } = await params;

  const [existing] = await db
    .select({ id: customers.id, status: customers.status, onboardingStatus: customers.onboardingStatus, firstName: customers.firstName, email: customers.email })
    .from(customers)
    .where(and(eq(customers.id, id), eq(customers.tenantId, session.user.tenantId)))
    .limit(1);

  if (!existing) return err("Customer not found", 404);

  if (status) {
    const allowed = TRANSITIONS[existing.status] ?? [];
    if (!allowed.includes(status)) {
      return err(`Cannot transition from '${existing.status}' to '${status}'`, 422);
    }
  }

  if (onboardingStatus) {
    const allowed = ONBOARDING_TRANSITIONS[existing.onboardingStatus] ?? [];
    if (!allowed.includes(onboardingStatus)) {
      return err(`Cannot transition onboarding from '${existing.onboardingStatus}' to '${onboardingStatus}'`, 422);
    }
  }

  // Approval and activation need a clear sanctions screening. A customer not
  // yet screened is screened now; hits must all be decided, with none a match.
  const approving  = onboardingStatus === "approved" && existing.onboardingStatus !== "approved";
  const activating = status === "active" && existing.status !== "active";
  if (approving || activating) {
    const screening = await checkApprovalScreening({ tenantId: session.user.tenantId, customerId: id });
    if (!screening.clear) return err(screening.message!, 422);
  }

  const update: Record<string, any> = {};
  if (status) update.status = status;
  if (onboardingStatus) update.onboardingStatus = onboardingStatus;

  // When onboarding is approved, promote customer status to active
  if (onboardingStatus === "approved" && existing.status === "onboarding") {
    update.status = "active";
  }

  await db.update(customers).set(update).where(and(eq(customers.id, id), eq(customers.tenantId, session.user.tenantId)));

  await writeAuditLog({
    actorId:    session.user.id,
    actorEmail: session.user.email,
    tenantId:   session.user.tenantId,
    action:     "customer.status_changed",
    resource:   "customer",
    resourceId: id,
    oldValue:   { status: existing.status, onboardingStatus: existing.onboardingStatus },
    newValue:   { ...update, reason: reason ?? null },
    ipAddress:  req.headers.get("x-forwarded-for") ?? "unknown",
    userAgent:  req.headers.get("user-agent") ?? "",
  });

  // Send KYC status notification (approved / rejected)
  if (onboardingStatus === "approved" || onboardingStatus === "rejected") {
    const [webUser] = await db
      .select({ email: webUsers.email })
      .from(webUsers)
      .where(and(eq(webUsers.customerId, id), eq(webUsers.tenantId, session.user.tenantId)))
      .limit(1);

    const toEmail = webUser?.email ?? existing.email;
    if (toEmail && existing.firstName) {
      sendOnboardingStatusEmail(
        toEmail,
        existing.firstName,
        onboardingStatus,
        reason,
      ).catch(() => null);
    }
  }

  return ok({ id, ...update });
}
