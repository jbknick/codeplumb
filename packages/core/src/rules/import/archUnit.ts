import fs from "node:fs";
import path from "node:path";
import {
  allowedAfterForbid,
  buildGroups,
  type DraftGroup,
  escapeKeepStars,
  forbidTarget,
  MAX_GLOB,
  MAX_KEYS,
  MAX_PAIRS,
} from "./shared.js";
import type { ImportResult, RuleImporter } from "./types.js";

// ArchUnit (https://www.archunit.org/userguide/html/000_Index.html#_layer_checks): the `layeredArchitecture()` DSL in
// `src/test/**/*.java`. The Java is tokenized (never compiled or run) and only string-literal arguments are read.

const SKIP_DIRS = new Set(["node_modules", "target", "build", "out", "dist", ".git", ".gradle", ".idea"]);
const MAX_DEPTH = 12;
const MAX_DIRS = 20_000;
const MAX_FILES = 3000;
const MAX_FILE_BYTES = 1_000_000;
const MAX_TOTAL_BYTES = 64_000_000;
const MAX_ARGS = 200;
/** Classes whose static methods start a rule (`ArchRuleDefinition.noClasses()`, `Architectures.onionArchitecture()`). */
const RULE_CLASSES = new Set(["ArchRuleDefinition", "SlicesRuleDefinition", "Architectures"]);
/** Identifiers that start a rule this importer does not read (custom `ArchRule`s). */
const OTHER_RULES = new Set([
  "noClasses",
  "classes",
  "noFields",
  "fields",
  "noMethods",
  "methods",
  "noCodeUnits",
  "codeUnits",
  "constructors",
  "members",
  "slices",
  "onionArchitecture",
]);

interface Token {
  /** `id`, `str` (value is the decoded literal), `p` (one punctuation character) or `x` (a char literal). */
  t: "id" | "str" | "p" | "x";
  v: string;
  line: number;
}

