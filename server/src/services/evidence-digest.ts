import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { authUsers, companies, issueAttachments, issueEvidenceLinks, issueEvidenceRequirements, issues } from "@paperclipai/db";
import { renderWp0Message } from "@paperclipai/shared";
import { EVIDENCE_WEDGE_MINIMUM_SAMPLE, evidenceProvenanceService } from "./evidence-provenance.js";
import { listEvidenceRequirements } from "./issue-evidence-requirements.js";

// WP-0 verb 3: deterministic daily PM digest (no model, no sending).
// `EVIDENCE_DIGEST_PARTS` is the ordered list that makes the text, so one part changes in one place.
export const DIGEST_MAX_CHARS = 1900;
export const DIGEST_MAX_ISSUES = 10;
export const DIGEST_WINDOW_MS = 24 * 60 * 60 * 1000;
export const DIGEST_SHARE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const TITLE_MAX_CHARS = 120;
// Every open status: an Issue held in todo/backlog by a missing before_start item counts too.
const BLOCKED_STATUSES = ["backlog", "todo", "in_progress", "in_review", "blocked"] as const;

export interface EvidenceDigestContext { companyId: string; windowEnd: Date; windowStart: Date; }
export type EvidenceDigestPart = (db: Db, ctx: EvidenceDigestContext) => Promise<string[]>;
export interface EvidenceDigestParts { filed: string[]; blocked: string[]; share: string[]; }

export const EVIDENCE_DIGEST_PARTS: ReadonlyArray<{ name: keyof EvidenceDigestParts; part: EvidenceDigestPart }> = [
  { name: "filed", part: filedPart },
  { name: "blocked", part: blockedPart },
  { name: "share", part: sharePart },
];

// Digest date in UTC dd/MM/yyyy, independent of the host timezone.
export function formatDigestDate(date: Date): string {
  return `${String(date.getUTCDate()).padStart(2, "0")}/${String(date.getUTCMonth() + 1).padStart(2, "0")}/${date.getUTCFullYear()}`;
}

function issueLink(issue: { id: string; identifier: string | null }): string {
  const base = process.env.PAPERCLIP_DASHBOARD_URL?.replace(/\/$/, "") ?? "";
  return `${base}/issues/${encodeURIComponent(issue.identifier ?? issue.id)}`;
}
function clipTitle(title: string): string {
  return title.length > TITLE_MAX_CHARS ? `${title.slice(0, TITLE_MAX_CHARS - 1)}…` : title;
}
function issueRef(issue: { id: string; identifier: string | null }): string {
  return issue.identifier ?? issue.id;
}

interface RawFiledRow { issue_id: string; identifier: string | null; title: string; total: number | string; }

export async function filedPart(db: Db, ctx: EvidenceDigestContext): Promise<string[]> {
  const rows = (await db.execute(sql`
    WITH filings AS (
      SELECT link.issue_id, link.created_at FROM ${issueEvidenceLinks} AS link
      WHERE link.company_id = ${ctx.companyId}::uuid AND link.source <> 'system'
      UNION ALL
      SELECT attachment.issue_id, attachment.created_at FROM ${issueAttachments} AS attachment
      WHERE attachment.company_id = ${ctx.companyId}::uuid AND attachment.source <> 'system'
    )
    SELECT i.id AS issue_id, i.identifier, i.title, count(*)::int AS total
    FROM filings f JOIN ${issues} AS i ON i.id = f.issue_id
    WHERE i.company_id = ${ctx.companyId}::uuid AND i.hidden_at IS NULL
      AND f.created_at >= ${ctx.windowStart.toISOString()}::timestamptz
      AND f.created_at <= ${ctx.windowEnd.toISOString()}::timestamptz
    GROUP BY i.id, i.identifier, i.title
    ORDER BY total DESC, i.identifier ASC NULLS LAST, i.id ASC
  `)) as unknown as Iterable<RawFiledRow>;

  const filed = Array.from(rows).map((row) => ({
    id: row.issue_id, identifier: row.identifier ?? null, title: row.title, count: Number(row.total ?? 0),
  }));
  if (filed.length === 0) return [];

  const total = filed.reduce((sum, row) => sum + row.count, 0);
  const lines = [`Bằng chứng đã nộp trong 24 giờ qua: ${total} mục`];
  for (const row of filed.slice(0, DIGEST_MAX_ISSUES)) {
    lines.push(`- ${issueRef(row)} ${clipTitle(row.title)} (${row.count}): ${issueLink(row)}`);
  }
  if (filed.length > DIGEST_MAX_ISSUES) lines.push(`và ${filed.length - DIGEST_MAX_ISSUES} Issue khác`);
  return lines;
}

