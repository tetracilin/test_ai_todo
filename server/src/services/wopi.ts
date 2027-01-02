import { randomBytes, timingSafeEqual } from "node:crypto";
import type { ArtifactActor } from "./artifacts.js";

const DEFAULT_WOPI_EDITOR_ORIGIN = "https://hostinger-kvm8-host.tail9831b.ts.net:8444";
const DEFAULT_WOPI_STAGING_CALLBACK_ORIGIN = "https://hostinger-kvm8-host.tail9831b.ts.net:8445";

// These explicit staging-only deployment values prevent an isolated test
// container from sending Collabora callbacks to another staging instance.
// Production keeps the reviewed defaults unless it opts in at deployment time.
export const WOPI_EDITOR_ORIGIN = process.env.PAPERCLIP_WOPI_EDITOR_ORIGIN?.trim() || DEFAULT_WOPI_EDITOR_ORIGIN;
export const WOPI_STAGING_CALLBACK_ORIGIN =
  process.env.PAPERCLIP_WOPI_CALLBACK_ORIGIN?.trim() || DEFAULT_WOPI_STAGING_CALLBACK_ORIGIN;
// Upper limit only. The routes also end an editing session together with the login session
// that opened it (services/wopi-access.ts). The editor cannot renew its token, so a shorter
// limit would refuse the saves of a person who is still signed in.
export const DEFAULT_SESSION_TTL_MS = 8 * 60 * 60 * 1000;

/** The Word and Excel editor is only mounted when the deployment turns it on explicitly. */
export function isOfficeEditorEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.PAPERCLIP_WOPI_STAGING_ENABLED === "true";
}

export type WopiDocumentFormat = "docx" | "xlsx";
export type WopiLock = { value: string; expiresAt: number };

export interface WopiSession {
  token: string;
  companyId: string;
  artifactId: string;
  versionId: string;
  versionName: string;
  format: WopiDocumentFormat;
  actor: ArtifactActor;
  /** The login session that opened the file; null only for the local operator. */
  loginSessionId: string | null;
  /** True only for the implicit local operator, who has no login and no membership rows. */
  localOperator: boolean;
  /** Origin (scheme, host, port) of the page that opened the file; null when no trusted origin is known. */
  postMessageOrigin?: string | null;
  expiresAt: number;
  lock: WopiLock | null;
}

function normalizeOrigin(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.origin.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * The page origin that the editor may send messages to. It is taken from the request that opened
 * the editor session, but only when it is one of the trusted origins. Never "*" and never an
 * origin that the server does not already trust; null when none of the candidates matches.
 */
export function trustedPostMessageOrigin(
  input: { origin?: string | null; referer?: string | null },
  trustedOrigins: readonly string[],
): string | null {
  const allowed = new Set<string>();
  for (const value of trustedOrigins) {
    const origin = normalizeOrigin(value);
    if (origin) allowed.add(origin);
  }
  if (allowed.size === 0) return null;
  for (const candidate of [input.origin, input.referer]) {
    const origin = normalizeOrigin(candidate);
    if (origin && allowed.has(origin)) return origin;
  }
  return null;
}

export function normalizeWopiToken(value: unknown): string | null {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(value)) return null;
  return value;
}

export function wopiTokenMatches(expected: string, received: string): boolean {
  const expectedBuffer = Buffer.from(expected);
  const receivedBuffer = Buffer.from(received);
  return expectedBuffer.length === receivedBuffer.length && timingSafeEqual(expectedBuffer, receivedBuffer);
}

export function wopiEditorActionUrl(format: WopiDocumentFormat, editorOrigin = WOPI_EDITOR_ORIGIN): string {
  const action = format === "docx" ? "edit" : "edit";
  return `${editorOrigin}/browser/dist/cool.html?WOPISrc={{WOPISrc}}&action=${action}`;
}

export function wopiEditorSessionPayload(input: {
  format: WopiDocumentFormat;
  callbackUrl: string;
  token: string;
  expiresAt: number;
}, editorOrigin = WOPI_EDITOR_ORIGIN) {
  return {
    actionUrl: wopiEditorActionUrl(input.format, editorOrigin).replace("{{WOPISrc}}", encodeURIComponent(input.callbackUrl)),
    formParameters: { access_token: input.token, access_token_ttl: String(input.expiresAt) },
    editorOrigin,
  };
}

export function createWopiSessionStore(input: { now?: () => number; ttlMs?: number } = {}) {
  const now = input.now ?? Date.now;
  const ttlMs = input.ttlMs ?? DEFAULT_SESSION_TTL_MS;
  const sessions = new Map<string, WopiSession>();

  function getLock(session: WopiSession): string | null {
    if (session.lock && session.lock.expiresAt <= now()) session.lock = null;
    return session.lock?.value ?? null;
  }

  function prune() {
    const timestamp = now();
    for (const [token, session] of sessions) {
      if (session.expiresAt <= timestamp) sessions.delete(token);
    }
  }

  return {
    create({ loginExpiresAt, ...input }: Omit<WopiSession, "token" | "expiresAt" | "lock"> & { loginExpiresAt?: number | null }): WopiSession {
      prune();
      for (const [token, session] of sessions) {
        if (
          session.companyId === input.companyId
          && session.artifactId === input.artifactId
          && session.actor.createdByUserId === input.actor.createdByUserId
          && session.actor.createdByAgentId === input.actor.createdByAgentId
        ) sessions.delete(token);
      }
      const session: WopiSession = {
        ...input,
        token: randomBytes(32).toString("base64url"),
        expiresAt: Math.min(now() + ttlMs, loginExpiresAt ?? Number.POSITIVE_INFINITY),
        lock: null,
      };
      sessions.set(session.token, session);
      return session;
    },
    get(token: string | null, artifactId: string): WopiSession | null {
      prune();
      if (!token) return null;
      const session = sessions.get(token);
      if (!session || session.artifactId !== artifactId || !wopiTokenMatches(session.token, token)) return null;
      return session;
    },
    end(session: WopiSession) {
      sessions.delete(session.token);
    },
    lock(session: WopiSession, value: string, durationSeconds: number): { ok: true } | { ok: false; current: string } {
      const timestamp = now();
      if (session.lock && session.lock.expiresAt <= timestamp) session.lock = null;
      if (session.lock && session.lock.value !== value) return { ok: false, current: session.lock.value };
      session.lock = { value, expiresAt: timestamp + durationSeconds * 1000 };
      return { ok: true };
    },
    getLock(session: WopiSession): string | null {
      return getLock(session);
    },
    unlock(session: WopiSession, value: string): { ok: true } | { ok: false; current: string | null } {
      const current = getLock(session);
      if (!current || current !== value) return { ok: false, current };
      session.lock = null;
      return { ok: true };
    },
    relock(session: WopiSession, oldValue: string, newValue: string, durationSeconds: number): { ok: true } | { ok: false; current: string | null } {
      const current = getLock(session);
      if (!current || current !== oldValue) return { ok: false, current };
      session.lock = { value: newValue, expiresAt: now() + durationSeconds * 1000 };
      return { ok: true };
    },
  };
}

export type WopiSessionStore = ReturnType<typeof createWopiSessionStore>;
