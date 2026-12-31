import { redactWorkspaceHandoffTicket } from "../auth/workspace-login-handoff.js";

/**
 * Removes bearer credentials that ride in the query string: the workspace login ticket and the
 * `access_token` that the Office editor sends with every file callback.
 */
export function redactUrlCredentials(url: string): string {
  return redactWorkspaceHandoffTicket(url).replace(/([?&]access_token=)[^&#\s]+/gi, "$1[redacted]");
}

export const HTTP_LOG_REDACT_PATHS = [
  "req.headers.authorization",
  'req.headers["proxy-authorization"]',
  "req.headers.cookie",
  // "set-cookie" is normally a response header; keep the request-side
  // path as defensive coverage in case a proxy forwards it inbound.
  'req.headers["set-cookie"]',
  'res.headers["set-cookie"]',
  // Credential- and session-paired headers with no debugging value.
  'req.headers["x-csrf-token"]',
  'req.headers["x-xsrf-token"]',
  'req.headers["x-api-key"]',
] as const;
