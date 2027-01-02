import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { and, eq, inArray, isNull, lte, ne, or } from "drizzle-orm";
import { Router, type Request, type Response } from "express";
import { z } from "zod";
import type { Db } from "@paperclipai/db";
import {
  companies,
  companyMemberships,
  discordDeliveryAttempts,
  discordGuildIntegrations,
  discordInboundRequests,
  discordLinkCodes,
  discordNotificationPreferences,
  discordProjectChannelMappings,
  discordUserLinks,
  integrationEventOutbox,
  issues,
  projects,
} from "@paperclipai/db";
import { classifyWp0Inbound, renderWp0HelpMessage, renderWp0Message, resolveWp0CardReference, resolveWp0Verb, splitWp0IntakeText } from "@paperclipai/shared";
import {
  isAllowedContentType,
  normalizeIssueAttachmentMaxBytes,
  normalizeUploadAttachmentContentType,
} from "../attachment-types.js";
import { badRequest, forbidden, HttpError } from "../errors.js";
import { isUniqueViolation } from "../db-errors.js";
import { discordBriefService, issueUrl } from "../services/discord-brief.js";
import { captureIssueList, captureIssueTitle, discordCaptureService, type MediaFetch, type PickResult } from "../services/discord-capture.js";
import { discordDmInbox } from "../services/discord-dm-inbox.js";
import { confidentialTermsFilter } from "../services/confidential-terms.js";
import { discordIntakeService } from "../services/discord-intake.js";
import { issueService } from "../services/issues.js";
import { createStorageService } from "../storage/service.js";
import type { StorageProvider } from "../storage/types.js";
import { assertCompanyAccess, assertInstanceAdmin } from "./authz.js";

export const DISCORD_NOTIFICATION_EVENTS = [
  "issue.created",
  "issue.status_changed",
  "issue.assignee_changed",
  "issue.priority_changed",
  "issue.comment_created",
  "issue.mentioned",
  "issue.blocked",
  "issue.unblocked",
  "issue.completed",
] as const;

const eventType = z.enum(DISCORD_NOTIFICATION_EVENTS);
const bridgeTaskSchema = z.object({
  discordInteractionId: z.string().trim().min(1).max(128),
  discordUserId: z.string().trim().min(1).max(128),
  guildId: z.string().trim().min(1).max(128).nullable(),
  channelId: z.string().trim().min(1).max(128),
  parentChannelId: z.string().trim().min(1).max(128).nullable().optional(),
  commandName: z.literal("paperclip task create"),
  title: z.string().trim().min(1).max(200),
  description: z.string().trim().max(8_000).optional(),
  priority: z.enum(["low", "medium", "high", "urgent"]).optional(),
}).strict();
const preferenceSchema = z.object({
  companyId: z.string().trim().min(1),
  preferences: z.array(z.object({
    eventType,
    enabled: z.boolean(),
    deliveryMode: z.enum(["dm", "channel"]),
    channelId: z.string().trim().min(1).max(128).nullable(),
  }).strict()).max(DISCORD_NOTIFICATION_EVENTS.length),
}).strict();
const mappingSchema = z.object({
  guildId: z.string().trim().min(1).max(128),
  channelId: z.string().trim().min(1).max(128),
  projectId: z.string().uuid(),
  enabled: z.boolean().default(true),
  allowTaskCreate: z.boolean().default(false),
  notificationEvents: z.array(eventType).default([]),
}).strict();
const acknowledgementSchema = z.object({
  outcome: z.enum(["delivered", "suppressed", "retryable_failure", "terminal_failure"]),
  discordMessageId: z.string().trim().min(1).max(128).optional(),
  errorCode: z.string().trim().min(1).max(80).optional(),
  retryAfterSeconds: z.number().finite().min(0).max(86_400).optional(),
}).strict();
// Attachment metadata only: the bridge forwards what Discord reports and the
// server decides before any byte is fetched (F-DM-2). Discord caps a message at
// 10 attachments and 4000 characters (Nitro), so these bounds never reject a
// real DM.
const dmAttachmentsSchema = z.array(z.object({
  id: z.string().trim().min(1).max(128),
  filename: z.string().trim().min(1).max(260),
  contentType: z.string().trim().max(255).nullable(),
  size: z.number().int().min(0),
  // F-CAP-1: where Discord serves the bytes. Optional so a bridge from before
  // F-CAP-1 still works; the capture service re-checks the host before fetching.
  url: z.string().url().max(2_048).optional(),
  // F-004-3: the name as the engineer wrote it. Discord strips accents and
  // spaces from `filename`, so a confidential name may only show here.
  title: z.string().max(1_024).nullable().optional(),
}).strict()).max(10).default([]);
const dmInboundSchema = z.object({
  discordUserId: z.string().trim().min(1).max(128),
  messageId: z.string().trim().min(1).max(128),
  channelId: z.string().trim().min(1).max(128),
  content: z.string().max(4_000),
  attachments: dmAttachmentsSchema,
  // F-004-1: the snapshot of a Discord forward, which carries its own text and
  // attachments; the forwarding DM itself has none. The ids are null when
  // Discord omits the reference.
  forwarded: z.object({
    messageId: z.string().trim().min(1).max(128).nullable(),
    channelId: z.string().trim().min(1).max(128).nullable(),
    content: z.string().max(4_000),
    attachments: dmAttachmentsSchema,
  }).strict().optional(),
  // F-DM-3: Discord's own timestamp, and whether this is a replay of history
  // the bridge missed. Optional so a bridge from before F-DM-3 still works.
  messageCreatedAt: z.string().datetime({ offset: true }).optional(),
  replay: z.boolean().optional(),
  // F-CAP-1 message pairing: the text message the bridge paired with this media
  // message (photo first and caption next, or the other way round). The two
  // form ONE capture, so the caption's own message id is settled with it.
  caption: z.object({
    messageId: z.string().trim().min(1).max(128),
    content: z.string().max(4_000),
    messageCreatedAt: z.string().datetime({ offset: true }).optional(),
  }).strict().optional(),
}).strict();
const dmDowntimeSchema = z.object({
  startedAt: z.string().datetime({ offset: true }),
  endedAt: z.string().datetime({ offset: true }),
  cause: z.enum(["paperclip_unreachable", "gateway_disconnected", "bridge_restarted"]),
  affectedUsers: z.number().int().min(0).max(10_000),
  replayedMessages: z.number().int().min(0).max(1_000_000),
}).strict();
const DISCORD_DELIVERY_MAX_ATTEMPTS = 8;
const LINK_CODE_RATE_LIMIT = { max: 5, windowMs: 10 * 60 * 1000 };
const TASK_CREATE_GUILD_RATE_LIMIT = { max: 60, windowMs: 60 * 1000 };
const TASK_CREATE_INTERACTION_RATE_LIMIT = { max: 3, windowMs: 60 * 1000 };
const DM_INBOUND_USER_RATE_LIMIT = { max: 30, windowMs: 60 * 1000 };
const DM_ECHO_MAX_CHARS = 80;
/** Verbs an engineer types next to a photo to have it filed ("nộp bằng chứng"): they ask for the capture, they do not describe it. */
const FILING_VERBS: readonly string[] = ["capture", "evidence"];

