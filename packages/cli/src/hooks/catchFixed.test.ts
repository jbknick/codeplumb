import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  catchSession,
  type Group,
  indexRepo,
  openStore,
  readCatches,
  resolvePaths,
  saveGroup,
} from "@codeplumb/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { settleBatch } from "./postToolUse.js";
import { runHookText as runHook } from "./testkit.js";

/** Set by a test: the duplicate re-check of an open catch (the only run that passes `every`) throws. */
const recheck = vi.hoisted(() => ({ throws: false }));
vi.mock("./findings.js", async (original) => {
  const real = await original<typeof import("./findings.js")>();
  return {
    ...real,
    duplicateFindings: (...args: Parameters<typeof real.duplicateFindings>) => {
      if (recheck.throws && args[4] === true) throw new Error("boom");
      return real.duplicateFindings(...args);
    },
  };
});

interface Fx {
  dir: string;
  git: (args: string[]) => string;
  cleanup(): Promise<void>;
}
const helperPath = "../../../core/test/helpers/fixture.js";
const { materializeFiles, materializeFixture, materializeMultirepo } = (await import(
  /* @vite-ignore */ helperPath
)) as {
  materializeFiles: (files: Record<string, string>, repo?: string) => Promise<Fx>;
  materializeFixture: (name: string) => Promise<Fx>;
  materializeMultirepo: () => Promise<{
    repos: { web: string; api: string };
    git: (repo: "web" | "api", args: string[]) => string;
    cleanup(): Promise<void>;
  }>;
};

let fx: Fx;
let data: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  data = mkdtempSync(join(tmpdir(), "codeplumb-catch-fixed-"));
  env = { ...process.env, HOME: join(data, "home"), CLAUDE_PLUGIN_DATA: data };
});
afterEach(async () => {
  rmSync(data, { recursive: true, force: true });
  await fx?.cleanup();
});

async function setup(files: Record<string, string>, rules?: object) {
  fx = await materializeFiles({ "package.json": '{"name":"x"}\n', ...files });
  if (rules !== undefined) writeRules(rules);
  const paths = resolvePaths(fx.dir, env);
  await indexRepo(paths, { layer: "main" });
  return paths;
}
const writeRules = (rules: object | string) => {
  mkdirSync(join(fx.dir, ".codeplumb"), { recursive: true });
  writeFileSync(
    join(fx.dir, ".codeplumb", "rules.json"),
    typeof rules === "string" ? rules : JSON.stringify(rules),
  );
};
/** Commits the rules file, so the base branch holds it (the suppression check reads the switch from there). */
const commitRules = (rules: object | string) => {
  writeRules(rules);
  fx.git(["add", ".codeplumb/rules.json"]);
  fx.git(["commit", "-m", "rules"]);
};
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
const stop = (session = "s1") =>
  runHook("stop", [], fx.dir, env, () => undefined, JSON.stringify({ session_id: session, cwd: fx.dir }));
const events = (logsDir: string): string[] => readCatches(logsDir).map((e) => `${e.check}:${e.event}`);
const turn = async (rel: string, text: string) => {
  await edit(rel, text);
  await stop();
};

const SLUG =
  'export function slugify(input: string): string {\n  const lower = input.toLowerCase();\n  const trimmed = lower.trim();\n  const dashed = trimmed.replace(/\\s+/g, "-");\n  const clean = dashed.replace(/[^a-z0-9-]/g, "");\n  const collapsed = clean.replace(/-+/g, "-");\n  return collapsed.replace(/^-|-$/g, "");\n}\n';
const COPY = SLUG.replace("slugify", "makeSlug");
const UNIQUE = (n: number) =>
  `export function makeSlug(input: string): string {\n  return input.length > ${n} ? "long" : "short";\n}\n`;

