import { and, desc, eq, exists, gte, inArray, isNull, ne, notInArray, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@paperclipai/db";
import { activityLog, externalObjects, issueEvidenceLinks, issues } from "@paperclipai/db";
import { resolveWp0IssuePick } from "@paperclipai/shared";
import { isAllowedContentType, normalizeUploadAttachmentContentType } from "../attachment-types.js";
import { HttpError } from "../errors.js";
import { logger } from "../middleware/logger.js";
import type { StorageService } from "../storage/types.js";
import { logActivity, publishActivity, redactActivityDetails, type ActivityPublication } from "./activity-log.js";
import { ensureTriageLabelId } from "./discord-intake.js";
import { sniffAndValidateContentType, uploadMinioEvidenceFile } from "./evidence-provider-minio.js";
import { issueDossierService, parseEvidenceLog, toDossierTimestamp } from "./issue-dossier.js";
import { issueEvidenceLinkService, type EvidenceSource } from "./issue-evidence-links.js";
import { issueService } from "./issues.js";

// F-CAP-1 capture pipeline and F-CAP-5 correction reply (WP-0 verb 1).
//
// A photo or file an engineer DMs the bot becomes evidence on one of their own
// open Issues: fetch the bytes, store them in the evidence bucket, link them
// with `source = bot`, and write one dossier Evidence-log line carrying the
// caption verbatim. No model is asked: with one open Issue there is nothing to
// choose, and with several the engineer chooses by sending a number.
//
// The files never wait for that number. They are filed on the engineer's triage
// Issue at once, and the number moves them. Sending another number moves them
// again, so choosing an Issue and correcting a wrong one are the same step.
//
// Everything slow (download, upload) happens first and leaves nothing behind
// that counts as filed. Everything that files or moves a capture happens in ONE
// transaction, together with settling the message. So it is done whole, by one
// attempt, or not at all, and a retry can start from scratch.
//
// The only outcomes that store nothing are a download that failed (the engineer
// resends) and an evidence store that is down (the bridge replays the message).

/** This is the first and only `bot` producer (PC-011 AC2): a filing act that arrived through the chat bot. */
const CAPTURE_EVIDENCE_SOURCE: EvidenceSource = "bot";

/** Discord serves attachment bytes from these hosts only; nothing else is ever fetched. */
export const DISCORD_ATTACHMENT_HOSTS = ["cdn.discordapp.com", "media.discordapp.net"] as const;
export const MEDIA_FETCH_TIMEOUT_MS = 30_000;
/** Well inside `DM_CLAIM_STALE_MS`, so a slow capture is never taken for a crashed one. */
export const CAPTURE_CLAIM_RENEW_MS = 30_000;
export const CAPTURE_TRIAGE_CARD_TITLE = "Unsorted chat captures";
/** The list an engineer picks from stays short enough to read on a phone. */
export const CAPTURE_MAX_OFFERED_ISSUES = 9;
/** How long after a capture a bare number still means that capture. */
export const CAPTURE_PICK_WINDOW_MS = 24 * 60 * 60 * 1000;
const CLOSED_ISSUE_STATUSES = ["done", "cancelled"];
/** `details.via` of every link the bot created, which is how a later move knows it from someone else's. */
const CAPTURE_VIA = "discord_capture";
/** Captures looked at to find the one a number answers; more than this inside one outage is not a real case. */
const RECENT_CAPTURES_LIMIT = 50;
const SUMMARY_CAPTION_MAX_CHARS = 80;
const LISTED_TITLE_MAX_CHARS = 80;

export interface CaptureAttachment {
  id: string;
  filename: string;
  contentType: string | null;
  size: number;
  url: string;
}

/** The F-DM-3 ledger claim this capture runs under. */
export interface CaptureClaim {
  renew: () => Promise<unknown>;
  /** Settles the message inside the filing transaction. `false` means another attempt took over. */
  settle: (tx: Db) => Promise<boolean>;
}

export interface CaptureInput {
  companyId: string;
  userId: string;
  discordUserId: string;
  discordMessageId: string;
  /** When the engineer sent it, by Discord's clock. */
  sentAt: Date;
  /** The engineer's text for this capture: the media message's own text and/or the paired message. */
  caption: string | null;
  attachments: CaptureAttachment[];
  maxBytes: number;
  claim: CaptureClaim;
}

export interface CaptureCard {
  id: string;
  identifier: string | null;
  title: string;
}

export type CaptureResult =
  | { kind: "filed"; card: CaptureCard; summary: string }
  /** On the triage Issue. `offered` is the list the engineer picks from, empty when no Issue is open. */
  | { kind: "triage"; card: CaptureCard; summary: string; offered: CaptureCard[] }
  /** Nothing was stored; the engineer resends (a new message id, so nothing blocks it). */
  | { kind: "media_fetch_failed"; filename: string }
  /** The bytes are not what the file claims to be; nothing was stored. */
  | { kind: "media_rejected"; filename: string }
  /** Another attempt took over this message and answers it; this one stored nothing that counts. */
  | { kind: "superseded" };

export interface PickInput {
  companyId: string;
  userId: string;
  discordMessageId: string;
  sentAt: Date;
  /** The whole message: a bare number (`resolveWp0CardReference`). */
  text: string;
  settle: CaptureClaim["settle"];
}

/** Every kind except `no_capture` has settled the message. Only `moved` moved anything. */
export type PickResult =
  /** No capture in the window: the number is not an answer to one, and the message is not settled. */
  | { kind: "no_capture" }
  | { kind: "moved" | "already_there"; card: CaptureCard; summary: string }
  | { kind: "no_match"; reference: string }
  /** Typed before the bot had answered the latest capture, so it is unclear which files it means. */
  | { kind: "too_early" }
  /** The Issue is done, or someone moved or removed the files on Paperclip. */
  | { kind: "not_movable"; card: CaptureCard }
  | { kind: "superseded" };

/** The part of a `discord.capture_filed` entry that a number reply reads back. */
const captureFiledSchema = z.object({
  discordMessageId: z.string(),
  sentAt: z.string().datetime(),
  /** When the filing was done and the bot could answer. The entry's own time is when the transaction began, before any wait for a lock. */
  answeredAt: z.string().datetime(),
  caption: z.string().nullable(),
  /** `false` when the activity log masked part of the caption, which it does to text that looks like a credential ("192.168.1.10"). */
  captionExact: z.boolean(),
  /** Exactly the list the engineer saw, so a position always means what was on the screen. */
  offered: z.array(z.object({ id: z.string().uuid(), identifier: z.string() })),
  evidenceLinkIds: z.array(z.string().uuid()),
});
/** `discord.capture_picked`: an accepted number, where it left the capture, and the how manieth pick it was. */
const capturePickedSchema = z.object({ captureMessageId: z.string(), sentAt: z.string().datetime(), pick: z.number().int(), evidenceLinkIds: z.array(z.string().uuid()) });
type FiledCapture = z.infer<typeof captureFiledSchema> & { issueId: string; filedAt: Date };

class MediaFetchError extends Error {}
class CaptureSupersededError extends Error {}

export type MediaFetch = (url: string, init: RequestInit) => Promise<Response>;

/**
 * Downloads one Discord attachment. The URL comes from the bridge, but it is
 * still checked here: https, a Discord CDN host, no redirect, and never more
 * than `maxBytes` read into memory.
 */
export async function fetchDiscordAttachment(url: string, maxBytes: number, doFetch: MediaFetch = (target, init) => fetch(target, init)): Promise<Buffer> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new MediaFetchError("attachment_url_invalid");
  }
  const allowedHost = (DISCORD_ATTACHMENT_HOSTS as readonly string[]).includes(parsed.hostname.toLowerCase());
  if (parsed.protocol !== "https:" || !allowedHost || parsed.username || parsed.password || parsed.port) {
    throw new MediaFetchError("attachment_url_not_discord");
  }
  let response: Response;
  try {
    response = await doFetch(parsed.toString(), { redirect: "error", signal: AbortSignal.timeout(MEDIA_FETCH_TIMEOUT_MS) });
  } catch {
    throw new MediaFetchError("attachment_unreachable");
  }
  if (!response.ok || !response.body) throw new MediaFetchError("attachment_unavailable");
  const declaredLength = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) throw new MediaFetchError("attachment_too_large");

  const chunks: Buffer[] = [];
  let total = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new MediaFetchError("attachment_too_large");
      }
      chunks.push(Buffer.from(value));
    }
  } catch (error) {
    if (error instanceof MediaFetchError) throw error;
    throw new MediaFetchError("attachment_stream_failed");
  }
  if (total === 0) throw new MediaFetchError("attachment_empty");
  return Buffer.concat(chunks, total);
}

