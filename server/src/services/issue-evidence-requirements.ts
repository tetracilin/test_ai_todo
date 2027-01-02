import { and, asc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  companyMemberships,
  issueAttachments,
  issueEvidenceLinks,
  issueEvidenceRequirements,
  issues,
} from "@paperclipai/db";
import {
  EVIDENCE_REQUIREMENTS_MISSING_CODE,
  type IssueEvidenceRequirement,
  type IssueEvidenceRequirementList,
  type MissingEvidenceRequirement,
} from "@paperclipai/shared";
import { HttpError, forbidden, notFound, unprocessable } from "../errors.js";

/** The module-level `Db` or a caller's open transaction. */
type Reader = Pick<Db, "select">;

/** The two status changes that the evidence list of an Issue can hold back. */
export type EvidenceCheckedStatus = "in_progress" | "done";

const OVERRIDE_ROLES = ["owner", "admin"];

/**
 * The one count behind the list on the Issue, the start check and the close
 * check. An item is filled by evidence links plus attachments that name it. Only
 * rows filed on the same Issue count, so a row that still names an item of
 * another Issue never fills anything.
 */
export async function listEvidenceRequirements(
  dbOrTx: Reader,
  { companyId, issueId }: { companyId: string; issueId: string },
): Promise<IssueEvidenceRequirementList> {
  const rows = await dbOrTx
    .select()
    .from(issueEvidenceRequirements)
    .where(and(eq(issueEvidenceRequirements.companyId, companyId), eq(issueEvidenceRequirements.issueId, issueId)))
    .orderBy(asc(issueEvidenceRequirements.position), asc(issueEvidenceRequirements.key));
  if (rows.length === 0) return { items: [], complete: true };

  const filed = new Map<string, number>();
  for (const table of [issueEvidenceLinks, issueAttachments]) {
    const counts = await dbOrTx
      .select({ requirementId: table.requirementId, count: sql<number>`count(*)::int` })
      .from(table)
      .where(and(eq(table.companyId, companyId), eq(table.issueId, issueId), isNotNull(table.requirementId)))
      .groupBy(table.requirementId);
    for (const row of counts) {
      if (row.requirementId) filed.set(row.requirementId, (filed.get(row.requirementId) ?? 0) + row.count);
    }
  }

  const items: IssueEvidenceRequirement[] = rows.map((row) => {
    const filledCount = filed.get(row.id) ?? 0;
    return {
      id: row.id,
      key: row.key,
      label: row.label,
      minCount: row.minCount,
      required: row.required,
      phase: row.phase,
      filledCount,
      missing: row.required && filledCount < row.minCount,
    };
  });
  return { items, complete: items.every((item) => !item.missing) };
}

/** Only an active owner or admin of the company may override. Agents never may. */
async function assertMayOverrideEvidence(
  tx: Reader,
  companyId: string,
  actor: { agentId?: string | null; userId?: string | null },
) {
  const membership = actor.agentId || !actor.userId
    ? null
    : await tx
        .select({ id: companyMemberships.id })
        .from(companyMemberships)
        .where(and(
          eq(companyMemberships.companyId, companyId),
          eq(companyMemberships.principalType, "user"),
          eq(companyMemberships.principalId, actor.userId),
          eq(companyMemberships.status, "active"),
          inArray(companyMemberships.membershipRole, OVERRIDE_ROLES),
        ))
        .then((rows) => rows[0] ?? null);
  if (!membership) {
    throw forbidden("Only a company owner or admin can override missing evidence");
  }
}

/**
 * Refuses to start or close an Issue while required evidence is missing.
 *
 * Call it inside the transaction that changes the status, with the Issue row
 * locked: every write to the evidence of an Issue takes the same lock, so the
 * count cannot change before the status is written. Starting needs the
 * `before_start` items, closing needs all of them.
 *
 * Returns the items that an accepted override left missing, for the audit
 * entry, or null when there was nothing to override.
 */
export async function checkEvidenceRequirements(
  tx: Reader,
  input: {
    issue: { id: string; companyId: string; identifier: string | null };
    /** The status the Issue is moving into, or null when it is not starting or closing. */
    entering: EvidenceCheckedStatus | null;
    overrideReason?: string;
    actor: { agentId?: string | null; userId?: string | null };
  },
): Promise<MissingEvidenceRequirement[] | null> {
  const { issue, entering, overrideReason, actor } = input;
  // Checked even when nothing is missing, so an agent never learns that the
  // field works for it some of the time.
  if (overrideReason !== undefined) await assertMayOverrideEvidence(tx, issue.companyId, actor);
  if (!entering) return null;

  const { items } = await listEvidenceRequirements(tx, { companyId: issue.companyId, issueId: issue.id });
  const missing = items
    .filter((item) => item.missing && (entering === "done" || item.phase === "before_start"))
    .map(({ key, label, filledCount, minCount }) => ({ key, label, have: filledCount, need: minCount }));
  if (missing.length === 0) return null;
  if (overrideReason !== undefined) return missing;

  throw unprocessable(
    `Issue cannot be ${entering === "done" ? "marked done" : "started"} while required evidence is missing: ` +
      missing.map((item) => `${item.label} (${item.have}/${item.need})`).join("; "),
    { code: EVIDENCE_REQUIREMENTS_MISSING_CODE, missing, issueIdentifier: issue.identifier },
  );
}

export function isEvidenceRequirementsMissingError(error: unknown): boolean {
  return error instanceof HttpError
    && error.status === 422
    && (error.details as { code?: unknown } | undefined)?.code === EVIDENCE_REQUIREMENTS_MISSING_CODE;
}

export function issueEvidenceRequirementService(db: Db) {
  return {
    list: (scope: { companyId: string; issueId: string }) => listEvidenceRequirements(db, scope),

    /**
     * Says which item one filed link or attachment fills, or clears it with null.
     * `writeAudit` runs in the same transaction and only when something changed.
     */
    assign: async (
      input: {
        evidenceType: "link" | "attachment";
        issueId: string;
        evidenceId: string;
        requirementId: string | null;
      },
      writeAudit: (tx: Db, previousRequirementId: string | null) => Promise<void>,
    ): Promise<{ id: string; issueId: string; requirementId: string | null }> => {
      const { issueId, evidenceId, requirementId } = input;
      const table = input.evidenceType === "link" ? issueEvidenceLinks : issueAttachments;
      return db.transaction(async (tx) => {
        // The same lock the start and close checks count under.
        const [issue] = await tx.select({ id: issues.id }).from(issues).where(eq(issues.id, issueId)).for("update");
        if (!issue) throw notFound("Issue not found");

        const [evidence] = await tx
          .select({ requirementId: table.requirementId })
          .from(table)
          .where(and(eq(table.id, evidenceId), eq(table.issueId, issueId)));
        if (!evidence) throw notFound("Evidence not found");

        if (requirementId) {
          const [requirement] = await tx
            .select({ id: issueEvidenceRequirements.id })
            .from(issueEvidenceRequirements)
            .where(and(
              eq(issueEvidenceRequirements.id, requirementId),
              eq(issueEvidenceRequirements.issueId, issueId),
            ));
          if (!requirement) throw unprocessable("Evidence requirement does not belong to this issue");
        }

        if (evidence.requirementId !== requirementId) {
          await tx.update(table).set({ requirementId }).where(eq(table.id, evidenceId));
          await writeAudit(tx as unknown as Db, evidence.requirementId);
        }
        return { id: evidenceId, issueId, requirementId };
      });
    },
  };
}
