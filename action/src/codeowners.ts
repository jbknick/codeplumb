// CODEOWNERS for the approval check (V3T-11): a parser and the gitignore-style matching GitHub uses. The file is read from
// the BASE commit by the caller, never from the pull request's head. Everything in it is untrusted text: a bad token is
// skipped and reported, and only `cleanUntrustedText` output reaches an error line.
import { cleanUntrustedText } from "../../packages/core/src/text/untrusted.js";

/** The places GitHub looks for CODEOWNERS, in its order; the first that exists at the base commit is used. */
export const CODEOWNERS_PATHS: readonly string[] = [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"];
/** A CODEOWNERS file over this many bytes is treated as absent, as GitHub does. */
export const CODEOWNERS_MAX_BYTES = 3 * 1024 * 1024;

export interface CodeownersRule {
  pattern: string;
  owners: string[];
  line: number;
}

export interface ParsedCodeowners {
  rules: CodeownersRule[];
  errors: string[];
}

const USER_RE = /^@[A-Za-z0-9_.-]+$/;
const TEAM_RE = /^@[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const EMAIL_RE = /^[^\s@/]+@[^\s@/]+\.[^\s@/]+$/;

/** `@user` (no slash). */
export const isUserOwner = (owner: string): boolean => USER_RE.test(owner);
/** `@org/team`. */
export const isTeamOwner = (owner: string): boolean => TEAM_RE.test(owner);

/**
 * The tokens of one line: split on unescaped whitespace; an unescaped `#` at the start of a token starts a comment;
 * `\#` is a literal `#` and `\ ` a literal space. Other backslash pairs stay as written for the pattern builder.
 */
function tokenize(line: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let has = false;
  const flush = (): void => {
    if (has) tokens.push(cur);
    cur = "";
    has = false;
  };
  for (let i = 0; i < line.length; i++) {
    const c = line[i] ?? "";
    if (c === "\\" && i + 1 < line.length) {
      const next = line[i + 1] ?? "";
      if (next === "#" || next === " ") cur += next;
      else cur += `\\${next}`;
      has = true;
      i++;
    } else if (c === " " || c === "\t") flush();
    else if (c === "#" && !has) break;
    else {
      cur += c;
      has = true;
    }
  }
  flush();
  return tokens;
}

export function parseCodeowners(text: string): ParsedCodeowners {
  const rules: CodeownersRule[] = [];
  const errors: string[] = [];
  const lines = text.split(/\r\n|\r|\n/);
  for (const [i, raw] of lines.entries()) {
    const n = i + 1;
    const tokens = tokenize(raw);
    const pattern = tokens[0];
    if (pattern === undefined) continue;
    if (pattern.startsWith("!") || pattern.includes("[")) {
      errors.push(`line ${n}: ${cleanUntrustedText(pattern, 80)} is not a supported pattern`);
      continue;
    }
    const owners: string[] = [];
    for (const token of tokens.slice(1)) {
      if (USER_RE.test(token) || TEAM_RE.test(token) || EMAIL_RE.test(token)) owners.push(token);
      else errors.push(`line ${n}: ${cleanUntrustedText(token, 80)} is not a user, team or email`);
    }
    rules.push({ pattern, owners, line: n });
  }
  return { rules, errors };
}

const escapeRegex = (s: string): string => s.replace(/[.+^${}()|[\]\\]/g, "\\$&");

/** One path segment of a pattern as a regular expression: `*` and `?` stay inside the segment. */
function segmentRegex(seg: string): string {
  let out = "";
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i] ?? "";
    if (c === "\\" && i + 1 < seg.length) {
      out += escapeRegex(seg[i + 1] ?? "");
      i++;
    } else if (c === "*") {
      while (seg[i + 1] === "*") i++;
      out += "[^/]*";
    } else if (c === "?") out += "[^/]";
    else out += escapeRegex(c);
  }
  return out;
}

const cache = new Map<string, RegExp>();

function compile(pattern: string): RegExp {
  const hit = cache.get(pattern);
  if (hit) return hit;
  let p = pattern;
  const dirOnly = p.endsWith("/");
  if (dirOnly) p = p.replace(/\/+$/, "");
  // A leading slash, or a slash anywhere but the end, anchors the pattern to the root.
  const anchored = p.startsWith("/") || p.includes("/");
  p = p.replace(/^\/+/, "");
  const segs = p.split("/").filter((s) => s !== "");
  let body = "";
  for (const [i, seg] of segs.entries()) {
    const last = i === segs.length - 1;
    if (seg === "**") body += last ? ".+" : "(?:[^/]+/)*";
    else body += segmentRegex(seg) + (last ? "" : "/");
  }
  const lastSeg = segs[segs.length - 1] ?? "";
  // A pattern that names a directory covers every path under it. A pattern whose last segment is a wildcard
  // (`docs/*`, `*.json`) names files and directories directly under its parent, and covers nothing deeper.
  const wildcardLast = !dirOnly && /[*?]/.test(lastSeg);
  const tail = wildcardLast ? "$" : "(?:/.*)?$";
  const re = new RegExp(`^${anchored ? "" : "(?:.*/)?"}${body}${tail}`);
  cache.set(pattern, re);
  return re;
}

/** Whether `path` (repository-relative, `/` separated) matches a CODEOWNERS `pattern`. */
export function patternMatches(pattern: string, path: string): boolean {
  if (pattern === "" || pattern.startsWith("!") || pattern.includes("[")) return false;
  return compile(pattern).test(path.replace(/^\/+/, ""));
}

/** The owners of the last rule that matches `path`; none when no rule matches or the last match lists no owners. */
export function ownersOf(rules: readonly CodeownersRule[], path: string): string[] {
  for (let i = rules.length - 1; i >= 0; i--) {
    const rule = rules[i];
    if (rule && patternMatches(rule.pattern, path)) return rule.owners;
  }
  return [];
}
