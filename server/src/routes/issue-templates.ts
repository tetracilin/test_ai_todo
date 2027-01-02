import type { Router } from "express";
import type { Db } from "@paperclipai/db";
import { applyIssueTemplateSchema } from "@paperclipai/shared";
import { validate } from "../middleware/validate.js";
import { publishActivity, type ActivityPublication } from "../services/activity-log.js";
import { applyIssueTemplate, getIssueTemplate, listIssueTemplates } from "../services/issue-templates.js";
import { assertCompanyAccess, getActorInfo } from "./authz.js";
import type { IssueEvidenceRequirementGuards } from "./issue-evidence-requirements.js";

/** The shipped kinds of work, and giving an Issue the evidence list of one. */
export function registerIssueTemplateRoutes(
  router: Router,
  db: Db,
  guards: Pick<IssueEvidenceRequirementGuards, "loadIssueForEvidenceWrite">,
) {
  router.get("/companies/:companyId/issue-templates", (req, res) => {
    assertCompanyAccess(req, req.params.companyId as string);
    res.json(listIssueTemplates());
  });

  router.post("/issues/:id/apply-template", validate(applyIssueTemplateSchema), async (req, res) => {
    const issue = await guards.loadIssueForEvidenceWrite(req, res, req.params.id as string);
    if (!issue) return;
    const template = getIssueTemplate(req.body.templateKey);
    const { actorType, actorId, agentId, runId, agentApiKeyId } = getActorInfo(req);
    const publications: ActivityPublication[] = [];
    const result = await db.transaction((tx) => applyIssueTemplate(
      tx as unknown as Db,
      { issueId: issue.id, template, actor: { actorType, actorId, agentId, runId, agentApiKeyId } },
      publications,
    ));
    for (const publication of publications) publishActivity(publication);
    res.json(result);
  });
}
