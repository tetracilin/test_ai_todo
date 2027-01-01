import { Router } from "express";
import type { Db } from "@paperclipai/db";
import { aiAccountsService, type AiAccountsViewer } from "../services/ai-accounts.js";
import { assertBoard, assertCompanyAccess } from "./authz.js";

type BoardRequest = Parameters<typeof assertBoard>[0];

function resolveViewer(req: BoardRequest, companyId: string): AiAccountsViewer {
  const actor = req.actor;
  const userId = actor.userId ?? null;
  if (actor.source === "local_implicit" || actor.isInstanceAdmin === true) {
    return { userId, isAdmin: true };
  }
  const membership = actor.memberships?.find((item) => item.companyId === companyId);
  const isAdmin =
    membership?.status === "active" && ["owner", "admin"].includes(String(membership.membershipRole));
  return { userId, isAdmin };
}

export function aiAccountsRoutes(db: Db) {
  const svc = aiAccountsService(db);
  const router = Router();

  router.get("/companies/:companyId/ai-accounts", async (req, res) => {
    assertBoard(req);
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    res.json(await svc.listAccounts(companyId, resolveViewer(req, companyId)));
  });

  return router;
}
