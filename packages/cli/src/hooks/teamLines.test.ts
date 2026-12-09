import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CodePlumbPaths,
  changesFor,
  changesFromCache,
  fileId,
  indexRepo,
  openStore,
  openTeamCache,
  readChangeSetsChanging,
  readChangeSetsFull,
  resolvePaths,
  type Store,
  saveProjectConfig,
  seedTeamCache,
  storeResolver,
  type TeamCache,
  teamCachePath,
} from "@codeplumb/core";
import type { ChangeSet } from "@codeplumb/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatTeamLine, teamLineForRepo, teamLines } from "./teamLines.js";
import { runHookText as runHook } from "./testkit.js";

interface MaterializedFixture {
  dir: string;
  git: (args: string[]) => string;
  cleanup(): Promise<void>;
}
const helperPath = "../../../core/test/helpers/fixture.js";
const { materializeFixture } = (await import(/* @vite-ignore */ helperPath)) as {
  materializeFixture: (name: string) => Promise<MaterializedFixture>;
};

// The real `openTeamCache`, counted, so a test can tell that a lookup never touched the cache file.
vi.mock("@codeplumb/core", async (importOriginal) => {
  const real = await importOriginal<typeof import("@codeplumb/core")>();
  return { ...real, openTeamCache: vi.fn(real.openTeamCache) };
});

const REPO = "fixture/pnpm-turbo";
const SLUG = "packages/utils/src/slug.ts";
const DATE = "packages/utils/src/date.ts";
const sym = (path: string, name: string): string => `sym:${REPO}:${path}#${name}`;
const file = (path: string): string => `file:${REPO}:${path}`;

let n = 0;
/** A valid pull request change set; the default touches nothing in particular. */
function cs(patch: Partial<ChangeSet> & { nodes: string[] }, key = ++n): ChangeSet {
  return {
    id: `cs:pr:${REPO}#${key}`,
    repo: REPO,
    source: "pr",
    state: "in_review",
    ref: `#${key}`,
    head_ref: `feat/change-${key}`,
    base_branch: "main",
    radius: [],
    estimated: false,
    owner: "octo-dev",
    title: `Change ${key}`,
    pr: key,
    head_sha: "7e3d9a1c5b8f20466d1ae9c3b7f45082d6c1e9ab",
    created_at: "2026-11-20T09:15:00.000Z",
    updated_at: "2026-11-20T09:15:12.000Z",
    links: [],
    ...patch,
  };
}

let fx: MaterializedFixture;
let data: string;
let env: NodeJS.ProcessEnv;
let paths: CodePlumbPaths;
let store: Store;
let cache: TeamCache | undefined;

beforeEach(async () => {
  data = mkdtempSync(join(tmpdir(), "codeplumb-team-lines-"));
  env = { ...process.env, HOME: join(data, "home"), CLAUDE_PLUGIN_DATA: data };
  fx = await materializeFixture("pnpm-turbo");
  fx.git(["remote", "add", "origin", `https://github.com/${REPO}.git`]);
  paths = resolvePaths(fx.dir, env);
  await indexRepo(paths, { layer: "main" });
  store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
});
afterEach(async () => {
  cache?.close();
  cache = undefined;
  store.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  rmSync(data, { recursive: true, force: true });
  await fx.cleanup();
});

/** Writes `team-cache.db` with `sets`, last pulled `ageHours` ago, and opens it read-only. */
function seed(sets: ChangeSet[], ageHours = 0): TeamCache {
  const json = join(data, "change-sets.json");
  writeFileSync(json, JSON.stringify(sets));
  seedTeamCache(teamCachePath(paths), json);
  const w = openTeamCache(paths);
  w.db
    .prepare("UPDATE meta SET value = ? WHERE key = 'pulled_at'")
    .run(new Date(Date.now() - ageHours * 3600_000).toISOString());
  w.close();
  cache = openTeamCache(paths, { readonly: true });
  if (cache === undefined) throw new Error("cache did not open");
  return cache;
}

const input = (files: string[], extra: { branch?: string | null; baseBranch?: string | null } = {}) => ({
  editedFiles: files,
  branch: extra.branch === undefined ? "main" : extra.branch,
  baseBranch: extra.baseBranch === undefined ? "main" : extra.baseBranch,
});

