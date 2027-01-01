import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { buildBetterAuthSessionOptions, resolveBetterAuthSessionFromHeaders } from "../auth/better-auth.js";

const HOUR = 60 * 60 * 1000;

type SessionOptions = NonNullable<Parameters<typeof betterAuth>[0]["session"]>;

describe("login session limit", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-31T08:00:00.000Z") });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const createAuth = (session: SessionOptions) =>
    betterAuth({
      baseURL: "http://localhost:3100",
      secret: "a-test-secret-with-enough-characters",
      database: memoryAdapter({ user: [], session: [], account: [], verification: [] }),
      emailAndPassword: { enabled: true },
      session,
    });

  const signInHeaders = async (auth: ReturnType<typeof createAuth>) => {
    const signedUp = await auth.api.signUpEmail({
      body: { name: "Test", email: "test@example.test", password: "a-test-password" },
      asResponse: true,
    });
    return new Headers({
      cookie: signedUp.headers.getSetCookie().map((cookie) => cookie.split(";")[0]).join("; "),
    });
  };

  const expectLoginEndsAtEightHours = async (auth: ReturnType<typeof createAuth>, headers: Headers) => {
    const signedIn = async () => (await resolveBetterAuthSessionFromHeaders(auth, headers)) !== null;

    for (let hour = 0; hour < 8; hour += 1) {
      expect(await signedIn(), `hour ${hour}`).toBe(true);
      vi.setSystemTime(Date.now() + HOUR);
    }
    vi.setSystemTime(Date.now() + 1000);
    expect(await signedIn()).toBe(false);
  };

  it("ends 8 hours after sign-in, also when the person keeps working", async () => {
    const auth = createAuth(buildBetterAuthSessionOptions());
    await expectLoginEndsAtEightHours(auth, await signInHeaders(auth));
  });

  it("never extends the login when use is older than updateAge", async () => {
    const auth = createAuth({ ...buildBetterAuthSessionOptions(), updateAge: 60 });
    await expectLoginEndsAtEightHours(auth, await signInHeaders(auth));
  });
});
