/**
 * Cold-index benchmark (issue #22): `codeplumb init` on a big repo from a fresh data directory, in precise mode.
 *
 * Usage: pnpm build && pnpm tsx evals/bench/cold-index.ts <repo-dir>... [--runs 3] [--no-precise]
 *
 * <repo-dir> is a working copy; copy a pinned clone (`pnpm eval:clone`) somewhere scratch first, because the SCIP
 * indexers may write into the tree. Each run uses a fresh CLAUDE_PLUGIN_DATA and runs the built CLI under
 * `/usr/bin/time -l` (macOS) for peak RSS. `init` never calls a model, so it is the deterministic index only.
 * Prints one JSON row per run plus a median row per repo on stdout, with the machine and load average on stderr.
 * Own share = total wall minus the sum of the `precise:` result lines (the indexers run one after another).
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { cpus, loadavg, tmpdir, totalmem } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const cli = join(root, "plugin", "dist", "cli.js");
const args = process.argv.slice(2);
const flagValue = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const runs = Number(flagValue("--runs") ?? 3);
const noPrecise = args.includes("--no-precise");
const repos = args.filter((a, i) => !a.startsWith("--") && args[i - 1] !== "--runs");
if (repos.length === 0) throw new Error("usage: cold-index.ts <repo-dir>... [--runs 3] [--no-precise]");

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length === 0 ? 0 : (s[Math.floor((s.length - 1) / 2)] as number);
};

process.stderr.write(
  `machine: ${cpus()[0]?.model}, ${cpus().length} cores, ${Math.round(totalmem() / 2 ** 30)} GiB, node ${process.version}, ${process.platform}\n`,
);

for (const repo of repos.map((r) => resolve(r))) {
  const rows: Record<string, unknown>[] = [];
  for (let i = 0; i < runs; i++) {
    const dataDir = mkdtempSync(join(tmpdir(), "codeplumb-cold-"));
    const load = loadavg()[0] as number;
    const t0 = performance.now();
    const r = spawnSync(
      "/usr/bin/time",
      ["-l", "node", cli, "init", ...(noPrecise ? ["--no-precise"] : [])],
      {
        cwd: repo,
        encoding: "utf8",
        env: { ...process.env, CLAUDE_PLUGIN_DATA: dataDir },
        maxBuffer: 2 ** 28,
      },
    );
    const totalMs = Math.round(performance.now() - t0);
    rmSync(dataDir, { recursive: true, force: true });
    const precise = [...r.stdout.matchAll(/precise:\s+(\S+) (.+?) \((\d+) ms\)/g)].map((m) => ({
      lang: m[1],
      status: m[2],
      ms: Number(m[3]),
    }));
    const notes = r.stderr
      .split("\n")
      .filter((l) => /^codeplumb: .*(failed|not found)/.test(l))
      .map((l) => l.slice(0, 200));
    const indexerMs = precise.reduce((n, p) => n + p.ms, 0);
    const rss = /(\d+)\s+maximum resident set size/.exec(r.stderr);
    // user+sys CPU seconds of the CodePlumb process tree: a load-independent cross-check on a busy machine.
    const cpu = /([\d.]+)\s+real\s+([\d.]+)\s+user\s+([\d.]+)\s+sys/.exec(r.stderr);
    rows.push({
      repo: basename(repo),
      run: i + 1,
      noPrecise,
      exit: r.status,
      files: Number(/Indexed (\d+) files/.exec(r.stdout)?.[1] ?? 0),
      totalMs,
      indexerMs,
      ownMs: totalMs - indexerMs,
      cpuSec: cpu ? Math.round((Number(cpu[2]) + Number(cpu[3])) * 10) / 10 : null,
      peakRssMiB: rss ? Math.round(Number(rss[1]) / 2 ** 20) : null,
      loadAtStart: Math.round(load * 100) / 100,
      loadAtEnd: Math.round((loadavg()[0] as number) * 100) / 100,
      precise,
      notes,
    });
    process.stdout.write(`${JSON.stringify(rows[i])}\n`);
  }
  const col = (k: string) => rows.map((x) => Number(x[k] ?? 0));
  process.stdout.write(
    `${JSON.stringify({
      repo: basename(repo),
      median: true,
      noPrecise,
      totalMs: median(col("totalMs")),
      indexerMs: median(col("indexerMs")),
      ownMs: median(col("ownMs")),
      peakRssMiB: median(col("peakRssMiB")),
    })}\n`,
  );
}