const slugify = (): string => sym(SLUG, "slugify");
const lineOf = (files: string[], c: TeamCache | undefined = cache) => teamLines(input(files), c, store).line;

describe("the count and the copy", () => {
  it("(a) two change sets with a symbol of the edited file: the plural copy", () => {
    seed([cs({ nodes: [slugify()] }), cs({ nodes: [sym(SLUG, "SLUG_VERSION")] })]);
    expect(lineOf([SLUG])).toBe(
      `CodePlumb: 2 other open changes touch ${SLUG}. Run codeplumb changes ${SLUG} to see them.`,
    );
  });

  it("(a) the file's own node counts too", () => {
    seed([cs({ nodes: [file(SLUG)] }), cs({ nodes: [file(SLUG)] })]);
    expect(lineOf([SLUG])).toContain("CodePlumb: 2 other open changes touch ");
  });

  it("(b) one change set: the singular copy", () => {
    seed([cs({ nodes: [slugify()] })]);
    expect(lineOf([SLUG])).toBe(
      `CodePlumb: 1 other open change touches ${SLUG}. Run codeplumb changes ${SLUG} to see it.`,
    );
  });

  it("(c) none: no line", () => {
    seed([cs({ nodes: [sym(DATE, "formatRelativeDate")] })]);
    expect(teamLines(input([SLUG]), cache, store)).toEqual({});
  });

  it("(d) a change set that reaches the file only through its blast area is not counted", () => {
    seed([
      cs({
        nodes: [sym(DATE, "formatRelativeDate")],
        radius: [
          { id: slugify(), hop: 1, tier: "direct", via_hub: false },
          { id: file(SLUG), hop: 1, tier: "direct", via_hub: false },
        ],
      }),
    ]);
    expect(lineOf([SLUG])).toBeUndefined();
  });

  it("(e) a change set that touches only the file that is not chosen is not counted; one that touches both counts for each", () => {
    seed([
      cs({ nodes: [slugify(), sym(DATE, "formatRelativeDate")] }),
      cs({ nodes: [slugify()] }),
      cs({ nodes: [sym(DATE, "formatRelativeDate")] }),
    ]);
    // slug.ts has 2 (the first two), date.ts has 2 (the first and the third): a tie, so the first by path.
    const tie = teamLines(input([SLUG, DATE]), cache, store);
    expect(tie).toMatchObject({ path: DATE, n: 2 });
    cache?.close();
    seed([
      cs({ nodes: [slugify(), sym(DATE, "formatRelativeDate")] }),
      cs({ nodes: [slugify()] }),
      cs({ nodes: [slugify()] }),
      cs({ nodes: [sym(DATE, "formatRelativeDate")] }),
    ]);
    const r = teamLines(input([SLUG, DATE]), cache, store);
    expect(r).toMatchObject({ path: SLUG, n: 3 });
    expect(r.line).toBe(
      `CodePlumb: 3 other open changes touch ${SLUG}. Run codeplumb changes ${SLUG} to see them.`,
    );
  });

  it("(f) merged, proposed, another base branch and the current branch's own change set are not counted", () => {
    seed([
      cs({ nodes: [slugify()] }),
      cs({ nodes: [slugify()], state: "merged" }),
      cs({ nodes: [slugify()], state: "proposed", estimated: true }),
      cs({ nodes: [slugify()], base_branch: "release/1" }),
      cs({ nodes: [slugify()], head_ref: "feat/mine" }),
      cs({
        nodes: [slugify()],
        state: "in_progress",
        source: "branch",
        id: `cs:branch:${REPO}:feat/x`,
        ref: "feat/x",
        head_ref: "feat/x",
      }),
    ]);
    const r = teamLines(input([SLUG], { branch: "feat/mine" }), cache, store);
    // The first and the in-progress branch change set.
    expect(r).toMatchObject({ path: SLUG, n: 2 });
  });

  it("with no base branch known, every base counts; with a detached head, no branch is excluded", () => {
    seed([
      cs({ nodes: [slugify()] }),
      cs({ nodes: [slugify()], base_branch: "release/1", head_ref: "feat/mine" }),
    ]);
    expect(teamLines(input([SLUG], { baseBranch: null, branch: null }), cache, store).n).toBe(2);
    expect(teamLines(input([SLUG], { baseBranch: "main", branch: "feat/mine" }), cache, store).n).toBe(1);
  });

  it("(g) the path is the edited file with the most change sets, the first by path on a tie", () => {
    seed([
      cs({ nodes: [sym(DATE, "formatRelativeDate")] }),
      cs({ nodes: [slugify()] }),
      cs({ nodes: [slugify()] }),
    ]);
    expect(teamLines(input([DATE, SLUG]), cache, store)).toMatchObject({ path: SLUG, n: 2 });
    cache?.close();
    seed([cs({ nodes: [sym(DATE, "formatRelativeDate")] }), cs({ nodes: [slugify()] })]);
    expect(teamLines(input([SLUG, DATE]), cache, store)).toMatchObject({ path: DATE, n: 1 });
    expect(teamLines(input([DATE, SLUG]), cache, store)).toMatchObject({ path: DATE, n: 1 });
  });

  it("looks up at most 200 symbols of a file, and the symbols given by the caller when it gives them", () => {
    const many = Array.from({ length: 250 }, (_, i) => sym("src/big.ts", `f${String(i).padStart(3, "0")}`));
    seed([
      cs({ nodes: [many[199] as string] }),
      cs({ nodes: [many[200] as string] }),
      cs({ nodes: [file("src/big.ts")] }),
    ]);
    const symbols = new Map([["src/big.ts", many]]);
    const r = teamLines({ ...input(["src/big.ts"]), editedSymbols: symbols }, cache, store);
    // The file's own id and the first 200 symbols: f199 is the 200th, f200 is not looked up.
    expect(r.n).toBe(2);
  });

  it("(h) a path of 90 characters is `...` and its last 60 in the first mention, and whole in the command", () => {
    const padded = `${"d/".repeat(50)}file.ts`.slice(-90);
    expect(padded).toHaveLength(90);
    seed([cs({ nodes: [file(padded)] })]);
    const line = lineOf([padded]) as string;
    expect(line).toBe(
      `CodePlumb: 1 other open change touches ...${padded.slice(-60)}. Run codeplumb changes ${padded} to see it.`,
    );
    expect(formatTeamLine("x".repeat(60), 1, 0)).toContain(`touches ${"x".repeat(60)}.`);
    expect(formatTeamLine("x".repeat(61), 1, 0)).toContain(`touches ...${"x".repeat(60)}.`);
    // Cut by code points: an astral character is never split in two.
    const astral = `${"\u{1F600}".repeat(30)}${"y".repeat(40)}`;
    expect(formatTeamLine(astral, 1, 0)).toContain(`touches ...${"\u{1F600}".repeat(20)}${"y".repeat(40)}.`);
  });

  it("skips an edited path with a control character", () => {
    const odd = "src/a\nb.ts";
    seed([cs({ nodes: [file(odd)] })]);
    expect(lineOf([odd])).toBeUndefined();
  });
});

