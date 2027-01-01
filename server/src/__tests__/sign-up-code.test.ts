import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { emailOTP } from "better-auth/plugins";
import { readSignUpCode } from "../auth/secret-file.js";
import { buildSignUpProtection, WRONG_CODE_LIMIT, WRONG_CODE_WINDOW_MS } from "../auth/sign-up-code.js";

const CODE = "correct-horse-42";

describe("readSignUpCode", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "sign-up-code-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const file = (content: string) => {
    const path = join(dir, "code");
    writeFileSync(path, content);
    return path;
  };

  it("reads the code without the line end, and treats unset or blank as no code", () => {
    expect(readSignUpCode(file(`${CODE}\r\n`))).toBe(CODE);
    expect(readSignUpCode(undefined)).toBeUndefined();
    expect(readSignUpCode(" ")).toBeUndefined();
  });

  it("stops the server when the configured file is missing", () => {
    expect(() => readSignUpCode(join(dir, "absent"))).toThrow(/PAPERCLIP_AUTH_SIGN_UP_CODE_FILE.*ENOENT/);
  });

  it.each(["", "\n", "  \n", "elevenchars", " padded-code-1234"])(
    "stops the server on the unusable content %j and does not repeat it",
    (content) => {
      let message = "";
      try {
        readSignUpCode(file(content));
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toContain("PAPERCLIP_AUTH_SIGN_UP_CODE_FILE");
      if (content.trim()) expect(message).not.toContain(content.trim());
    },
  );
});

describe("sign-up code", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const createAuth = (code: string | undefined, db = { user: [], session: [], account: [], verification: [] } as Record<string, Record<string, unknown>[]>) => {
    let otp = "";
    const auth = betterAuth({
      baseURL: "http://localhost:3100",
      secret: "a-test-secret-with-enough-characters",
      database: memoryAdapter(db),
      emailAndPassword: { enabled: true },
      rateLimit: { enabled: false },
      // Stands for any other route that can create a user.
      plugins: [emailOTP({ sendVerificationOTP: async (data) => void (otp = data.otp) })],
      ...buildSignUpProtection({ domains: ["example.com"], code }),
    });
    const post = (path: string, body: Record<string, unknown>, ip = "203.0.113.1") =>
      auth.handler(
        new Request(`http://localhost:3100/api/auth${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: "http://localhost:3100", "x-forwarded-for": ip },
          body: JSON.stringify(body),
        }),
      );
    const signUp = (extra: Record<string, unknown> = {}, email = "a@example.com", ip?: string) =>
      post("/sign-up/email", { name: "Test", email, password: "a-test-password", ...extra }, ip);
    return { db, post, signUp, readOtp: () => otp };
  };

  it("changes nothing without a configured code", async () => {
    expect((await createAuth(undefined).signUp()).status).toBe(200);
  });

  it("creates an account with the right code and does not store the code", async () => {
    const { db, signUp } = createAuth(CODE);
    expect((await signUp({ signUpCode: ` ${CODE} ` })).status).toBe(200);
    expect(db.user).toHaveLength(1);
    expect(JSON.stringify(db)).not.toContain(CODE);
  });

  it.each([
    [{}, "SIGN_UP_CODE_REQUIRED"],
    [{ signUpCode: "" }, "SIGN_UP_CODE_REQUIRED"],
    [{ signUpCode: [CODE] }, "SIGN_UP_CODE_REQUIRED"],
    [{ signUpCode: "wrong-horse-4242" }, "SIGN_UP_CODE_WRONG"],
    [{ signUpCode: CODE.slice(0, -1) }, "SIGN_UP_CODE_WRONG"],
  ])("refuses %j and does not repeat the input", async (extra, code) => {
    const { db, signUp } = createAuth(CODE);
    const refused = await signUp(extra);
    const text = await refused.text();
    expect(refused.status).toBe(403);
    expect(JSON.parse(text).code).toBe(code);
    expect(text).not.toContain("horse");
    expect(db.user).toHaveLength(0);
  });

  it("does not show a person without the code which addresses have an account", async () => {
    const { signUp } = createAuth(CODE);
    await signUp({ signUpCode: CODE });
    expect(await (await signUp()).text()).toBe(await (await signUp({}, "unknown@example.com")).text());
  });

  it("guards every other route that creates a user", async () => {
    const { db, post, readOtp } = createAuth(CODE);
    const signIn = async (extra = {}) => {
      await post("/email-otp/send-verification-otp", { email: "b@example.com", type: "sign-in" });
      return post("/sign-in/email-otp", { email: "b@example.com", otp: readOtp(), ...extra });
    };
    expect((await signIn()).status).toBe(403);
    expect(db.user).toHaveLength(0);
    expect((await signIn({ signUpCode: CODE })).status).toBe(200);
  });

  it("still applies the domain rule", async () => {
    const refused = await createAuth(CODE).signUp({ signUpCode: CODE }, "a@other.test");
    expect((await refused.json()).code).toBe("EMAIL_DOMAIN_NOT_ALLOWED");
  });

  it("pauses sign-up after too many wrong codes, from any address, and opens it again later", async () => {
    const { signUp, post } = createAuth(CODE);
    expect((await signUp({ signUpCode: CODE }, "old@example.com")).status).toBe(200);
    for (let i = 0; i < WRONG_CODE_LIMIT; i += 1) {
      expect((await signUp({ signUpCode: `wrong-code-${i}` }, "a@example.com", `198.51.100.${i}`)).status).toBe(403);
    }
    expect((await signUp({ signUpCode: CODE }, "a@example.com", "192.0.2.1")).status).toBe(429);
    expect((await post("/sign-in/email", { email: "old@example.com", password: "a-test-password" })).status).toBe(200);

    vi.setSystemTime(Date.now() + WRONG_CODE_WINDOW_MS);
    expect((await signUp({ signUpCode: CODE })).status).toBe(200);
  });

  it("does not count a missing code as a guess", async () => {
    const { signUp } = createAuth(CODE);
    for (let i = 0; i <= WRONG_CODE_LIMIT; i += 1) await signUp();
    expect((await signUp({ signUpCode: CODE })).status).toBe(200);
  });

  it("never asks an existing account for the code at sign-in", async () => {
    const before = createAuth(undefined);
    await before.signUp();
    const signedIn = await createAuth(CODE, before.db).post("/sign-in/email", {
      email: "a@example.com",
      password: "a-test-password",
    });
    expect(signedIn.status).toBe(200);
  });
});
