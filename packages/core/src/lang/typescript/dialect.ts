/** The parser dialect of a TypeScript-module source file: the one place that maps a path to oxc's `lang` and `sourceType`. */

export type DialectLang = "ts" | "tsx" | "js" | "jsx" | "dts";

export interface Dialect {
  lang: DialectLang;
  sourceType: "module" | "commonjs" | "unambiguous";
}

const JS_EXTENSIONS = [".js", ".jsx", ".mjs", ".cjs"] as const;

/** True for a path with a JavaScript extension (`.js`, `.jsx`, `.mjs`, `.cjs`), false for TypeScript and anything else. */
export function isJsPath(path: string): boolean {
  const p = path.toLowerCase();
  return JS_EXTENSIONS.some((x) => p.endsWith(x));
}

/**
 * Dialect of a source path. JavaScript files parse as JSX (JSX is allowed in `.js`); `.cjs` is CommonJS, `.mjs` is a
 * module, and `.js`/`.jsx` let the parser decide between the two. Any other path is TypeScript.
 */
export function dialectOf(path: string): Dialect {
  const p = path.toLowerCase();
  if (p.endsWith(".d.ts") || p.endsWith(".d.mts") || p.endsWith(".d.cts"))
    return { lang: "dts", sourceType: "module" };
  if (p.endsWith(".tsx")) return { lang: "tsx", sourceType: "module" };
  if (p.endsWith(".cjs")) return { lang: "jsx", sourceType: "commonjs" };
  if (p.endsWith(".mjs")) return { lang: "jsx", sourceType: "module" };
  if (p.endsWith(".js") || p.endsWith(".jsx")) return { lang: "jsx", sourceType: "unambiguous" };
  return { lang: "ts", sourceType: "module" };
}

/** Display label of the language a path belongs to when it is a TypeScript-module path: "JavaScript" or "TypeScript". */
export const jsOrTsLabel = (path: string): "JavaScript" | "TypeScript" =>
  isJsPath(path) ? "JavaScript" : "TypeScript";
