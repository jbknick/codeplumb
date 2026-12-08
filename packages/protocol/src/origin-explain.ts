import { z } from "zod";
import { type BugOriginReport, BugOriginReportSchema, reportHash } from "./origin.js";

/**
 * The explanation of a bug-origin report: wording only. It carries no rank, section, share or order field, so it cannot
 * move or add a candidate; `checkExplanation` refuses one that does not belong to exactly this report. Its text fields
 * are checked against an allow-list (see `ALLOWED_PUNCTUATION` and `checkExplanation`), not a list of bad patterns.
 * Every string and array is bounded.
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
  /** A model name: letters, digits and `. _ : -`, never a link or an invisible character. */
  model: z
    .string()
    .max(64)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/, "must be a plain model name"),
  summary: z.string().max(400),
  entries: z.array(Entry).max(9),
  caveats: z.array(z.string().max(200)).max(3),
});

export type BugOriginExplanation = z.infer<typeof BugOriginExplanationSchema>;

/** The only non-letter, non-digit characters a text field may hold besides a space and a newline. */
export const ALLOWED_PUNCTUATION = ".,;:!?'\"()-_/#%+=*`$[]";

/** The last part of a dotted word that makes it read as a host name (`evil.com`). A report's own names are exempt. */
export const HOST_SUFFIXES: readonly string[] = [
  ...[
    "com",
    "net",
    "org",
    "io",
    "dev",
    "app",
    "co",
    "ai",
    "xyz",
    "info",
    "biz",
    "me",
    "sh",
    "to",
    "ly",
    "gg",
    "cc",
    "tv",
  ],
  ...[
    "us",
    "uk",
    "de",
    "fr",
    "ru",
    "cn",
    "jp",
    "in",
    "br",
    "au",
    "ca",
    "eu",
    "nl",
    "es",
    "it",
    "ch",
    "se",
    "no",
    "pl",
  ],
  ...[
    "site",
    "online",
    "top",
    "shop",
    "link",
    "click",
    "page",
    "cloud",
    "tech",
    "zip",
    "mov",
    "tk",
    "local",
    "onion",
  ],
];

/** A scheme that is refused even when no `/` follows it (`javascript:alert(1)`). Any scheme followed by `/` is refused too. */
export const BLOCKED_SCHEMES: readonly string[] = [
  "javascript",
  "data",
  "vbscript",
  "mailto",
  "file",
  "blob",
  "about",
  "tel",
  "sms",
];

export type ExplanationErrorCode =
  | "invalid_report"
  | "invalid_shape"
  | "hash_mismatch"
  | "unknown_key"
  | "duplicate_key"
  | "likely_missing"
  | "likely_order"
  | "possible_order"
  | "forbidden_character"
  | "mixed_script"
  | "foreign_reference"
  | "link_or_address"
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
      out.push({ code: "invalid_shape", path: path === "" ? "$" : path, message: issue.message });
    }
  }
  return out;
}

interface Known {
  prs: Set<string>;
  shas: string[];
  /** Paths (and their base names) and symbol names of the report: the only dotted words a text may use. */
  names: Set<string>;
}

function known(report: BugOriginReport): Known {
  const prs = new Set<string>();
  const shas: string[] = [report.fix.base];
  const names = new Set<string>();
  const addPath = (p: string) => {
    names.add(p);
    names.add(p.slice(p.lastIndexOf("/") + 1));
  };
  if (report.fix.pr !== null) prs.add(String(report.fix.pr));
  if (report.fix.head !== null) shas.push(report.fix.head);
  for (const t of report.targets) {
    addPath(t.path);
    names.add(t.name);
  }
  for (const f of report.target_files) addPath(f);
  for (const c of [...report.likely, ...report.possible]) {
    if (c.pr !== null) prs.add(String(c.pr));
    shas.push(c.sha);
    for (const v of c.via) {
      addPath(v.path);
      names.add(v.name);
    }
  }
  return { prs, shas, names };
}

