import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { authSessions, companyMemberships, type Db } from "@paperclipai/db";
import type { StorageService } from "../storage/types.js";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { redactLoggedRequest } from "../middleware/logger.js";
import { redactUrlCredentials } from "../middleware/http-log-redaction.js";
import { createWopiSessionStore, DEFAULT_SESSION_TTL_MS } from "../services/wopi.js";

const state = vi.hoisted(() => ({
  number: 1,
  saves: [] as Array<{ expectedVersionId: string; body: string }>,
  loginEndsAt: null as Date | null,
  role: null as string | null,
}));

vi.mock("../services/index.js", () => ({ logActivity: vi.fn(async () => undefined) }));
vi.mock("../services/artifacts.js", () => ({
  artifactService: () => ({
    get: async () => ({
      id: "artifact-a",
      name: "report.docx",
      kind: "document",
      format: "docx",
      contentType: "application/octet-stream",
      currentVersionId: `version-${state.number}`,
      currentVersionNumber: state.number,
      updatedAt: new Date("2026-12-31T00:00:00.000Z"),
    }),
    createWopiVersion: async (input: { expectedVersionId: string; versionName: string; body: Buffer }) => {
      state.saves.push({ expectedVersionId: input.expectedVersionId, body: input.body.toString() });
      state.number += 1;
      return {
        id: `version-${state.number}`,
        versionNumber: state.number,
        versionName: input.versionName,
        createdAt: new Date("2026-12-31T01:00:00.000Z"),
      };
    },
  }),
}));

const { officeEditorRoutes } = await import("../routes/wopi.js");

function setup(
  now: () => number = Date.now,
  signedInAs?: Express.Request["actor"],
  options: { trustedOrigins?: string[]; editorEnabled?: boolean } = {},
) {
  const store = createWopiSessionStore({ now });
  const session = store.create({
    companyId: "company-a",
    artifactId: "artifact-a",
    versionId: "version-1",
    versionName: "Review",
    format: "docx",
    actor: { createdByUserId: "user-1", createdByAgentId: null },
    loginSessionId: "login-1",
    localOperator: false,
  });
  // Knows the login session and the membership from `state`. Finds no board key, agent key or
  // agent, as for the bearer value that the editor sends.
  const rows = (table: unknown) => {
    if (table === authSessions) return state.loginEndsAt ? [{ expiresAt: state.loginEndsAt }] : [];
    if (table === companyMemberships) return state.role ? [{ role: state.role }] : [];
    return [];
  };
  const db = { select: () => ({ from: (table: unknown) => ({ where: () => Promise.resolve(rows(table)) }) }) } as unknown as Db;
  const app = express();
  app.use("/api/wopi/files/:artifactId/contents", express.raw({ type: "*/*" }));
  app.use(actorMiddleware(db, { deploymentMode: "authenticated", resolveSession: async () => null }));
  if (signedInAs) {
    app.use(express.json(), (req, _res, next) => {
      req.actor = signedInAs;
      next();
    });
  }
  app.use("/api", officeEditorRoutes(db, {} as StorageService, store, {
    trustedOrigins: options.trustedOrigins,
    enabled: options.editorEnabled ?? true,
  }));
  app.get("/api/other", (_req, res) => void res.json({ ok: true }));
  // Same catch-all as server/src/app.ts, so a request no route owns answers like production.
  app.use("/api", (_req, res) => void res.status(404).json({ error: "API route not found" }));
  app.use(errorHandler);
  const call = (method: "get" | "post", path: string, token = session.token) =>
    request(app)[method](path).query({ access_token: token }).set("Authorization", `Bearer ${token}`);
  const file = "/api/wopi/files/artifact-a";
  return {
    app,
    call,
    file,
    lock: () => call("post", file).set("X-WOPI-Override", "LOCK").set("X-WOPI-Lock", "lock-a"),
    save: (body: string) =>
      call("post", `${file}/contents`)
        .set("X-WOPI-Override", "PUT")
        .set("X-WOPI-Lock", "lock-a")
        .set("Content-Type", "application/octet-stream")
        .send(Buffer.from(body)),
  };
}