// Open-status Issues with requirement rows still missing a required item;
// labels come from `listEvidenceRequirements`, the same count as the close check.
export async function blockedPart(db: Db, ctx: EvidenceDigestContext): Promise<string[]> {
  const candidates = await db
    .selectDistinct({ id: issues.id, identifier: issues.identifier, title: issues.title })
    .from(issues)
    .innerJoin(issueEvidenceRequirements, and(
      eq(issueEvidenceRequirements.issueId, issues.id),
      eq(issueEvidenceRequirements.companyId, ctx.companyId),
    ))
    .where(and(
      eq(issues.companyId, ctx.companyId),
      isNull(issues.hiddenAt),
      inArray(issues.status, [...BLOCKED_STATUSES]),
    ))
    .orderBy(asc(issues.identifier), asc(issues.id));
  if (candidates.length === 0) return [];

  const checked = await Promise.all(candidates.map(async (issue) => {
    const { items } = await listEvidenceRequirements(db, { companyId: ctx.companyId, issueId: issue.id });
    return { issue, labels: items.filter((item) => item.missing).map((item) => item.label) };
  }));
  const blocked = checked.filter((entry) => entry.labels.length > 0);
  if (blocked.length === 0) return [];

  const lines = ["Issue đang thiếu bằng chứng:"];
  for (const { issue, labels } of blocked.slice(0, DIGEST_MAX_ISSUES)) {
    lines.push(`- ${issueRef(issue)} ${clipTitle(issue.title)}: ${labels.join(", ")} ${issueLink(issue)}`);
  }
  if (blocked.length > DIGEST_MAX_ISSUES) lines.push(`và ${blocked.length - DIGEST_MAX_ISSUES} Issue khác`);
  return lines;
}

export async function sharePart(db: Db, ctx: EvidenceDigestContext): Promise<string[]> {
  const provenance = evidenceProvenanceService(db);
  const from = new Date(ctx.windowEnd.getTime() - DIGEST_SHARE_WINDOW_MS);
  const query = { companyId: ctx.companyId, from, to: ctx.windowEnd };
  const [companyRows, engineerRows, companyNameRows] = await Promise.all([
    provenance.getWedgeMetric({ ...query, groupBy: "company" }),
    provenance.getWedgeMetric({ ...query, groupBy: "engineer" }),
    db.select({ name: companies.name }).from(companies).where(eq(companies.id, ctx.companyId)),
  ]);

  const shareLine = (name: string, row: { botCount: number; sampleSize: number }) => {
    const line = `${name}: ${row.botCount}/${row.sampleSize} qua bot`;
    return row.sampleSize < EVIDENCE_WEDGE_MINIMUM_SAMPLE ? `${line} chưa đủ 15 mục` : line;
  };
  const engineerIds = engineerRows.map((row) => row.groupKey).filter((key): key is string => Boolean(key));
  const userRows = engineerIds.length === 0
    ? []
    : await db.select({ id: authUsers.id, name: authUsers.name }).from(authUsers).where(inArray(authUsers.id, engineerIds));
  const names = new Map(userRows.map((row) => [row.id, row.name]));

  const lines = ["Tỷ lệ nộp qua bot trong 7 ngày:"];
  const company = companyRows[0];
  if (company) lines.push(shareLine(companyNameRows[0]?.name ?? ctx.companyId, company));
  const engineers = engineerRows
    .filter((row) => Boolean(row.groupKey))
    .map((row) => ({ name: names.get(row.groupKey as string) ?? (row.groupKey as string), row }))
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const engineer of engineers) lines.push(shareLine(engineer.name, engineer.row));
  return lines;
}

export function evidenceDigestService(db: Db) {
  return {
    build: async (input: { companyId: string; windowEnd: Date }): Promise<{ text: string; parts: EvidenceDigestParts }> => {
      const ctx: EvidenceDigestContext = {
        companyId: input.companyId,
        windowEnd: input.windowEnd,
        windowStart: new Date(input.windowEnd.getTime() - DIGEST_WINDOW_MS),
      };
      const parts: EvidenceDigestParts = { filed: [], blocked: [], share: [] };
      for (const { name, part } of EVIDENCE_DIGEST_PARTS) parts[name] = await part(db, ctx);
      // An empty day still sends one line, so an absent digest is visible as a failure.
      if (parts.filed.length === 0) {
        return { text: renderWp0Message("digest_empty", { date: formatDigestDate(ctx.windowEnd) }), parts };
      }
      let lines = EVIDENCE_DIGEST_PARTS.flatMap(({ name }) => parts[name]);
      // Cut whole lines from the end; never inside a line or a link.
      while (lines.length > 1 && lines.join("\n").length > DIGEST_MAX_CHARS) lines = lines.slice(0, -1);
      return { text: lines.join("\n"), parts };
    },
  };
}
