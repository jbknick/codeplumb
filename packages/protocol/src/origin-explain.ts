import { z } from "zod";
import { type BugOriginReport, reportHash } from "./origin.js";

/**
 * The explanation of a bug-origin report: wording only. It carries no rank, section, share or order field, so it cannot
 * move or add a candidate; `checkExplanation` refuses one that does not belong to exactly this report or that carries a
 * link, or a pull request number or commit hash the report does not hold. Every string and array is bounded.
 */

/** Characters allowed across `summary`, every `why`, every `next_step` and every caveat. */
export const EXPLANATION_MAX_TEXT = 2000;
/** Entries for possible causes are optional, and at most this many. */
export const EXPLANATION_MAX_POSSIBLE_ENTRIES = 7;

const Entry = z.strictObject({
  key: z.string().max(64),
  why: z.string().max(300),
  next_step: z.string().max(200),
});

export const BugOriginExplanationSchema = z.strictObject({
  v: z.literal(1),
  /** `reportHash` of the report this explains. */
  report_hash: z.string().regex(/^[0-9a-f]{64}$/, "must be 64 lowercase hex digits"),
  model: z.string().min(1).max(64),
  summary: z.string().max(400),
  entries: z.array(Entry).max(9),
  caveats: z.array(z.string().max(200)).max(3),
});

export type BugOriginExplanation = z.infer<typeof BugOriginExplanationSchema>;

export type ExplanationErrorCode =
  | "hash_mismatch"
  | "unknown_key"
  | "duplicate_key"
  | "likely_missing"
  | "likely_order"
  | "possible_order"
  | "foreign_reference"
  | "link"
  | "too_long";

export type ExplanationError = { code: ExplanationErrorCode; path: string; message: string };

export type ExplanationCheck =
  | { ok: true; explanation: BugOriginExplanation }
  | { ok: false; errors: ExplanationError[] };

/** `entries[1].why`: the path of a zod issue in one spelling. */
function pathText(path: readonly PropertyKey[]): string {
  let out = "";
  for (const p of path) out += typeof p === "number" ? `[${p}]` : out === "" ? String(p) : `.${String(p)}`;
  return out;
}

function schemaErrors(error: z.ZodError): ExplanationError[] {
  const out: ExplanationError[] = [];
  for (const issue of error.issues) {
    const path = pathText(issue.path);
    if (issue.code === "unrecognized_keys") {
      for (const k of issue.keys)
        out.push({
          code: "unknown_key",
          path: path === "" ? k : `${path}.${k}`,
          message: `unknown field ${k}`,
        });
    } else if (issue.code === "too_big") {
      out.push({
        code: "too_long",
        path,
        message: `must have at most ${String(issue.maximum)} ${issue.origin === "array" ? "items" : "characters"}`,
      });
    } else {
      // A wrong type, a missing field or a malformed hash: the closest code for where it is.
      const code = path === "report_hash" ? "hash_mismatch" : "unknown_key";
      out.push({ code, path: path === "" ? "$" : path, message: issue.message });
    }
  }
  return out;
}

/** NFKC (full-width `＃` and digits become `#` and `0-9`), then every format character (zero-width, bidi) removed. */
const normalize = (s: string): string => s.normalize("NFKC").replace(/\p{Cf}/gu, "");

const HEX_RUN = /[0-9a-fA-F]+/g;
const PR_REF = /#(\p{Nd}+)/gu;
const LINK = ["://", "www.", "](", "<http", "mailto:"];

interface Known {
  prs: Set<string>;
  shas: string[];
}

function known(report: BugOriginReport): Known {
  const prs = new Set<string>();
  const shas: string[] = [];
  if (report.fix.pr !== null) prs.add(String(report.fix.pr));
  shas.push(report.fix.base);
  if (report.fix.head !== null) shas.push(report.fix.head);
  for (const c of [...report.likely, ...report.possible]) {
    if (c.pr !== null) prs.add(String(c.pr));
    shas.push(c.sha);
  }
  return { prs, shas };
}

/** A reference in `raw` that is not the report's own, or `null`. */
function foreignReference(raw: string, k: Known): string | null {
  const text = normalize(raw);
  for (const m of text.matchAll(PR_REF)) {
    const digits = m[1] as string;
    const n = digits.replace(/^0+(?=.)/, "");
    if (!/^[0-9]+$/.test(digits) || !k.prs.has(n)) return `#${digits}`;
  }
  for (const m of text.matchAll(HEX_RUN)) {
    const run = m[0].toLowerCase();
    if (run.length < 7) continue;
    if (!k.shas.some((s) => s.startsWith(run))) return m[0];
  }
  return null;
}

const hasLink = (raw: string): boolean => {
  const text = normalize(raw).toLowerCase();
  return LINK.some((l) => text.includes(l));
};

