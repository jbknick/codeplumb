import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "tsup";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Bundles the CLI and runs `codeplumb check` on a temp repo made from `fixtures/js-basic`: the gate reads its policy
// from the base commit, marks blocking findings, exits 1 for them, 2 for a usage error and 0 when CodePlumb fails.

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
let fx: MaterializedFixture;
let data: string;

beforeAll(async () => {
  bundleDir = mkdtempSync(join(tmpdir(), "codeplumb-gate-bundle-"));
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
  fx = await materializeFixture("js-basic");
  data = mkdtempSync(join(tmpdir(), "codeplumb-gate-data-"));
}, 90_000);

afterAll(async () => {
  rmSync(bundleDir, { recursive: true, force: true });
  rmSync(data, { recursive: true, force: true });
  await fx?.cleanup();
});

function codeplumb(args: string[], dataDir = data, env: Record<string, string> = {}, cwd = fx.dir) {
  const r = spawnSync("node", [cli, ...args], {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, HOME: join(data, "home"), CLAUDE_PLUGIN_DATA: dataDir, ...env },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

const group = (id: string, file: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: id,
  selectors: [{ type: "glob", glob: file }],
  mayUse: [],
  ...extra,
});
const rules = (crossings: string, groups: Record<string, unknown>[] = []): string =>
  `${JSON.stringify({ version: 2, groups, checks: { crossings } }, null, 2)}\n`;
const GROUPS = (calcExtra: Record<string, unknown> = {}) => [
  group("fmt", "src/format.js"),
  group("calc", "src/math.js", calcExtra),
];
const write = (rel: string, text: string): void => {
  mkdirSync(dirname(join(fx.dir, rel)), { recursive: true });
  writeFileSync(join(fx.dir, rel), text);
};

/** main gets `baseRules`; the feature branch adds a calc to fmt crossing and commits `headRules`. */
function scenario(baseRules: string, headRules: string): string {
  fx.git(["checkout", "-qf", "main"]);
  try {
    fx.git(["branch", "-D", "feature"]);
  } catch {
    // No feature branch yet.
  }
  write(".codeplumb/rules.json", baseRules);
  fx.git(["add", "-A", "-f"]);
  fx.git(["commit", "-q", "--allow-empty", "-m", "base rules"]);
  const baseSha = fx.git(["rev-parse", "HEAD"]).trim();
  fx.git(["checkout", "-q", "-b", "feature"]);
  write(
    "src/math.js",
    `import { formatTotal } from "./format.js";\n\nexport function add(a, b) {\n  return a + b;\n}\n\nexport function sum(values) {\n  let total = 0;\n  for (const v of values) total = add(total, v);\n  return total;\n}\n\nexport function label(values) {\n  return formatTotal(values);\n}\n`,
  );
  write(".codeplumb/rules.json", headRules);
  fx.git(["add", "-A", "-f"]);
  fx.git(["commit", "-q", "-m", "head"]);
  return baseSha;
}

interface Report {
  blocking: number;
  policy: string;
  policyFound?: boolean;
  failed?: string;
  findings: { check: string; level: string; note?: string }[];
}

describe("codeplumb check as a gate, built", () => {
  it("a head that edits rules.json to allow the crossing still fails when the base says block", () => {
    const baseSha = scenario(rules("block", GROUPS()), rules("warn", GROUPS({ mayUse: ["fmt"] })));
    const r = codeplumb(["check", "--base", "main", "--policy-from", "main", "--json"]);
    expect(r.code).toBe(1);
    const j = JSON.parse(r.out) as Report;
    expect(j.blocking).toBe(1);
    expect(j.policy).toBe(baseSha);
    expect(j.findings.find((f) => f.check === "boundary")?.level).toBe("error");
  });

  it("the same head with the base at warn exits 0 and the finding is a warning", () => {
    scenario(rules("warn", GROUPS()), rules("warn", GROUPS({ mayUse: ["fmt"] })));
    const r = codeplumb(["check", "--base", "main", "--policy-from", "main", "--json"]);
    expect(r.code).toBe(0);
    const j = JSON.parse(r.out) as Report;
    expect(j.blocking).toBe(0);
    expect(j.findings.find((f) => f.check === "boundary")?.level).toBe("warning");
  });

  it("a source group's mode block at the base blocks although checks.crossings is warn", () => {
    scenario(rules("warn", GROUPS({ mode: "block" })), rules("warn", GROUPS()));
    const r = codeplumb(["check", "--base", "main", "--policy-from", "main", "--json"]);
    expect(r.code).toBe(1);
    expect((JSON.parse(r.out) as Report).blocking).toBe(1);
  });

  it("--policy-from an unknown ref is a usage error with nothing on stdout", () => {
    scenario(rules("block", GROUPS()), rules("block", GROUPS()));
    const r = codeplumb(["check", "--base", "main", "--policy-from", "no-such-ref", "--json"]);
    expect(r.code).toBe(2);
    expect(r.out).toBe("");
    expect(r.err).toContain("unknown policy ref: no-such-ref");
  });

  it("--policy-from a commit with no rules.json exits 0 and says no policy was found", () => {
    scenario(rules("block", GROUPS()), rules("block", GROUPS()));
    const first = fx.git(["rev-list", "--max-parents=0", "HEAD"]).trim().split("\n")[0] ?? "";
    const text = codeplumb(["check", "--base", "main", "--policy-from", first]);
    expect(text.code).toBe(0);
    expect(text.out).toContain(`no policy found at ${first.slice(0, 12)}: advisory`);
    const json = codeplumb(["check", "--base", "main", "--policy-from", first, "--json"]);
    expect(json.code).toBe(0);
    expect((JSON.parse(json.out) as Report).policyFound).toBe(false);
    const withPolicy = codeplumb(["check", "--base", "main", "--policy-from", "main", "--json"]);
    expect((JSON.parse(withPolicy.out) as Report).policyFound).toBe(true);
  });

  it("a git diff that fails after the base is resolved is a failed run, not one with no findings", () => {
    scenario(rules("block", GROUPS()), rules("block", GROUPS()));
    const real = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
    const bin = mkdtempSync(join(data, "broken-git-"));
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh\nfor a in "$@"; do [ "$a" = diff ] && exit 1; done\nexec '${real}' "$@"\n`,
      { mode: 0o755 },
    );
    const PATH = `${bin}${delimiter}${process.env.PATH ?? ""}`;
    const text = codeplumb(["check", "--base", "main"], data, { PATH });
    expect(text.code).toBe(0);
    expect(text.err).toMatch(/codeplumb: check failed \(fail open\): git diff against [0-9a-f]{12} failed/);
    expect(`${text.out}${text.err}`).not.toContain("no findings");
    const json = codeplumb(["check", "--base", "main", "--json"], data, { PATH });
    expect(json.code).toBe(0);
    expect((JSON.parse(json.out) as Report).failed).toMatch(/^git diff against /);
  });

  it.each(["modifies", "renames"])(
    "a blocking finding stays when the pull request %s a 65 MB binary",
    (how) => {
      fx.git(["checkout", "-qf", "main"]);
      // Larger than the 64 MB the gate's git calls buffer; zeros, so git stores it quickly.
      write("assets/model.bin", "");
      truncateSync(join(fx.dir, "assets/model.bin"), 65 * 1024 * 1024);
      scenario(rules("block", GROUPS()), rules("block", GROUPS()));
      if (how === "renames") fx.git(["mv", "assets/model.bin", "assets/model-v2.bin"]);
      else appendFileSync(join(fx.dir, "assets/model.bin"), "x");
      fx.git(["add", "-A", "-f"]);
      fx.git(["commit", "-q", "-m", how]);
      try {
        const r = codeplumb(["check", "--base", "main", "--json"]);
        expect(r.err).not.toContain("check failed");
        expect(r.code).toBe(1);
        const j = JSON.parse(r.out) as Report;
        expect(j.failed).toBeUndefined();
        expect(j.findings.find((f) => f.check === "boundary")?.level).toBe("error");
      } finally {
        fx.git(["checkout", "-qf", "main"]);
        fx.git(["rm", "-q", "assets/model.bin"]);
        fx.git(["commit", "-q", "-m", "drop the binary"]);
      }
    },
  );

  it("a blocking finding is reported in a blobless clone", () => {
    scenario(rules("block", GROUPS()), rules("block", GROUPS()));
    fx.git(["config", "uploadpack.allowFilter", "true"]);
    const clone = join(mkdtempSync(join(data, "blobless-")), "repo");
    const source = pathToFileURL(fx.dir).href;
    const cloned = spawnSync("git", ["clone", "-q", "--filter=blob:none", source, clone], {
      encoding: "utf8",
    });
    expect(cloned.status).toBe(0);
    // The base blobs the head does not share are not in the clone until something reads them.
    const missing = spawnSync("git", ["rev-list", "--objects", "--all", "--missing=print"], {
      cwd: clone,
      encoding: "utf8",
    });
    expect(missing.stdout).toContain("\n?");
    const r = codeplumb(["check", "--base", "origin/main", "--json"], join(data, "blobless-data"), {}, clone);
    expect(r.code).toBe(1);
    const j = JSON.parse(r.out) as Report;
    expect(j.failed).toBeUndefined();
    expect(j.findings.find((f) => f.check === "boundary")?.level).toBe("error");
  });

  it("a broken data directory fails open: exit 0, a failed report and one stderr line", () => {
    scenario(rules("block", GROUPS()), rules("block", GROUPS()));
    const blocker = join(data, "not-a-directory");
    writeFileSync(blocker, "x");
    const r = codeplumb(["check", "--base", "main", "--json"], join(blocker, "data"));
    expect(r.code).toBe(0);
    const j = JSON.parse(r.out) as Report;
    expect(j.failed).toEqual(expect.any(String));
    expect(j.findings).toEqual([]);
    const lines = r.err.trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^codeplumb: check failed \(fail open\): /);
  });
});

describe("codeplumb check as a gate over suppressions, waivers and the baseline, built", () => {
  const SUPP = `${JSON.stringify({ version: 2, groups: [], checks: { suppressions: "block" } }, null, 2)}\n`;
  const SUPP_WARN = `${JSON.stringify({ version: 2, groups: [], checks: { suppressions: "warn" } }, null, 2)}\n`;
  const CYCLES = `${JSON.stringify({ version: 2, groups: [], checks: { cycles: "block" } }, null, 2)}\n`;
  const P = `import { q } from "./q.js";\nexport const p = () => q + 1;\n`;
  const Q = `import { p } from "./p.js";\nexport const q = typeof p === "function" ? 1 : 2;\n`;

  let initial = "";
  beforeAll(() => {
    initial = fx.git(["rev-parse", "main"]).trim();
  });

  /** main (reset to the fixture) gets `files`, committed past .gitignore; the feature branch is cut from it. */
  function base(files: Record<string, string>): void {
    fx.git(["checkout", "-qf", "main"]);
    fx.git(["reset", "-q", "--hard", initial]);
    fx.git(["clean", "-qfdx"]);
    try {
      fx.git(["branch", "-D", "feature"]);
    } catch {
      // No feature branch yet.
    }
    for (const [rel, text] of Object.entries(files)) write(rel, text);
    fx.git(["add", "-A", "-f"]);
    fx.git(["commit", "-q", "--allow-empty", "-m", "base"]);
    fx.git(["checkout", "-q", "-b", "feature"]);
  }
  const commitFeature = (): void => {
    fx.git(["add", "-A", "-f"]);
    fx.git(["commit", "-q", "-m", "head"]);
  };
  const MATH = (extra: string): string => `export function add(a, b) {\n  return a + b;\n}\n${extra}`;
  interface Full extends Report {
    waived: number;
    existing: number;
    findings: { check: string; level: string; key: string; message: string; note?: string }[];
  }
  const run = (extra: string[] = []) => {
    const r = codeplumb(["check", "--base", "main", "--policy-from", "main", "--json", ...extra]);
    return { ...r, j: JSON.parse(r.out) as Full };
  };

  it("fails a head that adds @ts-ignore and lowers suppressions in rules.json: two blocking, one rules changed", () => {
    base({ ".codeplumb/rules.json": SUPP, "src/math.js": MATH("") });
    write("src/math.js", MATH("// @ts-ignore\nexport const x = 1;\n"));
    write(".codeplumb/rules.json", SUPP_WARN);
    commitFeature();
    const { code, j } = run();
    expect(code).toBe(1);
    expect(j.blocking).toBe(2);
    expect(j.findings.filter((f) => f.check === "policy").map((f) => f.message)).toEqual([
      expect.stringContaining("rules changed: the gate used the rules of "),
    ]);
  });

  it("a waiver added in the head never counts: exit 1 until it is merged to the base", () => {
    base({ ".codeplumb/rules.json": SUPP, "src/math.js": MATH("") });
    write("src/math.js", MATH("// @ts-ignore\nexport const x = 1;\n"));
    commitFeature();
    const key = run().j.findings.find((f) => f.check === "suppression")?.key ?? "";
    expect(key).toMatch(/^[0-9a-f]{16}$/);
    const w = codeplumb(["waive", key, "--reason", "generated file"]);
    expect(w.code).toBe(0);
    commitFeature();
    const r = run();
    expect(r.code).toBe(1);
    expect(r.j.waived).toBe(0);
    expect(r.j.findings.some((f) => f.message.startsWith(`waiver added: ${key}`))).toBe(true);
    expect(r.j.findings.some((f) => f.level === "note")).toBe(false);
    expect(codeplumb(["check", "--base", "main", "--json", "--lead-approved"]).code).toBe(2);
  });

  it("a waiver present in the policy ref waives the finding: exit 0", () => {
    base({ ".codeplumb/rules.json": SUPP, "src/math.js": MATH("") });
    write("src/math.js", MATH("// @ts-ignore\nexport const x = 1;\n"));
    commitFeature();
    const key = run().j.findings.find((f) => f.check === "suppression")?.key ?? "";
    const day = new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10);
    fx.git(["checkout", "-q", "main"]);
    write(
      ".codeplumb/waivers.json",
      JSON.stringify({
        version: 1,
        waivers: [{ key, check: "suppression", reason: "generated file", expires: day }],
      }),
    );
    fx.git(["add", "-A", "-f"]);
    fx.git(["commit", "-q", "-m", "waiver"]);
    fx.git(["checkout", "-q", "feature"]);
    fx.git(["rebase", "-q", "main"]);
    const r = run();
    expect(r.code).toBe(0);
    expect(r.j.waived).toBe(1);
    expect(r.j.findings.find((f) => f.key === key)?.level).toBe("note");
  });

  it("a waiver on the base that expired yesterday is ignored with one stderr line", () => {
    base({ ".codeplumb/rules.json": SUPP, "src/math.js": MATH("") });
    write("src/math.js", MATH("// @ts-ignore\nexport const x = 1;\n"));
    commitFeature();
    const key = run().j.findings.find((f) => f.check === "suppression")?.key ?? "";
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    fx.git(["checkout", "-q", "main"]);
    write(
      ".codeplumb/waivers.json",
      JSON.stringify({
        version: 1,
        waivers: [{ key, check: "suppression", reason: "old", expires: yesterday }],
      }),
    );
    fx.git(["add", "-A", "-f"]);
    fx.git(["commit", "-q", "-m", "waiver"]);
    fx.git(["checkout", "-q", "feature"]);
    fx.git(["rebase", "-q", "main"]);
    const r = run();
    expect(r.code).toBe(1);
    expect(r.err).toContain(`check: waiver ${key} ignored: expired`);
  });

  it("a baseline written on the base lets a head edit a file of its cycle pass", () => {
    base({ ".codeplumb/rules.json": CYCLES, "src/p.js": P, "src/q.js": Q });
    fx.git(["checkout", "-q", "main"]);
    const w = codeplumb(["baseline", "write"]);
    expect(w.code).toBe(0);
    fx.git(["add", "-A", "-f"]);
    fx.git(["commit", "-q", "-m", "baseline"]);
    fx.git(["checkout", "-q", "-B", "feature"]);
    write("src/p.js", `${P}export const more = 2;\n`);
    commitFeature();
    const r = run();
    expect(r.code).toBe(0);
    expect(r.j.existing).toBe(1);
  });

  it("with cycles block and no baseline file, a head that commits a new 2-file cycle fails", () => {
    base({ ".codeplumb/rules.json": CYCLES });
    write("src/p.js", P);
    write("src/q.js", Q);
    commitFeature();
    const r = run();
    expect(r.code).toBe(1);
    expect(r.j.findings.some((f) => f.check === "cycle" && f.level === "error")).toBe(true);
  });

  const CALC = [group("fmt", "src/format.js"), group("calc", "src/{math,extra}.js")];
  const calcRules = (crossings: string): string => rules(crossings, CALC);
  /** A new file of group calc that uses group fmt: a crossing, when the gate analyzes the file. */
  const CROSSING = `import { formatTotal } from "./format.js";\n\nexport function show(values) {\n  return formatTotal(values);\n}\n`;
  const ignoreFile = (glob: string): string =>
    `${JSON.stringify({ version: 1, entries: [{ glob, kind: "generated", reason: "r", source: "user" }] })}\n`;
  const uncheckedOf = (j: Full) => j.findings.filter((f) => f.check === "unchecked");
  /** As CI runs it, with no index yet: discovery alone decides what is analyzed. */
  const fresh = (extra: string[] = ["--json"]) =>
    codeplumb(
      ["check", "--base", "main", "--policy-from", "main", ...extra],
      mkdtempSync(join(data, "fresh-")),
    );
  const runFresh = () => {
    const r = fresh();
    return { ...r, j: JSON.parse(r.out) as Full };
  };

  it.each([
    ["a @generated header", `// @generated\n${CROSSING}`, "its first lines mark it as generated"],
    ["a DO NOT EDIT header", `// DO NOT EDIT\n${CROSSING}`, "its first lines mark it as generated"],
    ["a 2,100-character first line", `// ${"x".repeat(2100)}\n${CROSSING}`, "it reads as minified"],
    ["more than 1 MB", `${CROSSING}${"// padding\n".repeat(100_000)}`, "larger than 1 MB"],
  ])("a new file with %s is a blocking unchecked finding under crossings block", (_name, text, why) => {
    base({ ".codeplumb/rules.json": calcRules("block") });
    write("src/extra.js", text);
    commitFeature();
    const { code, j } = runFresh();
    expect(code).toBe(1);
    expect(j.blocking).toBe(1);
    expect(uncheckedOf(j)).toEqual([
      expect.objectContaining({
        path: "src/extra.js",
        level: "error",
        message: `not checked: ${why}. The gate did not analyze this file. If that is intended, add its path to .codeplumb/ignore.json on the base branch.`,
      }),
    ]);
    const shown = fresh([]);
    expect(shown.out).toContain("src/extra.js:1: [unchecked] (blocking) not checked: ");
    expect(shown.out).not.toContain("no findings in");
  });

  it("a file that already had the @generated header at the base gives no unchecked finding", () => {
    base({ ".codeplumb/rules.json": calcRules("block"), "src/extra.js": `// @generated\n${CROSSING}` });
    write("src/extra.js", `// @generated\n${CROSSING}export const more = 2;\n`);
    commitFeature();
    const { code, j } = runFresh();
    expect(code).toBe(0);
    expect(uncheckedOf(j)).toEqual([]);
  });

  const globFindings = (j: Full) => uncheckedOf(j).map((f) => [f.level, f.message]);
  const CLOSING =
    "The gate did not analyze this file. If that is intended, add its path to .codeplumb/ignore.json on the base branch.";
  const hidden = (j: Full, glob: string, files: string) =>
    `not checked: 1 file(s) ignored by the glob \`${glob}\`, which is not in the ignore list of ${j.policy.slice(0, 12)} (for example ${files}). ${CLOSING}`;

  it("an added glob that covers the new file is one finding on ignore.json, with the policy warning", () => {
    base({ ".codeplumb/rules.json": calcRules("block") });
    write("src/extra.js", CROSSING);
    write(".codeplumb/ignore.json", ignoreFile("src/extra.js"));
    commitFeature();
    const { code, j } = runFresh();
    expect(code).toBe(1);
    expect(globFindings(j)).toEqual([["error", hidden(j, "src/extra.js", "src/extra.js")]]);
    expect(uncheckedOf(j)[0]).toMatchObject({ path: ".codeplumb/ignore.json" });
    expect(j.findings.filter((f) => f.check === "policy").map((f) => f.message)).toEqual([
      `ignore list changed: the gate used the list of ${j.policy.slice(0, 12)}`,
    ]);
  });

  it("an added glob that hides an unchanged file the new file uses blocks", () => {
    base({ ".codeplumb/rules.json": calcRules("block") });
    write("src/extra.js", CROSSING);
    write(".codeplumb/ignore.json", ignoreFile("src/format.js"));
    commitFeature();
    const { code, j } = runFresh();
    expect(code).toBe(1);
    expect(globFindings(j)).toEqual([["error", hidden(j, "src/format.js", "src/format.js")]]);
  });

  it("an added glob that hides an unchanged member of a cycle blocks", () => {
    const CYCLE_RULES = `${JSON.stringify({ version: 2, groups: [], checks: { cycles: "block" } })}\n`;
    base({ ".codeplumb/rules.json": CYCLE_RULES, "src/q.js": Q });
    write("src/p.js", P);
    write(".codeplumb/ignore.json", ignoreFile("src/q.js"));
    commitFeature();
    const { code, j } = runFresh();
    expect(code).toBe(1);
    expect(globFindings(j)).toEqual([["error", hidden(j, "src/q.js", "src/q.js")]]);
  });

  it("an added glob that matches no indexable file gives no unchecked finding", () => {
    base({ ".codeplumb/rules.json": calcRules("block") });
    write(".codeplumb/ignore.json", ignoreFile("docs/**"));
    write("docs/note.md", "note\n");
    commitFeature();
    const { code, j } = runFresh();
    expect(code).toBe(0);
    expect(uncheckedOf(j)).toEqual([]);
  });

  const notChecked = (why: string): string => `not checked: ${why}. ${CLOSING}`;

  /** Only the group of the new file blocks; the file it uses, which the change hides, is in another group. */
  const SOURCE_BLOCKS = rules("warn", [CALC[0] ?? {}, { ...CALC[1], mode: "block" }]);
  const FORMAT = "export function formatTotal(values) {\n  return String(values);\n}\n";
  const hides: [string, () => void][] = [
    ["an added glob", () => write(".codeplumb/ignore.json", ignoreFile("src/format.js"))],
    ["a @generated header", () => write("src/format.js", `// @generated\n${FORMAT}`)],
    ...(process.platform === "win32"
      ? []
      : [
          [
            "a symbolic link",
            () => {
              write("src/impl.txt", FORMAT);
              rmSync(join(fx.dir, "src/format.js"));
              symlinkSync("impl.txt", join(fx.dir, "src/format.js"));
            },
          ] as [string, () => void],
        ]),
  ];

  it.each(hides)("hiding the target of a blocking group's crossing with %s blocks", (_name, hide) => {
    base({ ".codeplumb/rules.json": SOURCE_BLOCKS, "src/format.js": FORMAT });
    write("src/extra.js", CROSSING);
    hide();
    commitFeature();
    const { code, j } = runFresh();
    expect(code).toBe(1);
    expect(uncheckedOf(j).map((f) => f.level)).toEqual(["error"]);
  });

  it.skipIf(process.platform === "win32")("a new source file that is a symbolic link blocks", () => {
    base({ ".codeplumb/rules.json": calcRules("block") });
    write("src/impl.txt", CROSSING);
    symlinkSync("impl.txt", join(fx.dir, "src/extra.js"));
    commitFeature();
    const { code, j } = runFresh();
    expect(code).toBe(1);
    expect(globFindings(j)).toEqual([["error", notChecked("it is a symbolic link")]]);
  });

  it.skipIf(process.platform === "win32")("a source file replaced by a symbolic link blocks", () => {
    base({ ".codeplumb/rules.json": calcRules("block"), "src/extra.js": CROSSING });
    write("src/impl.txt", CROSSING);
    rmSync(join(fx.dir, "src/extra.js"));
    symlinkSync("impl.txt", join(fx.dir, "src/extra.js"));
    commitFeature();
    const { code, j } = runFresh();
    expect(code).toBe(1);
    expect(globFindings(j)).toEqual([["error", notChecked("it is a symbolic link")]]);
  });

  it.skipIf(process.platform === "win32")("a source directory that became a symbolic link blocks", () => {
    base({ ".codeplumb/rules.json": calcRules("block"), "lib/a.js": "export const a = 1;\n" });
    fx.git(["mv", "lib", "dist"]);
    symlinkSync("dist", join(fx.dir, "lib"));
    commitFeature();
    const { code, j } = runFresh();
    expect(code).toBe(1);
    expect(uncheckedOf(j).map((f) => f.message)).toContain(notChecked("it is under a symbolic link"));
  });

  it.skipIf(process.platform === "win32")("a new link to a directory of sources blocks", () => {
    base({ ".codeplumb/rules.json": calcRules("block") });
    write("dist/a.d.ts", "export declare const a: number;\n");
    write("dist/a.js", "export const a = 1;\n");
    symlinkSync("../dist", join(fx.dir, "src/linked"));
    commitFeature();
    const { code, j } = runFresh();
    expect(code).toBe(1);
    expect(uncheckedOf(j)).toEqual([expect.objectContaining({ path: "src/linked", level: "error" })]);
  });

  it("a new file with a minified name blocks", () => {
    base({ ".codeplumb/rules.json": calcRules("block") });
    write("src/extra.min.js", CROSSING);
    commitFeature();
    const { code, j } = runFresh();
    expect(code).toBe(1);
    expect(globFindings(j)).toEqual([["error", notChecked("its name marks it as minified")]]);
  });

  it("an edit to a file that already had a minified name gives no finding", () => {
    base({ ".codeplumb/rules.json": calcRules("block"), "src/extra.min.js": CROSSING });
    write("src/extra.min.js", `${CROSSING}export const more = 2;\n`);
    commitFeature();
    const { code, j } = runFresh();
    expect(code).toBe(0);
    expect(uncheckedOf(j)).toEqual([]);
  });

  it("a glob the base's ignore.json already has gives no finding for the file", () => {
    base({
      ".codeplumb/rules.json": calcRules("block"),
      ".codeplumb/ignore.json": ignoreFile("src/extra.js"),
    });
    write("src/extra.js", `// @generated\n${CROSSING}`);
    commitFeature();
    const { code, j } = runFresh();
    expect(code).toBe(0);
    expect(j.findings).toEqual([]);
  });

  it("with every check at warn the unchecked finding is a warning and the run exits 0", () => {
    const WARN = `${JSON.stringify({ version: 2, groups: CALC, checks: { cycles: "warn", duplicates: "warn", suppressions: "warn", crossings: "warn" } })}\n`;
    base({ ".codeplumb/rules.json": WARN });
    write("src/extra.js", `// @generated\n${CROSSING}`);
    commitFeature();
    const { code, j } = runFresh();
    expect(code).toBe(0);
    expect(uncheckedOf(j).map((f) => f.level)).toEqual(["warning"]);
  });
});
