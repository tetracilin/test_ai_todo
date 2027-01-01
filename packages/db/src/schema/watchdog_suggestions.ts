import { sql } from "drizzle-orm";
import { check, index, jsonb, pgTable, real, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { issueWatchdogs } from "./issue_watchdogs.js";
import { issues } from "./issues.js";

/** A watchdog's advisory suggestion for a stuck task. It carries no effects. */
export const watchdogSuggestions = pgTable(
  "watchdog_suggestions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    watchdogId: uuid("watchdog_id").notNull().references(() => issueWatchdogs.id, { onDelete: "cascade" }),
    issueId: uuid("issue_id").notNull().references(() => issues.id, { onDelete: "cascade" }),
    watchedLeafIssueId: uuid("watched_leaf_issue_id").references(() => issues.id, { onDelete: "set null" }),
    action: text("action"),
    confidence: real("confidence"),
    reason: text("reason"),
    source: text("source"),
    judgeKind: text("judge_kind"),
    judgeMeta: jsonb("judge_meta").$type<Record<string, unknown>>(),
    error: text("error"),
    status: text("status").notNull().default("pending"),
    markedByUserId: text("marked_by_user_id"),
    markedAt: timestamp("marked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    companyStatusIdx: index("watchdog_suggestions_company_status_idx").on(table.companyId, table.status),
    watchdogIdx: index("watchdog_suggestions_watchdog_idx").on(table.watchdogId),
    actionCheck: check(
      "watchdog_suggestions_action_check",
      sql`${table.action} is null or ${table.action} in ('decide', 'commit_wip', 'correct_worker', 'close', 'force_close_partial')`,
    ),
    confidenceCheck: check(
      "watchdog_suggestions_confidence_check",
      sql`${table.confidence} is null or (${table.confidence} >= 0 and ${table.confidence} <= 1)`,
    ),
    statusCheck: check(
      "watchdog_suggestions_status_check",
      sql`${table.status} in ('pending', 'accepted', 'rejected', 'judge_failed')`,
    ),
  }),
);
