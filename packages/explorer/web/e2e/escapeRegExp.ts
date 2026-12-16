/** The text with every regular-expression metacharacter (and the backslash itself) escaped, so it matches literally. */
export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
}