describe("Office editor callbacks", () => {
  beforeEach(() => {
    state.number = 1;
    state.saves = [];
    state.loginEndsAt = new Date(Date.now() + 60 * 60 * 1000);
    state.role = "member";
  });

  it("accepts the editor's own bearer header on callback routes", async () => {
    const { call, file } = setup();
    const response = await call("get", file);
    expect(response.status).toBe(200);
    expect(response.body.BaseFileName).toBe("report.docx");
  });

  it("still refuses a wrong editor token, and a wrong bearer on other routes", async () => {
    const { app, call, file } = setup();
    expect((await call("get", file, "x".repeat(43))).status).toBe(401);
    expect((await call("get", "/api/wopi/files/artifact-b")).status).toBe(401);
    expect((await request(app).get(file).set("Authorization", "Bearer something")).status).toBe(401);
    expect((await call("get", "/api/other")).status).toBe(401);
  });

  it("saves more than once in one session, each time on top of the last version", async () => {
    const { lock, save } = setup();
    expect((await lock()).status).toBe(200);
    const first = await save("one");
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ LastModifiedTime: "2026-12-31T01:00:00.000Z" });
    const second = await save("two");
    expect(second.status).toBe(200);
    expect(second.headers["x-wopi-itemversion"]).toBe("3");
    expect(state.saves).toEqual([
      { expectedVersionId: "version-1", body: "one" },
      { expectedVersionId: "version-2", body: "two" },
    ]);
  });

  it("refuses a save when someone else made a newer version", async () => {
    const { lock, save } = setup();
    await lock();
    state.number = 2;
    expect((await save("late")).status).toBe(409);
    expect(state.saves).toEqual([]);
  });

  it.each([
    ["signs out or the login ends", () => { state.loginEndsAt = null; }],
    ["leaves the company", () => { state.role = null; }],
    ["may only read", () => { state.role = "viewer"; }],
  ])("ends the file access when the person %s", async (_name, change) => {
    const { call, file, lock, save } = setup();
    expect((await lock()).status).toBe(200);
    expect((await save("before")).status).toBe(200);
    change();
    expect((await save("after")).status).toBe(401);
    expect((await call("get", file)).status).toBe(401);
    expect(state.saves).toHaveLength(1);
    // The access does not come back by itself.
    state.loginEndsAt = new Date(Date.now() + 1000);
    state.role = "member";
    expect((await call("get", file)).status).toBe(401);
  });

  async function openEditorAndReadFileInfo(trustedOrigins: string[], headers: Record<string, string> = {}) {
    const { app } = setup(
      Date.now,
      { type: "board", userId: "user-1", sessionId: "login-1", companyIds: ["company-a"], source: "session" },
      { trustedOrigins },
    );
    const open = request(app)
      .post("/api/companies/company-a/artifacts/artifact-a/editor-sessions")
      .send({ versionName: "Review" });
    for (const [name, value] of Object.entries(headers)) open.set(name, value);
    const opened = await open;
    const token = opened.body.formParameters?.access_token as string | undefined;
    const info = token
      ? await request(app).get("/api/wopi/files/artifact-a").query({ access_token: token }).set("Authorization", `Bearer ${token}`)
      : null;
    return { opened, info };
  }

  it("tells the editor the trusted origin of the page that opened the file", async () => {
    const direct = await openEditorAndReadFileInfo(["https://app.example.test"], { Origin: "https://app.example.test" });
    expect(direct.opened.status).toBe(201);
    expect(direct.info!.status).toBe(200);
    expect(direct.info!.body.PostMessageOrigin).toBe("https://app.example.test");

    const viaReferer = await openEditorAndReadFileInfo(["https://app.example.test"], {
      Referer: "https://app.example.test/companies/company-a/artifacts/artifact-a?tab=edit",
    });
    expect(viaReferer.opened.status).toBe(201);
    expect(viaReferer.info!.body.PostMessageOrigin).toBe("https://app.example.test");
  });

  it("ignores an unknown or wildcard origin and still opens the editor", async () => {
    const unknown = await openEditorAndReadFileInfo(["https://app.example.test"], { Origin: "https://evil.example.test" });
    expect(unknown.opened.status).toBe(201);
    expect(unknown.info!.status).toBe(200);
    expect(unknown.info!.body).not.toHaveProperty("PostMessageOrigin");

    const wildcard = await openEditorAndReadFileInfo(["*"], { Origin: "https://app.example.test" });
    expect(wildcard.opened.status).toBe(201);
    expect(wildcard.info!.body).not.toHaveProperty("PostMessageOrigin");
  });

  it("leaves PostMessageOrigin out when the page sends no origin", async () => {
    const { opened, info } = await openEditorAndReadFileInfo(["https://app.example.test"]);
    expect(opened.status).toBe(201);
    expect(info!.status).toBe(200);
    expect(info!.body).not.toHaveProperty("PostMessageOrigin");
  });

  it("opens a file only for a person with a login session", async () => {
    const open = async (sessionId: string | undefined, source: "session" | "board_key") => {
      const { app } = setup(Date.now, { type: "board", userId: "user-1", sessionId, companyIds: ["company-a"], source });
      return request(app).post("/api/companies/company-a/artifacts/artifact-a/editor-sessions").send({ versionName: "Review" });
    };
    const opened = await open("login-1", "session");
    expect(opened.status).toBe(201);
    expect(Number(opened.body.formParameters.access_token_ttl)).toBe(state.loginEndsAt!.getTime());
    expect((await open(undefined, "board_key")).status).toBe(403);
  });

  it("never outlasts the login session, and reopening a file ends the token before it", () => {
    const store = createWopiSessionStore({ now: () => 1_000 });
    const input = {
      companyId: "company-a", artifactId: "artifact-a", versionId: "version-1", versionName: "Review", format: "docx" as const,
      actor: { createdByUserId: "user-1", createdByAgentId: null }, loginSessionId: "login-1", localOperator: false,
    };
    const first = store.create({ ...input, loginExpiresAt: 5_000 });
    expect(first.expiresAt).toBe(5_000);
    const second = store.create({ ...input, versionId: "version-2", loginExpiresAt: 1_000 + 2 * DEFAULT_SESSION_TTL_MS });
    expect(second.expiresAt).toBe(1_000 + DEFAULT_SESSION_TTL_MS);
    expect(store.get(first.token, "artifact-a")).toBeNull();
    expect(store.get(second.token, "artifact-a")).not.toBeNull();
  });

  it("keeps the token out of the request log", () => {
    const url = "/api/wopi/files/a/contents?access_token=secret-value&x=1";
    expect(redactUrlCredentials(url)).toBe("/api/wopi/files/a/contents?access_token=[redacted]&x=1");
    expect(JSON.stringify(redactLoggedRequest({ url, query: { access_token: "secret-value", x: "1" } }))).not.toContain("secret-value");
  });

  it("keeps a long editing session alive and ends it after the limit", async () => {
    let clock = 1_000;
    const { lock, save } = setup(() => clock);
    clock += 60 * 60 * 1000;
    expect((await lock()).status).toBe(200);
    expect((await save("after an hour")).status).toBe(200);
    clock += DEFAULT_SESSION_TTL_MS;
    expect((await save("too late")).status).toBe(401);
  });
});

