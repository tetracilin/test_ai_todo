import { z } from "zod";

/** Manual estimate range in minutes: 0 < low <= likely <= high. */
export const manualEstimateRangeSchema = z
  .object({
    humanLowMinutes: z.number().int().min(1),
    humanLikelyMinutes: z.number().int().min(1),
    humanHighMinutes: z.number().int().min(1),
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
    humanMinutes: z.number().int().min(0).max(60 * 24 * 365),
  })
  .strict();

export type ManualEstimateRange = z.infer<typeof manualEstimateRangeSchema>;
export type UpsertEffortActual = z.infer<typeof upsertEffortActualSchema>;
