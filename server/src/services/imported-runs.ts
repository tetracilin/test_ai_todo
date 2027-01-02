import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@paperclipai/db";
import { agents, heartbeatRunEvents, heartbeatRuns, issues } from "@paperclipai/db";
import { redactDiagnosticText, redactHomePathUserSegments } from "@paperclipai/adapter-utils";
import { badRequest, notFound } from "../errors.js";
import { getRunLogStore } from "./run-log-store.js";

export const MAX_TOOL_RESULT_BYTES = 256 * 1024;
export const FACTORY_IMPORT_ADAPTER_TYPE = "factory_import";

const REDACTED = "***REDACTED***";
const PRIVATE_KEY_BLOCK_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g;

const entrySchema = z.object({ kind: z.string().min(1), ts: z.string().min(1) }).passthrough();

const usageSchema = z.object({
  inputTokens: z.number().nonnegative().default(0),
  outputTokens: z.number().nonnegative().default(0),
  cachedTokens: z.number().nonnegative().default(0),
  costUsd: z.number().nonnegative().default(0),
});

export const importedRunSchema = z.object({
  externalId: z.string().trim().min(1).max(256),
  source: z.string().trim().min(1).max(128),
  startedAt: z.string().datetime({ offset: true }),
  endedAt: z.string().datetime({ offset: true }),
  status: z.enum(["succeeded", "failed", "cancelled", "timed_out"]),
  model: z.string().trim().min(1).max(256),
  provider: z.string().trim().min(1).max(128),
  usage: usageSchema,
  issueRef: z.union([z.string(), z.number()]).optional().nullable(),
  prRef: z.union([z.string(), z.number()]).optional().nullable(),
  branch: z.string().max(512).optional().nullable(),
  entries: z.array(entrySchema).max(100_000),
});
export type ImportedRunInput = z.infer<typeof importedRunSchema>;

/** Redacts secret-shaped text and home-directory user names in one string. */
export function scrubImportedText(text: string): string {
  return redactHomePathUserSegments(redactDiagnosticText(text.replace(PRIVATE_KEY_BLOCK_RE, REDACTED)));
}

const SECRET_KEY_RE = /pass(word|wd)?|secret|token|authorization|api[-_]?key|private[-_]?key|credential|cookie/i;

export function scrubImportedValue<T>(value: T): T {
  if (typeof value === "string") return scrubImportedText(value) as T;
  if (Array.isArray(value)) return value.map((item) => scrubImportedValue(item)) as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      // Values under secret-looking field names are redacted whole, even when
      // the value itself has no recognisable secret shape.
      out[key] =
        SECRET_KEY_RE.test(key) && typeof item === "string" && item !== ""
          ? REDACTED
          : scrubImportedValue(item);
    }
    return out as T;
  }
  return value;
}

/**
 * Truncates an over-long `tool_result.content` to 256 kB. The entry keeps its
 * original size in `originalBytes` and the content says so, so the run detail
 * shows the full size.
 */
export function truncateToolResult<T extends { kind: string; content?: unknown }>(entry: T): T {
  if (entry.kind !== "tool_result" || typeof entry.content !== "string") return entry;
  const originalBytes = Buffer.byteLength(entry.content, "utf8");
  if (originalBytes <= MAX_TOOL_RESULT_BYTES) return entry;
  const kept = Buffer.from(entry.content, "utf8").subarray(0, MAX_TOOL_RESULT_BYTES).toString("utf8").replace(/\uFFFD+$/, "");
  return {
    ...entry,
    content: `${kept}\n[truncated: showing ${MAX_TOOL_RESULT_BYTES} of ${originalBytes} bytes]`,
    originalBytes,
  };
}

export function prepareImportedEntries(entries: Array<Record<string, unknown> & { kind: string }>) {
  return entries.map((entry) => scrubImportedValue(truncateToolResult(entry)));
}

