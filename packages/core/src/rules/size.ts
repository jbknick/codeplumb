import type { SizeLimits } from "./schema.js";

/** What a file's size says against the limits: the head line count, the base's (undefined: a new file), and why. */
export interface SizeVerdict {
  lines: number;
  baseLines: number | undefined;
  limit: number;
  /** `new`: a new file over the limit. `crossed`: at or under the limit on the base, over it now. `grew`: already over, grew by `minGrowth` or more. */
  why: "new" | "crossed" | "grew";
}

/**
 * Lines of a text as newline-separated lines, without a trailing empty one: `""` is 0, `"a"` and `"a\n"` are 1,
 * `"a\n\n"` is 2. A CRLF line ends in `\r\n` and counts once, like an LF line.
 */
export function countLines(text: string): number {
  if (text === "") return 0;
  let n = 1;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) n++;
  return text.endsWith("\n") ? n - 1 : n;
}

/**
 * The size check's comparison (spec section 14). No finding while the file is within the limit; a new file over
 * the limit, or a file that crossed it, is a finding; a file already over the limit is one only when it grew by
 * `minGrowth` lines or more.
 */
export function sizeFinding(
  baseLines: number | undefined,
  headLines: number,
  limits: SizeLimits,
): SizeVerdict | undefined {
  if (headLines <= limits.maxLines) return undefined;
  const verdict = (why: SizeVerdict["why"]): SizeVerdict => ({
    lines: headLines,
    baseLines,
    limit: limits.maxLines,
    why,
  });
  if (baseLines === undefined) return verdict("new");
  if (baseLines <= limits.maxLines) return verdict("crossed");
  return headLines - baseLines >= limits.minGrowth ? verdict("grew") : undefined;
}

/** The finding's text, in the form `src/a.ts has 742 lines (limit 600), 64 more than on the base branch`. */
export function sizeText(path: string, v: SizeVerdict): string {
  const head = `${path} has ${v.lines} lines (limit ${v.limit})`;
  if (v.baseLines === undefined) return `${head}, a new or renamed file`;
  const delta = v.lines - v.baseLines;
  return v.why === "crossed"
    ? `${head}, ${delta} more than on the base branch, which had ${v.baseLines}`
    : `${head}, ${delta} more than on the base branch`;
}
