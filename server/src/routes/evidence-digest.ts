import { Router } from "express";
import type { Db } from "@paperclipai/db";
import { badRequest } from "../errors.js";
import { evidenceDigestService } from "../services/evidence-digest.js";
import { assertBoard, assertCompanyAccess } from "./authz.js";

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
      const parsed = new Date(raw);
      if (Number.isNaN(parsed.getTime())) throw badRequest("invalid 'at' date");
      windowEnd = parsed;
    }
    const { text } = await evidenceDigestService(db).build({ companyId, windowEnd });
    res.json({ text });
  });
  return router;
}
