import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { indexRepo } from "../indexer.js";
import { type CodePlumbPaths, resolvePaths } from "../paths/index.js";
import { openStore, type Store } from "../store/index.js";
import { buildHistory, type History, type HistoryStep } from "./testkit.js";

export interface IndexedHistory extends History {
  paths: CodePlumbPaths;
  store: Store;
}

/** A temporary git repository from `steps` (see `buildHistory`), indexed at its current `HEAD` into a temporary data directory. */
export async function buildIndexedHistory(steps: readonly HistoryStep[]): Promise<IndexedHistory> {
  const h = buildHistory(steps);
  const data = mkdtempSync(join(tmpdir(), "codeplumb-origin-data-"));
  const paths = resolvePaths(h.dir, { HOME: join(data, "home"), CLAUDE_PLUGIN_DATA: data });
  await indexRepo(paths, { layer: "main" });
  const store = openStore(paths.dbPath);
  return {
    ...h,
    paths,
    store,
    cleanup: () => {
      store.close();
      rmSync(data, { recursive: true, force: true });
      h.cleanup();
    },
  };
}

const STRIP = `export function strip(s: string): string {
  const t = s.trim();
  return t.replace(/\\s+/g, " ");
}
`;
const FOLD = `import { strip } from "./strip";
export function fold(s: string): string {
  const t = strip(s);
  return t.toLowerCase();
}
`;
const NORMALIZE = `import { fold } from "./fold";
export function normalize(s: string): string {
  const t = fold(s);
  return t.normalize("NFKD");
}
`;
const SLUG = `import { normalize } from "./normalize";
export function slugify(input: string): string {
  const base = normalize(input);
  const words = base.split(" ");
  const joined = words.join("-");
  return joined;
}
`;

/** The files of a small text project: `slugify` calls `normalize`, which calls `fold`, which calls `strip` (hops 1 to 3). */
export const CHAIN_FILES: Record<string, string> = {
  "src/strip.ts": STRIP,
  "src/fold.ts": FOLD,
  "src/normalize.ts": NORMALIZE,
  "src/slug.ts": SLUG,
};

/** Replaces one line of a file text; throws when it is not there. */
export function replaceLine(text: string, from: string, to: string): string {
  if (!text.includes(from)) throw new Error(`missing line: ${from}`);
  return text.replace(from, to);
}
