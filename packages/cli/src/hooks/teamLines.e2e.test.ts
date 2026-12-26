import { spawn, spawnSync } from "node:child_process";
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
import {
  indexRepo,
  openTeamCache,
  resolvePaths,
  saveProjectConfig,
  seedTeamCache,
  teamCachePath,
} from "@codeplumb/core";
import { build } from "tsup";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { expectWithinHookBudget } from "./testkit.js";

// The built CLI's Stop hook against a copy of `fixtures/pnpm-turbo` that the test has indexed with `indexRepo`, with a
// team cache seeded from `fixtures/hooks/stop-team-changesets.json`, and with `fetch` and the net module made to throw.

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
const hooksDir = join(repoRoot, "fixtures/hooks");
const text = (name: string): string => readFileSync(join(hooksDir, name), "utf8");
/** The existing line of the note: a copy of `slugify` written in `apps/web`. */
const COPY =
  'export function slugify(input: string): string {\n  const lower = input.toLowerCase();\n  const trimmed = lower.trim();\n  const dashed = trimmed.replace(/\\s+/g, "-");\n  const clean = dashed.replace(/[^a-z0-9-]/g, "");\n  const collapsed = clean.replace(/-+/g, "-");\n  return collapsed.replace(/^-|-$/g, "");\n}\n';
const COPY_PATH = "apps/web/src/lib/new.ts";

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

let bundleDir: string;
let cli: string;
let fx: MaterializedFixture;
let work: string;
let env: NodeJS.ProcessEnv;
let netLog: string;

// The real CLI entry, built from source into a temp folder (as the other command tests do), so it is never stale.
beforeAll(async () => {
  bundleDir = mkdtempSync(join(tmpdir(), "codeplumb-team-lines-bundle-"));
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
  work = mkdtempSync(join(tmpdir(), "codeplumb-team-lines-e2e-"));
  netLog = join(work, "net.log");
  const preload = join(work, "no-network.mjs");
  writeFileSync(preload, PRELOAD);
  env = {
    ...process.env,
    HOME: join(work, "home"),
    CLAUDE_PLUGIN_DATA: join(work, "data"),
    NET_LOG: netLog,
    NODE_OPTIONS: `--import ${pathToFileURL(preload).href}`,
  };
  fx = await materializeFixture("pnpm-turbo");
  fx.git(["remote", "add", "origin", "https://github.com/fixture/pnpm-turbo.git"]);
  const paths = resolvePaths(fx.dir, env);
  await indexRepo(paths, { layer: "main" });
  // The helper always writes a `pulled_at` of 2026-11-25, which is stale on the real clock: set it to now.
  seedTeamCache(teamCachePath(paths), join(hooksDir, "stop-team-changesets.json"));
  const cache = openTeamCache(paths);
  cache.db.prepare("UPDATE meta SET value = ? WHERE key = 'pulled_at'").run(new Date().toISOString());
  cache.close();
});
afterEach(async () => {
  await fx?.cleanup();
  rmSync(work, { recursive: true, force: true });
});

