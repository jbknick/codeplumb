import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WaiversSchema } from "@codeplumb/core";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCheck } from "../check/run.js";
import { assertTempHome } from "../hooks/testkit.js";
import { registerWaive } from "./waive.js";

let dir: string;
let repo: string;
const saved = { ...process.env };

const g = (...a: string[]): string =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...a], {
    cwd: repo,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
const put = (rel: string, text: string): void => {
  fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
  fs.writeFileSync(path.join(repo, rel), text);
};
const waiversPath = (): string => path.join(repo, ".codeplumb/waivers.json");
const read = (): { waivers: { key: string; check: string; reason: string; expires: string }[] } =>
  JSON.parse(fs.readFileSync(waiversPath(), "utf8"));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-11T12:00:00Z") });
  dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "codeplumb-waive-"));
  process.env.HOME = path.join(dir, "home");
  process.env.CLAUDE_PLUGIN_DATA = path.join(dir, "data");
  delete process.env.CODEX_HOME;
  assertTempHome();
  repo = path.join(dir, "repo");
  fs.mkdirSync(repo);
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
});
afterEach(() => {
  vi.useRealTimers();
  process.env = { ...saved };
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

async function waive(args: string[]): Promise<{ out: string; err: string; code: number | undefined }> {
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
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(repo);
  process.exitCode = undefined;
  const program = new Command().name("codeplumb").version("9.9.9").exitOverride();
  registerWaive(program);
  await program.parseAsync(["node", "codeplumb", "waive", ...args]);
  const code = process.exitCode as number | undefined;
  process.exitCode = undefined;
  cwd.mockRestore();
  vi.restoreAllMocks();
  return { out: out.join(""), err: err.join(""), code };
}

const boundaryKey = async (): Promise<string> => {
  const hit = (await runCheck(repo, { base: "main" })).findings.find((f) => f.check === "boundary");
  if (hit === undefined) throw new Error("no boundary finding");
  return hit.key;
};

describe("codeplumb waive", () => {
  it("waives the key of the boundary finding with its check and an expiry 30 days out", async () => {
    const key = await boundaryKey();
    const r = await waive([key, "--reason", "Orders API move"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain(`Waived ${key} (boundary) until 2027-01-10.`);
    const file = fs.readFileSync(waiversPath(), "utf8");
    expect(file.endsWith("\n")).toBe(true);
    expect(WaiversSchema.parse(JSON.parse(file)).waivers).toEqual([
      { key, check: "boundary", reason: "Orders API move", expires: "2027-01-10" },
    ]);
    expect(Object.keys(read().waivers[0] ?? {})).toEqual(["key", "check", "reason", "expires"]);
  });

  it("exits 2 and writes nothing for --days 91, a bad --days, a long or multi-line reason and a bad key", async () => {
    const key = "0123456789abcdef";
    for (const args of [
      [key, "--reason", "x", "--days", "91"],
      [key, "--reason", "x", "--days", "0"],
      [key, "--reason", "x", "--days", "2.5"],
      [key, "--reason", "x".repeat(201), "--check", "boundary"],
      [key, "--reason", "two\nlines", "--check", "boundary"],
      ["XYZ", "--reason", "x", "--check", "boundary"],
    ]) {
      const r = await waive(args);
      expect(r.code, args.join(" ")).toBe(2);
      expect(r.err).toMatch(/^codeplumb: /);
    }
    expect(fs.existsSync(waiversPath())).toBe(false);
  });

  it("exits 2 when --reason is missing", async () => {
    const r = await waive(["0123456789abcdef", "--check", "boundary"]);
    expect(r.code).toBe(2);
    expect(r.err).toContain("--reason is required");
    expect(fs.existsSync(waiversPath())).toBe(false);
  });

  it("exits 2 for an unknown key, with the message and nothing written", async () => {
    const r = await waive(["0123456789abcdef", "--reason", "x", "--json"]);
    expect(r.code).toBe(2);
    expect(r.out).toBe("");
    expect(r.err).toBe(
      "codeplumb: unknown key 0123456789abcdef: run codeplumb check to list keys, or pass --check\n",
    );
    expect(fs.existsSync(waiversPath())).toBe(false);
  });

  it("--check skips the lookup", async () => {
    const r = await waive(["0123456789abcdef", "--reason", "x", "--check", "cycle", "--days", "90"]);
    expect(r.code).toBe(0);
    expect(read().waivers).toEqual([
      { key: "0123456789abcdef", check: "cycle", reason: "x", expires: "2027-03-11" },
    ]);
    expect((await waive(["0123456789abcdef", "--reason", "x", "--check", "import"])).code).toBe(2);
  });

  it("replaces the same key, removes an expired entry and sorts by key", async () => {
    put(
      ".codeplumb/waivers.json",
      JSON.stringify({
        version: 1,
        waivers: [
          { key: "ffffffffffffffff", check: "cycle", reason: "keep", expires: "2026-12-11" },
          { key: "aaaaaaaaaaaaaaaa", check: "duplicate", reason: "old", expires: "2026-12-10" },
          { key: "0123456789abcdef", check: "cycle", reason: "before", expires: "2026-12-20" },
        ],
      }),
    );
    const r = await waive(["0123456789abcdef", "--reason", "  after  ", "--check", "boundary"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("Removed 1 expired waiver(s).");
    expect(read().waivers).toEqual([
      { key: "0123456789abcdef", check: "boundary", reason: "after", expires: "2027-01-10" },
      { key: "ffffffffffffffff", check: "cycle", reason: "keep", expires: "2026-12-11" },
    ]);
  });

  it("prints the --json shape and one stderr line on an error", async () => {
    const key = await boundaryKey();
    const r = await waive([key, "--reason", "r", "--json"]);
    expect(JSON.parse(r.out)).toEqual({ key, check: "boundary", expires: "2027-01-10", removedExpired: 0 });
    put(".codeplumb/waivers.json", "{broken");
    const bad = await waive([key, "--reason", "r", "--json"]);
    expect(bad.code).toBe(1);
    expect(bad.out).toBe("");
    expect(bad.err).toMatch(/^codeplumb: waivers\.json is invalid: .*\n$/);
    expect(fs.readFileSync(waiversPath(), "utf8")).toBe("{broken");
  });
});
