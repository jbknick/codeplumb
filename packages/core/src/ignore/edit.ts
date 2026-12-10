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

export interface IgnoreProposal {
  glob: string;
  kind: IgnoreKind;
  reason: string;
}

export type IgnoreSubmitResult =
  | {
      ok: true;
      accepted: { glob: string; kind: IgnoreKind }[];
      rejected: { glob: string; reason: string }[];
      dropped: number;
      total: number;
    }
  | {
      ok: false;
      reason: string;
      rejected: { glob: string; reason: string }[];
      dropped?: number;
      total?: number;
    };

/**
 * Stores a host agent's proposal in `.codeplumb/ignore.json` as entries with source `agent` (spec section 5). Each
 * entry goes through the schema, `globRefusal` and the built-in-cover check; the ones that fail are listed in
 * `rejected` and the rest are applied together. The merged set (existing entries kept, same glob replaced) is checked
 * with `checkIgnoreSet`: a set that would drop over 60% of the indexable files writes nothing and is refused with the
 * counts, for the agent to show the user. An entry the user wrote is never replaced by an agent one.
 */
export function submitIgnores(
  root: string,
  config: CodePlumbConfig,
  proposals: readonly IgnoreProposal[],
): IgnoreSubmitResult {
  const { ignores, errors } = loadIgnores(root);
  if (errors[0]) return { ok: false, reason: errors[0], rejected: [] };
  const rejected: { glob: string; reason: string }[] = [];
  const fresh: IgnoreEntry[] = [];
  const keep = new Map(ignores.entries.map((e) => [e.glob, e]));
  for (const p of proposals) {
    const glob = String(p.glob).slice(0, 80);
    const parsed = IgnoresSchema.shape.entries.element.safeParse({ ...p, source: "agent" });
    if (!parsed.success) {
      rejected.push({ glob, reason: parsed.error.issues[0]?.message ?? "invalid entry" });
      continue;
    }
    const why = globRefusal(p.glob);
    if (why !== null) rejected.push({ glob, reason: why });
    else if (coveredByBuiltin(p.glob))
      rejected.push({ glob, reason: "a built-in exclude already covers this glob" });
    else if (keep.get(p.glob)?.source === "user")
      rejected.push({ glob, reason: "the user already has an entry for this glob" });
    else fresh.push(parsed.data);
  }
  for (const e of fresh) keep.set(e.glob, e);
  const entries = [...keep.values()];
  if (!IgnoresSchema.safeParse({ version: 1, entries }).success)
    return { ok: false, reason: "too many entries", rejected };
  const check = checkIgnoreSet(entries, indexableCandidates(root, config));
  if (!check.ok)
    return { ok: false, reason: check.reason, rejected, dropped: check.dropped, total: check.total };
  if (fresh.length > 0) writeIgnores(root, { version: 1, entries });
  return {
    ok: true,
    accepted: fresh.map((e) => ({ glob: e.glob, kind: e.kind })),
    rejected,
    dropped: check.dropped,
    total: check.total,
  };
}
