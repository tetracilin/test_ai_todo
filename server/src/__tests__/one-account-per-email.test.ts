import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { authAccounts, authSessions, authUsers, authVerifications, createDb } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

describeEmbeddedPostgres("one account for one email address", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-one-account-per-email-");
    db = createDb(tempDb.connectionString);
  }, 60_000);
  afterAll(async () => {
    vi.restoreAllMocks();
    await tempDb?.cleanup();
  });

  it("refuses a second row with the same address in other capital letters", async () => {
    const row = (id: string, email: string) => ({ id, name: id, email, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(authUsers).values(row("first", "same@example.com"));
    await expect(db.insert(authUsers).values(row("second", "Same@Example.com"))).rejects.toMatchObject({
      cause: { code: "23505", constraint_name: "user_email_lower_uq" },
    });
    await db.delete(authUsers);
  });

  it("makes one account when sign-ups for one address arrive together", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined); // Better Auth logs each refused row.
    const auth = betterAuth({
      baseURL: "http://localhost:3100",
      secret: "a-test-secret-with-enough-characters",
      database: drizzleAdapter(db, {
        provider: "pg",
        schema: { user: authUsers, session: authSessions, account: authAccounts, verification: authVerifications },
      }),
      emailAndPassword: { enabled: true },
      rateLimit: { enabled: false },
    });
    const post = (path: string, email: string) =>
      auth.handler(
        new Request(`http://localhost:3100/api/auth${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: "http://localhost:3100" },
          body: JSON.stringify({ name: "Test", email, password: "a-test-password" }),
        }),
      );
    const answers = await Promise.all(
      ["a@example.com", "A@example.com", "a@EXAMPLE.com", "a@example.com"].map((email) => post("/sign-up/email", email)),
    );
    expect(answers.filter((answer) => answer.status === 200)).toHaveLength(1);
    expect(answers.filter((answer) => answer.status === 422)).toHaveLength(3);
    expect(await db.select().from(authUsers)).toHaveLength(1);
    expect((await post("/sign-in/email", "a@example.com")).status).toBe(200);
  });
});
