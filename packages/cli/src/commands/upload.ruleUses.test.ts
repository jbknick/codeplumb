// `codeplumb upload` of `main`: how many uses each forbid rule still has rides along as `l` records, only with
// `--rule-uses` or when `team.upload.counts` is on, and the checkout has a forbid rule and the server takes them.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CodePlumbPaths,
  resetTeamProtocolCache,
  resolvePaths,
  saveProjectConfig,
} from "@codeplumb/core";
import { decodePart, FIELD_SINCE, type PartRecord } from "@codeplumb/protocol";
import { type FakeServer, startFakeServer } from "@codeplumb/protocol/testing";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ruleUseLines, runUpload, type UploadOptions } from "./upload.js";

/** One below the protocol version that introduced rule-use records (`FIELD_SINCE.rule_uses`): an older server. */
const BELOW = (FIELD_SINCE.rule_uses ?? 1) - 1;

interface UploadFixture {
  dir: string;
  git: (args: string[]) => string;
  cleanup(): Promise<void>;
}
const helperPath = "../../../core/test/helpers/upload-fixture.js";
const { materializeUploadFixture } = (await import(/* @vite-ignore */ helperPath)) as {
  materializeUploadFixture: (
    name: string,
    opts: { dirName: string; origin?: string },
  ) => Promise<UploadFixture>;
};

const REPO = "fixture/pnpm-turbo";
const CI_TOKEN = "gct_ci-rule-uses-3b7e";
const RULES = {
  version: 1,
  groups: [],
  forbid: [
    { id: "no-replace", files: ["**/*.ts"], regex: "\\.replace\\(", message: "do not replace" },
    { id: "no-never", files: ["**/*.ts"], regex: "zzzzqqqq", message: "never matches" },
  ],
  judgment: [],
  checks: { cycles: "warn", duplicates: "warn", suppressions: "warn", forbid: "warn" },
};

let fx: UploadFixture;
let data: string;
let paths: CodePlumbPaths;
let fake: FakeServer;

beforeAll(async () => {
  fx = await materializeUploadFixture("pnpm-turbo", {
    dirName: "pnpm-turbo",
    origin: "https://github.com/fixture/pnpm-turbo.git",
  });
  // `plain` has no forbid rule; `ruled` adds two
  fx.git(["branch", "plain"]);
  fx.git(["checkout", "-q", "-b", "ruled"]);
  mkdirSync(join(fx.dir, ".codeplumb"), { recursive: true });
  writeFileSync(join(fx.dir, ".codeplumb/rules.json"), `${JSON.stringify(RULES, null, 2)}\n`);
  fx.git(["add", "-A", "-f"]);
  fx.git(["commit", "-q", "-m", "rules"]);
  data = mkdtempSync(join(tmpdir(), "codeplumb-upload-rule-uses-"));
  paths = resolvePaths(fx.dir, { HOME: join(data, "home"), CLAUDE_PLUGIN_DATA: data });
}, 60_000);
afterAll(async () => {
  rmSync(data, { recursive: true, force: true });
  await fx.cleanup();
});
beforeEach(async () => {
  resetTeamProtocolCache();
  fake = await startFakeServer({ tokens: [CI_TOKEN], repo: REPO });
  fx.git(["checkout", "-q", "ruled"]);
  setSwitch(true);
});
afterEach(async () => {
  await fake.close();
});

/** Sets `team.upload.counts` in this machine's config file. */
function setSwitch(on: boolean): void {
  saveProjectConfig(paths, {
    team: { server: "https://codeplumb.example.com", org: "acme", upload: { counts: on } },
  });
}

interface Run {
  code: number;
  out: string;
  err: string;
  bodies: string[];
  raws: Uint8Array[];
}

async function upload(opts: UploadOptions): Promise<Run> {
  const run: Run = { code: 0, out: "", err: "", bodies: [], raws: [] };
  run.code = await runUpload(
    {
      paths,
      env: {
        CODEPLUMB_CREDENTIALS_FILE: join(data, "no-credentials.json"),
        CODEPLUMB_SERVER: fake.url,
        CODEPLUMB_ORG: "acme",
        CODEPLUMB_TOKEN: CI_TOKEN,
      },
      out: (t) => {
        run.out += t;
      },
      err: (t) => {
        run.err += t;
      },
      now: () => 0,
      sleep: async () => undefined,
      fetch: async (input, init) => {
        const body = init?.body;
        if (typeof body === "string") run.bodies.push(body);
        if (body instanceof Uint8Array) run.raws.push(body);
        return fetch(input, init);
      },
    },
    opts,
  );
  return run;
}

const MAIN: UploadOptions = { forceMain: true };
const beginOf = (run: Run) =>
  JSON.parse(run.bodies.find((b) => b.includes('"kind":"main"')) ?? "{}") as {
    counts: Record<string, number>;
  };
const ls = (run: Run): Extract<PartRecord, { t: "l" }>[] =>
  run.raws.flatMap((raw) => decodePart(raw, undefined, "main")).filter((r) => r.t === "l");