/** Every text field of an explanation that passed the schema, with its path. */
function textFields(e: BugOriginExplanation): { path: string; text: string }[] {
  return [
    { path: "summary", text: e.summary },
    ...e.entries.flatMap((x, i) => [
      { path: `entries[${i}].why`, text: x.why },
      { path: `entries[${i}].next_step`, text: x.next_step },
    ]),
    ...e.caveats.map((text, i) => ({ path: `caveats[${i}]`, text })),
  ];
}

/**
 * Checks `explanation` against `report` and collects every problem. It never edits the explanation and never throws.
 * A value that does not fit the schema gives the schema's errors alone; otherwise all of these are checked:
 * the hash, entry keys (unknown, repeated), the likely keys (all present, first, in report order), the possible keys
 * (at most 7, after the likely ones, in report order), any `#<number>` or run of 7 or more hex digits that is not the
 * fix's or a candidate's (text is normalized with NFKC and its format characters removed first), any link, and a total
 * of more than 2000 characters. An ordinary word of 7 or more letters from `a` to `f` reads as a hash and is refused.
 */
export async function checkExplanation(
  report: BugOriginReport,
  explanation: unknown,
): Promise<ExplanationCheck> {
  try {
    const parsed = BugOriginExplanationSchema.safeParse(explanation);
    if (!parsed.success) return { ok: false, errors: schemaErrors(parsed.error) };
    const e = parsed.data;
    const errors: ExplanationError[] = [];

    if (e.report_hash !== (await reportHash(report)))
      errors.push({
        code: "hash_mismatch",
        path: "report_hash",
        message: "the explanation is for another report",
      });

    const likely = report.likely.map((c) => c.key);
    const possible = report.possible.map((c) => c.key);
    const position = new Map<string, number>([...likely, ...possible].map((k, i) => [k, i]));
    const seen = new Set<string>();
    const kept: { key: string; index: number }[] = [];
    e.entries.forEach((x, i) => {
      if (!position.has(x.key)) {
        errors.push({
          code: "unknown_key",
          path: `entries[${i}].key`,
          message: `${x.key} is not in the report`,
        });
      } else if (seen.has(x.key)) {
        errors.push({ code: "duplicate_key", path: `entries[${i}].key`, message: `${x.key} appears twice` });
      } else {
        seen.add(x.key);
        kept.push({ key: x.key, index: i });
      }
    });

    for (const key of likely)
      if (!seen.has(key))
        errors.push({
          code: "likely_missing",
          path: "entries",
          message: `no entry for the likely cause ${key}`,
        });

    const inLikely = kept.filter((x) => likely.includes(x.key));
    const inPossible = kept.filter((x) => possible.includes(x.key));
    const likelyOrder = (a: string, b: string) => (position.get(a) as number) - (position.get(b) as number);
    const likelyFirst = kept.slice(0, inLikely.length).every((x) => likely.includes(x.key));
    const likelySorted = inLikely.every(
      (x, i) => i === 0 || likelyOrder((inLikely[i - 1] as typeof x).key, x.key) < 0,
    );
    if (!likelyFirst || !likelySorted)
      errors.push({
        code: "likely_order",
        path: "entries",
        message: "entries for the likely causes must come first, in the report's order",
      });
    if (!inPossible.every((x, i) => i === 0 || likelyOrder((inPossible[i - 1] as typeof x).key, x.key) < 0))
      errors.push({
        code: "possible_order",
        path: "entries",
        message: "entries for the possible causes must follow the report's order",
      });
    if (inPossible.length > EXPLANATION_MAX_POSSIBLE_ENTRIES)
      errors.push({
        code: "too_long",
        path: "entries",
        message: `at most ${EXPLANATION_MAX_POSSIBLE_ENTRIES} entries for possible causes`,
      });

    const k = known(report);
    const fields = textFields(e);
    for (const f of fields) {
      const bad = foreignReference(f.text, k);
      if (bad !== null)
        errors.push({
          code: "foreign_reference",
          path: f.path,
          message: `${bad} is not a cause or the fix of this report`,
        });
      if (hasLink(f.text)) errors.push({ code: "link", path: f.path, message: "a link is not allowed" });
    }
    const total = fields.reduce((n, f) => n + f.text.length, 0);
    if (total > EXPLANATION_MAX_TEXT)
      errors.push({
        code: "too_long",
        path: "$",
        message: `the text fields hold ${total} characters; at most ${EXPLANATION_MAX_TEXT}`,
      });

    return errors.length === 0
      ? { ok: true, explanation: explanation as BugOriginExplanation }
      : { ok: false, errors };
  } catch {
    return {
      ok: false,
      errors: [
        { code: "hash_mismatch", path: "$", message: "the report or the explanation could not be checked" },
      ],
    };
  }
}
