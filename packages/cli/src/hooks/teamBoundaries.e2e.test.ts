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
import { type Group, indexRepo, resolvePaths } from "@codeplumb/core";
import { build } from "tsup";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { seedTeamCache } from "../testing/teamCacheSeed.js";
import { expectWithinHookBudget } from "./testkit.js";

interface MaterializedFixture {
  dir: string;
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
const TEAM = JSON.parse(readFileSync(join(fixtureDir, "groups.json"), "utf8")) as Group[];
const TEAM_LINE =
  "CodePlumb: totalDue (src/orders/invoice.ts:3) in team group `Orders` (rule `orders`) uses formatPrice (src/catalog/price.ts:1) in team group `Catalog`, which `Orders` does not list.";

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

let fx: MaterializedFixture;
let work: string;
let env: NodeJS.ProcessEnv;
let preload: string;
let netLog: string;

// The real CLI entry, built from source into a temp folder (as the other command tests do), so it is never stale.
beforeAll(async () => {
  bundleDir = mkdtempSync(join(tmpdir(), "codeplumb-boundaries-bundle-"));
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
}, 60_000);
afterAll(() => rmSync(bundleDir, { recursive: true, force: true }));
beforeEach(async () => {
  work = mkdtempSync(join(tmpdir(), "codeplumb-team-boundaries-e2e-"));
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
  const paths = resolvePaths(fx.dir, env);
  await indexRepo(paths, { layer: "main" });
  seedTeamCache(paths, TEAM);
});
afterEach(async () => {
  await fx?.cleanup();
  rmSync(work, { recursive: true, force: true });
});

/** Runs `node dist/cli.js hook <name>` in the fixture with `input` on stdin. */
function hook(name: string, input: object): Promise<{ out: string; ms: number }> {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn("node", [cli, "hook", name], { cwd: fx.dir, env });
    let out = "";
    child.stdout.on("data", (d: Buffer) => {
      out += d.toString();
    });
    child.on("close", () => resolve({ out, ms: Date.now() - t0 }));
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

const edited = (attempt = 0, session = false) => {
  // Each attempt is new work (a changed file, its own session), so a repeat does not skip what the first one did.
  writeFileSync(
    join(fx.dir, "src/orders/invoice.ts"),
    attempt === 0 ? EDIT : `${EDIT}// attempt ${attempt}\n`,
  );
  return {
    ...(session ? { session_id: `e2e-${attempt}` } : {}),
    cwd: fx.dir,
    tool_name: "Write",
    tool_input: { file_path: join(fx.dir, "src/orders/invoice.ts") },
  };
};

describe("team boundaries in the built hooks, with the network off", () => {
  it("the preload makes fetch and net connect throw", async () => {
    const out = await new Promise<string>((resolve) => {
      const child = spawn(
        "node",
        [
          "-e",
          `try { fetch("http://127.0.0.1:9"); } catch (e) { console.log(e.message); } try { require("node:net").connect(9, "127.0.0.1"); } catch (e) { console.log(e.message); }`,
        ],
        { env },
      );
      let text = "";
      child.stdout.on("data", (d: Buffer) => {
        text += d.toString();
      });
      child.on("close", () => resolve(text));
    });
    expect(out).toContain("network is off: fetch");
    expect(out).toContain("network is off: net.connect");
    rmSync(netLog, { force: true });
  });

  it("post-tool-use prints the exact team line inside the budget", async () => {
    const attempts: number[] = [];
    for (let attempt = 0; attempt < 3; attempt++) {
      const r = await hook("post-tool-use", edited(attempt));
      if (attempt === 0)
        expect(JSON.parse(r.out)).toEqual({
          hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: TEAM_LINE },
        });
      attempts.push(r.ms);
    }
    await expectWithinHookBudget(attempts, async () => (await hook("post-tool-use", {})).ms);
    expect(budgetOverruns()).toEqual([]);
    expect(existsSync(netLog)).toBe(false);
  });

  it("stop prints the exact team line inside the budget", async () => {
    const attempts: number[] = [];
    for (let attempt = 0; attempt < 3; attempt++) {
      const input = edited(attempt, true);
      const trigger = await hook("post-tool-use", input);
      expect(trigger.out).toBe("");
      const r = await hook("stop", { session_id: input.session_id, cwd: fx.dir });
      if (attempt === 0)
        expect(JSON.parse(r.out)).toEqual({
          decision: "block",
          reason: `CodePlumb turn-end check found 1 issue(s). Fix them or say why they are intended:\n${TEAM_LINE}`,
        });
      attempts.push(r.ms);
    }
    await expectWithinHookBudget(attempts, async () => (await hook("stop", {})).ms);
    expect(budgetOverruns()).toEqual([]);
    expect(existsSync(netLog)).toBe(false);
  });
});
