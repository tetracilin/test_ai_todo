import { and, desc, eq, inArray, isNull, notInArray, or, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { externalObjects, issues, projects } from "@paperclipai/db";
import { isAllowedContentType, normalizeUploadAttachmentContentType } from "../attachment-types.js";
import { HttpError } from "../errors.js";
import { logger } from "../middleware/logger.js";
import type { StorageService } from "../storage/types.js";
import { logActivity, publishActivity, type ActivityPublication } from "./activity-log.js";
import { ensureTriageLabelId } from "./discord-intake.js";
import { sniffAndValidateContentType, uploadMinioEvidenceFile } from "./evidence-provider-minio.js";
import { issueDossierService } from "./issue-dossier.js";
import { issueEvidenceLinkService, type EvidenceSource } from "./issue-evidence-links.js";
import { issueService } from "./issues.js";
import {
  STRUCTURING_MAX_CARDS,
  parseStructuringOutput,
  type CaptureEvidenceType,
  type StructuringCard,
  type StructuringClient,
  type StructuringUnavailableReason,
  storableText,
} from "./wp0-structuring.js";

// F-CAP-1 capture pipeline and F-CAP-2 fallback (WP-0 verb 1).
//
// A photo or file an engineer DMs the bot becomes evidence on one of their own
// open Issues: fetch the bytes, ask the model ONCE which Issue it belongs to,
// store the bytes in the evidence bucket, link them with `source = bot`, and
// write one dossier Evidence-log line carrying the caption verbatim.
//
// Everything slow (download, upload, model) happens first and leaves nothing
// behind that counts as filed. Everything that files the capture happens in ONE
// transaction: settling the message, checking that the engineer still owns the
// Issue, every link, every dossier line. So a capture is filed whole, on one
// Issue, by one attempt, or not at all, and a retry can start from scratch.
//
// Whatever goes wrong after the bytes are in hand, the capture is still filed:
// an unusable model answer is re-prompted once and then lands on the engineer's
// triage Issue, and so does a provider that cannot be reached. The only
// outcomes that store nothing are a download that failed (the engineer
// resends) and an evidence store that is down (the bridge replays the message).

/** This is the first and only `bot` producer (PC-011 AC2): a filing act that arrived through the chat bot. */
const CAPTURE_EVIDENCE_SOURCE: EvidenceSource = "bot";

/** Discord serves attachment bytes from these hosts only; nothing else is ever fetched. */
export const DISCORD_ATTACHMENT_HOSTS = ["cdn.discordapp.com", "media.discordapp.net"] as const;
export const MEDIA_FETCH_TIMEOUT_MS = 30_000;
/** The model is asked at most twice per capture: the one call, and the one re-prompt of F-CAP-2. */
export const CAPTURE_MAX_LLM_CALLS = 2;
/** Well inside `DM_CLAIM_STALE_MS`, so a slow capture is never taken for a crashed one. */
export const CAPTURE_CLAIM_RENEW_MS = 30_000;
export const CAPTURE_TRIAGE_CARD_TITLE = "Unsorted chat captures";
const CLOSED_ISSUE_STATUSES = ["done", "cancelled"];
const SUMMARY_CAPTION_MAX_CHARS = 80;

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
  /** The engineer's text for this capture: the media message's own text and/or the paired message. */
  caption: string | null;
  attachments: CaptureAttachment[];
  maxBytes: number;
  claim: CaptureClaim;
}

export type CaptureTriageReason =
  | "no_open_cards"
  /** The model answered twice and neither answer was usable. */
  | "unstructured"
  /** The model said no Issue fits. */
  | "no_match"
  /** The chosen Issue was closed or reassigned while the model was answering. */
  | "card_changed"
  | "provider_unavailable";

export type CaptureResult =
  | { kind: "filed"; card: CaptureCard; summary: string; llmCalls: number }
  | { kind: "triage"; reason: CaptureTriageReason; card: CaptureCard; summary: string; llmCalls: number }
  /** Nothing was stored; the engineer resends (a new message id, so nothing blocks it). */
  | { kind: "media_fetch_failed"; filename: string }
  /** The bytes are not what the file claims to be; nothing was stored. */
  | { kind: "media_rejected"; filename: string }
  /** Another attempt took over this message and answers it; this one stored nothing that counts. */
  | { kind: "superseded" };

export interface CaptureCard {
  id: string;
  identifier: string | null;
  title: string;
}

class MediaFetchError extends Error {}
class CaptureSupersededError extends Error {}
class CardChangedError extends Error {}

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
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