function oneLine(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}

/**
 * The engineer's words on one line without losing any of them: a JSON string,
 * so a line break reads as `\n` and the quotes around the caption stay
 * unambiguous. `JSON.parse` gives back exactly what was typed.
 */
function quoteVerbatim(value: string): string {
  return JSON.stringify(value).replace(/\u2028/gu, "\\u2028").replace(/\u2029/gu, "\\u2029");
}

function clip(value: string, max: number): string {
  // Cut between characters: a cut inside an emoji leaves half of it behind.
  return value.length <= max ? value : `${value.slice(0, max - 1).replace(/\p{Surrogate}$/u, "")}…`;
}

/** Postgres refuses NUL and half an emoji (a lone surrogate) in text and JSON; neither may cost a capture. */
function storableText(value: string): string {
  return value.replace(/\0/gu, "").replace(/\p{Surrogate}/gu, "\uFFFD");
}

/** The dossier Evidence-log caption: the file name, then the engineer's words verbatim. */
export function captureDossierCaption(filename: string, caption: string | null): string {
  return caption ? `${oneLine(filename)} — ${quoteVerbatim(caption)}` : oneLine(filename);
}

/** An Issue title short enough for a chat reply, whatever its length. */
export function captureIssueTitle(title: string): string {
  return clip(oneLine(title), LISTED_TITLE_MAX_CHARS);
}

