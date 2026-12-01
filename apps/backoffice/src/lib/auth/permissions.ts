import type { Session } from "next-auth";
import { and, eq, gt, inArray, isNull, lte, or } from "drizzle-orm";
import { db, permissions, rolePermissions, roles, userRoles } from "@pangea/db";
import { err, forbidden } from "@/lib/api/response";

export async function getUserPermissions(userId: string, tenantId: string): Promise<Set<string>> {
  return readUserPermissions(db, userId, tenantId);
}

async function readUserPermissions(
  reader: Pick<typeof db, "selectDistinct">,
  userId: string,
  tenantId: string,
): Promise<Set<string>> {
  const now = new Date();
  const rows = await reader
    .selectDistinct({ key: permissions.key })
    .from(userRoles)
    .innerJoin(roles, eq(userRoles.roleId, roles.id))
    .innerJoin(rolePermissions, eq(roles.id, rolePermissions.roleId))
    .innerJoin(permissions, eq(rolePermissions.permissionId, permissions.id))
    .where(and(
      eq(userRoles.userId, userId),
      eq(userRoles.tenantId, tenantId),
      eq(roles.tenantId, tenantId),
      eq(roles.status, "active"),
      lte(userRoles.effectiveAt, now),
      or(isNull(userRoles.expiresAt), gt(userRoles.expiresAt, now)),
    ));

  return new Set(rows.map(({ key }) => key));
}

export async function requirePermission(session: Session, key: string | string[]) {
  const { id, tenantId } = session.user;
  if (!id || !tenantId) return forbidden();

  const granted = await getUserPermissions(id, tenantId);
  const keys = Array.isArray(key) ? key : [key];
  return keys.some((permission) => granted.has(permission)) ? null : forbidden();
}

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

export async function requireGrantablePermissions(
  session: Session,
  permissionIds: string[],
  reader: Pick<typeof db, "select" | "selectDistinct"> = db,
) {
  const ids = [...new Set(permissionIds)];
  if (ids.length === 0) return null;

  const requested = await reader.select({ key: permissions.key }).from(permissions)
    .where(inArray(permissions.id, ids));
  const granted = await readUserPermissions(reader, session.user.id, session.user.tenantId);

  return requested.length === ids.length && requested.every(({ key }) => granted.has(key))
    ? null
    : forbidden();
}

export async function requireAssignableRole(session: Session, roleId: string, tx: Transaction) {
  const [role] = await tx.select({ id: roles.id }).from(roles)
    .where(and(eq(roles.id, roleId), eq(roles.tenantId, session.user.tenantId), eq(roles.status, "active")))
    .limit(1)
    .for("update");
  if (!role) return err("Role not found", 404);

  const requested = await tx.select({ id: rolePermissions.permissionId }).from(rolePermissions)
    .where(eq(rolePermissions.roleId, role.id));
  return requireGrantablePermissions(session, requested.map(({ id }) => id), tx);
}