describe("codeplumb upload: rule uses of main", () => {
  it("sends one l record per forbid rule, sorted by id, and counts them, to a server that takes them", async () => {
    const run = await upload(MAIN);
    expect(run).toMatchObject({ code: 0 });
    const sent = ls(run);
    expect(sent.map((r) => r.rule)).toEqual(["no-never", "no-replace"]);
    expect(sent[0]).toMatchObject({ uses: 0, files: 0 });
    expect(sent[1]?.uses).toBeGreaterThan(0);
    expect(sent[1]?.files).toBeGreaterThan(0);
    expect(beginOf(run).counts.rule_uses).toBe(2);
    expect(fake.state.snapshots.get(REPO)?.rule_uses).toEqual(sent.map(({ t: _t, ...rest }) => rest));
  });

  it("sends nothing with team.upload.counts off: no record and no count", async () => {
    setSwitch(false);
    const run = await upload(MAIN);
    expect(run).toMatchObject({ code: 0, err: "" });
    expect(ls(run)).toEqual([]);
    expect(beginOf(run).counts).not.toHaveProperty("rule_uses");
    expect(fake.state.snapshots.get(REPO)?.rule_uses).toBeUndefined();
  });

  it("sends them with --rule-uses and the switch off", async () => {
    setSwitch(false);
    const run = await upload({ ...MAIN, ruleUses: true });
    expect(run).toMatchObject({ code: 0, err: "" });
    expect(ls(run).map((r) => r.rule)).toEqual(["no-never", "no-replace"]);
    expect(beginOf(run).counts.rule_uses).toBe(2);
    setSwitch(false);
    const dry = await upload({ ...MAIN, ruleUses: true, dryRun: true });
    expect(dry.out.match(/\{"t":"l","rule":"no-(never|replace)"/g)).toHaveLength(2);
  });

  it("refuses --rule-uses with anything but a main upload, and sends nothing", async () => {
    for (const opts of [
      { pr: "1" },
      { branch: true },
      { pr: "1", close: true, head: "ruled" },
      { descriptions: true },
    ] satisfies UploadOptions[]) {
      const run = await upload({ ...opts, ruleUses: true });
      expect(run, JSON.stringify(opts)).toMatchObject({
        code: 2,
        err: "--rule-uses only applies to a main upload\n",
        bodies: [],
        raws: [],
      });
    }
  });

  it("sends nothing for a repository with no forbid rule", async () => {
    fx.git(["checkout", "-q", "plain"]);
    const run = await upload(MAIN);
    expect(run).toMatchObject({ code: 0, err: "" });
    expect(ls(run)).toEqual([]);
    expect(beginOf(run).counts).not.toHaveProperty("rule_uses");
  });

  it("sends an older server no l record, no count and no message", async () => {
    await fake.close();
    fake = await startFakeServer({ tokens: [CI_TOKEN], repo: REPO, protocolMax: BELOW });
    const run = await upload(MAIN);
    expect(run).toMatchObject({ code: 0, err: "" });
    expect(run.out).not.toMatch(/rule/);
    expect(ls(run)).toEqual([]);
    expect(beginOf(run).counts).not.toHaveProperty("rule_uses");
    expect(fake.state.snapshots.get(REPO)).toBeDefined();
  });

  it("sends the same bytes twice, so a resend is byte-identical", async () => {
    const a = await upload(MAIN);
    resetTeamProtocolCache();
    const b = await upload(MAIN);
    expect(JSON.stringify(ls(a))).toBe(JSON.stringify(ls(b)));
  });

  it("sends none with a pull request's change set", async () => {
    const run = await upload({
      pr: "1",
      base: "plain",
      head: "ruled",
      owner: "maya",
      headRef: "ruled",
      baseBranch: "plain",
      title: "Add rules",
    });
    expect(run.code).toBe(0);
    expect(run.raws.flatMap((raw) => decodePart(raw, undefined, "change_set")).some((r) => r.t === "l")).toBe(
      false,
    );
  });
});

describe("codeplumb upload --dry-run: rule uses", () => {
  it("prints the l records, and says how many on stderr", async () => {
    const dry = await upload({ ...MAIN, dryRun: true });
    expect(dry.code).toBe(0);
    expect(dry.out.match(/\{"t":"l","rule":"no-(never|replace)"/g)).toHaveLength(2);
    expect(dry.out).toContain('"rule_uses":2');
    expect(dry.err).toContain("rule_uses: 2 records\n");
    expect(dry.bodies).toEqual([]);
  });

  it("counts the rule uses in the summary", async () => {
    const dry = await upload({ ...MAIN, dryRun: true, summary: true });
    expect(dry.code).toBe(0);
    expect(JSON.parse(dry.out).fields.rule_uses).toMatchObject({ count: 2 });
  });

  it("prints no l record and no line with the switch off", async () => {
    setSwitch(false);
    const dry = await upload({ ...MAIN, dryRun: true });
    expect(dry.out).not.toContain('"t":"l"');
    expect(dry.err).not.toContain("rule_uses");
  });
});

describe("ruleUseLines", () => {
  const rec = (rule: string): PartRecord => ({ t: "l", rule, uses: 1, files: 1 });
  it("says nothing when there is nothing to say", () => {
    expect(ruleUseLines([], undefined)).toEqual([]);
    expect(ruleUseLines([], { bad_id: 0, timed_out: 0, over_limit: 0 })).toEqual([]);
  });
  it("counts the records and what was left out, and why", () => {
    expect(ruleUseLines([rec("a"), rec("b")], { bad_id: 3, timed_out: 1, over_limit: 30 })).toEqual([
      "rule_uses: 2 records; left out: 3 with an id the protocol does not accept, 1 that timed out, 30 beyond the first 200 by id",
    ]);
  });
  it("says so when every rule was left out", () => {
    expect(ruleUseLines([], { bad_id: 2, timed_out: 0, over_limit: 0 })).toEqual([
      "rule_uses: 0 records; left out: 2 with an id the protocol does not accept, 0 that timed out, 0 beyond the first 200 by id",
    ]);
  });
});
