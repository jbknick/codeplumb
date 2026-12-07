import { type HealthScope, type HealthSnapshot, healthOfCheckout } from "@codeplumb/core";
import type { Command } from "commander";
import { openFresh } from "./lookup.js";
import { EXIT_ERROR, EXIT_OK, fail, writeStdout } from "./shared.js";

const SCOPE_KINDS: readonly HealthScope["kind"][] = ["repo", "workspace", "group"];

const HEADERS = ["KIND", "ID", "FUNCTIONS", "DUP", "CROSS_OUT", "CROSS_IN", "HUBS", "MAX_FAN_IN"];
/** The first two columns are text (left aligned); the others are numbers (right aligned). */
const TEXT_COLUMNS = 2;

/** `0.0341` as `3.4%`. */
const percent = (rate: number): string => `${(rate * 100).toFixed(1)}%`;

/** One row per scope; widths follow the longest value of each column, and the line has no trailing spaces. */
export function formatHealth(scopes: readonly HealthScope[]): string {
  const rows = scopes.map((s) => [
    s.kind,
    s.id,
    String(s.metrics.functions),
    percent(s.metrics.dup_rate),
    String(s.metrics.cross_out),
    String(s.metrics.cross_in),
    String(s.metrics.hubs),
    String(s.metrics.max_fan_in),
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

/** The snapshot as `--json` prints it: two-space indent, trailing newline. */
export const healthJson = (snapshot: HealthSnapshot): string => `${JSON.stringify(snapshot, null, 2)}\n`;

export function registerHealth(program: Command): void {
  program
    .command("health")
    .description(
      "Print duplication, coupling and hub numbers for the repo, each workspace and each group, from the local index; the same index prints the same bytes",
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
          const shown =
            scope === undefined
              ? snapshot
              : { ...snapshot, scopes: snapshot.scopes.filter((s) => s.kind === scope) };
          writeStdout(opts.json ? healthJson(shown) : formatHealth(shown.scopes));
        } finally {
          store.close();
        }
        process.exitCode = EXIT_OK;
      } catch (err) {
        process.exitCode = fail(err);
      }
    });
}
