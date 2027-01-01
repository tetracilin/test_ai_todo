import type { CurrentBoardAccess } from "../api/access";

export const CHIEF_OF_STAFF_REQUIRED_MESSAGE =
  "This company still needs its chief of staff before setup is finished.";

export const CHIEF_OF_STAFF_NO_PERMISSION_MESSAGE =
  "This company still needs its chief of staff. A company owner or admin can finish the setup.";

const BUILT_IN_AGENT_MARKER = "paperclipBuiltInAgent";

type AgentMarkerCarrier = { metadata?: Record<string, unknown> | null };

/** Built-in agents carry a marker in `metadata`; they are not the chief of staff. */
export function isBuiltInAgent(agent: AgentMarkerCarrier): boolean {
  const marker = agent.metadata?.[BUILT_IN_AGENT_MARKER];
  if (!marker || typeof marker !== "object" || Array.isArray(marker)) return false;
  const key = (marker as Record<string, unknown>).key;
  return typeof key === "string" && key.trim().length > 0;
}

export function countLeadAgents(agents: ReadonlyArray<AgentMarkerCarrier> | undefined): number {
  return (agents ?? []).filter((agent) => !isBuiltInAgent(agent)).length;
}

/**
 * Best-effort client mirror of `agents:create` for a human board member.
 * Owner and admin hold it by default; per-user extra grants are not on the
 * board-access payload, and the server stays authoritative. Unknown access
 * fails open so a lookup blip never blocks a setup the server would accept.
 */
export function boardCanCreateAgents(
  companyId: string | null | undefined,
  boardAccess: CurrentBoardAccess | undefined,
): boolean {
  if (!companyId) return false;
  if (!boardAccess) return true;
  if (boardAccess.source === "local_implicit" || boardAccess.isInstanceAdmin) return true;
  if (!boardAccess.memberships || boardAccess.memberships.length === 0) {
    return boardAccess.companyIds.includes(companyId);
  }
  const membership = boardAccess.memberships.find(
    (item) => item.companyId === companyId && item.status === "active",
  );
  return membership?.membershipRole === "owner" || membership?.membershipRole === "admin";
}
