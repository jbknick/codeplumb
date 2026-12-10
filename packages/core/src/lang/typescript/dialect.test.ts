import { parseSync } from "oxc-parser";
import { describe, expect, it } from "vitest";
import { parseSource } from "../../parse/index.js";
import { langLabelOfPath } from "../index.js";
import { dialectOf, isJsPath, jsOrTsLabel } from "./dialect.js";

describe("dialectOf", () => {
  it("maps each extension to a dialect", () => {
    expect(dialectOf("a.d.ts")).toEqual({ lang: "dts", sourceType: "module" });
    expect(dialectOf("a.d.mts").lang).toBe("dts");
    expect(dialectOf("a.tsx").lang).toBe("tsx");
    for (const p of ["a.ts", "a.mts", "a.cts"]) expect(dialectOf(p).lang).toBe("ts");
    expect(dialectOf("a.js")).toEqual({ lang: "jsx", sourceType: "unambiguous" });
    expect(dialectOf("a.jsx")).toEqual({ lang: "jsx", sourceType: "unambiguous" });
    expect(dialectOf("a.mjs")).toEqual({ lang: "jsx", sourceType: "module" });
    expect(dialectOf("a.cjs")).toEqual({ lang: "jsx", sourceType: "commonjs" });
  });

  it("parses JSX in .js, a top-level return in .cjs, and .mjs with no errors", () => {
    const cases: [string, string][] = [
      ["a.js", "export const x = <div>{1}</div>;"],
      ["a.js", "const r = require('x'); module.exports = <b />;"],
      ["a.cjs", "const a = 1;\nif (a) return;\nmodule.exports = { a };"],
      ["a.mjs", "import a from 'a'; export default <b>{a}</b>;"],
      ["a.jsx", "export const y = <i />;"],
    ];
    for (const [path, src] of cases) {
      const r = parseSync(path, src, { ...dialectOf(path), preserveParens: false });
      expect(
        r.errors.map((e) => e.message),
        `${path}: ${src}`,
      ).toEqual([]);
    }
  });

  it("indexes the symbols of a .js file with JSX and of a .cjs file", () => {
    const js = parseSource("r", "src/a.js", "export function A() { return <p />; }\n");
    expect(js.errors).toEqual([]);
    expect(js.symbols.map((s) => s.name)).toContain("A");
    const cjs = parseSource(
      "r",
      "src/b.cjs",
      "if (!process) return;\nfunction f() { return 1; }\nmodule.exports = { f };\n",
    );
    expect(cjs.errors).toEqual([]);
    expect(cjs.symbols.map((s) => s.name)).toContain("f");
  });
});

describe("labels", () => {
  it("says JavaScript for JS paths and TypeScript for TS paths", () => {
    for (const p of ["a.js", "a.jsx", "a.mjs", "a.cjs", "X.JS"]) {
      expect(isJsPath(p), p).toBe(true);
      expect(jsOrTsLabel(p), p).toBe("JavaScript");
      expect(langLabelOfPath(p), p).toBe("JavaScript");
    }
    for (const p of ["a.ts", "a.tsx", "a.d.ts"]) expect(langLabelOfPath(p), p).toBe("TypeScript");
    expect(langLabelOfPath("main.go")).toBe("Go");
  });
});
