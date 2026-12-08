import { type CodePlumbPaths, type IndexResult, NotAGitRepoError, resolvePaths } from "@codeplumb/core";

export const EXIT_OK = 0;
export const EXIT_ERROR = 1;
export const EXIT_NOT_A_REPO = 2;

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
function shardNote(p: { shards?: { ok: number; failed: number } }): string {
  const total = (p.shards?.ok ?? 0) + (p.shards?.failed ?? 0);
  return p.shards && total > 1 ? `, ${p.shards.ok} of ${total} shards` : "";
}

export function summaryLines(r: IndexResult, dataDir: string): string[] {
  return [
    `Indexed ${r.files} files in ${r.ms} ms`,
    `  symbols:       ${r.symbols}`,
    `  function-like: ${r.functionLike}`,
    `  edges:         ${r.edges}`,
    `  unresolved:    ${r.unresolved.length}`,
    `  parse errors:  ${r.parseErrors.length}`,
    ...(r.scip
      ? [
          `  scip:          ${r.scip.documents} documents, ${r.scip.edges} edges, ${r.scip.unmapped} unmapped, ${r.scip.otherRefs} other references, ${r.scip.stale} stale${r.scip.overlap > 0 ? `, ${r.scip.overlap} overlapping` : ""}, ${r.scip.memberRefs} member references, ${r.scip.external} external, ${r.scip.unmodeled} unmodeled`,
        ]
      : []),
    ...(r.precise ?? []).map((p) => `  precise:       ${p.lang} ${p.status} (${p.ms} ms${shardNote(p)})`),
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
