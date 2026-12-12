import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { WaiversSchema } from "@codeplumb/core";
import { build } from "tsup";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// The flow: a temp git repo with a boundary crossing on a feature branch; the built CLI lists the key and waives it.

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "../../../..");

let bundleDir: string;
let cli: string;
let work: string;
let repo: string;
let data: string;

const g = (...a: string[]): string =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...a], {
    cwd: repo,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
const put = (rel: string, text: string): void => {
  mkdirSync(dirname(join(repo, rel)), { recursive: true });
  writeFileSync(join(repo, rel), text);
};

beforeAll(async () => {
  bundleDir = mkdtempSync(join(tmpdir(), "codeplumb-waive-bundle-"));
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
  work = realpathSync(mkdtempSync(join(tmpdir(), "codeplumb-waive-e2e-")));
  data = join(work, "data");
  repo = join(work, "repo");
  mkdirSync(repo);
  g("init", "-b", "main");
  put("package.json", JSON.stringify({ name: "demo", version: "1.0.0" }));
  put(
    ".codeplumb/rules.json",
    JSON.stringify({
      version: 1,
      groups: [
        { id: "orders", name: "Orders", selectors: [{ type: "glob", glob: "src/orders/**" }], mayUse: [] },
        { id: "catalog", name: "Catalog", selectors: [{ type: "glob", glob: "src/catalog/**" }], mayUse: [] },
      ],
    }),
  );
  put("src/orders/total.ts", "export function orderTotal(n: number): number {\n  return n * 2 + 7;\n}\n");
  put("src/catalog/list.ts", "export function listNames(): string[] {\n  return ['a', 'b'];\n}\n");
  g("add", "-A");
  g("commit", "-m", "base");
  g("checkout", "-b", "feature");
  put(
    "src/catalog/list.ts",
    "import { orderTotal } from '../orders/total';\nexport function listNames(): string[] {\n  return ['a', 'b'];\n}\nexport function catalogCost(n: number): number {\n  return orderTotal(n) - 1000;\n}\n",
  );
}, 90_000);

afterAll(() => {
  rmSync(bundleDir, { recursive: true, force: true });
  rmSync(work, { recursive: true, force: true });
});

function codeplumb(args: string[]) {
  const r = spawnSync("node", [cli, ...args], {
    cwd: repo,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, HOME: join(work, "home"), CLAUDE_PLUGIN_DATA: data },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

describe("codeplumb waive, built, on a repo with a boundary crossing", () => {
  const file = (): string => join(repo, ".codeplumb/waivers.json");

  it("waives the key that check printed, and writes one valid entry", () => {
    const check = codeplumb(["check", "--base", "main", "--format", "json"]);
    expect(check.code).toBe(0);
    const key = (JSON.parse(check.out) as { findings: { check: string; key: string }[] }).findings.find(
      (f) => f.check === "boundary",
    )?.key;
    expect(key).toMatch(/^[0-9a-f]{16}$/);
    const r = codeplumb(["waive", key as string, "--reason", "intended for one release"]);
    expect(r.code).toBe(0);
    expect(r.err).toBe("");
    const parsed = WaiversSchema.parse(JSON.parse(readFileSync(file(), "utf8")));
    expect(parsed.waivers).toHaveLength(1);
    expect(parsed.waivers[0]).toMatchObject({ key, check: "boundary", reason: "intended for one release" });
  });

  it("exits 2 for a two-line reason and leaves the file byte-identical", () => {
    const before = readFileSync(file(), "utf8");
    const r = codeplumb(["waive", "0123456789abcdef", "--reason", "two\nlines", "--check", "cycle"]);
    expect(r.code).toBe(2);
    expect(readFileSync(file(), "utf8")).toBe(before);
  });

  it("exits 2 for a key that nothing knows", () => {
    const before = existsSync(file()) ? readFileSync(file(), "utf8") : undefined;
    const r = codeplumb(["waive", "0123456789abcdef", "--reason", "x"]);
    expect(r.code).toBe(2);
    expect(r.err).toContain("unknown key 0123456789abcdef");
    expect(existsSync(file()) ? readFileSync(file(), "utf8") : undefined).toBe(before);
  });
});