/** What a text means next to a photo: words that describe it, a request to file it, or a message of its own. */
function captionRole(text: string): "caption" | "filing_verb" | "own_message" {
  if (splitWp0IntakeText(text)) return "own_message";
  const verb = resolveWp0Verb(text);
  if (!verb) return "caption";
  return FILING_VERBS.includes(verb) ? "filing_verb" : "own_message";
}

/** The answer to a number that was about a capture, or `null` when it was not about one. */
function pickReply(result: Exclude<PickResult, { kind: "superseded" }>, text: string): string | null {
  const name = (card: { id: string; identifier: string | null }) => card.identifier ?? card.id;
  switch (result.kind) {
    case "no_capture": return null;
    case "moved": return renderWp0Message("capture_moved", { summary: result.summary, card: name(result.card), title: captureIssueTitle(result.card.title) });
    case "already_there": return renderWp0Message("capture_already_there", { summary: result.summary, card: name(result.card) });
    case "no_match": return renderWp0Message("capture_pick_no_match", { input: result.reference });
    case "too_early": return renderWp0Message("capture_pick_too_early", { input: text });
    case "not_movable": return renderWp0Message("capture_not_movable", { card: name(result.card) });
  }
}

function createSlidingWindowRateLimiter() {
  const attempts = new Map<string, number[]>();

  return (key: string, limit: { max: number; windowMs: number }) => {
    const now = Date.now();
    const windowStart = now - limit.windowMs;
    const active = (attempts.get(key) ?? []).filter((attemptedAt) => attemptedAt > windowStart);
    if (active.length >= limit.max) {
      attempts.set(key, active);
      return false;
    }
    active.push(now);
    attempts.set(key, active);
    return true;
  };
}

function codeHash(value: string) {
  return createHash("sha256").update(value).digest("hex");
}
function bridgeAuthorized(header: string | undefined) {
  const expected = process.env.PAPERCLIP_DISCORD_BRIDGE_TOKEN?.trim();
  const supplied = header?.replace(/^Bearer\s+/i, "").trim();
  if (!expected || !supplied) return false;
  const left = Buffer.from(expected);
  const right = Buffer.from(supplied);
  return left.length === right.length && timingSafeEqual(left, right);
}
function assertBridge(req: { header(name: string): string | undefined }) {
  if (!process.env.PAPERCLIP_DISCORD_BRIDGE_TOKEN?.trim()) throw asHttp("bridge_not_configured", 401);
  if (!bridgeAuthorized(req.header("authorization"))) throw asHttp("bridge_auth_required", 401);
}
function asHttp(code: string, status: number) {
  if (status === 401) return new HttpError(401, code, { code });
  if (status === 403) return forbidden(code, { code });
  return new HttpError(status, code, { code });
}

export interface DiscordIntegrationRouteOptions {
  externalStorage?: StorageProvider | null;
  /** Overrides for the capture pipeline's one outbound call, to the Discord CDN. */
  capture?: { fetchMedia?: MediaFetch };
}

