/** Longest line, in characters, a source file may have in its first `HEAD_BYTES` before it reads as minified. */
export const MINIFIED_LINE = 2000;
/** How much of a file the content signals read. */
export const HEAD_BYTES = 4096;
const HEADER_LINES = 10;

/** `app.min.js`, `site.min.css`, `x.min.mjs`: the name says minified. Checked on the basename only. */
export function isMinifiedName(repoRelPath: string): boolean {
  const base = repoRelPath.slice(repoRelPath.lastIndexOf("/") + 1).toLowerCase();
  const dot = base.lastIndexOf(".");
  return dot > 4 && base.slice(dot - 4, dot) === ".min";
}

/** A run of `MINIFIED_LINE` characters with no newline in the head. One pass over the string, no regex. */
export function looksMinified(head: string): boolean {
  let run = 0;
  for (let i = 0; i < head.length; i++) {
    const c = head.charCodeAt(i);
    if (c === 10 || c === 13) run = 0;
    else if (++run >= MINIFIED_LINE) return true;
  }
  return false;
}

/** `@generated` or `DO NOT EDIT` in the first lines of the file (the convention of code generators). */
export function hasGeneratedHeader(head: string): boolean {
  let pos = 0;
  for (let n = 0; n < HEADER_LINES && pos < head.length; n++) {
    let end = head.indexOf("\n", pos);
    if (end < 0) end = head.length;
    const line = head.slice(pos, end).toLowerCase();
    if (line.includes("@generated") || line.includes("do not edit")) return true;
    pos = end + 1;
  }
  return false;
}
