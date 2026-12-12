import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "tsup";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// The flow is always: copy `fixtures/js-basic`, add a 3-file import cycle and a copied function, commit, then run the
// bundled `codeplumb baseline write` (as `changes.e2e.test.ts` does for `changes`).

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
const COPY = (name: string): string => `export function ${name}(rows, limit) {
  const kept = [];
  let skipped = 0;
  for (const row of rows) {
    if (row.price < 0 || row.qty <= 0) {
      skipped += 1;
      continue;
    }
    kept.push({ sku: row.sku, total: row.price * row.qty });
    if (kept.length >= limit) break;
  }
  return { kept, skipped };
}
`;

let bundleDir: string;
let cli: string;
let fx: MaterializedFixture;
let data: string;

beforeAll(async () => {
  bundleDir = mkdtempSync(join(tmpdir(), "codeplumb-baseline-bundle-"));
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
  data = mkdtempSync(join(tmpdir(), "codeplumb-baseline-e2e-data-"));
  const put = (rel: string, text: string): void => writeFileSync(join(fx.dir, rel), text);
  put("src/c1.js", "import { c2 } from './c2.js';\nexport const c1 = () => c2;\n");
  put("src/c2.js", "import { c3 } from './c3.js';\nexport const c2 = () => c3;\n");
  put("src/c3.js", "import { c1 } from './c1.js';\nexport const c3 = () => c1;\n");
  put("src/orders.js", COPY("summarizeOrders"));
  put("src/copy.js", COPY("summarizeRows"));
  fx.git(["add", "-A"]);
  fx.git(["commit", "-m", "cycle and copy"]);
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
const FILE = (): string => join(fx.dir, ".codeplumb/baseline.json");

describe("codeplumb baseline write, built, over js-basic with a cycle and a copy", () => {
  it("writes the file and a second run leaves it byte-identical", () => {
    const first = codeplumb(["baseline", "write", "--json"]);
    expect(first.code).toBe(0);
    expect(first.out).toBe('{"cycles":1,"duplicates":2,"file":".codeplumb/baseline.json","written":true}\n');
    fx.git(["add", "-A"]);
    fx.git(["commit", "-m", "baseline"]);
    expect(codeplumb(["baseline", "write"]).code).toBe(0);
    expect(() => fx.git(["diff", "--exit-code"])).not.toThrow();
  });

  it("--dry-run prints the same bytes and does not touch the file", () => {
    const before = statSync(FILE()).mtimeMs;
    const r = codeplumb(["baseline", "write", "--dry-run"]);
    expect(r.code).toBe(0);
    expect(r.out).toBe(readFileSync(FILE(), "utf8"));
    expect(statSync(FILE()).mtimeMs).toBe(before);
  });

  it("holds no path segment of the fixture", () => {
    const text = readFileSync(FILE(), "utf8");
    expect(text.split("\n").filter((l) => l.includes("src/"))).toHaveLength(0);
    expect(JSON.parse(text).version).toBe(1);
  });
});
