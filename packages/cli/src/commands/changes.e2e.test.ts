import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolvePaths, seedTeamCache } from "@codeplumb/core";
import { build } from "tsup";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// The flow is always: copy `fixtures/pnpm-turbo`, `codeplumb init`, `codeplumb index`, seed the cache, run `codeplumb changes`.
// `UPDATE_EXPECTED=1 pnpm vitest run packages/cli/src/commands/changes.e2e.test.ts` rewrites
// `fixtures/team-changesets/expected-changes.json` from the answer for `slug.ts`; without it the test compares.

interface MaterializedFixture {
  dir: string;
  git: (args: string[]) => string;
  cleanup(): Promise<void>;
}
const helperPath = "../../../core/test/helpers/fixture.js";
const { materializeFixture } = (await import(/* @vite-ignore */ helperPath)) as {
  materializeFixture: (name: string) => Promise<MaterializedFixture>;
};

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "../../../..");
const CHANGE_SETS = join(repoRoot, "fixtures/team-changesets/change-sets.json");
const EXPECTED = join(repoRoot, "fixtures/team-changesets/expected-changes.json");
const SLUG = "packages/utils/src/slug.ts";

let bundleDir: string;
let cli: string;
let fx: MaterializedFixture;
let data: string;

// The real CLI entry, built from source into a bundle the way the other command tests do.
beforeAll(async () => {
  bundleDir = mkdtempSync(join(tmpdir(), "codeplumb-changes-bundle-"));
  mkdirSync(join(bundleDir, ".claude-plugin"));
  copyFileSync(
    join(repoRoot, "plugin/.claude-plugin/plugin.json"),
    join(bundleDir, ".claude-plugin/plugin.json"),
  );
  symlinkSync(join(repoRoot, "node_modules"), join(bundleDir, "node_modules"), "dir");
  await build({
    entry: { cli: join(repoRoot, "packages/cli/src/main.ts") },
    outDir: join(bundleDir, "dist"),
    format: ["esm"],
    platform: "node",
    target: "node22",
    external: [
      "better-sqlite3",
      "sqlite-vec",
      "oxc-parser",
      "oxc-resolver",
      "@huggingface/transformers",
      "onnxruntime-node",
    ],
    esbuildOptions(o) {
      o.alias = {
        "@codeplumb/core": join(repoRoot, "packages/core/src/index.ts"),
        "@codeplumb/protocol": join(repoRoot, "packages/protocol/src/index.ts"),
      };
    },
    silent: true,
    dts: false,
    config: false,
  });
  cli = join(bundleDir, "dist/cli.js");
  fx = await materializeFixture("pnpm-turbo");
  fx.git(["remote", "add", "origin", "https://github.com/fixture/pnpm-turbo.git"]);
  data = mkdtempSync(join(tmpdir(), "codeplumb-changes-e2e-data-"));
}, 90_000);

afterAll(async () => {
  rmSync(bundleDir, { recursive: true, force: true });
  rmSync(data, { recursive: true, force: true });
  await fx?.cleanup();
});

function codeplumb(args: string[]) {
  const r = spawnSync("node", [cli, ...args], {
    cwd: fx.dir,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, HOME: join(data, "home"), CLAUDE_PLUGIN_DATA: data },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

/** The age of the cache depends on the clock; it is the one field that differs between runs. */
const fixAge = (text: string): string => text.replace(/"cache_age_s": \d+/, '"cache_age_s": 0');

describe("codeplumb changes, built, over the Team layer fixture", () => {
  it("answers for a file, a pull request and an unknown pull request, then for no cache", () => {
    expect(codeplumb(["init"]).code).toBe(0);
    expect(codeplumb(["index"]).code).toBe(0);
    const cache = join(
      resolvePaths(fx.dir, { ...process.env, HOME: join(data, "home"), CLAUDE_PLUGIN_DATA: data }).dataDir,
      "team-cache.db",
    );
    seedTeamCache(cache, CHANGE_SETS);

    const file = codeplumb(["changes", SLUG, "--json"]);
    expect(file.code).toBe(0);
    expect(file.err).toBe("");
    const got = fixAge(file.out);
    if (process.env.UPDATE_EXPECTED === "1") writeFileSync(EXPECTED, got);
    expect(got).toBe(readFileSync(EXPECTED, "utf8"));
    const answer = JSON.parse(file.out) as {
      changes: { ref: string; touches: string }[];
      collisions: { tier: string }[];
    };
    expect(answer.changes.filter((c) => c.touches === "node").map((c) => c.ref)).toEqual([
      "feat/slug-docs",
      "feat/slug-cache",
      "feat/slug-rename",
    ]);
    expect(answer.collisions.map((c) => c.tier)).toEqual(["direct", "direct", "direct"]);

    const pr = codeplumb(["changes", "pr:138", "--json"]);
    expect(pr.code).toBe(0);
    const prAnswer = JSON.parse(pr.out) as { changes: { ref: string; touches: string; tier: string }[] };
    expect(prAnswer.changes.map((c) => [c.ref, c.touches, c.tier])).toEqual([
      ["feat/slug-docs", "node", "direct"],
      ["feat/slug-rename", "node", "direct"],
      ["feat/queries", "radius", "potential"],
    ]);
    expect(prAnswer.changes.filter((c) => c.touches === "node")).toHaveLength(2);

    const unknown = codeplumb(["changes", "pr:999"]);
    expect(unknown.code).toBe(1);
    expect(unknown.err).toBe("no open change for pr:999\n");

    rmSync(cache, { force: true });
    for (const s of ["-wal", "-shm"]) rmSync(`${cache}${s}`, { force: true });
    expect(existsSync(cache)).toBe(false);
    const none = codeplumb(["changes", SLUG, "--json"]);
    expect(none.code).toBe(1);
    expect(none.err).toBe("No team cache. Run codeplumb team status --pull.\n");
  }, 90_000);
});
