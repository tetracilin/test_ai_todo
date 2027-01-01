/**
 * Decides whether a request that moves an unassigned issue to `in_progress`
 * should implicitly assign that issue to the signed-in person making the
 * request. Returns the user id to assign, or null when the request should be
 * left untouched (existing assignee, explicit assignee change in the request,
 * another status, or no person behind the actor).
 */
export function resolveImplicitInProgressAssignee(input: {
  actorType: string;
  actorUserId: string | null;
  status: unknown;
  assigneeAgentId: unknown;
  assigneeUserId: unknown;
  existingAssigneeAgentId: string | null | undefined;
  existingAssigneeUserId: string | null | undefined;
}): string | null {
  if (input.status !== "in_progress") return null;
  if (input.actorType !== "user") return null;
  if (!input.actorUserId) return null;
  if (input.existingAssigneeAgentId || input.existingAssigneeUserId) return null;
  // Any explicit assignee field in the request (including an explicit null that
  // removes the assignee) is the caller's decision; keep the existing
  // "in_progress issues require an assignee" refusal for that case.
  if (input.assigneeAgentId !== undefined || input.assigneeUserId !== undefined) return null;
  return input.actorUserId;
}

/**
 * Second half of the decision, evaluated against the row as read under the
 * write lock. The implicit assignee only applies when the locked row is still
 * unassigned and the request did not carry its own assignee field. If another
 * request assigned the issue first, that assignment is kept.
 */
export function resolveLockedImplicitInProgressAssignee(input: {
  implicitAssigneeUserId: string | null;
  lockedAssigneeAgentId: string | null | undefined;
  lockedAssigneeUserId: string | null | undefined;
  requestAssigneeAgentId: unknown;
  requestAssigneeUserId: unknown;
}): string | null {
  if (!input.implicitAssigneeUserId) return null;
  if (input.lockedAssigneeAgentId || input.lockedAssigneeUserId) return null;
  if (input.requestAssigneeAgentId !== undefined || input.requestAssigneeUserId !== undefined) return null;
  return input.implicitAssigneeUserId;
}
