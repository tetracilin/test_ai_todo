import { z } from "zod";
import { EVIDENCE_REQUIREMENT_PHASES, type IssueEvidenceRequirementList } from "./evidence-requirements.js";

/** Who approves the work: a PM (owner, admin or operator of the company) or the Director (owner). */
export const ISSUE_TEMPLATE_APPROVERS = ["pm", "director"] as const;
export type IssueTemplateApprover = (typeof ISSUE_TEMPLATE_APPROVERS)[number];

const templateKeySchema = z.string().regex(/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/).max(80);
const requirementKeySchema = z.string().regex(/^[a-z][a-z0-9]*(_[a-z0-9]+)*$/).max(80);

const issueTemplateRequirementSchema = z.object({
  key: requirementKeySchema,
  label: z.string().trim().min(1).max(200),
  minCount: z.number().int().min(1).max(100),
  required: z.boolean(),
  phase: z.enum(EVIDENCE_REQUIREMENT_PHASES),
}).strict();

/**
 * One kind of work and the evidence it needs. Keys are English and stable,
 * because they are stored on each Issue; titles and labels are Vietnamese.
 * Raise `version` with each change: Issues keep the version they were given.
 */
export const issueTemplateSchema = z.object({
  key: templateKeySchema,
  version: z.number().int().min(1),
  title: z.string().trim().min(1).max(200),
  description: z.string().trim().min(1).max(1000),
  approver: z.enum(ISSUE_TEMPLATE_APPROVERS).nullable(),
  requirements: z.array(issueTemplateRequirementSchema).min(1).max(50),
}).strict().superRefine((template, ctx) => {
  const seen = new Set<string>();
  for (const [index, { key }] of template.requirements.entries()) {
    if (seen.has(key)) {
      ctx.addIssue({ code: "custom", path: ["requirements", index, "key"], message: `Duplicate requirement key ${key}` });
    }
    seen.add(key);
  }
});
export type IssueTemplate = z.infer<typeof issueTemplateSchema>;

export const applyIssueTemplateSchema = z.object({ templateKey: templateKeySchema }).strict();
export type ApplyIssueTemplate = z.infer<typeof applyIssueTemplateSchema>;

/** Reply of `POST /api/issues/:id/apply-template`: the whole list, and what this call added to it. */
export interface ApplyIssueTemplateResult extends IssueEvidenceRequirementList {
  templateKey: string;
  templateVersion: number;
  addedKeys: string[];
}
