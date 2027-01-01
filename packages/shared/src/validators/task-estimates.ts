import { z } from "zod";

/** Upper bound in minutes (one year) that keeps values inside 32-bit integer columns. */
export const MAX_TASK_EFFORT_MINUTES = 60 * 24 * 365;

/** Manual estimate range in minutes: 0 < low <= likely <= high. */
export const manualEstimateRangeSchema = z
  .object({
    humanLowMinutes: z.number().int().min(1).max(MAX_TASK_EFFORT_MINUTES),
    humanLikelyMinutes: z.number().int().min(1).max(MAX_TASK_EFFORT_MINUTES),
    humanHighMinutes: z.number().int().min(1).max(MAX_TASK_EFFORT_MINUTES),
  })
  .strict()
  .refine(
    (value) =>
      value.humanLowMinutes <= value.humanLikelyMinutes &&
      value.humanLikelyMinutes <= value.humanHighMinutes,
    { message: "humanLowMinutes must be <= humanLikelyMinutes <= humanHighMinutes" },
  );

/** Actual human effort in minutes for one task. */
export const upsertEffortActualSchema = z
  .object({
    humanMinutes: z.number().int().min(0).max(MAX_TASK_EFFORT_MINUTES),
  })
  .strict();

export type ManualEstimateRange = z.infer<typeof manualEstimateRangeSchema>;
export type UpsertEffortActual = z.infer<typeof upsertEffortActualSchema>;

/** Inputs the estimator may use; a switched-off input is absent from the provider input. */
export const ESTIMATOR_INPUT_KEYS = ["who", "experience", "description", "clarity", "pastRuns"] as const;
export type EstimatorInputKey = (typeof ESTIMATOR_INPUT_KEYS)[number];
/** One man-day is 8 hours of human work (480 minutes). */
export const DEFAULT_ESTIMATOR_MINUTES_PER_MAN_DAY = 480;
export const DEFAULT_ESTIMATOR_ALLOWED_INPUTS: Record<EstimatorInputKey, boolean> = { who: true, experience: true, description: true, clarity: true, pastRuns: true };
const estimatorAllowedInputsSchema = z.object({ who: z.boolean(), experience: z.boolean(), description: z.boolean(), clarity: z.boolean(), pastRuns: z.boolean() }).partial().strict();
/** Per-company estimator settings (off by default) and an optional experience level (1-4; null clears it). */
export const estimatorSettingsSchema = z.object({ enabled: z.boolean(), provider: z.enum(["history", "model"]).optional(), minutesPerManDay: z.number().int().min(1).max(1440), allowedInputs: estimatorAllowedInputsSchema.optional() }).strict();
const optionalMinutes = z.number().int().min(0).max(MAX_TASK_EFFORT_MINUTES);
/** Result the built-in estimator agent writes for one generation request. */
export const modelEstimateResultSchema = z.object({
  generationIssueId: z.string().uuid(),
  humanLowMinutes: z.number().int().min(1).max(MAX_TASK_EFFORT_MINUTES),
  humanLikelyMinutes: z.number().int().min(1).max(MAX_TASK_EFFORT_MINUTES),
  humanHighMinutes: z.number().int().min(1).max(MAX_TASK_EFFORT_MINUTES),
  agentLowMinutes: optionalMinutes.nullable().optional(),
  agentHighMinutes: optionalMinutes.nullable().optional(),
  clarity: z.number().int().min(1).max(5).nullable().optional(),
  confidence: z.enum(["low", "medium"]).nullable().optional(),
  reasons: z.array(z.string().trim().min(1).max(300)).max(3).optional(),
}).strict().refine(
  (v) => v.humanLowMinutes <= v.humanLikelyMinutes && v.humanLikelyMinutes <= v.humanHighMinutes,
  { message: "humanLowMinutes must be <= humanLikelyMinutes <= humanHighMinutes" },
).refine(
  (v) => v.agentLowMinutes == null || v.agentHighMinutes == null || v.agentLowMinutes <= v.agentHighMinutes,
  { message: "agentLowMinutes must be <= agentHighMinutes" },
);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const estimatorExperienceSchema = z.object({ subjectType: z.enum(["user", "agent"]), subjectId: z.string().trim().min(1).max(255), level: z.number().int().min(1).max(4).nullable() }).strict()
  .refine((value) => value.subjectType !== "agent" || UUID_RE.test(value.subjectId), { message: "Agent subjectId must be a UUID", path: ["subjectId"] });
