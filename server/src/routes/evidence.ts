import { Router } from "express";
import type { Db } from "@paperclipai/db";
import {
  evidenceProvenanceService,
  type EvidenceWedgeGroupBy,
  type EvidenceWedgeMetricInput,
} from "../services/evidence-provenance.js";
import {
  evidenceOverrideMetricService,
  type EvidenceOverrideMetricInput,
} from "../services/evidence-override-metric.js";
import { badRequest } from "../errors.js";
import { assertBoard, assertCompanyAccess } from "./authz.js";

const GROUP_BY_VALUES: readonly EvidenceWedgeGroupBy[] = ["company", "engineer", "work_package"];
const EXCLUDE_WINDOW_ERROR = "invalid 'exclude' window; expected <start>/<end> ISO dates";

function firstQueryValue(raw: unknown): unknown {
  return Array.isArray(raw) ? raw[0] : raw;
}

function parseOptionalDate(raw: unknown, name: "from" | "to"): Date | undefined {
  const value = firstQueryValue(raw);
  if (value == null || value === "") return undefined;
  if (typeof value !== "string") throw badRequest(`invalid '${name}' date`);
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw badRequest(`invalid '${name}' date`);
  return date;
}

/**
 * Parse one `exclude=<start>/<end>` query value. Both ends are inclusive, the
 * same contract as `from`/`to`, so a filing act stamped exactly at either edge
 * of a logged downtime window is left out of the measurement.
 */
function parseExcludeWindow(raw: unknown): { from: Date; to: Date } {
  if (typeof raw !== "string") throw badRequest(EXCLUDE_WINDOW_ERROR);
  const parts = raw.split("/");
  if (parts.length !== 2 || !parts[0] || !parts[1]) throw badRequest(EXCLUDE_WINDOW_ERROR);
  const from = new Date(parts[0]);
  const to = new Date(parts[1]);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) throw badRequest(EXCLUDE_WINDOW_ERROR);
  if (to.getTime() < from.getTime()) throw badRequest("'exclude' window end must not be before its start");
  return { from, to };
}

export function parseEvidenceWedgeMetricQuery(
  query: Record<string, unknown>,
  companyId: string,
): EvidenceWedgeMetricInput {
  const from = parseOptionalDate(query.from, "from");
  const to = parseOptionalDate(query.to, "to");
  if (from && to && to.getTime() < from.getTime()) throw badRequest("'to' must not be before 'from'");

  const groupByRaw = firstQueryValue(query.groupBy);
  let groupBy: EvidenceWedgeGroupBy = "company";
  if (groupByRaw != null && groupByRaw !== "") {
    if (typeof groupByRaw !== "string" || !GROUP_BY_VALUES.includes(groupByRaw as EvidenceWedgeGroupBy)) {
      throw badRequest("invalid 'groupBy' value: expected company, engineer or work_package");
    }
    groupBy = groupByRaw as EvidenceWedgeGroupBy;
  }

  const excludeRaw = query.exclude;
  const excludeValues = excludeRaw == null ? [] : Array.isArray(excludeRaw) ? excludeRaw : [excludeRaw];
  return { companyId, from, to, groupBy, exclude: excludeValues.map(parseExcludeWindow) };
}

export function parseEvidenceOverrideMetricQuery(
  query: Record<string, unknown>,
  companyId: string,
): EvidenceOverrideMetricInput {
  const from = parseOptionalDate(query.from, "from");
  const to = parseOptionalDate(query.to, "to");
  if (from && to && to.getTime() < from.getTime()) throw badRequest("'to' must not be before 'from'");
  return { companyId, from, to };
}

export function evidenceRoutes(db: Db) {
  const router = Router();
  const provenance = evidenceProvenanceService(db);
  const overrideMetric = evidenceOverrideMetricService(db);

  // PC-011 AC3 / WP-0 op AC9: one call answers the pilot band for a time range
  // with logged downtime windows left out, instead of the operator splitting
  // the window and adding segment counts by hand. Board-only: the numbers say
  // how much of a person's filing a bot did.
  router.get("/companies/:companyId/evidence/wedge-metric", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    assertBoard(req);
    const input = parseEvidenceWedgeMetricQuery(req.query as Record<string, unknown>, companyId);
    res.json(await provenance.getWedgeMetric(input));
  });

  // Slice 2 exit gate (SPEC.md "Release gates"): overrides on at most 1 in 5
  // closed Issues, read per evidence template. Board-only for the same reason
  // as the wedge metric, and the same from/to guards.
  router.get("/companies/:companyId/evidence/override-metric", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    assertBoard(req);
    const input = parseEvidenceOverrideMetricQuery(req.query as Record<string, unknown>, companyId);
    res.json(await overrideMetric.getOverrideMetric(input));
  });

  return router;
}
