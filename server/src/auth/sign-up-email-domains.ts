import { APIError } from "better-auth/api";

const DOMAIN_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/**
 * Reads PAPERCLIP_AUTH_SIGN_UP_EMAIL_DOMAINS: a comma-separated list such as
 * `example.com,example.org`. Unset or blank means no limit. A wrong entry stops the
 * server, because ignoring it could open sign-up to everybody.
 */
export function parseSignUpEmailDomains(raw: string | undefined): string[] {
  if (!raw?.trim()) return [];
  return raw.split(",").map((entry) => {
    const domain = entry.trim().toLowerCase().replace(/^@/, "");
    if (!DOMAIN_RE.test(domain)) {
      throw new Error(`PAPERCLIP_AUTH_SIGN_UP_EMAIL_DOMAINS has an invalid domain: "${entry.trim()}"`);
    }
    return domain;
  });
}

/** Exact match after the last "@": neither `evil-example.com` nor `a.example.com` is `example.com`. */
export function isSignUpEmailAllowed(email: string, domains: readonly string[]): boolean {
  if (domains.length === 0) return true;
  const at = email.lastIndexOf("@");
  return at > 0 && domains.includes(email.slice(at + 1).trim().toLowerCase());
}

/**
 * Refuses a new account whose address is outside the allowed domains. Accounts that
 * exist already keep working. This checks the text of the address only; it does not
 * prove that the person owns the mailbox.
 */
export function buildSignUpEmailDomainHooks(domains: readonly string[]) {
  return {
    user: {
      create: {
        before: async (user: { email: string }) => {
          if (isSignUpEmailAllowed(user.email, domains)) return;
          throw new APIError("FORBIDDEN", {
            code: "EMAIL_DOMAIN_NOT_ALLOWED",
            message: `Use an email address that ends with ${domains.map((domain) => `@${domain}`).join(" or ")}.`,
          });
        },
      },
    },
  };
}
