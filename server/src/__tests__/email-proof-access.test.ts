import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { authAccounts, authSessions, authUsers, authVerifications, createDb } from "@paperclipai/db";
import { emailProofPlugin } from "../auth/email-proof.js";
import { endUnprovedAccess, revokeBoardApiKeysOfUser } from "../auth/unproved-access.js";
import { boardAuthService } from "../services/board-auth.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

describeEmbeddedPostgres("email proof and board API keys", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const since = new Date(Date.now() - 60 * 60 * 1000);
  const mails: string[] = [];

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-email-proof-access-");
    db = createDb(tempDb.connectionString);
  }, 60_000);
  beforeEach(async () => {
    mails.length = 0;
    await db.delete(authUsers);
  });
  afterAll(async () => {
    await tempDb?.cleanup();
  });

  const post = (proof: boolean, path: string, body: object) =>
    betterAuth({
      baseURL: "http://localhost:3100",
      secret: "a-test-secret-with-enough-characters",
      database: drizzleAdapter(db, {
        provider: "pg",
        schema: { user: authUsers, session: authSessions, account: authAccounts, verification: authVerifications },
      }),
      emailAndPassword: { enabled: true },
      rateLimit: { enabled: false },
      plugins: proof
        ? [
            emailProofPlugin({
              since,
              sendMail: ({ text }) => void mails.push(text),
              revokeKeys: (userId) => revokeBoardApiKeysOfUser(db, userId),
            }),
          ]
        : [],
    }).handler(
      new Request(`http://localhost:3100/api/auth${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://localhost:3100" },
        body: JSON.stringify(body),
      }),
    );
  const signUp = (proof: boolean, email: string, password: string) =>
    post(proof, "/sign-up/email", { name: "Test", email, password });
  const newKey = async (email: string) => {
    const user = (await db.select().from(authUsers)).find((row) => row.email === email)!;
    return (await boardAuthService(db).createNamedBoardApiKey({ userId: user.id, name: "key", expiresAt: null })).token;
  };
  const keyWorks = async (token: string) => Boolean(await boardAuthService(db).findBoardApiKeyByToken(token));

  it("ends the key of a stranger who took the address before the switch", async () => {
    await signUp(false, "victim@example.com", "password-of-stranger");
    const token = await newKey("victim@example.com");
    expect(await keyWorks(token)).toBe(true);

    expect((await signUp(true, "victim@example.com", "password-of-owner")).status).toBe(200);
    expect(await keyWorks(token)).toBe(false);
  });

  it("ends a key from before the proof when the person proves the address", async () => {
    await signUp(true, "victim@example.com", "password-of-owner");
    const token = await newKey("victim@example.com");
    const otp = /Your code is (\d{6})/.exec(mails[0]!)![1]!;
    const proved = await post(true, "/email-proof/verify", { email: "victim@example.com", password: "password-of-owner", otp });
    expect(proved.status).toBe(200);
    expect(await keyWorks(token)).toBe(false);
    expect(await keyWorks(await newKey("victim@example.com"))).toBe(true);
  });

  it("ends at start the access of waiting accounts only", async () => {
    for (const email of ["waiting@example.com", "old@example.com", "proved@example.com"]) {
      await signUp(false, email, "a-test-password");
    }
    await db.update(authUsers).set({ createdAt: new Date(since.getTime() - 1000) }).where(eq(authUsers.email, "old@example.com"));
    await db.update(authUsers).set({ emailVerified: true }).where(eq(authUsers.email, "proved@example.com"));
    const tokens = [await newKey("waiting@example.com"), await newKey("old@example.com"), await newKey("proved@example.com")];

    expect(await endUnprovedAccess(db, since)).toEqual({ sessions: 1, keys: 1 });
    expect(await Promise.all(tokens.map(keyWorks))).toEqual([false, true, true]);
    expect(await db.select().from(authSessions)).toHaveLength(2);
    expect(await endUnprovedAccess(db, since)).toEqual({ sessions: 0, keys: 0 });
  });
});