const DEFAULT_IGNORABLE = /^\p{Default_Ignorable_Code_Point}$/u;
const LETTER = /^\p{L}$/u;
const DIGIT = /^\p{Nd}$/u;
const MARK = /^\p{M}$/u;
/** Most combining marks in a row. */
const MAX_MARKS = 3;

const hex = (ch: string): string =>
  `U+${(ch.codePointAt(0) as number).toString(16).toUpperCase().padStart(4, "0")}`;

/**
 * `null` when every character is allowed: a letter or a digit of any script, a combining mark that follows a letter
 * (at most 3 in a row), an ASCII space, a newline, or one of `ALLOWED_PUNCTUATION`, in a text that is its own NFKC form.
 * Otherwise the reason. Default-ignorable characters (zero-width, variation selectors, fillers) are refused even when
 * they are letters or marks.
 */
function forbiddenCharacter(text: string): string | null {
  if (text !== text.normalize("NFKC")) return "text is not in NFKC form";
  let afterLetter = false;
  let marks = 0;
  for (const ch of text) {
    if (ch === " " || ch === "\n" || ALLOWED_PUNCTUATION.includes(ch)) {
      afterLetter = false;
      marks = 0;
    } else if (DEFAULT_IGNORABLE.test(ch)) {
      return `${hex(ch)} is invisible`;
    } else if (LETTER.test(ch)) {
      afterLetter = true;
      marks = 0;
    } else if (DIGIT.test(ch)) {
      afterLetter = false;
      marks = 0;
    } else if (MARK.test(ch) && afterLetter && ++marks <= MAX_MARKS) {
      // attached to a letter
    } else {
      return `${hex(ch)} is not allowed`;
    }
  }
  return null;
}

