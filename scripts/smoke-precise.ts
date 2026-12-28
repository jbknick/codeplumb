// Smoke test of precise mode with a real scip-typescript on PATH, run by the `check` workflow after `pnpm build`:
// indexes a copy of fixtures/precise-unresolved and checks that the indexer ran, that an edge comes from its index and
// that the calls it cannot resolve are still there. `CODEPLUMB_BIN` points at another build.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const bin = process.env.CODEPLUMB_BIN ?? join(root, "plugin/bin/codeplumb");
const work = mkdtempSync(join(tmpdir(), "codeplumb-smoke-precise-"));
try {
  const repo = join(work, "precise-unresolved");
  cpSync(join(root, "fixtures/precise-unresolved"), repo, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  const r = spawnSync(bin, ["index", "--dump"], {
    cwd: repo,
    encoding: "utf8",
    env: { ...process.env, CLAUDE_PLUGIN_DATA: join(work, "data"), CODEPLUMB_PRECISE: "" },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /precise: +ts ok \(\d+ ms\), 3 inferred edges kept/);
  const { edges } = JSON.parse(r.stdout) as {
    edges: { src: string; dst: string; kind: string; source?: string }[];
  };
  const calls = edges
    .filter((e) => e.kind === "calls")
    .map((e) => `${e.src.split("#")[1]} > ${e.dst.split("#")[1]} ${e.source ?? "inferred"}`)
    .sort();
  assert.deepEqual(calls, [
    "gross > addTax inferred",
    "label > formatPrice inferred",
    "receipt > formatPrice inferred",
    "receipt > roundPrice scip",
  ]);
  process.stdout.write("precise smoke test passed\n");
} finally {
  rmSync(work, { recursive: true, force: true });
}
