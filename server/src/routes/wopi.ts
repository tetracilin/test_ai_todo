import { Router, type Request, type Response } from "express";
import { buffer } from "node:stream/consumers";
import type { Db } from "@paperclipai/db";
import { createArtifactEditorSessionSchema } from "@paperclipai/shared";
import type { StorageService } from "../storage/types.js";
import { assertCompanyAccess, getActorInfo } from "./authz.js";
import { artifactService, type ArtifactActor } from "../services/artifacts.js";
import {
  WOPI_STAGING_CALLBACK_ORIGIN,
  isOfficeEditorEnabled,
  trustedPostMessageOrigin,
  type WopiSession,
  type WopiSessionStore,
  wopiEditorSessionPayload,
} from "../services/wopi.js";
import { activeLoginExpiry, editorAccessStillValid } from "../services/wopi-access.js";
import { logActivity } from "../services/index.js";

export const OFFICE_EDITOR_DISABLED_CODE = "office_editor_disabled";
export const OFFICE_EDITOR_DISABLED_MESSAGE = "The Word and Excel editor is not turned on on this server.";

const WOPI_LOCK = "X-WOPI-Lock";
const WOPI_OLD_LOCK = "X-WOPI-OldLock";
const WOPI_OVERRIDE = "X-WOPI-Override";
const WOPI_LOCK_FAILURE_REASON = "X-WOPI-LockFailureReason";
const LOCK_TTL_SECONDS = 30 * 60;

function actorFromRequest(req: Request): ArtifactActor {
  const actor = getActorInfo(req);
  return { createdByAgentId: actor.agentId, createdByUserId: actor.actorType === "user" ? actor.actorId : null };
}

function requestToken(req: Request): string | null {
  const token = req.query.access_token;
  return typeof token === "string" ? token : null;
}

function lockHeader(req: Request, name: string): string | null {
  const value = req.header(name)?.trim();
  return value ? value : null;
}

function sendUnauthorized(res: Response) {
  res.status(401).set("WWW-Authenticate", "Bearer").end();
}

function sendLockConflict(res: Response, current: string | null, reason: string) {
  if (current) res.set(WOPI_LOCK, current);
  res.status(409).set(WOPI_LOCK_FAILURE_REASON, reason).end();
}

function isDocxOrXlsx(artifact: { kind: string; format: unknown }): artifact is { kind: "document"; format: "docx" | "xlsx" } {
  return artifact.kind === "document" && (artifact.format === "docx" || artifact.format === "xlsx");
}

async function sessionForRequest(db: Db, store: WopiSessionStore, req: Request, res: Response): Promise<WopiSession | null> {
  const session = store.get(requestToken(req), req.params.artifactId as string);
  if (!session) {
    sendUnauthorized(res);
    return null;
  }
  if (!(await editorAccessStillValid(db, session))) {
    store.end(session);
    sendUnauthorized(res);
    return null;
  }
  return session;
}

/**
 * What the editor routes answer when the deployment has not turned the editor on.
 * Only the session request is handled, so file callbacks keep their usual 404 and
 * nobody learns a file name or a token from this server.
 */
export function officeEditorDisabledRoutes() {
  const router = Router();
  router.post("/companies/:companyId/artifacts/:artifactId/editor-sessions", (req, res) => {
    assertCompanyAccess(req, req.params.companyId as string);
    res.status(503).json({ error: OFFICE_EDITOR_DISABLED_MESSAGE, code: OFFICE_EDITOR_DISABLED_CODE });
  });
  return router;
}

export function officeEditorRoutes(
  db: Db,
  storage: StorageService,
  sessions: WopiSessionStore,
  options?: { trustedOrigins?: readonly string[]; enabled?: boolean },
) {
  const enabled = options?.enabled ?? isOfficeEditorEnabled();
  return enabled ? wopiRoutes(db, storage, sessions, { trustedOrigins: options?.trustedOrigins }) : officeEditorDisabledRoutes();
}

