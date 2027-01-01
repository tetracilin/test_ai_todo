import { sql } from "drizzle-orm";
import { boolean, check, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { issues } from "./issues.js";

/** Append-only task effort estimates. A new estimate is an insert; rows are never updated. */
export const issueEstimates = pgTable(
  "issue_estimates",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    issueId: uuid("issue_id").notNull().references(() => issues.id, { onDelete: "cascade" }),
    source: text("source").notNull(),
    provider: text("provider"),
    model: text("model"),
    status: text("status").notNull().default("active"),
    humanLowMinutes: integer("human_low_minutes"),
    humanLikelyMinutes: integer("human_likely_minutes"),
    humanHighMinutes: integer("human_high_minutes"),
    agentLowMinutes: integer("agent_low_minutes"),
    agentHighMinutes: integer("agent_high_minutes"),
    confidence: text("confidence"),
    reasons: jsonb("reasons").$type<string[]>(),
    inputsUsed: jsonb("inputs_used").$type<Record<string, unknown>>(),
    costUsdCents: integer("cost_usd_cents"),
    authorAgentId: uuid("author_agent_id"),
    authorUserId: text("author_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    companyIssueCreatedIdx: index("issue_estimates_company_issue_created_idx").on(table.companyId, table.issueId, table.createdAt),
    sourceCheck: check("issue_estimates_source_check", sql`${table.source} in ('manual', 'history', 'model')`),
    statusCheck: check("issue_estimates_status_check", sql`${table.status} in ('active', 'failed')`),
    rangeCheck: check(
      "issue_estimates_human_range_check",
      sql`${table.humanLowMinutes} is null or ${table.humanHighMinutes} is null or (${table.humanLowMinutes} > 0 and ${table.humanLowMinutes} <= ${table.humanLikelyMinutes} and ${table.humanLikelyMinutes} <= ${table.humanHighMinutes})`,
    ),
  }),
);

/** Actual human effort of one task, in minutes. One row per task. */
export const issueEffortActuals = pgTable(
  "issue_effort_actuals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    issueId: uuid("issue_id").notNull().references(() => issues.id, { onDelete: "cascade" }),
    humanMinutes: integer("human_minutes").notNull(),
    authorAgentId: uuid("author_agent_id"),
    authorUserId: text("author_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    issueUniqueIdx: uniqueIndex("issue_effort_actuals_issue_uq").on(table.issueId),
    companyIdx: index("issue_effort_actuals_company_idx").on(table.companyId),
    minutesCheck: check("issue_effort_actuals_minutes_check", sql`${table.humanMinutes} >= 0`),
  }),
);

/** Per-company estimator settings. Off by default. */
export const estimatorSettings = pgTable(
  "estimator_settings",
  {
    companyId: uuid("company_id").primaryKey().references(() => companies.id, { onDelete: "cascade" }),
    enabled: boolean("enabled").notNull().default(false),
    provider: text("provider").notNull().default("history"),
    minutesPerManDay: integer("minutes_per_man_day").notNull().default(480),
    allowedInputs: jsonb("allowed_inputs").$type<Record<string, boolean>>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    minutesPerManDayCheck: check("estimator_settings_minutes_per_man_day_check", sql`${table.minutesPerManDay} > 0`),
  }),
);

/** Optional experience level (1-4) of one person or agent of a company. */
export const estimatorExperience = pgTable(
  "estimator_experience",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    agentId: uuid("agent_id"),
    userId: text("user_id"),
    level: integer("level").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    companyAgentUniqueIdx: uniqueIndex("estimator_experience_company_agent_uq").on(table.companyId, table.agentId),
    companyUserUniqueIdx: uniqueIndex("estimator_experience_company_user_uq").on(table.companyId, table.userId),
    levelCheck: check("estimator_experience_level_check", sql`${table.level} between 1 and 4`),
    subjectCheck: check("estimator_experience_subject_check", sql`(${table.agentId} is null) <> (${table.userId} is null)`),
  }),
);
