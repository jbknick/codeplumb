import { looksLikeSql, scanSql } from "./helpers/sql-text.js";

// The protocol vocabulary and the small readers every language's probes share (spec section 5). No framework, library
// or vendor name appears here.

export const HTTP_METHODS = ["get", "post", "put", "patch", "delete", "head", "options"];
export const CALL_METHODS: ReadonlySet<string> = new Set([
  ...HTTP_METHODS,
  "all",
  "any",
  "use",
  "route",
  "group",
  "handle",
  "handlefunc",
]);
export const METHOD_PATH = /^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+\//i;
const READ_VERBS = /^(?:find|get)|^(?:select|query|first|where)$/;
const WRITE_VERBS = /^(?:create|update|delete)|^(?:insert|upsert|remove|save|exec)$/;
export const SQL_WORD = /\b(?:select|insert|update|delete|create|truncate)\b/i;
const MAX_STRING = 20000;

export function verbClass(method: string): "read" | "write" | null {
  const name = method.toLowerCase();
  if (WRITE_VERBS.test(name)) return "write";
  if (READ_VERBS.test(name)) return "read";
  return null;
}

export function sqlClass(text: string): string | null {
  if (text.length < 12 || text.length > MAX_STRING || !SQL_WORD.test(text) || !looksLikeSql(text))
    return null;
  const kinds = new Set(scanSql(text).map((r) => (r.kind === "create" ? "table" : r.kind)));
  return kinds.size === 0 ? null : [...kinds].sort().join("+");
}

/** Offsets of line starts, for 1-based line lookups. */
export class Lines {
  private readonly starts: number[] = [0];
  constructor(text: string) {
    for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) this.starts.push(i + 1);
  }
  lineOf(offset: number): number {
    let lo = 0;
    let hi = this.starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if ((this.starts[mid] as number) <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  }
}
