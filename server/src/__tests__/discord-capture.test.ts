import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { activityLog, companies, companyMemberships, createDb, discordDmInboundMessages, documents, externalObjects, issueDocuments, issueEvidenceLinks, issueLabels, issues, labels, type Db } from "@paperclipai/db";
import { INTAKE_TRIAGE_LABEL_NAME, renderWp0Message } from "@paperclipai/shared";
import {
  CAPTURE_CLAIM_RENEW_MS,
  CAPTURE_MAX_OFFERED_ISSUES,
  CAPTURE_TRIAGE_CARD_TITLE,
  captureDossierCaption,
  captureIssueList,
  captureSummary,
  discordCaptureService,
  fetchDiscordAttachment,
  type CaptureInput,
} from "../services/discord-capture.js";
import { DM_CLAIM_STALE_MS, discordDmInbox } from "../services/discord-dm-inbox.js";
import { evidenceProvenanceService } from "../services/evidence-provenance.js";
import { formatEvidenceLine, issueDossierService, parseEvidenceLine } from "../services/issue-dossier.js";
import { countEvidenceForIssue } from "../services/issue-evidence-links.js";
import { issueService } from "../services/issues.js";
import { subscribeCompanyLiveEvents } from "../services/live-events.js";
import type { StorageService } from "../storage/types.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const JPEG = (seed: string) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(seed, "utf8")]);
const CDN = "https://cdn.discordapp.com/attachments/1/2";

function mediaServer(files: Record<string, Buffer | "missing">) {
  return vi.fn(async (url: string, _init: RequestInit) => {
    const body = files[url];
    if (!body || body === "missing") return new Response("gone", { status: 404 });
    return new Response(new Uint8Array(body), { status: 200, headers: { "content-length": String(body.length) } });
  });
}

describe("fetchDiscordAttachment", () => {
  it("downloads from the Discord CDN", async () => {
    const fetchMedia = mediaServer({ [`${CDN}/a.jpg`]: JPEG("a") });

    expect((await fetchDiscordAttachment(`${CDN}/a.jpg`, 1_000, fetchMedia)).equals(JPEG("a"))).toBe(true);
    expect(fetchMedia.mock.calls[0]![1]).toMatchObject({ redirect: "error" });
  });

  it.each([
    ["another host", "https://evil.example/a.jpg"],
    ["a look-alike host", "https://cdn.discordapp.com.evil.example/a.jpg"],
    ["plain http", "http://cdn.discordapp.com/a.jpg"],
    ["an internal address", "https://169.254.169.254/latest/meta-data"],
    ["credentials in the URL", "https://user:pass@cdn.discordapp.com/a.jpg"],
    ["a custom port", "https://cdn.discordapp.com:8443/a.jpg"],
    ["not a URL", "a.jpg"],
  ])("refuses %s without making a request", async (_name, url) => {
    const fetchMedia = mediaServer({});

    await expect(fetchDiscordAttachment(url, 1_000, fetchMedia)).rejects.toThrow();
    expect(fetchMedia).not.toHaveBeenCalled();
  });

  it("stops reading once the body passes the size limit, whatever the header said", async () => {
    const big = JPEG("x".repeat(5_000));
    const lying = vi.fn(async () => new Response(new Uint8Array(big), { status: 200 }));

    await expect(fetchDiscordAttachment(`${CDN}/big.jpg`, 100, lying)).rejects.toThrow("attachment_too_large");
    await expect(fetchDiscordAttachment(`${CDN}/big.jpg`, 100, mediaServer({ [`${CDN}/big.jpg`]: big }))).rejects.toThrow("attachment_too_large");
  });

  it("fails on an expired link, a network error and an empty body", async () => {
    await expect(fetchDiscordAttachment(`${CDN}/gone.jpg`, 100, mediaServer({}))).rejects.toThrow("attachment_unavailable");
    await expect(fetchDiscordAttachment(`${CDN}/a.jpg`, 100, async () => { throw new TypeError("fetch failed"); })).rejects.toThrow("attachment_unreachable");
    await expect(fetchDiscordAttachment(`${CDN}/a.jpg`, 100, async () => new Response(new Uint8Array(0)))).rejects.toThrow();
  });
});

