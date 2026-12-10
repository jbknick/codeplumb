import {
  addIgnore,
  type CodePlumbPaths,
  cleanUntrustedText,
  IGNORE_KINDS,
  type Ignores,
  ignoreCounts,
  isIgnoreKind,
  loadConfig,
  loadIgnores,
  removeIgnore,
  resolvePaths,
} from "@codeplumb/core";
import type { Command } from "commander";
import { EXIT_ERROR, EXIT_OK, fail, writeStdout } from "./shared.js";

/** A plain-text table of the ignores: glob, kind, source, reason. Entries are untrusted data, so every cell is cleaned. */
export function ignoreTable(ignores: Ignores): string[] {
  if (ignores.entries.length === 0)
    return ["No ignores. Add one: codeplumb ignores add <glob> --kind <kind> --reason <text>"];
  const cells = ignores.entries.map((e) => [
    cleanUntrustedText(e.glob, 120),
    e.kind,
    e.source,
    cleanUntrustedText(e.reason, 120),
  ]);
  const head = ["glob", "kind", "source", "reason"];
  const width = head.map((h, i) => Math.max(h.length, ...cells.map((c) => (c[i] as string).length)));
  const line = (c: string[]) =>
    c
      .map((x, i) => x.padEnd(width[i] as number))
      .join("  ")
      .trimEnd();
  return [line(head), ...cells.map(line)];
}

/** The line `init` prints: entries per kind, and the hint when no agent reviewed the ignores. */
export function ignoreSummaryLine(ignores: Ignores): string {
  const counts = ignoreCounts(ignores);
  const parts = counts.length === 0 ? "none" : counts.map(([k, n]) => `${k} ${n}`).join(", ");
  const reviewed = ignores.entries.some((e) => e.source === "agent");
  return `Ignores: ${parts}${reviewed ? "" : ". Run /codeplumb:init in your agent to review ignores"}`;
}

function rootOf(): CodePlumbPaths {
  return resolvePaths(process.cwd());
}

export function registerIgnores(program: Command): void {
  const ignores = program
    .command("ignores")
    .description("List, add or remove the globs in .codeplumb/ignore.json that are not indexed");

  ignores
    .command("list", { isDefault: true })
    .description("Print the ignores: glob, kind, source, reason")
    .option("--json", "print the entries as JSON")
    .action((opts: { json?: boolean }) => {
      try {
        const { ignores: list, errors } = loadIgnores(rootOf().root);
        if (errors[0]) throw new Error(errors[0]);
        writeStdout(
          opts.json ? `${JSON.stringify(list.entries, null, 2)}\n` : `${ignoreTable(list).join("\n")}\n`,
        );
        process.exitCode = EXIT_OK;
      } catch (err) {
        process.exitCode = fail(err);
      }
    });

  ignores
    .command("add")
    .description(
      "Add a glob (validated; refused when it hides a manifest or over 60% of the indexable files)",
    )
    .argument("<glob>", "repo-relative glob, for example third_party/**")
    .requiredOption("--kind <kind>", IGNORE_KINDS.join(", "))
    .requiredOption("--reason <text>", "why these files are not indexed")
    .action((glob: string, opts: { kind: string; reason: string }) => {
      try {
        if (!isIgnoreKind(opts.kind)) throw new Error(`--kind must be one of ${IGNORE_KINDS.join(", ")}`);
        const paths = rootOf();
        const r = addIgnore(paths.root, loadConfig(paths), {
          glob,
          kind: opts.kind,
          reason: opts.reason,
          source: "user",
        });
        if (!r.ok) {
          process.stderr.write(`codeplumb: refused: ${cleanUntrustedText(r.reason, 300)}\n`);
          process.exitCode = EXIT_ERROR;
          return;
        }
        writeStdout(
          `Added ${cleanUntrustedText(glob, 120)} (${opts.kind}); it hides ${r.dropped} of ${r.total} indexable files. Run codeplumb index to apply.\n`,
        );
        process.exitCode = EXIT_OK;
      } catch (err) {
        process.exitCode = fail(err);
      }
    });

  ignores
    .command("remove")
    .description("Remove the entry with this glob")
    .argument("<glob>", "the glob as listed")
    .action((glob: string) => {
      try {
        if (!removeIgnore(rootOf().root, glob))
          throw new Error(`No ignore for ${cleanUntrustedText(glob, 120)}`);
        writeStdout(`Removed ${cleanUntrustedText(glob, 120)}.\n`);
        process.exitCode = EXIT_OK;
      } catch (err) {
        process.exitCode = fail(err);
      }
    });
}
