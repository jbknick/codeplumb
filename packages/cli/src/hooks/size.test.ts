import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  indexRepo,
  loadConfig,
  loadRules,
  openStore,
  readCatches,
  recordStop,
  resolvePaths,
} from "@codeplumb/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkContext, checkFile, closeContext, settleNotes } from "./postToolUse.js";
import type { SuppressionLookup } from "./suppressions.js";
import { runHookText as runHook } from "./testkit.js";

interface MaterializedFixture {
  dir: string;
  git: (args: string[]) => string;
  cleanup(): Promise<void>;
}
const helperPath = "../../../core/test/helpers/fixture.js";
const { materializeFiles } = (await import(/* @vite-ignore */ helperPath)) as {
  materializeFiles: (files: Record<string, string>, repo?: string) => Promise<MaterializedFixture>;
};

const lines = (n: number, tag = "v"): string =>
  `${Array.from({ length: n }, (_, i) => `export const ${tag}${i} = ${i};`).join("\n")}\n`;

let fx: MaterializedFixture;
let data: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  data = mkdtempSync(join(tmpdir(), "codeplumb-size-hook-"));
  env = { ...process.env, HOME: join(data, "home"), CLAUDE_PLUGIN_DATA: data };
});
afterEach(async () => {
  rmSync(data, { recursive: true, force: true });
  await fx?.cleanup();
});

async function setup(rules: object | undefined, base: Record<string, number>) {
  const files: Record<string, string> = { "package.json": '{"name":"x"}\n' };
  for (const [rel, n] of Object.entries(base)) files[rel] = lines(n);
  fx = await materializeFiles(files);
  if (rules !== undefined) {
    mkdirSync(join(fx.dir, ".codeplumb"), { recursive: true });
    writeFileSync(join(fx.dir, ".codeplumb", "rules.json"), JSON.stringify(rules));
  }
  const paths = resolvePaths(fx.dir, env);
  await indexRepo(paths, { layer: "main" });
  return paths;
}
const edit = (rel: string, text: string, session = "s1") => {
  mkdirSync(join(fx.dir, rel, ".."), { recursive: true });
  writeFileSync(join(fx.dir, rel), text);
  return runHook(
    "post-tool-use",
    [],
    fx.dir,
    env,
    () => undefined,
    JSON.stringify({
      session_id: session,
      cwd: fx.dir,
      tool_name: "Write",
      tool_input: { file_path: join(fx.dir, rel) },
    }),
  );
};
const stop = async (session = "s1"): Promise<{ text: string; blocked: boolean }> => {
  const out = await runHook(
    "stop",
    [],
    fx.dir,
    env,
    () => undefined,
    JSON.stringify({ session_id: session, cwd: fx.dir }),
  );
  if (out === undefined) return { text: "", blocked: false };
  const j = JSON.parse(out) as { reason?: string; hookSpecificOutput?: { additionalContext?: string } };
  return { text: j.reason ?? j.hookSpecificOutput?.additionalContext ?? "", blocked: j.reason !== undefined };
};

const ON = { version: 2, checks: { size: "warn" } };

