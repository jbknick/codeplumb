import { z } from "zod";

export const WAIVERS_FILE = ".codeplumb/waivers.json";
export const WAIVER_MAX_DAYS = 90;
export const WAIVER_REASON_MAX = 200;
export const WAIVABLE_CHECKS = ["boundary", "cycle", "duplicate", "suppression", "unchecked"] as const;

/** True for `YYYY-MM-DD` that is a real calendar date. */
export function isCalendarDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

// No control characters (which includes line breaks) and no Unicode line or paragraph separators.
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
const BAD_REASON_CHAR = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

export const WaiverSchema = z
  .object({
    key: z.string().regex(/^[0-9a-f]{16}$/),
    check: z.enum(WAIVABLE_CHECKS),
    reason: z
      .string()
      .min(1)
      .max(WAIVER_REASON_MAX)
      .refine((s) => !BAD_REASON_CHAR.test(s), "reason must be one line without control characters"),
    expires: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .refine(isCalendarDate, "expires must be a real calendar date"),
  })
  .strict();

export const WaiversSchema = z
  .object({ version: z.literal(1), waivers: z.array(WaiverSchema).max(500) })
  .strict();

export type Waiver = z.infer<typeof WaiverSchema>;
export type WaiversFile = z.infer<typeof WaiversSchema>;
