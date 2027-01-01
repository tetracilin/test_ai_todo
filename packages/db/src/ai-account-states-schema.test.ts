import fs from "node:fs";
import { getTableConfig } from "drizzle-orm/pg-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { aiAccountStates, AI_ACCOUNT_STATES } from "./schema/ai_account_states.js";
import { companies, companySecrets, createDb } from "./index.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./test-embedded-postgres.js";

type PgTable = Parameters<typeof getTableConfig>[0];

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres ai_account_states schema tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

function findIndex(table: PgTable, indexName: string) {
  return getTableConfig(table).indexes.find((candidate) => candidate.config.name === indexName);
}

function indexColumns(table: PgTable, indexName: string): string[] {
  const index = findIndex(table, indexName);
  if (!index) return [];
  return index.config.columns.map((column) => (column as { name: string }).name);
}

function column(table: PgTable, columnName: string) {
  return getTableConfig(table).columns.find((candidate) => candidate.name === columnName);
}

function checkNames(table: PgTable): string[] {
  return getTableConfig(table).checks.map((candidate) => candidate.name);
}

// Locates the migration by content so a regenerated file name does not break the test.
function aiAccountStatesMigrationSql(): string {
  const migrationsDir = new URL("./migrations/", import.meta.url);
  const files = fs.readdirSync(migrationsDir).filter((name) => name.endsWith(".sql"));
  for (const name of files) {
    const content = fs.readFileSync(new URL(name, migrationsDir), "utf8");
    if (content.includes('CREATE TABLE "ai_account_states"')) {
      return content;
    }
  }
  throw new Error("no migration creates ai_account_states");
}

describe("ai_account_states schema", () => {
  it("stores state, last check and end date with the expected nullability", () => {
    const expected = [
      "id",
      "company_id",
      "secret_id",
      "managed_home_key",
      "provider_key",
      "auth_type",
      "base_url",
      "state",
      "reason_code",
      "checked_version",
      "last_checked_at",
      "expires_at",
      "created_at",
      "updated_at",
    ];
    expect(getTableConfig(aiAccountStates).columns.map((c) => c.name)).toEqual(expected);

    const nullable = ["secret_id", "managed_home_key", "base_url", "reason_code", "checked_version", "expires_at"];
    for (const name of nullable) {
      expect(column(aiAccountStates, name)?.notNull, name).toBe(false);
    }
    for (const name of ["company_id", "provider_key", "auth_type", "state", "last_checked_at"]) {
      expect(column(aiAccountStates, name)?.notNull, name).toBe(true);
    }
  });

  it("asks for exactly one subject and keeps one row per subject", () => {
    expect(checkNames(aiAccountStates)).toEqual(
      expect.arrayContaining([
        "ai_account_states_subject_check",
        "ai_account_states_auth_type_check",
        "ai_account_states_state_check",
      ]),
    );

    const secretUq = findIndex(aiAccountStates, "ai_account_states_secret_uq");
    expect(secretUq?.config.unique).toBe(true);
    expect(indexColumns(aiAccountStates, "ai_account_states_secret_uq")).toEqual(["secret_id"]);

    const homeUq = findIndex(aiAccountStates, "ai_account_states_company_home_uq");
    expect(homeUq?.config.unique).toBe(true);
    expect(indexColumns(aiAccountStates, "ai_account_states_company_home_uq")).toEqual([
      "company_id",
      "managed_home_key",
    ]);

    expect(indexColumns(aiAccountStates, "ai_account_states_company_idx")).toEqual(["company_id"]);
  });

  it("lists the allowed states", () => {
    expect([...AI_ACCOUNT_STATES]).toEqual(["works", "login_refused", "limit_reached", "not_reachable"]);
  });

  it("generates an additive migration with the subject and state checks", () => {
    const sql = aiAccountStatesMigrationSql();
    expect(sql).toContain('CONSTRAINT "ai_account_states_subject_check" CHECK');
    expect(sql).toContain('CONSTRAINT "ai_account_states_state_check" CHECK');
    expect(sql).toContain('CONSTRAINT "ai_account_states_auth_type_check" CHECK');
    expect(sql).toContain(
      `("ai_account_states"."secret_id" is null) <> ("ai_account_states"."managed_home_key" is null)`,
    );
    expect(sql).toContain("'works', 'login_refused', 'limit_reached', 'not_reachable'");
    expect(sql).toContain(`CREATE UNIQUE INDEX "ai_account_states_secret_uq"`);
    expect(sql).toContain(`CREATE UNIQUE INDEX "ai_account_states_company_home_uq"`);
    expect(sql).toContain(`ON DELETE cascade`);
    expect(sql).not.toMatch(/\bDROP\b/i);
    expect(sql).not.toMatch(/\bRENAME\b/i);
  });
});

describeEmbeddedPostgres("ai_account_states constraints", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-ai-account-states-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  function expectConstraintError(action: () => Promise<unknown>) {
    return expect(action()).rejects.toThrow("Failed query");
  }

  it("refuses both subjects, an unknown state, and keeps one subject row", async () => {
    const [company] = await db
      .insert(companies)
      .values({ name: "Account Co", issuePrefix: "ACC" })
      .returning();
    const [secret] = await db
      .insert(companySecrets)
      .values({ companyId: company.id, key: "ANTHROPIC_API_KEY", name: "Anthropic key" })
      .returning();
    const checkedAt = new Date();

    // Both secret_id and managed_home_key set: refused.
    await expectConstraintError(() =>
      db.insert(aiAccountStates).values({
        companyId: company.id,
        secretId: secret.id,
        managedHomeKey: "codex_local",
        providerKey: "codex",
        authType: "cli_login",
        state: "works",
        lastCheckedAt: checkedAt,
      }),
    );

    // Neither set: refused.
    await expectConstraintError(() =>
      db.insert(aiAccountStates).values({
        companyId: company.id,
        providerKey: "codex",
        authType: "cli_login",
        state: "works",
        lastCheckedAt: checkedAt,
      }),
    );

    // Unknown state: refused.
    await expectConstraintError(() =>
      db.insert(aiAccountStates).values({
        companyId: company.id,
        managedHomeKey: "codex_local",
        providerKey: "codex",
        authType: "cli_login",
        state: "unknown",
        lastCheckedAt: checkedAt,
      }),
    );

    // One valid row per subject is accepted.
    await db.insert(aiAccountStates).values({
      companyId: company.id,
      secretId: secret.id,
      providerKey: "anthropic",
      authType: "api_key",
      state: "works",
      checkedVersion: 1,
      lastCheckedAt: checkedAt,
    });
    await db.insert(aiAccountStates).values({
      companyId: company.id,
      managedHomeKey: "codex_local",
      providerKey: "codex",
      authType: "cli_login",
      state: "login_refused",
      reasonCode: "http_401",
      lastCheckedAt: checkedAt,
    });
    await expectConstraintError(() =>
      db.insert(aiAccountStates).values({
        companyId: company.id,
        secretId: secret.id,
        providerKey: "anthropic",
        authType: "api_key",
        state: "works",
        lastCheckedAt: checkedAt,
      }),
    );
    await expectConstraintError(() =>
      db.insert(aiAccountStates).values({
        companyId: company.id,
        managedHomeKey: "codex_local",
        providerKey: "codex",
        authType: "cli_login",
        state: "works",
        lastCheckedAt: checkedAt,
      }),
    );
  });
});
