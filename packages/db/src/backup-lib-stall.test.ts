import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({
  clients: [] as Array<{
    queries: string[];
    endCalls: unknown[];
  }>,
  copyMode: "stalled" as "stalled" | "complete",
  copyOpenMode: "resolve" as "resolve" | "hang",
  copyChunkCount: 1,
  copyChunkDelayMs: 0,
  copyEndMode: "resolve" as "resolve" | "hang",
  mainEndMode: "resolve" as "resolve" | "hang",
  countGate: null as null | Promise<void>,
  onCount: null as null | (() => void),
}));

vi.mock("postgres", () => {
  const createStream = () => {
    if (fake.copyMode === "stalled") {
      return {
        [Symbol.asyncIterator]() {
          return {
            next: () => new Promise<IteratorResult<unknown>>(() => {}),
          };
        },
      };
    }
    let sent = 0;
    return {
      [Symbol.asyncIterator]() {
        return {
          next: async () => {
            if (sent >= fake.copyChunkCount) {
              return { done: true, value: undefined };
            }
            sent += 1;
            if (fake.copyChunkDelayMs > 0) {
              await new Promise((resolve) => setTimeout(resolve, fake.copyChunkDelayMs));
            }
            return { done: false, value: Buffer.from(`${sent}\n`) };
          },
        };
      },
    };
  };

  const handleQuery = (client: { queries: string[] }, text: string) => {
    client.queries.push(text);
    if (text.includes("SELECT 1")) return Promise.resolve([{ "?column?": 1 }]);
    if (text.includes("information_schema.tables")) {
      return Promise.resolve([{ schema_name: "public", tablename: "stalled_copy_table" }]);
    }
    if (text.includes("information_schema.columns")) {
      return Promise.resolve([{ column_name: "id", data_type: "integer" }]);
    }
    return Promise.resolve([]);
  };

  return {
    default: (url: string) => {
      const client = {
        url,
        queries: [] as string[],
        endCalls: [] as unknown[],
      } as {
        url: string;
        queries: string[];
        endCalls: unknown[];
        (strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown>;
        unsafe: (text: string) => unknown;
        end: (options?: unknown) => Promise<void>;
      };
      const callable = ((strings: TemplateStringsArray, ..._values: unknown[]) =>
        handleQuery(client, strings.join(" "))) as typeof client;
      Object.assign(callable, client);
      callable.unsafe = (text: string) => {
        client.queries.push(text);
        if (text.startsWith("COPY ")) {
          return {
            readable: () =>
              fake.copyOpenMode === "hang"
                ? new Promise<never>(() => {})
                : Promise.resolve(createStream()),
          };
        }
        if (text.includes("SELECT count(*)")) {
          fake.onCount?.();
          if (fake.countGate) {
            return fake.countGate.then(() => [{ n: 1 }]);
          }
          return Promise.resolve([{ n: 1 }]);
        }
        return Promise.resolve([]);
      };
      callable.end = (options?: unknown) => {
        client.endCalls.push(options);
        const isCopyClient = client.queries.some((query) => query.startsWith("COPY "));
        const mode = isCopyClient ? fake.copyEndMode : fake.mainEndMode;
        return mode === "hang" ? new Promise<void>(() => {}) : Promise.resolve();
      };
      fake.clients.push(client);
      return callable;
    },
  };
});

const { runDatabaseBackup } = await import("./backup-lib.js");

const cleanups: Array<() => void> = [];
const originalPgDumpPath = process.env.PAPERCLIP_PG_DUMP_PATH;

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-db-backup-stall-"));
  cleanups.push(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function withDeadline<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`${label} did not settle within ${ms}ms`));
      }, ms);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

beforeEach(() => {
  fake.clients = [];
  fake.copyMode = "stalled";
  fake.copyOpenMode = "resolve";
  fake.copyChunkCount = 1;
  fake.copyChunkDelayMs = 0;
  fake.copyEndMode = "resolve";
  fake.mainEndMode = "resolve";
  fake.countGate = null;
  fake.onCount = null;
});

afterEach(() => {
  if (originalPgDumpPath === undefined) {
    delete process.env.PAPERCLIP_PG_DUMP_PATH;
  } else {
    process.env.PAPERCLIP_PG_DUMP_PATH = originalPgDumpPath;
  }
  while (cleanups.length > 0) {
    cleanups.pop()?.();
  }
});

