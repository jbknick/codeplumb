import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type CodePlumbConfig,
  type Group,
  indexRepo,
  loadConfig,
  loadRules,
  openStore,
  type PrecisionTable,
  type Rules,
  RulesSchema,
  resolvePaths,
} from "@codeplumb/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { seedTeamCache } from "../testing/teamCacheSeed.js";
import { catchInput } from "./catchLog.js";
import {
  type CrossingFinding,
  type CycleFinding,
  type DupFinding,
  type Finding,
  formatFinding,
  type SuppressionFinding,
} from "./findings.js";
import { checkContext, checkFile } from "./postToolUse.js";
import { markRequired } from "./required.js";
import { suppressionFindings } from "./suppressions.js";
import { assertTempHome } from "./testkit.js";

interface Fx {
  dir: string;
  git: (args: string[]) => string;
  cleanup(): Promise<void>;
}
const helperPath = "../../../core/test/helpers/fixture.js";
const { materializeFixture } = (await import(/* @vite-ignore */ helperPath)) as {
  materializeFixture: (name: string, opts?: object) => Promise<Fx>;
};
const fixtureDir = join(dirname(fileURLToPath(import.meta.url)), "../../../../fixtures/overlay-groups");
const EDIT = readFileSync(join(fixtureDir, "invoice.edited.txt"), "utf8");

const rules = (checks: Partial<Rules["checks"]> = {}, groups: Rules["groups"] = []): Rules =>
  RulesSchema.parse({ version: 2, groups, checks });

