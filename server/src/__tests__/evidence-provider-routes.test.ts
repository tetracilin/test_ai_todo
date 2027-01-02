import { createHash, randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  companies,
  createDb,
  externalObjects,
  issueEvidenceLinks,
  issues,
  projectWorkspaces,
  projects,
} from "@paperclipai/db";
import { LOW_TRUST_REVIEW_PRESET } from "@paperclipai/shared";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { notFound } from "../errors.js";
import { issueRoutes } from "../routes/issues.js";
import { createEvidenceStorageReaper } from "../services/evidence-storage-reaper.js";
import { uploadMinioEvidenceFile } from "../services/evidence-provider-minio.js";
import { issueEvidenceLinkService } from "../services/issue-evidence-links.js";
import type { StorageProvider, PutObjectInput, GetObjectInput, GetObjectResult, HeadObjectResult, ListObjectsInput, ListObjectsResult } from "../storage/types.js";
import { createStorageService } from "../storage/service.js";

const execFileAsync = promisify(execFile);

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;
if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres evidence provider route tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

/** An in-memory S3-shaped provider so these tests exercise the real StorageService wrapper. */
function createFakeStorageProvider(): StorageProvider & { objects: Map<string, Buffer>; puts: number } {
  const objects = new Map<string, Buffer>();
  return {
    id: "s3",
    objects,
    puts: 0,
    async putObject(input: PutObjectInput) {
      this.puts += 1;
      const body = input.body instanceof Buffer ? input.body : Buffer.concat(await collectStream(input.body));
      objects.set(input.objectKey, body);
    },
    async getObject(input: GetObjectInput): Promise<GetObjectResult> {
      const body = objects.get(input.objectKey);
      if (!body) throw notFound("Object not found");
      const { Readable } = await import("node:stream");
      return { stream: Readable.from(body), contentLength: body.length };
    },
    async headObject(input: GetObjectInput): Promise<HeadObjectResult> {
      const body = objects.get(input.objectKey);
      return body ? { exists: true, contentLength: body.length } : { exists: false };
    },
    async deleteObject(input: GetObjectInput) {
      objects.delete(input.objectKey);
    },
    async listObjects(_input: ListObjectsInput): Promise<ListObjectsResult> {
      return { objects: [], truncated: false };
    },
  } as StorageProvider & { objects: Map<string, Buffer>; puts: number };
}

async function collectStream(stream: NodeJS.ReadableStream): Promise<Buffer[]> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return chunks;
}

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5]);
const PDF_BYTES = Buffer.from("%PDF-1.4 evidence");

function parseBinaryResponse(res: IncomingMessage, callback: (error: Error | null, body?: Buffer) => void) {
  const chunks: Buffer[] = [];
  res.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
  res.on("end", () => callback(null, Buffer.concat(chunks)));
  res.on("error", callback);
}

