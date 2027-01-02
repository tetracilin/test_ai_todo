import { and, asc, desc, eq, isNull, ne, notInArray, or, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { issues } from "@paperclipai/db";
import { renderWp0Message } from "@paperclipai/shared";
import { captureIssueTitle, triageOriginId } from "./discord-capture.js";
import { countEvidenceForIssue } from "./issue-evidence-links.js";
import { listEvidenceRequirements } from "./issue-evidence-requirements.js";
import { issueService } from "./issues.js";

// WP-0 verb 2 (story 9): the deterministic re-brief — current Issue, its
// missing required evidence, next Issue. No model is asked.

/** Discord refuses a message longer than 2000 characters; stay under it. */
export const BRIEF_MAX_CHARS = 1900;
const NO_EVIDENCE = "chưa có bằng chứng nào";
const NO_MISSING_EVIDENCE = "không thiếu bằng chứng";
const NO_NEXT_ISSUE = "Không còn thẻ nào khác đang chờ.";

/** The dashboard link of an Issue, the same shape every bot reply sends. */
export function issueUrl(issue: { id: string; identifier: string | null }): string {
  const base = process.env.PAPERCLIP_DASHBOARD_URL?.replace(/\/$/, "") ?? "";
  return `${base}/issues/${encodeURIComponent(issue.identifier ?? issue.id)}`;
}

/** Only this engineer's Issues of this company count; the bot's catch-all never does. */
function ownIssue(companyId: string, userId: string) {
  return and(eq(issues.companyId, companyId), eq(issues.assigneeUserId, userId), isNull(issues.hiddenAt),
    or(isNull(issues.originId), ne(issues.originId, triageOriginId(userId))));
}

/** critical, high, medium, low, then anything unexpected last. */
const priorityRank = sql`case ${issues.priority} when 'critical' then 0 when 'high' then 1 when 'medium' then 2 when 'low' then 3 else 4 end`;
const cardName = (issue: { id: string; identifier: string | null }) => issue.identifier ?? issue.id;

export function discordBriefService(db: Db) {
  const cardColumns = { id: issues.id, identifier: issues.identifier, title: issues.title };
  return {
    /** The reply to "tóm tắt" for this engineer, always within one Discord message. */
    brief: async (companyId: string, userId: string): Promise<string> => {
      const [current, todoRows] = await Promise.all([
        db.select(cardColumns).from(issues)
          .where(and(ownIssue(companyId, userId), eq(issues.status, "in_progress")))
          .orderBy(desc(issues.updatedAt), desc(issues.createdAt), desc(issues.id)).limit(1).then((r) => r[0] ?? null),
        db.select(cardColumns).from(issues)
          .where(and(ownIssue(companyId, userId), eq(issues.status, "todo")))
          .orderBy(priorityRank, asc(issues.createdAt), asc(issues.id)),
      ]);
      let next: (typeof todoRows)[number] | null = null;
      if (todoRows.length > 0) {
        // Paperclip's own rules: only a done blocker resolves the dependent;
        // cancelled and hidden blockers stay unresolved, and so does a done
        // blocker whose workspace has not finished syncing back.
        const readiness = await issueService(db).listDependencyReadiness(companyId, todoRows.map((row) => row.id));
        next = todoRows.find((row) => readiness.get(row.id)?.isDependencyReady === true) ?? null;
      }
      if (!current && !next) {
        const open = await db.select({ id: issues.id }).from(issues)
          .where(and(ownIssue(companyId, userId), notInArray(issues.status, ["done", "cancelled"]))).limit(1);
        return renderWp0Message(open.length > 0 ? "brief_nothing_ready" : "brief_no_open_issue");
      }
      if (!current) {
        return renderWp0Message("brief_no_current", {
          card: cardName(next!), title: captureIssueTitle(next!.title), url: issueUrl(next!),
        });
      }

      const missingLines: string[] = [];
      let evidenceText = NO_MISSING_EVIDENCE;
      const { items } = await listEvidenceRequirements(db, { companyId, issueId: current.id });
      if (items.length === 0) {
        const { total } = await countEvidenceForIssue(db, { companyId, issueId: current.id });
        evidenceText = total === 0 ? NO_EVIDENCE : NO_MISSING_EVIDENCE;
      } else {
        for (const item of items.filter((entry) => entry.missing)) {
          missingLines.push(`- ${item.label.replace(/\s+/gu, " ").trim()}: còn thiếu ${Math.max(0, item.minCount - item.filledCount)}`);
        }
        if (missingLines.length > 0) evidenceText = missingLines.join("\n");
      }

      const vars = {
        card: cardName(current),
        title: captureIssueTitle(current.title),
        url: issueUrl(current),
        next: next
          ? `Việc tiếp theo: thẻ ${cardName(next)} — ${captureIssueTitle(next.title)}\n${issueUrl(next)}`
          : NO_NEXT_ISSUE,
      };
      if (missingLines.length === 0) return renderWp0Message("brief_current", { ...vars, evidence: evidenceText });
      const renderWith = (kept: number) => {
        const hidden = missingLines.length - kept;
        const evidence = hidden > 0
          ? [...missingLines.slice(0, kept), `và ${hidden} mục khác`].join("\n")
          : missingLines.join("\n");
        return renderWp0Message("brief_current", { ...vars, evidence });
      };
      let keep = missingLines.length;
      let reply = renderWith(keep);
      while (reply.length > BRIEF_MAX_CHARS && keep > 0) reply = renderWith((keep -= 1));
      return reply.length <= BRIEF_MAX_CHARS ? reply : reply.slice(0, BRIEF_MAX_CHARS);
    },
  };
}
