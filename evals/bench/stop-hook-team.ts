/**
 * Stop hook benchmark with a team cache (spec section 14): the whole hook, run 20 times on a turn that edited 5 files
 * of `fixtures/pnpm-turbo`, against a team cache of 200 open change sets (5,000 node rows and 20,000 reach rows).
 *
 * Usage: pnpm tsx evals/bench/stop-hook-team.ts [--json] [--runs 20] [--baseline]
 *
 * Each run records the 5 edits (the PostToolUse triggers, not timed) and then times one `node cli.js hook stop` child
 * process from spawn to exit, so the timing includes Node's start-up. The CLI is bundled from the current source into
 * a temp plugin home, so no build is needed. Prints the median and p95 wall time; with `--json` one line
 * `{ "median_ms": n, "p95_ms": n, "under_1500_ms": true | false }` on stdout. The machine is named on stderr. Exits 1
 * when a run printed no team line (the cache would not be read) or the p95 is not under the 1,500 ms budget.
 */
import { spawn } from "node:child_process";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { cpus, platform, release, tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import { runHook } from "../../packages/cli/src/hooks/entry.js";
import {
  indexRepo,
  openTeamCache,
  resolvePaths,
  seedTeamCache,
  teamCachePath,
} from "../../packages/core/src/index.js";
import { materializeFixture } from "../../packages/core/test/helpers/fixture.js";
import type { ChangeSet } from "../../packages/protocol/src/index.js";
import { bundlePlugin } from "../../scripts/testBundle.js";

const json = process.argv.includes("--json");
/** `--baseline`: the same turns with no team cache, to read the line's own cost off the difference. */
const baseline = process.argv.includes("--baseline");
const runsAt = process.argv.indexOf("--runs");
const runs = runsAt >= 0 ? Number(process.argv[runsAt + 1]) : 20;
const BUDGET_MS = 1500;
const SETS = 200;
const NODES_PER_SET = 25;
const REACH_PER_SET = 100;
const EDITED = [
  "packages/utils/src/slug.ts",
  "packages/utils/src/date.ts",
  "packages/db/src/queries.ts",
  "packages/db/src/schema.ts",
  "packages/ui/src/button.tsx",
];
const log = (s: string): void => void process.stderr.write(`${s}\n`);

/** 200 open change sets; every fifth touches one of the edited files, the rest touch files that are not edited. */
function changeSets(repo: string): ChangeSet[] {
  const out: ChangeSet[] = [];
  for (let i = 1; i <= SETS; i++) {
    const own = i % 5 === 0 ? (EDITED[(i / 5) % EDITED.length] as string) : `src/other/f${i}.ts`;
    const nodes = [`file:${repo}:${own}`];
    for (let k = 1; k < NODES_PER_SET; k++) nodes.push(`sym:${repo}:src/other/f${i}.ts#fn${k}`);
    const radius = Array.from({ length: REACH_PER_SET }, (_, k) => ({
      id: `sym:${repo}:src/far/g${i}.ts#fn${k}`,
      hop: 1 + (k % 4),
      tier: (["direct", "potential", "reachable"] as const)[k % 3] as "direct" | "potential" | "reachable",
      via_hub: false,
    }));
    out.push({
      id: `cs:pr:${repo}#${i}`,
      repo,
      source: "pr",
      state: i % 10 === 3 ? "merged" : "in_review",
      ref: `#${i}`,
      head_ref: `feat/change-${i}`,
      base_branch: "main",
      nodes,
      radius,
      estimated: false,
      owner: `dev${i % 17}`,
      title: `Change ${i}`,
      pr: i,
      head_sha: "7e3d9a1c5b8f20466d1ae9c3b7f45082d6c1e9ab",
      created_at: "2026-11-20T09:15:00.000Z",
      updated_at: "2026-11-20T09:15:12.000Z",
      links: [],
    });
  }
  return out;
}

function stopHook(cli: string, cwd: string, env: NodeJS.ProcessEnv, session: string) {
  return new Promise<{ out: string; ms: number }>((done) => {
    const t0 = performance.now();
    const child = spawn("node", [cli, "hook", "stop"], { cwd, env });
    let out = "";
    child.stdout.on("data", (d: Buffer) => {
      out += d.toString();
    });
    child.on("close", () => done({ out, ms: performance.now() - t0 }));
    child.stdin.end(JSON.stringify({ session_id: session, cwd }));
  });
}

const bundle = await bundlePlugin(["cli"]);
const data = mkdtempSync(join(tmpdir(), "codeplumb-stop-team-bench-"));
const fx = await materializeFixture("pnpm-turbo");
try {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: join(data, "home"), CLAUDE_PLUGIN_DATA: data };
  const paths = resolvePaths(fx.dir, env);
  await indexRepo(paths, { layer: "main" });
  if (!baseline) {
    const sets = join(data, "change-sets.json");
    writeFileSync(sets, JSON.stringify(changeSets(paths.repo)));
    seedTeamCache(teamCachePath(paths), sets);
    // `seedTeamCache` stamps a fixed pull time; a fresh one keeps the line free of the staleness suffix.
    const cache = openTeamCache(paths);
    cache.db.prepare("UPDATE meta SET value = ? WHERE key = 'pulled_at'").run(new Date().toISOString());
    cache.close();
  }

  const times: number[] = [];
  let note = "";
  for (let run = 0; run < runs; run++) {
    const session = `bench-${run}`;
    for (const rel of EDITED) {
      appendFileSync(join(fx.dir, rel), `\n// bench ${run}\n`);
      await runHook(
        "post-tool-use",
        [],
        fx.dir,
        env,
        () => undefined,
        JSON.stringify({
          session_id: session,
          cwd: fx.dir,
          tool_name: "Write",
          tool_input: { file_path: join(fx.dir, rel) },
        }),
      );
    }
    const r = await stopHook(join(bundle.home, "dist/cli.js"), fx.dir, env, session);
    times.push(r.ms);
    note = r.out;
  }
  if (!baseline && !/other open change/.test(note)) {
    log(`no team line in the last note: ${note}`);
    process.exitCode = 1;
  }
  const sorted = [...times].sort((a, b) => a - b);
  const at = (q: number): number =>
    sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)] as number;
  const median = at(0.5);
  const p95 = at(0.95);
  const under = p95 < BUDGET_MS;
  log(
    `machine: ${cpus()[0]?.model ?? "unknown cpu"} x${cpus().length}, ${Math.round(totalmem() / 2 ** 30)} GB, ${platform()} ${release()}, node ${process.version}`,
  );
  log(
    `${SETS} change sets, ${SETS * NODES_PER_SET} node rows, ${SETS * REACH_PER_SET} reach rows; ${EDITED.length} files edited; ${runs} runs`,
  );
  log(`median ${median.toFixed(0)} ms, p95 ${p95.toFixed(0)} ms (budget ${BUDGET_MS} ms)`);
  if (json)
    process.stdout.write(
      `${JSON.stringify({ median_ms: Math.round(median), p95_ms: Math.round(p95), under_1500_ms: under })}\n`,
    );
  if (!under) process.exitCode = 1;
} finally {
  rmSync(data, { recursive: true, force: true });
  await fx.cleanup();
  bundle.cleanup();
}
