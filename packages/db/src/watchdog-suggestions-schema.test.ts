import { getTableConfig } from "drizzle-orm/pg-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  companies,
  createDb,
  issueWatchdogs,
  issues,
  watchdogSuggestions,
} from "./index.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./test-embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres watchdog suggestion tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

function column(table: Parameters<typeof getTableConfig>[0], columnName: string) {
  const match = getTableConfig(table).columns.find((candidate) => candidate.name === columnName);
  if (!match) throw new Error(`Column ${columnName} not found`);
  return match;
}

function indexColumns(table: Parameters<typeof getTableConfig>[0], indexName: string): string[] {
  const index = getTableConfig(table).indexes.find((candidate) => candidate.config.name === indexName);
  if (!index) return [];
  return index.config.columns.map((candidate) => (candidate as { name: string }).name);
}

function checkNames(table: Parameters<typeof getTableConfig>[0]): string[] {
  return getTableConfig(table).checks.map((candidate) => candidate.name);
}

function expectConstraintError(action: () => Promise<unknown>) {
  return expect(action()).rejects.toThrow("Failed query");
}

describe("watchdog suggestion schema shape", () => {
  it("adds an act-or-suggest mode that defaults to act", () => {
    const mode = column(issueWatchdogs, "mode");
    expect(mode.notNull).toBe(true);
    expect(mode.default).toBe("act");
    expect(checkNames(issueWatchdogs)).toContain("issue_watchdogs_mode_check");
  });

  it("defines the suggestion columns, checks and indexes", () => {
    const suggestionColumns = getTableConfig(watchdogSuggestions).columns.map((candidate) => candidate.name);
    expect(suggestionColumns).toEqual([
      "id",
      "company_id",
      "watchdog_id",
      "issue_id",
      "watched_leaf_issue_id",
      "action",
      "confidence",
      "reason",
      "source",
      "judge_kind",
      "judge_meta",
      "error",
      "status",
      "marked_by_user_id",
      "marked_at",
      "created_at",
    ]);
    expect(column(watchdogSuggestions, "status").notNull).toBe(true);
    expect(column(watchdogSuggestions, "status").default).toBe("pending");
    expect(column(watchdogSuggestions, "confidence").notNull).toBe(false);
    expect(column(watchdogSuggestions, "action").notNull).toBe(false);
    expect(checkNames(watchdogSuggestions)).toEqual(expect.arrayContaining([
      "watchdog_suggestions_action_check",
      "watchdog_suggestions_confidence_check",
      "watchdog_suggestions_status_check",
    ]));
    expect(indexColumns(watchdogSuggestions, "watchdog_suggestions_company_status_idx")).toEqual([
      "company_id",
      "status",
    ]);
    expect(indexColumns(watchdogSuggestions, "watchdog_suggestions_watchdog_idx")).toEqual(["watchdog_id"]);
  });
});

describeEmbeddedPostgres("watchdog suggestion storage", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-watchdog-suggestions-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("stores a suggestion and refuses out-of-range confidence and unknown status", async () => {
    const [company] = await db.insert(companies).values({ name: "Watchdog Co", issuePrefix: "WDG" }).returning();
    const [agent] = await db.insert(agents).values({
      companyId: company.id,
      name: "Watchdog Agent",
      role: "engineer",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    }).returning();
    const [issue] = await db.insert(issues).values({ companyId: company.id, title: "Stuck root" }).returning();
    const [leaf] = await db.insert(issues).values({ companyId: company.id, title: "Stuck leaf" }).returning();
    const [watchdog] = await db.insert(issueWatchdogs).values({
      companyId: company.id,
      issueId: issue.id,
      watchdogAgentId: agent.id,
    }).returning();
    expect(watchdog.mode).toBe("act");

    const base = {
      companyId: company.id,
      watchdogId: watchdog.id,
      issueId: issue.id,
      watchedLeafIssueId: leaf.id,
      action: "decide",
      reason: "The plan decision answers the blocked question.",
      source: "plan decision in issue comment",
      judgeKind: "model",
      judgeMeta: { hook: "stuck" },
    };

    const [suggestion] = await db.insert(watchdogSuggestions).values({ ...base, confidence: 0.8 }).returning();
    expect(suggestion.status).toBe("pending");
    expect(suggestion.confidence).toBeCloseTo(0.8);

    const [failed] = await db.insert(watchdogSuggestions).values({
      ...base,
      action: null,
      confidence: null,
      status: "judge_failed",
      error: "judge returned invalid JSON",
    }).returning();
    expect(failed.status).toBe("judge_failed");

    await expectConstraintError(
      () => db.insert(watchdogSuggestions).values({ ...base, confidence: 1.5 }),
    );
    await expectConstraintError(
      () => db.insert(watchdogSuggestions).values({ ...base, confidence: 0.5, status: "unknown" }),
    );
  });
});