/** The dossier Evidence-log caption: what it is, its name, then the engineer's words verbatim. */
export function captureDossierCaption(input: { evidenceType: CaptureEvidenceType | null; filename: string; caption: string | null; gloss: string | null }): string {
  const parts = [`[${input.evidenceType ?? "unstructured"}] ${oneLine(input.filename)}`];
  if (input.caption) parts.push(quoteVerbatim(input.caption));
  if (input.gloss) parts.push(`(EN: ${oneLine(input.gloss)})`);
  return parts.join(" — ");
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

function triageOriginId(userId: string): string {
  return `discord-capture-triage:${userId}`;
}

export interface DiscordCaptureDeps {
  storage: StorageService;
  structuring: StructuringClient;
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

  /** The Issues a capture may be filed on. The triage Issue is the fallback destination, never a candidate. */
  async function openCards(companyId: string, userId: string) {
    const rows = await db.select({ id: issues.id, identifier: issues.identifier, title: issues.title, project: projects.name, originId: issues.originId })
      .from(issues)
      .leftJoin(projects, eq(issues.projectId, projects.id))
      .where(ownOpenCard(companyId, userId))
      .orderBy(desc(issues.updatedAt))
      .limit(STRUCTURING_MAX_CARDS + 1);
    return rows.filter((row) => row.originId !== triageOriginId(userId) && row.identifier).slice(0, STRUCTURING_MAX_CARDS);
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

  /** Files the whole capture on `target`, or on the triage Issue when it is `null`, in one transaction. */
  async function file(
    input: CaptureInput,
    target: CaptureCard | null,
    stored: StoredFile[],
    structured: { evidenceType: CaptureEvidenceType; gloss: string } | null,
    outcome: Record<string, unknown>,
  ): Promise<CaptureCard> {
    // Announced only after the commit: a rolled-back filing must not reach live subscribers or plugins.
    const publications: ActivityPublication[] = [];
    const filed = await db.transaction(async (rawTx) => {
      const tx = rawTx as unknown as Db;
      // First, because it also locks the message: of two attempts, one files.
      if (!await input.claim.settle(tx)) throw new CaptureSupersededError();

      const card = target ?? await triageCard(tx, input.companyId, input.userId, publications);
      if (target) {
        // The model took seconds to answer; the Issue may be someone else's by now.
        const [own] = await tx.select({ id: issues.id }).from(issues)
          .where(and(eq(issues.id, target.id), ownOpenCard(input.companyId, input.userId)))
          .for("update");
        if (!own) throw new CardChangedError();
      }

      // All at once and in one order: two captures that share photos would otherwise
      // lock the same objects crosswise and one of them would be aborted.
      await tx.select({ id: externalObjects.id }).from(externalObjects)
        .where(inArray(externalObjects.id, stored.map((item) => item.externalObjectId)))
        .orderBy(externalObjects.id)
        .for("update");

      for (const item of stored) {
        const { link, created } = await issueEvidenceLinkService(tx).link(card.id, { externalObjectId: item.externalObjectId }, CAPTURE_EVIDENCE_SOURCE, async (linkTx, result) => {
          if (!result.created) return;
          await logActivity(linkTx, {
            companyId: input.companyId,
            actorType: "user",
            actorId: input.userId,
            action: "issue.evidence_linked",
            entityType: "issue",
            entityId: card.id,
            details: {
              evidenceLinkId: result.link.id,
              externalObjectId: result.link.externalObjectId,
              providerKey: result.link.providerKey,
              objectType: result.link.objectType,
              source: CAPTURE_EVIDENCE_SOURCE,
              via: "discord_capture",
              discordMessageId: input.discordMessageId,
              evidenceType: structured?.evidenceType ?? null,
            },
          }, publications);
        });
        // A re-sent photo that is already on this Issue is the same filing act: no second line.
        if (!created) continue;
        const line = captureDossierCaption({
          evidenceType: structured?.evidenceType ?? null,
          filename: item.filename,
          caption: input.caption,
          gloss: structured?.gloss ?? null,
        });
        try {
          await issueDossierService(tx).appendEvidenceLine(card.id, link, line, { userId: input.userId });
        } catch (error) {
          // 4xx: the dossier itself refuses the line. Someone locked it, or edited
          // it into a shape that cannot be parsed. Retrying cannot fix that and
          // must not cost the photo; the caption is in the activity entry below.
          // Anything else undoes the whole filing.
          if (!(error instanceof HttpError) || error.status >= 500) throw error;
          logger.warn({ reason: error.message, issueId: card.id }, "discord capture: the dossier refused the evidence-log line");
        }
      }

      await logActivity(tx, {
        companyId: input.companyId,
        actorType: "user",
        actorId: input.userId,
        action: "discord.capture_filed",
        entityType: "issue",
        entityId: card.id,
        details: {
          discordMessageId: input.discordMessageId,
          attachments: input.attachments.length,
          hasCaption: Boolean(input.caption),
          caption: input.caption,
          gloss: structured?.gloss ?? null,
          ...outcome,
        },
      }, publications);
      return { id: card.id, identifier: card.identifier, title: card.title };
    });
    for (const publication of publications) publishActivity(publication);
    return filed;
  }

  async function run(input: CaptureInput): Promise<CaptureResult> {
    // 1. Bytes first, all or nothing.
    const files = await download(input);
    if (!Array.isArray(files)) return files;
    // Stored before the model is asked: while the store is down the bridge
    // retries for a day, and every retry would pay for the same answer again.
    const stored = await store(input, files);
    const summary = captureSummary(files.map(({ attachment }) => attachment.filename), input.caption);

    // 2. Zero open Issues goes to triage explicitly, with no model call at all.
    const cards = await openCards(input.companyId, input.userId);
    if (cards.length === 0) {
      const card = await file(input, null, stored, null, { outcome: "triage", reason: "no_open_cards", llmCalls: 0 });
      return { kind: "triage", reason: "no_open_cards", card, summary, llmCalls: 0 };
    }

    // 3. The one bounded call, and at most one re-prompt when its answer is unusable.
    const offered: StructuringCard[] = cards.map((card) => ({ identifier: card.identifier!, title: card.title, project: card.project }));
    const identifiers = offered.map((card) => card.identifier);
    const message = { caption: input.caption, filenames: input.attachments.map((attachment) => attachment.filename) };
    let llmCalls = 0;
    let previousReply: string | undefined;
    let structured: ReturnType<typeof parseStructuringOutput> = null;
    let unavailable: StructuringUnavailableReason | null = null;
    while (llmCalls < CAPTURE_MAX_LLM_CALLS && !structured) {
      llmCalls += 1;
      const reply = await deps.structuring.call({ companyId: input.companyId, cards: offered, message, previousReply });
      if (!reply.ok) {
        unavailable = reply.reason;
        break;
      }
      structured = parseStructuringOutput(reply.text, identifiers);
      previousReply = reply.text;
    }

    // 4. A usable answer naming one of the engineer's own Issues files the evidence there.
    const chosen = structured?.card ? cards.find((card) => card.identifier === structured!.card) ?? null : null;
    let reason: CaptureTriageReason = unavailable ? "provider_unavailable" : structured ? "no_match" : "unstructured";
    if (structured && chosen) {
      try {
        const card = await file(input, chosen, stored, structured, { outcome: "filed", llmCalls, evidenceType: structured.evidenceType });
        return { kind: "filed", card, summary, llmCalls };
      } catch (error) {
        if (!(error instanceof CardChangedError)) throw error;
        reason = "card_changed";
      }
    }

    // 5. F-CAP-2: everything else is filed raw on the triage Issue. Never lost.
    const card = await file(input, null, stored, structured, { outcome: "triage", reason, llmCalls, ...(unavailable ? { providerFailure: unavailable } : {}) });
    return { kind: "triage", reason, card, summary, llmCalls };
  }

  return {
    async capture(input: CaptureInput): Promise<CaptureResult> {
      const renewal = setInterval(() => {
        input.claim.renew().catch((err) => logger.warn({ err, companyId: input.companyId }, "discord capture: claim renewal failed"));
      }, CAPTURE_CLAIM_RENEW_MS);
      try {
        return await run({
          ...input,
          caption: storableText(input.caption ?? "") || null,
          attachments: input.attachments.map((attachment) => ({ ...attachment, filename: storableText(attachment.filename) })),
        });
      } catch (error) {
        if (error instanceof CaptureSupersededError) return { kind: "superseded" };
        if (error instanceof HttpError && error.status >= 500) throw error;
        // The bridge replays a 5xx and takes a 4xx as final, and nothing was filed.
        // A raw database error must not get out: the request log would print it.
        logger.error({ reason: failureReason(error), companyId: input.companyId, discordMessageId: input.discordMessageId }, "discord capture: filing failed");
        throw new HttpError(500, "capture_not_filed", { code: "capture_not_filed" });
      } finally {
        clearInterval(renewal);
      }
    },
  };
}