export function discordIntegrationRoutes(db: Db, opts: DiscordIntegrationRouteOptions = {}) {
  const router = Router();
  const issueSvc = issueService(db);
  const dmInbox = discordDmInbox(db);
  const intakeSvc = discordIntakeService(db);
  const briefSvc = discordBriefService(db);
  // F-CAP-1: captured bytes go to the evidence bucket (PC-007 AC1), the same
  // store the evidence upload route uses. Without one there is nowhere to keep
  // a capture, and the engineer is told so.
  const captureSvc = opts.externalStorage
    ? discordCaptureService(db, {
      storage: createStorageService(opts.externalStorage),
      fetchMedia: opts.capture?.fetchMedia,
    })
    : null;
  const confidential = confidentialTermsFilter(process.env.PAPERCLIP_WP0_CONFIDENTIAL_TERMS_FILE?.trim() || null);
  const helpMessage = renderWp0HelpMessage({ photosStored: captureSvc !== null });
  const allowRequest = createSlidingWindowRateLimiter();


  // A linked Discord account acts only for an active, non-viewer member. Shared
  // by task-create and the DM surface so the two gates cannot drift apart.
  async function activeContributorMembership(companyId: string, userId: string) {
    return db.select({ id: companyMemberships.id }).from(companyMemberships).where(and(eq(companyMemberships.companyId, companyId), eq(companyMemberships.principalType, "user"), eq(companyMemberships.principalId, userId), eq(companyMemberships.status, "active"), or(isNull(companyMemberships.membershipRole), ne(companyMemberships.membershipRole, "viewer")))).then((rows) => rows[0] ?? null);
  }

  async function browserUser(req: { actor: { type: string; userId?: string } }) {
    if (req.actor.type !== "board" || !req.actor.userId) throw asHttp("board_auth_required", 401);
    return req.actor.userId;
  }
  async function assertCompanyAccessCoded(req: Request, companyId: string) {
    try {
      assertCompanyAccess(req, companyId);
    } catch (err) {
      if (err instanceof HttpError && err.status === 403) throw forbidden(`${err.message}`, { code: "permission_denied" });
      throw err;
    }
  }
  async function settings(userId: string, companyId: string) {
    const [link, preferences, guilds, mappings] = await Promise.all([
      db.select().from(discordUserLinks).where(and(eq(discordUserLinks.companyId, companyId), eq(discordUserLinks.userId, userId), eq(discordUserLinks.active, true))).then((rows) => rows[0] ?? null),
      db.select().from(discordNotificationPreferences).where(and(eq(discordNotificationPreferences.companyId, companyId), eq(discordNotificationPreferences.userId, userId))),
      db.select().from(discordGuildIntegrations).where(eq(discordGuildIntegrations.companyId, companyId)).then((rows) => rows.filter((row) => row.enabled)),
      db.select().from(discordProjectChannelMappings).where(eq(discordProjectChannelMappings.companyId, companyId)).then((rows) => rows.filter((row) => row.enabled)),
    ]);
    const byEvent = new Map(preferences.map((row) => [row.eventType, row]));
    return {
      link: { status: link ? "linked" : "unlinked", discordUserId: link?.discordUserId ?? null },
      // Whether the bridge token is set, so the UI does not offer a link code
      // that no bot can consume. The token value itself is never returned.
      bridgeConfigured: Boolean(process.env.PAPERCLIP_DISCORD_BRIDGE_TOKEN?.trim()),
      preferences: DISCORD_NOTIFICATION_EVENTS.map((name) => {
        const row = byEvent.get(name);
        return { eventType: name, enabled: row?.enabled ?? false, deliveryMode: row?.deliveryMode ?? "dm", channelId: row?.channelId ?? null };
      }),
      // Guilds and channel mappings the caller can use for notification-channel
      // selection. Only guildId/channelId are surfaced: the server does not own
      // display names for either, so no labels are returned.
      guilds: guilds.map((guild) => ({ guildId: guild.guildId, enabled: guild.enabled })),
      channels: mappings.map((mapping) => ({
        guildId: mapping.guildId,
        channelId: mapping.channelId,
        projectId: mapping.projectId,
        enabled: mapping.enabled,
        allowTaskCreate: mapping.allowTaskCreate,
        notificationEvents: mapping.notificationEvents,
      })),
    };
  }

  router.get("/integrations/discord/settings", async (req, res) => {
    const userId = await browserUser(req);
    const companyId = typeof req.query.companyId === "string" ? req.query.companyId : null;
    if (!companyId) throw badRequest("companyId is required");
    assertCompanyAccessCoded(req, companyId);
    res.json(await settings(userId, companyId));
  });

  router.post("/integrations/discord/link-codes", async (req, res) => {
    const userId = await browserUser(req);
    const companyId = typeof req.body?.companyId === "string" ? req.body.companyId : null;
    if (!companyId) throw badRequest("companyId is required");
    assertCompanyAccessCoded(req, companyId);
    if (!allowRequest(`link-code:${userId}`, LINK_CODE_RATE_LIMIT)) throw asHttp("link_code_rate_limited", 429);
    const code = randomBytes(24).toString("base64url");
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
    await db.insert(discordLinkCodes).values({ companyId, userId, codeHash: codeHash(code), expiresAt });
    res.status(201).json({ code, expiresAt: expiresAt.toISOString() });
  });

  const updatePreferences = async (req: Request, res: Response) => {
    const userId = await browserUser(req);
    const input = preferenceSchema.parse(req.body);
    const companyId = input.companyId;
    await assertCompanyAccessCoded(req, companyId);
    const channelIds = input.preferences
      .filter((preference) => preference.enabled && preference.deliveryMode === "channel" && preference.channelId)
      .map((preference) => preference.channelId!);
    if (channelIds.length > 0) {
      const mappings = await db.select({ channelId: discordProjectChannelMappings.channelId })
        .from(discordProjectChannelMappings)
        .where(and(
          eq(discordProjectChannelMappings.companyId, companyId),
          eq(discordProjectChannelMappings.enabled, true),
          inArray(discordProjectChannelMappings.channelId, [...new Set(channelIds)]),
        ));
      if (mappings.length !== new Set(channelIds).size) {
        throw forbidden("notification_channel_not_mapped", { code: "notification_channel_not_mapped" });
      }
    }
    const now = new Date();
    for (const preference of input.preferences) {
      await db.insert(discordNotificationPreferences).values({ companyId, userId, ...preference, updatedAt: now })
        .onConflictDoUpdate({ target: [discordNotificationPreferences.companyId, discordNotificationPreferences.userId, discordNotificationPreferences.eventType], set: { enabled: preference.enabled, deliveryMode: preference.deliveryMode, channelId: preference.channelId, updatedAt: now } });
    }
    res.json(await settings(userId, companyId));
  };

  router.patch("/integrations/discord/preferences", updatePreferences);
  // Legacy Account Settings client path. Both endpoints retain caller-owned
  // preference semantics while deployments migrate to the approved contract.
  router.put("/integrations/discord/notification-preferences", updatePreferences);

  const updateChannelMapping = async (req: Request, res: Response) => {
    const userId = await browserUser(req);
    const companyId = typeof req.body?.companyId === "string" ? req.body.companyId : null;
    if (!companyId) throw badRequest("companyId is required");
    assertCompanyAccessCoded(req, companyId);
    assertInstanceAdmin(req);
    const { companyId: _companyId, ...input } = mappingSchema.extend({ companyId: z.string().uuid() }).parse(req.body);
    const project = await db.select({ id: projects.id }).from(projects).where(and(eq(projects.id, input.projectId), eq(projects.companyId, companyId))).then((rows) => rows[0] ?? null);
    if (!project) throw forbidden("project_access_denied", { code: "project_access_denied" });
    const existingMapping = await db.select({ companyId: discordProjectChannelMappings.companyId })
      .from(discordProjectChannelMappings)
      .where(and(
        eq(discordProjectChannelMappings.guildId, input.guildId),
        eq(discordProjectChannelMappings.channelId, input.channelId),
      ))
      .then((rows) => rows[0] ?? null);
    if (existingMapping && existingMapping.companyId !== companyId) {
      throw forbidden("discord_channel_already_mapped", { code: "discord_channel_already_mapped" });
    }
    const now = new Date();
    const writtenMapping = await db.insert(discordProjectChannelMappings).values({ companyId, ...input, createdByUserId: userId, updatedAt: now })
      .onConflictDoUpdate({
        target: [discordProjectChannelMappings.guildId, discordProjectChannelMappings.channelId],
        set: { projectId: input.projectId, enabled: input.enabled, allowTaskCreate: input.allowTaskCreate, notificationEvents: input.notificationEvents, updatedAt: now },
        setWhere: eq(discordProjectChannelMappings.companyId, companyId),
      })
      .returning({ id: discordProjectChannelMappings.id });
    if (!writtenMapping[0]) {
      throw forbidden("discord_channel_already_mapped", { code: "discord_channel_already_mapped" });
    }
    await db.insert(discordGuildIntegrations).values({ companyId, guildId: input.guildId, enabled: true, createdByUserId: userId, updatedAt: now })
      .onConflictDoUpdate({ target: [discordGuildIntegrations.companyId, discordGuildIntegrations.guildId], set: { enabled: true, updatedAt: now } });
    res.status(201).json({ ok: true });
  };

  router.put("/integrations/discord/settings/channel-mappings", updateChannelMapping);
  router.put("/integrations/discord/channel-mappings", updateChannelMapping);

  const consumeLinkCode = async (req: Request, res: Response) => {
    assertBridge(req);
    const input = z.object({ code: z.string().trim().min(1).max(200), discordUserId: z.string().trim().min(1).max(128), guildId: z.string().trim().min(1).max(128).nullable().optional() }).strict().parse(req.body);
    const now = new Date();
    await db.transaction(async (tx) => {
      const code = await tx.select().from(discordLinkCodes).where(eq(discordLinkCodes.codeHash, codeHash(input.code))).then((rows) => rows[0] ?? null);
      if (!code) throw asHttp("invalid_link_code", 400);
      if (code.consumedAt) throw asHttp("link_code_used", 400);
      if (code.expiresAt <= now) throw asHttp("expired_link_code", 400);
      const existing = await tx.select().from(discordUserLinks).where(and(eq(discordUserLinks.companyId, code.companyId), eq(discordUserLinks.discordUserId, input.discordUserId))).then((rows) => rows[0] ?? null);
      if (existing?.active && existing.userId !== code.userId) throw asHttp("discord_account_already_linked", 409);
      const consumed = await tx.update(discordLinkCodes).set({ consumedAt: now })
        .where(and(eq(discordLinkCodes.id, code.id), isNull(discordLinkCodes.consumedAt)))
        .returning({ id: discordLinkCodes.id });
      if (!consumed[0]) throw asHttp("link_code_used", 400);
      await tx.insert(discordUserLinks).values({ companyId: code.companyId, userId: code.userId, discordUserId: input.discordUserId, active: true, primary: true, updatedAt: now })
        .onConflictDoUpdate({ target: [discordUserLinks.companyId, discordUserLinks.discordUserId], set: { userId: code.userId, active: true, primary: true, unlinkedAt: null, updatedAt: now } });
    });
    res.json({ status: "linked" });
  };

  router.post("/integrations/discord/link-codes/consume", consumeLinkCode);
  router.post("/integrations/discord/link", consumeLinkCode);

  router.post("/integrations/discord/unlink", async (req, res) => {
    assertBridge(req);
    const input = z.object({
      companyId: z.string().uuid(),
      discordUserId: z.string().trim().min(1).max(128),
    }).strict().parse(req.body);
    const now = new Date();
    const linked = await db.update(discordUserLinks).set({ active: false, unlinkedAt: now, updatedAt: now }).where(and(
      eq(discordUserLinks.companyId, input.companyId),
      eq(discordUserLinks.discordUserId, input.discordUserId),
      eq(discordUserLinks.active, true),
    )).returning();
    for (const link of linked) {
      await db.update(discordNotificationPreferences).set({ enabled: false, updatedAt: now }).where(and(
        eq(discordNotificationPreferences.companyId, link.companyId),
        eq(discordNotificationPreferences.userId, link.userId),
      ));
    }
    res.json({ status: "unlinked" });
  });

  // Board-authenticated disconnect scoped to the caller + company. This is the
  // browser-facing counterpart to the bridge `/unlink` endpoint: it deactivates
  // ONLY the current user's Discord link for the given company and disables the
  // caller's notification preferences, and it does NOT require bridge bearer
  // credentials. The bridge `/unlink` route above is preserved unchanged for
  // bridge-only flows.
  router.post("/integrations/discord/disconnect", async (req, res) => {
    const userId = await browserUser(req);
    const companyId = typeof req.body?.companyId === "string" ? req.body.companyId : null;
    if (!companyId) throw badRequest("companyId is required");
    assertCompanyAccessCoded(req, companyId);
    const now = new Date();
    await db.update(discordUserLinks).set({ active: false, unlinkedAt: now, updatedAt: now }).where(and(eq(discordUserLinks.companyId, companyId), eq(discordUserLinks.userId, userId), eq(discordUserLinks.active, true)));
    await db.update(discordNotificationPreferences).set({ enabled: false, updatedAt: now }).where(and(eq(discordNotificationPreferences.companyId, companyId), eq(discordNotificationPreferences.userId, userId)));
    res.json(await settings(userId, companyId));
  });

  router.post("/integrations/discord/commands/task-create", async (req, res) => {
    assertBridge(req);
    const input = bridgeTaskSchema.parse(req.body);
    const guildKey = input.guildId ?? "direct-message";
    if (!allowRequest(`task-create:guild:${guildKey}`, TASK_CREATE_GUILD_RATE_LIMIT)
      || !allowRequest(`task-create:interaction:${guildKey}:${input.discordInteractionId}`, TASK_CREATE_INTERACTION_RATE_LIMIT)) {
      throw asHttp("task_create_rate_limited", 429);
    }
    const existing = await db.select().from(discordInboundRequests).where(eq(discordInboundRequests.discordInteractionId, input.discordInteractionId)).then((rows) => rows[0] ?? null);
    if (existing?.issueId) {
      const issue = await db.select().from(issues).where(eq(issues.id, existing.issueId)).then((rows) => rows[0] ?? null);
      if (issue) return res.json({ duplicate: true, issue: { id: issue.id, identifier: issue.identifier, title: issue.title, url: issueUrl(issue) } });
    }
    if (existing) throw asHttp("interaction_conflict", 409);
    const mapping = await db.select().from(discordProjectChannelMappings)
      .innerJoin(discordGuildIntegrations, and(
        eq(discordGuildIntegrations.companyId, discordProjectChannelMappings.companyId),
        eq(discordGuildIntegrations.guildId, discordProjectChannelMappings.guildId),
        eq(discordGuildIntegrations.enabled, true),
      ))
      .where(and(
        eq(discordProjectChannelMappings.guildId, input.guildId ?? ""),
        inArray(discordProjectChannelMappings.channelId, [input.channelId, input.parentChannelId ?? ""]),
        eq(discordProjectChannelMappings.enabled, true),
      ))
      .then((rows) => rows[0]?.discord_project_channel_mappings ?? null);
    if (!mapping) throw asHttp("channel_not_mapped", 403);
    if (!mapping.allowTaskCreate) throw asHttp("task_creation_disabled", 403);
    const link = await db.select().from(discordUserLinks).where(and(eq(discordUserLinks.companyId, mapping.companyId), eq(discordUserLinks.discordUserId, input.discordUserId), eq(discordUserLinks.active, true))).then((rows) => rows[0] ?? null);
    if (!link) throw asHttp("not_linked", 403);
    const membership = await activeContributorMembership(mapping.companyId, link.userId);
    if (!membership) throw asHttp("project_access_denied", 403);
    try {
      await db.insert(discordInboundRequests).values({ discordInteractionId: input.discordInteractionId, discordUserId: input.discordUserId, guildId: input.guildId, channelId: input.channelId, commandName: input.commandName, companyId: mapping.companyId, status: "processing" });
    } catch (error) {
      // A second bridge delivery can race after the initial read. Treat an
      // already-completed interaction as a replay; never leak a database error
      // or attempt another issue create.
      if (!isUniqueViolation(error, "discord_inbound_requests_interaction_uq")) throw error;
      const racedRows = await db.select().from(discordInboundRequests).where(eq(discordInboundRequests.discordInteractionId, input.discordInteractionId));
      const raced = racedRows[0] ?? null;
      if (raced?.issueId) {
        const issueRows = await db.select().from(issues).where(eq(issues.id, raced.issueId));
        const issue = issueRows[0] ?? null;
        if (issue) return res.json({ duplicate: true, issue: { id: issue.id, identifier: issue.identifier, title: issue.title, url: issueUrl(issue) } });
      }
      throw asHttp("interaction_conflict", 409);
    }
    try {
      const issue = await issueSvc.create(mapping.companyId, { idempotencyKey: `discord:${input.discordInteractionId}`, allowDuplicate: true, title: input.title, description: input.description ?? null, priority: input.priority === "urgent" ? "high" : input.priority ?? "medium", projectId: mapping.projectId, createdByUserId: link.userId, originKind: "discord", originId: input.discordInteractionId, originFingerprint: input.discordInteractionId } as never);
      const event = await db.insert(integrationEventOutbox).values({ idempotencyKey: `discord:issue.created:${issue.id}`, companyId: mapping.companyId, projectId: mapping.projectId, issueId: issue.id, eventType: "issue.created", origin: "discord", originDiscordChannelId: input.channelId, payload: { issueIdentifier: issue.identifier, title: issue.title, issueUrl: issueUrl(issue) } }).returning().then((rows) => rows[0]!);
      await db.update(discordInboundRequests).set({ issueId: issue.id, status: "succeeded", updatedAt: new Date() }).where(eq(discordInboundRequests.discordInteractionId, input.discordInteractionId));
      const recipients = await db.select().from(discordProjectChannelMappings).where(and(eq(discordProjectChannelMappings.companyId, mapping.companyId), eq(discordProjectChannelMappings.projectId, mapping.projectId), eq(discordProjectChannelMappings.enabled, true)));
      for (const recipient of recipients) if (recipient.notificationEvents.includes("issue.created") && recipient.channelId !== input.channelId) await db.insert(discordDeliveryAttempts).values({ eventId: event.id, recipientType: "channel", recipientId: recipient.channelId, idempotencyKey: `${event.id}:channel:${recipient.channelId}` }).onConflictDoNothing();
      res.status(201).json({ duplicate: false, issue: { id: issue.id, identifier: issue.identifier, title: issue.title, url: issueUrl(issue) } });
    } catch (error) {
      await db.update(discordInboundRequests).set({ status: "failed", errorCode: "create_failed", updatedAt: new Date() }).where(eq(discordInboundRequests.discordInteractionId, input.discordInteractionId));
      throw error;
    }
  });

  // F-DM-2 DM surface. It resolves the sender, gates attachment metadata, and
  // returns the reply text for the bridge to post. Anyone can DM a bot, so every
  // "not ours" outcome is the same silent `{ linked: false }` — a stranger learns
  // nothing about which accounts exist. F-DM-3 adds the ledger claim: a message
  // id is answered once, and a failed attempt releases it for the replay.
  router.post("/integrations/discord/dm/inbound", async (req, res) => {
    assertBridge(req);
    const input = dmInboundSchema.parse(req.body);
    // A replay is paced by the bridge's sweep, not by the engineer typing, and
    // throttling it would leave missed messages behind.
    if (!input.replay && !allowRequest(`dm:${input.discordUserId}`, DM_INBOUND_USER_RATE_LIMIT)) throw asHttp("dm_rate_limited", 429);

    // A DM carries no guild, so the company comes from the link itself. Linking
    // marks every row primary, so "primary" alone cannot disambiguate an account
    // linked in two companies; only a single candidate is acted on.
    const links = await db.select().from(discordUserLinks).where(and(eq(discordUserLinks.discordUserId, input.discordUserId), eq(discordUserLinks.active, true)));
    const primaries = links.filter((row) => row.active && row.primary);
    const candidates = primaries.length > 0 ? primaries : links.filter((row) => row.active);
    const link = candidates.length === 1 ? candidates[0]! : null;
    if (!link) return res.json({ linked: false });
    if (!await activeContributorMembership(link.companyId, link.userId)) return res.json({ linked: false });

    const sentAt = input.messageCreatedAt ? new Date(input.messageCreatedAt) : new Date();
    const claim = await dmInbox.claim({
      companyId: link.companyId,
      discordUserId: input.discordUserId,
      discordMessageId: input.messageId,
      channelId: input.channelId,
      messageCreatedAt: sentAt,
    });
    if (!claim.claimed) return res.json({ linked: true, companyId: link.companyId, duplicate: true });
    const { attempt } = claim;

    // F-CAP-1: a job order or another verb that merely follows a photo is not
    // its caption, and neither is a bare number, which picks an Issue (F-CAP-5).
    // It is left unsettled and the bridge sends it on its own.
    const pairedText = input.caption?.content.trim() ?? "";
    const captionUsed = input.caption ? captionRole(pairedText) !== "own_message" && !resolveWp0CardReference(pairedText) : undefined;
    /** Settles this message, and the caption it used up, in one step. `false`: another attempt took over. */
    const settle = async (tx?: Db, withCaption = captionUsed) => {
      if (!await dmInbox.succeed(input.messageId, { attempt, tx })) return false;
      if (input.caption && withCaption) {
        await dmInbox.settleCaption({
          companyId: link.companyId,
          discordUserId: input.discordUserId,
          discordMessageId: input.caption.messageId,
          channelId: input.channelId,
          messageCreatedAt: input.caption.messageCreatedAt ? new Date(input.caption.messageCreatedAt) : new Date(),
        }, tx);
      }
      return true;
    };

    try {
      // F-004-3: before anything is fetched, stored or written. Refusing leaves
      // the message id as settled and nothing else, in the logs too.
      const files = [...input.attachments, ...(input.forwarded?.attachments ?? [])];
      const verdict = await confidential.check([
        input.content,
        input.caption?.content ?? "",
        input.forwarded?.content ?? "",
        ...files.flatMap((file) => [file.filename, file.title ?? ""]),
      ]);
      if (verdict === "unavailable") throw new HttpError(503, "confidential_check_unavailable", { code: "confidential_check_unavailable" });
      if (verdict === "refused") {
        // The paired text goes with it, whatever it was: one refusal answers both.
        if (!await settle(undefined, true)) return res.json({ linked: true, companyId: link.companyId, duplicate: true });
        const path = process.env.PAPERCLIP_WP0_CONFIDENTIAL_NAS_PATH?.trim();
        return res.json({
          linked: true,
          companyId: link.companyId,
          duplicate: false,
          reply: path ? renderWp0Message("confidential_refused", { path }) : renderWp0Message("confidential_refused_no_path"),
          attachments: [],
          // A photo sent right after this text belongs to it. Holding the reply
          // makes the bridge send the two together, and the photo is refused too.
          ...(captureSvc && files.length === 0 && !input.forwarded ? { holdReplyForCaption: true } : {}),
        });
      }

      const company = await db.select({ attachmentMaxBytes: companies.attachmentMaxBytes }).from(companies).where(eq(companies.id, link.companyId)).then((rows) => rows[0] ?? null);
      const maxBytes = normalizeIssueAttachmentMaxBytes(company?.attachmentMaxBytes);
      const attachments = files.map((attachment) => {
        const contentType = normalizeUploadAttachmentContentType({ contentType: attachment.contentType, originalFilename: attachment.filename, isAllowedContentType });
        if (!attachment.contentType || !isAllowedContentType(contentType)) return { id: attachment.id, accepted: false, reason: "content_type_not_allowed" as const };
        if (attachment.size > maxBytes) return { id: attachment.id, accepted: false, reason: "too_large" as const };
        return { id: attachment.id, accepted: true };
      });

      const rejected = files.find((_attachment, index) => !attachments[index]!.accepted);
      const text = input.content.trim();
      // A forward is always a job order; typed text is one only after the
      // capture phrase and a delimiter ("việc mới: ...").
      const jobOrderText = input.forwarded ? input.forwarded.content.trim() : splitWp0IntakeText(text);
      // Only the DM's own files are a capture, and only when the bridge said
      // where to fetch them; a forward's files belong to the job order.
      const capturable = input.forwarded ? [] : input.attachments.flatMap(({ title: _title, ...attachment }) => attachment.url ? [{ ...attachment, url: attachment.url }] : []);
      let holdReplyForCaption = false;
      let settled = false;
      let reply: string;
      if (rejected) {
        reply = renderWp0Message("media_rejected", { item: `tệp ${rejected.filename}` });
      } else if (input.forwarded && !jobOrderText) {
        reply = renderWp0Message("intake_needs_text");
      } else if (jobOrderText) {
        const forwardedOrigin = input.forwarded?.messageId && input.forwarded.channelId
          ? { channelId: input.forwarded.channelId, messageId: input.forwarded.messageId }
          : null;
        const intake = await intakeSvc.createFromJobOrder({
          companyId: link.companyId,
          userId: link.userId,
          discordUserId: input.discordUserId,
          discordMessageId: input.messageId,
          origin: forwardedOrigin,
          text: jobOrderText,
          attachmentNames: files.map((attachment) => attachment.filename),
        });
        const card = intake.issue.identifier ?? intake.issue.id;
        const url = issueUrl(intake.issue);
        reply = intake.duplicate
          ? renderWp0Message("intake_duplicate", { card, url })
          : renderWp0Message(intake.triage ? "intake_created_triage" : "intake_created", { card, title: intake.issue.title, url });
      } else if (capturable.length > 0) {
        // F-CAP-1: a DM carrying files is a capture. Its caption is the text
        // sent with the files plus the message the bridge paired with them.
        if (!captureSvc) {
          reply = renderWp0Message("media_not_stored", { item: capturable.length === 1 ? `tệp ${capturable[0]!.filename}` : `${capturable.length} tệp` });
        } else {
          const captionText = [text, captionUsed ? pairedText : ""].filter((part) => part && captionRole(part) === "caption").join("\n");
          const captured = await captureSvc.capture({
            companyId: link.companyId,
            userId: link.userId,
            discordUserId: input.discordUserId,
            discordMessageId: input.messageId,
            sentAt,
            caption: captionText || null,
            attachments: capturable,
            maxBytes,
            claim: { renew: () => dmInbox.renew(input.messageId, { attempt }), settle },
          });
          if (captured.kind === "superseded") return res.json({ linked: true, companyId: link.companyId, duplicate: true });
          if (captured.kind === "media_fetch_failed") {
            reply = renderWp0Message("media_fetch_failed", { item: `tệp ${captured.filename}` });
          } else if (captured.kind === "media_rejected") {
            reply = renderWp0Message("media_rejected", { item: `tệp ${captured.filename}` });
          } else {
            settled = true; // together with the evidence, in the capture's own transaction
            const card = captured.card.identifier ?? captured.card.id;
            if (captured.kind === "filed") reply = renderWp0Message("capture_confirmed", { card, summary: captured.summary });
            else if (captured.offered.length === 0) reply = renderWp0Message("no_open_cards", { card });
            else reply = renderWp0Message("capture_pick_issue", { card, summary: captured.summary, list: captureIssueList(captured.offered) });
          }
        }
      } else if (!text) {
        reply = helpMessage;
      } else {
        // F-CAP-5: a bare number answers the engineer's latest capture. Without
        // one it is a meter reading or a quantity, and is treated like any text.
        const isNumber = resolveWp0CardReference(text) !== null;
        const picked = captureSvc && isNumber && input.attachments.length === 0
          ? await captureSvc.pickIssue({ companyId: link.companyId, userId: link.userId, discordMessageId: input.messageId, sentAt, text, settle })
          : null;
        if (picked?.kind === "superseded") return res.json({ linked: true, companyId: link.companyId, duplicate: true });
        const numberReply = picked && pickReply(picked, text);
        if (numberReply) {
          settled = true; // in the transaction that moved the evidence, so a replay cannot move it twice
          reply = numberReply;
        } else {
          // WP-0 verb 2 (F-BRIEF-1): "tóm tắt" answers from the database, no model.
          // Every other verb still answers with the help table.
          const classification = classifyWp0Inbound(text, { pendingCaptureCardId: null });
          const filingVerb = captionRole(text) === "filing_verb";
          if (classification.kind === "unknown") {
            reply = renderWp0Message("unknown_phrase", { input: text.slice(0, DM_ECHO_MAX_CHARS) });
          } else if (classification.kind === "verb" && classification.verb === "brief") {
            reply = await briefSvc.brief(link.companyId, link.userId);
          } else {
            reply = helpMessage;
          }
          // Text first, photo second: unrecognized text may be the caption of a
          // photo that is seconds away, and a filing verb announces one. The bridge
          // holds this reply for its pairing window and drops it if the photo arrives.
          // A number never becomes a caption, so its reply is not held.
          holdReplyForCaption = Boolean(captureSvc) && input.attachments.length === 0 && !isNumber
            && (filingVerb || classification.kind === "unknown");
        }
      }
      if (!settled && !await settle()) return res.json({ linked: true, companyId: link.companyId, duplicate: true });
      res.json({
        linked: true,
        companyId: link.companyId,
        duplicate: false,
        reply,
        attachments,
        ...(holdReplyForCaption ? { holdReplyForCaption: true } : {}),
        ...(captionUsed === false ? { captionUsed: false } : {}),
      });
    } catch (error) {
      // An evidence store or a word list that is down is not the message's fault: it must
      // not use up the attempts, or a long outage would cost the engineer the photo.
      const release = error instanceof HttpError && error.status === 503
        ? dmInbox.release(input.messageId, error.message, { attempt })
        : dmInbox.fail(input.messageId, "processing_failed", { attempt });
      await release.catch(() => undefined);
      throw error;
    }
  });

  // F-DM-3 replay. The bridge reads each linked engineer's DM history after the
  // cursor and resubmits it; the claim drops what was already answered. The
  // status messages are rendered from the phrase table here, with `{{since}}`
  // and `{{count}}` left for the bridge, which must be able to send the
  // downtime notice while this server is the thing that is down.
  router.get("/integrations/discord/dm/replay-cursors", async (req, res) => {
    assertBridge(req);
    res.json({
      cursors: await dmInbox.replayCursors(),
      statusMessages: {
        downtime: renderWp0Message("agent_downtime", { since: "{{since}}" }),
        recovered: renderWp0Message("agent_recovered", { count: "{{count}}" }),
      },
    });
  });

  router.post("/integrations/discord/dm/downtime", async (req, res) => {
    assertBridge(req);
    const input = dmDowntimeSchema.parse(req.body);
    const startedAt = new Date(input.startedAt);
    const endedAt = new Date(input.endedAt);
    if (endedAt < startedAt) throw badRequest("downtime_window_invalid");
    res.json(await dmInbox.recordDowntime({ ...input, startedAt, endedAt }));
  });

  router.get("/integrations/discord/deliveries/pending", async (req, res) => {
    assertBridge(req);
    const now = new Date();
    const rows = await db.select({ delivery: discordDeliveryAttempts, event: integrationEventOutbox }).from(discordDeliveryAttempts).innerJoin(integrationEventOutbox, eq(discordDeliveryAttempts.eventId, integrationEventOutbox.id)).where(and(eq(discordDeliveryAttempts.status, "pending"), lte(discordDeliveryAttempts.nextAttemptAt, now))).limit(100);
    res.json(rows.map(({ delivery, event }) => ({ id: delivery.id, recipient: { type: delivery.recipientType, id: delivery.recipientId }, event: { id: event.id, idempotencyKey: event.idempotencyKey, occurredAt: event.occurredAt.toISOString(), eventType: event.eventType, origin: event.origin, originDiscordChannelId: event.originDiscordChannelId, ...event.payload } })));
  });

  router.post("/integrations/discord/events/:eventId/deliveries/:deliveryId", async (req, res) => {
    assertBridge(req);
    const input = acknowledgementSchema.parse(req.body);
    const eventId = req.params.eventId as string;
    const deliveryId = req.params.deliveryId as string;
    const delivery = await db.select().from(discordDeliveryAttempts).where(and(eq(discordDeliveryAttempts.id, deliveryId), eq(discordDeliveryAttempts.eventId, eventId))).then((rows) => rows[0] ?? null);
    if (!delivery) throw badRequest("delivery_not_found");
    if (["delivered", "suppressed", "terminal_failure"].includes(delivery.status)) return res.json({ status: delivery.status });
    const now = new Date();
    const retry = input.outcome === "retryable_failure" && delivery.attempts + 1 < DISCORD_DELIVERY_MAX_ATTEMPTS;
    const nextAttemptAt = new Date(now.getTime() + Math.max(1, input.retryAfterSeconds ?? Math.min(3600, 2 ** Math.min(delivery.attempts + 1, 10))) * 1000);
    const status = retry ? "pending" : input.outcome === "retryable_failure" ? "terminal_failure" : input.outcome;
    const errorCode = retry
      ? input.errorCode ?? null
      : input.outcome === "retryable_failure"
        ? "retry_limit_exceeded"
        : input.errorCode ?? null;
    await db.update(discordDeliveryAttempts).set({ status, attempts: delivery.attempts + 1, nextAttemptAt: retry ? nextAttemptAt : now, discordMessageId: input.discordMessageId ?? delivery.discordMessageId, errorCode, updatedAt: now }).where(eq(discordDeliveryAttempts.id, deliveryId));
    res.json({ status });
  });

  return router;
}
