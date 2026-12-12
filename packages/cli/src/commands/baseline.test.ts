import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCheck } from "../check/run.js";
import { assertTempHome } from "../hooks/testkit.js";
import { registerBaseline } from "./baseline.js";

interface MaterializedFixture {
  dir: string;
  git: (args: string[]) => string;
  cleanup(): Promise<void>;
}
const helperPath = "../../../core/test/helpers/fixture.js";
const { materializeFixture } = (await import(/* @vite-ignore */ helperPath)) as {
  materializeFixture: (name: string) => Promise<MaterializedFixture>;
};

/** Long enough that a one-line edit still leaves it a near copy of the original. */
const body = (name: string): string => `export function ${name}(rows, limit) {
  const kept = [];
  let skipped = 0;
  for (const row of rows) {
    if (row.price < 0 || row.qty <= 0) {
      skipped += 1;
      continue;
    }
    const line = { sku: row.sku, total: row.price * row.qty, tax: row.price * row.qty * 0.2 };
    if (kept.length >= limit) break;
    kept.push(line);
  }
  const sum = kept.reduce((acc, l) => acc + l.total + l.tax, 0);
  return { kept, skipped, sum };
}
`;
const saved = { ...process.env };
let fx: MaterializedFixture;
let data: string;

/** The fixture plus a 3-file import cycle and a copy of `sum`, committed. */
beforeEach(async () => {
  fx = await materializeFixture("js-basic");
  data = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "codeplumb-baseline-data-"));
  process.env.HOME = path.join(data, "home");
  process.env.CLAUDE_PLUGIN_DATA = data;
  delete process.env.CODEX_HOME;
  assertTempHome();
  const put = (rel: string, text: string): void => fs.writeFileSync(path.join(fx.dir, rel), text);
  put("src/c1.js", "import { c2 } from './c2.js';\nexport const c1 = () => c2;\n");
  put("src/c2.js", "import { c3 } from './c3.js';\nexport const c2 = () => c3;\n");
  put("src/c3.js", "import { c1 } from './c1.js';\nexport const c3 = () => c1;\n");
  put("src/orders.js", body("summarizeOrders"));
  put("src/copy.js", body("summarizeRows"));
  fx.git(["add", "-A"]);
  fx.git(["commit", "-m", "cycle and copy"]);
});
afterEach(async () => {
  process.env = { ...saved };
  vi.restoreAllMocks();
  await fx.cleanup();
  fs.rmSync(data, { recursive: true, force: true });
});

async function baseline(args: string[]): Promise<{ out: string; err: string; code: number | undefined }> {
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation((s) => {
    out.push(String(s));
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((s) => {
    err.push(String(s));
    return true;
  });
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(fx.dir);
  process.exitCode = undefined;
  const program = new Command().name("codeplumb").version("9.9.9").exitOverride();
  registerBaseline(program);
  await program.parseAsync(["node", "codeplumb", "baseline", "write", ...args]);
  const code = process.exitCode as number | undefined;
  process.exitCode = undefined;
  cwd.mockRestore();
  vi.restoreAllMocks();
  return { out: out.join(""), err: err.join(""), code };
}

const FILE = (): string => path.join(fx.dir, ".codeplumb/baseline.json");

describe("codeplumb baseline write", () => {
  it("writes one cycle and both sides of the duplicate pair, sorted, with no path or name", async () => {
    const r = await baseline([]);
    expect(r.code).toBe(0);
    expect(r.out).toBe(
      "Baseline: 1 cycle(s), 2 duplicate(s) written to .codeplumb/baseline.json. Commit it; a pull request that grows it needs a lead's approval.\n",
    );
    const text = fs.readFileSync(FILE(), "utf8");
    const b = JSON.parse(text) as { version: number; cycles: string[]; duplicates: string[] };
    expect([b.version, b.cycles.length, b.duplicates.length]).toEqual([1, 1, 2]);
    expect(b.duplicates).toEqual([...b.duplicates].sort());
    for (const k of [...b.cycles, ...b.duplicates]) expect(k).toMatch(/^[0-9a-f]{16}$/);
    expect(text).not.toMatch(/src\/|\.js|summarize|orders/);
    // The same tree gives the same bytes.
    await baseline([]);
    expect(fs.readFileSync(FILE(), "utf8")).toBe(text);
  });

  it("--dry-run writes nothing and prints the file's text", async () => {
    const written = await baseline([]);
    const text = fs.readFileSync(FILE(), "utf8");
    fs.rmSync(FILE());
    const r = await baseline(["--dry-run"]);
    expect(r.code).toBe(0);
    expect(fs.existsSync(FILE())).toBe(false);
    expect(r.out).toBe(text);
    expect(r.err).toContain("would be written to .codeplumb/baseline.json");
    expect(written.code).toBe(0);
  });

  it("--json prints the counts, the file and whether it was written", async () => {
    const r = await baseline(["--json"]);
    expect(r.out).toBe('{"cycles":1,"duplicates":2,"file":".codeplumb/baseline.json","written":true}\n');
    const d = await baseline(["--json", "--dry-run"]);
    expect(d.out).toBe('{"cycles":1,"duplicates":2,"file":".codeplumb/baseline.json","written":false}\n');
  });

  it("records the key `codeplumb check` gives a duplicate once the copy is edited", async () => {
    await baseline([]);
    const b = JSON.parse(fs.readFileSync(FILE(), "utf8")) as { duplicates: string[] };
    // The baseline stays uncommitted: the policy ref (HEAD) has none, so the ratchet hides nothing.
    fs.writeFileSync(
      path.join(fx.dir, "src/copy.js"),
      body("summarizeRows").replace("row.price * row.qty * 0.2", "row.price * row.qty * 0.25"),
    );
    const rep = await runCheck(fx.dir, { base: "HEAD" });
    const dupe = rep.findings.filter((f) => f.check === "duplicate");
    expect(dupe.length).toBeGreaterThan(0);
    for (const f of dupe) expect(b.duplicates).toContain(f.key);
  });
});
