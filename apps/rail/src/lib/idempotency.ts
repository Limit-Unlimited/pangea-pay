import { db, idempotencyKeys } from "@pangea/db";
import { eq, and, gt, lte, sql } from "drizzle-orm";
import { NextRequest, NextResponse } from "next/server";
import { createHash, randomUUID } from "crypto";
import type { RailContext } from "./auth";

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const fields = value as Record<string, unknown>;
    return `{${Object.keys(fields).sort().map((key) =>
      `${JSON.stringify(key)}:${canonicalJson(fields[key])}`
    ).join(",")}}`;
  }
  return JSON.stringify(value);
}

function isDuplicateKey(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return ("code" in error && error.code === "ER_DUP_ENTRY") || isDuplicateKey(error.cause);
}

export async function withIdempotency(
  req: NextRequest,
  ctx: Pick<RailContext, "consumerId" | "tenantId">,
  endpoint: string,
  body: unknown,
  handler: () => Promise<NextResponse>,
): Promise<NextResponse> {
  const key = req.headers.get("idempotency-key");
  if (!key) return handler();

  const requestHash = createHash("sha256").update(canonicalJson(body)).digest("hex");
  const id = randomUUID();
  const claim = eq(idempotencyKeys.id, id);
  const scope = and(
    eq(idempotencyKeys.consumerId, ctx.consumerId),
    eq(idempotencyKeys.endpoint, endpoint),
    eq(idempotencyKeys.idempotencyKey, key),
  );

  for (let attempt = 0; ; attempt++) {
    if (attempt === 3) {
      return NextResponse.json({
        code: "request_in_progress",
        error: "A request with this idempotency key is still being processed. Try again shortly.",
      }, { status: 409 });
    }
    try {
      await db.insert(idempotencyKeys).values({
        id,
        consumerId: ctx.consumerId,
        tenantId: ctx.tenantId,
        endpoint,
        idempotencyKey: key,
        requestHash,
        expiresAt: sql`DATE_ADD(NOW(), INTERVAL 1 DAY)`,
      });
      break;
    } catch (error) {
      if (!isDuplicateKey(error)) throw error;
    }

    await db.delete(idempotencyKeys).where(and(scope, lte(idempotencyKeys.expiresAt, sql`NOW()`)));
    const [existing] = await db.select().from(idempotencyKeys)
      .where(and(scope, gt(idempotencyKeys.expiresAt, sql`NOW()`))).limit(1);
    if (!existing) continue;

    if (existing.requestHash !== requestHash) {
      return NextResponse.json({
        code: "idempotency_key_reused",
        error: existing.requestHash === null
          ? "This idempotency key was used before request verification was available. Its original request cannot be verified."
          : "This idempotency key has already been used with a different request body.",
      }, { status: 422 });
    }
    if (existing.responseStatus === null || existing.responseBody === null) {
      return NextResponse.json({
        code: "request_in_progress",
        error: "A request with this idempotency key is still being processed. Try again shortly.",
      }, { status: 409 });
    }
    return new NextResponse(existing.responseBody, {
      status: existing.responseStatus,
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": key,
        "X-Idempotent-Replayed": "true",
      },
    });
  }

  let response: NextResponse;
  try {
    response = await handler();
  } catch (error) {
    await db.delete(idempotencyKeys).where(claim);
    throw error;
  }
  if (response.status >= 500) {
    await db.delete(idempotencyKeys).where(claim);
  } else {
    await db.update(idempotencyKeys).set({
      responseStatus: response.status,
      responseBody: await response.clone().text(),
    }).where(claim);
  }
  return response;
}
