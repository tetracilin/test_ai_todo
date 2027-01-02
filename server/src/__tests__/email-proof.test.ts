import { createServer, type Server } from "node:net";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import {
  createMailLimit,
  EMAIL_CODE_ATTEMPTS,
  EMAIL_CODE_MINUTES,
  emailProofPlugin,
  MAIL_WINDOW_MS,
  MAILS_IN_TOTAL,
  MAILS_PER_ADDRESS,
} from "../auth/email-proof.js";
import { parseEmailProofSince, readEmailProof, readMailSettings } from "../auth/email-proof-settings.js";
import { resolveBetterAuthSessionFromHeaders } from "../auth/better-auth.js";
import { createMailer } from "../auth/mail.js";
import { buildSignUpProtection } from "../auth/sign-up-code.js";
import { logger } from "../middleware/logger.js";

const SMTP_PASSWORD = "fake-smtp-password";

/** A mail server for the test: it accepts every login and keeps the mails. */
function startFakeSmtp(mails: { to: string; text: string }[], commands: string[]) {
  const server = createServer((socket) => {
    let to = "";
    let data: string | null = null;
    let buffer = "";
    const say = (line: string) => socket.write(`${line}\r\n`);
    socket.on("error", () => undefined);
    say("220 fake");
    socket.on("data", (chunk) => {
      buffer += chunk.toString();
      for (let end = buffer.indexOf("\r\n"); end >= 0; end = buffer.indexOf("\r\n")) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (data !== null) {
          if (line === ".") {
            mails.push({ to, text: data });
            data = null;
            say("250 ok");
          } else data += `${line}\n`;
          continue;
        }
        commands.push(line);
        if (/^EHLO/i.test(line)) socket.write("250-fake\r\n250 AUTH PLAIN\r\n");
        else if (/^AUTH/i.test(line)) say("235 ok");
        else if (/^RCPT TO:<(.*)>/i.test(line)) {
          to = /<(.*)>/.exec(line)![1]!;
          say("250 ok");
        } else if (/^DATA/i.test(line)) {
          data = "";
          say("354 go");
        } else if (/^QUIT/i.test(line)) {
          say("221 bye");
          socket.end();
        } else say(/^STARTTLS/i.test(line) ? "502 no" : "250 ok");
      }
    });
  });
  return new Promise<Server>((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

describe("email proof settings", () => {
  const now = new Date("2027-01-02T12:00:00Z");

  it("is off when it is not set", () => {
    expect(parseEmailProofSince(undefined, now)).toBeUndefined();
    expect(parseEmailProofSince(" ", now)).toBeUndefined();
    expect(parseEmailProofSince("2027-01-02T08:00:00Z", now)).toEqual(new Date("2027-01-02T08:00:00Z"));
  });

  it.each(["true", "2027-01-02", "2027-13-02T08:00:00Z", "2026-02-30T08:00:00Z", "2026-02-29T08:00Z", "2027-01-02T08:00:00", "2027-01-02T12:00:01Z"])(
    "stops the server on %j",
    (raw) => {
      expect(() => parseEmailProofSince(raw, now)).toThrow("PAPERCLIP_AUTH_EMAIL_PROOF_SINCE");
    },
  );

  it("stops the server when one mail setting is missing or wrong", () => {
    const dir = mkdtempSync(join(tmpdir(), "smtp-"));
    try {
      const file = join(dir, "password");
      writeFileSync(file, `${SMTP_PASSWORD}\n`);
      const env = {
        PAPERCLIP_SMTP_HOST: "smtp.example.com",
        PAPERCLIP_SMTP_USER: "mailer",
        PAPERCLIP_SMTP_PASSWORD_FILE: file,
        PAPERCLIP_SMTP_FROM: "Paperclip <no-reply@example.com>",
      };
      expect(readMailSettings(env)).toMatchObject({ port: 587, password: SMTP_PASSWORD });
      const withProof = { ...env, PAPERCLIP_AUTH_EMAIL_PROOF_SINCE: "2026-01-02T08:00:00Z" };
      expect(readEmailProof(withProof, "a-shared-code")).toMatchObject({ since: new Date("2026-01-02T08:00:00Z") });
      expect(() => readEmailProof(withProof, undefined)).toThrow("PAPERCLIP_AUTH_SIGN_UP_CODE_FILE");
      expect(readEmailProof(env, undefined)).toBeUndefined();
      for (const name of Object.keys(env)) expect(() => readMailSettings({ ...env, [name]: "" })).toThrow(name);
      expect(() => readMailSettings({ ...env, PAPERCLIP_SMTP_PORT: "0" })).toThrow("PAPERCLIP_SMTP_PORT");
      expect(() => readMailSettings({ ...env, PAPERCLIP_SMTP_FROM: "nobody" })).toThrow("PAPERCLIP_SMTP_FROM");
      writeFileSync(file, "");
      expect(() => readMailSettings(env)).toThrow("PAPERCLIP_SMTP_PASSWORD_FILE");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("email proof", () => {
  const mails: { to: string; text: string }[] = [];
  const commands: string[] = [];
  let smtp: Server;

  beforeEach(async () => {
    mails.length = 0;
    commands.length = 0;
    smtp = await startFakeSmtp(mails, commands);
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-01-02T12:00:00Z") });
  });
  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await new Promise((resolve) => smtp.close(resolve));
  });

  type Row = Record<string, unknown>;
  const createAuth = (options: { proof: boolean; allowPlainText?: boolean; rateLimit?: boolean }, db = { user: [] as Row[], session: [] as Row[], account: [] as Row[], verification: [] as Row[] }) => {
    const sendMail = createMailer(
      {
        host: "127.0.0.1",
        port: (smtp.address() as AddressInfo).port,
        user: "mailer",
        password: SMTP_PASSWORD,
        from: "no-reply@example.com",
      },
      { allowPlainText: options.allowPlainText ?? true },
    );
    const auth = betterAuth({
      baseURL: "http://localhost:3100",
      secret: "a-test-secret-with-enough-characters",
      database: memoryAdapter(db),
      emailAndPassword: { enabled: true, requireEmailVerification: false, disableSignUp: false },
      rateLimit: { enabled: options.rateLimit ?? false },
      ...buildSignUpProtection({ domains: ["example.com"], code: undefined }),
      plugins: options.proof ? [emailProofPlugin({ since: new Date("2027-01-02T11:00:00Z"), sendMail, revokeKeys: async () => undefined })] : [],
    });
    const post = (path: string, body: Row) =>
      auth.handler(
        new Request(`http://localhost:3100/api/auth${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: "http://localhost:3100", "x-forwarded-for": "203.0.113.7" },
          body: JSON.stringify(body),
        }),
      );
    return {
      auth,
      db,
      post,
      signUp: (email = "a@example.com", password = "a-test-password", extra: Row = {}) =>
        post("/sign-up/email", { name: "Test", email, password, ...extra }),
      signIn: (email = "a@example.com", password = "a-test-password") => post("/sign-in/email", { email, password }),
      verify: (otp: string, email = "a@example.com", password = "a-test-password") =>
        post("/email-proof/verify", { email, password, otp }),
    };
  };
  const mailNumber = async (count: number) => {
    await vi.waitFor(() => expect(mails).toHaveLength(count), { timeout: 5000 });
    return mails[count - 1]!;
  };
  const codeOf = (mail: { text: string }) => /Your code is (\d{6})/.exec(mail.text)![1]!;
  const codeIn = async (response: Response) => ((await response.json()) as { code?: string }).code;
  const wrong = (code: string) => (code === "000000" ? "111111" : "000000");

  it("gives a session only after the code from the mail", async () => {
    const { db, signUp, signIn, verify } = createAuth({ proof: true });
    const signedUp = await signUp();
    expect(signedUp.status).toBe(200);
    expect(signedUp.headers.getSetCookie()).toEqual([]);
    const mail = await mailNumber(1);
    expect(mail.to).toBe("a@example.com");

    const refused = await signIn();
    expect([refused.status, await codeIn(refused)]).toEqual([403, "EMAIL_NOT_VERIFIED"]);
    expect(db.session).toHaveLength(0);

    // Sign-in with the right password sent a new code, and only the newest one is valid.
    const proved = await verify(codeOf(await mailNumber(2)));
    expect(proved.status).toBe(200);
    expect(proved.headers.getSetCookie().join()).toContain("session_token=");
    expect(db.session).toHaveLength(1);
    expect((await signIn()).status).toBe(200);
  });

  it("does not store the code in clear text and never logs it or the mail password", async () => {
    const written: unknown[] = [];
    for (const target of [console, logger] as unknown as Record<string, (...args: unknown[]) => void>[]) {
      for (const level of ["debug", "info", "warn", "error"]) {
        vi.spyOn(target, level).mockImplementation((...args) => void written.push(...args));
      }
    }
    const { db, signUp, verify } = createAuth({ proof: true });
    await signUp();
    const code = codeOf(await mailNumber(1));
    expect(JSON.stringify(db.verification)).not.toContain(code);
    await verify(wrong(code));
    await verify(code);
    await signUp();
    await mailNumber(2);
    expect(JSON.stringify(written)).not.toMatch(new RegExp(`${code}|${SMTP_PASSWORD}`));
  });

  it("keeps an account that existed before the switch working without proof", async () => {
    const before = createAuth({ proof: false });
    vi.setSystemTime(new Date("2027-01-02T10:59:59Z"));
    await before.signUp("old@example.com");
    vi.setSystemTime(new Date("2027-01-02T12:00:00Z"));
    const { db, signIn } = createAuth({ proof: true }, before.db);
    expect(db.user[0]!.emailVerified).toBe(false);
    expect((await signIn("old@example.com")).status).toBe(200);
    expect(mails).toHaveLength(0);
  });

  it("asks for proof when the account was made after the date while the switch was off", async () => {
    const before = createAuth({ proof: false });
    const cookie = (await before.signUp()).headers.getSetCookie().map((entry) => entry.split(";")[0]).join("; ");
    const session = (auth: typeof before.auth) => resolveBetterAuthSessionFromHeaders(auth, new Headers({ cookie }));
    expect(await session(before.auth)).not.toBeNull();

    const after = createAuth({ proof: true }, before.db);
    expect((await after.signIn()).status).toBe(403);
    expect(await session(after.auth)).toBeNull();
    expect((await after.verify(codeOf(await mailNumber(1)))).status).toBe(200);
    // The session from before the proof stays closed; only the one of the proof is left.
    expect(await session(after.auth)).toBeNull();
    expect(after.db.session).toHaveLength(1);
  });

  it("ends the session of a stranger who took the address while the switch was off", async () => {
    const before = createAuth({ proof: false });
    const signedUp = await before.signUp("a@example.com", "password-of-stranger");
    const cookie = signedUp.headers.getSetCookie().map((entry) => entry.split(";")[0]).join("; ");
    expect(before.db.session).toHaveLength(1);

    const { auth, db, signUp, verify } = createAuth({ proof: true }, before.db);
    await signUp("a@example.com", "password-of-owner");
    const code = codeOf(await mailNumber(1));
    expect(db.session).toHaveLength(0);
    expect((await verify(code, "a@example.com", "password-of-owner")).status).toBe(200);
    expect(await resolveBetterAuthSessionFromHeaders(auth, new Headers({ cookie }))).toBeNull();
  });

  it("does not let a new account say that it is old or proved", async () => {
    const { db, signUp, signIn } = createAuth({ proof: true });
    await signUp("a@example.com", "a-test-password", { createdAt: "2020-01-01T00:00:00Z", emailVerified: true });
    expect(db.user[0]!.emailVerified).toBe(false);
    expect((await signIn()).status).toBe(403);
  });

  it("ends a code after 10 minutes", async () => {
    const { signUp, verify } = createAuth({ proof: true });
    await signUp();
    const code = codeOf(await mailNumber(1));
    expect(EMAIL_CODE_MINUTES).toBe(10);
    vi.setSystemTime(Date.now() + 10 * 60_000 + 1000);
    expect(await codeIn(await verify(code))).toBe("OTP_EXPIRED");
  });

  it("ends a code after too many wrong attempts", async () => {
    const { signUp, verify } = createAuth({ proof: true });
    await signUp();
    const code = codeOf(await mailNumber(1));
    for (let i = 0; i < EMAIL_CODE_ATTEMPTS; i += 1) expect(await codeIn(await verify(wrong(code)))).toBe("INVALID_OTP");
    expect((await verify(code)).status).toBe(403);
    expect((await verify(code)).status).toBe(400);
  });

  it("limits the mails to one address", async () => {
    const { signUp, signIn } = createAuth({ proof: true });
    for (let i = 1; i < MAILS_PER_ADDRESS; i += 1) expect((await signUp()).status).toBe(200);
    expect((await signIn()).status).toBe(403);
    expect(await codeIn(await signIn())).toBe("TOO_MANY_EMAIL_CODES");
    expect(await codeIn(await signUp())).toBe("TOO_MANY_EMAIL_CODES");
    await mailNumber(MAILS_PER_ADDRESS);
    vi.setSystemTime(Date.now() + MAIL_WINDOW_MS);
    expect((await signUp()).status).toBe(200);
    await mailNumber(MAILS_PER_ADDRESS + 1);
  });

  it("limits the mails to all addresses together and warns", () => {
    const warned = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const limit = createMailLimit();
    for (let i = 0; i < MAILS_IN_TOTAL; i += 1) limit.take(`p${i}@example.com`);
    expect(() => limit.take("last@example.com")).toThrow("Too many codes");
    limit.giveBack("p0@example.com");
    expect(() => limit.take("last@example.com")).not.toThrow();
    expect(() => limit.take("other@example.com")).toThrow("Too many codes");
    expect(warned).toHaveBeenCalled();
    vi.setSystemTime(Date.now() + MAIL_WINDOW_MS);
    expect(() => limit.take("last@example.com")).not.toThrow();
  });

  it("makes no account when no mail can be sent to it", async () => {
    vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const { db, signUp } = createAuth({ proof: true });
    for (let i = 0; i < MAILS_PER_ADDRESS; i += 1) await signUp();
    db.user.length = 0;
    expect(await codeIn(await signUp())).toBe("TOO_MANY_EMAIL_CODES");
    expect(db.user).toHaveLength(0);
  });

  it("makes an account only for sign-ups that get a mail, also when they arrive together", async () => {
    vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const { db, signUp } = createAuth({ proof: true });
    for (let i = 1; i < MAILS_PER_ADDRESS; i += 1) await signUp();
    db.user.length = 0;
    const answers = await Promise.all([signUp(), signUp()]);
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 429]);
    await mailNumber(MAILS_PER_ADDRESS);
  });

  it("does not count a sign-up that failed", async () => {
    const { signUp } = createAuth({ proof: true });
    for (let i = 0; i <= MAILS_PER_ADDRESS; i += 1) expect((await signUp("a@example.com", "short")).status).toBe(400);
    expect((await signUp()).status).toBe(200);
  });

  it("lets one client try only a few codes in a short time", async () => {
    const { verify } = createAuth({ proof: true, rateLimit: true });
    const answers = [];
    for (let i = 0; i < 4; i += 1) answers.push((await verify("000000")).status);
    expect(answers).toEqual([400, 400, 400, 429]);
  });

  it("does not let wrong requests hold up the owner", async () => {
    const { auth, signUp, verify } = createAuth({ proof: true });
    await signUp();
    const code = codeOf(await mailNumber(1));
    const { password } = await auth.$context;
    const check = password.verify;
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    password.verify = async (input) => {
      if (input.password === "password-of-stranger") await held;
      return check(input);
    };
    const wrongRequest = verify("000000", "a@example.com", "password-of-stranger");
    expect((await verify(code)).status).toBe(200);
    release();
    expect(await codeIn(await wrongRequest)).toBe("INVALID_OTP");
  });

  it("refuses the code when a newer sign-up replaced the password during the check", async () => {
    const { auth, db, signUp, verify } = createAuth({ proof: true });
    await signUp("a@example.com", "password-of-owner");
    const code = codeOf(await mailNumber(1));
    const { password } = await auth.$context;
    const check = password.verify;
    password.verify = async (input) => {
      password.verify = check;
      const right = await check(input);
      // The moment after the password is replaced and before the new code ends the old one.
      db.account[0]!.password = await password.hash("password-of-stranger");
      return right;
    };
    expect(await codeIn(await verify(code, "a@example.com", "password-of-owner"))).toBe("INVALID_OTP");
    expect(db.user[0]!.emailVerified).toBe(false);
  });

  it("gives the same answer for a new and for a known address, and tells only the owner", async () => {
    const { signUp, verify } = createAuth({ proof: true });
    await signUp();
    await verify(codeOf(await mailNumber(1)));
    const known = await signUp();
    expect((await mailNumber(2)).text).toContain("You already have an account");
    const fresh = await signUp("new@example.com");
    expect([fresh.status, await fresh.text()]).toEqual([known.status, await known.text()]);
  });

  it("does not show a known address outside the allowed domains", async () => {
    const before = createAuth({ proof: false });
    await before.signUp();
    before.db.user[0]!.email = "a@other.test";
    const { signUp } = createAuth({ proof: true }, before.db);
    expect(await codeIn(await signUp("a@other.test"))).toBe("EMAIL_DOMAIN_NOT_ALLOWED");
    expect(await codeIn(await signUp("b@other.test"))).toBe("EMAIL_DOMAIN_NOT_ALLOWED");
  });

  it("does not share an account with a stranger who signed up with the address first", async () => {
    const { signUp, signIn, verify } = createAuth({ proof: true });
    await signUp("a@example.com", "password-of-stranger");
    await mailNumber(1);
    await signUp("a@example.com", "password-of-owner");
    const code = codeOf(await mailNumber(2));
    expect(await codeIn(await verify(code, "a@example.com", "password-of-stranger"))).toBe("INVALID_OTP");
    expect((await verify(code, "a@example.com", "password-of-owner")).status).toBe(200);
    expect((await signIn("a@example.com", "password-of-stranger")).status).toBe(401);
  });

  it("never changes the password of a proved account through sign-up", async () => {
    const { signUp, signIn, verify } = createAuth({ proof: true });
    await signUp();
    await verify(codeOf(await mailNumber(1)));
    await signUp("a@example.com", "password-of-stranger");
    expect((await signIn()).status).toBe(200);
    expect((await signIn("a@example.com", "password-of-stranger")).status).toBe(401);
  });

  it("does not open the other routes of the email OTP plugin", async () => {
    const { post } = createAuth({ proof: true });
    for (const path of ["/email-otp/send-verification-otp", "/email-otp/verify-email", "/sign-in/email-otp", "/email-otp/reset-password"]) {
      expect((await post(path, {})).status).toBe(404);
    }
  });

  it("sends nothing to a mail server without encryption", async () => {
    const logged = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    await createAuth({ proof: true, allowPlainText: false }).signUp();
    await vi.waitFor(() => expect(logged).toHaveBeenCalled(), { timeout: 5000 });
    expect(commands.some((line) => /^(AUTH|RCPT)/i.test(line))).toBe(false);
    expect(mails).toHaveLength(0);
    expect(JSON.stringify(logged.mock.calls)).not.toContain("a@example.com");
  });
});
