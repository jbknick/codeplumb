import { stripHiddenText } from "../text/untrusted.js";

/**
 * Cleans a value that came from a team server (`head_ref`, `owner`, `title`, a node or function name) before it is
 * printed. It applies the one rule for text from teammates (`stripHiddenText`: invisible characters removed, line
 * breaks and controls turned into one space, runs of spaces made one), then removes backticks, cuts to `max`
 * characters by code point with no ellipsis, and trims. Every later use of such a value calls this and writes no
 * stripping code of its own.
 */
export function untrustedText(s: string, max = 60): string {
  const noBackticks = stripHiddenText(s).replaceAll("`", "").replace(/ {2,}/g, " ");
  return [...noBackticks].slice(0, Math.max(0, max)).join("").trim();
}