export function wopiRoutes(
  db: Db,
  storage: StorageService,
  sessions: WopiSessionStore,
  options?: { trustedOrigins?: readonly string[] },
) {
  const router = Router();
  const trustedOrigins = options?.trustedOrigins ?? [];
  const artifacts = artifactService(db, storage, null);

  router.post("/companies/:companyId/artifacts/:artifactId/editor-sessions", async (req, res) => {
    const companyId = req.params.companyId as string;
    const artifactId = req.params.artifactId as string;
    assertCompanyAccess(req, companyId);
    const actorInfo = getActorInfo(req);
    if (actorInfo.actorType !== "user") {
      res.status(403).json({ error: "Only signed-in users may create editor sessions" });
      return;
    }
    const parsed = createArtifactEditorSessionSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: "A non-empty version name is required for DOCX/XLSX saves", details: parsed.error.issues });
      return;
    }
    const artifact = await artifacts.get(companyId, artifactId);
    if (!isDocxOrXlsx(artifact) || !artifact.currentVersionId) {
      res.status(422).json({ error: "Only DOCX and XLSX document artifacts can be edited" });
      return;
    }
    // An API key or a proxy login has no login session that the file access could end with.
    const localOperator = actorInfo.actorSource === "local_implicit";
    const loginExpiresAt = actorInfo.sessionId ? await activeLoginExpiry(db, actorInfo.sessionId, actorInfo.actorId) : null;
    if (!localOperator && !loginExpiresAt) {
      res.status(403).json({ error: "Sign in with your account to edit this file" });
      return;
    }
    const session = sessions.create({
      companyId,
      artifactId,
      versionId: artifact.currentVersionId,
      versionName: parsed.data.versionName,
      format: artifact.format,
      actor: actorFromRequest(req),
      loginSessionId: actorInfo.sessionId,
      localOperator,
      postMessageOrigin: trustedPostMessageOrigin(
        { origin: req.header("origin"), referer: req.header("referer") },
        trustedOrigins,
      ),
      loginExpiresAt: loginExpiresAt?.getTime() ?? null,
    });
    const callback = `${WOPI_STAGING_CALLBACK_ORIGIN}/api/wopi/files/${encodeURIComponent(artifactId)}`;
    res.status(201).json(wopiEditorSessionPayload({
      format: artifact.format,
      callbackUrl: callback,
      token: session.token,
      expiresAt: session.expiresAt,
    }));
  });

  router.get("/wopi/files/:artifactId", async (req, res) => {
    const session = await sessionForRequest(db, sessions, req, res);
    if (!session) return;
    const artifact = await artifacts.get(session.companyId, session.artifactId);
    if (!isDocxOrXlsx(artifact) || artifact.currentVersionId !== session.versionId) {
      res.status(409).set("X-WOPI-ItemVersion", artifact.currentVersionNumber.toString()).end();
      return;
    }
    res.json({
      BaseFileName: artifact.name,
      OwnerId: session.companyId,
      Size: artifact.currentVersion?.byteSize ?? 0,
      Version: String(artifact.currentVersionNumber),
      UserId: session.actor.createdByUserId ?? "user",
      UserFriendlyName: "Paperclip user",
      UserCanWrite: true,
      SupportsLocks: true,
      SupportsGetLock: true,
      SupportsUpdate: true,
      SupportsRename: false,
      LastModifiedTime: artifact.updatedAt,
      ...(session.postMessageOrigin ? { PostMessageOrigin: session.postMessageOrigin } : {}),
    });
  });

  router.get("/wopi/files/:artifactId/contents", async (req, res) => {
    const session = await sessionForRequest(db, sessions, req, res);
    if (!session) return;
    const artifact = await artifacts.get(session.companyId, session.artifactId);
    if (artifact.currentVersionId !== session.versionId) {
      res.status(409).set("X-WOPI-ItemVersion", artifact.currentVersionNumber.toString()).end();
      return;
    }
    const file = await artifacts.getVersionStream(session.companyId, session.artifactId, session.versionId);
    res.set("Content-Type", file.version.contentType);
    res.set("Content-Length", String(file.version.byteSize));
    res.set("Cache-Control", "no-store");
    file.object.stream.pipe(res);
  });

  router.post("/wopi/files/:artifactId/contents", async (req, res) => {
    const session = await sessionForRequest(db, sessions, req, res);
    if (!session) return;
    const override = lockHeader(req, WOPI_OVERRIDE)?.toUpperCase();
    if (override !== "PUT") {
      res.status(501).end();
      return;
    }
    const lock = lockHeader(req, WOPI_LOCK);
    const currentLock = sessions.getLock(session);
    if (!lock || currentLock !== lock) {
      sendLockConflict(res, currentLock, "Lock mismatch");
      return;
    }
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.from(await buffer(req));
    if (body.length === 0) {
      res.status(400).end();
      return;
    }
    const artifact = await artifacts.get(session.companyId, session.artifactId);
    if (artifact.currentVersionId !== session.versionId) {
      sendLockConflict(res, currentLock, "Artifact version changed");
      return;
    }
    const version = await artifacts.createWopiVersion({
      companyId: session.companyId,
      artifactId: session.artifactId,
      expectedVersionId: session.versionId,
      versionName: session.versionName,
      contentType: artifact.contentType,
      body,
      actor: session.actor,
    });
    // The editor saves many times in one session; the next save builds on this version.
    session.versionId = version.id;
    await logActivity(db, {
      companyId: session.companyId,
      actorType: "user",
      actorId: session.actor.createdByUserId ?? "board",
      action: "artifact.wopi.version.created",
      entityType: "artifact",
      entityId: session.artifactId,
      details: { versionNumber: version.versionNumber, versionName: version.versionName, editor: "collabora" },
    });
    res
      .set("X-WOPI-ItemVersion", String(version.versionNumber))
      .status(200)
      .json({ LastModifiedTime: version.createdAt });
  });

  router.post("/wopi/files/:artifactId", async (req, res) => {
    const session = await sessionForRequest(db, sessions, req, res);
    if (!session) return;
    const override = lockHeader(req, WOPI_OVERRIDE)?.toUpperCase();
    const lock = lockHeader(req, WOPI_LOCK);
    if (!override) {
      res.status(400).end();
      return;
    }
    if (override === "GET_LOCK") {
      const current = sessions.getLock(session);
      if (current) res.set(WOPI_LOCK, current);
      res.status(200).end();
      return;
    }
    if (override === "LOCK" || override === "REFRESH_LOCK") {
      if (!lock) {
        sendLockConflict(res, sessions.getLock(session), "Missing lock");
        return;
      }
      const result = sessions.lock(session, lock, LOCK_TTL_SECONDS);
      if (!result.ok) {
        sendLockConflict(res, result.current, "Lock mismatch");
        return;
      }
      res.status(200).end();
      return;
    }
    if (override === "UNLOCK") {
      if (!lock) {
        sendLockConflict(res, sessions.getLock(session), "Missing lock");
        return;
      }
      const result = sessions.unlock(session, lock);
      if (!result.ok) {
        sendLockConflict(res, result.current, "Lock mismatch");
        return;
      }
      res.status(200).end();
      return;
    }
    if (override === "UNLOCK_AND_RELOCK") {
      const oldLock = lockHeader(req, WOPI_OLD_LOCK);
      if (!oldLock || !lock) {
        sendLockConflict(res, sessions.getLock(session), "Missing lock");
        return;
      }
      const result = sessions.relock(session, oldLock, lock, LOCK_TTL_SECONDS);
      if (!result.ok) {
        sendLockConflict(res, result.current, "Lock mismatch");
        return;
      }
      res.status(200).end();
      return;
    }
    res.status(501).end();
  });

  return router;
}
