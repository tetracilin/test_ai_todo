import { describe, expect, it } from "vitest";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import {
  buildSignUpEmailDomainHooks,
  isSignUpEmailAllowed,
  parseSignUpEmailDomains,
} from "../auth/sign-up-email-domains.js";

const DOMAINS = ["example.com", "example.com.vn"];

describe("sign-up email domains", () => {
  it("reads the list and treats unset or blank as no limit", () => {
    expect(parseSignUpEmailDomains(" Example.com, @example.com.vn ")).toEqual(DOMAINS);
    expect(parseSignUpEmailDomains(undefined)).toEqual([]);
    expect(parseSignUpEmailDomains("  ")).toEqual([]);
  });

  it.each(["example", "example.com,", "*.example.com", "a@example.com", "example.com example.org"])(
    "refuses the wrong list %j instead of opening sign-up",
    (raw) => {
      expect(() => parseSignUpEmailDomains(raw)).toThrow("PAPERCLIP_AUTH_SIGN_UP_EMAIL_DOMAINS");
    },
  );

  it.each([
    ["a@example.com", true],
    ["A@EXAMPLE.COM.VN", true],
    ["a@evil-example.com", false],
    ["a@sub.example.com", false],
    ["a@example.com.evil.test", false],
    ["a@example.com@evil.test", false],
    ["example.com", false],
    ["@example.com", false],
  ])("%s -> %s", (email, allowed) => {
    expect(isSignUpEmailAllowed(email, DOMAINS)).toBe(allowed);
  });

  const createAuth = (domains: string[], user: Record<string, unknown>[] = []) => {
    const db = { user, session: [], account: [], verification: [] };
    const auth = betterAuth({
      baseURL: "http://localhost:3100",
      secret: "a-test-secret-with-enough-characters",
      database: memoryAdapter(db),
      emailAndPassword: { enabled: true },
      databaseHooks: buildSignUpEmailDomainHooks(domains),
    });
    const signUp = (email: string) =>
      auth.api.signUpEmail({ body: { name: "Test", email, password: "a-test-password" }, asResponse: true });
    return { auth, db, signUp };
  };

  it("creates an account only for an allowed domain and says which ones are allowed", async () => {
    const { db, signUp } = createAuth(DOMAINS);
    const refused = await signUp("a@evil-example.com");
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({
      code: "EMAIL_DOMAIN_NOT_ALLOWED",
      message: "Use an email address that ends with @example.com or @example.com.vn.",
    });
    expect(db.user).toHaveLength(0);
    expect((await signUp("a@example.com")).status).toBe(200);
    expect(db.user).toHaveLength(1);
  });

  it("keeps sign-in for an account that existed before the limit", async () => {
    const before = createAuth([]);
    expect((await before.signUp("old@other.test")).status).toBe(200);
    const limited = betterAuth({
      baseURL: "http://localhost:3100",
      secret: "a-test-secret-with-enough-characters",
      database: memoryAdapter(before.db),
      emailAndPassword: { enabled: true },
      databaseHooks: buildSignUpEmailDomainHooks(DOMAINS),
    });
    const signedIn = await limited.api.signInEmail({
      body: { email: "old@other.test", password: "a-test-password" },
      asResponse: true,
    });
    expect(signedIn.status).toBe(200);
  });
});