/** The numbered list the engineer picks from, one Issue on each line. */
export function captureIssueList(offered: CaptureCard[]): string {
  return offered.map((issue, index) => `${index + 1}. ${issue.identifier ?? issue.id}: ${captureIssueTitle(issue.title)}`).join("\n");
}

/** The `{{summary}}` of the confirmation line: what was filed, in the engineer's own words. */
export function captureSummary(filenames: string[], caption: string | null): string {
  const files = filenames.length === 1 ? `tệp ${oneLine(filenames[0]!)}` : `${filenames.length} tệp`;
  return caption ? `${files}: "${clip(oneLine(caption), SUMMARY_CAPTION_MAX_CHARS)}"` : files;
}

/**
 * What failed, without what was being written: a database error repeats the
 * query's values, and here those are the engineer's words.
 */
function failureReason(error: unknown): string {
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
  return cause instanceof Error ? cause.message : "unknown error";
}

export function triageOriginId(userId: string): string {
  return `discord-capture-triage:${userId}`;
}

export interface DiscordCaptureDeps {
  storage: StorageService;
  fetchMedia?: MediaFetch;
}

interface CaptureFile {
  attachment: CaptureAttachment;
  contentType: string;
  body: Buffer;
}

interface StoredFile {
  filename: string;
  externalObjectId: string;
}

