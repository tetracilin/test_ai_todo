import { and, eq, gt } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { authSessions, companyMemberships, instanceUserRoles } from "@paperclipai/db";
import type { WopiSession } from "./wopi.js";

/** The end of a login session that is still valid for this user, or null. */
export async function activeLoginExpiry(db: Db, loginSessionId: string, userId: string): Promise<Date | null> {
  const [row] = await db
    .select({ expiresAt: authSessions.expiresAt })
    .from(authSessions)
    .where(and(eq(authSessions.id, loginSessionId), eq(authSessions.userId, userId), gt(authSessions.expiresAt, new Date())));
  return row?.expiresAt ?? null;
}

/**
 * The editor calls back without the person's cookie, so each call asks again whether that person
 * may still edit: the login that opened the file is still valid, and the person still has write
 * access to the company. Signing out or losing access therefore ends the file access at once.
 */
export async function editorAccessStillValid(
  db: Db,
  session: Pick<WopiSession, "companyId" | "actor" | "loginSessionId" | "localOperator">,
): Promise<boolean> {
  if (session.localOperator) return true;
  const userId = session.actor.createdByUserId;
  if (!userId || !session.loginSessionId) return false;
  if (!(await activeLoginExpiry(db, session.loginSessionId, userId))) return false;
  const [membership] = await db
    .select({ role: companyMemberships.membershipRole })
    .from(companyMemberships)
    .where(
      and(
        eq(companyMemberships.companyId, session.companyId),
        eq(companyMemberships.principalType, "user"),
        eq(companyMemberships.principalId, userId),
        eq(companyMemberships.status, "active"),
      ),
    );
  if (!membership) return false;
  if (membership.role !== "viewer") return true;
  // Same rule as assertCompanyAccess: an instance admin may write with a viewer membership.
  const [admin] = await db
    .select({ id: instanceUserRoles.id })
    .from(instanceUserRoles)
    .where(and(eq(instanceUserRoles.userId, userId), eq(instanceUserRoles.role, "instance_admin")));
  return admin !== undefined;
}
