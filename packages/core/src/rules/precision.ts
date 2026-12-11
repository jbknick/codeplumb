import { z } from "zod";
import type { Store } from "../store/index.js";
import table from "./precision.json" with { type: "json" };

/**
 * The edge-precision bar below which a block is not applied (spec section 14, "Precision bar"). The table ships with
 * the CLI; nothing in the target repo, the environment or a config file changes it.
 */
const PrecisionTableSchema = z
  .object({
    bar: z.number().min(0).max(1),
    languages: z.record(z.string(), z.number().min(0).max(1)),
    source: z.string().min(1),
  })
  .strict();

export interface PrecisionTable {
  bar: number;
  languages: Record<string, number>;
  source: string;
}

const BUNDLED: PrecisionTable = PrecisionTableSchema.parse(table);

export function precisionTable(): PrecisionTable {
  return BUNDLED;
}

/** The measured edge precision of a language, `undefined` when it has no row. */
export function precisionOf(lang: string, t: PrecisionTable = precisionTable()): number | undefined {
  return Object.hasOwn(t.languages, lang) ? t.languages[lang] : undefined;
}

/** `undefined` at or above the bar, else the note that says the block was not applied. */
export function blockNote(lang: string, t: PrecisionTable = precisionTable()): string | undefined {
  const p = precisionOf(lang, t);
  if (p !== undefined && p >= t.bar) return undefined;
  return `block not applied: ${lang} edge precision ${p === undefined ? "unknown" : String(p)} is below ${String(t.bar)}`;
}

/** The languages of the main layer's live files, sorted. */
export function indexedLangs(store: Store): string[] {
  const rows = store.db
    .prepare("SELECT DISTINCT lang FROM files WHERE layer = 'main' AND deleted = 0 ORDER BY lang")
    .all() as { lang: string }[];
  return rows.map((r) => r.lang);
}

/** Notes (one per language) when `langs` is not empty and every language is below the bar; else `undefined`. */
export function blockRefusal(
  langs: readonly string[],
  t: PrecisionTable = precisionTable(),
): string[] | undefined {
  if (langs.length === 0) return undefined;
  const notes = langs.map((l) => blockNote(l, t));
  if (notes.some((n) => n === undefined)) return undefined;
  return notes as string[];
}