describe("size check at turn end", () => {
  it("a raised limit is reported at Stop, also when the rules file is in an ignored path", async () => {
    const rules = (maxLines: number): string =>
      JSON.stringify({ version: 2, size: { maxLines }, checks: { size: "warn", suppressions: "block" } });
    fx = await materializeFiles({
      "package.json": '{"name":"x"}\n',
      ".codeplumb/rules.json": rules(600),
      ".codeplumb/ignore.json": JSON.stringify({
        version: 1,
        entries: [{ glob: ".codeplumb/**", kind: "build", reason: "r", source: "agent" }],
      }),
    });
    await indexRepo(resolvePaths(fx.dir, env), { layer: "main" });
    await edit(".codeplumb/rules.json", rules(800));
    const out = await stop();
    expect(out.text).toContain("rules.json size.maxLines raised 600 -> 800 in .codeplumb/rules.json");
    expect(out.text).not.toContain("Required in CI");
  });

  it("default rules: a 2,000-line file that grows produces no finding", async () => {
    await setup(undefined, { "src/big.ts": 2000 });
    await edit("src/big.ts", lines(2100));
    expect(await stop()).toEqual({ text: "", blocked: false });
  });

  it("checks.size off: no finding either", async () => {
    await setup({ version: 2, checks: { size: "off" } }, { "src/big.ts": 2000 });
    await edit("src/big.ts", lines(2100));
    expect(await stop()).toEqual({ text: "", blocked: false });
  });

  it("warns, without sending the agent back, when a file grows from 590 to 640 lines", async () => {
    const paths = await setup(ON, { "src/a.ts": 590 });
    await edit("src/a.ts", lines(640));
    const r = await stop();
    expect(r.blocked).toBe(false);
    expect(r.text).toContain(
      "src/a.ts has 640 lines (limit 600), 50 more than on the base branch, which had 590",
    );
    const caught = readCatches(paths.logsDir).filter((e) => e.event === "caught");
    expect(caught).toMatchObject([{ check: "size", path: "src/a.ts", reprompted: false }]);
  });

  it("says nothing at 700 to 710 and warns at 700 to 730", async () => {
    await setup(ON, { "src/a.ts": 700 });
    await edit("src/a.ts", lines(710));
    expect(await stop()).toEqual({ text: "", blocked: false });
    await edit("src/a.ts", lines(730), "s2");
    expect((await stop("s2")).text).toContain(
      "src/a.ts has 730 lines (limit 600), 30 more than on the base branch",
    );
  });

  it("warns for a new file over the limit and never for a test file", async () => {
    await setup(ON, { "src/a.ts": 10 });
    await edit("src/new.ts", lines(650, "n"));
    await edit("src/new.test.ts", lines(900, "t"));
    const r = await stop();
    expect(r.text).toContain("src/new.ts has 650 lines (limit 600), a new or renamed file");
    expect(r.text).not.toContain("new.test.ts");
  });

  it("reads the limits of the size block", async () => {
    await setup({ ...ON, size: { maxLines: 150, minGrowth: 5 } }, { "src/a.ts": 160 });
    await edit("src/a.ts", lines(164));
    expect(await stop()).toEqual({ text: "", blocked: false });
    await edit("src/a.ts", lines(165), "s2");
    expect((await stop("s2")).text).toContain("src/a.ts has 165 lines (limit 150), 5 more");
  });
});

const LOW = { version: 2, checks: { size: "warn" }, size: { maxLines: 100, minGrowth: 1 } };
const events = (logsDir: string) => readCatches(logsDir).map((e) => e.event);

describe("size check at turn end: a turn that did not grow the file", () => {
  it("warns on the turn that grew the file, again when it grew once more, not when it shrank", async () => {
    await setup(LOW, { "src/a.ts": 150 });
    await edit("src/a.ts", lines(157));
    expect((await stop()).text).toContain(
      "src/a.ts has 157 lines (limit 100), 7 more than on the base branch",
    );
    await edit("src/a.ts", lines(158));
    expect((await stop()).text).toContain(
      "src/a.ts has 158 lines (limit 100), 8 more than on the base branch",
    );
    await edit("src/a.ts", lines(155));
    expect(await stop()).toEqual({ text: "", blocked: false });
  });

  it("says nothing about a file the turn did not touch", async () => {
    await setup(LOW, { "src/a.ts": 150, "src/b.ts": 10 });
    await edit("src/a.ts", lines(157));
    await stop();
    await edit("src/b.ts", lines(11));
    expect(await stop()).toEqual({ text: "", blocked: false });
  });

  it("a shrink that leaves the file over the limit does not close the catch", async () => {
    const paths = await setup(LOW, { "src/a.ts": 150 });
    await edit("src/a.ts", lines(157));
    await stop();
    await edit("src/a.ts", lines(155));
    await stop();
    expect(events(paths.logsDir)).toEqual(["caught"]);
    await edit("src/a.ts", lines(140));
    await stop();
    expect(events(paths.logsDir)).toEqual(["caught", "fixed"]);
  });

  it("warns as before when the turn-start count is not recorded", async () => {
    const paths = await setup(LOW, { "src/a.ts": 150 });
    await edit("src/a.ts", lines(157));
    await stop();
    await edit("src/a.ts", lines(155));
    const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
    try {
      store.db.prepare("UPDATE pending_files SET baseline = '{}'").run();
    } finally {
      store.close();
    }
    expect((await stop()).text).toContain(
      "src/a.ts has 155 lines (limit 100), 5 more than on the base branch",
    );
  });

  it("a file created this turn counts from 0, so it warns when over the limit", async () => {
    await setup(LOW, { "src/a.ts": 10 });
    await edit("src/new.ts", lines(120, "n"));
    expect((await stop()).text).toContain("src/new.ts has 120 lines (limit 100), a new or renamed file");
    await edit("src/new.ts", lines(110, "n"));
    expect(await stop()).toEqual({ text: "", blocked: false });
  });
});

