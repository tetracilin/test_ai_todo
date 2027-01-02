import { APIError, createAuthEndpoint, createAuthMiddleware, formCsrfMiddleware } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { emailOTP } from "better-auth/plugins";
import type { BetterAuthPlugin, User } from "better-auth/types";
import { z } from "zod";
import { logger } from "../middleware/logger.js";
import type { SendMail } from "./mail.js";

export const EMAIL_CODE_MINUTES = 10;
export const EMAIL_CODE_ATTEMPTS = 5;
export const MAILS_PER_ADDRESS = 5;
export const MAILS_IN_TOTAL = 100;
export const MAIL_WINDOW_MS = 60 * 60 * 1000;

/** Runs the jobs of one address one after the other, so a check and its write belong together. */
function createAddressLock() {
  const tails = new Map<string, Promise<unknown>>();
  return async <T>(email: string, job: () => Promise<T>): Promise<T> => {
    const run = (tails.get(email) ?? Promise.resolve()).then(job);
    const tail = run.catch(() => undefined);
    tails.set(email, tail);
    try {
      return await run;
    } finally {
      if (tails.get(email) === tail) tails.delete(email);
    }
  };
}

/** Limits mail for each address and for the server, also when the Better Auth limiter is off. */
export function createMailLimit() {
  const windows = new Map<string, { count: number; endsAt: number }>();
  /** Takes one mail for this address, or refuses. */
  const take = (email: string) => {
    const now = Date.now();
    for (const [key, entry] of windows) if (now >= entry.endsAt) windows.delete(key);
    const limits = [["", MAILS_IN_TOTAL], [email, MAILS_PER_ADDRESS]] as const;
    if (limits.some(([key, max]) => (windows.get(key)?.count ?? 0) >= max)) {
      throw new APIError("TOO_MANY_REQUESTS", {
        code: "TOO_MANY_EMAIL_CODES",
        message: "Too many codes were requested. Try again in one hour.",
      });
    }
    for (const [key] of limits) {
      const entry = windows.get(key) ?? { count: 0, endsAt: now + MAIL_WINDOW_MS };
      entry.count += 1;
      windows.set(key, entry);
      if (key === "" && entry.count === MAILS_IN_TOTAL) {
        logger.warn({ limit: MAILS_IN_TOTAL }, "New accounts are paused: too many account mails in one hour");
      }
    }
  };
  /** Gives back a mail that was taken but not sent. */
  const giveBack = (email: string) => {
    for (const key of ["", email]) {
      const entry = windows.get(key);
      if (entry && entry.count > 0) entry.count -= 1;
    }
  };
  return { take, giveBack };
}

/**
 * Proof of the email address for new accounts.
 *
 * An account that was made at or after `since` and has no verified address cannot get a
 * session. The rule is in the hook that makes the session row, so it holds for every way to
 * sign in, and a session from before the switch is not accepted either. Older accounts need no
 * proof. The server itself writes `createdAt`, and no route can change it, so a new account
 * cannot look old.
 *
 * The address lock is in the memory of this process. Two servers on one database would need
 * a lock in the database.
 *
 * The codes come from the Better Auth email OTP plugin. Its functions are called from here
 * and the plugin is not registered, because its public routes would also allow sign-in
 * without a password and mail to any address on request of a stranger.
 */