describe("duplicate check: a catch is fixed only by a run that evaluated it", () => {
  const caught = async (rules?: object) => {
    const paths = await setup({ "src/orig.ts": SLUG, "src/copy.ts": "export const c = 1;\n" }, rules);
    await turn("src/copy.ts", COPY);
    expect(events(paths.logsDir)).toEqual(["duplicate:caught"]);
    return paths;
  };
  it("switched off: the catch stays open; on again with the code fixed: fixed", async () => {
    const paths = await caught();
    writeRules({ version: 2, checks: { duplicates: "off" } });
    await turn("src/copy.ts", UNIQUE(3));
    expect(events(paths.logsDir)).toEqual(["duplicate:caught"]);
    writeRules({ version: 2, checks: { duplicates: "warn" } });
    await turn("src/copy.ts", UNIQUE(4));
    expect(events(paths.logsDir)).toEqual(["duplicate:caught", "duplicate:fixed"]);
  });
  it("an invalid rules file: the catch stays open", async () => {
    const paths = await caught();
    writeRules("{ not json");
    await turn("src/copy.ts", UNIQUE(3));
    expect(events(paths.logsDir)).toEqual(["duplicate:caught"]);
  });
  it("an edit of another function leaves it open and says nothing; removing the copy closes it", async () => {
    const paths = await caught();
    await edit("src/copy.ts", `${COPY}export function other(): number {\n  return 7;\n}\n`);
    expect(await stop()).toBeUndefined();
    expect(events(paths.logsDir)).toEqual(["duplicate:caught"]);
    await turn("src/copy.ts", "export function other(): number {\n  return 7;\n}\n");
    expect(events(paths.logsDir)).toEqual(["duplicate:caught", "duplicate:fixed"]);
  });
  it("deleting the twin in the other file closes it", async () => {
    const paths = await caught();
    rmSync(join(fx.dir, "src/orig.ts"));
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
        tool_input: { command: "*** Begin Patch\n*** Delete File: src/orig.ts\n*** End Patch\n" },
      }),
      "codex",
    );
    await stop();
    expect(events(paths.logsDir)).toEqual(["duplicate:caught", "duplicate:fixed"]);
  });
  it("editing the twin's file without removing the duplicate leaves it open", async () => {
    const paths = await caught();
    await turn("src/orig.ts", `${SLUG}export const more = 1;\n`);
    expect(events(paths.logsDir).filter((e) => e === "duplicate:fixed")).toEqual([]);
  });
});

