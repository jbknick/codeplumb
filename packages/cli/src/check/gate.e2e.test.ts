import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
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

function codeplumb(args: string[], dataDir = data) {
  const r = spawnSync("node", [cli, ...args], {
    cwd: fx.dir,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, HOME: join(data, "home"), CLAUDE_PLUGIN_DATA: dataDir },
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
  failed?: string;
  findings: { check: string; level: string; note?: string }[];
}

describe("codeplumb check as a gate, built", () => {
  it("a head that edits rules.json to allow the crossing still fails when the base says block", () => {
    const baseSha = scenario(rules("block", GROUPS()), rules("warn", GROUPS({ mayUse: ["fmt"] })));
    const r = codeplumb(["check", "--base", "main", "--json"]);
    expect(r.code).toBe(1);
    const j = JSON.parse(r.out) as Report;
    expect(j.blocking).toBe(1);
    expect(j.policy).toBe(baseSha);
    expect(j.findings.find((f) => f.check === "boundary")?.level).toBe("error");
  });

  it("the same head with the base at warn exits 0 and the finding is a warning", () => {
    scenario(rules("warn", GROUPS()), rules("warn", GROUPS({ mayUse: ["fmt"] })));
    const r = codeplumb(["check", "--base", "main", "--json"]);
    expect(r.code).toBe(0);
    const j = JSON.parse(r.out) as Report;
    expect(j.blocking).toBe(0);
    expect(j.findings.find((f) => f.check === "boundary")?.level).toBe("warning");
  });

  it("a source group's mode block at the base blocks although checks.crossings is warn", () => {
    scenario(rules("warn", GROUPS({ mode: "block" })), rules("warn", GROUPS()));
    const r = codeplumb(["check", "--base", "main", "--json"]);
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
