import {
  fileSizesOfCheckout,
  type HealthScope,
  type HealthSnapshot,
  healthOfCheckout,
  type LocalSizeMetrics,
  scopeKey,
} from "@codeplumb/core";
import type { Command } from "commander";
import { openFresh } from "./lookup.js";
import { EXIT_ERROR, EXIT_OK, fail, writeStdout } from "./shared.js";

const SCOPE_KINDS: readonly HealthScope["kind"][] = ["repo", "workspace", "group"];

const HEADERS = [
  "KIND",
  "ID",
  "FUNCTIONS",
  "DUP",
  "CROSS_OUT",
  "CROSS_IN",
  "HUBS",
  "MAX_FAN_IN",
  "LARGE",
  "MAX LINES",
];
/** The first two columns are text (left aligned); the others are numbers (right aligned). */
const TEXT_COLUMNS = 2;

/** `0.0341` as `3.4%`. */
const percent = (rate: number): string => `${(rate * 100).toFixed(1)}%`;

/** One row per scope; widths follow the longest value of each column, and the line has no trailing spaces. */
export function formatHealth(
  scopes: readonly HealthScope[],
  sizes: ReadonlyMap<string, LocalSizeMetrics> = new Map(),
): string {
  const rows = scopes.map((s) => [
    s.kind,
    s.id,
    String(s.metrics.functions),
    percent(s.metrics.dup_rate),
    String(s.metrics.cross_out),
    String(s.metrics.cross_in),
    String(s.metrics.hubs),
    String(s.metrics.max_fan_in),
    String(sizes.get(scopeKey(s))?.large_files ?? 0),
    String(sizes.get(scopeKey(s))?.max_file_lines ?? 0),
  ]);
  const widths = HEADERS.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] as string).length)));
  const line = (cells: string[], header: boolean): string =>
    cells
      .map((c, i) =>
        i < TEXT_COLUMNS || header ? c.padEnd(widths[i] as number) : c.padStart(widths[i] as number),
      )
      .join("  ")
      .trimEnd();
  return `${[line(HEADERS, true), ...rows.map((r) => line(r, false))].join("\n")}\n`;
}

/**
 * The snapshot as `--json` prints it: two-space indent, trailing newline. Each scope gets a `local` object after its
 * `metrics` with the numbers that are not part of the uploaded record (`large_files`, `max_file_lines`).
 */
export const healthJson = (
  snapshot: HealthSnapshot,
  sizes: ReadonlyMap<string, LocalSizeMetrics> = new Map(),
): string => {
  const scopes = snapshot.scopes.map((s) => ({
    ...s,
    local: sizes.get(scopeKey(s)) ?? { large_files: 0, max_file_lines: 0 },
  }));
  return `${JSON.stringify({ ...snapshot, scopes }, null, 2)}\n`;
};

export function registerHealth(program: Command): void {
  program
    .command("health")
    .description(
      "Print duplication, coupling, hub and file-size numbers for the repo, each workspace and each group, from the local index; the same index prints the same bytes",
    )
    .option("--json", "print the snapshot as JSON")
    .option("--scope <kind>", "only rows of this kind: repo, workspace or group")
    .action(async (opts: { json?: boolean; scope?: string }) => {
      try {
        const scope = opts.scope as HealthScope["kind"] | undefined;
        if (scope !== undefined && !SCOPE_KINDS.includes(scope)) {
          process.stderr.write(`codeplumb: --scope must be one of ${SCOPE_KINDS.join(", ")}\n`);
          process.exitCode = EXIT_ERROR;
          return;
        }
        const { paths, store } = await openFresh(process.cwd());
        try {
          const snapshot = healthOfCheckout(store, paths.root);
          const sizes = fileSizesOfCheckout(store, paths.root);
          const shown =
            scope === undefined
              ? snapshot
              : { ...snapshot, scopes: snapshot.scopes.filter((s) => s.kind === scope) };
          writeStdout(opts.json ? healthJson(shown, sizes) : formatHealth(shown.scopes, sizes));
        } finally {
          store.close();
        }
        process.exitCode = EXIT_OK;
      } catch (err) {
        process.exitCode = fail(err);
      }
    });
}
