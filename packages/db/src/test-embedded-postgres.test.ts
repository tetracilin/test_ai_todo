import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ensurePostgresDatabase, inspectMigrations } from "./client.js";
import {
  __embeddedPostgresStartMaxAttemptsForTests as MAX_ATTEMPTS,
  __setEmbeddedPostgresCtorProviderForTests,
  __startEmbeddedPostgresWithRetryForTests as startWithRetry,
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./test-embedded-postgres.js";

// A fake embedded-postgres constructor. It records every constructed instance so
// the test can assert the retry uses a fresh port and a fresh data directory each
// attempt. `start()` emits the same output the real cluster writes for a port
// conflict, then rejects with an empty message (the real rejection shape). The
// option type matches the real constructor so no type cast is needed.
type FakeOptions = {
  databaseDir: string;
  user: string;
  password: string;
  port: number;
  persistent: boolean;
  initdbFlags?: string[];
  onLog?: (message: unknown) => void;
  onError?: (message: unknown) => void;
};

const BIND_CONFLICT_LOG = 'could not bind IPv4 address "127.0.0.1": Address already in use';

function makeFakeCtor(failFirst: number) {
  const constructed: FakeOptions[] = [];
  let started = 0;

  class FakeEmbeddedPostgres {
    private readonly options: FakeOptions;
    constructor(options: FakeOptions) {
      this.options = options;
      constructed.push(options);
    }
    async initialise(): Promise<void> {}
    async start(): Promise<void> {
      started += 1;
      if (started <= failFirst) {
        // Mirror the real failure: Postgres logs the reason, then `start()`
        // rejects with an Error whose message is empty.
        this.options.onLog?.(BIND_CONFLICT_LOG);
        throw new Error();
      }
    }
    async stop(): Promise<void> {}
  }

  return { ctor: FakeEmbeddedPostgres, constructed };
}

describe("startEmbeddedPostgresWithRetry", () => {
  afterEach(() => {
    __setEmbeddedPostgresCtorProviderForTests(null);
  });

  it("recovers from a transient port conflict and returns on a later attempt", async () => {
    const { ctor, constructed } = makeFakeCtor(2);
    __setEmbeddedPostgresCtorProviderForTests(async () => ctor);

    const started = await startWithRetry("paperclip-retry-recover-");

    // The first two attempts fail, the third succeeds.
    expect(constructed).toHaveLength(3);

    // Each attempt uses a fresh data directory. The two failed directories are
    // removed. The returned directory still exists.
    const dataDirs = constructed.map((options) => options.databaseDir);
    expect(new Set(dataDirs).size).toBe(3);
    expect(fs.existsSync(dataDirs[0])).toBe(false);
    expect(fs.existsSync(dataDirs[1])).toBe(false);
    expect(started.dataDir).toBe(dataDirs[2]);
    expect(fs.existsSync(started.dataDir)).toBe(true);

    // Each attempt allocates a port.
    for (const options of constructed) {
      expect(Number.isInteger(options.port)).toBe(true);
      expect(options.port).toBeGreaterThan(0);
    }

    // Clean up the returned attempt.
    await started.instance.stop();
    fs.rmSync(started.dataDir, { recursive: true, force: true });
  });

  it("throws with the real Postgres output after the attempt bound", async () => {
    const { ctor, constructed } = makeFakeCtor(Number.POSITIVE_INFINITY);
    __setEmbeddedPostgresCtorProviderForTests(async () => ctor);

    await expect(startWithRetry("paperclip-retry-fail-")).rejects.toThrow(/after \d+ attempts/);

    // The retry stops at the bound and does not loop forever.
    expect(constructed).toHaveLength(MAX_ATTEMPTS);

    // Every failed attempt removes its data directory.
    for (const options of constructed) {
      expect(fs.existsSync(options.databaseDir)).toBe(false);
    }
  });

  it("keeps the real failure reason instead of a generic fallback", async () => {
    const { ctor } = makeFakeCtor(Number.POSITIVE_INFINITY);
    __setEmbeddedPostgresCtorProviderForTests(async () => ctor);

    const error = await startWithRetry("paperclip-retry-reason-").catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(Error);
    // The thrown message carries the captured Postgres output, not only the
    // generic "embedded Postgres startup failed" text.
    expect((error as Error).message).toContain("Address already in use");
  });
});

describe("getEmbeddedPostgresTestSupport", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("does not turn a host without PostgreSQL into skipped tests", async () => {
    vi.stubEnv("PAPERCLIP_SKIP_DB_TESTS", "");
    const { ctor } = makeFakeCtor(Number.POSITIVE_INFINITY);
    __setEmbeddedPostgresCtorProviderForTests(async () => ctor);
    try {
      expect(await getEmbeddedPostgresTestSupport()).toEqual({ supported: true });
      await expect(startEmbeddedPostgresTestDatabase("paperclip-no-postgres-")).rejects.toThrow(
        "Address already in use",
      );
    } finally {
      __setEmbeddedPostgresCtorProviderForTests(null);
    }
  });

  it("skips only on request, and never in CI", async () => {
    vi.stubEnv("PAPERCLIP_SKIP_DB_TESTS", "1");
    vi.stubEnv("CI", "");
    expect((await getEmbeddedPostgresTestSupport()).supported).toBe(false);
    vi.stubEnv("CI", "true");
    expect((await getEmbeddedPostgresTestSupport()).supported).toBe(true);
  });
});

const databaseSupport = await getEmbeddedPostgresTestSupport();

describe.skipIf(!databaseSupport.supported)("migrated database template", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("gives every caller its own fully migrated cluster", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-template-test-"));
    vi.stubEnv("PAPERCLIP_TEST_PG_TEMPLATE_DIR", root);
    const first = await startEmbeddedPostgresTestDatabase("paperclip-template-first-");
    const second = await startEmbeddedPostgresTestDatabase("paperclip-template-second-");
    try {
      expect((await inspectMigrations(first.connectionString)).status).toBe("upToDate");
      expect((await inspectMigrations(second.connectionString)).status).toBe("upToDate");

      // A change in one cluster must not reach the other one or the template.
      const admin = (url: string) => url.replace(/\/paperclip$/, "/postgres");
      expect(await ensurePostgresDatabase(admin(first.connectionString), "only_in_first")).toBe("created");
      expect(await ensurePostgresDatabase(admin(second.connectionString), "only_in_first")).toBe("created");
    } finally {
      await first.cleanup();
      await second.cleanup();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  it("starts from an empty cluster when it cannot build a template", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-no-template-"));
    vi.stubEnv("PAPERCLIP_TEST_PG_TEMPLATE_DIR", path.join(root, "missing"));
    const database = await startEmbeddedPostgresTestDatabase("paperclip-no-template-db-");
    try {
      expect((await inspectMigrations(database.connectionString)).status).toBe("upToDate");
    } finally {
      await database.cleanup();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
});