describeEmbeddedPostgres("evidence providers routes (F-007-2/3/4)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;
  let gitRepoDir: string | null = null;
  let commitHash = "";

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-evidence-providers-");
    db = createDb(tempDb.connectionString);

    gitRepoDir = await mkdtemp(path.join(tmpdir(), "paperclip-evidence-git-"));
    await execFileAsync("git", ["init", "-q"], { cwd: gitRepoDir });
    await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: gitRepoDir });
    await execFileAsync("git", ["config", "user.name", "Test"], { cwd: gitRepoDir });
    await writeFile(path.join(gitRepoDir, "a.txt"), "hello");
    await execFileAsync("git", ["add", "a.txt"], { cwd: gitRepoDir });
    await execFileAsync("git", ["commit", "-q", "-m", "initial"], { cwd: gitRepoDir });
    const { stdout } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: gitRepoDir });
    commitHash = stdout.trim();
  }, 60_000);

  afterEach(async () => {
    await db.delete(issueEvidenceLinks);
    await db.delete(activityLog);
    await db.delete(issues);
    await db.delete(projectWorkspaces);
    await db.delete(projects);
    await db.delete(externalObjects);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
    if (gitRepoDir) await rm(gitRepoDir, { recursive: true, force: true });
  });

  let issueCounter = 0;

  async function seedCompany() {
    const companyId = randomUUID();
    const prefix = `EP${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({
      id: companyId,
      name: "Evidence Provider Co",
      issuePrefix: prefix,
      requireBoardApprovalForNewAgents: false,
    });
    return { companyId, prefix };
  }

  async function seedIssue(companyId: string, prefix: string, projectWorkspaceId: string | null = null) {
    issueCounter += 1;
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: `Evidence provider issue ${issueCounter}`,
      status: "todo",
      priority: "medium",
      issueNumber: issueCounter,
      identifier: `${prefix}-${issueCounter}`,
      projectWorkspaceId,
    });
    return issueId;
  }

  async function seedWorkspace(companyId: string, repoUrl: string | null, cwd: string | null) {
    const projectId = randomUUID();
    await db.insert(projects).values({ id: projectId, companyId, name: "Project" });
    const workspaceId = randomUUID();
    await db.insert(projectWorkspaces).values({
      id: workspaceId,
      companyId,
      projectId,
      name: "Workspace",
      repoUrl,
      cwd,
    });
    return workspaceId;
  }

  function createApp(
    externalStorage: StorageProvider | null,
    actor: any = { type: "board", source: "local_implicit" },
  ) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).actor = actor;
      next();
    });
    app.use("/api", issueRoutes(db, {} as any, { externalStorage }));
    app.use(errorHandler);
    return app;
  }

  // -- F-007-1's generic descriptor route is closed to "minio" (F-007-2).

  it("refuses providerKey minio on the generic JSON evidence-links route", async () => {
    const { companyId, prefix } = await seedCompany();
    const issueId = await seedIssue(companyId, prefix);
    const app = createApp(null);

    const res = await request(app)
      .post(`/api/issues/${issueId}/evidence-links`)
      .send({ providerKey: "minio", objectType: "file", externalId: "whatever" });

    expect(res.status).toBe(422);
    expect(await db.select().from(issueEvidenceLinks)).toHaveLength(0);
  });

  // -- F-007-3: git commit verify + link.

  it("refuses a git evidence submission when the issue has no configured workspace", async () => {
    const { companyId, prefix } = await seedCompany();
    const issueId = await seedIssue(companyId, prefix, null);
    const app = createApp(null);

    const res = await request(app).post(`/api/issues/${issueId}/evidence-links`).send({
      providerKey: "git",
      objectType: "commit",
      externalId: commitHash,
      url: `https://github.com/org/repo/commit/${commitHash}`,
    });

    expect(res.status).toBe(422);
  });

  it("refuses a commit URL on a lookalike host even with a real local commit", async () => {
    const { companyId, prefix } = await seedCompany();
    const workspaceId = await seedWorkspace(companyId, "https://github.com/org/repo.git", gitRepoDir);
    const issueId = await seedIssue(companyId, prefix, workspaceId);
    const app = createApp(null);

    const res = await request(app).post(`/api/issues/${issueId}/evidence-links`).send({
      providerKey: "git",
      objectType: "commit",
      externalId: commitHash,
      url: `https://github.com.attacker.example/org/repo/commit/${commitHash}`,
    });

    expect(res.status).toBe(422);
    expect(await db.select().from(issueEvidenceLinks)).toHaveLength(0);
  });

  it("refuses a commit hash that does not exist in the workspace's local repository", async () => {
    const { companyId, prefix } = await seedCompany();
    const workspaceId = await seedWorkspace(companyId, "https://github.com/org/repo.git", gitRepoDir);
    const issueId = await seedIssue(companyId, prefix, workspaceId);
    const app = createApp(null);

    const res = await request(app).post(`/api/issues/${issueId}/evidence-links`).send({
      providerKey: "git",
      objectType: "commit",
      externalId: "0000000000000000000000000000000000dead",
    });

    expect(res.status).toBe(422);
  });

  it("links a real commit URL verified against the issue's own configured repository", async () => {
    const { companyId, prefix } = await seedCompany();
    const workspaceId = await seedWorkspace(companyId, "https://github.com/org/repo.git", gitRepoDir);
    const issueId = await seedIssue(companyId, prefix, workspaceId);
    const app = createApp(null);

    const res = await request(app).post(`/api/issues/${issueId}/evidence-links`).send({
      providerKey: "git",
      objectType: "commit",
      externalId: "ignored",
      url: `https://github.com/org/repo/commit/${commitHash}`,
    });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ providerKey: "git", externalId: commitHash });
    const [row] = await db.select().from(externalObjects).where(eq(externalObjects.id, res.body.externalObjectId));
    expect(row?.data).toMatchObject({ verifiedHost: "github.com", verifiedRepoPath: "org/repo" });
  });

  it("links a bare local commit hash with no URL", async () => {
    const { companyId, prefix } = await seedCompany();
    const workspaceId = await seedWorkspace(companyId, "https://github.com/org/repo.git", gitRepoDir);
    const issueId = await seedIssue(companyId, prefix, workspaceId);
    const app = createApp(null);

    const res = await request(app).post(`/api/issues/${issueId}/evidence-links`).send({
      providerKey: "git",
      objectType: "commit",
      externalId: commitHash,
    });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ providerKey: "git", externalId: commitHash });
  });

  // -- F-007-2: MinIO evidence upload.

  it("returns 501 when no external storage is configured", async () => {
    const { companyId, prefix } = await seedCompany();
    const issueId = await seedIssue(companyId, prefix);
    const app = createApp(null);

    const res = await request(app)
      .post(`/api/companies/${companyId}/issues/${issueId}/evidence-links/upload`)
      .attach("file", PNG_BYTES, { filename: "a.png", contentType: "image/png" });

    expect(res.status).toBe(501);
  });

  it("uploads a file, stores it, and links it as minio evidence", async () => {
    const { companyId, prefix } = await seedCompany();
    const issueId = await seedIssue(companyId, prefix);
    const provider = createFakeStorageProvider();
    const app = createApp(provider);

    const res = await request(app)
      .post(`/api/companies/${companyId}/issues/${issueId}/evidence-links/upload`)
      .attach("file", PNG_BYTES, { filename: "a.png", contentType: "image/png" });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ providerKey: "minio", objectType: "file" });
    expect(provider.puts).toBe(1);
    expect(provider.objects.size).toBe(1);
    const [row] = await db.select().from(externalObjects).where(eq(externalObjects.id, res.body.externalObjectId));
    expect(row?.data).toMatchObject({ byteSize: PNG_BYTES.length, contentType: "image/png" });
    expect(row?.nextRefreshAt).toBeNull();
  });

  it("refuses a declared image/png whose bytes are something else", async () => {
    const { companyId, prefix } = await seedCompany();
    const issueId = await seedIssue(companyId, prefix);
    const provider = createFakeStorageProvider();
    const app = createApp(provider);

    const res = await request(app)
      .post(`/api/companies/${companyId}/issues/${issueId}/evidence-links/upload`)
      .attach("file", Buffer.from("not a png"), { filename: "a.png", contentType: "image/png" });

    expect(res.status).toBe(422);
    expect(provider.puts).toBe(0);
    expect(await db.select().from(issueEvidenceLinks)).toHaveLength(0);
  });

  // -- PC-007 stories 11-12: stored evidence is listed with a content path and served.

  async function seedStoredEvidence(bytes = PNG_BYTES, filename = "a.png", contentType = "image/png") {
    const { companyId, prefix } = await seedCompany();
    const issueId = await seedIssue(companyId, prefix);
    const provider = createFakeStorageProvider();
    const app = createApp(provider);
    const uploaded = await request(app)
      .post(`/api/companies/${companyId}/issues/${issueId}/evidence-links/upload`)
      .attach("file", bytes, { filename, contentType });
    expect(uploaded.status).toBe(201);
    return { companyId, prefix, issueId, provider, app, linkId: uploaded.body.id as string, objectId: uploaded.body.externalObjectId as string };
  }

  it("lists a stored file with contentPath and type, never its object key, and streams it inline", async () => {
    const { issueId, app, linkId, objectId } = await seedStoredEvidence();
    const [object] = await db.select().from(externalObjects).where(eq(externalObjects.id, objectId));

    const list = await request(app).get(`/api/issues/${issueId}/evidence-links`);
    expect(list.status).toBe(200);
    expect(list.body[0]).toMatchObject({
      providerKey: "minio",
      contentType: "image/png",
      contentPath: `/api/issues/${issueId}/evidence-links/${linkId}/content`,
    });
    expect(list.body[0].objectKey).toBeUndefined();
    expect(JSON.stringify(list.body)).not.toContain(String(object!.data.objectKey));

    const res = await request(app)
      .get(`/api/issues/${issueId}/evidence-links/${linkId}/content`)
      .buffer(true)
      .parse(parseBinaryResponse);
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("image/png");
    expect(res.headers["cache-control"]).toBe("private, max-age=60");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["content-disposition"]).toBe('inline; filename="a.png"');
    expect(res.body).toEqual(PNG_BYTES);
  });

  it("serves a stored PDF inline and forces a download when asked", async () => {
    const { issueId, app, linkId } = await seedStoredEvidence(PDF_BYTES, "report.pdf", "application/pdf");
    const base = `/api/issues/${issueId}/evidence-links/${linkId}/content`;
    const inline = await request(app).get(base);
    const download = await request(app).get(`${base}?download=1`);
    expect(inline.status).toBe(200);
    expect(inline.headers["content-disposition"]).toBe('inline; filename="report.pdf"');
    expect(download.headers["content-disposition"]).toBe('attachment; filename="report.pdf"');
  });

  it("sandboxes a stored SVG", async () => {
    const { companyId, prefix } = await seedCompany();
    const issueId = await seedIssue(companyId, prefix);
    const provider = createFakeStorageProvider();
    const objectKey = `${companyId}/evidence/2027/01/02/logo.svg`;
    provider.objects.set(objectKey, Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>"));
    const [object] = await db.insert(externalObjects).values({
      companyId, providerKey: "minio", objectType: "file", externalId: randomUUID(), displayTitle: "logo.svg",
      data: { objectKey, contentType: "image/svg+xml" },
    }).returning();
    const { link } = await issueEvidenceLinkService(db).link(issueId, { externalObjectId: object!.id }, "manual", async () => {});
    const res = await request(createApp(provider)).get(`/api/issues/${issueId}/evidence-links/${link.id}/content`);
    expect(res.status).toBe(200);
    expect(res.headers["content-security-policy"]).toBe("sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'");
  });

  it("serves a stored file whose display name is not Latin-1", async () => {
    const { companyId, prefix } = await seedCompany();
    const issueId = await seedIssue(companyId, prefix);
    const provider = createFakeStorageProvider();
    const objectKey = `${companyId}/evidence/2027/01/02/anh.png`;
    provider.objects.set(objectKey, PNG_BYTES);
    const [object] = await db.insert(externalObjects).values({
      companyId, providerKey: "minio", objectType: "file", externalId: randomUUID(), displayTitle: "ảnh.png",
      data: { objectKey, contentType: "image/png" },
    }).returning();
    const { link } = await issueEvidenceLinkService(db).link(issueId, { externalObjectId: object!.id }, "manual", async () => {});
    const res = await request(createApp(provider))
      .get(`/api/issues/${issueId}/evidence-links/${link.id}/content`)
      .buffer(true)
      .parse(parseBinaryResponse);
    expect(res.status).toBe(200);
    expect(res.body).toEqual(PNG_BYTES);
    expect(res.headers["content-disposition"]).toContain('filename="_nh.png"');
    expect(res.headers["content-disposition"]).toContain("filename*=UTF-8''%E1%BA%A3nh.png");
  });

  it("answers 404 for a missing stored object and 503 when storage fails", async () => {
    const { issueId, provider, app, linkId, objectId } = await seedStoredEvidence();
    const [object] = await db.select().from(externalObjects).where(eq(externalObjects.id, objectId));
    const url = `/api/issues/${issueId}/evidence-links/${linkId}/content`;

    provider.objects.delete(String(object!.data.objectKey));
    const missing = await request(app).get(url);
    expect(missing.status).toBe(404);

    provider.getObject = async () => {
      throw new Error("AccessDenied");
    };
    const failed = await request(app).get(url);
    expect(failed.status).toBe(503);
    expect(failed.body.code).toBe("evidence_storage_unavailable");
  });

  it("answers 404 for a link not on the issue, not its company or not a stored file", async () => {
    const { companyId, prefix, issueId, app, linkId } = await seedStoredEvidence();
    const otherIssueId = await seedIssue(companyId, prefix);
    const wrongIssue = await request(app).get(`/api/issues/${otherIssueId}/evidence-links/${linkId}/content`);

    const other = await seedCompany();
    const foreignIssueId = await seedIssue(companyId, prefix);
    const [foreignObject] = await db.insert(externalObjects).values({
      companyId: other.companyId, providerKey: "minio", objectType: "file", externalId: randomUUID(),
      data: { objectKey: `${other.companyId}/evidence/x.png`, contentType: "image/png" },
    }).returning();
    const [foreignLink] = await db.insert(issueEvidenceLinks)
      .values({ companyId: other.companyId, issueId: foreignIssueId, externalObjectId: foreignObject!.id }).returning();
    const foreignCompany = await request(app).get(`/api/issues/${foreignIssueId}/evidence-links/${foreignLink!.id}/content`);

    const [gitObject] = await db.insert(externalObjects)
      .values({ companyId, providerKey: "git", objectType: "commit", externalId: randomUUID() }).returning();
    const { link: gitLink } = await issueEvidenceLinkService(db).link(issueId, { externalObjectId: gitObject!.id }, "manual", async () => {});
    const notStored = await request(app).get(`/api/issues/${issueId}/evidence-links/${gitLink.id}/content`);

    expect([wrongIssue.status, foreignCompany.status, notStored.status]).toEqual([404, 404, 404]);
  });

  it("answers 503 with a code when no evidence store is configured", async () => {
    const { issueId, linkId } = await seedStoredEvidence();
    const res = await request(createApp(null)).get(`/api/issues/${issueId}/evidence-links/${linkId}/content`);
    expect(res.status).toBe(503);
    expect(res.body.code).toBe("evidence_storage_unavailable");
  });

  it("denies the content read to a caller outside the issue's read boundary", async () => {
    const { companyId, issueId, provider, linkId } = await seedStoredEvidence();
    const agentId = randomUUID();
    await db.insert(agents).values({
      id: agentId, companyId, name: "Restricted reviewer", role: "engineer", status: "idle",
      adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {},
      permissions: {
        trustPreset: LOW_TRUST_REVIEW_PRESET,
        authorizationPolicy: { trustBoundary: { mode: LOW_TRUST_REVIEW_PRESET, projectIds: [randomUUID()], rootIssueId: randomUUID() } },
      },
    });
    const res = await request(createApp(provider, { type: "agent", agentId, companyId, runId: null, source: "agent_jwt" }))
      .get(`/api/issues/${issueId}/evidence-links/${linkId}/content`);
    expect(res.status).toBe(403);
  });

  it("dedupes identical bytes on the same company: one object, no second storage write", async () => {
    const { companyId, prefix } = await seedCompany();
    const firstIssueId = await seedIssue(companyId, prefix);
    const secondIssueId = await seedIssue(companyId, prefix);
    const provider = createFakeStorageProvider();
    const app = createApp(provider);

    const first = await request(app)
      .post(`/api/companies/${companyId}/issues/${firstIssueId}/evidence-links/upload`)
      .attach("file", PNG_BYTES, { filename: "a.png", contentType: "image/png" });
    const second = await request(app)
      .post(`/api/companies/${companyId}/issues/${secondIssueId}/evidence-links/upload`)
      .attach("file", PNG_BYTES, { filename: "a-copy.png", contentType: "image/png" });

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.body.externalObjectId).toBe(first.body.externalObjectId);
    // One upload actually touched storage; the second deduped onto the same row.
    expect(provider.puts).toBe(1);
    expect(await db.select().from(externalObjects)).toHaveLength(1);
    expect(await db.select().from(issueEvidenceLinks)).toHaveLength(2);
  });

  it("does not dedupe identical bytes across two different companies", async () => {
    const companyA = await seedCompany();
    const companyB = await seedCompany();
    const issueA = await seedIssue(companyA.companyId, companyA.prefix);
    const issueB = await seedIssue(companyB.companyId, companyB.prefix);
    const provider = createFakeStorageProvider();
    const app = createApp(provider);

    const a = await request(app)
      .post(`/api/companies/${companyA.companyId}/issues/${issueA}/evidence-links/upload`)
      .attach("file", PNG_BYTES, { filename: "a.png", contentType: "image/png" });
    const b = await request(app)
      .post(`/api/companies/${companyB.companyId}/issues/${issueB}/evidence-links/upload`)
      .attach("file", PNG_BYTES, { filename: "a.png", contentType: "image/png" });

    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(b.body.externalObjectId).not.toBe(a.body.externalObjectId);
    expect(provider.puts).toBe(2);
  });

  it("concurrent uploads of identical bytes never leak a second stored blob", async () => {
    // Both may write a blob, because neither may trust a row whose bytes are
    // not stored yet. The upsert has one winner and the other removes its own
    // blob, so exactly one is left: the one the row names.
    const { companyId } = await seedCompany();
    const provider = createFakeStorageProvider();
    const storage = createStorageService(provider);

    const [a, b] = await Promise.all([
      uploadMinioEvidenceFile(db, storage, {
        companyId,
        originalFilename: "a.png",
        declaredContentType: "image/png",
        body: PNG_BYTES,
        maxBytes: 10_000_000,
      }),
      uploadMinioEvidenceFile(db, storage, {
        companyId,
        originalFilename: "a-copy.png",
        declaredContentType: "image/png",
        body: PNG_BYTES,
        maxBytes: 10_000_000,
      }),
    ]);

    expect(a.externalObjectId).toBe(b.externalObjectId);
    expect([a.created, b.created].filter(Boolean)).toHaveLength(1);
    const rows = await db.select().from(externalObjects).where(eq(externalObjects.companyId, companyId));
    expect(rows).toHaveLength(1);
    expect([...provider.objects.keys()]).toEqual([rows[0]!.data.objectKey]);
  });

  const pngUpload = (companyId: string) => ({ companyId, originalFilename: "a.png", declaredContentType: "image/png", body: PNG_BYTES, maxBytes: 10_000_000 });

  it("stores the bytes again when an earlier upload died before it stored them", async () => {
    const { companyId } = await seedCompany();
    const provider = createFakeStorageProvider();
    const [dead] = await db.insert(externalObjects)
      .values({ companyId, providerKey: "minio", objectType: "file", externalId: createHash("sha256").update(PNG_BYTES).digest("hex"), data: {} })
      .returning({ id: externalObjects.id });

    const result = await uploadMinioEvidenceFile(db, createStorageService(provider), pngUpload(companyId));

    expect(result).toMatchObject({ externalObjectId: dead!.id, created: true });
    const [row] = await db.select().from(externalObjects).where(eq(externalObjects.id, dead!.id));
    expect(provider.objects.get(String(row!.data.objectKey))).toEqual(PNG_BYTES);
  });

  it("keeps evidence that is already linked when another upload of the same bytes fails", async () => {
    const { companyId, prefix } = await seedCompany();
    const issueId = await seedIssue(companyId, prefix);
    const provider = createFakeStorageProvider();
    const failing = createFakeStorageProvider();
    let failUpload!: (error: Error) => void;
    failing.putObject = () => new Promise((_resolve, reject) => { failUpload = reject; });
    const slow = uploadMinioEvidenceFile(db, createStorageService(failing), pngUpload(companyId));
    const slowFailed = expect(slow).rejects.toThrow("NAS went away");
    await vi.waitFor(() => expect(failUpload).toBeTypeOf("function"));

    const filed = await request(createApp(provider))
      .post(`/api/companies/${companyId}/issues/${issueId}/evidence-links/upload`)
      .attach("file", PNG_BYTES, { filename: "a.png", contentType: "image/png" });
    expect(filed.status).toBe(201);
    failUpload(new Error("NAS went away"));
    await slowFailed;

    expect(await db.select().from(issueEvidenceLinks).where(eq(issueEvidenceLinks.issueId, issueId))).toHaveLength(1);
    expect(provider.objects.size).toBe(1);
  });

  // -- F-007-2's GC backstop.

  describe("evidence storage reaper", () => {
    it("reclaims an unlinked minio object past the threshold and leaves recent/linked ones alone", async () => {
      const { companyId } = await seedCompany();
      const provider = createFakeStorageProvider();
      const storage = createStorageService(provider);

      const stale = await storage.putFile({
        companyId,
        namespace: "evidence",
        originalFilename: "stale.bin",
        contentType: "application/octet-stream",
        body: Buffer.from("stale"),
      });
      const [staleRow] = await db
        .insert(externalObjects)
        .values({
          companyId,
          providerKey: "minio",
          objectType: "file",
          externalId: stale.sha256,
          data: { objectKey: stale.objectKey },
          nextRefreshAt: null,
          createdAt: new Date(Date.now() - 48 * 60 * 60 * 1000),
        })
        .returning();

      const fresh = await storage.putFile({
        companyId,
        namespace: "evidence",
        originalFilename: "fresh.bin",
        contentType: "application/octet-stream",
        body: Buffer.from("fresh"),
      });
      await db.insert(externalObjects).values({
        companyId,
        providerKey: "minio",
        objectType: "file",
        externalId: fresh.sha256,
        data: { objectKey: fresh.objectKey },
        nextRefreshAt: null,
      });

      const linked = await storage.putFile({
        companyId,
        namespace: "evidence",
        originalFilename: "linked.bin",
        contentType: "application/octet-stream",
        body: Buffer.from("linked"),
      });
      const [linkedRow] = await db
        .insert(externalObjects)
        .values({
          companyId,
          providerKey: "minio",
          objectType: "file",
          externalId: linked.sha256,
          data: { objectKey: linked.objectKey },
          nextRefreshAt: null,
          createdAt: new Date(Date.now() - 48 * 60 * 60 * 1000),
        })
        .returning();
      const prefix = `RP${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`;
      const linkedIssueId = await seedIssue(companyId, prefix);
      await db.insert(issueEvidenceLinks).values({
        companyId,
        issueId: linkedIssueId,
        externalObjectId: linkedRow!.id,
        source: "manual",
      });

      const reaper = createEvidenceStorageReaper({ db, storage, thresholdMs: 24 * 60 * 60 * 1000 });
      const result = await reaper.sweep();

      expect(result).toEqual({ reclaimed: 1, failed: 0 });
      expect(provider.objects.has(stale.objectKey)).toBe(false);
      expect(await db.select().from(externalObjects).where(eq(externalObjects.id, staleRow!.id))).toHaveLength(0);
      // Fresh (too young) and linked (has a link row) both survive.
      expect(provider.objects.has(fresh.objectKey)).toBe(true);
      expect(provider.objects.has(linked.objectKey)).toBe(true);
      expect(await db.select().from(externalObjects)).toHaveLength(2);
    });

    it("is a no-op when there is nothing to reclaim", async () => {
      const provider = createFakeStorageProvider();
      const storage = createStorageService(provider);
      const reaper = createEvidenceStorageReaper({ db, storage });

      expect(await reaper.sweep()).toEqual({ reclaimed: 0, failed: 0 });
    });

    it("never leaves a link pointing at a reclaimed row, or reclaims a row a concurrent link just claimed", async () => {
      // A row old enough to be reclaimed, with no link yet -- the exact state a
      // dedupe hit on an old, still-unlinked upload would find and try to link
      // at the same moment the reaper decides to sweep it. Both sides take the
      // same row lock (`resolveEvidenceObject`'s FOR UPDATE / this reaper's
      // `reclaimOne`), so whichever transaction commits first determines the
      // outcome -- and the two must never disagree.
      const { companyId, prefix } = await seedCompany();
      const provider = createFakeStorageProvider();
      const storage = createStorageService(provider);
      const stored = await storage.putFile({
        companyId,
        namespace: "evidence",
        originalFilename: "race.bin",
        contentType: "application/octet-stream",
        body: Buffer.from("race"),
      });
      const [row] = await db
        .insert(externalObjects)
        .values({
          companyId,
          providerKey: "minio",
          objectType: "file",
          externalId: stored.sha256,
          data: { objectKey: stored.objectKey },
          nextRefreshAt: null,
          createdAt: new Date(Date.now() - 48 * 60 * 60 * 1000),
        })
        .returning();
      const issueId = await seedIssue(companyId, prefix);
      const evidenceSvc = issueEvidenceLinkService(db);
      const reaper = createEvidenceStorageReaper({ db, storage, thresholdMs: 24 * 60 * 60 * 1000 });

      const [linkResult] = await Promise.allSettled([
        evidenceSvc.link(issueId, { externalObjectId: row!.id }, "manual", async () => {}),
        reaper.sweep(),
      ]);

      const remaining = await db.select().from(externalObjects).where(eq(externalObjects.id, row!.id));
      const links = await db
        .select()
        .from(issueEvidenceLinks)
        .where(eq(issueEvidenceLinks.externalObjectId, row!.id));

      if (linkResult.status === "fulfilled") {
        // The link won the race: the row and its blob must both survive, still
        // referenced -- the reaper must not have touched it.
        expect(remaining).toHaveLength(1);
        expect(links).toHaveLength(1);
        expect(provider.objects.has(stored.objectKey)).toBe(true);
      } else {
        // The reaper won: the row and its blob are both gone, and the link
        // attempt failed loudly (404) rather than "succeeding" against an
        // object that no longer exists.
        expect(remaining).toHaveLength(0);
        expect(links).toHaveLength(0);
        expect(provider.objects.has(stored.objectKey)).toBe(false);
      }
    });
  });
});
