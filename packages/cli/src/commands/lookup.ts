import {
  type CodePlumbPaths,
  ensureDataDir,
  heal,
  LONG_CREATE_WAIT_MS,
  openStore,
  refreshWorking,
  resetStaleStore,
  resolvePaths,
  type Store,
} from "@codeplumb/core";

/** Resolves paths, brings the main graph to HEAD and the working layer to the tree, then opens the store. */
export async function openFresh(cwd: string): Promise<{ paths: CodePlumbPaths; store: Store }> {
  const paths = resolvePaths(cwd);
  resetStaleStore(paths);
  ensureDataDir(paths);
  const open = (): Store =>
    openStore(paths.dbPath, {
      overlayPath: paths.overlayPath,
      repo: paths.repo,
      createWaitMs: LONG_CREATE_WAIT_MS,
    });
  open().close(); // `heal` opens the store itself: wait here for another process that is creating it
  await heal(paths);
  await refreshWorking(paths);
  return { paths, store: open() };
}

/** Fixed-width, left-aligned table without colors (identical on a TTY and in a pipe). */
export function table(headers: string[], rows: string[][]): string {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)));
  const line = (cells: string[]) =>
    cells
      .map((c, i) => c.padEnd(widths[i] as number))
      .join("  ")
      .trimEnd();
  return `${[line(headers), ...rows.map(line)].join("\n")}\n`;
}
