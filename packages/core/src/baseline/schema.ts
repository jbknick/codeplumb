import { z } from "zod";

/** The ratchet file, relative to the repo root (spec section 14, "Ratchet baseline"). */
export const BASELINE_FILE = ".codeplumb/baseline.json";

const Key = z.string().regex(/^[0-9a-f]{16}$/);

export const BaselineSchema = z
  .object({
    version: z.literal(1),
    cycles: z.array(Key).max(50_000),
    duplicates: z.array(Key).max(50_000),
  })
  .strict();
export type Baseline = z.output<typeof BaselineSchema>;