describe("size check at turn end: a catch is not fixed by a run that did not evaluate it", () => {
  const catchThen = async (rules: object | undefined) => {
    const paths = await setup(LOW, { "src/a.ts": 150 });
    await edit("src/a.ts", lines(157));
    await stop();
    expect(events(paths.logsDir)).toEqual(["caught"]);
    if (rules !== undefined) writeFileSync(join(fx.dir, ".codeplumb", "rules.json"), JSON.stringify(rules));
    return paths;
  };

  it("the check switched off leaves the catch open", async () => {
    const paths = await catchThen({ ...LOW, checks: { size: "off" } });
    await edit("src/a.ts", lines(120));
    await stop();
    expect(events(paths.logsDir)).toEqual(["caught"]);
  });

  it("an invalid rules file leaves the catch open", async () => {
    const paths = await catchThen(undefined);
    writeFileSync(join(fx.dir, ".codeplumb", "rules.json"), "{ not json");
    await edit("src/a.ts", lines(120));
    await stop();
    expect(events(paths.logsDir)).toEqual(["caught"]);
  });

  it("a run that evaluated the file and found it under the limit marks it fixed", async () => {
    const paths = await catchThen(undefined);
    await edit("src/a.ts", lines(90));
    await stop();
    expect(events(paths.logsDir)).toEqual(["caught", "fixed"]);
  });
});

describe("size check: a base that cannot be read", () => {
  it("is reported as not run, finds nothing, and leaves an open catch open", async () => {
    const paths = await setup(LOW, { "src/a.ts": 150 });
    await edit("src/a.ts", lines(157));
    await stop();
    const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
    try {
      const rules = loadRules(fx.dir).rules;
      const supp = Object.assign(() => [], {
        baseText: () => undefined,
        baseRules: () => undefined,
      }) as unknown as SuppressionLookup;
      const ctx = checkContext(paths, store, loadConfig(paths), rules.checks, supp, rules);
      try {
        const r = await checkFile(ctx, "src/a.ts", {});
        expect(r.found.filter((f) => f.kind === "size")).toEqual([]);
        expect(r.sizeNotRun).toBe(true);
        recordStop(paths.logsDir, "s1", [], ["src/a.ts"], Date.now(), undefined, [
          { check: "size", path: "src/a.ts" },
        ]);
        expect(events(paths.logsDir)).toEqual(["caught"]);
      } finally {
        closeContext(ctx);
      }
    } finally {
      store.close();
    }
  });
});

describe("the note for files not compared with the base", () => {
  it("is one line with the count, and absent when none were skipped", () => {
    expect(settleNotes({ remaining: 0 })).toEqual([]);
    expect(settleNotes({ remaining: 0, baseNotCompared: 0 })).toEqual([]);
    expect(settleNotes({ remaining: 0, baseNotCompared: 450 })).toEqual([
      "CodePlumb: 450 files were not compared with the base branch this turn (git could not read their base copies in time).",
    ]);
    expect(settleNotes({ remaining: 0, baseNotCompared: 1 })[0]).toContain("1 file was not compared");
  });
});

