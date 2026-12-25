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
