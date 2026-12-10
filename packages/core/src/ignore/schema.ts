import { z } from "zod";

/** `.codeplumb/ignore.json` v1 (spec section 5, "Ignore file"): the committed, reviewable list of globs that are not indexed. */
export const IGNORE_FILE = ".codeplumb/ignore.json";
export const IGNORE_MAX_ENTRIES = 500;
export const IGNORE_MAX_GLOB = 300;
export const IGNORE_MAX_REASON = 300;
/** A set whose application would drop more than this share of the indexable files is refused. */
export const IGNORE_MAX_DROP = 0.6;

export const IGNORE_KINDS = ["build", "deps", "vendored", "generated", "fixture-data"] as const;
export const IgnoreKindSchema = z.enum(IGNORE_KINDS);
export type IgnoreKind = z.infer<typeof IgnoreKindSchema>;

export const IgnoreEntrySchema = z
  .object({
    glob: z.string().min(1).max(IGNORE_MAX_GLOB),
    kind: IgnoreKindSchema,
    reason: z.string().max(IGNORE_MAX_REASON),
    source: z.enum(["agent", "user"]),
  })
  .strict();

export const IgnoresSchema = z
  .object({
    version: z.literal(1),
    entries: z.array(IgnoreEntrySchema).max(IGNORE_MAX_ENTRIES),
  })
  .strict();

export type IgnoreEntry = z.infer<typeof IgnoreEntrySchema>;
export type Ignores = z.infer<typeof IgnoresSchema>;

export function emptyIgnores(): Ignores {
  return { version: 1, entries: [] };
}