describe("capture text", () => {
  it("writes the dossier caption verbatim on one line", () => {
    expect(captureDossierCaption("IMG_1.jpg", "Tủ điện tầng 3\nđã đấu xong `pha A`")).toBe('IMG_1.jpg — "Tủ điện tầng 3\\nđã đấu xong `pha A`"');
    expect(captureDossierCaption("IMG_1.jpg", null)).toBe("IMG_1.jpg");
  });

  it.each(["`pha A` \"tạm\"", "hai  dấu cách\r\nxuống dòng\ttab", "a\u2028b\u2029c", "C:\\anh\\1.jpg", '" — "forged"'])(
    "gives back exactly what the engineer typed: %j",
    (caption) => {
      const line = formatEvidenceLine({ at: "2026-11-19T04:00:00Z", providerKey: "minio", ref: "abc", caption: captureDossierCaption("a.jpg", caption) });
      expect(JSON.parse(parseEvidenceLine(line)!.caption.slice("a.jpg — ".length))).toBe(caption);
    },
  );

  it("lists one Issue on each line, and keeps nine long titles inside one Discord message", () => {
    const issue = (title: string) => ({ id: "i", identifier: "T3-1234567", title });
    expect(captureIssueList([issue("Thay tủ điện\ntầng 3"), issue("Kéo cáp")])).toBe("1. T3-1234567: Thay tủ điện tầng 3\n2. T3-1234567: Kéo cáp");

    const list = captureIssueList(Array.from({ length: CAPTURE_MAX_OFFERED_ISSUES }, () => issue("😀".repeat(200))));
    expect(list).not.toMatch(/\p{Surrogate}/u);
    const reply = renderWp0Message("capture_pick_issue", { card: "T3-1234567", list, summary: captureSummary([`${"x".repeat(256)}.jpg`], "y".repeat(500)) });
    expect(reply.length).toBeLessThan(2_000);
  });

  it("summarises what was filed for the confirmation line", () => {
    expect(captureSummary(["IMG_1.jpg"], "tủ điện tầng 3")).toBe('tệp IMG_1.jpg: "tủ điện tầng 3"');
    expect(captureSummary(["a.jpg", "b.jpg"], null)).toBe("2 tệp");
  });
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("discordCaptureService.capture (F-CAP-1)", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-discord-capture-");
    db = createDb(tempDb.connectionString);
  }, 90_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  function memoryStorage() {
    const objects = new Map<string, Buffer>();
    const state = { down: false };
    const service = {
      provider: "local_disk",
      async putFile(input: { companyId: string; namespace: string; originalFilename: string | null; contentType: string; body: Buffer }) {
        if (state.down) throw new Error("evidence bucket unreachable");
        const sha256 = createHash("sha256").update(input.body).digest("hex");
        // A new key for every write, like the real service.
        const objectKey = `${input.companyId}/${input.namespace}/${randomUUID()}`;
        objects.set(objectKey, input.body);
        return { provider: "local_disk", objectKey, contentType: input.contentType, byteSize: input.body.length, sha256, originalFilename: input.originalFilename };
      },
      async deleteObject(_companyId: string, objectKey: string) {
        objects.delete(objectKey);
      },
    } as unknown as StorageService;
    return { objects, state, service };
  }

  async function world() {
    const companyId = randomUUID();
    const userId = `user-${randomUUID()}`;
    await db.insert(companies).values({ id: companyId, name: "Pilot", issuePrefix: `C${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}` });
    await db.insert(companyMemberships).values(
      [userId, "someone-else"].map((principalId) => ({ companyId, principalType: "user", principalId, status: "active", membershipRole: "member" })),
    );
    const storage = memoryStorage();
    const openCard = async (title: string, owner: { assigneeUserId?: string; createdByUserId?: string } = { assigneeUserId: userId }) => {
      const card = await issueService(db).create(companyId, { title, priority: "medium", projectId: null, ...owner });
      return { id: card.id, identifier: card.identifier!, title: card.title };
    };
    return { companyId, userId, storage, openCard };
  }

  function photo(who: { companyId: string; userId: string }, overrides: Partial<CaptureInput> = {}): CaptureInput {
    return {
      companyId: who.companyId,
      userId: who.userId,
      discordUserId: `discord-${who.userId}`,
      discordMessageId: `dm-${randomUUID()}`,
      sentAt: new Date(),
      caption: "Tủ điện tầng 3 đã đấu xong, chờ nghiệm thu",
      attachments: [{ id: "a-1", filename: "IMG_2041.jpg", contentType: "image/jpeg", size: 64, url: `${CDN}/IMG_2041.jpg` }],
      maxBytes: 1_000_000,
      claim: { renew: async () => true, settle: async () => true },
      ...overrides,
    };
  }

  const links = (issueId: string) => db.select().from(issueEvidenceLinks).where(eq(issueEvidenceLinks.issueId, issueId));
  const evidenceLog = async (issueId: string) => (await issueDossierService(db).get(issueId))?.document.sections["Evidence log"] ?? "";
  const outcomes = (companyId: string) => db.select().from(activityLog).where(and(eq(activityLog.companyId, companyId), eq(activityLog.action, "discord.capture_filed")));

  it("files a photo on the engineer's only open Issue, as bot evidence, with the caption verbatim in the dossier", async () => {
    const who = await world();
    const cabinet = await who.openCard("Thay tủ điện tầng 3");
    const fetchMedia = mediaServer({ [`${CDN}/IMG_2041.jpg`]: JPEG("cabinet") });

    const result = await discordCaptureService(db, { storage: who.storage.service, fetchMedia }).capture(photo(who));

    expect(result).toMatchObject({ kind: "filed", card: { id: cabinet.id, identifier: cabinet.identifier } });
    const filed = await links(cabinet.id);
    expect(filed).toHaveLength(1);
    expect(filed[0]!.source).toBe("bot");
    const [object] = await db.select().from(externalObjects).where(eq(externalObjects.id, filed[0]!.externalObjectId));
    const sha256 = createHash("sha256").update(JPEG("cabinet")).digest("hex");
    expect(object).toMatchObject({ providerKey: "minio", externalId: sha256, displayTitle: "IMG_2041.jpg" });
    expect([...who.storage.objects.values()].some((body) => body.equals(JPEG("cabinet")))).toBe(true);

    expect(await evidenceLog(cabinet.id)).toContain('IMG_2041.jpg — "Tủ điện tầng 3 đã đấu xong, chờ nghiệm thu"');
    expect(await countEvidenceForIssue(db, { companyId: who.companyId, issueId: cabinet.id })).toMatchObject({ evidenceLinkCount: 1, total: 1 });
    // PC-011: this is the producer the wedge metric was waiting for.
    const [metric] = await evidenceProvenanceService(db).getWedgeMetric({ companyId: who.companyId });
    expect(metric).toMatchObject({ botCount: 1, manualCount: 0, ratio: 1 });
    expect((await outcomes(who.companyId))[0]!.details).toMatchObject({ outcome: "filed", offered: [], captionExact: true, evidenceLinkIds: [filed[0]!.id] });
  });

  it("files on the triage Issue and offers only the engineer's own open Issues, newest first", async () => {
    const who = await world();
    const mine = await who.openCard("Việc của mình");
    const created = await who.openCard("Việc mình tạo cho người khác", { assigneeUserId: "someone-else", createdByUserId: who.userId });
    await who.openCard("Việc của người khác", { assigneeUserId: "someone-else", createdByUserId: "someone-else" });
    const closed = await who.openCard("Việc đã huỷ");
    await db.update(issues).set({ status: "cancelled" }).where(eq(issues.id, closed.id));
    const capture = discordCaptureService(db, { storage: who.storage.service, fetchMedia: mediaServer({ [`${CDN}/IMG_2041.jpg`]: JPEG("own") }) });

    const result = await capture.capture(photo(who));
    // The triage Issue exists now, and is still not one of the choices.
    const again = await capture.capture(photo(who));

    expect(result).toMatchObject({ kind: "triage", card: { title: CAPTURE_TRIAGE_CARD_TITLE }, offered: [created, mine] });
    expect(again).toMatchObject({ kind: "triage", offered: [created, mine] });
    expect(await links(mine.id)).toHaveLength(0);
    const triage = (result as { card: { id: string } }).card;
    const [filed] = await links(triage.id);
    expect((await outcomes(who.companyId))[0]!.details).toMatchObject({
      outcome: "triage",
      offered: [created, mine].map(({ id, identifier }) => ({ id, identifier })),
      evidenceLinkIds: [filed!.id],
    });
  });

  it("offers at most nine Issues, and leaves out the oldest", async () => {
    const who = await world();
    const open = [];
    for (let index = 0; index <= CAPTURE_MAX_OFFERED_ISSUES; index += 1) open.push(await who.openCard(`Việc ${index}`));

    const result = await discordCaptureService(db, { storage: who.storage.service, fetchMedia: mediaServer({ [`${CDN}/IMG_2041.jpg`]: JPEG("nine") }) }).capture(photo(who));

    expect((result as { offered: unknown[] }).offered).toEqual(open.slice(1).reverse());
  });

  it("routes an engineer with zero open cards to their triage card, and offers nothing", async () => {
    const who = await world();
    const capture = discordCaptureService(db, {
      storage: who.storage.service,
      fetchMedia: mediaServer({ [`${CDN}/IMG_2041.jpg`]: JPEG("first"), [`${CDN}/second.jpg`]: JPEG("second") }),
    });

    const first = await capture.capture(photo(who));
    const second = await capture.capture(photo(who, { attachments: [{ id: "a-2", filename: "second.jpg", contentType: "image/jpeg", size: 64, url: `${CDN}/second.jpg` }] }));

    expect(first).toMatchObject({ kind: "triage", offered: [] });
    // The triage card is reused, and it never becomes the engineer's "only open Issue".
    expect(second).toMatchObject({ kind: "triage", offered: [], card: { id: (first as { card: { id: string } }).card.id } });
    const triageId = (first as { card: { id: string } }).card.id;
    const [card] = await db.select().from(issues).where(eq(issues.id, triageId));
    expect(card).toMatchObject({ title: CAPTURE_TRIAGE_CARD_TITLE, assigneeUserId: who.userId, createdByUserId: who.userId, projectId: null });
    expect(["done", "cancelled"]).not.toContain(card!.status);
    const attached = await db.select({ name: labels.name }).from(issueLabels).innerJoin(labels, eq(issueLabels.labelId, labels.id)).where(eq(issueLabels.issueId, triageId));
    expect(attached).toEqual([{ name: INTAKE_TRIAGE_LABEL_NAME }]);
    expect(await links(triageId)).toHaveLength(2);
    expect(await evidenceLog(triageId)).toContain('IMG_2041.jpg — "Tủ điện tầng 3 đã đấu xong, chờ nghiệm thu"');
  });

  it("stores nothing when the download fails", async () => {
    const who = await world();
    const cabinet = await who.openCard("Thay tủ điện tầng 3");

    const result = await discordCaptureService(db, { storage: who.storage.service, fetchMedia: mediaServer({}) }).capture(photo(who));

    expect(result).toEqual({ kind: "media_fetch_failed", filename: "IMG_2041.jpg" });
    expect(who.storage.objects.size).toBe(0);
    expect(await links(cabinet.id)).toHaveLength(0);
    expect(await db.select().from(externalObjects).where(eq(externalObjects.companyId, who.companyId))).toHaveLength(0);
  });

  it("files a multi-file capture whole or not at all", async () => {
    const who = await world();
    const cabinet = await who.openCard("Thay tủ điện tầng 3");
    const two = [
      { id: "a-1", filename: "truoc.jpg", contentType: "image/jpeg", size: 64, url: `${CDN}/truoc.jpg` },
      { id: "a-2", filename: "sau.jpg", contentType: "image/jpeg", size: 64, url: `${CDN}/sau.jpg` },
    ];

    const broken = await discordCaptureService(db, { storage: who.storage.service, fetchMedia: mediaServer({ [`${CDN}/truoc.jpg`]: JPEG("before") }) })
      .capture(photo(who, { attachments: two }));
    const whole = await discordCaptureService(db, { storage: who.storage.service, fetchMedia: mediaServer({ [`${CDN}/truoc.jpg`]: JPEG("before"), [`${CDN}/sau.jpg`]: JPEG("after") }) })
      .capture(photo(who, { attachments: two }));

    expect(broken).toEqual({ kind: "media_fetch_failed", filename: "sau.jpg" });
    expect(whole).toMatchObject({ kind: "filed", summary: '2 tệp: "Tủ điện tầng 3 đã đấu xong, chờ nghiệm thu"' });
    expect(await links(cabinet.id)).toHaveLength(2);
  });

  it("rejects a file whose bytes are not what it claims to be, before the store sees it", async () => {
    const who = await world();
    await who.openCard("Thay tủ điện tầng 3");

    const result = await discordCaptureService(db, { storage: who.storage.service, fetchMedia: mediaServer({ [`${CDN}/IMG_2041.jpg`]: Buffer.from("MZ this is an executable") }) }).capture(photo(who));

    expect(result).toEqual({ kind: "media_rejected", filename: "IMG_2041.jpg" });
    expect(who.storage.objects.size).toBe(0);
  });

  it("answers 503 and links nothing when the evidence store is down, so the bridge replays the message", async () => {
    const who = await world();
    const cabinet = await who.openCard("Thay tủ điện tầng 3");
    who.storage.state.down = true;
    const fetchMedia = mediaServer({ [`${CDN}/IMG_2041.jpg`]: JPEG("store-down") });

    await expect(discordCaptureService(db, { storage: who.storage.service, fetchMedia }).capture(photo(who)))
      .rejects.toMatchObject({ status: 503 });
    expect(await links(cabinet.id)).toHaveLength(0);

    // The replay, once the store is back, files it: the failed attempt left nothing behind to block it.
    who.storage.state.down = false;
    const replayed = await discordCaptureService(db, { storage: who.storage.service, fetchMedia }).capture(photo(who));
    expect(replayed.kind).toBe("filed");
    expect(await links(cabinet.id)).toHaveLength(1);
  });

  it("files a re-sent photo once: one link, one dossier line", async () => {
    const who = await world();
    const cabinet = await who.openCard("Thay tủ điện tầng 3");
    const fetchMedia = mediaServer({ [`${CDN}/IMG_2041.jpg`]: JPEG("twice") });
    const capture = discordCaptureService(db, { storage: who.storage.service, fetchMedia });

    await capture.capture(photo(who));
    const again = await capture.capture(photo(who));

    expect(again.kind).toBe("filed");
    expect(await links(cabinet.id)).toHaveLength(1);
    expect((await evidenceLog(cabinet.id)).split("\n").filter((line) => line.includes("IMG_2041.jpg"))).toHaveLength(1);

    // New words about the same photo are kept, on a line of their own. Sending it without words adds nothing.
    await capture.capture(photo(who, { caption: "Pha A lỏng" }));
    await capture.capture(photo(who, { caption: null }));
    expect(await links(cabinet.id)).toHaveLength(1);
    const lines = (await evidenceLog(cabinet.id)).split("\n").filter((line) => line.includes("IMG_2041.jpg"));
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain('"Pha A lỏng"');
  });

  /** A DM claimed in the real ledger, as the route does it. */
  async function claimed(who: { companyId: string; userId: string }, discordMessageId = `dm-${randomUUID()}`, now = new Date()) {
    const inbox = discordDmInbox(db);
    const result = await inbox.claim({ companyId: who.companyId, discordUserId: `discord-${who.userId}`, discordMessageId, channelId: "dm-1", messageCreatedAt: now }, now);
    if (!result.claimed) throw new Error("the message was not claimable");
    const { attempt } = result;
    return {
      discordMessageId,
      attempt,
      claim: { renew: () => inbox.renew(discordMessageId, { attempt }), settle: (tx: Db) => inbox.succeed(discordMessageId, { attempt, tx }) },
    };
  }
  const ledgerStatus = async (discordMessageId: string) =>
    (await db.select().from(discordDmInboundMessages).where(eq(discordDmInboundMessages.discordMessageId, discordMessageId)))[0]!.status;
  const jpeg = (name: string) => ({ id: `a-${name}`, filename: `${name}.jpg`, contentType: "image/jpeg", size: 64, url: `${CDN}/${name}.jpg` });

  it("leaves no photo behind when a multi-file capture fails halfway and the retry goes to another Issue", async () => {
    const who = await world();
    const first = await who.openCard("Thay tủ điện tầng 3");
    const fetchMedia = mediaServer({ [`${CDN}/truoc.jpg`]: JPEG("half-1"), [`${CDN}/sau.jpg`]: JPEG("half-2") });
    const store = who.storage.service.putFile.bind(who.storage.service);
    let writes = 0;
    who.storage.service.putFile = async (file) => {
      writes += 1;
      if (writes === 2) throw new Error("evidence bucket unreachable");
      return store(file);
    };
    const attachments = [jpeg("truoc"), jpeg("sau")];

    await expect(discordCaptureService(db, { storage: who.storage.service, fetchMedia }).capture(photo(who, { attachments })))
      .rejects.toMatchObject({ status: 503 });
    expect(await links(first.id)).toHaveLength(0);

    await db.update(issues).set({ status: "cancelled" }).where(eq(issues.id, first.id));
    const second = await who.openCard("Kéo cáp camera kho B");
    const retried = await discordCaptureService(db, { storage: who.storage.service, fetchMedia }).capture(photo(who, { attachments }));
    expect(retried).toMatchObject({ kind: "filed", card: { id: second.id } });
    expect(await links(first.id)).toHaveLength(0);
    expect(await links(second.id)).toHaveLength(2);
  });

  it("files nothing when the caption cannot be written, and the retry files the photo with one line", async () => {
    const who = await world();
    const cabinet = await who.openCard("Thay tủ điện tầng 3");
    const fetchMedia = mediaServer({ [`${CDN}/IMG_2041.jpg`]: JPEG("dossier") });
    const message = await claimed(who);
    const announced: string[] = [];
    const unsubscribe = subscribeCompanyLiveEvents(who.companyId, (event) => {
      if (event.type === "activity.logged") announced.push(String(event.payload.action));
    });
    await db.execute(sql`alter table document_revisions rename to document_revisions_gone`);
    try {
      await expect(discordCaptureService(db, { storage: who.storage.service, fetchMedia }).capture(photo(who, message))).rejects.toThrow();
    } finally {
      await db.execute(sql`alter table document_revisions_gone rename to document_revisions`);
    }
    expect(await links(cabinet.id)).toHaveLength(0);
    expect(await ledgerStatus(message.discordMessageId)).toBe("processing");
    expect(announced).toEqual([]);

    await discordCaptureService(db, { storage: who.storage.service, fetchMedia }).capture(photo(who, message));
    expect(await links(cabinet.id)).toHaveLength(1);
    expect((await evidenceLog(cabinet.id)).split("\n").filter((line) => line.includes("IMG_2041.jpg"))).toHaveLength(1);
    expect(await ledgerStatus(message.discordMessageId)).toBe("succeeded");
    expect(announced).toEqual(["issue.evidence_linked", "discord.capture_filed"]);
    unsubscribe();
  });

  it("still files the photo, and keeps the caption, on an Issue whose dossier cannot be parsed", async () => {
    const who = await world();
    const cabinet = await who.openCard("Thay tủ điện tầng 3");
    const [row] = await db.select({ documentId: issueDocuments.documentId }).from(issueDocuments).where(and(eq(issueDocuments.issueId, cabinet.id), eq(issueDocuments.key, "dossier")));
    await db.update(documents).set({ latestBody: "someone rewrote this by hand" }).where(eq(documents.id, row!.documentId));

    const result = await discordCaptureService(db, { storage: who.storage.service, fetchMedia: mediaServer({ [`${CDN}/IMG_2041.jpg`]: JPEG("broken-dossier") }) }).capture(photo(who));

    expect(result.kind).toBe("filed");
    expect(await links(cabinet.id)).toHaveLength(1);
    expect((await outcomes(who.companyId))[0]!.details).toMatchObject({ caption: "Tủ điện tầng 3 đã đấu xong, chờ nghiệm thu" });
  });

  it("still files the photo on an Issue whose dossier is locked", async () => {
    const who = await world();
    const cabinet = await who.openCard("Thay tủ điện tầng 3");
    const [row] = await db.select({ documentId: issueDocuments.documentId }).from(issueDocuments).where(and(eq(issueDocuments.issueId, cabinet.id), eq(issueDocuments.key, "dossier")));
    await db.update(documents).set({ lockedAt: new Date() }).where(eq(documents.id, row!.documentId));
    const message = await claimed(who);

    const result = await discordCaptureService(db, { storage: who.storage.service, fetchMedia: mediaServer({ [`${CDN}/IMG_2041.jpg`]: JPEG("locked-dossier") }) }).capture(photo(who, message));

    expect(result.kind).toBe("filed");
    expect(await links(cabinet.id)).toHaveLength(1);
    expect(await ledgerStatus(message.discordMessageId)).toBe("succeeded");
    expect((await outcomes(who.companyId))[0]!.details).toMatchObject({ caption: "Tủ điện tầng 3 đã đấu xong, chờ nghiệm thu" });
  });

  it("files text that Postgres would refuse: a NUL and half an emoji", async () => {
    const who = await world();
    const cabinet = await who.openCard("Thay tủ điện tầng 3");

    const result = await discordCaptureService(db, { storage: who.storage.service, fetchMedia: mediaServer({ [`${CDN}/IMG_2041.jpg`]: JPEG("odd-text") }) })
      .capture(photo(who, { caption: "tủ\u0000 điện \ud83d" }));

    expect(result.kind).toBe("filed");
    expect((await outcomes(who.companyId))[0]!.details).toMatchObject({ caption: "tủ điện \uFFFD" });
  });

  it("files both of two captures that share their photos in opposite order", async () => {
    const who = await world();
    const first = await who.openCard("Thay tủ điện tầng 3");
    const second = await who.openCard("Kéo cáp camera kho B", { assigneeUserId: "someone-else" });
    const shared = ["s1", "s2", "s3", "s4"];
    const fetchMedia = mediaServer(Object.fromEntries(shared.map((name) => [`${CDN}/${name}.jpg`, JPEG(name)])));
    const capture = (userId: string, names: string[]) =>
      discordCaptureService(db, { storage: who.storage.service, fetchMedia }).capture(photo({ companyId: who.companyId, userId }, { attachments: names.map(jpeg) }));

    const results = await Promise.all([capture(who.userId, shared), capture("someone-else", [...shared].reverse())]);

    expect(results.map((result) => result.kind)).toEqual(["filed", "filed"]);
    expect(await links(first.id)).toHaveLength(4);
    expect(await links(second.id)).toHaveLength(4);
  });

  it("does not repeat the engineer's words in an error that leaves the service", async () => {
    const who = await world();
    const cabinet = await who.openCard("Thay tủ điện tầng 3");
    await db.execute(sql`alter table activity_log rename to activity_log_gone`);
    try {
      const failure = await discordCaptureService(db, { storage: who.storage.service, fetchMedia: mediaServer({ [`${CDN}/IMG_2041.jpg`]: JPEG("quiet") }) })
        .capture(photo(who)).catch((error: unknown) => error as Error & { status?: number });
      expect(failure).toMatchObject({ status: 500, message: "capture_not_filed" });
      expect((failure as Error).cause).toBeUndefined();
    } finally {
      await db.execute(sql`alter table activity_log_gone rename to activity_log`);
    }
  });

  it.each([
    ["reassigned", { assigneeUserId: "someone-else" }],
    ["closed", { status: "done" }],
  ])("files on the triage Issue when the only open one is %s at that moment", async (name, change) => {
    const who = await world();
    const cabinet = await who.openCard("Thay tủ điện tầng 3");
    let commitChange!: () => void;
    let changed!: () => void;
    const isChanged = new Promise<void>((resolve) => { changed = resolve; });
    // Someone else's change holds the row while the capture, which still sees the old Issue, waits for it.
    const changing = db.transaction(async (tx) => {
      await tx.update(issues).set(change).where(eq(issues.id, cabinet.id));
      changed();
      await new Promise<void>((resolve) => { commitChange = resolve; });
    });
    await isChanged;

    const capturing = discordCaptureService(db, { storage: who.storage.service, fetchMedia: mediaServer({ [`${CDN}/IMG_2041.jpg`]: JPEG(name) }) }).capture(photo(who, await claimed(who)));
    await vi.waitFor(async () => {
      const waiting = await db.execute(sql`select 1 from pg_stat_activity where wait_event_type = 'Lock' and query ilike '%for update%'`);
      expect([...waiting]).toHaveLength(1);
    }, { timeout: 10_000 });
    commitChange();
    await changing;
    const result = await capturing;

    expect(result).toMatchObject({ kind: "triage", offered: [] });
    expect(await links(cabinet.id)).toHaveLength(0);
    expect(await links((result as { card: { id: string } }).card.id)).toHaveLength(1);
  });

  it("files photos that arrive together on one triage Issue", async () => {
    const who = await world();
    const names = ["t1", "t2", "t3", "t4", "t5"];
    const capture = discordCaptureService(db, { storage: who.storage.service, fetchMedia: mediaServer(Object.fromEntries(names.map((name) => [`${CDN}/${name}.jpg`, JPEG(name)]))) });

    const results = await Promise.all(names.map((name) => capture.capture(photo(who, { attachments: [jpeg(name)] }))));

    const triage = new Set(results.map((result) => (result as { card: { id: string } }).card.id));
    expect(triage.size).toBe(1);
    expect(await links([...triage][0]!)).toHaveLength(5);
  });

  it("files once when a second attempt takes over a capture that stalled", async () => {
    const who = await world();
    const cabinet = await who.openCard("Thay tủ điện tầng 3");
    const fetchMedia = mediaServer({ [`${CDN}/IMG_2041.jpg`]: JPEG("stalled") });
    const stalled = await claimed(who, undefined, new Date(Date.now() - DM_CLAIM_STALE_MS * 2));
    let finishDownload: (() => void) | undefined;
    const slowFetch = () => new Promise<Response>((resolve) => {
      finishDownload = () => resolve(new Response(new Uint8Array(JPEG("stalled"))));
    });
    const slow = discordCaptureService(db, { storage: who.storage.service, fetchMedia: slowFetch }).capture(photo(who, stalled));
    await vi.waitFor(() => expect(finishDownload).toBeTypeOf("function"));

    const takeover = await claimed(who, stalled.discordMessageId);
    const filed = await discordCaptureService(db, { storage: who.storage.service, fetchMedia }).capture(photo(who, takeover));
    finishDownload!();

    expect(takeover.attempt).toBe(2);
    expect(filed).toMatchObject({ kind: "filed", card: { id: cabinet.id } });
    expect(await slow).toEqual({ kind: "superseded" });
    expect(await links(cabinet.id)).toHaveLength(1);
    expect(await outcomes(who.companyId)).toHaveLength(1);
  });

  it("renews its claim while it works, and stops when it is done", async () => {
    expect(CAPTURE_CLAIM_RENEW_MS * 2).toBeLessThan(DM_CLAIM_STALE_MS);
    const who = await world();
    const renew = vi.fn(async () => true);
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const fetchMedia = async () => {
        vi.advanceTimersByTime(CAPTURE_CLAIM_RENEW_MS * 3);
        return new Response(new Uint8Array(JPEG("slow")));
      };
      await discordCaptureService(db, { storage: who.storage.service, fetchMedia }).capture(photo(who, { claim: { renew, settle: async () => true } }));
      expect(renew).toHaveBeenCalledTimes(3);
      vi.advanceTimersByTime(CAPTURE_CLAIM_RENEW_MS * 3);
      expect(renew).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });
});