describe("the re-check of an open duplicate catch", () => {
  const caught = async (orig = "src/orig.ts", copy = "src/copy.ts") => {
    const paths = await setup({ [orig]: SLUG, [copy]: "export const c = 1;\n" });
    await turn(copy, COPY);
    expect(events(paths.logsDir)).toEqual(["duplicate:caught"]);
    return paths;
  };
  const OTHER = "export function other(): number {\n  return 7;\n}\n";

  it("in a workspace, an edit of a file at the same path in another repo leaves the catch open", async () => {
    const mr = await materializeMultirepo();
    fx = { dir: mr.repos.api, git: (a) => mr.git("api", a), cleanup: () => mr.cleanup() };
    const put = (repo: "web" | "api", rel: string, text: string) => {
      mkdirSync(join(mr.repos[repo], rel, ".."), { recursive: true });
      writeFileSync(join(mr.repos[repo], rel), text);
    };
    put("api", "src/zorig.ts", SLUG);
    put("api", "src/zcopy.ts", "export const c = 1;\n");
    put("web", "src/zorig.ts", "export const web = 1;\n");
    for (const repo of ["web", "api"] as const) {
      mr.git(repo, ["add", "-A"]);
      mr.git(repo, ["commit", "-q", "-m", "z"]);
    }
    const paths = resolvePaths(mr.repos.api, env);
    await indexRepo(paths, { layer: "main" });
    await turn("src/zcopy.ts", COPY);
    expect(events(paths.logsDir)).toEqual(["duplicate:caught"]);
    put("web", "src/zorig.ts", "export const web = 2;\n");
    await runHook(
      "post-tool-use",
      [],
      mr.repos.web,
      env,
      () => undefined,
      JSON.stringify({
        session_id: "s1",
        cwd: mr.repos.web,
        tool_name: "Write",
        tool_input: { file_path: join(mr.repos.web, "src/zorig.ts") },
      }),
    );
    await stop();
    expect(events(paths.logsDir)).toEqual(["duplicate:caught"]);
  });

  it("in a workspace, an open catch is closed only by a check of its own repo", async () => {
    const mr = await materializeMultirepo();
    fx = { dir: mr.repos.api, git: (a) => mr.git("api", a), cleanup: () => mr.cleanup() };
    const put = (repo: "web" | "api", rel: string, text: string) => {
      mkdirSync(join(mr.repos[repo], rel, ".."), { recursive: true });
      writeFileSync(join(mr.repos[repo], rel), text);
    };
    put("api", "src/zorig.ts", SLUG);
    put("api", "src/zcopy.ts", "export const c = 1;\n");
    put("web", "src/zcopy.ts", "export const web = 1;\n");
    for (const repo of ["web", "api"] as const) {
      mr.git(repo, ["add", "-A"]);
      mr.git(repo, ["commit", "-q", "-m", "z"]);
    }
    const paths = resolvePaths(mr.repos.api, env);
    await indexRepo(paths, { layer: "main" });
    await turn("src/zcopy.ts", COPY);
    expect(events(paths.logsDir)).toEqual(["duplicate:caught"]);
    put("web", "src/zcopy.ts", "export const web = 2;\n");
    await runHook(
      "post-tool-use",
      [],
      mr.repos.web,
      env,
      () => undefined,
      JSON.stringify({
        session_id: "s1",
        cwd: mr.repos.web,
        tool_name: "Write",
        tool_input: { file_path: join(mr.repos.web, "src/zcopy.ts") },
      }),
    );
    await stop();
    expect(events(paths.logsDir)).toEqual(["duplicate:caught"]);
    await turn("src/zcopy.ts", UNIQUE(3));
    expect(events(paths.logsDir)).toEqual(["duplicate:caught", "duplicate:fixed"]);
  });

  it.skipIf(process.getuid?.() === 0)("a twin that cannot be read leaves it open", async () => {
    const paths = await caught();
    chmodSync(join(fx.dir, "src/orig.ts"), 0o000);
    await turn("src/copy.ts", `${COPY}${OTHER}`);
    chmodSync(join(fx.dir, "src/orig.ts"), 0o644);
    expect(events(paths.logsDir)).toEqual(["duplicate:caught"]);
  });

  it("a catch whose folder is now a file is gone like a deleted one", async () => {
    const paths = await caught("src/orig.ts", "src/d/copy.ts");
    rmSync(join(fx.dir, "src/d"), { recursive: true });
    writeFileSync(join(fx.dir, "src/d"), "");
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
        tool_input: { command: "*** Begin Patch\n*** Delete File: src/d/copy.ts\n*** End Patch\n" },
      }),
      "codex",
    );
    await stop();
    expect(events(paths.logsDir)).toEqual(["duplicate:caught", "duplicate:fixed"]);
  });

  it("an error in it leaves the pair open and keeps the Stop's findings", async () => {
    const paths = await caught();
    recheck.throws = true;
    try {
      await edit("src/copy.ts", UNIQUE(3));
      await edit("src/s.ts", '// @ts-ignore\nexport const s: number = "x";\n');
      await stop();
    } finally {
      recheck.throws = false;
    }
    expect(events(paths.logsDir)).toEqual(["duplicate:caught", "suppression:caught"]);
  });

  it("only re-checks that run count toward the limit", async () => {
    const paths = await setup({ "src/orig.ts": SLUG, "src/copy.ts": "export const c = 1;\n" });
    mkdirSync(paths.logsDir, { recursive: true });
    // Ten older catches that cannot run again: their files are gone and not in the batch.
    for (let i = 0; i < 10; i++)
      appendFileSync(
        join(paths.logsDir, "catches.jsonl"),
        `${JSON.stringify({ ts: new Date().toISOString(), session: catchSession("s1"), check: "boundary", key: `k${i}`, path: `src/gone${i}.ts`, members: ["src/copy.ts"], event: "caught", reprompted: true })}\n`,
      );
    await turn("src/copy.ts", COPY);
    await turn("src/copy.ts", UNIQUE(3));
    expect(events(paths.logsDir)).toContain("duplicate:fixed");
  });
});

