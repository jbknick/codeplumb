import type { CodePlumbConfig } from "../config/index.js";
import { indexableCandidates } from "../discover/index.js";
import { loadIgnores, writeIgnores } from "./load.js";
import { type IgnoreEntry, type IgnoreKind, IgnoresSchema } from "./schema.js";
import { checkIgnoreSet, coveredByBuiltin, globRefusal } from "./validate.js";

export type EditResult =
  | { ok: true; entries: number; dropped: number; total: number }
  | { ok: false; reason: string; dropped?: number; total?: number };

/**
 * Adds (or replaces, by glob) one entry in `.codeplumb/ignore.json`. A refusal (bad glob, a read error in the file, a
 * set that would drop over 60% of the indexable files) is returned with counts and nothing is written.
 */
export function addIgnore(root: string, config: CodePlumbConfig, entry: IgnoreEntry): EditResult {
  const parsed = IgnoresSchema.shape.entries.element.safeParse(entry);
  if (!parsed.success) return { ok: false, reason: parsed.error.issues[0]?.message ?? "invalid entry" };
  const why = globRefusal(entry.glob);
  if (why !== null) return { ok: false, reason: why };
  if (coveredByBuiltin(entry.glob))
    return { ok: false, reason: "a built-in exclude already covers this glob" };
  const { ignores, errors } = loadIgnores(root);
  if (errors[0]) return { ok: false, reason: errors[0] };
  const entries = [...ignores.entries.filter((e) => e.glob !== entry.glob), parsed.data];
  const next = { version: 1 as const, entries };
  if (!IgnoresSchema.safeParse(next).success) return { ok: false, reason: "too many entries" };
  const check = checkIgnoreSet(entries, indexableCandidates(root, config));
  if (!check.ok) return { ok: false, reason: check.reason, dropped: check.dropped, total: check.total };
  writeIgnores(root, next);
  return { ok: true, entries: entries.length, dropped: check.dropped, total: check.total };
}

/** Removes the entry with this glob. Returns false when there is none. */
export function removeIgnore(root: string, glob: string): boolean {
  const { ignores, errors } = loadIgnores(root);
  if (errors[0]) throw new Error(errors[0]);
  const entries = ignores.entries.filter((e) => e.glob !== glob);
  if (entries.length === ignores.entries.length) return false;
  writeIgnores(root, { version: 1, entries });
  return true;
}

export function isIgnoreKind(k: string): k is IgnoreKind {
  return IgnoresSchema.shape.entries.element.shape.kind.safeParse(k).success;
}