describe("(i) staleness", () => {
  it("a cache pulled 30 hours ago: the line ends ` (team data 30h old)`", () => {
    seed([cs({ nodes: [slugify()] })], 30);
    expect(lineOf([SLUG])).toBe(
      `CodePlumb: 1 other open change touches ${SLUG}. Run codeplumb changes ${SLUG} to see it. (team data 30h old)`,
    );
  });

  it("23 hours is fresh, 24 hours and a minute is stale, a week and an hour is no line", () => {
    seed([cs({ nodes: [slugify()] })], 23);
    expect(lineOf([SLUG])).not.toContain("team data");
    cache?.close();
    seed([cs({ nodes: [slugify()] })], 24 + 1 / 60);
    expect(lineOf([SLUG])).toMatch(/ \(team data 24h old\)$/);
    cache?.close();
    seed([cs({ nodes: [slugify()] })], 7 * 24 - 1);
    expect(lineOf([SLUG])).toMatch(/ \(team data 167h old\)$/);
    cache?.close();
    seed([cs({ nodes: [slugify()] })], 7 * 24 + 1);
    expect(lineOf([SLUG])).toBeUndefined();
  });

  it("a cache with no pull time says nothing", () => {
    const c = seed([cs({ nodes: [slugify()] })]);
    const w = openTeamCache(paths);
    w.db.prepare("DELETE FROM meta WHERE key = 'pulled_at'").run();
    w.close();
    expect(lineOf([SLUG], c)).toBeUndefined();
  });
});

