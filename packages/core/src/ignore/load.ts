import fs from "node:fs";
import path from "node:path";
import {
  emptyIgnores,
  IGNORE_FILE,
  type IgnoreEntry,
  type IgnoreKind,
  type Ignores,
  IgnoresSchema,
} from "./schema.js";

export interface LoadedIgnores {
  ignores: Ignores;
  errors: string[];
}

const cache = new Map<string, { mtimeMs: number; size: number; result: LoadedIgnores }>();

export function ignorePath(root: string): string {
  return path.join(root, IGNORE_FILE);
}

/**
 * Reads `<root>/.codeplumb/ignore.json`. A missing file gives no entries and no errors; an invalid file gives no
 * entries and one error string. Never throws. Cached by mtime and size.
 */
export function loadIgnores(root: string): LoadedIgnores {
  const file = ignorePath(root);
  let st: fs.Stats;
  try {
    st = fs.statSync(file);
  } catch {
    cache.delete(file);
    return { ignores: emptyIgnores(), errors: [] };
  }
  const hit = cache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.result;
  const result = parse(file);
  cache.set(file, { mtimeMs: st.mtimeMs, size: st.size, result });
  return result;
}

const bad = (msg: string): LoadedIgnores => ({
  ignores: emptyIgnores(),
  errors: [`${IGNORE_FILE}: ${msg}`],
});

const unreadable = (e: unknown): LoadedIgnores =>
  bad(`cannot read or parse (${e instanceof Error ? e.message : String(e)})`);

function parse(file: string): LoadedIgnores {
  try {
    return parseIgnores(fs.readFileSync(file, "utf8"));
  } catch (e) {
    return unreadable(e);
  }
}

/** The entries of an ignore file given as text (a committed copy); invalid text gives no entries and one error. */
export function parseIgnores(text: string): LoadedIgnores {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (e) {
    return unreadable(e);
  }
  const r = IgnoresSchema.safeParse(json);
  if (!r.success) {
    const i = r.error.issues[0];
    return bad(i ? `${i.path.join(".") || "(root)"}: ${i.message}` : "invalid");
  }
  return { ignores: r.data, errors: [] };
}

/** Writes the file with stable key order (entries sorted by glob), 2-space indent and a trailing newline. */
export function writeIgnores(root: string, ignores: Ignores): void {
  const r = IgnoresSchema.parse(ignores);
  const entries = [...r.entries]
    .sort((a, b) => (a.glob < b.glob ? -1 : a.glob > b.glob ? 1 : 0))
    .map((e: IgnoreEntry) => ({ glob: e.glob, kind: e.kind, reason: e.reason, source: e.source }));
  const file = ignorePath(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ version: r.version, entries }, null, 2)}\n`);
  cache.delete(file);
}

/** Entry counts per kind, in schema order, kinds with no entry left out. */
export function ignoreCounts(ignores: Ignores): [IgnoreKind, number][] {
  const m = new Map<IgnoreKind, number>();
  for (const e of ignores.entries) m.set(e.kind, (m.get(e.kind) ?? 0) + 1);
  return [...m.entries()];
}
