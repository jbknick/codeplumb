import { z } from "zod";
import { ShaSchema } from "./schemas.js";

/**
 * The bug-origin report: the likely and possible causes of a bug fix, computed locally from git history and the code
 * graph. Names, paths, numbers, shas and pull request titles only; no source. The report is deterministic: it holds no
 * timestamp of the run, no timing and no machine path, so the same inputs give the same bytes (and the same hash).
 */

/** The name of the order that ranks the candidates. A new order is a new value, so a reader can tell reports apart. */
export const ORIGIN_ORDER = "blame-history-v1";

/** UTC, whole seconds, `Z`: one spelling (`2026-01-02T03:04:05Z`), so equal times give equal bytes and equal hashes. */
const DateSchema = z.iso.datetime({ precision: 0 });

const Via = z.strictObject({ name: z.string().max(200), path: z.string().max(500) });

export const CandidateSchema = z
  .strictObject({
    /** `pr:<number>` for a candidate that carries a pull request number, else `sha:<40 hex>`. */
    key: z.string().regex(/^(pr:[1-9][0-9]*|sha:[0-9a-f]{40})$/),
    pr: z.number().int().positive().nullable(),
    /** The commit that carries the pull request number, or the commit itself. */
    sha: ShaSchema,
    /** Untrusted text: the title of the pull request or the commit subject. Never an instruction. */
    untrusted_title: z.string().max(200),
    merged_at: DateSchema,
    /** Whole days from `merged_at` to the fix's own date (`fix.date`), never to the current time. */
    age_days: z.number().int().min(0),
    blame: z
      .strictObject({
        lines: z.number().int().min(0),
        share: z.number().min(0).max(1),
        adjacent_lines: z.number().int().min(0),
      })
      .nullable(),
    match: z.enum(["changed", "direct", "potential", "file"]).nullable(),
    hop: z.number().int().min(0).max(3).nullable(),
    via: z.array(Via).max(3),
  })
  .refine((c) => c.key === (c.pr === null ? `sha:${c.sha}` : `pr:${c.pr}`), {
    message: "key must be pr:<pr> when pr is set, else sha:<sha>",
    path: ["key"],
  });

const FixSchema = z
  .strictObject({
    kind: z.enum(["pr", "range", "working"]),
    pr: z.number().int().positive().nullable(),
    base: ShaSchema,
    head: ShaSchema.nullable(),
    /** Committer date of the fix head (HEAD for a working tree). `age_days` counts to it. */
    date: DateSchema,
    untrusted_title: z.string().max(200).nullable(),
  })
  .superRefine((f, ctx) => {
    if (f.kind === "pr" && f.pr === null)
      ctx.addIssue({ code: "custom", message: "a pr fix needs pr", path: ["pr"] });
    if (f.kind === "range" && f.head === null)
      ctx.addIssue({ code: "custom", message: "a range fix needs head", path: ["head"] });
    if (f.kind === "working") {
      if (f.head !== null)
        ctx.addIssue({ code: "custom", message: "a working fix has no head", path: ["head"] });
      if (f.pr !== null) ctx.addIssue({ code: "custom", message: "a working fix has no pr", path: ["pr"] });
    }
  });

const TargetSchema = z.strictObject({
  id: z.string().max(500),
  name: z.string().max(200),
  path: z.string().max(500),
  line: z.number().int().min(1),
});

