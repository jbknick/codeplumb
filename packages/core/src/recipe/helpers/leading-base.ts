import type { PathExpr } from "./const-strings.js";

/**
 * Helper `leading-base`: a request path written after a base that is not text (an environment variable, a constant
 * the index cannot read, a call) is still read. The base is dropped and the rest of the path is kept. Pure: it reads
 * nothing but the expression.
 *
 * - An expression that starts with text is returned as it is.
 * - A first part that is not text, followed by text that starts with `/`, gives the expression without the first part.
 * - Anything else (an absolute URL after the base, no text part at all) gives null: no path can be read.
 */
export function pathAfterBase(expr: PathExpr): PathExpr | null {
  const first = expr[0];
  if (first === undefined) return null;
  if (typeof first === "string") return expr;
  const next = expr[1];
  if (typeof next === "string" && next.startsWith("/")) return expr.slice(1);
  return null;
}

/**
 * A receiver prefix and a request path joined with one `/` at the seam: a prefix that does not end in `/` and text that
 * does not start with one (`"/api"` and `"users"`) get one; a prefix that ends in `/` and text that starts with one
 * (`"/api/"` and `"/users"`) lose the doubled one. An empty prefix is no join, and every other pair is joined as written.
 */
function joinPrefix(prefix: string, path: PathExpr): PathExpr {
  if (!prefix) return path;
  const first = path[0];
  if (typeof first !== "string") return [prefix, ...path];
  if (prefix.endsWith("/") && first.startsWith("/")) return [prefix + first.slice(1), ...path.slice(1)];
  if (!prefix.endsWith("/") && !first.startsWith("/")) return [`${prefix}/`, ...path];
  return [prefix, ...path];
}

export interface RequestPath {
  path: PathExpr;
  /** A first part that is not text was removed. */
  baseDropped: boolean;
}

/**
 * The path of a request site from the path written in the code, the same for TypeScript and Go rules: with
 * `leading-base` a first part that is not text is dropped, without it such a path is not read (null); the receiver's
 * prefix is then joined before it.
 */
export function requestPath(written: PathExpr, prefix: string, leadingBase: boolean): RequestPath | null {
  const q = leadingBase ? pathAfterBase(written) : typeof written[0] === "string" ? written : null;
  return q ? { path: joinPrefix(prefix, q), baseDropped: q.length !== written.length } : null;
}
