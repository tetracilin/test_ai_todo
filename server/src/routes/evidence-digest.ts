import { Router } from "express";
import type { Db } from "@paperclipai/db";
import { badRequest } from "../errors.js";
import { evidenceDigestService } from "../services/evidence-digest.js";
import { assertBoard, assertCompanyAccess } from "./authz.js";

const ISO_DATE_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|[+-](\d{2}):(\d{2}))?)?$/;

/** Strict ISO date or datetime: rejects impossible calendar days such as 2027-02-30. */
function parseAt(raw: string): Date | null {
  const m = ISO_DATE_RE.exec(raw);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = m[4] === undefined ? 0 : Number(m[4]);
  const minute = m[5] === undefined ? 0 : Number(m[5]);
  const second = m[6] === undefined ? 0 : Number(m[6]);
  const offsetHour = m[7] === undefined ? 0 : Number(m[7]);
  const offsetMinute = m[8] === undefined ? 0 : Number(m[8]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  if (offsetHour > 23 || offsetMinute > 59) return null;
  const calendar = new Date(Date.UTC(year, month - 1, day));
  if (
    calendar.getUTCFullYear() !== year ||
    calendar.getUTCMonth() !== month - 1 ||
    calendar.getUTCDate() !== day
  ) {
    return null;
  }
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * WP-0 verb 3 preview: render the daily digest text without sending anything.
 * Board members of the company only; agents and other companies get 403.
 */
export function evidenceDigestRoutes(db: Db) {
  const router = Router();
  router.get("/companies/:companyId/evidence/digest-preview", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    assertBoard(req);
    const raw = Array.isArray(req.query.at) ? req.query.at[0] : req.query.at;
    // No `at` means now: preview the digest that would be built today.
    let windowEnd = new Date();
    if (raw !== undefined && raw !== "") {
      if (typeof raw !== "string") throw badRequest("invalid 'at' date");
      const parsed = parseAt(raw);
      if (!parsed) throw badRequest("invalid 'at' date");
      windowEnd = parsed;
    }
    const { text } = await evidenceDigestService(db).build({ companyId, windowEnd });
    res.json({ text });
  });
  return router;
}
