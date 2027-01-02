import { createHash, timingSafeEqual } from "node:crypto";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { logger } from "../middleware/logger.js";
import { buildSignUpEmailDomainHooks } from "./sign-up-email-domains.js";

export const WRONG_CODE_LIMIT = 30;
export const WRONG_CODE_WINDOW_MS = 15 * 60 * 1000;

const digest = (value: string) => createHash("sha256").update(value).digest();

/**
 * Returns the check for one request body.
 *
 * Wrong codes are counted for the whole server, not per address: behind the web proxy all
 * people can share one address, and an address in a header can be invented. The count is
 * separate from the Better Auth limiter, so it also works when that one is off. After the
 * limit, sign-up pauses for everybody, also with the right code, until the window ends.
 * Sign-in is not affected.
 */
export function createSignUpCodeCheck(code: string) {
  const expected = digest(code);
  let wrong = 0;
  let windowEndsAt = 0;

  return (body: unknown): void => {
    const now = Date.now();
    if (now >= windowEndsAt) wrong = 0;
    if (wrong >= WRONG_CODE_LIMIT) {
      throw new APIError("TOO_MANY_REQUESTS", {
        code: "SIGN_UP_CODE_TOO_MANY_ATTEMPTS",
        message: "Too many wrong sign-up codes were entered. Try again in 15 minutes.",
      });
    }
    const given = (body as { signUpCode?: unknown } | null | undefined)?.signUpCode;
    if (typeof given !== "string" || !given.trim()) {
      throw new APIError("FORBIDDEN", {
        code: "SIGN_UP_CODE_REQUIRED",
        message: "Enter the sign-up code that you received with your invitation.",
      });
    }
    // Equal-length digests, so the time does not depend on the code or on its length.
    if (timingSafeEqual(digest(given.trim()), expected)) return;
    if (wrong === 0) windowEndsAt = now + WRONG_CODE_WINDOW_MS;
    wrong += 1;
    if (wrong === WRONG_CODE_LIMIT) {
      logger.warn({ limit: WRONG_CODE_LIMIT }, "Sign-up is paused: too many wrong sign-up codes");
    }
    throw new APIError("FORBIDDEN", {
      code: "SIGN_UP_CODE_WRONG",
      message: "This sign-up code is not correct. Check it and try again.",
    });
  };
}

/**
 * All rules for a new account. They are checked twice on purpose: before the sign-up route
 * runs, so a refused person cannot find out which addresses have an account, and when the
 * account row is made, so no other Better Auth route can go around them. With a code, a row
 * made without a request body is refused. Direct inserts by the server do not pass here.
 */
export function buildSignUpProtection(input: { domains: readonly string[]; code: string | undefined }) {
  const checkDomain = buildSignUpEmailDomainHooks(input.domains).user.create.before;
  const checkCode = input.code ? createSignUpCodeCheck(input.code) : () => undefined;
  return {
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        if (!ctx.path?.startsWith("/sign-up")) return;
        checkCode(ctx.body);
        // Before the route too: a known address outside the domains must not get another answer.
        if (typeof ctx.body?.email === "string") await checkDomain(ctx.body);
      }),
    },
    databaseHooks: {
      user: {
        create: {
          before: async (user: { email: string }, ctx?: { body?: unknown } | null) => {
            checkCode(ctx?.body);
            await checkDomain(user);
          },
        },
      },
    },
  };
}
