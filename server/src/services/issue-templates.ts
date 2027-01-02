import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { issueEvidenceRequirements, issues } from "@paperclipai/db";
import {
  issueTemplateSchema,
  type ApplyIssueTemplateResult,
  type IssueTemplate,
  type IssueTemplateApprover,
} from "@paperclipai/shared";
import { conflict, notFound } from "../errors.js";
import { logActivity, type ActivityPublication, type LogActivityInput } from "./activity-log.js";
import { listEvidenceRequirements } from "./issue-evidence-requirements.js";

// The server build copies `src/built-ins` to `dist/built-ins`, so the same
// relative path works from source and in the image.
const TEMPLATES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../built-ins/issue-templates");

/** Reads every template file of a folder. One bad file fails the whole load and is named. */
export function loadIssueTemplates(dir: string = TEMPLATES_DIR): IssueTemplate[] {
  return readdirSync(dir)
    .filter((file) => file.endsWith(".json"))
    .sort()
    .map((file) => {
      try {
        const template = issueTemplateSchema.parse(JSON.parse(readFileSync(path.join(dir, file), "utf8")));
        if (`${template.key}.json` !== file) throw new Error(`key "${template.key}" does not match the file name`);
        return template;
      } catch (error) {
        throw new Error(`Invalid issue template ${file}: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
}

let shippedTemplates: IssueTemplate[] | null = null;

/** The templates shipped with this build. They cannot change while the server runs. */
export function listIssueTemplates(): IssueTemplate[] {
  shippedTemplates ??= loadIssueTemplates();
  return shippedTemplates;
}

export function getIssueTemplate(key: string): IssueTemplate {
  const template = listIssueTemplates().find((candidate) => candidate.key === key);
  if (!template) throw notFound("Issue template not found");
  return template;
}

/**
 * Copies the evidence list of a template onto an Issue.
 *
 * Safe to repeat: an item whose key the Issue already has stays exactly as it
 * is, and no item is ever removed. An entry is written when something was added.
 *
 * Runs in the caller's transaction, so that creating an Issue and giving it its
 * list can be one step. Publish `publications` after that transaction commits.
 */
export async function applyIssueTemplate(
  tx: Db,
  input: {
    issueId: string;
    template: IssueTemplate;
    actor: Pick<LogActivityInput, "actorType" | "actorId" | "agentId" | "runId" | "agentApiKeyId">;
  },
  publications: ActivityPublication[],
): Promise<ApplyIssueTemplateResult> {
  const { issueId, template, actor } = input;
  // The lock of the start and close checks: an Issue cannot close on the old
  // list while the new items are being written.
  const [issue] = await tx.select().from(issues).where(eq(issues.id, issueId)).for("update");
  if (!issue) throw notFound("Issue not found");
  if (issue.status === "done" || issue.status === "cancelled") {
    throw conflict("A template cannot be applied to a closed issue");
  }

  const scope = { companyId: issue.companyId, issueId };
  const existing = await tx
    .select({ key: issueEvidenceRequirements.key, position: issueEvidenceRequirements.position })
    .from(issueEvidenceRequirements)
    .where(eq(issueEvidenceRequirements.issueId, issueId));
  const existingKeys = new Set(existing.map((row) => row.key));
  const nextPosition = Math.max(-1, ...existing.map((row) => row.position)) + 1;
  const added = template.requirements.filter((requirement) => !existingKeys.has(requirement.key));

  if (added.length > 0) {
    await tx.insert(issueEvidenceRequirements).values(added.map((requirement, index) => ({
      ...scope,
      ...requirement,
      position: nextPosition + index,
      templateKey: template.key,
      templateVersion: template.version,
      templateApprover: template.approver,
    })));
    await logActivity(tx, {
      companyId: issue.companyId,
      ...actor,
      action: "issue.template_applied",
      entityType: "issue",
      entityId: issueId,
      details: {
        identifier: issue.identifier,
        templateKey: template.key,
        templateVersion: template.version,
        addedKeys: added.map((requirement) => requirement.key),
      },
    }, publications);
  }

  return {
    templateKey: template.key,
    templateVersion: template.version,
    addedKeys: added.map((requirement) => requirement.key),
    ...(await listEvidenceRequirements(tx, scope)),
  };
}

export interface TemplateApproval {
  templateKey: string;
  templateVersion: number | null;
  approver: IssueTemplateApprover | null;
}

const APPROVER_RANK: Record<IssueTemplateApprover, number> = { pm: 1, director: 2 };

/**
 * Who approves the work of an Issue, as copied onto it when its template was
 * applied. Read only from the Issue's own rows, never from the template files,
 * so a later template version cannot change who approves work in progress.
 *
 * When rows of several templates sit on the Issue, a director row wins over a
 * pm row and a pm row over no approver. Returns null when no template row is
 * there, and for an Issue of another company.
 */
export async function getTemplateApproval(
  dbOrTx: Db,
  input: { companyId: string; issueId: string },
): Promise<TemplateApproval | null> {
  const rows = await dbOrTx
    .select({
      templateKey: issueEvidenceRequirements.templateKey,
      templateVersion: issueEvidenceRequirements.templateVersion,
      approver: issueEvidenceRequirements.templateApprover,
    })
    .from(issueEvidenceRequirements)
    .where(and(
      eq(issueEvidenceRequirements.companyId, input.companyId),
      eq(issueEvidenceRequirements.issueId, input.issueId),
    ))
    .orderBy(issueEvidenceRequirements.position, issueEvidenceRequirements.key);

  let best: TemplateApproval | null = null;
  let bestRank = -1;
  for (const row of rows) {
    if (row.templateKey === null) continue;
    const rank = row.approver === null ? 0 : APPROVER_RANK[row.approver];
    if (rank > bestRank) {
      bestRank = rank;
      best = { templateKey: row.templateKey, templateVersion: row.templateVersion, approver: row.approver };
    }
  }
  return best;
}