export function discordCaptureService(db: Db, deps: DiscordCaptureDeps) {
  /** Open, and the engineer is the assignee or the creator (PC-003 AC2). */
  function ownOpenCard(companyId: string, userId: string) {
    return and(
      eq(issues.companyId, companyId),
      or(eq(issues.assigneeUserId, userId), eq(issues.createdByUserId, userId)),
      notInArray(issues.status, CLOSED_ISSUE_STATUSES),
      isNull(issues.hiddenAt),
    );
  }

  const cardColumns = { id: issues.id, identifier: issues.identifier, title: issues.title };

  /** The Issues a capture may belong to, newest first. The triage Issue is where files wait, never a choice. */
  async function openCards(tx: Db, companyId: string, userId: string): Promise<CaptureCard[]> {
    return tx.select(cardColumns).from(issues)
      .where(and(ownOpenCard(companyId, userId), or(isNull(issues.originId), ne(issues.originId, triageOriginId(userId)))))
      .orderBy(desc(issues.createdAt), desc(issues.issueNumber))
      .limit(CAPTURE_MAX_OFFERED_ISSUES);
  }

  /**
   * The engineer's one open triage Issue, created on first use and reused while
   * it stays open. The lock makes find-then-create one step, so photos filed at
   * the same moment share one Issue.
   */
  async function triageCard(tx: Db, companyId: string, userId: string, publications: ActivityPublication[]): Promise<CaptureCard> {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`discord-capture-triage:${companyId}:${userId}`}, 0))`);
    const [existing] = await tx.select({ id: issues.id, identifier: issues.identifier, title: issues.title })
      .from(issues)
      .where(and(
        eq(issues.companyId, companyId),
        eq(issues.originKind, "discord"),
        eq(issues.originId, triageOriginId(userId)),
        notInArray(issues.status, CLOSED_ISSUE_STATUSES),
        isNull(issues.hiddenAt),
      ))
      .orderBy(desc(issues.createdAt))
      .limit(1)
      .for("update");
    if (existing) return existing;
    const created = await issueService(tx).create(companyId, {
      title: CAPTURE_TRIAGE_CARD_TITLE,
      description: "Captures the chat bot could not place on an Issue. Move each evidence item to the right Issue, then close this one.",
      priority: "medium",
      projectId: null,
      assigneeUserId: userId,
      createdByUserId: userId,
      originKind: "discord",
      originId: triageOriginId(userId),
      labelIds: [await ensureTriageLabelId(tx, companyId)],
    });
    await logActivity(tx, {
      companyId,
      actorType: "user",
      actorId: userId,
      action: "issue.created",
      entityType: "issue",
      entityId: created.id,
      details: { title: created.title, identifier: created.identifier, source: "discord_capture", triage: true },
    }, publications);
    return { id: created.id, identifier: created.identifier, title: created.title };
  }

  async function download(input: CaptureInput): Promise<CaptureFile[] | { kind: "media_fetch_failed" | "media_rejected"; filename: string }> {
    const bodies = await Promise.all(input.attachments.map(async (attachment) => {
      try {
        return await fetchDiscordAttachment(attachment.url, input.maxBytes, deps.fetchMedia);
      } catch (error) {
        if (!(error instanceof MediaFetchError)) throw error;
        logger.warn({ companyId: input.companyId, code: error.message }, "discord capture: media fetch failed");
        return null;
      }
    }));
    const files: CaptureFile[] = [];
    for (const [index, attachment] of input.attachments.entries()) {
      const body = bodies[index];
      if (!body) return { kind: "media_fetch_failed", filename: attachment.filename };
      const declared = normalizeUploadAttachmentContentType({ contentType: attachment.contentType, originalFilename: attachment.filename, isAllowedContentType });
      try {
        files.push({ attachment, contentType: sniffAndValidateContentType(body, declared), body });
      } catch {
        return { kind: "media_rejected", filename: attachment.filename };
      }
    }
    return files;
  }

  /** Bytes are stored once per content, and an object nothing links to is not evidence, so a retry may repeat this. */
  async function store(input: CaptureInput, files: CaptureFile[]): Promise<StoredFile[]> {
    const stored: StoredFile[] = [];
    for (const file of files) {
      try {
        const { externalObjectId } = await uploadMinioEvidenceFile(db, deps.storage, {
          companyId: input.companyId,
          originalFilename: file.attachment.filename,
          declaredContentType: file.contentType,
          body: file.body,
          maxBytes: input.maxBytes,
        });
        stored.push({ filename: file.attachment.filename, externalObjectId });
      } catch (error) {
        // The bytes were validated before this point, so a failure here is the
        // store itself. A 503 leaves the message unsettled and the bridge replays it.
        logger.error({ reason: failureReason(error), companyId: input.companyId }, "discord capture: evidence store write failed");
        throw new HttpError(503, "evidence_storage_unavailable", { code: "evidence_storage_unavailable" });
      }
    }
    return stored;
  }

  /**
   * Where a capture is filed: the engineer's only open Issue, or the triage
   * Issue together with the open Issues to choose from.
   */
  async function destination(tx: Db, input: CaptureInput, publications: ActivityPublication[]): Promise<{ card: CaptureCard; offered: CaptureCard[]; triage: boolean }> {
    let open = await openCards(tx, input.companyId, input.userId);
    if (open.length === 1) {
      const [own] = await tx.select(cardColumns).from(issues)
        .where(and(eq(issues.id, open[0]!.id), ownOpenCard(input.companyId, input.userId)))
        .for("update");
      if (own) return { card: own, offered: [], triage: false };
      // Closed or given to someone else a moment ago.
      open = await openCards(tx, input.companyId, input.userId);
    }
    return { card: await triageCard(tx, input.companyId, input.userId, publications), offered: open, triage: true };
  }

  /** All at once and in one order: two writers that share files would otherwise lock them crosswise and one would be aborted. */
  async function lockObjects(tx: Db, externalObjectIds: string[]) {
    await tx.select({ id: externalObjects.id }).from(externalObjects)
      .where(inArray(externalObjects.id, externalObjectIds))
      .orderBy(externalObjects.id)
      .for("update");
  }

  /** A dossier that refuses a line must not cost the photo. */
  async function writeDossier(issueId: string, write: () => Promise<unknown>) {
    try {
      await write();
    } catch (error) {
      // 4xx: the dossier itself refuses the line. Someone locked it, or edited
      // it into a shape that cannot be parsed. Retrying cannot fix that; the
      // caption and the move are in the activity entries. Anything else undoes
      // the whole transaction.
      if (!(error instanceof HttpError) || error.status >= 500) throw error;
      logger.warn({ reason: error.message, issueId }, "discord capture: the dossier refused the evidence-log line");
    }
  }

  /** The caption of a file's last evidence line on an Issue, which is where the words are kept as typed. */
  async function filedCaption(tx: Db, issueId: string, file: { providerKey: string; externalId: string }): Promise<string | null> {
    try {
      const dossier = await issueDossierService(tx).get(issueId);
      const lines = dossier ? parseEvidenceLog(dossier.document) : [];
      return lines.filter((line) => line.providerKey === file.providerKey && line.ref === file.externalId).at(-1)?.caption ?? null;
    } catch (error) {
      // Someone edited the dossier into a shape that cannot be parsed.
      if (!(error instanceof HttpError) || error.status >= 500) throw error;
      return null;
    }
  }

  /**
   * One Evidence-log line for a file that is now on an Issue. A file that was
   * already there gets one only when the engineer said something new about it.
   */
  async function logFile(tx: Db, userId: string, issueId: string, link: { providerKey: string; externalId: string; createdAt: Date }, added: boolean, caption: string, hasWords: boolean) {
    if (!added && (!hasWords || await filedCaption(tx, issueId, link) === caption)) return;
    await writeDossier(issueId, () => issueDossierService(tx).appendEvidenceLine(issueId, link, caption, { userId }));
  }

  /** Links one object to an Issue as this engineer's filing act, with its activity entry. */
  async function linkFile(tx: Db, who: { companyId: string; userId: string; discordMessageId: string }, issueId: string, externalObjectId: string, publications: ActivityPublication[]) {
    return issueEvidenceLinkService(tx).link(issueId, { externalObjectId }, CAPTURE_EVIDENCE_SOURCE, async (linkTx, result) => {
      if (!result.created) return;
      await logActivity(linkTx, {
        companyId: who.companyId,
        actorType: "user",
        actorId: who.userId,
        action: "issue.evidence_linked",
        entityType: "issue",
        entityId: issueId,
        details: {
          evidenceLinkId: result.link.id,
          externalObjectId: result.link.externalObjectId,
          providerKey: result.link.providerKey,
          objectType: result.link.objectType,
          source: CAPTURE_EVIDENCE_SOURCE,
          via: CAPTURE_VIA,
          discordMessageId: who.discordMessageId,
        },
      }, publications);
    });
  }

  /** Runs `work` in one transaction that first settles the message. Of two attempts, one gets through. */
  async function settled<T>(settle: CaptureClaim["settle"], work: (tx: Db, publications: ActivityPublication[]) => Promise<T>): Promise<T> {
    // Announced only after the commit: a rolled-back filing must not reach live subscribers or plugins.
    const publications: ActivityPublication[] = [];
    const result = await db.transaction(async (rawTx) => {
      const tx = rawTx as unknown as Db;
      if (!await settle(tx)) throw new CaptureSupersededError();
      return work(tx, publications);
    });
    for (const publication of publications) publishActivity(publication);
    return result;
  }

  async function file(input: CaptureInput, stored: StoredFile[]) {
    return settled(input.claim.settle, async (tx, publications) => {
      const { card, offered, triage } = await destination(tx, input, publications);
      await lockObjects(tx, stored.map((item) => item.externalObjectId));

      const evidenceLinkIds = new Set<string>();
      for (const item of stored) {
        const { link, created } = await linkFile(tx, input, card.id, item.externalObjectId, publications);
        evidenceLinkIds.add(link.id);
        await logFile(tx, input.userId, card.id, link, created, captureDossierCaption(item.filename, input.caption), Boolean(input.caption));
      }

      const logged = await redactActivityDetails(tx, { caption: input.caption });
      await logActivity(tx, {
        companyId: input.companyId,
        actorType: "user",
        actorId: input.userId,
        action: "discord.capture_filed",
        entityType: "issue",
        entityId: card.id,
        details: {
          discordMessageId: input.discordMessageId,
          sentAt: input.sentAt.toISOString(),
          answeredAt: new Date().toISOString(),
          attachments: input.attachments.length,
          hasCaption: Boolean(input.caption),
          caption: input.caption,
          captionExact: logged?.caption === input.caption,
          outcome: triage ? "triage" : "filed",
          offered: offered.map(({ id, identifier }) => ({ id, identifier: identifier ?? id })),
          evidenceLinkIds: [...evidenceLinkIds],
        },
      }, publications);
      return { card, offered, triage };
    });
  }

  async function run(input: CaptureInput): Promise<CaptureResult> {
    // Bytes first, all or nothing.
    const files = await download(input);
    if (!Array.isArray(files)) return files;
    const stored = await store(input, files);
    const { card, offered, triage } = await file(input, stored);
    const summary = captureSummary(files.map(({ attachment }) => attachment.filename), input.caption);
    return triage ? { kind: "triage", card, summary, offered } : { kind: "filed", card, summary };
  }

  /**
   * The engineer's captures that a number sent at `sentAt` can be about, the
   * last answered first. Not the last sent: a photo that a replay files late is
   * the one whose list the engineer saw last.
   */
  async function recentCaptures(input: PickInput): Promise<FiledCapture[]> {
    const rows = await db.select({ issueId: activityLog.entityId, details: activityLog.details, filedAt: activityLog.createdAt })
      .from(activityLog)
      .where(and(
        eq(activityLog.companyId, input.companyId),
        eq(activityLog.action, "discord.capture_filed"),
        eq(activityLog.actorId, input.userId),
        gte(activityLog.createdAt, new Date(input.sentAt.getTime() - CAPTURE_PICK_WINDOW_MS)),
      ))
      .orderBy(desc(activityLog.createdAt))
      .limit(RECENT_CAPTURES_LIMIT);
    return rows.flatMap(({ issueId, details, filedAt }) => {
      const parsed = captureFiledSchema.safeParse(details);
      // A replayed number never means a photo that was sent after it.
      return parsed.success && new Date(parsed.data.sentAt) <= input.sentAt ? [{ ...parsed.data, issueId, filedAt }] : [];
    }).sort((left, right) => right.answeredAt.localeCompare(left.answeredAt));
  }

  /** Where the capture's files are after the picks so far. The counter orders them: two entries can carry equal times. */
  async function currentPlace(tx: Db, input: PickInput, capture: FiledCapture) {
    const rows = await tx.select({ issueId: activityLog.entityId, details: activityLog.details })
      .from(activityLog)
      .where(and(
        eq(activityLog.companyId, input.companyId),
        eq(activityLog.action, "discord.capture_picked"),
        eq(activityLog.actorId, input.userId),
        gte(activityLog.createdAt, capture.filedAt),
      ));
    let place = { issueId: capture.issueId, evidenceLinkIds: capture.evidenceLinkIds, pick: 0, sentAt: null as Date | null };
    for (const { issueId, details } of rows) {
      const parsed = capturePickedSchema.safeParse(details);
      if (!parsed.success || parsed.data.captureMessageId !== capture.discordMessageId || parsed.data.pick <= place.pick) continue;
      place = { issueId, evidenceLinkIds: parsed.data.evidenceLinkIds, pick: parsed.data.pick, sentAt: new Date(parsed.data.sentAt) };
    }
    return place;
  }

  async function pick(input: PickInput): Promise<PickResult> {
    const captures = await recentCaptures(input);
    const latest = captures[0];
    if (!latest) return { kind: "no_capture" };

    // The bot had not answered the latest capture yet when this was typed. A
    // place in the list on the screen still has one meaning. Anything else may
    // be about either capture, and a wrong guess would move the wrong files.
    const wasShown = (capture: FiledCapture) => new Date(capture.answeredAt) <= input.sentAt;
    const shown = captures.find(wasShown);
    const capture = shown && resolveWp0IssuePick(input.text, shown.offered.length)?.kind === "position" ? shown : latest;
    if (!wasShown(capture)) return settled(input.settle, async () => ({ kind: "too_early" }));

    const picked = resolveWp0IssuePick(input.text, capture.offered.length);
    if (!picked) return { kind: "no_capture" };
    const named = picked.kind === "position"
      ? { where: eq(issues.id, capture.offered[picked.position - 1]!.id), reference: capture.offered[picked.position - 1]!.identifier }
      : {
        where: and(eq(issues.issueNumber, picked.number), picked.prefix ? eq(issues.identifier, `${picked.prefix}-${picked.number}`) : undefined),
        reference: `${picked.prefix ? `${picked.prefix}-` : ""}${picked.number}`,
      };
    const noMatch = { kind: "no_match", reference: named.reference } as const;

    return settled(input.settle, async (tx, publications): Promise<PickResult> => {
      // One number at a time for each engineer: the next one must see where this one put the files.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`discord-capture-pick:${input.companyId}:${input.userId}`}, 0))`);
      const place = await currentPlace(tx, input, capture);
      if (place.sentAt && input.sentAt < place.sentAt) {
        // This number failed at first, and the engineer has sent another one since. The later choice stands.
        const [current] = await tx.select(cardColumns).from(issues).where(and(eq(issues.companyId, input.companyId), eq(issues.id, place.issueId)));
        return current ? answerFor("already_there", tx, current, place.evidenceLinkIds, capture) : noMatch;
      }
      const [candidate] = await tx.select({ id: issues.id }).from(issues).where(and(named.where, ownOpenCard(input.companyId, input.userId)));
      if (!candidate) return noMatch;

      // Both rows in id order, like `issueEvidenceLinkService.move`, and only then the check that counts.
      const locked = await tx.select({ ...cardColumns, status: issues.status }).from(issues)
        .where(and(eq(issues.companyId, input.companyId), inArray(issues.id, [place.issueId, candidate.id])))
        .orderBy(issues.id)
        .for("update");
      const [target] = await tx.select(cardColumns).from(issues).where(and(eq(issues.id, candidate.id), ownOpenCard(input.companyId, input.userId)));
      if (!target) return noMatch;
      const source = locked.find((issue) => issue.id === place.issueId);
      const stays = source?.id === target.id;
      // Evidence does not leave a done Issue: the gate that let it close counted it (PC-001).
      if (!source || (source.status === "done" && !stays)) return { kind: "not_movable", card: source ?? { id: place.issueId, identifier: null, title: "" } };

      const evidenceLinkIds = stays ? place.evidenceLinkIds : await moveFiles(tx, input, { capture, evidenceLinkIds: place.evidenceLinkIds, source, target }, publications);
      if (evidenceLinkIds.length === 0) return { kind: "not_movable", card: source };
      // Also when nothing moved: it is the engineer's latest word, and an older number must not undo it.
      await logActivity(tx, {
        companyId: input.companyId,
        actorType: "user",
        actorId: input.userId,
        action: "discord.capture_picked",
        entityType: "issue",
        entityId: target.id,
        details: {
          discordMessageId: input.discordMessageId,
          sentAt: input.sentAt.toISOString(),
          captureMessageId: capture.discordMessageId,
          caption: capture.caption,
          pick: place.pick + 1,
          fromIssueId: source.id,
          fromIssueIdentifier: source.identifier,
          evidenceLinkIds,
        },
      }, publications);
      return answerFor(stays ? "already_there" : "moved", tx, target, evidenceLinkIds, capture);
    });
  }

  /** Names the files that are on `card` now, and the caption only when it is the engineer's own words. */
  async function answerFor(kind: "moved" | "already_there", tx: Db, card: CaptureCard, evidenceLinkIds: string[], capture: FiledCapture): Promise<PickResult> {
    const files = await tx.select({ name: externalObjects.displayTitle, ref: externalObjects.externalId })
      .from(issueEvidenceLinks)
      .innerJoin(externalObjects, eq(issueEvidenceLinks.externalObjectId, externalObjects.id))
      .where(and(eq(issueEvidenceLinks.issueId, card.id), inArray(issueEvidenceLinks.id, evidenceLinkIds)));
    if (files.length === 0) return { kind: "not_movable", card };
    return { kind, card, summary: captureSummary(files.map((item) => item.name ?? item.ref), capture.captionExact ? capture.caption : null) };
  }

  /** Moves what is still on `source` to `target` and returns the link ids it has there. */
  async function moveFiles(
    tx: Db,
    input: PickInput,
    { capture, evidenceLinkIds, source, target }: { capture: FiledCapture; evidenceLinkIds: string[]; source: CaptureCard; target: CaptureCard },
    publications: ActivityPublication[],
  ): Promise<string[]> {
    const links = await tx.select({
      id: issueEvidenceLinks.id,
      externalObjectId: issueEvidenceLinks.externalObjectId,
      providerKey: externalObjects.providerKey,
      externalId: externalObjects.externalId,
      name: externalObjects.displayTitle,
      // The entry that `linkFile` wrote in the transaction that created the link, so the times are equal.
      own: exists(tx.select({ one: sql`1` }).from(activityLog).where(and(
        eq(activityLog.companyId, issueEvidenceLinks.companyId),
        eq(activityLog.createdAt, issueEvidenceLinks.createdAt),
        eq(activityLog.action, "issue.evidence_linked"),
        eq(activityLog.actorId, input.userId),
        sql`${activityLog.details}->>'via' = ${CAPTURE_VIA}`,
        sql`${activityLog.details}->>'evidenceLinkId' = ${issueEvidenceLinks.id}::text`,
      ))).mapWith(Boolean),
    })
      .from(issueEvidenceLinks)
      .innerJoin(externalObjects, eq(issueEvidenceLinks.externalObjectId, externalObjects.id))
      .where(and(
        eq(issueEvidenceLinks.companyId, input.companyId),
        eq(issueEvidenceLinks.issueId, source.id),
        inArray(issueEvidenceLinks.id, evidenceLinkIds),
      ));
    await lockObjects(tx, links.map((link) => link.externalObjectId));

    const actor = { companyId: input.companyId, actorType: "user", actorId: input.userId } as const;
    const moved: string[] = [];
    for (const evidenceLinkId of evidenceLinkIds) {
      const current = links.find((link) => link.id === evidenceLinkId);
      // Someone moved or removed it on Paperclip; that decision stands.
      if (!current) continue;
      const line = (capture.captionExact ? null : await filedCaption(tx, source.id, current))
        ?? captureDossierCaption(current.name ?? current.externalId, capture.caption);
      let arrived: { link: { id: string; providerKey: string; externalId: string; createdAt: Date }; added: boolean };
      if (current.own) {
        const result = await issueEvidenceLinkService(tx).move(source.id, evidenceLinkId, target.id, async (auditTx, move) => {
          const evidence = {
            externalObjectId: move.link.externalObjectId,
            providerKey: move.link.providerKey,
            objectType: move.link.objectType,
            source: move.link.source,
            movedSource: move.movedSource,
            merged: move.merged,
            via: "discord_capture_pick",
            discordMessageId: input.discordMessageId,
          };
          await logActivity(auditTx, {
            ...actor,
            action: "issue.evidence_moved",
            entityType: "issue",
            entityId: source.id,
            details: { ...evidence, evidenceLinkId, toIssueId: target.id, toIssueIdentifier: target.identifier },
          }, publications);
          await logActivity(auditTx, {
            ...actor,
            action: "issue.evidence_linked",
            entityType: "issue",
            entityId: target.id,
            details: { ...evidence, evidenceLinkId: move.link.id, fromIssueId: source.id, fromIssueIdentifier: source.identifier },
          }, publications);
        });
        arrived = { link: result.link, added: !result.merged };
        await writeDossier(source.id, () => issueDossierService(tx).appendEvidenceMoved(
          source.id,
          { at: toDossierTimestamp(new Date()), ref: current.externalId, to: target.identifier ?? target.id },
          { userId: input.userId },
        ));
      } else {
        // The same file was on this Issue before the bot saw it, filed by someone else. That record stays.
        const result = await linkFile(tx, input, target.id, current.externalObjectId, publications);
        arrived = { link: result.link, added: result.created };
      }
      moved.push(arrived.link.id);
      await logFile(tx, input.userId, target.id, arrived.link, arrived.added, line, Boolean(capture.caption));
    }
    return moved;
  }

  /**
   * The bridge replays a 5xx and takes a 4xx as final, and nothing was filed.
   * A raw database error must not get out: the request log would print it.
   */
  async function guarded<T>(input: { companyId: string; discordMessageId: string }, code: string, work: () => Promise<T>): Promise<T | { kind: "superseded" }> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof CaptureSupersededError) return { kind: "superseded" };
      if (error instanceof HttpError && error.status >= 500) throw error;
      logger.error({ reason: failureReason(error), companyId: input.companyId, discordMessageId: input.discordMessageId }, `discord capture: ${code}`);
      throw new HttpError(500, code, { code });
    }
  }

  return {
    async capture(input: CaptureInput): Promise<CaptureResult> {
      const renewal = setInterval(() => {
        input.claim.renew().catch((err) => logger.warn({ err, companyId: input.companyId }, "discord capture: claim renewal failed"));
      }, CAPTURE_CLAIM_RENEW_MS);
      try {
        return await guarded(input, "capture_not_filed", () => run({
          ...input,
          caption: storableText(input.caption ?? "") || null,
          attachments: input.attachments.map((attachment) => ({ ...attachment, filename: storableText(attachment.filename) })),
        }));
      } finally {
        clearInterval(renewal);
      }
    },

    /** F-CAP-5: a bare number names the Issue for the engineer's latest capture, the first time and every time after. */
    async pickIssue(input: PickInput): Promise<PickResult> {
      return guarded(input, "capture_not_moved", () => pick(input));
    },
  };
}
