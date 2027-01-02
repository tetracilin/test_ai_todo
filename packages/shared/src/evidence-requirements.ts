import { z } from "zod";
import { multilineTextSchema } from "./validators/text.js";

/** When an evidence item must be filled: before the Issue starts or before it closes. */
export const EVIDENCE_REQUIREMENT_PHASES = ["before_start", "before_done"] as const;
export type EvidenceRequirementPhase = (typeof EVIDENCE_REQUIREMENT_PHASES)[number];

/** `details.code` of the 422 that refuses to start or close an Issue. */
export const EVIDENCE_REQUIREMENTS_MISSING_CODE = "evidence_requirements_missing";

/** One evidence item of an Issue, with the number of filed links and attachments assigned to it. */
export interface IssueEvidenceRequirement {
  id: string;
  key: string;
  label: string;
  minCount: number;
  required: boolean;
  phase: EvidenceRequirementPhase;
  filledCount: number;
  /** True when the item is required and has fewer than `minCount` pieces of evidence. */
  missing: boolean;
}

/** Reply of `GET /api/issues/:id/evidence-requirements`. */
export interface IssueEvidenceRequirementList {
  items: IssueEvidenceRequirement[];
  /** True when no required item is missing. An Issue without items is complete. */
  complete: boolean;
}

/** One entry of `details.missing` in the 422 and in the `issue.evidence_override` activity. */
export interface MissingEvidenceRequirement {
  key: string;
  label: string;
  have: number;
  need: number;
}

export const assignEvidenceRequirementSchema = z.object({
  requirementId: z.string().guid().nullable(),
}).strict();
export type AssignEvidenceRequirement = z.infer<typeof assignEvidenceRequirementSchema>;

/** Why a company owner or admin starts or closes an Issue although required evidence is missing. */
export const evidenceOverrideReasonSchema = multilineTextSchema.pipe(z.string().trim().min(10).max(1000));
