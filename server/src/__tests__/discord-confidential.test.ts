import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { activityLog, companies, companyMemberships, createDb, discordDmInboundMessages, discordUserLinks, documentRevisions, documents, externalObjects, issueEvidenceLinks, issues, type Db } from "@paperclipai/db";
import { renderWp0Message } from "@paperclipai/shared";
import { errorHandler } from "../middleware/error-handler.js";
import { logger } from "../middleware/logger.js";
import { discordIntegrationRoutes } from "../routes/discord-integrations.js";
import { confidentialTermsFilter, confidentialWords, parseConfidentialTerms } from "../services/confidential-terms.js";
import { issueService } from "../services/issues.js";
import type { StorageProvider } from "../storage/types.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

// F-004-3. The names below are invented.
const TERMS = "\uFEFF# dự án không nhận qua chat\r\nDự án Sao Đêm\r\n\r\n  # ghi chú\nkho ĐỎ\n-----\nX 12\n";

let dir!: string;
let termsFile!: string;
beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "confidential-terms-"));
  termsFile = path.join(dir, "terms.txt");
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("confidential terms", () => {
  beforeEach(() => writeFile(termsFile, TERMS));

  it("reads one term on each line, without comments and separators", () => {
    expect(parseConfidentialTerms(TERMS.replace("\uFEFF", ""))).toEqual(["du an sao dem", "kho do", "x 12"]);
  });

  it("drops case, accents, punctuation and invisible characters", () => {
    expect(confidentialWords("  Dự_ÁN\u00A0 SAO-ĐÊM!\n")).toBe("du an sao dem");
    expect(confidentialWords("Dự án Sao Đêm".normalize("NFD"))).toBe("du an sao dem");
    expect(confidentialWords("S\u200Bao Ðêm")).toBe("sao dem");
  });

  it.each([
    "báo cáo dự án Sao Đêm tuần này",
    "DU AN SAO DEM",
    "Dự án\nsao đêm",
    "du_an-sao.dem_v2.pdf",
    "ảnh ở Kho Đỏ.",
    "**kho** đỏ",
    "x-12",
  ])("refuses %j", async (text) => {
    expect(await confidentialTermsFilter(termsFile).check(["", text])).toBe("refused");
  });

  it.each([
    "dự án sao",
    "kho đỏm dáng",
    "nhà kho, tường sơn đỏ",
    "x 123",
    "tủ điện tầng 3",
    "",
  ])("lets %j through: only whole words and whole phrases count", async (text) => {
    expect(await confidentialTermsFilter(termsFile).check([text])).toBe("clear");
  });

  it("does not join two texts into one phrase", async () => {
    expect(await confidentialTermsFilter(termsFile).check(["để ở kho", "đỏ.jpg"])).toBe("clear");
  });

  it("uses an edited list at once", async () => {
    const filter = confidentialTermsFilter(termsFile);
    expect(await filter.check(["tủ điện"])).toBe("clear");
    await writeFile(termsFile, "tủ điện\n");
    expect(await filter.check(["tủ điện"])).toBe("refused");
  });

  it.each([
    ["is missing", null],
    ["is not UTF-8", Buffer.from([0x44, 0xf1, 0x20, 0xe1, 0x6e])],
    ["has no term", "# chưa có gì\n\n"],
  ])("accepts nothing when the file %s, and logs an error without its content", async (_name, content) => {
    const error = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    if (content === null) await rm(termsFile);
    else await writeFile(termsFile, content);

    expect(await confidentialTermsFilter(termsFile).check(["xin chào"])).toBe("unavailable");

    expect(error).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(error.mock.calls)).not.toMatch(/chưa có gì|xin chào/u);
    error.mockRestore();
  });

  it("works as before without the setting, and warns once", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const filter = confidentialTermsFilter(null);

    expect(await filter.check(["Dự án Sao Đêm"])).toBe("clear");
    await filter.check(["kho đỏ"]);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0])).toContain("PAPERCLIP_WP0_CONFIDENTIAL_TERMS_FILE");
    warn.mockRestore();
  });
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("the chat bot refuses confidential content (F-004-3)", () => {
  const BRIDGE_TOKEN = "test-discord-bridge-token";
  const CDN = "https://cdn.discordapp.com/attachments/1/2";
  const fetchMedia = vi.fn(async () => new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3])));
  const putObject = vi.fn(async () => undefined);
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-discord-confidential-");
    db = createDb(tempDb.connectionString);
  }, 90_000);
  afterAll(async () => {
    await tempDb?.cleanup();
  });
  beforeEach(async () => {
    await writeFile(termsFile, TERMS);
    vi.clearAllMocks();
    process.env.PAPERCLIP_DISCORD_BRIDGE_TOKEN = BRIDGE_TOKEN;
    process.env.PAPERCLIP_WP0_CONFIDENTIAL_TERMS_FILE = termsFile;
    process.env.PAPERCLIP_WP0_CONFIDENTIAL_NAS_PATH = "//nas.example/drop";
  });
  afterEach(() => {
    delete process.env.PAPERCLIP_DISCORD_BRIDGE_TOKEN;
    delete process.env.PAPERCLIP_WP0_CONFIDENTIAL_TERMS_FILE;
    delete process.env.PAPERCLIP_WP0_CONFIDENTIAL_NAS_PATH;
  });

  /** A linked engineer with one open Issue, and everything the bot could write for this company. */
  async function engineer() {
    const companyId = randomUUID();
    const userId = `user-${randomUUID()}`;
    const discordUserId = `discord-${userId}`;
    await db.insert(companies).values({ id: companyId, name: "Pilot", issuePrefix: `C${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}` });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: userId, status: "active", membershipRole: "member" });
    await db.insert(discordUserLinks).values({ companyId, userId, discordUserId, active: true, primary: true });
    await issueService(db).create(companyId, { title: "Thay tủ điện tầng 3", priority: "medium", projectId: null, assigneeUserId: userId });
    const app = express();
    app.use(express.json());
    app.use("/api", discordIntegrationRoutes(db, { externalStorage: { id: "s3", putObject, deleteObject: async () => undefined } as unknown as StorageProvider, capture: { fetchMedia } }));
    app.use(errorHandler);
    const messageId = `dm-${randomUUID()}`;
    return {
      messageId,
      post: (body: Record<string, unknown>) => request(app).post("/api/integrations/discord/dm/inbound").set("Authorization", `Bearer ${BRIDGE_TOKEN}`)
        .send({ discordUserId, messageId, channelId: "dm-1", content: "", attachments: [], ...body }),
      stored: async () => ({
        issues: await db.select().from(issues).where(eq(issues.companyId, companyId)),
        evidence: await db.select().from(issueEvidenceLinks).where(eq(issueEvidenceLinks.companyId, companyId)),
        objects: await db.select().from(externalObjects).where(eq(externalObjects.companyId, companyId)),
        dossiers: await db.select().from(documents).where(eq(documents.companyId, companyId)),
        dossierRevisions: await db.select().from(documentRevisions).where(eq(documentRevisions.companyId, companyId)),
        activity: await db.select().from(activityLog).where(eq(activityLog.companyId, companyId)),
      }),
      ledger: () => db.select().from(discordDmInboundMessages).where(eq(discordDmInboundMessages.companyId, companyId)),
    };
  }

  const file = (filename: string, title?: string) => ({ id: "a-1", filename, contentType: "image/jpeg", size: 64, url: `${CDN}/a.jpg`, ...(title ? { title } : {}) });
  const SECRET = "việc ở KHO ĐỎ";
  const cases: Array<[string, Record<string, unknown>]> = [
    ["a typed job order", { content: `việc mới: ${SECRET}` }],
    ["plain text", { content: SECRET }],
    ["text sent with a photo", { content: SECRET, attachments: [file("a.jpg")] }],
    ["the paired caption of a photo", { attachments: [file("a.jpg")], caption: { messageId: "caption", content: SECRET } }],
    ["a job order next to a photo", { attachments: [file("a.jpg")], caption: { messageId: "caption", content: `việc mới: ${SECRET}` } }],
    ["a file name", { attachments: [file("kho_do.jpg")] }],
    ["the original file name that Discord shortened", { attachments: [file("kho_.jpg", "kho đỏ.jpg")] }],
    ["one file name of several", { attachments: [file("a.jpg"), { ...file("kho-do.jpg"), id: "a-2" }] }],
    ["a forwarded text", { forwarded: { messageId: "m", channelId: "c", content: SECRET, attachments: [] } }],
    ["a forwarded file name", { forwarded: { messageId: "m", channelId: "c", content: "thay tủ điện", attachments: [file("kho do.jpg")] } }],
  ];

  it.each(cases)("fetches and stores nothing when the term is in %s", async (_name, body) => {
    const who = await engineer();
    const before = await who.stored();
    const caption = body.caption ? { ...body.caption as object, messageId: `${who.messageId}-caption` } : undefined;
    const logged = (["debug", "info", "warn", "error"] as const).map((level) => vi.spyOn(logger, level));

    const response = await who.post({ ...body, ...(caption ? { caption } : {}) }).expect(200);

    expect(response.body.reply).toBe(renderWp0Message("confidential_refused", { path: "//nas.example/drop" }));
    // Not handed back to the bridge as a message of its own.
    expect(response.body.captionUsed).toBeUndefined();
    expect(fetchMedia).not.toHaveBeenCalled();
    expect(putObject).not.toHaveBeenCalled();
    expect(await who.stored()).toEqual(before);
    // Only the ids are kept, as settled, so a replay stays silent.
    const ledger = await who.ledger();
    expect(ledger.map((row) => [row.discordMessageId, row.status]).sort()).toEqual([[who.messageId, "succeeded"], ...(caption ? [[caption.messageId, "succeeded"]] : [])]);
    expect(JSON.stringify([ledger, logged.map((spy) => spy.mock.calls)])).not.toMatch(/kho/iu);
    expect((await who.post({ ...body, replay: true }).expect(200)).body.duplicate).toBe(true);
    for (const spy of logged) spy.mockRestore();
  });

  it("names no folder when none is set", async () => {
    delete process.env.PAPERCLIP_WP0_CONFIDENTIAL_NAS_PATH;

    const response = await (await engineer()).post({ content: SECRET }).expect(200);

    expect(response.body.reply).toBe(renderWp0Message("confidential_refused_no_path"));
  });

  it("has the bridge hold the refusal of a text, so that the photo right after it is refused with it", async () => {
    const text = await (await engineer()).post({ content: SECRET }).expect(200);
    const photo = await (await engineer()).post({ content: SECRET, attachments: [file("a.jpg")] }).expect(200);

    expect(text.body.holdReplyForCaption).toBe(true);
    expect(photo.body.holdReplyForCaption).toBeUndefined();
  });

  it("files everything else as before", async () => {
    const who = await engineer();

    await who.post({ content: "tủ điện tầng 3", attachments: [file("a.jpg")] }).expect(200);

    expect(fetchMedia).toHaveBeenCalledTimes(1);
    expect((await who.stored()).evidence).toHaveLength(1);
  });

  it("accepts nothing while the list cannot be read, and takes the same message once it can", async () => {
    const error = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    const who = await engineer();
    const before = await who.stored();
    const photo = { content: "tủ điện tầng 3", attachments: [file("a.jpg")] };
    await rm(termsFile);

    // More often than a message that fails by itself may be tried.
    for (let attempt = 0; attempt < 7; attempt += 1) {
      const response = await who.post({ ...photo, replay: true }).expect(503);
      expect(response.body.code).toBe("confidential_check_unavailable");
    }
    expect(fetchMedia).not.toHaveBeenCalled();
    expect(await who.stored()).toEqual(before);
    expect(JSON.stringify(error.mock.calls)).not.toMatch(/tủ điện|a\.jpg/u);

    await writeFile(termsFile, TERMS);
    await who.post({ ...photo, replay: true }).expect(200);
    expect((await who.stored()).evidence).toHaveLength(1);
    error.mockRestore();
  });
});