describe("runDatabaseBackup stalled COPY protection", () => {
  it("fails a COPY backup whose stream stops sending data and names the table", async () => {
    const backupDir = createTempDir();
    process.env.PAPERCLIP_PG_DUMP_PATH = path.join(backupDir, "missing-pg-dump");

    await expect(
      withDeadline(
        runDatabaseBackup({
          connectionString: "postgres://fake/paperclip",
          backupDir,
          retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
          copyStallTimeoutMs: 50,
        }),
        2000,
        "backup",
      ),
    ).rejects.toThrow(/public\.stalled_copy_table/);
  });

  it("does not stop a COPY stream that keeps sending data beyond the stall timeout", async () => {
    const backupDir = createTempDir();
    process.env.PAPERCLIP_PG_DUMP_PATH = path.join(backupDir, "missing-pg-dump");
    fake.copyMode = "complete";
    fake.copyChunkCount = 4;
    fake.copyChunkDelayMs = 25;

    const result = await withDeadline(
      runDatabaseBackup({
        connectionString: "postgres://fake/paperclip",
        backupDir,
        retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
        copyStallTimeoutMs: 40,
      }),
      3000,
      "backup",
    );

    expect(fs.existsSync(result.backupFile)).toBe(true);
    expect(result.sizeBytes).toBeGreaterThan(0);
  });

  it("closes an unresponsive COPY connection and leaves no partial backup files", async () => {
    const backupDir = createTempDir();
    process.env.PAPERCLIP_PG_DUMP_PATH = path.join(backupDir, "missing-pg-dump");
    fake.copyEndMode = "hang";

    let caught: unknown;
    try {
      await withDeadline(
        runDatabaseBackup({
          connectionString: "postgres://fake/paperclip",
          backupDir,
          retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
          copyStallTimeoutMs: 50,
        }),
        2000,
        "backup",
      );
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain("public.stalled_copy_table");

    const copyClient = fake.clients.find((client) =>
      client.queries.some((query) => query.startsWith("COPY ")),
    );
    expect(copyClient).toBeDefined();
    expect(copyClient!.endCalls.length).toBeGreaterThan(0);
    expect(copyClient!.endCalls[0]).toMatchObject({ timeout: expect.any(Number) });

    const files = fs.readdirSync(backupDir);
    expect(files.filter((name) => name.endsWith(".sql") || name.endsWith(".sql.gz"))).toEqual([]);
    expect(files.filter((name) => name.includes("pgdump"))).toEqual([]);
  });

  it("fails a backup whose COPY stream never opens, closes the connection and leaves no files", async () => {
    const backupDir = createTempDir();
    process.env.PAPERCLIP_PG_DUMP_PATH = path.join(backupDir, "missing-pg-dump");
    fake.copyOpenMode = "hang";
    fake.copyEndMode = "hang";

    let caught: unknown;
    try {
      await withDeadline(
        runDatabaseBackup({
          connectionString: "postgres://fake/paperclip",
          backupDir,
          retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
          copyStallTimeoutMs: 50,
        }),
        2000,
        "backup",
      );
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain("public.stalled_copy_table");

    const copyClient = fake.clients.find((client) =>
      client.queries.some((query) => query.startsWith("COPY ")),
    );
    expect(copyClient).toBeDefined();
    expect(copyClient!.endCalls.length).toBeGreaterThan(0);
    expect(copyClient!.endCalls[0]).toMatchObject({ timeout: expect.any(Number) });

    const files = fs.readdirSync(backupDir);
    expect(files.filter((name) => name.endsWith(".sql") || name.endsWith(".sql.gz"))).toEqual([]);
    expect(files.filter((name) => name.includes("pgdump"))).toEqual([]);
  });

  it("keeps no empty .sql.gz from a missing pg_dump while the fallback runs", async () => {
    const backupDir = createTempDir();
    process.env.PAPERCLIP_PG_DUMP_PATH = path.join(backupDir, "missing-pg-dump");
    fake.copyMode = "complete";

    let releaseCount!: () => void;
    fake.countGate = new Promise<void>((resolve) => {
      releaseCount = resolve;
    });
    let countReached!: () => void;
    const countStarted = new Promise<void>((resolve) => {
      countReached = resolve;
    });
    fake.onCount = () => countReached();

    const backupPromise = runDatabaseBackup({
      connectionString: "postgres://fake/paperclip",
      backupDir,
      retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
    });

    await withDeadline(countStarted, 2000, "fallback");
    await delay(150);
    expect(fs.readdirSync(backupDir).filter((name) => name.endsWith(".sql.gz"))).toEqual([]);

    releaseCount();
    const result = await withDeadline(backupPromise, 3000, "backup");
    expect(fs.existsSync(result.backupFile)).toBe(true);
    const files = fs.readdirSync(backupDir);
    expect(files.filter((name) => name.endsWith(".sql.gz"))).toEqual([path.basename(result.backupFile)]);
    expect(files.filter((name) => name.includes("pgdump"))).toEqual([]);
  });
});
