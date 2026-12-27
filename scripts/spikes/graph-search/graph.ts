/** What a hook would answer for one symbol name: the definitions and the callers, as line ranges. */
import type { Store } from "../../../packages/core/src/index.js";

export interface Range {
  path: string;
  start: number;
  end: number;
}

export interface Answer {
  definitions: Range[];
  callers: Range[];
  /** Files that use the symbol from code outside every symbol (module level). */
  moduleCallers: { path: string; symbols: Range[] }[];
}

/**
 * Every symbol of that exact name, with every node that has an edge into it: what `nodeInfo` lists as its incoming
 * neighbors, less `contains` and `similar_to`, which are no use of the symbol.
 */
export function graphAnswer(store: Store, name: string): Answer {
  const files = new Map(store.effectiveFiles().map((f) => [f.id, f.path]));
  const symbols = store.effectiveSymbols();
  const byId = new Map(symbols.map((s) => [s.id, s]));
  const range = (s: (typeof symbols)[number]): Range => ({
    path: files.get(s.fileId) ?? "",
    start: s.startLine,
    end: s.endLine,
  });
  const named = symbols.filter((s) => s.name === name);
  const callers = new Set<string>();
  for (const s of named) {
    for (const e of store.effectiveEdges({ dst: s.id })) {
      if (e.kind !== "contains" && e.kind !== "similar_to") callers.add(e.src);
    }
  }
  const answer: Answer = { definitions: named.map(range), callers: [], moduleCallers: [] };
  for (const id of [...callers].sort()) {
    const symbol = byId.get(id);
    const path = files.get(id);
    if (symbol) answer.callers.push(range(symbol));
    else if (path !== undefined) {
      answer.moduleCallers.push({ path, symbols: symbols.filter((s) => s.fileId === id).map(range) });
    }
  }
  return answer;
}

const inside = (r: Range, path: string, line: number): boolean =>
  r.path === path && line >= r.start && line <= r.end;

/** Whether the answer leads to that line. A module-level caller covers only the lines outside every symbol of its file. */
export function covers(answer: Answer, path: string, line: number): boolean {
  if (answer.definitions.some((r) => inside(r, path, line))) return true;
  if (answer.callers.some((r) => inside(r, path, line))) return true;
  return answer.moduleCallers.some((f) => f.path === path && !f.symbols.some((r) => inside(r, path, line)));
}
