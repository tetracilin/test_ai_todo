import { afterEach, describe, expect, it } from "vitest";
import postgres from "postgres";
import { inspectMigrations } from "./client.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./test-embedded-postgres.js";

const DERIVED_ATTRIBUTION_MIGRATION = "0132_issue_comment_derived_attribution_fast.sql";

const cleanups: Array<() => Promise<void>> = [];
const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

async function createTempDatabase(): Promise<string> {
  const db = await startEmbeddedPostgresTestDatabase("paperclip-derived-attribution-");
  cleanups.push(db.cleanup);
  return db.connectionString;
}

async function expectDerivedAttributionSchema(sql: ReturnType<typeof postgres>): Promise<void> {
  const columns = await sql<{ column_name: string; data_type: string; is_nullable: string }[]>`
    SELECT "column_name", "data_type", "is_nullable"
    FROM "information_schema"."columns"
    WHERE "table_schema" = 'public'
      AND "table_name" = 'issue_comments'
      AND "column_name" IN (
        'derived_author_agent_id',
        'derived_created_by_run_id',
        'derived_author_source'
      )
    ORDER BY "column_name"
  `;
  expect(columns).toEqual([
    { column_name: "derived_author_agent_id", data_type: "uuid", is_nullable: "YES" },
    { column_name: "derived_author_source", data_type: "text", is_nullable: "YES" },
    { column_name: "derived_created_by_run_id", data_type: "uuid", is_nullable: "YES" },
  ]);

  const constraints = await sql<{ conname: string; delete_rule: string }[]>`
    SELECT tc."constraint_name" AS "conname", rc."delete_rule"
    FROM "information_schema"."table_constraints" tc
    JOIN "information_schema"."referential_constraints" rc
      ON rc."constraint_schema" = tc."constraint_schema"
     AND rc."constraint_name" = tc."constraint_name"
    WHERE tc."table_schema" = 'public'
      AND tc."table_name" = 'issue_comments'
      AND tc."constraint_name" IN (
        'issue_comments_derived_author_agent_id_agents_id_fk',
        'issue_comments_derived_created_by_run_id_heartbeat_runs_id_fk'
      )
    ORDER BY tc."constraint_name"
  `;
  expect(constraints).toEqual([
    {
      conname: "issue_comments_derived_author_agent_id_agents_id_fk",
      delete_rule: "SET NULL",
    },
    {
      conname: "issue_comments_derived_created_by_run_id_heartbeat_runs_id_fk",
      delete_rule: "SET NULL",
    },
  ]);
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    await cleanup?.();
  }
});

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres derived attribution migration tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("issue comment derived attribution migration", () => {
  it(
    "fresh installs include the relocated schema and no deleted 0126 migration",
    async () => {
      const connectionString = await createTempDatabase();
      const state = await inspectMigrations(connectionString);

      expect(state.status).toBe("upToDate");
      expect(state.availableMigrations).not.toContain("0126_issue_comment_derived_attribution.sql");
      expect(state.availableMigrations).toContain(DERIVED_ATTRIBUTION_MIGRATION);

      const sql = postgres(connectionString, { max: 1, onnotice: () => {} });
      try {
        await expectDerivedAttributionSchema(sql);
        const supportIndexes = await sql<{ indexname: string }[]>`
          SELECT "indexname"
          FROM "pg_indexes"
          WHERE "schemaname" = 'public'
            AND "indexname" = 'issue_comments_derived_attribution_backfill_idx'
        `;
        expect(supportIndexes).toEqual([]);
      } finally {
        await sql.end();
      }
    },
    20_000,
  );
});
