/** How much of what `rg -n -w <name>` finds the graph's definitions and callers cover. */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { Lang, parse } from "@ast-grep/napi";
import { languageOfPath, type Store } from "../../../packages/core/src/index.js";
import { parseTree } from "../../../packages/core/src/lang/engine/grammar.js";
import { PACKS } from "../../../packages/core/src/lang/packs/index.js";
import { covers, graphAnswer } from "./graph.js";

export const COMPLETENESS_BAR = 0.9;
/** The names are drawn with this seed, from the sorted distinct identifier names of the index. */
export const SEED = 470;
export const NAME_COUNT = 50;

/** Every distinct identifier name, sorted, shuffled by a seeded generator (mulberry32); the first `count`. */
export function drawNames(names: Iterable<string>, count = NAME_COUNT, seed = SEED): string[] {
  const pool = [...new Set(names)].sort();
  let state = seed >>> 0;
  const random = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const picked: string[] = [];
  while (picked.length < count && pool.length > 0) {
    picked.push(...pool.splice(Math.floor(random() * pool.length), 1));
  }
  return picked;
}

const DOCUMENTS = new Set(
  ".md .mdx .txt .json .jsonl .yaml .yml .toml .lock .xml .html .csv .tsv .snap .svg".split(" "),
);
const SCRIPT: Record<string, Lang> = {
  ".ts": Lang.TypeScript,
  ".mts": Lang.TypeScript,
  ".cts": Lang.TypeScript,
  ".tsx": Lang.Tsx,
  ".js": Lang.Tsx,
  ".jsx": Lang.Tsx,
  ".mjs": Lang.Tsx,
  ".cjs": Lang.Tsx,
};
/** Node kinds of the grammars in use that hold comment or string text, never code. */
const TEXT_KINDS = new Set([
  "string_fragment",
  "string_content",
  "string_literal_content",
  "raw_string_content",
  "raw_string_literal",
  "interpreted_string_literal",
  "verbatim_string_literal",
  "escape_sequence",
  "regex_pattern",
  "rune_literal",
  "char_literal",
  "character_literal",
  "jsx_text",
]);

interface Node {
  kind(): unknown;
  children(): Node[];
  range(): { start: { index: number }; end: { index: number } };
}

/** Comment and string ranges of a source file, as offsets; undefined for a file no grammar here reads. */
export function textRanges(path: string, source: string): [number, number][] | undefined {
  const ext = extname(path).toLowerCase();
  if ([".clj", ".cljs", ".cljc", ".edn"].includes(ext)) {
    return [...source.matchAll(/"(?:\\.|[^"\\])*"|;[^\n]*/g)].map((m) => [m.index, m.index + m[0].length]);
  }
  const script = SCRIPT[ext];
  const pack = script ? undefined : PACKS.find((p) => p.id === languageOfPath(path)?.id);
  if (!script && !pack) return undefined;
  const root = (script ? parse(script, source).root() : parseTree(pack as never, source)) as unknown as Node;
  const ranges: [number, number][] = [];
  const stack = [root];
  for (let node = stack.pop(); node; node = stack.pop()) {
    const kind = String(node.kind());
    if (kind.includes("comment") || TEXT_KINDS.has(kind)) {
      const r = node.range();
      ranges.push([r.start.index, r.end.index]);
    } else stack.push(...node.children());
  }
  return ranges;
}

export type LineType = "code" | "comment_or_string" | "document";

