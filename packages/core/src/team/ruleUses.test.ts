import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LIMITS, RuleUseSchema } from "@codeplumb/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { saveProjectConfig } from "../config/index.js";
import { resolvePaths } from "../paths/index.js";
import { makeRepo } from "../recipe/testkit.js";
import type { ForbidUses } from "../rules/forbid.js";
import { buildRuleUseRecords } from "./ruleUses.js";
import { buildMainSnapshotOfHead } from "./upload.js";

vi.setConfig({ testTimeout: 60_000 });

const row = (rule: string, uses = 1, files = 1, timedOut = false): ForbidUses => ({
  rule,
  uses: timedOut ? 0 : uses,
  files: timedOut ? 0 : files,
  timedOut,
});

describe("buildRuleUseRecords", () => {
  it("sorts the records by rule id whatever the order of the rules", () => {
    const { records, drops } = buildRuleUseRecords([
      row("no-moment", 12, 5),
      row("a-rule", 0, 0),
      row("no-lodash"),
    ]);
    expect(records).toEqual([
      { rule: "a-rule", uses: 0, files: 0 },
      { rule: "no-lodash", uses: 1, files: 1 },
      { rule: "no-moment", uses: 12, files: 5 },
    ]);
    expect(drops).toEqual({ bad_id: 0, timed_out: 0, over_limit: 0 });
    for (const r of records) expect(RuleUseSchema.safeParse(r).success).toBe(true);
  });

  it("sends no record for a rule that timed out, and counts it", () => {
    const { records, drops } = buildRuleUseRecords([row("slow", 0, 0, true), row("fast", 3, 2)]);
    expect(records).toEqual([{ rule: "fast", uses: 3, files: 2 }]);
    expect(drops).toEqual({ bad_id: 0, timed_out: 1, over_limit: 0 });
  });

  it("skips a rule whose id the protocol does not accept, and counts it", () => {
    const bad = ["No-Moment", "", "a".repeat(65), "has space", "né", "a/b", "dot.id", "id\n"];
    const { records, drops } = buildRuleUseRecords([...bad.map((r) => row(r)), row("good")]);
    expect(records).toEqual([{ rule: "good", uses: 1, files: 1 }]);
    expect(drops).toEqual({ bad_id: bad.length, timed_out: 0, over_limit: 0 });
  });

  it("sends the first 200 by sorted id and counts the rest", () => {
    const ids = Array.from({ length: 230 }, (_, i) => `rule-${String(i).padStart(3, "0")}`);
    const { records, drops } = buildRuleUseRecords([...ids].reverse().map((r) => row(r)));
    expect(records).toHaveLength(LIMITS.rule_uses);
    expect(records.map((r) => r.rule)).toEqual(ids.slice(0, 200));
    expect(drops.over_limit).toBe(30);
  });

  it("sends the same records for the same rules, so a resend is byte-identical", () => {
    const rows = [row("b", 2, 1), row("a", 1, 1), row("c", 3, 3)];
    expect(JSON.stringify(buildRuleUseRecords(rows).records)).toBe(
      JSON.stringify(buildRuleUseRecords([...rows].reverse()).records),
    );
  });

  it("sends nothing for no rules", () => {
    expect(buildRuleUseRecords([])).toEqual({
      records: [],
      drops: { bad_id: 0, timed_out: 0, over_limit: 0 },
    });
  });
});

describe("the rule uses of a main snapshot", () => {
  const cleanups: (() => void)[] = [];
  afterEach(() => {
    for (const c of cleanups.splice(0)) c();
  });

  const rules = {
    version: 1,
    groups: [],
    forbid: [
      { id: "no-moment", files: ["src/**/*.ts"], regex: 'from "moment"', message: "use date-fns" },
      { id: "no-lodash", files: ["src/**/*.ts"], regex: 'from "lodash"', message: "use native" },
    ],
    judgment: [],
    checks: { cycles: "warn", duplicates: "warn", suppressions: "warn", forbid: "warn" },
  };

  async function build(files: Record<string, string>, opts: { ruleUses?: boolean }, exclude?: string[]) {
    const r = await makeRepo(files);
    r.git(["remote", "add", "origin", "https://github.com/acme/app.git"]);
    const data = mkdtempSync(join(tmpdir(), "codeplumb-rule-uses-"));
    cleanups.push(() => rmSync(data, { recursive: true, force: true }));
    const paths = resolvePaths(r.dir, { HOME: join(data, "home"), CLAUDE_PLUGIN_DATA: data });
    if (exclude !== undefined) saveProjectConfig(paths, { exclude });
    return buildMainSnapshotOfHead(paths, opts);
  }

  const files = {
    "package.json": JSON.stringify({ name: "app" }),
    ".codeplumb/rules.json": JSON.stringify(rules),
    "src/a.ts": 'import moment from "moment";\nimport m2 from "moment";\nexport const a = 1;\n',
    "src/b.ts": 'import moment from "moment";\nexport const b = 1;\n',
  };

  it("counts the uses and files of each rule over the committed files, sorted by id", async () => {
    const built = await build(files, { ruleUses: true });
    expect(built.snapshot.rule_uses).toEqual([
      { rule: "no-lodash", uses: 0, files: 0 },
      { rule: "no-moment", uses: 3, files: 2 },
    ]);
    expect(built.ruleUseDrops).toEqual({ bad_id: 0, timed_out: 0, over_limit: 0 });
  });

  it("builds none when the switch is off", async () => {
    const built = await build(files, {});
    expect(built.snapshot.rule_uses).toBeUndefined();
    expect(built.ruleUseDrops).toEqual({ bad_id: 0, timed_out: 0, over_limit: 0 });
  });

  it("builds none for a repository with no forbid rule", async () => {
    const built = await build(
      { "package.json": files["package.json"], "src/a.ts": files["src/a.ts"] },
      { ruleUses: true },
    );
    expect(built.snapshot.rule_uses).toBeUndefined();
  });

  it("sends byte-identical records for one commit whatever this machine's exclude list says", async () => {
    const plain = await build(files, { ruleUses: true });
    const excluding = await build(files, { ruleUses: true }, ["src/b.ts", "src/**"]);
    const other = await build(files, { ruleUses: true }, ["nothing/**"]);
    const bytes = (b: typeof plain) => JSON.stringify(b.snapshot.rule_uses);
    expect(bytes(plain)).toContain('"no-moment","uses":3,"files":2');
    expect(bytes(excluding)).toBe(bytes(plain));
    expect(bytes(other)).toBe(bytes(plain));
  });
});
