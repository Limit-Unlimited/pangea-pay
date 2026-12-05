import { NextRequest, NextResponse } from "next/server";
import { processOutbox } from "@pangea/ledger";
import { auth } from "@/auth";
import { hasLedgerCronSecret } from "@/lib/auth/ledger-cron";
import { requirePermission } from "@/lib/auth/permissions";
import { unauthorized } from "@/lib/api/response";

export async function POST(req: NextRequest) {
  if (!hasLedgerCronSecret(req.headers)) {
    const session = await auth();
    if (!session?.user) return unauthorized();
    const denied = await requirePermission(session, "accounting.manage");
    if (denied) return denied;
  }

  return NextResponse.json(await processOutbox({ limit: 50 }));
}
