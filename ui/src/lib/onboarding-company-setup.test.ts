import { describe, expect, it } from "vitest";
import type { CurrentBoardAccess } from "../api/access";
import { boardCanCreateAgents, countLeadAgents, isBuiltInAgent } from "./onboarding-company-setup";

const access = (role: "owner" | "admin" | "operator" | "viewer"): CurrentBoardAccess => ({
  user: null,
  userId: "u1",
  isInstanceAdmin: false,
  companyIds: ["c1"],
  memberships: [{ companyId: "c1", membershipRole: role, status: "active" }],
  source: "session",
  keyId: null,
});

describe("onboarding company setup helpers", () => {
  it("does not count built-in agents as lead agents", () => {
    const builtIn = { metadata: { paperclipBuiltInAgent: { key: "briefs", featureKeys: ["briefs"] } } };
    expect(countLeadAgents([builtIn, { metadata: null }])).toBe(1);
    expect(countLeadAgents([builtIn])).toBe(0);
    expect(countLeadAgents(undefined)).toBe(0);
    expect(isBuiltInAgent({ metadata: { paperclipBuiltInAgent: { key: "" } } })).toBe(false);
  });

  it("allows only owner and admin, and fails open when access is unknown", () => {
    expect(boardCanCreateAgents("c1", access("owner"))).toBe(true);
    expect(boardCanCreateAgents("c1", access("admin"))).toBe(true);
    expect(boardCanCreateAgents("c1", access("operator"))).toBe(false);
    expect(boardCanCreateAgents("c1", access("viewer"))).toBe(false);
    expect(boardCanCreateAgents("c1", undefined)).toBe(true);
    expect(boardCanCreateAgents("c1", { ...access("viewer"), source: "local_implicit" })).toBe(true);
  });
});