describe("(j) a missing or corrupt cache", () => {
  const files = [SLUG];
  const config = () =>
    ({
      team: {
        server: "https://x.example",
        org: "o",
        upload: { descriptions: true, working: false },
        hook: { lines: true },
      },
    }) as never;

  it("no cache file: no line, no error", () => {
    expect(teamLines(input(files), undefined, store)).toEqual({});
    expect(teamLineForRepo(paths, config(), store, files)).toEqual({});
  });

  it("a file that is not a database: no line, no error, and the file is left alone", () => {
    mkdirSync(paths.dataDir, { recursive: true });
    writeFileSync(teamCachePath(paths), "this is not a database");
    expect(teamLineForRepo(paths, config(), store, files)).toEqual({});
  });

  it("a cache without its tables: no line, no error", () => {
    const c = seed([cs({ nodes: [slugify()] })]);
    const w = openTeamCache(paths);
    w.db.exec("DROP TABLE change_set_nodes");
    w.close();
    expect(teamLines(input(files), c, store)).toEqual({});
  });
});

describe("(k) the count is the number of `touches: node` entries of codeplumb changes <path>", () => {
  it("equals changesFor over the same cache and filters", () => {
    const sets = [
      cs({ nodes: [slugify()] }),
      cs({ nodes: [file(SLUG)] }),
      cs({ nodes: [sym(SLUG, "SLUG_VERSION"), sym(DATE, "formatRelativeDate")], head_ref: "feat/mine" }),
      cs({
        nodes: [sym(DATE, "formatRelativeDate")],
        radius: [{ id: slugify(), hop: 1, tier: "direct", via_hub: false }],
      }),
      cs({ nodes: [slugify()], state: "merged" }),
      cs({ nodes: [slugify()], base_branch: "release/1" }),
      cs({ nodes: [slugify()], state: "in_progress", head_ref: "feat/other" }),
    ];
    const c = seed(sets);
    for (const [branch, baseBranch] of [
      ["feat/mine", "main"],
      ["main", "main"],
      [null, null],
      ["feat/other", null],
    ] as const) {
      for (const path of [SLUG, DATE]) {
        const answer = changesFor({
          target: path,
          sets: readChangeSetsFull(c),
          ownRef: branch,
          baseBranch,
          resolve: storeResolver(store, fx.dir),
        });
        if ("error" in answer) throw new Error(answer.error);
        const expected = answer.changes.filter((e) => e.touches === "node").length;
        const got = teamLines({ editedFiles: [path], branch, baseBranch }, c, store);
        expect(got.n ?? 0).toBe(expected);
      }
    }
  });
});

describe("(k) the base branch is chosen the same way as codeplumb changes", () => {
  it("with two non-pull-request change sets of this branch on different bases, the hook and changesFromCache agree", () => {
    fx.git(["checkout", "-q", "-b", "feat/mine"]);
    const own = (key: string, base: string, updated: string) =>
      cs(
        {
          id: `cs:branch:${REPO}:${key}`,
          source: "branch",
          ref: key,
          head_ref: "feat/mine",
          base_branch: base,
          nodes: [file("src/mine.ts")],
          updated_at: updated,
        },
        900,
      );
    // Newest first by `updated_at` is `b` (on main); first by id is `a` (on release/1).
    const sets = [
      own("a", "release/1", "2026-11-20T09:00:00.000Z"),
      own("b", "main", "2026-11-21T09:00:00.000Z"),
      cs({ nodes: [slugify()], base_branch: "release/1" }),
      cs({ nodes: [slugify()], base_branch: "release/1" }),
      cs({ nodes: [slugify()], base_branch: "main" }),
    ];
    const c = seed(sets);
    const answer = changesFromCache({
      root: fx.dir,
      cache: c,
      target: SLUG,
      resolve: storeResolver(store, fx.dir),
    });
    if ("error" in answer) throw new Error(answer.error);
    const expected = answer.changes.filter((e) => e.touches === "node").length;
    expect(expected).toBe(2);
    const config = { team: { hook: { lines: true } } } as never;
    expect(teamLineForRepo(paths, config, store, [SLUG]).n).toBe(expected);
  });
});

