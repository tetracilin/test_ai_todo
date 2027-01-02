import { sql, type SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { activityLog, issueEvidenceRequirements, issues } from "@paperclipai/db";

// Slice 2 exit gate (SPEC.md "Release gates"): overrides on at most 1 in 5
// closed Issues, counted per evidence template from the activity the override
// contract already writes (`issue.evidence_override`).

export const EVIDENCE_OVERRIDE_LIMIT_RATIO = 5;

export interface EvidenceOverrideCounts {
  closedCount: number;
  overriddenCount: number;
  /** `overriddenCount * 5 <= closedCount` in whole numbers; null when nothing closed. */
  withinLimit: boolean | null;
}
export interface EvidenceOverrideMetricRow extends EvidenceOverrideCounts { templateKey: string; }
export interface EvidenceOverrideMetricResult { rows: EvidenceOverrideMetricRow[]; total: EvidenceOverrideCounts; }
export interface EvidenceOverrideMetricInput { companyId: string; from?: Date; to?: Date; }

export function overrideWithinLimit(overriddenCount: number, closedCount: number): boolean | null {
  if (closedCount === 0) return null;
  return overriddenCount * EVIDENCE_OVERRIDE_LIMIT_RATIO <= closedCount;
}

interface RawRow { template_key?: string; closed_count: number | string; overridden_count: number | string; }

function countsFrom(raw: RawRow | undefined): EvidenceOverrideCounts {
  const closedCount = Number(raw?.closed_count ?? 0);
  const overriddenCount = Number(raw?.overridden_count ?? 0);
  return { closedCount, overriddenCount, withinLimit: overrideWithinLimit(overriddenCount, closedCount) };
}

export function evidenceOverrideMetricService(db: Db) {
  async function getOverrideMetric(input: EvidenceOverrideMetricInput): Promise<EvidenceOverrideMetricResult> {
    const conditions: SQL[] = [
      sql`i.company_id = ${input.companyId}::uuid`,
      // A reopened Issue is no longer `done`, so an old completed_at cannot count it.
      sql`i.status = 'done'`,
      sql`i.completed_at is not null`,
    ];
    if (input.from) conditions.push(sql`i.completed_at >= ${input.from.toISOString()}::timestamptz`);
    if (input.to) conditions.push(sql`i.completed_at <= ${input.to.toISOString()}::timestamptz`);
    const filter = sql.join(conditions, sql` AND `);
    // Any override activity on the Issue counts, at start or at close; its own
    // timestamp is not bounded because a start override precedes completed_at.
    const overridden = sql`EXISTS (
      SELECT 1 FROM ${activityLog} AS a
      WHERE a.company_id = i.company_id AND a.entity_type = 'issue'
        AND a.entity_id = i.id::text AND a.action = 'issue.evidence_override'
    )`;
    const closedIssues = sql`
      SELECT DISTINCT i.id AS issue_id, r.template_key AS template_key, ${overridden} AS overridden
      FROM ${issues} AS i
      JOIN ${issueEvidenceRequirements} AS r ON r.issue_id = i.id AND r.company_id = i.company_id
      WHERE r.template_key IS NOT NULL AND ${filter}`;

    const rows = (await db.execute(sql`
      WITH closed AS (${closedIssues})
      SELECT template_key, count(*)::int AS closed_count,
             count(*) FILTER (WHERE overridden)::int AS overridden_count
      FROM closed GROUP BY template_key ORDER BY template_key
    `)) as unknown as Iterable<RawRow>;
    // The total counts each closed Issue once, even when it carries two templates.
    const totalRows = (await db.execute(sql`
      WITH closed AS (SELECT DISTINCT issue_id, overridden FROM (${closedIssues}) AS c)
      SELECT count(*)::int AS closed_count,
             count(*) FILTER (WHERE overridden)::int AS overridden_count
      FROM closed
    `)) as unknown as Iterable<RawRow>;
    return {
      rows: Array.from(rows).map((raw) => ({ templateKey: String(raw.template_key), ...countsFrom(raw) })),
      total: countsFrom(Array.from(totalRows)[0]),
    };
  }
  return { getOverrideMetric };
}