export function importedRunService(db: Db) {
  async function findIssueId(tx: Pick<Db, "select">, companyId: string, issueRef: string | number | null | undefined) {
    if (issueRef === null || issueRef === undefined) return null;
    const text = String(issueRef).trim().replace(/^#/, "");
    if (!text) return null;
    const number = /^\d+$/.test(text) ? Number(text) : null;
    const rows = await tx
      .select({ id: issues.id })
      .from(issues)
      .where(
        and(
          eq(issues.companyId, companyId),
          number !== null ? eq(issues.issueNumber, number) : eq(issues.identifier, text.toUpperCase()),
        ),
      )
      .limit(1);
    return rows[0]?.id ?? null;
  }

  return {
    /** Creates a run from a finished external run, or returns the existing one for the same `externalId`. */
    importRun: async (agentId: string, rawInput: unknown) => {
      const parsed = importedRunSchema.safeParse(rawInput);
      if (!parsed.success) throw badRequest("Invalid imported run", parsed.error.flatten());
      const input = scrubImportedValue(parsed.data);

      const agent = await db.select().from(agents).where(eq(agents.id, agentId)).then((rows) => rows[0] ?? null);
      if (!agent) throw notFound("Agent not found");
      if (agent.adapterType !== FACTORY_IMPORT_ADAPTER_TYPE) {
        throw badRequest("Only a factory_import agent accepts imported runs");
      }

      const find = async (tx: Pick<Db, "select">) =>
        tx
          .select()
          .from(heartbeatRuns)
          .where(and(eq(heartbeatRuns.agentId, agent.id), eq(heartbeatRuns.externalRunId, input.externalId)))
          .limit(1)
          .then((rows) => rows[0] ?? null);

      return db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`imported-run:${agent.id}:${input.externalId}`}))`);
        const existing = await find(tx);
        if (existing) return { created: false, run: existing };

        const issueId = await findIssueId(tx, agent.companyId, input.issueRef);
        const entries = prepareImportedEntries(input.entries as Array<Record<string, unknown> & { kind: string }>);
        const startedAt = new Date(input.startedAt);
        const finishedAt = new Date(input.endedAt);

        const [inserted] = await tx
          .insert(heartbeatRuns)
          .values({
            companyId: agent.companyId,
            agentId: agent.id,
            invocationSource: "import",
            triggerDetail: input.source,
            status: input.status,
            startedAt,
            finishedAt,
            externalRunId: input.externalId,
            exitCode: input.status === "succeeded" ? 0 : 1,
            usageJson: {
              inputTokens: input.usage.inputTokens,
              outputTokens: input.usage.outputTokens,
              cachedInputTokens: input.usage.cachedTokens,
              costUsd: input.usage.costUsd,
              model: input.model,
              provider: input.provider,
              billingType: "metered_api",
            },
            resultJson: {
              source: input.source,
              ...(input.prRef != null ? { prRef: String(input.prRef) } : {}),
              ...(input.branch ? { branch: input.branch } : {}),
            },
            contextSnapshot: { source: "import", ...(issueId ? { issueId } : {}) },
          })
          .returning();

        const store = getRunLogStore();
        const handle = await store.begin({ companyId: agent.companyId, agentId: agent.id, runId: inserted.id });
        for (const entry of entries) {
          await store.append(handle, {
            stream: "stdout",
            chunk: `${JSON.stringify(entry)}\n`,
            ts: typeof entry.ts === "string" ? entry.ts : startedAt.toISOString(),
          });
        }
        const summary = await store.finalize(handle);

        await tx.insert(heartbeatRunEvents).values({
          companyId: agent.companyId,
          runId: inserted.id,
          agentId: agent.id,
          seq: 1,
          eventType: "lifecycle",
          stream: "system",
          level: "info",
          message: `run imported from ${input.source}`,
          payload: { externalId: input.externalId, entries: entries.length },
        });

        const [run] = await tx
          .update(heartbeatRuns)
          .set({
            logStore: handle.store,
            logRef: handle.logRef,
            logBytes: summary.bytes,
            logSha256: summary.sha256 ?? null,
            logCompressed: summary.compressed,
            updatedAt: new Date(),
          })
          .where(eq(heartbeatRuns.id, inserted.id))
          .returning();
        return { created: true, run };
      });
    },
  };
}