describe("(l) no network", () => {
  it("prints the line with fetch and net.connect stubbed to throw", () => {
    const refuse = vi.fn(() => {
      throw new Error("network is off");
    });
    vi.stubGlobal("fetch", refuse);
    vi.spyOn(net, "connect").mockImplementation(refuse);
    vi.spyOn(net, "createConnection").mockImplementation(refuse);
    seed([cs({ nodes: [slugify()] })]);
    const config = { team: { hook: { lines: true } } } as never;
    const r = teamLineForRepo(paths, config, store, [SLUG]);
    expect(r.line).toBe(
      `CodePlumb: 1 other open change touches ${SLUG}. Run codeplumb changes ${SLUG} to see it.`,
    );
    expect(refuse).not.toHaveBeenCalled();
  });
});

describe("the budget and the switch", () => {
  it("abandons the lookup when it runs past 300 ms and prints nothing", () => {
    seed([cs({ nodes: [slugify()] })]);
    let t = 0;
    // Each look at the clock is 200 ms later: the age check passes, the first file is over budget.
    const now = () => (t += 200);
    expect(teamLines({ ...input([SLUG]), now }, cache, store)).toEqual({});
    expect(teamLines({ ...input([SLUG]), budgetMs: 10_000 }, cache, store).n).toBe(1);
  });

  it("opens no cache when there is no time left", () => {
    seed([cs({ nodes: [slugify()] })]);
    const on = { team: { hook: { lines: true } } } as never;
    vi.mocked(openTeamCache).mockClear();
    expect(teamLineForRepo(paths, on, store, [SLUG], { budgetMs: 0 })).toEqual({});
    expect(teamLineForRepo(paths, on, store, [SLUG], { budgetMs: -5 })).toEqual({});
    expect(openTeamCache).not.toHaveBeenCalled();
    expect(teamLineForRepo(paths, on, store, [SLUG], { budgetMs: 1000 }).n).toBe(1);
    expect(openTeamCache).toHaveBeenCalledTimes(1);
  });

  it("team.hook.lines false turns the line off", () => {
    seed([cs({ nodes: [slugify()] })]);
    const off = { team: { hook: { lines: false } } } as never;
    const on = { team: { hook: { lines: true } } } as never;
    expect(teamLineForRepo(paths, off, store, [SLUG])).toEqual({});
    expect(teamLineForRepo(paths, on, store, [SLUG]).n).toBe(1);
    expect(teamLineForRepo(paths, {} as never, store, [SLUG]).n).toBe(1);
  });

  it("uses no change set the cache holds for another file", () => {
    seed([cs({ nodes: [fileId(REPO, DATE)] })]);
    expect(lineOf([SLUG])).toBeUndefined();
  });
});

describe("readChangeSetsChanging", () => {
  it("finds a change set once however many of its nodes are asked for, in more than one chunk", () => {
    const c = seed([cs({ nodes: [slugify(), file(SLUG)] }), cs({ nodes: [file(DATE)] })]);
    const ids = [
      ...Array.from({ length: 900 }, (_, i) => `sym:${REPO}:none.ts#n${i}`),
      slugify(),
      file(SLUG),
    ];
    const found = readChangeSetsChanging(c, ids);
    expect(found?.map((f) => f.id)).toHaveLength(1);
    expect(found?.[0]).toMatchObject({
      state: "in_review",
      head_ref: expect.any(String),
      base_branch: "main",
    });
    expect(readChangeSetsChanging(c, [])).toEqual([]);
  });

  it("is abandoned when it is asked to stop, and is empty without a cache", () => {
    const c = seed([cs({ nodes: [slugify()] })]);
    expect(readChangeSetsChanging(c, [slugify()], () => true)).toBeUndefined();
    expect(readChangeSetsChanging(undefined, [slugify()])).toEqual([]);
  });
});

// ---- the Stop note, through the hook entry

const HEADER = (n: number) =>
  `CodePlumb turn-end check found ${n} issue(s). Fix them or say why they are intended:\n`;
/** The Stop output of a turn-end re-prompt (spec section 14): `n` issues, one per line unless told. */
const STOP = (text: string, n = text.split("\n").length) =>
  JSON.stringify({ decision: "block", reason: `${HEADER(n)}${text}` });
