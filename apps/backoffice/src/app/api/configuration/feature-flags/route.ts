import { NextRequest } from "next/server";
import { z } from "zod";
import { eq } from "drizzle-orm";
import { auth } from "@/auth";
import { requirePermission } from "@/lib/auth/permissions";
import { db, featureFlags } from "@pangea/db";
import { ok, err, unauthorized, notFound } from "@/lib/api/response";

export async function GET(_req: NextRequest) {
  const session = await auth();
  if (!session?.user) return unauthorized();
  const denied = await requirePermission(session, "config.read");
  if (denied) return denied;
  const rows = await db.select().from(featureFlags).orderBy(featureFlags.name);
  return ok(rows);
}