/** How each of the given 1-based lines of a file holds `name`: code when any whole-word use of it is outside text. */
export function lineTypes(
  path: string,
  source: string,
  name: string,
  lines: number[],
): Map<number, LineType> {
  const out = new Map<number, LineType>();
  if (DOCUMENTS.has(extname(path).toLowerCase())) {
    for (const line of lines) out.set(line, "document");
    return out;
  }
  const ranges = textRanges(path, source) ?? [];
  const starts = [0];
  for (let i = source.indexOf("\n"); i >= 0; i = source.indexOf("\n", i + 1)) starts.push(i + 1);
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const word = new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`, "g");
  for (const line of lines) {
    const from = starts[line - 1] ?? source.length;
    const text = source.slice(from, starts[line] ?? source.length);
    const code = [...text.matchAll(word)].some(
      (m) => !ranges.some(([a, b]) => from + m.index >= a && from + m.index < b),
    );
    out.set(line, code ? "code" : "comment_or_string");
  }
  return out;
}

/** `rg -n -w <name>` in `root`, with the names of the files as it prints them. */
export function grepLines(rg: string, root: string, name: string): { path: string; line: number }[] {
  const r = spawnSync(rg, ["-n", "-w", "-F", "--null", "--no-heading", "--color", "never", "-e", name, "."], {
    argv0: "rg",
    cwd: root,
    encoding: "utf8",
    maxBuffer: 512 * 1024 * 1024,
  });
  if (r.status !== 0 && r.status !== 1) throw new Error("rg failed");
  return r.stdout.split("\n").flatMap((row) => {
    const nul = row.indexOf("\0");
    if (nul < 0) return [];
    const line = Number.parseInt(row.slice(nul + 1), 10);
    return [{ path: row.slice(0, nul).replace(/^\.\//, ""), line }];
  });
}

export interface NameScore {
  code_lines: number;
  covered: number;
  score: number | null;
  comment_or_string_lines: number;
  document_lines: number;
  definitions: number;
  /** Missed code lines that are an import or a re-export. */
  missed_import_lines: number;
}

export function scoreName(store: Store, rg: string, root: string, name: string): NameScore {
  const answer = graphAnswer(store, name);
  const score: NameScore = {
    code_lines: 0,
    covered: 0,
    score: null,
    comment_or_string_lines: 0,
    document_lines: 0,
    definitions: answer.definitions.length,
    missed_import_lines: 0,
  };
  const byFile = new Map<string, number[]>();
  for (const hit of grepLines(rg, root, name)) {
    const lines = byFile.get(hit.path) ?? [];
    lines.push(hit.line);
    byFile.set(hit.path, lines);
  }
  for (const [path, lines] of byFile) {
    const source = readFileSync(join(root, path), "utf8");
    const text = source.split("\n");
    for (const [line, type] of lineTypes(path, source, name, lines)) {
      if (type === "document") score.document_lines++;
      else if (type === "comment_or_string") score.comment_or_string_lines++;
      else {
        score.code_lines++;
        if (covers(answer, path, line)) score.covered++;
        else if (/^\s*(import\b|export\s+(type\s+)?\{|export\s+\*|use\s)/.test(text[line - 1] ?? "")) {
          score.missed_import_lines++;
        }
      }
    }
  }
  if (score.code_lines > 0) score.score = score.covered / score.code_lines;
  return score;
}

export interface Completeness {
  names: number;
  code_lines: number;
  covered: number;
  pooled: number | null;
  bar: number;
  passed: 0 | 1;
  comment_or_string_lines: number;
  document_lines: number;
  missed_import_lines: number;
}

/** All covered lines over all code lines of every name. */
export function pool(scores: NameScore[]): Completeness {
  const sum = (key: keyof NameScore): number => scores.reduce((n, s) => n + (s[key] ?? 0), 0);
  const code = sum("code_lines");
  const pooled = code > 0 ? sum("covered") / code : null;
  return {
    names: scores.length,
    code_lines: code,
    covered: sum("covered"),
    pooled,
    bar: COMPLETENESS_BAR,
    passed: (pooled ?? 0) >= COMPLETENESS_BAR ? 1 : 0,
    comment_or_string_lines: sum("comment_or_string_lines"),
    document_lines: sum("document_lines"),
    missed_import_lines: sum("missed_import_lines"),
  };
}