const dup = (path = "src/a.ts"): DupFinding => ({
  kind: "duplicate",
  symbolId: "a",
  existingId: "b",
  name: "total",
  path,
  line: 3,
  existing: "sum",
  existingPath: "src/b.ts",
  existingLine: 1,
  tier: "exact",
  score: 1,
  action: "Reuse it.",
  inline: false,
});
const cycle = (): CycleFinding => ({ kind: "cycle", files: ["a.ts", "b.ts"] });
const supp = (path = "src/a.ts"): SuppressionFinding => ({
  kind: "suppression",
  path,
  line: 2,
  what: "@ts-ignore",
});
const cross = (groupId: string, extra: Partial<CrossingFinding> = {}): CrossingFinding => ({
  kind: "crossing",
  srcName: "f",
  srcPath: "src/orders/a.ts",
  srcLine: 1,
  srcGroup: groupId,
  srcGroupId: groupId,
  dstName: "g",
  dstPath: "src/catalog/b.ts",
  dstLine: 1,
  dstGroup: "Catalog",
  ...extra,
});
const ORDERS = {
  id: "orders",
  name: "Orders",
  selectors: [{ type: "glob", glob: "src/orders/**" }],
  mayUse: [],
};
const LOW: PrecisionTable = { bar: 0.97, languages: { typescript: 0.9 }, source: "test" };

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "codeplumb-required-")));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** A git repo whose `main` holds `base` as rules.json (when given); `working` then replaces the file on disk. */
function repoWith(base: object | undefined, working?: object): CodePlumbConfig {
  const git = (...a: string[]) =>
    execFileSync("git", ["-c", "commit.gpgsign=false", ...a], { cwd: root, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("config", "user.name", "t");
  git("config", "user.email", "t@example.invalid");
  writeFileSync(join(root, "a.txt"), "x\n");
  if (base !== undefined) {
    mkdirSync(join(root, ".codeplumb"), { recursive: true });
    writeFileSync(join(root, ".codeplumb/rules.json"), JSON.stringify(base));
  }
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  if (working !== undefined) {
    mkdirSync(join(root, ".codeplumb"), { recursive: true });
    writeFileSync(join(root, ".codeplumb/rules.json"), JSON.stringify(working));
  }
  return {} as CodePlumbConfig;
}

describe("markRequired", () => {
  it("a base checks.duplicates block marks a duplicate, a cycle and a suppression of its own check", () => {
    const cfg = repoWith({ version: 2, groups: [], checks: { duplicates: "block", cycles: "block" } });
    const base = suppressionFindings(root, cfg).baseRules();
    const fs: Finding[] = [dup(), cycle(), supp()];
    expect(markRequired(fs, base)).toBe(2);
    expect(formatFinding(fs[0] as Finding)).toMatch(/ \(Required in CI\)$/);
    expect(formatFinding(fs[1] as Finding)).toBe("new import cycle: a.ts -> b.ts -> a.ts (Required in CI)");
    expect(formatFinding(fs[2] as Finding)).not.toContain("Required in CI");
  });

  it("a block only in the working tree marks nothing", () => {
    const cfg = repoWith(
      { version: 2, groups: [], checks: { duplicates: "warn" } },
      { version: 2, groups: [], checks: { duplicates: "block" } },
    );
    const base = suppressionFindings(root, cfg).baseRules();
    expect(base?.checks.duplicates).toBe("warn");
    const fs: Finding[] = [dup()];
    expect(markRequired(fs, base)).toBe(0);
    expect(formatFinding(fs[0] as Finding)).toBe(
      "CodePlumb: total (src/a.ts:3) looks like sum in src/b.ts:1 [exact 1.00]. Reuse it.",
    );
  });

  it("a group mode block marks the crossings out of that group only", () => {
    const r = rules({}, [
      { ...ORDERS, mode: "block" },
      { ...ORDERS, id: "billing", name: "Billing", mayUse: [] },
    ] as unknown as Rules["groups"]);
    const fs: Finding[] = [cross("orders"), cross("billing")];
    expect(markRequired(fs, r)).toBe(1);
    expect((fs[0] as CrossingFinding).requiredInCi).toBe(true);
    expect((fs[1] as CrossingFinding).requiredInCi).toBeUndefined();
  });

  it("checks.crossings block with a group mode warn leaves that group unmarked", () => {
    const r = rules({ crossings: "block" }, [
      { ...ORDERS, mode: "warn" },
      { ...ORDERS, id: "billing", name: "Billing" },
    ] as unknown as Rules["groups"]);
    const fs: Finding[] = [cross("orders"), cross("billing")];
    expect(markRequired(fs, r)).toBe(1);
    expect((fs[0] as CrossingFinding).requiredInCi).toBeUndefined();
    expect((fs[1] as CrossingFinding).requiredInCi).toBe(true);
  });

  it("a precision table below the bar gives a duplicate the note and no marker, and keeps a suppression marked", () => {
    const r = rules({ duplicates: "block", suppressions: "block" });
    const d = dup();
    const s = supp("src/a.ts");
    expect(markRequired([d, s], r, LOW)).toBe(1);
    expect(d.requiredInCi).toBeUndefined();
    expect(formatFinding(d)).toBe(
      "CodePlumb: total (src/a.ts:3) looks like sum in src/b.ts:1 [exact 1.00]. Reuse it. (block not applied: typescript edge precision 0.9 is below 0.97)",
    );
    expect(s.requiredInCi).toBe(true);
    expect(formatFinding(s)).toBe("added suppression at src/a.ts:2: @ts-ignore (Required in CI)");
  });

  it("a version 1 base marks nothing, and no base, no file or an invalid file is undefined", () => {
    const cfg = repoWith({ version: 1, groups: [], checks: { duplicates: "warn" } });
    const base = suppressionFindings(root, cfg).baseRules();
    expect(base?.version).toBe(1);
    expect(markRequired([dup(), cycle(), supp(), cross("orders")], base)).toBe(0);
    for (const rules of [undefined, { version: 7 }]) {
      rmSync(root, { recursive: true, force: true });
      root = realpathSync(mkdtempSync(join(tmpdir(), "codeplumb-required-")));
      expect(suppressionFindings(root, repoWith(rules)).baseRules()).toBeUndefined();
    }
    expect(markRequired([dup()], undefined)).toBe(0);
  });

  it("a suppression in .eslintrc.json with suppressions block is marked", () => {
    const f = supp(".eslintrc.json");
    expect(markRequired([f], rules({ suppressions: "block" }))).toBe(1);
    expect(formatFinding(f)).toBe("added suppression at .eslintrc.json:2: @ts-ignore (Required in CI)");
  });

  it("a team crossing in check mode keeps its own ending and nothing else", () => {
    const f = cross("orders", { team: true, required: true });
    const before = formatFinding(f);
    expect(before.endsWith("does not list. Required check in CI.")).toBe(true);
    expect(
      markRequired(
        [f],
        rules({ crossings: "block" }, [{ ...ORDERS, mode: "block" }] as unknown as Rules["groups"]),
      ),
    ).toBe(0);
    expect(formatFinding(f)).toBe(before);
  });

  it("checks.crossings off drops a local crossing and keeps a team one", async () => {
    const fx = await materializeFixture("overlay-groups");
    try {
      const env = { ...process.env, HOME: join(root, "home"), CLAUDE_PLUGIN_DATA: join(root, "data") };
      assertTempHome(env.HOME);
      const groups = JSON.parse(readFileSync(join(fixtureDir, "groups.json"), "utf8")) as Group[];
      const write = (mode: "off" | "warn") => {
        mkdirSync(join(fx.dir, ".codeplumb"), { recursive: true });
        writeFileSync(
          join(fx.dir, ".codeplumb/rules.json"),
          JSON.stringify({ version: 2, groups, checks: { crossings: mode } }),
        );
      };
      const paths = resolvePaths(fx.dir, env);
      await indexRepo(paths, { layer: "main" });
      // The team's groups carry other ids, so they do not shadow the rules.json groups.
      seedTeamCache(
        paths,
        groups.map((g) => ({
          ...g,
          id: `team-${g.id}`,
          name: `Team ${g.name}`,
          mayUse: g.mayUse?.map((m) => `team-${m}`) ?? null,
        })),
      );
      writeFileSync(join(fx.dir, "src/orders/invoice.ts"), EDIT);
      await indexRepo(paths, { layer: "working", files: ["src/orders/invoice.ts"] });
      const run = async (mode: "off" | "warn") => {
        write(mode);
        const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
        try {
          const r = loadRules(fx.dir).rules;
          const config = loadConfig(paths);
          const ctx = checkContext(paths, store, config, r.checks, suppressionFindings(fx.dir, config), r);
          return await checkFile(ctx, "src/orders/invoice.ts", {});
        } finally {
          store.close();
        }
      };
      const on = await run("warn");
      expect(on.found.some((f) => f.kind === "crossing")).toBe(true);
      expect(on.foundTeam.length).toBeGreaterThan(0);
      // The rules cache is keyed by mtime and size: the two files differ in size, so the change is seen.
      const off = await run("off");
      expect(off.found.filter((f) => f.kind === "crossing")).toEqual([]);
      expect(off.foundTeam.length).toBe(on.foundTeam.length);
    } finally {
      await fx.cleanup();
    }
  }, 60_000);

  it("the catch-log key of a marked suppression equals the unmarked one", () => {
    const plain = supp();
    const marked = supp();
    markRequired([marked], rules({ suppressions: "block" }));
    expect(marked.requiredInCi).toBe(true);
    expect(catchInput(marked)).toEqual(catchInput(plain));
    const d1 = dup();
    const d2: DupFinding = { ...dup(), blockNote: "block not applied: x" };
    expect(catchInput(d2)).toEqual(catchInput(d1));
    const c1 = cross("orders");
    const c2 = { ...cross("orders"), srcGroupId: "other", requiredInCi: true as const };
    expect(catchInput(c2)).toEqual(catchInput(c1));
  });
});