describe("cycle check", () => {
  const A = 'import { b } from "./b";\nexport const a = b;\n';
  const B = 'import { a } from "./a";\nexport const b = a;\n';
  const caught = async () => {
    const paths = await setup({ "src/a.ts": "export const a = 1;\n", "src/b.ts": "export const b = 2;\n" });
    await edit("src/a.ts", A);
    await edit("src/b.ts", B);
    await stop();
    expect(events(paths.logsDir)).toEqual(["cycle:caught"]);
    return paths;
  };
  it("switched off: the catch stays open; on again with the cycle broken: fixed", async () => {
    const paths = await caught();
    writeRules({ version: 2, checks: { cycles: "off" } });
    await turn("src/b.ts", "export const b = 2;\n");
    expect(events(paths.logsDir)).toEqual(["cycle:caught"]);
    writeRules({ version: 2, checks: { cycles: "warn" } });
    await turn("src/b.ts", "export const b = 3;\n");
    expect(events(paths.logsDir)).toEqual(["cycle:caught", "cycle:fixed"]);
  });
  it("an invalid rules file: the catch stays open", async () => {
    const paths = await caught();
    writeRules("{ not json");
    await turn("src/b.ts", "export const b = 2;\n");
    expect(events(paths.logsDir)).toEqual(["cycle:caught"]);
  });
});

describe("forbid check", () => {
  const BAD = '  items.push(<p dangerouslySetInnerHTML={{ __html: "y" }} />);';
  const BASE = "export function Page(items: unknown[]): unknown[] {\n  return items;\n}\n";
  const HIT = `export function Page(items: unknown[]): unknown[] {\n${BAD}\n  return items;\n}\n`;
  const RULE = { id: "no-inner-html", files: ["**/*.tsx"], regex: "dangerouslySetInnerHTML", message: "no" };
  const ON = { version: 2, forbid: [RULE] };
  const caught = async () => {
    const paths = await setup({ "src/page.tsx": BASE }, ON);
    await turn("src/page.tsx", HIT);
    expect(events(paths.logsDir)).toEqual(["forbid:caught"]);
    return paths;
  };
  it("switched off: the catch stays open; on again with the line gone: fixed", async () => {
    const paths = await caught();
    writeRules({ ...ON, checks: { forbid: "off" } });
    await turn("src/page.tsx", BASE);
    expect(events(paths.logsDir)).toEqual(["forbid:caught"]);
    writeRules(ON);
    await turn("src/page.tsx", `${BASE}export const x = 1;\n`);
    expect(events(paths.logsDir)).toEqual(["forbid:caught", "forbid:fixed"]);
  });
  it("an invalid rules file, or one with no forbid rule left: the catch stays open", async () => {
    const paths = await caught();
    writeRules("{ not json");
    await turn("src/page.tsx", BASE);
    expect(events(paths.logsDir)).toEqual(["forbid:caught"]);
    writeRules({ version: 2 });
    await turn("src/page.tsx", `${BASE}export const y = 1;\n`);
    expect(events(paths.logsDir)).toEqual(["forbid:caught"]);
  });
});

