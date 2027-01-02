import { and, eq, gte, inArray, isNull } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { authSessions, authUsers, boardApiKeys } from "@paperclipai/db";

/**
 * A board API key works without a session, so the session rules of the email proof do not
 * reach it. A key from before the proof can belong to somebody else and must end with it.
 */
export async function revokeBoardApiKeysOfUser(db: Db, userId: string): Promise<void> {
  await db
    .update(boardApiKeys)
    .set({ revokedAt: new Date() })
    .where(and(eq(boardApiKeys.userId, userId), isNull(boardApiKeys.revokedAt)));
}

/**
 * Ends every session and key of the accounts that still wait for their proof. Runs at start,
 * before the server accepts requests: such an account can only have them from a time when the
 * proof was off, and it cannot get new ones while the proof is on.
 */
export async function endUnprovedAccess(db: Db, since: Date): Promise<{ sessions: number; keys: number }> {
  const waiting = db
    .select({ id: authUsers.id })
    .from(authUsers)
    .where(and(eq(authUsers.emailVerified, false), gte(authUsers.createdAt, since)));
  return db.transaction(async (tx) => {
    const sessions = await tx
      .delete(authSessions)
      .where(inArray(authSessions.userId, waiting))
      .returning({ id: authSessions.id });
    const keys = await tx
      .update(boardApiKeys)
      .set({ revokedAt: new Date() })
      .where(and(inArray(boardApiKeys.userId, waiting), isNull(boardApiKeys.revokedAt)))
      .returning({ id: boardApiKeys.id });
    return { sessions: sessions.length, keys: keys.length };
  });
}