const isIdStart = (c: string): boolean =>
  (c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || c === "_" || c === "$";
const isIdPart = (c: string): boolean => isIdStart(c) || (c >= "0" && c <= "9");

/** Java source as tokens, comments dropped. Every iteration advances `i`, so it ends in at most `text.length` steps. */
export function tokenize(text: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  let line = 1;
  const n = text.length;
  while (i < n) {
    const c = text.charAt(i);
    if (c === "\n") {
      line++;
      i++;
    } else if (c === " " || c === "\t" || c === "\r") {
      i++;
    } else if (c === "/" && text.charAt(i + 1) === "/") {
      const e = text.indexOf("\n", i);
      i = e < 0 ? n : e;
    } else if (c === "/" && text.charAt(i + 1) === "*") {
      const e = text.indexOf("*/", i + 2);
      const stop = e < 0 ? n : e + 2;
      for (let k = i; k < stop; k++) if (text.charCodeAt(k) === 10) line++;
      i = stop;
    } else if (c === '"' && text.startsWith('"""', i)) {
      let e = i + 3;
      while (e < n && !text.startsWith('"""', e)) e += text.charAt(e) === "\\" ? 2 : 1;
      const stop = e >= n ? n : e + 3;
      for (let k = i; k < stop; k++) if (text.charCodeAt(k) === 10) line++;
      out.push({ t: "x", v: "", line });
      i = stop;
    } else if (c === '"') {
      let j = i + 1;
      let s = "";
      while (j < n && text.charAt(j) !== '"' && text.charAt(j) !== "\n") {
        if (text.charAt(j) === "\\" && j + 1 < n) {
          const e = text.charAt(j + 1);
          s += e === "n" ? "\n" : e === "t" ? "\t" : e;
          j += 2;
        } else {
          s += text.charAt(j);
          j++;
        }
      }
      out.push({ t: "str", v: s, line });
      i = text.charAt(j) === '"' ? j + 1 : j;
    } else if (c === "'") {
      let j = i + 1;
      while (j < n && j < i + 8 && text.charAt(j) !== "'" && text.charAt(j) !== "\n") {
        j += text.charAt(j) === "\\" ? 2 : 1;
      }
      out.push({ t: "x", v: "", line });
      i = text.charAt(j) === "'" ? j + 1 : i + 1;
    } else if (isIdStart(c)) {
      let j = i + 1;
      while (j < n && isIdPart(text.charAt(j))) j++;
      out.push({ t: "id", v: text.slice(i, j), line });
      i = j;
    } else {
      out.push({ t: "p", v: c, line });
      i++;
    }
  }
  return out;
}

interface Call {
  name: string;
  args: string[];
  /** A non-literal argument (a predicate, a variable, a nested call). */
  complex: boolean;
  line: number;
}

/** Reads `( args )` from the `(` at `at`; returns the strings, whether anything else was there, and the index after `)`. */
function readArgs(toks: readonly Token[], at: number): { args: string[]; complex: boolean; next: number } {
  const args: string[] = [];
  let complex = false;
  let depth = 1;
  let i = at + 1;
  while (i < toks.length && depth > 0) {
    const t = toks[i] as Token;
    if (t.t === "p" && t.v === "(") {
      depth++;
      complex = true;
    } else if (t.t === "p" && t.v === ")") {
      depth--;
    } else if (depth === 1 && t.t === "str") {
      if (args.length < MAX_ARGS) args.push(t.v);
    } else if (!(t.t === "p" && t.v === ",")) {
      complex = true;
    }
    i++;
  }
  return { args, complex: complex || depth > 0, next: i };
}

/** The `.name(args)` calls chained from the `(` at `at`. */
function readChain(toks: readonly Token[], at: number): { calls: Call[]; next: number } {
  const calls: Call[] = [];
  let i = readArgs(toks, at).next;
  while (i + 2 < toks.length && calls.length < 10_000) {
    const dot = toks[i] as Token;
    const id = toks[i + 1] as Token;
    const open = toks[i + 2] as Token;
    if (dot.t !== "p" || dot.v !== "." || id.t !== "id" || open.t !== "p" || open.v !== "(") break;
    const r = readArgs(toks, i + 2);
    calls.push({ name: id.v, args: r.args, complex: r.complex, line: id.line });
    i = r.next;
  }
  return { calls, next: i };
}

/** An ArchUnit package identifier as a glob: `com.acme.web..` is `**\/com/acme/web/**`; `*` stays a wildcard. */
export function packageGlob(id: string): string | null {
  if (id === "" || id.length > MAX_GLOB / 2) return null;
  const pieces = id
    .split("..")
    .map((p) =>
      p
        .split(".")
        .filter((s) => s !== "")
        .map(escapeKeepStars)
        .join("/"),
    )
    .filter((p) => p !== "");
  if (pieces.length === 0) return "**";
  return `**/${pieces.join("/**/")}${id.endsWith("..") ? "/**" : "/*"}`;
}

function walkTests(root: string): string[] {
  const out: string[] = [];
  let dirs = 0;
  let bytes = 0;
  const walk = (rel: string, depth: number, inTest: boolean): void => {
    if (dirs++ > MAX_DIRS || out.length >= MAX_FILES) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      const sub = rel === "" ? e.name : `${rel}/${e.name}`;
      if (e.isDirectory()) {
        if (depth >= MAX_DEPTH || SKIP_DIRS.has(e.name) || (e.name.startsWith(".") && e.name !== "."))
          continue;
        walk(sub, depth + 1, inTest || (e.name === "test" && rel.endsWith("src")));
      } else if (inTest && e.isFile() && e.name.endsWith(".java")) {
        try {
          const st = fs.statSync(path.join(root, sub));
          if (st.size > MAX_FILE_BYTES || bytes + st.size > MAX_TOTAL_BYTES) continue;
          const text = fs.readFileSync(path.join(root, sub), "utf8");
          bytes += st.size;
          if (
            text.includes("layeredArchitecture") ||
            text.includes("ArchRule") ||
            text.includes("ArchTest")
          ) {
            out.push(sub);
          }
        } catch {
          // unreadable: not detected
        }
      }
    }
  };
  walk("", 0, false);
  return out;
}

