import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { appendCatches, type CatchEntry, resolvePaths } from "@codeplumb/core";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assertTempHome } from "../hooks/testkit.js";
import { formatStats, registerStats } from "./stats.js";

let dir: string;
const saved = { ...process.env };
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "codeplumb-stats-"));
  process.env.HOME = path.join(dir, "home");
  process.env.CLAUDE_PLUGIN_DATA = dir;
  delete process.env.CODEX_HOME;
  assertTempHome();
});
afterEach(() => {
  process.env = { ...saved };
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

const e = (event: CatchEntry["event"], check: string, p: string, key: string, days: number): CatchEntry => ({
  ts: new Date(Date.now() - days * 86_400_000).toISOString(),
  session: "0123456789abcdef",
  check,
  key,
  path: p,
  event,
  reprompted: check !== "import",
});

async function run(args: string[]): Promise<string> {
  const out: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation((s) => {
    out.push(String(s));
    return true;
  });
  const program = new Command().exitOverride();
  registerStats(program);
  await program.parseAsync(["node", "codeplumb", "stats", ...args]);
  vi.restoreAllMocks();
  return out.join("");
}

function seed(): void {
  const { logsDir } = resolvePaths(process.cwd());
  fs.rmSync(logsDir, { recursive: true, force: true });
  appendCatches(logsDir, [
    e("caught", "boundary", "src/a.ts", "k1", 2),
    e("fixed", "boundary", "src/a.ts", "k1", 1.9),
    e("caught", "import", "src/b.ts", "k2", 1),
    e("caught", "cycle", "src/a.ts", "k3", 20),
  ]);
}

describe("codeplumb stats", () => {
  it("prints paths and check names as plain text", () => {
    const out = formatStats({
      since: null,
      checks: [{ check: "bo\u001b[31mund\nary", caught: 1, fixed: 0, fixRate: 0, reprompted: 0 }],
      total: { caught: 1, fixed: 0, fixRate: 0, reprompted: 0 },
      firstCatch: "2026-01-01T00:00:00.000Z",
      topPaths: [{ path: "src/\u001b[2Jevil\n\u001b]0;x\u0007.ts", caught: 1 }],
    });
    expect(out).not.toContain("\u001b");
    expect(out).toContain("  1  src/evil .ts");
    expect(out).toContain("bound ary");
  });

  it("--json has a stable schema and honours --since", async () => {
    seed();
    const s = JSON.parse(await run(["--json"]));
    expect(Object.keys(s).sort()).toEqual(["checks", "firstCatch", "since", "topPaths", "total"]);
    expect(s.checks.map((c: { check: string }) => c.check)).toEqual(["boundary", "import"]);
    expect(Object.keys(s.checks[0]).sort()).toEqual(["caught", "check", "fixRate", "fixed", "reprompted"]);
    expect(s.total).toEqual({ caught: 2, fixed: 1, fixRate: 50, reprompted: 1 });
    expect(s.topPaths).toEqual([
      { path: "src/a.ts", caught: 1 },
      { path: "src/b.ts", caught: 1 },
    ]);
    const all = JSON.parse(await run(["--since", "all", "--json"]));
    expect(all.since).toBeNull();
    expect(all.total.caught).toBe(3);
  });

  it("rejects a bad --since", async () => {
    seed();
    await expect(run(["--since", "x"])).resolves.toBe("");
    expect(process.exitCode).not.toBe(0);
    process.exitCode = 0;
  });

  it("text output", () => {
    expect(
      formatStats({
        since: null,
        checks: [],
        total: { caught: 0, fixed: 0, fixRate: 0, reprompted: 0 },
        firstCatch: null,
        topPaths: [],
      }),
    ).toMatchInlineSnapshot(`
      "No catches logged yet.
      "
    `);
    expect(
      formatStats({
        since: null,
        checks: [{ check: "boundary", caught: 4, fixed: 3, fixRate: 75, reprompted: 4 }],
        total: { caught: 4, fixed: 3, fixRate: 75, reprompted: 4 },
        firstCatch: "2026-12-01T00:00:00.000Z",
        topPaths: [{ path: "src/a.ts", caught: 4 }],
      }),
    ).toMatchInlineSnapshot(`
      "CHECK     CAUGHT  FIXED  FIX RATE  RE-PROMPTED
      boundary  4       3      75%       4
      total     4       3      75%       4

      First catch: 2026-12-01T00:00:00.000Z
      Top paths:
        4  src/a.ts
      "
    `);
  });

  it("imports no network module", () => {
    const src = fs.readFileSync(new URL("./stats.ts", import.meta.url), "utf8");
    expect(src).not.toMatch(/node:(http|https|net|dgram|tls|dns)|\bfetch\s*\(/);
  });
});
