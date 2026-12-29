import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { OriginError, type OriginErrorCode } from "@codeplumb/core";
import { BugOriginReportSchema } from "@codeplumb/protocol";
import { build } from "tsup";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { originErrorMessage } from "./origin.js";

interface History {
  dir: string;
  shas: Record<string, string>;
  git: (args: string[]) => string;
  cleanup: () => void;
}
type Step = { label: string; message: string; files?: Record<string, string | null> };
// The test helpers of the core package that build small git histories (not part of its public surface).
const kitPath = "../../../core/src/origin/testkit.js";
const indexPath = "../../../core/src/origin/testindex.js";
const { buildHistory } = (await import(/* @vite-ignore */ kitPath)) as {
  buildHistory: (steps: Step[]) => History;
};
const { CHAIN_FILES, replaceLine } = (await import(/* @vite-ignore */ indexPath)) as {
  CHAIN_FILES: Record<string, string>;
  replaceLine: (text: string, from: string, to: string) => string;
};

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "../../../..");
const testdata = (name: string): string => join(here, "testdata", name);
const pluginVersion = (
  JSON.parse(readFileSync(join(repoRoot, "plugin/.claude-plugin/plugin.json"), "utf8")) as { version: string }
).version;

let bundleDir: string;
let cli: string;
const tmpDirs: string[] = [];
const histories: History[] = [];

beforeAll(async () => {
  bundleDir = mkdtempSync(join(tmpdir(), "codeplumb-origin-bundle-"));
  mkdirSync(join(bundleDir, ".claude-plugin"));
  copyFileSync(
    join(repoRoot, "plugin/.claude-plugin/plugin.json"),
    join(bundleDir, ".claude-plugin/plugin.json"),
  );
  symlinkSync(join(repoRoot, "node_modules"), join(bundleDir, "node_modules"), "dir");
  // A stub `fetch` is loaded first in every run: the command must not need the network.
  writeFileSync(
    join(bundleDir, "no-network.mjs"),
    'globalThis.fetch = () => { throw new Error("origin made a network call"); };\n',
  );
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
      o.alias = { "@codeplumb/core": join(repoRoot, "packages/core/src/index.ts") };
    },
    silent: true,
    dts: false,
    config: false,
  });
  cli = join(bundleDir, "dist/cli.js");
}, 60_000);

afterAll(() => {
  rmSync(bundleDir, { recursive: true, force: true });
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
  for (const h of histories.splice(0)) h.cleanup();
});

function freshData(): string {
  const d = mkdtempSync(join(tmpdir(), "codeplumb-origin-cli-data-"));
  tmpDirs.push(d);
  return d;
}