/** The findings text of a Stop output, whether a note or a re-prompt. */
const stopText = (out: string | undefined): string => {
  const j = JSON.parse(out ?? "{}") as {
    reason?: string;
    hookSpecificOutput?: { additionalContext: string };
  };
  return j.reason !== undefined
    ? j.reason.replace(
        /^CodePlumb turn-end check found \d+ issue\(s\)\. Fix them or say why they are intended:\n/,
        "",
      )
    : (j.hookSpecificOutput?.additionalContext as string);
};
/** A Stop note with no finding: context, not a re-prompt. */
const NOTE = (text: string) =>
  JSON.stringify({ hookSpecificOutput: { hookEventName: "Stop", additionalContext: text } });
const COPY = (name: string) =>
  `export function ${name}(input: string): string {\n  const lower = input.toLowerCase();\n  const trimmed = lower.trim();\n  const dashed = trimmed.replace(/\\s+/g, "-");\n  const clean = dashed.replace(/[^a-z0-9-]/g, "");\n  const collapsed = clean.replace(/-+/g, "-");\n  return collapsed.replace(/^-|-$/g, "");\n}\n`;

function edit(rel: string, text: string, session = "s1") {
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
}
const stop = (session = "s1") =>
  runHook("stop", [], fx.dir, env, () => undefined, JSON.stringify({ session_id: session, cwd: fx.dir }));

describe("the Stop note", () => {
  const NEW = "apps/web/src/lib/new.ts";

  it("without a cache the note is as it was before (snapshot)", async () => {
    await edit(NEW, COPY("slugify"));
    const out = (await stop()) as string;
    await expect(out).toMatchFileSnapshot("__snapshots__/stop-note-no-cache.txt");
  });

  it("with the cache, the team line follows the existing line (snapshot)", async () => {
    seed([cs({ nodes: [file(NEW)] }), cs({ nodes: [sym(NEW, "slugify")] })]).close();
    cache = undefined;
    await edit(NEW, COPY("slugify"));
    const out = (await stop()) as string;
    const text = stopText(out);
    expect(text.split("\n")).toHaveLength(2);
    expect(text.split("\n")[1]).toBe(
      `CodePlumb: 2 other open changes touch ${NEW}. Run codeplumb changes ${NEW} to see them.`,
    );
    await expect(out).toMatchFileSnapshot("__snapshots__/stop-note-team-line.txt");
  });

  it("a team line alone is a note by itself", async () => {
    seed([cs({ nodes: [file("src/only.ts")] })]).close();
    cache = undefined;
    await edit("src/only.ts", "export const only = 1;\n");
    expect(await stop()).toBe(
      NOTE(
        "CodePlumb: 1 other open change touches src/only.ts. Run codeplumb changes src/only.ts to see it.",
      ),
    );
    expect(await stop()).toBeUndefined();
  });

  it("a note that would pass 600 characters loses the team line first and no other line is cut", async () => {
    const names = ["aaaaaaaa", "bbbbbbbb", "cccccccc"].map(
      (s) => `apps/web/src/lib/copy-${s}-duplicate-slug.ts`,
    );
    seed(names.map((p) => cs({ nodes: [file(p)] }))).close();
    cache = undefined;
    for (const p of names) await edit(p, COPY(`slug${p.slice(-24, -20)}`));
    const out = (await stop()) as string;
    const text = stopText(out);
    expect(text.length).toBeLessThanOrEqual(600);
    expect(text).not.toContain("other open change");
    // Both existing lines are kept whole; the team line would have taken the note past 600, so it is gone.
    expect(text.split("\n")).toHaveLength(2);
    expect(text.length + 1 + formatTeamLine(names[0] as string, 1, 0).length).toBeGreaterThan(600);
    await expect(out).toMatchFileSnapshot("__snapshots__/stop-note-overflow.txt");
  });

  it("team.hook.lines false: the note is the one without the line", async () => {
    saveProjectConfig(paths, {
      team: { server: "https://codeplumb.example.com", org: "acme", hook: { lines: false } },
    });
    seed([cs({ nodes: [file(NEW)] })]).close();
    cache = undefined;
    await edit(NEW, COPY("slugify"));
    const out = (await stop()) as string;
    await expect(out).toMatchFileSnapshot("__snapshots__/stop-note-no-cache.txt");
  });
});
