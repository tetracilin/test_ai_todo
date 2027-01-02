import { createHash, randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, asc, eq, sql } from "drizzle-orm";
import { activityLog, companies, companyMemberships, createDb, discordDmInboundMessages, discordUserLinks, issueEvidenceLinks, issues, type Db } from "@paperclipai/db";
import { renderWp0Message } from "@paperclipai/shared";
import { errorHandler } from "../middleware/error-handler.js";
import { discordIntegrationRoutes } from "../routes/discord-integrations.js";
import { CAPTURE_PICK_WINDOW_MS } from "../services/discord-capture.js";
import { issueDossierService, parseEvidenceLog } from "../services/issue-dossier.js";
import { issueEvidenceLinkService } from "../services/issue-evidence-links.js";
import { issueService } from "../services/issues.js";
import type { StorageProvider } from "../storage/types.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

// F-CAP-5 through the route the bridge calls, with a real database: an engineer
// with several open Issues gets a list, and one number moves the files.

const BRIDGE_TOKEN = "test-discord-bridge-token";
const CDN = "https://cdn.discordapp.com/attachments/1/2";
const CAPTION = "Tủ điện tầng 3 đã đấu xong,\nchờ `nghiệm thu`";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("a number reply picks the Issue of a capture (F-CAP-5)", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let app!: express.Express;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-discord-capture-pick-");
    db = createDb(tempDb.connectionString);
  }, 90_000);
  afterAll(async () => {
    await tempDb?.cleanup();
  });

  beforeEach(() => {
    process.env.PAPERCLIP_DISCORD_BRIDGE_TOKEN = BRIDGE_TOKEN;
    const externalStorage = { id: "s3", putObject: async () => undefined, deleteObject: async () => undefined } as unknown as StorageProvider;
    // Every URL has its own bytes, so every file is its own evidence object.
    const fetchMedia = async (url: string) => new Response(new Uint8Array(jpegBytes(url)));
    app = express();
    app.use(express.json());
    app.use("/api", discordIntegrationRoutes(db, { externalStorage, capture: { fetchMedia } }));
    app.use(errorHandler);
  });
  afterEach(() => {
    delete process.env.PAPERCLIP_DISCORD_BRIDGE_TOKEN;
  });

  const jpegBytes = (url: string) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(url)]);

  async function engineer(companyId = randomUUID()) {
    const userId = `user-${randomUUID()}`;
    const discordUserId = `discord-${userId}`;
    const prefix = `C${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({ id: companyId, name: "Pilot", issuePrefix: prefix }).onConflictDoNothing();
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: userId, status: "active", membershipRole: "member" });
    await db.insert(discordUserLinks).values({ companyId, userId, discordUserId, active: true, primary: true });

    const send = async (content: string, extra: Record<string, unknown> = {}) => {
      const response = await request(app).post("/api/integrations/discord/dm/inbound").set("Authorization", `Bearer ${BRIDGE_TOKEN}`)
        .send({ discordUserId, messageId: `dm-${randomUUID()}`, channelId: "dm-1", content, attachments: [], ...extra });
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      return response.body as { reply: string; duplicate: boolean; captionUsed?: boolean; holdReplyForCaption?: boolean };
    };
    return {
      companyId, userId, prefix, send,
      openIssue: async (title: string, owner: { assigneeUserId?: string; createdByUserId?: string } = { assigneeUserId: userId }) => {
        const issue = await issueService(db).create(companyId, { title, priority: "medium", projectId: null, ...owner });
        return { id: issue.id, identifier: issue.identifier!, number: issue.issueNumber!, title };
      },
      photo: (names: string[], extra: Record<string, unknown> = {}) => send("", {
        attachments: names.map((name) => ({ id: name, filename: `${name}.jpg`, contentType: "image/jpeg", size: 64, url: `${CDN}/${companyId}/${name}.jpg` })),
        caption: { messageId: `dm-${randomUUID()}`, content: CAPTION },
        ...extra,
      }),
      triage: async () => (await db.select().from(issues).where(and(eq(issues.companyId, companyId), eq(issues.originId, `discord-capture-triage:${userId}`))))[0]!,
      /** The names of the files on an Issue. */
      filesOn: async (issueId: string) => (await issueEvidenceLinkService(db).listForIssue(issueId)).map((link) => link.displayTitle!.replace(".jpg", "")).sort(),
    };
  }

  const activity = (issueId: string, action: string) => db.select().from(activityLog)
    .where(and(eq(activityLog.entityId, issueId), eq(activityLog.action, action))).orderBy(asc(activityLog.createdAt));
  const dossier = async (issueId: string) => (await issueDossierService(db).get(issueId))!.document;
  const evidenceLines = async (issueId: string) => parseEvidenceLog(await dossier(issueId)).map((line) => line.caption);

  /** Two open Issues and one photo on the triage Issue, which is where every case below starts. */
  async function withPhoto(names = ["truoc", "sau"]) {
    const who = await engineer();
    const cabinet = await who.openIssue("Thay tủ điện tầng 3");
    const camera = await who.openIssue("Kéo cáp camera kho B");
    const answer = await who.photo(names);
    return { who, cabinet, camera, answer, triage: await who.triage() };
  }

  it("stores the photo first, and answers with the numbered list", async () => {
    const { who, cabinet, camera, answer, triage } = await withPhoto();

    expect(answer.reply).toBe(renderWp0Message("capture_pick_issue", {
      summary: '2 tệp: "Tủ điện tầng 3 đã đấu xong, chờ `nghiệm thu`"',
      card: triage.identifier!,
      list: `1. ${camera.identifier}: Kéo cáp camera kho B\n2. ${cabinet.identifier}: Thay tủ điện tầng 3`,
    }));
    expect(await who.filesOn(triage.id)).toEqual(["sau", "truoc"]);
  });

  it("moves every file of the capture to the chosen Issue, with the audit entries and the caption word for word", async () => {
    const { who, cabinet, camera, triage } = await withPhoto();

    const answer = await who.send("2");

    expect(answer.reply).toBe(renderWp0Message("capture_moved", { summary: '2 tệp: "Tủ điện tầng 3 đã đấu xong, chờ `nghiệm thu`"', card: cabinet.identifier, title: cabinet.title }));
    expect(answer.holdReplyForCaption).toBeUndefined();
    expect(await who.filesOn(cabinet.id)).toEqual(["sau", "truoc"]);
    expect(await who.filesOn(triage.id)).toEqual([]);
    expect(await who.filesOn(camera.id)).toEqual([]);

    const out = await activity(triage.id, "issue.evidence_moved");
    const into = await activity(cabinet.id, "issue.evidence_linked");
    expect(out.map((entry) => entry.details)).toEqual([expect.objectContaining({ toIssueId: cabinet.id, toIssueIdentifier: cabinet.identifier, source: "bot" }), expect.objectContaining({ toIssueId: cabinet.id })]);
    expect(into.map((entry) => entry.details)).toEqual([expect.objectContaining({ fromIssueId: triage.id, fromIssueIdentifier: triage.identifier }), expect.objectContaining({ fromIssueId: triage.id })]);
    expect(out.every((entry) => entry.actorType === "user" && entry.actorId === who.userId)).toBe(true);

    // Each file has its line on the Issue where it now is, and the old line is corrected, not rewritten.
    expect(await evidenceLines(cabinet.id)).toEqual([`truoc.jpg — ${JSON.stringify(CAPTION)}`, `sau.jpg — ${JSON.stringify(CAPTION)}`]);
    const corrections = (await dossier(triage.id)).sections["Evidence log"].split("\n").filter((line) => line.includes("Correction:"));
    const sha256 = createHash("sha256").update(jpegBytes(`${CDN}/${who.companyId}/truoc.jpg`)).digest("hex");
    expect(corrections).toHaveLength(2);
    expect(corrections[0]).toContain(`\`${sha256}\` moved to ${cabinet.identifier}`);
    expect(await evidenceLines(triage.id)).toHaveLength(2);
  });

  it("keeps a caption and a file name that the activity log masks word for word through two moves", async () => {
    const { who, cabinet, camera, triage } = await withPhoto(["a"]);
    const caption = "192.168.1.10";
    await who.photo(["tu.dien.tang3"], { caption: { messageId: `dm-${randomUUID()}`, content: caption } });
    const line = `tu.dien.tang3.jpg — ${JSON.stringify(caption)}`;
    expect(await evidenceLines(triage.id)).toContain(line);
    // The reason for this test: the entry that remembers the capture does not have the words.
    expect((await activity(triage.id, "discord.capture_filed")).at(-1)!.details).toMatchObject({ caption: "***REDACTED***", captionExact: false });

    const answer = await who.send("2");
    await who.send("1");

    expect(await evidenceLines(cabinet.id)).toEqual([line]);
    expect(await evidenceLines(camera.id)).toEqual([line]);
    expect(answer.reply).toContain("tệp tu.dien.tang3.jpg sang thẻ");
  });

  it("moves it again on a second number, and a place still means the list that was offered", async () => {
    const { who, cabinet, camera, triage } = await withPhoto();
    await who.send("2");
    // Opened later, so a new list would start with this one.
    await who.openIssue("Việc mở sau");

    const answer = await who.send("1");

    expect(answer.reply).toContain(camera.identifier);
    expect(await who.filesOn(camera.id)).toEqual(["sau", "truoc"]);
    expect(await who.filesOn(cabinet.id)).toEqual([]);
    expect((await who.send("2")).reply).toContain(cabinet.identifier);
    expect(await who.filesOn(cabinet.id)).toEqual(["sau", "truoc"]);
    expect(await who.filesOn(triage.id)).toEqual([]);
  });

  it("takes any open Issue of the engineer by its number, in each way to write it", async () => {
    const { who } = await withPhoto();
    const shapes = (issue: { number: number; identifier: string }) => [String(issue.number), `#${issue.number}`, issue.identifier.toLowerCase()];
    // Not in the list: opened after it was sent, and one the engineer only created.
    const assigned = await who.openIssue("Việc mở sau");
    const colleague = await engineer(who.companyId);
    const created = await who.openIssue("Việc giao cho người khác", { assigneeUserId: colleague.userId, createdByUserId: who.userId });

    for (const [assignedShape, createdShape] of shapes(assigned).map((shape, index) => [shape, shapes(created)[index]!] as const)) {
      await who.send(assignedShape);
      expect(await who.filesOn(assigned.id), assignedShape).toEqual(["sau", "truoc"]);
      await who.send(createdShape);
      expect(await who.filesOn(created.id), createdShape).toEqual(["sau", "truoc"]);
    }
  });

  it("keeps the reply inside one Discord message when the Issue has a very long title", async () => {
    const { who } = await withPhoto(["a"]);
    const long = await who.openIssue("Khảo sát ".repeat(300));

    const answer = await who.send(long.identifier);

    expect(answer.reply).toContain(`sang thẻ ${long.identifier}: Khảo sát`);
    expect(answer.reply.length).toBeLessThan(2_000);
  });

  it("corrects a photo that went straight to the only open Issue", async () => {
    const who = await engineer();
    const only = await who.openIssue("Thay tủ điện tầng 3");
    const confirmed = await who.photo(["a"]);
    const right = await who.openIssue("Kéo cáp camera kho B");

    expect(confirmed.reply).toBe(renderWp0Message("capture_confirmed", { card: only.identifier, summary: 'tệp a.jpg: "Tủ điện tầng 3 đã đấu xong, chờ `nghiệm thu`"' }));
    await who.send(right.identifier);

    expect(await who.filesOn(only.id)).toEqual([]);
    expect(await who.filesOn(right.id)).toEqual(["a"]);
  });

  it("gives one answer for a number that is nobody's, someone else's, closed or from another company, and moves nothing", async () => {
    const { who, triage, camera } = await withPhoto();
    const colleague = await engineer(who.companyId);
    const theirs = await colleague.openIssue("Việc của người khác");
    const closed = await who.openIssue("Việc đã xong");
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, closed.id));
    const elsewhere = await (await engineer()).openIssue("Công ty khác");
    // In the offered list, but given to someone else since.
    await db.update(issues).set({ assigneeUserId: colleague.userId }).where(eq(issues.id, camera.id));

    for (const [text, reference] of [["99999", "99999"], [theirs.identifier, theirs.identifier], [`#${closed.number}`, String(closed.number)], [elsewhere.identifier, elsewhere.identifier], ["1", camera.identifier]] as const) {
      const answer = await who.send(text);
      expect(answer.reply, text).toBe(renderWp0Message("capture_pick_no_match", { input: reference }));
    }

    expect(await who.filesOn(triage.id)).toEqual(["sau", "truoc"]);
    for (const issue of [theirs, closed, camera, elsewhere]) expect(await who.filesOn(issue.id)).toEqual([]);
    expect(await activity(triage.id, "issue.evidence_moved")).toEqual([]);
  });

  it("checks the target again under its row lock", async () => {
    const { who, cabinet, triage } = await withPhoto();
    let finish!: () => void;
    let started!: () => void;
    const isStarted = new Promise<void>((resolve) => { started = resolve; });
    const closing = db.transaction(async (tx) => {
      await tx.update(issues).set({ status: "done" }).where(eq(issues.id, cabinet.id));
      started();
      await new Promise<void>((resolve) => { finish = resolve; });
    });
    await isStarted;

    const answering = who.send("2");
    await vi.waitFor(async () => {
      expect([...await db.execute(sql`select 1 from pg_stat_activity where wait_event_type = 'Lock' and query ilike '%for update%'`)]).toHaveLength(1);
    }, { timeout: 10_000 });
    finish();
    await closing;

    expect((await answering).reply).toBe(renderWp0Message("capture_pick_no_match", { input: cabinet.identifier }));
    expect(await who.filesOn(cabinet.id)).toEqual([]);
    expect(await who.filesOn(triage.id)).toEqual(["sau", "truoc"]);
  });

  it("leaves a number alone when there was no capture, or none in the last 24 hours", async () => {
    const who = await engineer();
    const issue = await who.openIssue("Thay tủ điện tầng 3");
    await who.openIssue("Kéo cáp camera kho B");
    const unknown = renderWp0Message("unknown_phrase", { input: issue.identifier });

    expect((await who.send(issue.identifier)).reply).toBe(unknown);

    await who.photo(["a"]);
    const late = await who.send(issue.identifier, { messageCreatedAt: new Date(Date.now() + CAPTURE_PICK_WINDOW_MS + 60_000).toISOString() });
    expect(late.reply).toBe(unknown);
    expect(await who.filesOn(issue.id)).toEqual([]);
    // Still inside the window a minute before it ends.
    await who.send(issue.identifier, { messageCreatedAt: new Date(Date.now() + CAPTURE_PICK_WINDOW_MS - 60_000).toISOString() });
    expect(await who.filesOn(issue.id)).toEqual(["a"]);
  });

  it("answers a number for the latest capture only, and never for another engineer's", async () => {
    const { who, cabinet, triage } = await withPhoto(["a"]);
    await who.photo(["b"]);
    const colleague = await engineer(who.companyId);
    await db.update(issues).set({ createdByUserId: colleague.userId }).where(eq(issues.id, cabinet.id));

    expect((await colleague.send(String(cabinet.number))).reply).toBe(renderWp0Message("unknown_phrase", { input: String(cabinet.number) }));
    await who.send("2");

    expect(await who.filesOn(cabinet.id)).toEqual(["b"]);
    expect(await who.filesOn(triage.id)).toEqual(["a"]);
  });

  it("moves once when the number message is delivered twice", async () => {
    const { who, cabinet, camera } = await withPhoto();
    const messageId = `dm-${randomUUID()}`;
    await who.send("2", { messageId });
    await who.send("1");

    const replayed = await who.send("2", { messageId, replay: true });

    expect(replayed.duplicate).toBe(true);
    expect(await who.filesOn(camera.id)).toEqual(["sau", "truoc"]);
    expect(await who.filesOn(cabinet.id)).toEqual([]);
  });

  it("settles the number only together with the move", async () => {
    const { who, cabinet, triage } = await withPhoto();
    const message = { discordUserId: `discord-${who.userId}`, messageId: `dm-${randomUUID()}`, channelId: "dm-1", content: "2", attachments: [] };
    const post = () => request(app).post("/api/integrations/discord/dm/inbound").set("Authorization", `Bearer ${BRIDGE_TOKEN}`).send(message);
    await db.execute(sql`alter table document_revisions rename to document_revisions_gone`);
    try {
      const failed = await post();
      // A 5xx, which the bridge replays, and nothing of what the engineer wrote.
      expect(failed.status).toBe(500);
      expect(JSON.stringify(failed.body)).not.toContain("nghiệm thu");
    } finally {
      await db.execute(sql`alter table document_revisions_gone rename to document_revisions`);
    }
    expect(await who.filesOn(triage.id)).toEqual(["sau", "truoc"]);
    expect(await who.filesOn(cabinet.id)).toEqual([]);
    const status = async () => (await db.select().from(discordDmInboundMessages).where(eq(discordDmInboundMessages.discordMessageId, message.messageId)))[0]!.status;
    expect(await status()).toBe("failed");

    expect((await post()).status).toBe(200);
    expect(await status()).toBe("succeeded");
    expect(await who.filesOn(cabinet.id)).toEqual(["sau", "truoc"]);
  });

  it("does not guess when the number was typed before the newest photo had its answer", async () => {
    const { who, cabinet, camera, triage } = await withPhoto(["a"]);
    const typedAt = new Date().toISOString();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = await who.photo(["b"], { caption: { messageId: `dm-${randomUUID()}`, content: "2" }, messageCreatedAt: typedAt });
    expect(second.captionUsed).toBe(false);

    // An Issue number could be meant for either photo.
    const unclear = await who.send(camera.identifier, { messageCreatedAt: typedAt });
    expect(unclear.reply).toBe(renderWp0Message("capture_pick_too_early", { input: camera.identifier }));
    expect(await who.filesOn(triage.id)).toEqual(["a", "b"]);

    // A place can only mean the list that was on the screen, which was the first photo's.
    await who.send("2", { messageCreatedAt: typedAt });
    expect(await who.filesOn(cabinet.id)).toEqual(["a"]);
    expect(await who.filesOn(triage.id)).toEqual(["b"]);
  });

  it("does not take a photo for answered while its filing still waits for a lock", async () => {
    const { who, cabinet, triage } = await withPhoto(["a"]);
    let finish!: () => void;
    let started!: () => void;
    const isStarted = new Promise<void>((resolve) => { started = resolve; });
    const holding = db.transaction(async (tx) => {
      await tx.select().from(issues).where(eq(issues.id, triage.id)).for("update");
      started();
      await new Promise<void>((resolve) => { finish = resolve; });
    });
    await isStarted;
    const filing = who.photo(["b"], { messageCreatedAt: new Date().toISOString() });
    await vi.waitFor(async () => {
      expect([...await db.execute(sql`select 1 from pg_stat_activity where wait_event_type = 'Lock' and query ilike '%for update%'`)]).toHaveLength(1);
    }, { timeout: 10_000 });
    // Typed during the wait, with only the first photo's list on the screen.
    const typedAt = new Date().toISOString();
    await new Promise((resolve) => setTimeout(resolve, 20));
    finish();
    await holding;
    await filing;

    await who.send("2", { messageCreatedAt: typedAt });

    expect(await who.filesOn(cabinet.id)).toEqual(["a"]);
    expect(await who.filesOn(triage.id)).toEqual(["b"]);
  });

  it("uses the list that was answered last, also when a replay filed an older photo after a newer one", async () => {
    const { who, cabinet, triage } = await withPhoto(["newer"]);
    await who.photo(["older"], { messageCreatedAt: new Date(Date.now() - 5 * 60_000).toISOString(), replay: true });

    await who.send("2");

    expect(await who.filesOn(cabinet.id)).toEqual(["older"]);
    expect(await who.filesOn(triage.id)).toEqual(["newer"]);
  });

  it("does not use a replayed number for a photo that was sent after it", async () => {
    const { who, cabinet, triage } = await withPhoto(["a"]);
    const typedAt = new Date();
    await new Promise((resolve) => setTimeout(resolve, 20));
    await who.photo(["b"]);

    await who.send(cabinet.identifier, { messageCreatedAt: typedAt.toISOString(), replay: true });

    expect(await who.filesOn(cabinet.id)).toEqual(["a"]);
    expect(await who.filesOn(triage.id)).toEqual(["b"]);
  });

  it.each([
    ["moved the photo", "1"],
    ["confirmed where the photo was", "2"],
  ])("does not let a replayed number undo a later one that %s", async (_name, later) => {
    const { who, cabinet, camera } = await withPhoto(["a"]);
    await who.send("2");
    // Typed now, but it reaches the server only after the next number did.
    const failedAt = new Date().toISOString();
    await new Promise((resolve) => setTimeout(resolve, 20));
    await who.send(later);
    const kept = later === "1" ? camera : cabinet;
    const other = later === "1" ? cabinet : camera;

    const replayed = await who.send(other.identifier, { messageCreatedAt: failedAt, replay: true });

    expect(replayed.reply).toContain(`đang ở thẻ ${kept.identifier} rồi`);
    expect(await who.filesOn(kept.id)).toEqual(["a"]);
    expect(await who.filesOn(other.id)).toEqual([]);
  });

  it("says so when the photo is already on that Issue", async () => {
    const { who, cabinet } = await withPhoto(["a"]);
    await who.send("2");

    expect((await who.send("2")).reply).toContain(`đang ở thẻ ${cabinet.identifier} rồi`);
    expect(await activity(cabinet.id, "issue.evidence_moved")).toEqual([]);
  });

  it("leaves evidence that someone else filed where it was", async () => {
    const who = await engineer();
    const only = await who.openIssue("Thay tủ điện tầng 3");
    // The PM has the same photo on two Issues already.
    await who.photo(["a"]);
    const [filed] = await db.select().from(issueEvidenceLinks).where(eq(issueEvidenceLinks.issueId, only.id));
    const second = await who.openIssue("Kéo cáp camera kho B");
    const third = await who.openIssue("Khảo sát trạm bơm");
    await issueEvidenceLinkService(db).link(second.id, { externalObjectId: filed!.externalObjectId }, "manual", async () => undefined);

    await who.send(second.identifier); // folds into the PM's link, and brings the engineer's words
    expect(await evidenceLines(second.id)).toEqual([`a.jpg — ${JSON.stringify(CAPTION)}`]);
    await who.send(third.identifier);

    expect(await who.filesOn(only.id)).toEqual([]);
    expect(await who.filesOn(second.id)).toEqual(["a"]);
    expect(await who.filesOn(third.id)).toEqual(["a"]);
    await who.send(only.identifier);
    expect(await who.filesOn(third.id)).toEqual([]);
    expect(await who.filesOn(only.id)).toEqual(["a"]);
  });

  it("leaves files alone that someone already moved on Paperclip, and moves the rest", async () => {
    const { who, cabinet, camera, triage } = await withPhoto();
    const [first, second] = await issueEvidenceLinkService(db).listForIssue(triage.id);
    await issueEvidenceLinkService(db).move(triage.id, first!.id, camera.id, async () => undefined);

    await who.send("2");
    expect(await who.filesOn(camera.id)).toEqual([first!.displayTitle!.replace(".jpg", "")]);
    expect(await who.filesOn(cabinet.id)).toEqual([second!.displayTitle!.replace(".jpg", "")]);

    await issueEvidenceLinkService(db).unlink(cabinet.id, second!.id, async () => undefined);
    for (const number of ["1", "2"]) {
      expect((await who.send(number)).reply, number).toBe(renderWp0Message("capture_not_movable", { card: cabinet.identifier }));
    }
  });

  it("does not take evidence from a done Issue", async () => {
    const { who, cabinet, camera } = await withPhoto();
    await who.send("2");
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, cabinet.id));

    expect((await who.send("1")).reply).toBe(renderWp0Message("capture_not_movable", { card: cabinet.identifier }));
    expect(await who.filesOn(cabinet.id)).toEqual(["sau", "truoc"]);
    expect(await who.filesOn(camera.id)).toEqual([]);
  });

  it("puts two numbers sent at the same moment one after the other", async () => {
    const { who, cabinet, camera, triage } = await withPhoto();

    const messageCreatedAt = new Date().toISOString();
    const answers = await Promise.all([who.send("1", { messageCreatedAt }), who.send("2", { messageCreatedAt })]);

    // The second one waited, and found the files where the first one had put them.
    for (const answer of answers) expect(answer.reply).toContain("Đã chuyển 2 tệp");
    expect(await who.filesOn(triage.id)).toEqual([]);
    expect([...await who.filesOn(camera.id), ...await who.filesOn(cabinet.id)]).toEqual(["sau", "truoc"]);
    // The entries agree with each other, so the next number still finds the files.
    await who.send(triage.identifier!);
    expect(await who.filesOn(triage.id)).toEqual(["sau", "truoc"]);
  });
});
