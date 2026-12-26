import { spawn } from "node:child_process";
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
import { fileURLToPath, pathToFileURL } from "node:url";
import { indexRepo, resolvePaths } from "@codeplumb/core";
import { build } from "tsup";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { expectWithinHookBudget } from "./testkit.js";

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
let bundleDir: string;
let cli: string;
const fixtureDir = join(repoRoot, "fixtures/overlay-groups");
const EDIT = readFileSync(join(fixtureDir, "invoice.edited.txt"), "utf8");

/** Whether the committed rules.json gives `Orders` `mode: "block"`. */
let withMode = true;

/** Loaded before the hook: `fetch` and every way to open a socket throw, and leave a note in `NET_LOG`. */
const PRELOAD = `
import net from "node:net";
import { appendFileSync } from "node:fs";
const refuse = (what) => () => {
  appendFileSync(process.env.NET_LOG, what + "\\n");
  throw new Error("network is off: " + what);
};
globalThis.fetch = refuse("fetch");
net.connect = refuse("net.connect");
net.createConnection = refuse("net.createConnection");
net.Socket.prototype.connect = refuse("net.Socket.connect");
`;

/** Commits a version 2 rules.json with the fixture's two groups; `Orders` blocks only when `block` is set. */
function commitRules(block: boolean): void {
  const groups = (JSON.parse(readFileSync(join(fixtureDir, "groups.json"), "utf8")) as { id: string }[]).map(
    (g) => (g.id === "orders" && block ? { ...g, mode: "block" } : g),
  );
  mkdirSync(join(fx.dir, ".codeplumb"), { recursive: true });
  writeFileSync(
    join(fx.dir, ".codeplumb/rules.json"),
    JSON.stringify({ version: 2, groups, checks: { cycles: "warn", crossings: "warn" } }),
  );
  fx.git(["add", "-A", "-f"]);
  fx.git(["commit", "-q", "-m", "rules"]);
}

let fx: MaterializedFixture;
let work: string;
let env: NodeJS.ProcessEnv;
let preload: string;
let netLog: string;

// The real CLI entry, built from source into a temp folder (as the other command tests do), so it is never stale.
beforeAll(async () => {
  bundleDir = mkdtempSync(join(tmpdir(), "codeplumb-required-bundle-"));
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
}, 120_000);
afterAll(() => rmSync(bundleDir, { recursive: true, force: true }));
beforeEach(async () => {
  work = mkdtempSync(join(tmpdir(), "codeplumb-required-e2e-"));
  preload = join(work, "no-network.mjs");
  netLog = join(work, "net.log");
  writeFileSync(preload, PRELOAD);
  env = {
    ...process.env,
    HOME: join(work, "home"),
    CLAUDE_PLUGIN_DATA: join(work, "data"),
    NET_LOG: netLog,
    NODE_OPTIONS: `--import ${pathToFileURL(preload).href}`,
  };
  fx = await materializeFixture("overlay-groups");
  commitRules(withMode);
  const paths = resolvePaths(fx.dir, env);
  await indexRepo(paths, { layer: "main" });
});
afterEach(async () => {
  await fx?.cleanup();
  rmSync(work, { recursive: true, force: true });
});

/** Runs `node dist/cli.js hook <name>` in the fixture with `input` on stdin. */
function hook(name: string, input: object): Promise<{ out: string; ms: number; code: number | null }> {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn("node", [cli, "hook", name], { cwd: fx.dir, env });
    let out = "";
    child.stdout.on("data", (d: Buffer) => {
      out += d.toString();
    });
    child.on("close", (code) => resolve({ out, ms: Date.now() - t0, code }));
    child.stdin.end(JSON.stringify(input));
  });
}

/**
 * The hook's own verdict on its 1,500 ms budget: `codeplumb hook` races its work against a timer started when the
 * hook begins, answers with an empty pass when the timer wins and writes "budget of N ms exceeded" to `hooks.log`.
 * The time a test measures from outside also holds the start-up of `node` and the bundle, which a busy machine
 * stretches without any work of the hook being slow, so the test asks the hook (and checks that it printed its
 * findings, which it does only when its work won the race) instead of timing the process.
 */