describe("a HEAD copy that exists but cannot be read is not a new file", () => {
  it("the forbid and import checks find nothing and are reported as not run; a really new file still reports", async () => {
    const rules = {
      ...LOW,
      forbid: [{ id: "no-forbidden", files: ["src/**"], regex: "FORBIDDEN", message: "no" }],
    };
    const paths = await setup(rules, { "src/a.ts": 10 });
    const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
    try {
      const loaded = loadRules(fx.dir).rules;
      const supp = Object.assign(() => [], { baseRules: () => undefined }) as unknown as SuppressionLookup;
      const run = async (rel: string) => {
        writeFileSync(join(fx.dir, rel), `${lines(10)}// FORBIDDEN\n`);
        await indexRepo(paths, { layer: "working", files: [rel], store });
        const ctx = checkContext(paths, store, loadConfig(paths), loaded.checks, supp, loaded);
        try {
          return await checkFile(ctx, rel, {});
        } finally {
          closeContext(ctx);
        }
      };
      // Control: a file HEAD has, with the match added this turn, and a file HEAD lacks.
      expect((await run("src/a.ts")).found.some((f) => f.kind === "forbid")).toBe(true);
      const fresh = await run("src/brand-new.ts");
      expect(fresh.found.some((f) => f.kind === "forbid")).toBe(true);
      expect(fresh.notRun).toBeUndefined();
      // The HEAD blob of src/a.ts goes missing: the tree lists it, `git show` cannot read it.
      const oid = fx.git(["rev-parse", "HEAD:src/a.ts"]).trim();
      rmSync(join(fx.dir, ".git/objects", oid.slice(0, 2), oid.slice(2)));
      const broken = await run("src/a.ts");
      expect(broken.found.filter((f) => f.kind === "forbid" || f.kind === "import")).toEqual([]);
      expect(broken.notRun).toEqual(["forbid", "import"]);
    } finally {
      store.close();
    }
  });
});

describe("type escapes moved between files at turn end", () => {
  it("a cast moved in one turn is not reported, a new one is", async () => {
    const cast = "export const a = window as any;\n";
    fx = await materializeFiles({ "package.json": '{"name":"x"}\n', "src/from.ts": cast });
    await indexRepo(resolvePaths(fx.dir, env), { layer: "main" });
    await edit("src/from.ts", "export const gone = 1;\n");
    await edit("src/to.ts", cast);
    await edit("src/new.ts", "export const n = history as any;\n");
    const out = await stop();
    expect(out.text).toContain("added as any at src/new.ts:1");
    expect(out.text).not.toContain("src/to.ts");
  });
});

describe("a renamed file whose old path is used again", () => {
  it("gives no cast away: the same cast added elsewhere is reported", async () => {
    const cast = "export const a = window as any;\n";
    fx = await materializeFiles({ "package.json": '{"name":"x"}\n', "src/a.ts": cast });
    await indexRepo(resolvePaths(fx.dir, env), { layer: "main" });
    writeFileSync(join(fx.dir, "src/b.ts"), cast);
    writeFileSync(join(fx.dir, "src/a.ts"), "export const fresh = 1;\n");
    await runHook(
      "post-tool-use",
      [],
      fx.dir,
      env,
      () => undefined,
      JSON.stringify({
        session_id: "s1",
        cwd: fx.dir,
        tool_name: "apply_patch",
        tool_input: {
          command:
            "*** Begin Patch\n*** Update File: src/a.ts\n*** Move to: src/b.ts\n*** Add File: src/a.ts\n*** End Patch\n",
        },
      }),
      "codex",
    );
    await edit("src/c.ts", cast);
    const out = await stop();
    expect(out.text).toContain("added as any at src/c.ts:1");
  });
});

describe("a file renamed twice in one turn", () => {
  it("gives no cast away at the name in between: the same cast added elsewhere is reported", async () => {
    const cast = "export const a = window as any;\n";
    fx = await materializeFiles({ "package.json": '{"name":"x"}\n', "src/a.ts": cast });
    await indexRepo(resolvePaths(fx.dir, env), { layer: "main" });
    writeFileSync(join(fx.dir, "src/c.ts"), cast);
    rmSync(join(fx.dir, "src/a.ts"));
    for (const [from, to] of [
      ["src/a.ts", "src/b.ts"],
      ["src/b.ts", "src/c.ts"],
    ])
      await runHook(
        "post-tool-use",
        [],
        fx.dir,
        env,
        () => undefined,
        JSON.stringify({
          session_id: "s1",
          cwd: fx.dir,
          tool_name: "apply_patch",
          tool_input: {
            command: `*** Begin Patch\n*** Update File: ${from}\n*** Move to: ${to}\n*** End Patch\n`,
          },
        }),
        "codex",
      );
    await edit("src/d.ts", cast);
    const out = await stop();
    expect(out.text).toContain("added as any at src/d.ts:1");
  });
});
