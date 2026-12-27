import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  appendCatches,
  buildLocalCounts,
  type CatchEntry,
  loadRules,
  resolvePaths,
  saveProjectConfig,
  serializeDriftCounts,
  writeLedger,
} from "@codeplumb/core";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assertTempHome } from "../hooks/testkit.js";
import { registerReport } from "./report.js";

let dir: string;
let fetchSpy: ReturnType<typeof vi.spyOn>;
const saved = { ...process.env };
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "codeplumb-report-"));
  process.env.HOME = path.join(dir, "home");
  process.env.CLAUDE_PLUGIN_DATA = dir;
  process.env.CODEPLUMB_INSTALL_FILE = path.join(dir, "install-id");
  delete process.env.CODEX_HOME;
  assertTempHome();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-05T12:00:00.000Z"));
  fetchSpy = vi.spyOn(globalThis, "fetch");
});
afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled();
  process.env = { ...saved };
  process.exitCode = 0;
  vi.useRealTimers();
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

const T = "2026-12-05T10:00:00.000Z";
const e = (
  event: CatchEntry["event"],
  check: string,
  key: string,
  p = `packages/${check}/src/${key}.ts`,
): CatchEntry => ({
  ts: event === "caught" ? T : "2026-12-05T10:30:00.000Z",
  session: "feedfacefeedface",
  check,
  key,
  path: p,
  event,
  reprompted: true,
});

/** crossings 4/3/0, cycles 1/1/0, duplicates 6/4/1, suppressions 0/0/0 (no open key is over 24 hours old). */
function seed(): CatchEntry[] {
  const entries: CatchEntry[] = [];
  for (const k of ["a1", "a2", "a3", "a4"]) entries.push(e("caught", "boundary", k));
  for (const k of ["a1", "a2", "a3"]) entries.push(e("fixed", "boundary", k));
  entries.push(e("caught", "cycle", "c1"), e("fixed", "cycle", "c1"));
  for (const k of ["d1", "d2", "d3", "d4", "d5", "d6"]) entries.push(e("caught", "duplicate", k));
  for (const k of ["d1", "d2", "d3", "d4"]) entries.push(e("fixed", "duplicate", k));
  entries.push(e("stale", "duplicate", "d5"));
  appendCatches(resolvePaths(process.cwd()).logsDir, entries);
  return entries;
}

async function run(args: string[]): Promise<{ stdout: string; stderr: string; code: number }> {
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
  process.exitCode = 0;
  const program = new Command().exitOverride();
  registerReport(program);
  await program.parseAsync(["node", "codeplumb", "report", "counts", ...args]);
  const code = Number(process.exitCode ?? 0);
  process.exitCode = 0;
  vi.mocked(process.stdout.write).mockRestore();
  vi.mocked(process.stderr.write).mockRestore();
  return { stdout: out.join(""), stderr: err.join(""), code };
}

const turnOn = (): void => {
  const paths = resolvePaths(process.cwd());
  fs.mkdirSync(path.dirname(paths.configPath), { recursive: true });
  fs.writeFileSync(
    paths.configPath,
    JSON.stringify({ team: { server: "https://codeplumb.example.com", org: "acme" } }),
  );
  saveProjectConfig(paths, { team: { counts: true } });
};

const TABLE = [
  "CHECK         CAUGHT  FIXED  STALE",
  "crossings          4      3      0",
  "cycles             1      1      0",
  "duplicates         6      4      1",
  "suppressions       0      0      0",
].join("\n");

describe("codeplumb report counts", () => {
  it("--dry-run prints exactly serializeDriftCounts and a newline", async () => {
    const entries = seed();
    const r = await run(["--dry-run", "--month", "2026-12"]);
    const paths = resolvePaths(process.cwd());
    const expected = serializeDriftCounts(
      buildLocalCounts({
        month: "2026-12",
        install: fs.readFileSync(path.join(dir, "install-id"), "utf8"),
        entries,
        rules: loadRules(paths.root).rules,
      }),
    );
    expect(r.stdout).toBe(`${expected}\n`);
    expect(r.code).toBe(0);
    expect(r.stdout).not.toContain("packages/");
  });

  it("--dry-run adds what another worktree of the repo left at its last send, as a send would", async () => {
    seed();
    turnOn();
    const other = { ...resolvePaths(process.cwd()), logsDir: path.join(dir, "other-logs") };
    writeLedger(other, { server: "https://codeplumb.example.com", org: "acme" }, "2026-12", [
      { check: "crossings", group: null, event: "caught", count: 7 },
    ]);
    const r = await run(["--dry-run", "--month", "2026-12"]);
    expect(JSON.parse(r.stdout).rows).toContainEqual({
      check: "crossings",
      group: null,
      event: "caught",
      count: 11,
    });
  });

  it("--dry-run says team.counts is off on stderr, and nothing when it is on", async () => {
    seed();
    const off = await run(["--dry-run", "--month", "2026-12"]);
    expect(off.stderr).toBe("team.counts is off: nothing is sent\n");
    turnOn();
    const on = await run(["--dry-run", "--month", "2026-12"]);
    expect(on.stderr).toBe("");
    expect(on.stdout).toBe(off.stdout);
  });

  it("--month 2026-13 exits 2 with its stderr line and prints nothing", async () => {
    const r = await run(["--month", "2026-13"]);
    expect(r).toEqual({ stdout: "", stderr: "codeplumb: --month must be YYYY-MM\n", code: 2 });
  });

  it("makes no network request", async () => {
    seed();
    await run(["--month", "2026-12"]);
    await run(["--dry-run"]);
    await run(["--json"]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("the text table equals the example, footer included, off and on", async () => {
    seed();
    const off = await run(["--month", "2026-12"]);
    expect(off.stdout).toBe(
      `${TABLE}\nMonth: 2026-12. Local counts are off for this machine (team.counts). Nothing is sent by this command.\n`,
    );
    expect(off.stderr).toBe("");
    turnOn();
    const on = await run(["--month", "2026-12"]);
    expect(on.stdout).toBe(
      `${TABLE}\nMonth: 2026-12. Local counts are on for this machine (team.counts). Nothing is sent by this command.\n`,
    );
    expect(on.stderr).toBe("");
  });
});