describe("import check", () => {
  it("a fix closes it; a HEAD copy that could not be read does not (the existing not-run path)", async () => {
    const paths = await setup({ "src/x.ts": "export const x = 1;\n" });
    await turn("src/x.ts", 'import { pad } from "left-pad";\nexport const x = pad;\n');
    expect(events(paths.logsDir)).toEqual(["import:caught"]);
    await turn("src/x.ts", "export const x = 2;\n");
    expect(events(paths.logsDir)).toEqual(["import:caught", "import:fixed"]);
  });
});

describe("boundary check", () => {
  const ORDERS: Group = {
    id: "orders",
    name: "Orders",
    selectors: [{ type: "glob", glob: "src/orders/**" }],
    mayUse: [],
  };
  const CATALOG: Group = {
    id: "catalog",
    name: "Catalog",
    selectors: [{ type: "glob", glob: "src/catalog/**" }],
    mayUse: ["orders"],
  };
  const caught = async () => {
    fx = await materializeFixture("overlay-groups");
    const paths = resolvePaths(fx.dir, env);
    await indexRepo(paths, { layer: "main" });
    const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
    for (const g of [ORDERS, CATALOG]) saveGroup(store, g);
    store.close();
    const { readFileSync } = await import("node:fs");
    const original = readFileSync(join(fx.dir, "src/orders/invoice.ts"), "utf8");
    const bad = readFileSync(
      new URL("../../../../fixtures/overlay-groups/invoice.edited.txt", import.meta.url),
      "utf8",
    );
    await turn("src/orders/invoice.ts", bad);
    expect(events(paths.logsDir)).toEqual(["boundary:caught"]);
    return { paths, original };
  };
  it("switched off: the catch stays open; on again with the import gone: fixed", async () => {
    const { paths, original } = await caught();
    writeRules({ version: 2, checks: { crossings: "off" } });
    await turn("src/orders/invoice.ts", original);
    expect(events(paths.logsDir)).toEqual(["boundary:caught"]);
    writeRules({ version: 2, checks: { crossings: "warn" } });
    await turn("src/orders/invoice.ts", `${original}export const extra = 1;\n`);
    expect(events(paths.logsDir)).toEqual(["boundary:caught", "boundary:fixed"]);
  });
  it("an edit elsewhere in the file leaves the crossing open", async () => {
    const { paths } = await caught();
    const { readFileSync } = await import("node:fs");
    const bad = readFileSync(join(fx.dir, "src/orders/invoice.ts"), "utf8");
    await turn("src/orders/invoice.ts", `${bad}export function other(): number {\n  return 7;\n}\n`);
    expect(events(paths.logsDir)).toEqual(["boundary:caught"]);
  });
  it("an invalid rules file: the catch stays open", async () => {
    const { paths, original } = await caught();
    writeRules("{ not json");
    await turn("src/orders/invoice.ts", original);
    expect(events(paths.logsDir)).toEqual(["boundary:caught"]);
  });
});

describe("suppression check (added suppression, removed test cases)", () => {
  const SUP = '// @ts-ignore\nexport const s: number = "x";\n';
  const caught = async () => {
    const paths = await setup({ "src/s.ts": "export const s = 1;\n" });
    await turn("src/s.ts", SUP);
    expect(events(paths.logsDir)).toEqual(["suppression:caught"]);
    return paths;
  };
  it("switched off in the base rules: the catch stays open; on again with the code fixed: fixed", async () => {
    const paths = await caught();
    commitRules({ version: 2, checks: { suppressions: "off" } });
    await turn("src/s.ts", "export const s = 2;\n");
    expect(events(paths.logsDir)).toEqual(["suppression:caught"]);
    commitRules({ version: 2, checks: { suppressions: "warn" } });
    await turn("src/s.ts", "export const s = 3;\n");
    expect(events(paths.logsDir)).toEqual(["suppression:caught", "suppression:fixed"]);
  });
  it("a fix that only removes the comment closes it", async () => {
    const paths = await caught();
    await turn("src/s.ts", 'export const s: number = "x" as number;\n');
    expect(events(paths.logsDir)).toEqual(["suppression:caught", "suppression:fixed"]);
  });
});