/** Words end at whitespace and at any allowed punctuation. */
const WORD_SPLIT = /[\s.,;:!?'"()\-_/#%+=*`$[\]]+/u;
const HEX_OR_NON_ASCII_RUN = /[0-9a-fA-F\u{80}-\u{10FFFF}]{7,}/gu;

/** A word that mixes non-ASCII letters or digits with ASCII ones that could spell a number or a hash. */
function mixedScript(text: string): boolean {
  for (const word of text.split(WORD_SPLIT)) {
    if (!/\P{ASCII}/u.test(word)) continue;
    if (/[^\p{ASCII}\p{Script_Extensions=Latin}]/u.test(word) && /[A-Za-z0-9]/.test(word)) return true;
    for (const run of word.match(HEX_OR_NON_ASCII_RUN) ?? [])
      if (/[0-9a-fA-F]/.test(run) && /\P{ASCII}/u.test(run)) return true;
  }
  return false;
}

/** A reference that is not the report's own: `message`, or `null`. Runs on text that passed the character check. */
function foreignReference(text: string, k: Known): string | null {
  for (const m of text.matchAll(/#/g)) {
    const at = m.index as number;
    const before = at === 0 ? " " : (text[at - 1] as string);
    const digits = /^(?:[0-9]+)(?![\p{L}\p{Nd}])/u.exec(text.slice(at + 1))?.[0];
    if (digits === undefined || !k.prs.has(digits))
      return "a # that is not followed by a pull request number of this report";
    if (!(before === " " || before === "\n" || before === "(")) return "a # attached to a word";
  }
  const ticket = /(?<![A-Za-z0-9])(?:gh|GH|Gh|gH|[A-Z][A-Z0-9]{1,9})-[0-9]+(?![A-Za-z0-9])/.exec(text);
  if (ticket) return `${ticket[0]} names an issue or pull request`;
  // A run of 7 or more hex digits is a hash when it is a whole word or holds a digit: `deadbeef12`, `abcdef1`, `deadbee`
  // are, `feedback` is not. A decimal number of 7 or more digits holds a digit, so it is one.
  for (const m of text.matchAll(/[A-Za-z0-9]+/g)) {
    for (const r of m[0].matchAll(/[0-9a-fA-F]{7,}/g)) {
      const run = r[0].toLowerCase();
      if ((r[0] === m[0] || /[0-9]/.test(run)) && !k.shas.some((sha) => sha.startsWith(run)))
        return `${r[0]} is a hash or number that is not a commit of this report`;
    }
  }
  return null;
}

/** Words of a text that may hold a dot or a slash, ends at whitespace and punctuation other than `. / - _`. */
const ADDRESS_SPLIT = /[\s,;:!?'"()*`=%+#$[\]]+/u;
const DOT_BETWEEN = /[\p{L}\p{Nd}]\.[\p{L}\p{Nd}]/u;
/** `s` without trailing `.`, `-` and `_` (a loop, so a long run costs one pass). */
function trimEnd(s: string): string {
  let end = s.length;
  while (end > 0 && (s[end - 1] === "." || s[end - 1] === "-" || s[end - 1] === "_")) end--;
  return s.slice(0, end);
}

/**
 * A whole run of scheme characters followed by `:` and a non-space. The lookbehind makes a match start only at the
 * beginning of a run, so the scan is linear; `badScheme` then looks inside the run.
 */
const SCHEME_RUN = /(?<![A-Za-z0-9+.-])([A-Za-z0-9+.-]+):(?=\S)/g;
const LONGEST_BLOCKED_SCHEME = Math.max(...BLOCKED_SCHEMES.map((x) => x.length));

/**
 * The refused scheme inside `run` (the text before a `:`), or `null`. A run with a letter that is followed by `/` is
 * refused whole. Otherwise the scheme is the part from the first letter on, or the part after any `.`, `+` or `-` in the
 * run (`1javascript`, `-javascript`, `x.javascript`, `a-data`), compared with `BLOCKED_SCHEMES` without case. Only a tail
 * short enough to be a blocked scheme is compared, so the check costs one pass over the run.
 */
function badScheme(run: string, slashFollows: boolean): string | null {
  const first = run.search(/[A-Za-z]/);
  if (first < 0) return null;
  if (slashFollows) return run.slice(first);
  for (let i = first; i < run.length; i++) {
    if (i !== first && !".+-".includes(run[i - 1] as string)) continue;
    if (run.length - i > LONGEST_BLOCKED_SCHEME) continue;
    const tail = run.slice(i);
    if (BLOCKED_SCHEMES.includes(tail.toLowerCase())) return tail;
  }
  return null;
}

const IPV4 = /^[0-9]{1,3}(?:\.[0-9]{1,3}){3}$/;

/** Why `text` holds a link or an address, or `null`. Runs on text that passed the character check. */
function linkOrAddress(text: string, k: Known): string | null {
  if (text.includes("//")) return "// is not allowed";
  if (text.includes("](") || text.includes("][")) return "a markdown link or reference is not allowed";
  for (const m of text.matchAll(SCHEME_RUN)) {
    const bad = badScheme(m[1] as string, text[(m.index as number) + m[0].length] === "/");
    if (bad) return `${bad}: is a scheme that is not allowed`;
  }
  if (/www\./i.test(text)) return "www. is not allowed";
  for (const raw of text.split(ADDRESS_SPLIT)) {
    const word = trimEnd(raw);
    if (word === "" || k.names.has(raw) || k.names.has(word) || !DOT_BETWEEN.test(word)) continue;
    const last = (word.slice(word.lastIndexOf(".") + 1) || "").toLowerCase();
    if (word.includes("/") || IPV4.test(word) || /xn--/i.test(word) || HOST_SUFFIXES.includes(last))
      return `${word} reads as an address`;
  }
  return null;
}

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
 * Checks `explanation` against `report` and collects every problem. It never throws and never hands back the caller's
 * object: `ok: true` carries a new object built from the parsed data, with plain data properties only.
 *
 * A report that does not parse gives `invalid_report`. A value that does not fit the schema gives only the schema's
 * errors (`too_long`, `unknown_key`, `invalid_shape`). Otherwise it checks the hash, the entry keys, the order, and every
 * text field (the summary, each `why` and `next_step`, each caveat) against an allow-list: the text must be its own NFKC
 * form and hold only letters, digits and attached combining marks of any script, a space, a newline and
 * `ALLOWED_PUNCTUATION` (`forbidden_character`); no word may mix a non-ASCII letter with ASCII digits or hex letters
 * (`mixed_script`); every `#` must be a pull request number of this report, and every run of 7 or more hex digits a
 * prefix of a commit of this report (`foreign_reference`); and there is no `//`, scheme, `www.` or dotted address that is
 * not a path or name of the report (`link_or_address`).
 */
export async function checkExplanation(
  report: BugOriginReport,
  explanation: unknown,
): Promise<ExplanationCheck> {
  try {
    const parsedReport = BugOriginReportSchema.safeParse(report);
    if (!parsedReport.success)
      return {
        ok: false,
        errors: [{ code: "invalid_report", path: "$", message: "the report does not parse" }],
      };
    const rep = parsedReport.data;
    const parsed = BugOriginExplanationSchema.safeParse(explanation);
    if (!parsed.success) return { ok: false, errors: schemaErrors(parsed.error) };
    const e = parsed.data;
    const errors: ExplanationError[] = [];

    if (e.report_hash !== (await reportHash(rep)))
      errors.push({
        code: "hash_mismatch",
        path: "report_hash",
        message: "the explanation is for another report",
      });

    const likely = rep.likely.map((c) => c.key);
    const possible = rep.possible.map((c) => c.key);
    const position = new Map<string, number>([...likely, ...possible].map((key, i) => [key, i]));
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
    const before = (a: string, b: string) => (position.get(a) as number) < (position.get(b) as number);
    const likelyFirst = kept.slice(0, inLikely.length).every((x) => likely.includes(x.key));
    const likelySorted = inLikely.every(
      (x, i) => i === 0 || before((inLikely[i - 1] as typeof x).key, x.key),
    );
    if (!likelyFirst || !likelySorted)
      errors.push({
        code: "likely_order",
        path: "entries",
        message: "entries for the likely causes must come first, in the report's order",
      });
    if (!inPossible.every((x, i) => i === 0 || before((inPossible[i - 1] as typeof x).key, x.key)))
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

    const k = known(rep);
    const fields = textFields(e);
    for (const f of fields) {
      const bad = forbiddenCharacter(f.text);
      if (bad !== null) {
        errors.push({ code: "forbidden_character", path: f.path, message: bad });
        continue;
      }
      if (mixedScript(f.text))
        errors.push({
          code: "mixed_script",
          path: f.path,
          message: "a word mixes scripts with digits or hex letters",
        });
      const ref = foreignReference(f.text, k);
      if (ref !== null) errors.push({ code: "foreign_reference", path: f.path, message: ref });
      const link = linkOrAddress(f.text, k);
      if (link !== null) errors.push({ code: "link_or_address", path: f.path, message: link });
    }
    const total = fields.reduce((n, f) => n + f.text.length, 0);
    if (total > EXPLANATION_MAX_TEXT)
      errors.push({
        code: "too_long",
        path: "$",
        message: `the text fields hold ${total} characters; at most ${EXPLANATION_MAX_TEXT}`,
      });

    if (errors.length > 0) return { ok: false, errors };
    const clean: BugOriginExplanation = {
      v: 1,
      report_hash: e.report_hash,
      model: e.model,
      summary: e.summary,
      entries: e.entries.map((x) => ({ key: x.key, why: x.why, next_step: x.next_step })),
      caveats: [...e.caveats],
    };
    return { ok: true, explanation: clean };
  } catch {
    return {
      ok: false,
      errors: [{ code: "invalid_shape", path: "$", message: "the explanation could not be read" }],
    };
  }
}