function budgetOverruns(): string[] {
  try {
    return readFileSync(join(resolvePaths(fx.dir, env).logsDir, "hooks.log"), "utf8")
      .split("\n")
      .filter((l) => l.includes("budget of"));
  } catch {
    return []; // no log file: the hook logged nothing
  }
}

let editNo = 0;
const edited = (session: string) => {
  // Each round changes the function (a comment-only edit would add no catch, spec section 14).
  editNo++;
  writeFileSync(join(fx.dir, "src/orders/invoice.ts"), EDIT.replace("a + b", `a + b + ${editNo}`));
  return {
    session_id: session,
    cwd: fx.dir,
    tool_name: "Write",
    tool_input: { file_path: join(fx.dir, "src/orders/invoice.ts") },
  };
};

/** The agent edits again and the turn ends, three times in one turn: the third Stop is past the re-prompt cap. */
async function threeStops(session = "req"): Promise<{ out: string; ms: number; code: number | null }[]> {
  const stops: { out: string; ms: number; code: number | null }[] = [];
  for (const active of [false, true, true]) {
    const post = await hook("post-tool-use", edited(session));
    expect(post.code).toBe(0);
    expect(post.out).toBe("");
    stops.push(await hook("stop", { session_id: session, cwd: fx.dir, stop_hook_active: active }));
  }
  return stops;
}

/** The wall-time limit of the hook, asserted at each of the three stops: best of three whole turns, no-op start-up off. */
async function expectStopsInBudget(first: { ms: number }[]): Promise<void> {
  const runs = [first, await threeStops("req-b"), await threeStops("req-c")];
  for (const [i] of first.entries())
    await expectWithinHookBudget(
      runs.map((r) => r[i]?.ms ?? Number.POSITIVE_INFINITY),
      async () => (await hook("stop", {})).ms,
    );
}

const LINE = /^CodePlumb: .* does not list\.( \(Required in CI\))?$/;

describe("Required in CI in the built hooks", () => {
  it("group mode block: marker on stops 1 and 2, CI line on stop 3", async () => {
    withMode = true;
    const [s1, s2, s3] = await threeStops();
    for (const s of [s1, s2]) {
      expect(s?.code).toBe(0);
      const j = JSON.parse(s?.out ?? "") as { decision: string; reason: string };
      expect(j.decision).toBe("block");
      expect(j.reason).toMatch(
        /^CodePlumb turn-end check found 1 issue\(s\)\. Fix them or say why they are intended:\n/,
      );
      const lines = j.reason.split("\n").slice(1);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(LINE);
      expect(lines[0]).toMatch(/ \(Required in CI\)$/);
    }
    expect(s3?.code).toBe(0);
    const ctx = JSON.parse(s3?.out ?? "") as { hookSpecificOutput: { additionalContext: string } };
    expect(JSON.stringify(ctx)).not.toContain('"decision"');
    expect(
      ctx.hookSpecificOutput.additionalContext.startsWith(
        "CodePlumb: 1 finding(s) marked Required in CI will fail this pull request's CodePlumb check until fixed or waived.\n",
      ),
    ).toBe(true);
    await expectStopsInBudget([s1, s2, s3] as { ms: number }[]);
    expect(budgetOverruns()).toEqual([]);
    expect(existsSync(netLog)).toBe(false);
    process.stdout.write(`E2E stops:\n${[s1, s2, s3].map((s) => s?.out.trim()).join("\n")}\n`);
  }, 120_000);

  it("no mode: no marker, no CI line", async () => {
    withMode = false;
    // beforeEach committed the file with the mode; commit the same file again without it, then index.
    commitRules(false);
    const stops = await threeStops();
    for (const s of stops) {
      expect(s.code).toBe(0);
      expect(s.out).not.toContain("Required in CI");
    }
    expect(stops[0]?.out).toContain('"decision":"block"');
    expect(stops[2]?.out).not.toContain('"decision"');
    await expectStopsInBudget(stops);
    expect(budgetOverruns()).toEqual([]);
  }, 120_000);
});