describe("a suppression catch of a file that cannot be read", () => {
  it.skipIf(process.getuid?.() === 0)("stays open", async () => {
    const paths = await setup({ "src/s.ts": "export const s = 1;\n" });
    await turn("src/s.ts", '// @ts-ignore\nexport const s: number = "x";\n');
    await edit("src/s.ts", "export const s = 2;\n");
    chmodSync(join(fx.dir, "src/s.ts"), 0o000);
    await stop();
    chmodSync(join(fx.dir, "src/s.ts"), 0o644);
    expect(events(paths.logsDir)).toEqual(["suppression:caught"]);
  });
});

describe("size check", () => {
  const lines = (n: number) =>
    `${Array.from({ length: n }, (_, i) => `export const v${i} = ${i};`).join("\n")}\n`;
  const ON = { version: 2, size: { maxLines: 100 }, checks: { size: "warn" } };
  it("switched off: the catch stays open; on again with the file under the limit: fixed", async () => {
    const paths = await setup({ "src/big.ts": lines(90) }, ON);
    await turn("src/big.ts", lines(150));
    expect(events(paths.logsDir)).toEqual(["size:caught"]);
    writeRules({ ...ON, checks: { size: "off" } });
    await turn("src/big.ts", lines(80));
    expect(events(paths.logsDir)).toEqual(["size:caught"]);
    writeRules(ON);
    await turn("src/big.ts", lines(81));
    expect(events(paths.logsDir)).toEqual(["size:caught", "size:fixed"]);
  });
});

describe("removed test cases", () => {
  const TWO =
    'import { expect, it } from "vitest";\nit("a", () => {\n  expect(1).toBe(1);\n});\nit("b", () => {\n  expect(2).toBe(2);\n});\n';
  const ONE = 'import { expect, it } from "vitest";\nit("a", () => {\n  expect(1).toBe(1);\n});\n';
  it("restoring the cases closes the catch, in the same or a later turn", async () => {
    const paths = await setup({ "src/t.test.ts": TWO });
    await turn("src/t.test.ts", ONE);
    expect(events(paths.logsDir)).toEqual(["suppression:caught"]);
    await turn("src/t.test.ts", TWO);
    expect(events(paths.logsDir)).toEqual(["suppression:caught", "suppression:fixed"]);
  });
  it("a file the turn did not change closes no catch", async () => {
    const paths = await setup({ "src/t.test.ts": TWO, "src/o.ts": "export const o = 1;\n" });
    await turn("src/t.test.ts", ONE);
    await turn("src/o.ts", "export const o = 2;\n");
    expect(events(paths.logsDir)).toEqual(["suppression:caught"]);
  });
  it("switched off in the base rules: restoring the cases leaves the catch open", async () => {
    const paths = await setup({ "src/t.test.ts": TWO });
    await turn("src/t.test.ts", ONE);
    commitRules({ version: 2, checks: { suppressions: "off" } });
    await turn("src/t.test.ts", TWO);
    expect(events(paths.logsDir)).toEqual(["suppression:caught"]);
  });
});

describe("a file the hook did not reach in time", () => {
  it("leaves its catch open", async () => {
    const paths = await setup({ "src/s.ts": "export const s = 1;\n" });
    await turn("src/s.ts", '// @ts-ignore\nexport const s: number = "x";\n');
    await edit("src/s.ts", "export const s = 2;\n");
    const r = await settleBatch(paths, { sessionId: "s1" } as never, { deadline: 0, now: () => 1 });
    expect(r).toBeDefined();
    expect(events(paths.logsDir)).toEqual(["suppression:caught"]);
  });
});
