import type { Request, Response, Router } from "express";
import type { Db } from "@paperclipai/db";
import { assignEvidenceRequirementSchema, isUuidLike } from "@paperclipai/shared";
import { validate } from "../middleware/validate.js";
import { logActivity, publishActivity, type ActivityPublication } from "../services/activity-log.js";
import { issueEvidenceRequirementService } from "../services/issue-evidence-requirements.js";
import { getActorInfo } from "./authz.js";

interface IssueScope {
  id: string;
  companyId: string;
}

/**
 * The access checks of the Issue routes. They are closures of `issueRoutes`, so
 * it hands them in; each one sends the error reply itself and returns null.
 */
export interface IssueEvidenceRequirementGuards {
  loadReadableIssue: (req: Request, res: Response, issueId: string) => Promise<IssueScope | null>;
  loadIssueForEvidenceWrite: (req: Request, res: Response, issueId: string) => Promise<IssueScope | null>;
}

/** The evidence list of an Issue, and which item each filed piece of evidence fills. */
export function registerIssueEvidenceRequirementRoutes(
  router: Router,
  db: Db,
  guards: IssueEvidenceRequirementGuards,
) {
  const svc = issueEvidenceRequirementService(db);

  router.get("/issues/:id/evidence-requirements", async (req, res) => {
    const issue = await guards.loadReadableIssue(req, res, req.params.id as string);
    if (!issue) return;
    res.json(await svc.list({ companyId: issue.companyId, issueId: issue.id }));
  });

  async function assign(req: Request, res: Response, evidenceType: "link" | "attachment", evidenceId: string) {
    const issue = await guards.loadIssueForEvidenceWrite(req, res, req.params.id as string);
    if (!issue) return;
    if (!isUuidLike(evidenceId)) {
      res.status(404).json({ error: "Evidence not found" });
      return;
    }
    const actor = getActorInfo(req);
    // Written in the transaction, announced after it: a rolled-back change must
    // never have been broadcast.
    const publications: ActivityPublication[] = [];
    const result = await svc.assign(
      { evidenceType, issueId: issue.id, evidenceId, requirementId: req.body.requirementId },
      async (tx, previousRequirementId) => {
        await logActivity(tx, {
          companyId: issue.companyId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          agentId: actor.agentId,
          runId: actor.runId,
          agentApiKeyId: actor.agentApiKeyId,
          action: "issue.evidence_requirement_assigned",
          entityType: "issue",
          entityId: issue.id,
          details: { evidenceType, evidenceId, requirementId: req.body.requirementId, previousRequirementId },
        }, publications);
      },
    );
    for (const publication of publications) publishActivity(publication);
    res.json(result);
  }

  router.patch("/issues/:id/evidence-links/:linkId", validate(assignEvidenceRequirementSchema), (req, res) =>
    assign(req, res, "link", req.params.linkId as string));

  router.patch("/issues/:id/evidence-attachments/:attachmentId", validate(assignEvidenceRequirementSchema), (req, res) =>
    assign(req, res, "attachment", req.params.attachmentId as string));
}
