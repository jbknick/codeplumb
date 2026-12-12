import fs from "node:fs";
import path from "node:path";
import { BASELINE_FILE, type Baseline, BaselineSchema } from "./schema.js";

const empty = (): Baseline => ({ version: 1, cycles: [], duplicates: [] });

/** Sorted, without repeats: the form that is written and compared. */
const norm = (keys: readonly string[]): string[] => [...new Set(keys)].sort();

/**
 * Reads the text of `.codeplumb/baseline.json`. Undefined gives an empty baseline; invalid JSON or an invalid shape
 * gives an empty baseline and an `error`. Never throws.
 */
export function parseBaseline(text: string | undefined): { baseline: Baseline; error?: string } {
  if (text === undefined) return { baseline: empty() };
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { baseline: empty(), error: "baseline.json is invalid: not JSON" };
  }
  const r = BaselineSchema.safeParse(json);
  if (!r.success) {
    const i = r.error.issues[0];
    const where = i && i.path.length > 0 ? `${i.path.join(".")}: ` : "";
    return { baseline: empty(), error: `baseline.json is invalid: ${where}${i?.message ?? "bad shape"}` };
  }
  return { baseline: { version: 1, cycles: norm(r.data.cycles), duplicates: norm(r.data.duplicates) } };
}

/** The exact text of the file for `b`: 2-space indent, trailing newline, keys sorted and unique. */
export function baselineText(b: Baseline): string {
  return `${JSON.stringify({ version: 1, cycles: norm(b.cycles), duplicates: norm(b.duplicates) }, null, 2)}\n`;
}

/** Writes `.codeplumb/baseline.json` under `root` (creating `.codeplumb/`). */
export function writeBaseline(root: string, b: Baseline): void {
  const file = path.join(root, BASELINE_FILE);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, baselineText(b));
}

/** True when the check's finding key is recorded: `cycle` looks in `cycles`, `duplicate` in `duplicates`. */
export function inBaseline(b: Baseline, check: string, key: string): boolean {
  if (check === "cycle") return b.cycles.includes(key);
  if (check === "duplicate") return b.duplicates.includes(key);
  return false;
}

/** Keys that `head` records and `base` lacks, sorted. */
export function baselineGrowth(base: Baseline, head: Baseline): { cycles: string[]; duplicates: string[] } {
  const grew = (b: readonly string[], h: readonly string[]): string[] => {
    const had = new Set(b);
    return norm(h).filter((k) => !had.has(k));
  };
  return { cycles: grew(base.cycles, head.cycles), duplicates: grew(base.duplicates, head.duplicates) };
}