function run(cwd: string, data: string, args: string[]) {
  const r = spawnSync("node", ["--import", join(bundleDir, "no-network.mjs"), cli, ...args], {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, HOME: join(data, "home"), CLAUDE_PLUGIN_DATA: data },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

const SLUG = "src/slug.ts";
const JOIN = '  const joined = words.join("-");';
const JOIN_FILTERED = '  const joined = words.filter(Boolean).join("-");';
const STRIP = "src/strip.ts";
const WS = 't.replace(/\\s+/g, " ")';

/** A small text project with three squash-merged pull requests, then the fix of `slugify` (#4) as the last commit. */
function steps(extra: Step[] = []): Step[] {
  const slug2 = replaceLine(CHAIN_FILES[SLUG] as string, JOIN, JOIN_FILTERED);
  const strip3 = replaceLine(CHAIN_FILES[STRIP] as string, WS, 't.replace(/\\s+/g, "_")');
  return [
    { label: "p1", message: "Initial project (#1)", files: CHAIN_FILES },
    { label: "p2", message: "Skip empty words when joining (#2)", files: { [SLUG]: slug2 } },
    { label: "p3", message: "Underscore for runs (#3)", files: { [STRIP]: strip3 } },
    ...extra,
    {
      label: "fix",
      message: "Fix slugify keeping empty words out (#4)",
      files: {
        [SLUG]: replaceLine(
          slug2,
          JOIN_FILTERED,
          '  const joined = words.filter((w) => w !== "").join("-");',
        ),
      },
    },
  ];
}

/** A history, indexed once through `init` into its own data directory. */
function project(s: Step[] = steps()): { h: History; data: string } {
  const h = buildHistory(s);
  histories.push(h);
  const data = freshData();
  expect(run(h.dir, data, ["init"]).code).toBe(0);
  return { h, data };
}

/**
 * The report text with what differs between machines replaced: the version of this build (a release changes it) and
 * the name of the temporary repository, which is part of every node id.
 */
const normalized = (json: string, h: History): string =>
  json
    .replace(`"cli_version": "${pluginVersion}"`, '"cli_version": "VERSION"')
    .replaceAll(`sym:${basename(h.dir)}:`, "sym:REPO:");

describe("codeplumb origin", () => {
  it("--pr N resolves the merge, prints the committed text, and prints it again unchanged", async () => {
    const { h, data } = project();
    const a = run(h.dir, data, ["origin", "--pr", "4"]);
    const b = run(h.dir, data, ["origin", "--pr", "4"]);
    expect(a.err).toBe("");
    expect(a.code).toBe(0);
    expect(b.out).toBe(a.out);
    await expect(a.out).toMatchFileSnapshot(testdata("origin-fix.txt"));
    expect(a.out.split("\n")[0]).toBe(
      `Bug origin for PR #4 (${h.shas.p3?.slice(0, 7)}..${h.shas.fix?.slice(0, 7)})`,
    );
    expect(
      h
        .git(["status", "--porcelain", "--ignored"])
        .split("\n")
        .filter((l) => !l.startsWith("!!")),
    ).toEqual([""]);
  });

  it("--json prints the committed report, parses with the schema, and is byte-identical on two runs", async () => {
    const { h, data } = project();
    const a = run(h.dir, data, ["origin", "--pr", "4", "--json"]);
    const b = run(h.dir, data, ["origin", "--pr", "4", "--json"]);
    expect(a.code).toBe(0);
    expect(b.out).toBe(a.out);
    const report = BugOriginReportSchema.parse(JSON.parse(a.out));
    expect(report.fix).toMatchObject({
      kind: "pr",
      pr: 4,
      untrusted_title: "Fix slugify keeping empty words out",
    });
    expect(report.computed.cli_version).toBe(pluginVersion);
    expect(a.out.endsWith("}\n")).toBe(true);
    await expect(normalized(a.out, h)).toMatchFileSnapshot(testdata("origin-fix.json"));
  });

  it("a second index with another data directory gives the same bytes", () => {
    const one = project();
    const two = project();
    const args = ["origin", "--pr", "4", "--json"];
    expect(normalized(run(two.h.dir, two.data, args).out, two.h)).toBe(
      normalized(run(one.h.dir, one.data, args).out, one.h),
    );
  });

  it("the range form and --pr with --base and --head give the same report as --pr alone", () => {
    const { h, data } = project();
    const pr = JSON.parse(run(h.dir, data, ["origin", "--pr", "4", "--json"]).out);
    const range = run(h.dir, data, ["origin", "HEAD~1...HEAD", "--json"]);
    expect(range.code).toBe(0);
    const r = JSON.parse(range.out);
    expect(r.fix.kind).toBe("range");
    expect(r.likely).toEqual(pr.likely);
    expect(r.possible).toEqual(pr.possible);
    const text = run(h.dir, data, ["origin", "HEAD~1..HEAD"]);
    expect(text.out.split("\n")[0]).toMatch(/^Bug origin for range [0-9a-f]{7}\.\.[0-9a-f]{7}$/);
    const given = run(h.dir, data, [
      "origin",
      "--pr",
      "4",
      "--base",
      "HEAD~1",
      "--head",
      "HEAD",
      "--title",
      "Given title",
      "--json",
    ]);
    expect(given.code).toBe(0);
    const g = JSON.parse(given.out);
    expect(g.fix.untrusted_title).toBe("Given title");
    expect(g.likely).toEqual(pr.likely);
  });

  it("--working reads the uncommitted edit against HEAD", () => {
    const { h, data } = project();
    const file = join(h.dir, STRIP);
    writeFileSync(file, readFileSync(file, "utf8").replace('"_"', '"-"'));
    const r = run(h.dir, data, ["origin", "--working"]);
    expect(r.code).toBe(0);
    expect(r.out.split("\n")[0]).toBe(`Bug origin for the working tree (against ${h.shas.fix?.slice(0, 7)})`);
    expect(r.out).toContain("Likely causes (leads to check, not verdicts)");
    expect(r.out).toContain("#3 Underscore for runs");
    const j = JSON.parse(run(h.dir, data, ["origin", "--working", "--json"]).out);
    expect(j.fix).toMatchObject({ kind: "working", pr: null, head: null });
  });

  it("--timings writes to stderr only and leaves stdout as it was", () => {
    const { h, data } = project();
    const plain = run(h.dir, data, ["origin", "--pr", "4"]);
    const timed = run(h.dir, data, ["origin", "--pr", "4", "--timings"]);
    expect(timed.out).toBe(plain.out);
    expect(timed.err).toMatch(/^timing targets \d+ ms$/m);
    expect(timed.err).toMatch(/^timing history \d+ ms$/m);
    expect(plain.err).toBe("");
  });

  it("--all and --max-seconds are accepted", () => {
    const { h, data } = project();
    expect(run(h.dir, data, ["origin", "--pr", "4", "--all", "--max-seconds", "30"]).code).toBe(0);
  });

  it("prints a title with escape sequences, a carriage return and a bidi override as plain text", () => {
    const title = "Reword \u001b[31mred\u001b[0m\u001b]0;owned\u0007 spoof\rtext ‮gnirts⁦";
    const strip4 = replaceLine(
      replaceLine(CHAIN_FILES[STRIP] as string, WS, 't.replace(/\\s+/g, "_")'),
      "const t = s.trim();",
      "const t = s.trim().normalize();",
    );
    const evil: Step = { label: "evil", message: `${title} (#5)`, files: { [STRIP]: strip4 } };
    const s = steps([evil]);
    // The fix changes `strip` so that the evil commit is the one that last wrote its lines.
    s[s.length - 1] = {
      label: "fix",
      message: "Fix strip of tabs (#6)",
      files: { [STRIP]: replaceLine(strip4, ".normalize()", ".normalize().replace(/\\t/g, ' ')") },
    };
    const { h, data } = project(s);
    expect(h.git(["log", "-1", "--format=%s", h.shas.evil as string])).toContain("\u001b");
    const r = run(h.dir, data, ["origin", "--pr", "6"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("#5 Reword red spoof text gnirts");
    // biome-ignore lint/suspicious/noControlCharactersInRegex: the test looks for control characters
    expect(r.out).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/);
    expect(r.out).not.toContain("owned");
  });
});

describe("codeplumb origin: more cases", () => {
  it("a fix that changed only tests says there is no code to trace", () => {
    const s = steps();
    s[s.length - 1] = {
      label: "fix",
      message: "Test slugify (#4)",
      files: { "src/slug.test.ts": "export const t = 1;\n" },
    };
    const { h, data } = project(s);
    const r = run(h.dir, data, ["origin", "--pr", "4"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain(
      "No likely cause found.\nThe fix changed no existing code (it only added files, or touched only tests or generated files), so there is nothing to trace back.\n",
    );
  });

  it("with several commits that carry the number it picks the newest on HEAD's first-parent line and says so", () => {
    const backport: Step = {
      label: "backport",
      message: "Backport of the slug change (#4)",
      files: { "src/other.ts": "export const o = 1;\n" },
    };
    const { h, data } = project(steps([backport]));
    const r = run(h.dir, data, ["origin", "--pr", "4", "--json"]);
    expect(r.code).toBe(0);
    expect(r.err).toBe(
      `codeplumb: 2 commits carry #4; using ${h.shas.fix?.slice(0, 7)} (the newest on the first-parent line of HEAD); pass --base and --head to pick another\n`,
    );
    expect(JSON.parse(r.out).fix.head).toBe(h.shas.fix);
  });

  it("finds the merge when the git config asks for signatures in logs", () => {
    const { h, data } = project();
    const plain = run(h.dir, data, ["origin", "--pr", "4"]).out;
    h.git(["config", "log.showSignature", "true"]);
    const r = run(h.dir, data, ["origin", "--pr", "4"]);
    expect(r.code).toBe(0);
    expect(r.out).toBe(plain);
  });

  it("says on stderr that it is indexing when there is no index, and keeps stdout clean", () => {
    const h = buildHistory(steps());
    histories.push(h);
    const r = run(h.dir, freshData(), ["origin", "--pr", "4", "--json"]);
    expect(r.code).toBe(0);
    expect(r.err).toContain("codeplumb: indexing the repository...\n");
    expect(BugOriginReportSchema.safeParse(JSON.parse(r.out)).success).toBe(true);
  });

  it("prints an unknown option as plain text", () => {
    const { h, data } = project();
    const r = run(h.dir, data, ["origin", "--working", "--bad\u001b[31m\u202e"]);
    expect(r.code).toBe(2);
    expect(r.err).toContain("unknown option '--bad");
    expect(r.err.includes("\u001b") || r.err.includes("\u202e")).toBe(false);
  });
});

describe("codeplumb origin: refusals", () => {
  it("no argument, two forms and bad values are usage errors with exit 2", () => {
    const { h, data } = project();
    const usage = (args: string[]) => {
      const r = run(h.dir, data, ["origin", ...args]);
      expect(r.out).toBe("");
      expect(r.err).toMatch(/^(codeplumb|error): /);
      return r.code;
    };
    expect(usage([])).toBe(2);
    expect(usage(["HEAD~1...HEAD", "--working"])).toBe(2);
    expect(usage(["--pr", "4", "--working"])).toBe(2);
    expect(usage(["--pr", "x"])).toBe(2);
    expect(usage(["--pr", "4", "--base", "HEAD~1"])).toBe(2);
    expect(usage(["--working", "--title", "t"])).toBe(2);
    expect(usage(["HEAD"])).toBe(2);
    expect(usage(["--working", "--max-seconds", "0"])).toBe(2);
    expect(usage(["--working", "--max-seconds", "601"])).toBe(2);
    expect(usage(["--working", "--max-seconds", "abc"])).toBe(2);
    expect(usage(["--working", "--nope"])).toBe(2);
  });

  it("a pull request that is not in the history exits 1 and says what to pass", () => {
    const { h, data } = project();
    const r = run(h.dir, data, ["origin", "--pr", "99"]);
    expect(r.code).toBe(1);
    expect(r.out).toBe("");
    expect(r.err).toBe(
      "codeplumb: pull request 99 is not in this clone's history; pass a range or --base and --head\n",
    );
  });

  it("an unknown ref exits 1", () => {
    const { h, data } = project();
    const r = run(h.dir, data, ["origin", "main...nope"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("unknown git ref: nope");
  });

  it("a fix head that is not the checkout exits 1 unless --head-is-checkout is given", () => {
    const { h, data } = project();
    const r = run(h.dir, data, ["origin", "--pr", "3"]);
    expect(r.code).toBe(1);
    expect(r.err).toBe(
      `codeplumb: the checkout is at ${h.shas.fix?.slice(0, 7)}, not the fix head ${h.shas.p3?.slice(0, 7)}; check out the fix head, or pass --head-is-checkout when the checkout is a merge of it\n`,
    );
    expect(run(h.dir, data, ["origin", "--pr", "3", "--head-is-checkout"]).code).toBe(0);
  });

  it("a shallow clone exits 1 with the line that says how to fetch the history", () => {
    const { h } = project();
    const parent = mkdtempSync(join(tmpdir(), "codeplumb-origin-shallow-"));
    tmpDirs.push(parent);
    const clone = join(parent, "clone");
    const made = spawnSync("git", ["clone", "-q", "--depth", "1", `file://${h.dir}`, clone], {
      encoding: "utf8",
    });
    expect(made.status).toBe(0);
    const r = run(clone, freshData(), ["origin", "--pr", "4"]);
    expect(r.code).toBe(1);
    expect(r.out).toBe("");
    expect(r.err).toBe(
      "codeplumb: bug origin needs the full git history: run git fetch --unshallow (in CI, set fetch-depth: 0)\n",
    );
  });
});

describe("originErrorMessage", () => {
  const codes: OriginErrorCode[] = [
    "shallow_clone",
    "head_mismatch",
    "git_failed",
    "git_timeout",
    "bad_ref",
    "unsupported_object_format",
    "git_output_too_large",
    "git_too_old",
    "stale_index",
  ];
  it("gives each code one plain line with the next step", () => {
    for (const code of codes) {
      const line = originErrorMessage(new OriginError(code, "detail\u001b[31m with\nbreaks"));
      expect(line.includes("\n") || line.includes("\u001b")).toBe(false);
      expect(line.length).toBeGreaterThan(20);
    }
    expect(originErrorMessage(new OriginError("stale_index", "x"))).toContain("run codeplumb heal");
    expect(originErrorMessage(new OriginError("git_too_old", "x"))).toContain("git 2.30 or newer");
    expect(originErrorMessage(new OriginError("shallow_clone", "x"))).toContain("git fetch --unshallow");
    expect(originErrorMessage(new OriginError("pr_not_found", "pull request 9 is not in this clone"))).toBe(
      "pull request 9 is not in this clone",
    );
  });
});

describe("codeplumb origin --help", () => {
  it("lists the forms and flags", () => {
    const r = run(tmpdir(), freshData(), ["origin", "--help"]);
    expect(r.code).toBe(0);
    expect(r.out).toMatchInlineSnapshot(`
      "Usage: codeplumb origin [options] [range]

      Print the likely and possible causes of a bug fix (<base>...<head>, --pr <n> or
      --working) from git history and the index, with no model and no network (only
      --upload sends the report of a pull request, to your linked team server); --json
      prints the report as JSON

      Options:
        --pr <n>              the fix is pull request <n>: found in this clone's
                              history unless --base and --head are given
        --base <sha>          with --pr: the pull request's base commit
        --head <sha>          with --pr: the pull request's head commit; with
                              --report: refuse a report of another head
        --title <text>        with --pr: the pull request's title
        --working             the fix is the uncommitted work in the working tree
                              (against HEAD)
        --json                print the report as JSON on stdout (the same bytes on
                              every run)
        --all                 list every possible cause, not only the first few
        --max-seconds <n>     time the history phase may take, 1 to 600 (default:
                              "120")
        --timings             print the time of each phase on stderr (stdout is
                              unchanged)
        --upload              with --pr: send the report to the linked team server
                              afterward (stdout is unchanged; a failure prints one
                              line on stderr and never changes the exit code)
        --report <file>       with --pr and --upload: send this report file instead of
                              building one (--head <sha> checks its head)
        --explanation <file>  with --upload: attach this explanation file, checked
                              against the report
        --head-is-checkout    the checkout is a merge of the fix head (CI), so do not
                              require HEAD to be the fix head
        --error <text>        error-driven hunt: runtime error message or stack trace
                              text
        --trace-file <file>   error-driven hunt: read stack trace text from a file
                              (max 256 KiB)
        --test <path>         error-driven hunt: failing test path (repeatable)
                              (default: [])
        --lookback <n>        error-driven hunt: recent commits to intersect (1 to
                              100) (default: "30")
        -h, --help            display help for command
      "
    `);
  });
});
