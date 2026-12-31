import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { authSessions, authUsers, companies, companyMemberships, createDb, instanceUserRoles } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { activeLoginExpiry, editorAccessStillValid } from "../services/wopi-access.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

describeEmbeddedPostgres("Office file access follows the login session", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const companyId = randomUUID();
  const otherCompanyId = randomUUID();
  const now = new Date();
  const inOneHour = new Date(now.getTime() + 60 * 60 * 1000);

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-wopi-access-");
    db = createDb(tempDb.connectionString);
    await db.insert(companies).values([
      { id: companyId, name: "Company A", issuePrefix: "WOA" },
      { id: otherCompanyId, name: "Company B", issuePrefix: "WOB" },
    ]);
    for (const id of ["editor", "viewer", "former", "admin", "outside-admin"]) {
      await db.insert(authUsers).values({ id, name: id, email: `${id}@example.test`, createdAt: now, updatedAt: now });
      await db.insert(authSessions).values([
        { id: `${id}-login`, token: `${id}-t1`, userId: id, expiresAt: inOneHour, createdAt: now, updatedAt: now },
        { id: `${id}-ended`, token: `${id}-t2`, userId: id, expiresAt: new Date(now.getTime() - 1000), createdAt: now, updatedAt: now },
      ]);
    }
    const membership = { companyId, principalType: "user" as const, status: "active" as const };
    await db.insert(companyMemberships).values([
      { ...membership, principalId: "editor", membershipRole: "member" },
      { ...membership, principalId: "viewer", membershipRole: "viewer" },
      { ...membership, principalId: "admin", membershipRole: "viewer" },
      { ...membership, principalId: "former", membershipRole: "member", status: "suspended" },
    ]);
    await db.insert(instanceUserRoles).values([
      { userId: "admin", role: "instance_admin" },
      { userId: "outside-admin", role: "instance_admin" },
    ]);
  }, 60_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  const allowed = (userId: string | null, loginSessionId: string | null, company = companyId, localOperator = false) =>
    editorAccessStillValid(db, {
      companyId: company,
      actor: { createdByUserId: userId, createdByAgentId: null },
      loginSessionId,
      localOperator,
    });

  it("allows only a valid login of the same person with write access to the same company", async () => {
    expect(await allowed("editor", "editor-login")).toBe(true);
    expect(await allowed("editor", "editor-ended")).toBe(false);
    expect(await allowed("editor", "viewer-login")).toBe(false);
    expect(await allowed("editor", null)).toBe(false);
    expect(await allowed(null, "editor-login")).toBe(false);
    expect(await allowed("editor", "editor-login", otherCompanyId)).toBe(false);
    expect(await allowed("viewer", "viewer-login")).toBe(false);
    expect(await allowed("former", "former-login")).toBe(false);
    expect(await allowed(null, null, companyId, true)).toBe(true);
  });

  it("follows assertCompanyAccess for instance admins", async () => {
    expect(await allowed("admin", "admin-login")).toBe(true);
    expect(await allowed("admin", "admin-ended")).toBe(false);
    expect(await allowed("outside-admin", "outside-admin-login")).toBe(false);
  });

  it("reports the end of the login, and ends the access at sign-out", async () => {
    expect((await activeLoginExpiry(db, "editor-login", "editor"))?.getTime()).toBe(inOneHour.getTime());
    await db.delete(authSessions);
    expect(await activeLoginExpiry(db, "editor-login", "editor")).toBeNull();
    expect(await allowed("editor", "editor-login")).toBe(false);
  });
});