describe("Office editor turned off", () => {
  const openSession = (app: express.Express, companyId = "company-a") =>
    request(app).post(`/api/companies/${companyId}/artifacts/artifact-a/editor-sessions`).send({ versionName: "Review" });

  it("tells the person the editor is not turned on instead of route not found", async () => {
    const { app } = setup(
      Date.now,
      { type: "board", userId: "user-1", sessionId: "login-1", companyIds: ["company-a"], source: "session" },
      { editorEnabled: false },
    );
    const response = await openSession(app);
    expect(response.status).toBe(503);
    expect(response.body).toEqual({
      error: "The Word and Excel editor is not turned on on this server.",
      code: "office_editor_disabled",
    });
  });

  it("still refuses a company the person cannot access, as today", async () => {
    const { app } = setup(
      Date.now,
      { type: "agent", agentId: "agent-1", companyId: "company-a", source: "agent_api_key" },
      { editorEnabled: false },
    );
    const response = await openSession(app, "company-b");
    expect(response.status).toBe(403);
    expect(response.body.error).toBe("Agent key cannot access another company");
  });

  it("answers file callbacks with 404 and no file information", async () => {
    const { app, file } = setup(
      Date.now,
      { type: "board", userId: "user-1", sessionId: "login-1", companyIds: ["company-a"], source: "session" },
      { editorEnabled: false },
    );
    const response = await request(app).get(file).query({ access_token: "x".repeat(43) }).set("Authorization", `Bearer ${"x".repeat(43)}`);
    expect(response.status).toBe(404);
    expect(response.body).toEqual({ error: "API route not found" });
    expect(JSON.stringify(response.body)).not.toContain("report.docx");
  });

  it("still opens an editor session when the editor is turned on", async () => {
    const { app } = setup(
      Date.now,
      { type: "board", userId: "user-1", sessionId: "login-1", companyIds: ["company-a"], source: "session" },
      { editorEnabled: true },
    );
    expect((await openSession(app)).status).toBe(201);
  });
});
