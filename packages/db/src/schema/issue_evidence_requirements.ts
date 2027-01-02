import { sql } from "drizzle-orm";
import { boolean, check, index, integer, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { issues } from "./issues.js";

// When an evidence item must be filled: before the Issue may start, or before
// it may close. Held as a CHECK, like `EVIDENCE_SOURCES`, so that raw writers
// (company import) cannot store a phase that no check reads.
export const EVIDENCE_REQUIREMENT_PHASES = ["before_start", "before_done"] as const;
export type EvidenceRequirementPhase = (typeof EVIDENCE_REQUIREMENT_PHASES)[number];

// Who approves the work a template describes. Copied onto the Issue with the
// items, so a later template version never changes who approves running work.
export const TEMPLATE_APPROVERS = ["pm", "director"] as const;
export type TemplateApprover = (typeof TEMPLATE_APPROVERS)[number];

/**
 * One item of the evidence list an Issue carries. The rows are a copy made when
 * a template is applied, so a later template version never changes running work.
 */
export const issueEvidenceRequirements = pgTable(
  "issue_evidence_requirements",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id),
    issueId: uuid("issue_id").notNull().references(() => issues.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    label: text("label").notNull(),
    minCount: integer("min_count").notNull().default(1),
    required: boolean("required").notNull().default(true),
    phase: text("phase").$type<EvidenceRequirementPhase>().notNull().default("before_done"),
    position: integer("position").notNull().default(0),
    templateKey: text("template_key"),
    templateVersion: integer("template_version"),
    templateApprover: text("template_approver").$type<TemplateApprover>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    companyIssueIdx: index("issue_evidence_requirements_company_issue_idx").on(table.companyId, table.issueId),
    issueKeyUq: uniqueIndex("issue_evidence_requirements_issue_key_uq").on(table.issueId, table.key),
    minCountCheck: check("issue_evidence_requirements_min_count_check", sql`${table.minCount} >= 1`),
    phaseCheck: check(
      "issue_evidence_requirements_phase_check",
      sql`${table.phase} in ('before_start', 'before_done')`,
    ),
    templateApproverCheck: check(
      "issue_evidence_requirements_template_approver_check",
      sql`${table.templateApprover} is null or ${table.templateApprover} in ('pm', 'director')`,
    ),
  }),
);
