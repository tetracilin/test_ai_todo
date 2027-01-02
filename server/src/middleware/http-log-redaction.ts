import { redactWorkspaceHandoffTicket } from "../auth/workspace-login-handoff.js";
import { redactSensitive } from "./redact-sensitive.js";

type LoggedRequest = {
  body?: unknown;
  params?: unknown;
  query?: unknown;
  route?: { path?: string };
  originalUrl?: string;
  url?: string;
};

const SECRET_ROUTE_SEGMENTS = new Set<string>(["secrets", "user-secrets", "secret-proposals"]);

/** True when the request targets a route that carries a writable secret value. */
export function isSecretRouteRequest(req: Pick<LoggedRequest, "route" | "originalUrl" | "url">): boolean {
  const paths = [req.route?.path, req.originalUrl, req.url].filter(
    (path): path is string => typeof path === "string",
  );
  return paths.some((path) =>
    path
      .split("?")[0]
      .split("/")
      .some((segment) => SECRET_ROUTE_SEGMENTS.has(segment.toLowerCase())),
  );
}

/** True for the chat bot's DM endpoints: their bodies are what people wrote to it, which no log may keep. */
function isDirectMessageRequest(req: Pick<LoggedRequest, "originalUrl" | "url">): boolean {
  return [req.originalUrl, req.url].some((path) => path?.split("?")[0]!.toLowerCase().includes("/integrations/discord/dm/"));
}

type LoggedResponse = {
  statusCode: number;
  __errorContext?: {
    error?: unknown;
    reqBody?: unknown;
    reqParams?: unknown;
    reqQuery?: unknown;
  };
};

/**
 * Builds the extra fields `customProps` adds to the log line of a failed request.
 * Both the `__errorContext` path and the fallback path read the request body here,
 * so this is the single place that decides what may reach the log.
 */
export function buildFailedRequestLogProps(req: LoggedRequest, res: LoggedResponse): Record<string, unknown> {
  if (res.statusCode < 400) return {};
  const fieldNamesOnly = isSecretRouteRequest(req) || isDirectMessageRequest(req);
  // Secret and direct-message routes log only the field names, never a body value. Everywhere else
  // the body goes through the redactor so env maps are masked in place.
  const bodyProps = (body: unknown): Record<string, unknown> => {
    if (!body || typeof body !== "object" || Array.isArray(body)) return {};
    const keys = Object.keys(body);
    if (keys.length === 0) return {};
    if (fieldNamesOnly) return { reqBodyFields: keys.sort() };
    return { reqBody: redactSensitive(body) };
  };
  const ctx = res.__errorContext;
  if (ctx) {
    return {
      errorContext: ctx.error,
      ...bodyProps(ctx.reqBody),
      reqParams: redactSensitive(ctx.reqParams),
      reqQuery: redactSensitive(ctx.reqQuery),
    };
  }
  const props: Record<string, unknown> = {};
  const { body, params, query } = req;
  Object.assign(props, bodyProps(body));
  if (params && typeof params === "object" && Object.keys(params).length > 0) {
    props.reqParams = redactSensitive(params);
  }
  if (query && typeof query === "object" && Object.keys(query).length > 0) {
    props.reqQuery = redactSensitive(query);
  }
  if (req.route?.path) {
    props.routePath = req.route.path;
  }
  return props;
}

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