function importFile(file: string, root: string): ImportResult {
  const warnings: string[] = [];
  let text: string;
  try {
    text = fs.readFileSync(path.join(root, file), "utf8");
  } catch {
    return { groups: [], warnings: [`${file}: needs manual import`] };
  }
  const toks = tokenize(text);
  const globs = new Map<string, string[]>();
  type Access = { layer: string; only: Set<string>; kind: "accessedBy" | "access" };
  const access: Access[] = [];
  const skip = (line: number): void => {
    warnings.push(`not imported: ${file}:${line}`);
  };

  for (let i = 0; i < toks.length; i++) {
    const t = toks[i] as Token;
    if (t.t !== "id") continue;
    const next = toks[i + 1];
    if (next === undefined || next.t !== "p" || next.v !== "(") continue;
    if (OTHER_RULES.has(t.v)) {
      const prev = toks[i - 1];
      const owner = toks[i - 2];
      const qualified = prev !== undefined && prev.t === "p" && prev.v === ".";
      if (!qualified || (owner !== undefined && owner.t === "id" && RULE_CLASSES.has(owner.v))) skip(t.line);
      continue;
    }
    if (t.v !== "layeredArchitecture") continue;
    const { calls, next: end } = readChain(toks, i + 1);
    let layer: string | null = null;
    let where: string | null = null;
    for (const c of calls) {
      if (c.name === "layer" || c.name === "optionalLayer") {
        layer = c.args[0] ?? null;
        if (layer !== null && !globs.has(layer) && globs.size < MAX_KEYS) globs.set(layer, []);
        if (layer === null || c.complex) skip(c.line);
      } else if (c.name === "definedBy") {
        const cur = layer === null ? undefined : globs.get(layer);
        if (c.complex || cur === undefined) skip(c.line);
        for (const p of c.args) {
          const g = packageGlob(p);
          if (g === null) skip(c.line);
          else cur?.push(g);
        }
      } else if (c.name === "whereLayer") {
        where = c.args[0] ?? null;
        if (where === null || c.complex) skip(c.line);
      } else if (c.name === "mayOnlyBeAccessedByLayers" || c.name === "mayNotBeAccessedByAnyLayer") {
        if (where === null || c.complex) skip(c.line);
        else access.push({ layer: where, only: new Set(c.args), kind: "accessedBy" });
      } else if (c.name === "mayOnlyAccessLayers") {
        if (where === null || c.complex) skip(c.line);
        else access.push({ layer: where, only: new Set(c.args), kind: "access" });
      } else if (
        c.name === "ignoreDependency" ||
        c.name === "mayBeAccessedByLayers" ||
        c.name === "mayAccessLayers"
      ) {
        skip(c.line);
      }
      // `definedBy` belongs to the layer call right before it; any other call ends that layer.
      if (c.name !== "layer" && c.name !== "optionalLayer" && c.name !== "definedBy") layer = null;
    }
    i = Math.max(i, end - 1);
  }

  if (globs.size === 0) {
    if (warnings.length === 0) warnings.push(`${file}: no layered architecture found`);
    return { groups: [], warnings: [...new Set(warnings)] };
  }
  const universe = [...globs.keys()].sort();
  const forbid = new Map<string, Set<string>>();
  let pairs = 0;
  for (const a of access) {
    if (!globs.has(a.layer)) continue;
    for (const other of universe) {
      if (other === a.layer || a.only.has(other)) continue;
      if (pairs++ >= MAX_PAIRS) break;
      if (a.kind === "accessedBy") forbidTarget(forbid, other, a.layer);
      else forbidTarget(forbid, a.layer, other);
    }
    // `mayOnlyAccessLayers`: the layer may use only the listed ones, so every other layer is forbidden.
  }
  if (pairs >= MAX_PAIRS) warnings.push(`${file}: over ${MAX_PAIRS} layer pairs, the rest are not imported`);
  const drafts: DraftGroup[] = universe.map((k) => ({
    key: k,
    name: k,
    globs: globs.get(k) as string[],
    mayUse: allowedAfterForbid(k, universe, forbid),
  }));
  const groups = buildGroups("archunit", drafts, warnings);
  return { groups, warnings: [...new Set(warnings)] };
}

/** ArchUnit: `layeredArchitecture()` layers and `whereLayer(..).mayOnlyBeAccessedByLayers(..)` rules in Java tests. */
export const archUnit: RuleImporter = {
  id: "archunit",
  detect: walkTests,
  import: importFile,
};
