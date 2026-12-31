import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import type { StorageService } from "../storage/types.js";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { createWopiSessionStore, DEFAULT_SESSION_TTL_MS } from "../services/wopi.js";

const state = vi.hoisted(() => ({ number: 1, saves: [] as Array<{ expectedVersionId: string; body: string }> }));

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

const { wopiRoutes } = await import("../routes/wopi.js");

function setup(now: () => number = Date.now) {
  const store = createWopiSessionStore({ now });
  const session = store.create({
    companyId: "company-a",
    artifactId: "artifact-a",
    versionId: "version-1",
    versionName: "Review",
    format: "docx",
    actor: { createdByUserId: "user-1", createdByAgentId: null },
  });
  // Finds no board key, agent key or agent, as for the bearer value that the editor sends.
  const db = { select: () => ({ from: () => ({ where: () => Promise.resolve([]) }) }) } as unknown as Db;
  const app = express();
  app.use("/api/wopi/files/:artifactId/contents", express.raw({ type: "*/*" }));
  app.use(actorMiddleware(db, { deploymentMode: "authenticated", resolveSession: async () => null }));
  app.use("/api", wopiRoutes(db, {} as StorageService, store));
  app.get("/api/other", (_req, res) => void res.json({ ok: true }));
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
