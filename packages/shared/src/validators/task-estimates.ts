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