/** Runs `node dist/cli.js hook <name>` in the fixture with the recorded payload `file` on stdin. */
function hook(name: string, payload: string): Promise<{ out: string; ms: number }> {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn("node", [cli, "hook", name], { cwd: fx.dir, env });
    let out = "";
    child.stdout.on("data", (d: Buffer) => {
      out += d.toString();
    });
    child.on("close", () => resolve({ out, ms: Date.now() - t0 }));
    child.stdin.end(payload.replaceAll("__CWD__", fx.dir));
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

/** What the Stop hook prints when its own deadline ran out before the file was checked (postToolUse.ts). */
const OUT_OF_TIME = /not checked this turn \(out of time or the index was busy\)/;

/**
 * The turn: edit `slug.ts` (the recorded edit) and write a copy of `slugify` under `apps/web`, then Stop. Every attempt
 * is new work (its own session and copy file), so a repeat skips nothing. `outOfTime` is set when the hook's own
 * deadline ran out and it said so, which a loaded machine can cause; any other answer is returned as it is.
 */
async function turn(attempt = 0): Promise<{ note: string; ms: number; outOfTime: boolean }> {
  const tag = attempt === 0 ? "" : `-${attempt}`;
  const copyPath = attempt === 0 ? COPY_PATH : COPY_PATH.replace("new.ts", `new${tag}.ts`);
  const payload = (name: string) => text(name).replaceAll('"stop-team"', `"stop-team${tag}"`);
  writeFileSync(
    join(fx.dir, "packages/utils/src/slug.ts"),
    `${readFileSync(join(fx.dir, "packages/utils/src/slug.ts"), "utf8")}// edited this turn\n`,
  );
  writeFileSync(join(fx.dir, copyPath), COPY);
  const edit = await hook("post-tool-use", payload("stop-team.edit.json"));
  expect(edit.out).toBe("");
  const copy = await hook(
    "post-tool-use",
    JSON.stringify({
      session_id: `stop-team${tag}`,
      cwd: fx.dir,
      tool_name: "Write",
      tool_input: { file_path: join(fx.dir, copyPath) },
    }),
  );
  expect(copy.out).toBe("");
  const stop = await hook("stop", payload("stop-team.json"));
  rmSync(join(fx.dir, copyPath), { force: true }); // the next attempt starts without this attempt's duplicate
  if (stop.out === "") return { note: "", ms: stop.ms, outOfTime: false };
  if (OUT_OF_TIME.test(stop.out)) return { note: "", ms: stop.ms, outOfTime: true };
  // The copy is a duplicate, so Stop sends the agent back (spec section 14): the note is the reason without its header.
  const j = JSON.parse(stop.out) as { decision: string; reason: string };
  expect(j.decision).toBe("block");
  const header = /^CodePlumb turn-end check found 1 issue\(s\)\. Fix them or say why they are intended:\n/;
  expect(j.reason).toMatch(header);
  return { note: j.reason.replace(header, ""), ms: stop.ms, outOfTime: false };
}

/**
 * The note of the first attempt the hook finished in time, of up to three. An attempt that ran out of the hook's own
 * deadline (said so in exactly the out-of-time line) is tried again; a wrong note of any other kind is returned at
 * once for the test to fail on. `ms` holds the wall time of every attempt run.
 */
async function noteInTime(minAttempts = 1): Promise<{ note: string; ms: number[] }> {
  const ms: number[] = [];
  let note: string | undefined;
  for (let attempt = 0; attempt < 3 && (note === undefined || attempt < minAttempts); attempt++) {
    const r = await turn(attempt);
    ms.push(r.ms);
    if (!r.outOfTime && note === undefined) note = r.note;
  }
  if (note === undefined) {
    // Out of time on every attempt: a hook that is slow says so by the clock first.
    await expectWithinHookBudget(ms, async () => (await hook("post-tool-use", "{}")).ms);
    throw new Error("the Stop hook ran out of its own deadline on all 3 attempts");
  }
  return { note, ms };
}

const NO_TEAM = text("stop-team.expected-no-team.txt").trimEnd();
const TEAM_LINE = text("stop-team.expected.txt").trimEnd();

describe("the team line in the built Stop hook, with the network off", () => {
  it("ends the note with the expected line, inside 600 characters and the budget", async () => {
    const r = await noteInTime(3);
    expect(r.note.split("\n").at(-1)).toBe(TEAM_LINE);
    expect(r.note).toBe(`${NO_TEAM}\n${TEAM_LINE}`);
    expect(r.note.length).toBeLessThanOrEqual(600);
    await expectWithinHookBudget(r.ms, async () => (await hook("post-tool-use", "{}")).ms);
    expect(budgetOverruns()).toEqual([]);
    expect(existsSync(netLog)).toBe(false);
  });

  it("with the cache file removed, the note is the one with no team line", async () => {
    const paths = resolvePaths(fx.dir, env);
    for (const suffix of ["", "-wal", "-shm"]) rmSync(`${teamCachePath(paths)}${suffix}`, { force: true });
    expect((await noteInTime()).note).toBe(NO_TEAM);
  });

  it("with team.hook.lines set to false by `codeplumb config set`, the note is the one with no team line", async () => {
    const paths = resolvePaths(fx.dir, env);
    saveProjectConfig(paths, { team: { server: "https://codeplumb.example.com", org: "acme" } });
    const set = spawnSync("node", [cli, "config", "set", "team.hook.lines", "false"], {
      cwd: fx.dir,
      env,
      encoding: "utf8",
    });
    expect(set.stderr).toBe("");
    expect(set.status).toBe(0);
    expect((await noteInTime()).note).toBe(NO_TEAM);
  });
});