export function emailProofPlugin(options: {
  since: Date;
  sendMail: SendMail;
  /** Ends the keys that work without a session. */
  revokeKeys: (userId: string) => Promise<void>;
}) {
  const otp = emailOTP({
    expiresIn: EMAIL_CODE_MINUTES * 60,
    allowedAttempts: EMAIL_CODE_ATTEMPTS,
    storeOTP: "encrypted",
    sendVerificationOTP: async () => undefined, // Mail is sent by `sendCode`.
  });
  const withAddressLock = createAddressLock();
  const mailLimit = createMailLimit();
  const needsProof = (user: Pick<User, "emailVerified" | "createdAt">) =>
    !user.emailVerified && new Date(user.createdAt) >= options.since;

  const endAccess = async (adapter: { deleteUserSessions: (userId: string) => Promise<void> }, userId: string) => {
    await adapter.deleteUserSessions(userId);
    await options.revokeKeys(userId);
  };

  // Takes the mail before the account row is made. Otherwise a person gets an account but no mail.
  const beforeSignUp = createAuthMiddleware(async (ctx) => {
    if (typeof ctx.body?.email === "string") mailLimit.take(ctx.body.email.toLowerCase());
  });

  const afterSignUpOrSignIn = createAuthMiddleware(async (ctx) => {
    const { internalAdapter, password, returned } = ctx.context;
    const isSignUp = ctx.path === "/sign-up/email";
    const refusedForProof = returned instanceof Error && (returned as APIError).body?.code === "EMAIL_NOT_VERIFIED";
    const email = String(ctx.body?.email).toLowerCase();
    if (isSignUp && returned instanceof Error) return mailLimit.giveBack(email);
    if (!isSignUp && !refusedForProof) return;
    if (!isSignUp) mailLimit.take(email); // A sign-up took its mail before the route.

    // A sign-up for an address that waits for its proof replaces the password. Otherwise a
    // stranger could take the address first and then share the account with its real owner.
    if (isSignUp) {
      const madeNow = (returned as { user?: { id?: string } } | undefined)?.user?.id;
      const hash = await password.hash(ctx.body.password);
      await withAddressLock(email, async () => {
        const user = (await internalAdapter.findUserByEmail(email))?.user;
        if (!user || user.id === madeNow || !needsProof(user)) return;
        await endAccess(internalAdapter, user.id);
        await internalAdapter.updatePassword(user.id, hash);
        await internalAdapter.updateUser(user.id, { name: ctx.body.name });
      });
    }

    const user = (await internalAdapter.findUserByEmail(email))?.user;
    if (!user) return;
    // One fixed answer: the user row of the library differs between a new and a known address.
    const answer = isSignUp ? ctx.json({ token: null }) : undefined;
    if (!needsProof(user)) {
      options.sendMail({
        to: email,
        subject: "You already have an account",
        text:
          "Somebody tried to create an account with this email address. You already have an account, so nothing changed.\n\n" +
          "If it was you, sign in with your password. If it was not you, ignore this message.\n",
      });
      return answer;
    }
    const code = await otp.endpoints.createVerificationOTP({
      context: ctx.context,
      body: { email, type: "email-verification" },
    });
    options.sendMail({
      to: email,
      subject: "Your code to confirm your email address",
      text:
        `Your code is ${code}\n\nEnter it on the page where you created your account. ` +
        `It is valid for ${EMAIL_CODE_MINUTES} minutes.\n\nIf you did not create an account, ignore this message.\n`,
    });
    return answer;
  });

  // A session can be older than the switch. It must not open the app either.
  const afterGetSession = createAuthMiddleware(async (ctx) => {
    const user = (ctx.context.returned as { user?: User } | null | undefined)?.user;
    if (user && needsProof(user)) return ctx.json(null);
  });

  return {
    id: "email-proof",
    init: () => ({
      options: {
        // Without a session at sign-up, Better Auth does not say that an address is known.
        emailAndPassword: { enabled: true, autoSignIn: false },
        databaseHooks: {
          session: {
            create: {
              before: async (session, ctx) => {
                const user = await ctx?.context.internalAdapter.findUserById(session.userId);
                if (user && !needsProof(user)) return;
                throw new APIError("FORBIDDEN", {
                  code: "EMAIL_NOT_VERIFIED",
                  message: "Confirm your email address first. Enter the code that we sent to it.",
                });
              },
            },
          },
        },
      },
    }),
    // The general limit is much higher, and each request hashes a password.
    rateLimit: [{ pathMatcher: (path) => path === "/email-proof/verify", window: 10, max: 3 }],
    hooks: {
      before: [{ matcher: (ctx) => ctx.path === "/sign-up/email", handler: beforeSignUp }],
      after: [
        { matcher: (ctx) => ctx.path === "/sign-up/email" || ctx.path === "/sign-in/email", handler: afterSignUpOrSignIn },
        { matcher: (ctx) => ctx.path === "/get-session", handler: afterGetSession },
      ],
    },
    endpoints: {
      /**
       * Needs the password and the code. The code shows control of the mailbox, and the password
       * shows that this person made the account. A wrong password gives the answer of a wrong code.
       */
      verifyEmailProof: createAuthEndpoint(
        "/email-proof/verify",
        {
          method: "POST",
          use: [formCsrfMiddleware],
          body: z.object({ email: z.string(), password: z.string(), otp: z.string() }),
        },
        async (ctx) => {
          const { internalAdapter, password } = ctx.context;
          const email = ctx.body.email.toLowerCase();
          const findWaiting = async () => {
            const found = await internalAdapter.findUserByEmail(email, { includeAccounts: true });
            const hash = found?.accounts.find((account) => account.providerId === "credential")?.password;
            return found && hash && needsProof(found.user) ? { user: found.user, hash } : undefined;
          };
          const refuse = () => new APIError("BAD_REQUEST", { code: "INVALID_OTP", message: "Invalid OTP" });

          // The slow password check is outside the lock, so wrong requests cannot hold up the owner.
          const checked = await findWaiting();
          const mayProve = checked
            ? await password.verify({ hash: checked.hash, password: ctx.body.password })
            : void (await password.hash(ctx.body.password)); // Same work for an unknown address.
          if (!checked || !mayProve) throw refuse();

          return withAddressLock(email, async () => {
            // A newer sign-up can have replaced the password since the check.
            const found = await findWaiting();
            if (!found || found.user.id !== checked.user.id || found.hash !== checked.hash) throw refuse();

            // A session or key from before the proof can belong to somebody else. It would work again after
            // the proof, so it must end first. Nobody can get a new one before the code is accepted.
            await endAccess(internalAdapter, found.user.id);
            await otp.endpoints.verifyEmailOTP({
              context: ctx.context,
              headers: ctx.headers ?? new Headers(),
              body: { email, otp: ctx.body.otp.trim() },
            });
            const session = await internalAdapter.createSession(found.user.id);
            await setSessionCookie(ctx, { session, user: { ...found.user, emailVerified: true } });
            return ctx.json({ status: true });
          });
        },
      ),
    },
  } satisfies BetterAuthPlugin;
}
