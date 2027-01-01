import {
  type CodePlumbPaths,
  cleanUntrustedText,
  type IndexResult,
  NotAGitRepoError,
  resolvePaths,
  type SkippedRule,
} from "@codeplumb/core";

export const EXIT_OK = 0;
export const EXIT_ERROR = 1;
export const EXIT_NOT_A_REPO = 2;
/** `codeplumb upload` only: the server refused with a 402; the last stderr line is `<code>: <its message>`. */
export const EXIT_REFUSED = 3;

/** The `--workspace` option text shared by `init`, `index`, `heal` and `map` (spec section 10). */
export const WORKSPACE_FLAG: [string, string] = [
  "--workspace <file>",
  "use this codeplumb-workspace.json instead of looking for one above the repo",
];

/** `resolvePaths` for the current directory, with the workspace file given by `--workspace` (else discovered). */
export function resolveCliPaths(opts: { workspace?: string }): CodePlumbPaths {
  return resolvePaths(process.cwd(), process.env, { workspaceFile: opts.workspace });
}

/** Maps a thrown error to a message on stderr and an exit code (2 = not a git repo, 1 = anything else). */
export function fail(err: unknown): number {
  if (err instanceof NotAGitRepoError) {
    process.stderr.write(`codeplumb: ${err.message}\n`);
    return EXIT_NOT_A_REPO;
  }
  process.stderr.write(`codeplumb: ${err instanceof Error ? err.message : String(err)}\n`);
  return EXIT_ERROR;
}

/** `, 3 of 4 shards` for a language that ran several shards; nothing for one (the line is unchanged). */
function shardNote(p: { shards?: { ok: number; failed: number }; skipped?: number }): string {
  const total = (p.shards?.ok ?? 0) + (p.shards?.failed ?? 0);
  return p.shards && total > 1
    ? `, ${p.shards.ok} of ${total} shards${p.skipped ? `, ${p.skipped} left out` : ""}`
    : "";
}

const inferredEdges = (n: number): string => `${n} inferred edge${n === 1 ? "" : "s"}`;

/** What an indexer's status must say when some of its files kept inferred edges: `ok` alone would claim too much. */
function keptNote(kept: number | undefined): string {
  return kept ? `, ${inferredEdges(kept)} kept where the index did not resolve the reference` : "";
}

/** At most this many files with a parse error are named under the count; the rest are counted. */
export const PARSE_ERROR_FILES_SHOWN = 10;

/** One indented line per file that did not parse (first ones only), so the count is never anonymous. */
function parseErrorLines(r: IndexResult): string[] {
  const shown = r.parseErrors.slice(0, PARSE_ERROR_FILES_SHOWN);
  const lines = shown.map(
    (e) =>
      `    ${cleanUntrustedText(e.file, 300).replace(/\s+/g, " ")} (${e.errors.length} error${e.errors.length === 1 ? "" : "s"})`,
  );
  const more = r.parseErrors.length - shown.length;
  return more > 0 ? [...lines, `    and ${more} more`] : lines;
}

/** The command that runs the recipe rules of a layer again. */
export const reindexCommand = (layer: SkippedRule["layer"]): string =>
  layer === "working" ? "codeplumb index --layer working" : "codeplumb index";

/** The rules skipped for lack of time, each with the way to index again; nothing when none were. */
function timedOutLines(r: IndexResult): string[] {
  const rules = r.timedOutRules ?? [];
  if (rules.length === 0) return [];
  const repos = new Set(rules.map((t) => t.repo)).size > 1;
  return [
    `  rules skipped: ${rules.length} (out of time, so their results may be incomplete)`,
    ...rules.map((t) => `    ${repos ? `${cleanUntrustedText(t.repo, 100)}: ` : ""}${t.rule} (${t.why})`),
    ...[...new Set(rules.map((t) => reindexCommand(t.layer)))].map((c) => `    index again: ${c}`),
  ];
}

export function summaryLines(r: IndexResult, dataDir: string): string[] {
  return [
    `Indexed ${r.files} files in ${r.ms} ms`,
    `  symbols:       ${r.symbols}`,
    `  function-like: ${r.functionLike}`,
    `  edges:         ${r.edges}`,
    `  unresolved:    ${r.unresolved.length}`,
    `  parse errors:  ${r.parseErrors.length}`,
    ...parseErrorLines(r),
    ...timedOutLines(r),
    ...(r.scip
      ? [
          `  scip:          ${r.scip.documents} documents, ${r.scip.edges} edges, ${r.scip.unmapped} unmapped, ${r.scip.otherRefs} other references, ${r.scip.stale} stale${r.scip.overlap > 0 ? `, ${r.scip.overlap} overlapping` : ""}, ${r.scip.memberRefs} member references, ${r.scip.external} external, ${r.scip.unmodeled} unmodeled${r.scip.kept > 0 ? `, ${inferredEdges(r.scip.kept)} kept (not resolved by the index)` : ""}`,
        ]
      : []),
    ...(r.precise ?? []).map(
      (p) => `  precise:       ${p.lang} ${p.status} (${p.ms} ms${shardNote(p)})${keptNote(p.kept)}`,
    ),
    `  data:          ${dataDir}`,
  ];
}

/** The stderr lines about the repo's recipe that `init` and `index` print (spec section 5). */
export function recipeLines(r: IndexResult): string[] {
  return r.recipeNotes;
}

/** Writes to stdout, ignoring EPIPE so `| head` does not crash the process. */
export function writeStdout(text: string): void {
  process.stdout.on("error", (e: NodeJS.ErrnoException) => {
    if (e.code !== "EPIPE") throw e;
  });
  process.stdout.write(text);
}

/** What `usage` and `backlog` say when a schema reset kept their rows and nothing has created the new index yet. */
export const KEPT_ROWS_WAITING =
  "The index is waiting to be rebuilt after an upgrade. The usage log and backlog are kept and show again after codeplumb init.";
