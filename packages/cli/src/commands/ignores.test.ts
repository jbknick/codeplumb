import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ignoreSummaryLine, ignoreTable, registerIgnores } from "./ignores.js";

interface MaterializedFixture {
  dir: string;
  cleanup(): Promise<void>;
}
const helperPath = "../../../core/test/helpers/fixture.js";
const { materializeFiles } = (await import(/* @vite-ignore */ helperPath)) as {
  materializeFiles: (files: Record<string, string>) => Promise<MaterializedFixture>;
};

let fx: MaterializedFixture;
let data: string;
beforeAll(async () => {
  fx = await materializeFiles({
    "package.json": "{}\n",
    "src/a.ts": "export const a = 1;\n",
    "src/b.ts": "export const b = 1;\n",
    "third_party/c.ts": "export const c = 1;\n",
  });
  data = mkdtempSync(join(tmpdir(), "codeplumb-ignores-cli-"));
  vi.stubEnv("CLAUDE_PLUGIN_DATA", data);
  vi.stubEnv("HOME", join(data, "home"));
  vi.stubEnv("CODEX_HOME", "");
  vi.stubEnv("COPILOT_HOME", "");
  vi.stubEnv("XDG_CONFIG_HOME", "");
}, 60_000);
afterAll(async () => {
  vi.unstubAllEnvs();
  await fx.cleanup();
  rmSync(data, { recursive: true, force: true });
});
afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = 0;
});

async function run(...args: string[]): Promise<string> {
  vi.spyOn(process, "cwd").mockReturnValue(fx.dir);
  let out = "";
  const grab = (c: unknown) => {
    out += String(c);
    return true;
  };
  vi.spyOn(process.stdout, "write").mockImplementation(grab);
  vi.spyOn(process.stderr, "write").mockImplementation(grab);
  const program = new Command().exitOverride();
  registerIgnores(program);
  await program.parseAsync(["node", "codeplumb", "ignores", ...args]);
  return out;
}

describe("codeplumb ignores", () => {
  it("lists nothing, adds, lists, refuses, and removes", async () => {
    expect(await run()).toContain("No ignores");

    const added = await run("add", "third_party/**", "--kind", "vendored", "--reason", "copied in");
    expect(added).toContain("Added third_party/**");
    expect(process.exitCode).toBe(0);
    const file = JSON.parse(readFileSync(join(fx.dir, ".codeplumb/ignore.json"), "utf8"));
    expect(file.entries).toEqual([
      { glob: "third_party/**", kind: "vendored", reason: "copied in", source: "user" },
    ]);
    expect(await run()).toMatch(/third_party\/\*\*\s+vendored\s+user\s+copied in/);
    const json = JSON.parse(await run("list", "--json")) as { glob: string }[];
    expect(json.map((e) => e.glob)).toEqual(["third_party/**"]);

    const refused = await run("add", "src/**", "--kind", "build", "--reason", "x");
    expect(refused).toContain("refused");
    expect(refused).toContain("3 of 3");
    expect(process.exitCode).toBe(1);
    process.exitCode = 0;
    expect(await run("add", "../x", "--kind", "build", "--reason", "x")).toContain("refused");
    process.exitCode = 0;
    await run("add", "x/**", "--kind", "bogus", "--reason", "x");
    expect(process.exitCode).toBe(1);
    process.exitCode = 0;

    expect(await run("remove", "third_party/**")).toContain("Removed");
    await run("remove", "third_party/**");
    expect(process.exitCode).toBe(1);
  });

  it("prints the init summary line", () => {
    const e = (kind: "build" | "deps", source: "agent" | "user") => ({
      glob: "g",
      kind,
      reason: "r",
      source,
    });
    expect(ignoreSummaryLine({ version: 1, entries: [] })).toBe(
      "Ignores: none. Run /codeplumb:init in your agent to review ignores",
    );
    expect(
      ignoreSummaryLine({
        version: 1,
        entries: [e("build", "agent"), e("build", "agent"), e("deps", "agent")],
      }),
    ).toBe("Ignores: build 2, deps 1");
    expect(ignoreTable({ version: 1, entries: [] })[0]).toContain("No ignores");
  });
});