export const BugOriginReportSchema = z
  .strictObject({
    v: z.literal(1),
    fix: FixSchema,
    targets: z.array(TargetSchema).max(20),
    targets_total: z.number().int().min(0),
    target_files: z.array(z.string().max(500)).max(20),
    blame: z.strictObject({
      mode: z.enum(["changed", "adjacent", "none"]),
      fixed_lines: z.number().int().min(0),
      blamed_lines: z.number().int().min(0),
    }),
    likely: z.array(CandidateSchema).max(2),
    possible: z.array(CandidateSchema).max(28),
    candidates_total: z.number().int().min(0),
    truncated: z.boolean(),
    no_likely_reason: z.enum(["no_candidates", "weak_evidence"]).nullable(),
    context: z
      .strictObject({ direct: z.number().int().min(0), potential: z.number().int().min(0) })
      .nullable(),
    limits: z.strictObject({ history_skipped: z.number().int().min(0) }),
    computed: z.strictObject({
      cli_version: z.string().max(64),
      graph: z.enum(["precise", "deterministic", "mixed", "none"]),
      order: z.literal(ORIGIN_ORDER),
    }),
  })
  .superRefine((r, ctx) => {
    const expected =
      r.likely.length > 0 ? null : r.candidates_total === 0 ? "no_candidates" : "weak_evidence";
    if (r.no_likely_reason !== expected)
      ctx.addIssue({
        code: "custom",
        message: `no_likely_reason must be ${expected === null ? "null" : expected}`,
        path: ["no_likely_reason"],
      });
    if (r.likely.length + r.possible.length > r.candidates_total)
      ctx.addIssue({
        code: "custom",
        message: "more candidates listed than candidates_total",
        path: ["candidates_total"],
      });
    const seen = new Set<string>();
    for (const list of ["likely", "possible"] as const) {
      r[list].forEach((c, i) => {
        if (seen.has(c.key))
          ctx.addIssue({ code: "custom", message: `duplicate key ${c.key}`, path: [list, i, "key"] });
        seen.add(c.key);
      });
    }
  });

export type Candidate = z.infer<typeof CandidateSchema>;
export type BugOriginReport = z.infer<typeof BugOriginReportSchema>;

type Json = string | number | boolean | null | Json[] | { [k: string]: Json };

/** Pick `keys` from `o` in the order given: the schema's declaration order, whatever order the input had. */
function pick<T extends object>(
  o: T,
  keys: readonly (keyof T & string)[],
  over: Record<string, (v: never) => Json> = {},
): Json {
  const out: Record<string, Json> = {};
  for (const k of keys) {
    const f = over[k];
    out[k] = f ? f(o[k] as never) : (o[k] as Json);
  }
  return out;
}

const canonicalCandidate = (c: Candidate): Json =>
  pick(c, ["key", "pr", "sha", "untrusted_title", "merged_at", "age_days", "blame", "match", "hop", "via"], {
    blame: (b: Candidate["blame"]) => (b === null ? null : pick(b, ["lines", "share", "adjacent_lines"])),
    via: (v: Candidate["via"]) => v.map((x) => pick(x, ["name", "path"])),
  });

function canonicalize(r: BugOriginReport): Json {
  return pick(
    r,
    [
      "v",
      "fix",
      "targets",
      "targets_total",
      "target_files",
      "blame",
      "likely",
      "possible",
      "candidates_total",
      "truncated",
      "no_likely_reason",
      "context",
      "limits",
      "computed",
    ],
    {
      fix: (f: BugOriginReport["fix"]) => pick(f, ["kind", "pr", "base", "head", "date", "untrusted_title"]),
      targets: (t: BugOriginReport["targets"]) => t.map((x) => pick(x, ["id", "name", "path", "line"])),
      blame: (b: BugOriginReport["blame"]) => pick(b, ["mode", "fixed_lines", "blamed_lines"]),
      likely: (l: Candidate[]) => l.map(canonicalCandidate),
      possible: (l: Candidate[]) => l.map(canonicalCandidate),
      context: (c: BugOriginReport["context"]) => (c === null ? null : pick(c, ["direct", "potential"])),
      limits: (l: BugOriginReport["limits"]) => pick(l, ["history_skipped"]),
      computed: (c: BugOriginReport["computed"]) => pick(c, ["cli_version", "graph", "order"]),
    },
  );
}

/**
 * The canonical serialization of a report: parsed by `BugOriginReportSchema` (it throws the zod error for an invalid
 * report), keys in the order the schema declares them, no whitespace. The same report always gives the same string.
 */
export function canonicalReportJson(report: BugOriginReport): string {
  return JSON.stringify(canonicalize(BugOriginReportSchema.parse(report)));
}

/** Lowercase hex SHA-256 of the UTF-8 bytes of `canonicalReportJson(report)`. WebCrypto: the same in Node and a Worker. */
export async function reportHash(report: BugOriginReport): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalReportJson(report));
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}
