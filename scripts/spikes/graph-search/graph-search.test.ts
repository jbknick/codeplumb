/** Synthetic data only: no transcript of this machine is read. */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { indexRepo, openStore, resolvePaths } from "../../../packages/core/src/index.js";
import { materializeFixture } from "../../../packages/core/test/helpers/fixture.js";
import { classify, parseShell, patternOf } from "./calls.js";
import { drawNames, lineTypes, pool } from "./completeness.js";
import { summary } from "./cost.js";
import { covers, graphAnswer } from "./graph.js";
import { directoryCheck, measureShare, transcriptFiles } from "./sessions.js";

const bash = (command: string) => classify("Bash", { command });
const temps: string[] = [];
const temp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "codeplumb-spike-"));
  temps.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("search calls", () => {
  it.each([
    ["rg -n -w slugify", "slugify"],
    ['grep -rn "slugify" packages --include=*.ts', "slugify"],
    ["grep -A 3 -e slugify -r .", "slugify"],
    ["LC_ALL=C timeout 5 rg -g '*.ts' -C2 slugify src 2>/dev/null", "slugify"],
    ["rg 'a|b;c' .", "a|b;c"],
    ["rg --files src", null],
    ["grep -f patterns.txt src", null],
    ['grep slugify <<< "$text"', "slugify"],
    ["rg -e one -e two", null],
  ])("is one simple command: %s", (command, pattern) => {
    expect(bash(command)).toEqual({ type: "search", tool: "bash", pattern });
  });

  it.each([
    ["cd src && rg slugify", false],
    ["rg slugify | head", false],
    ["rg slugify; echo done", false],
    ["rg slugify\nls", false],
    ["echo $(rg -l slugify)", false],
    ['echo "$(rg -l slugify)"', false],
    ["git ls-files | xargs grep slugify", false],
    ["ls | grep slug", true],
    ["git log --oneline | rg fix | head", true],
  ])("is counted beside the share: %s", (command, filter) => {
    expect(bash(command)).toEqual({ type: "compound", filter });
  });

  it("is no search call when neither grep nor rg runs", () => {
    for (const command of ["ls", "echo grep", "git grep slugify", "cat a | wc -l"]) {
      expect(bash(command)).toBeUndefined();
    }
    expect(classify("Read", { file_path: "a" })).toBeUndefined();
  });

  it("reads a here-document as data", () => {
    expect(bash("cat <<'EOF' > a.sh\nrg slugify | head\nEOF")).toBeUndefined();
    expect(bash("rg slugify <<EOF\nrg other\nEOF")).toEqual({
      type: "search",
      tool: "bash",
      pattern: "slugify",
    });
    expect(bash("cat <<EOF\nx\nEOF\nrg slugify")).toEqual({ type: "compound", filter: false });
  });

  it("splits quotes and redirections", () => {
    expect(parseShell("rg 'a b' x > out.txt 2>&1")).toEqual({
      segments: [{ words: ["rg", "a b", "x"], piped: false }],
      simple: true,
    });
    expect(patternOf("grep", ["--", "-x", "f"])).toBe("-x");
  });
});

describe("sessions", () => {
  function repo(remote: string): string {
    const dir = temp();
    execFileSync("git", ["init", "-q", dir]);
    execFileSync("git", ["-C", dir, "remote", "add", "origin", remote]);
    return dir;
  }

  it("decides a directory by its remote, and a gone one by the known roots", () => {
    const here = repo("git@github.com:acme/app.git");
    const there = repo("https://github.com/acme/app-fork.git");
    const check = directoryCheck({ remote: "acme/app", roots: [join(here, "gone-root")] });
    expect(check(here)).toBe("public");
    expect(check(there)).toBe("other");
    expect(check(temp())).toBe("other");
    expect(check(join(here, "gone-root", "x"))).toBe("public");
    expect(check(join(here, "gone-root-2"))).toBe("gone");
  });

  it("counts each call once, drops other directories, and returns numbers only", async () => {
    const here = repo("https://github.com/acme/app");
    const projects = temp();
    mkdirSync(join(projects, "proj-a", "s1", "subagents"), { recursive: true });
    mkdirSync(join(projects, "proj-old"), { recursive: true });
    const line = (id: string, cwd: string, name: string, input: object, sessionId = "s1") =>
      JSON.stringify({
        type: "assistant",
        cwd,
        sessionId,
        timestamp: "2026-01-02T03:04:05Z",
        message: { content: [{ type: "tool_use", id, name, input }] },
      });
    const main = [
      line("1", here, "Grep", { pattern: "slugify" }),
      line("2", here, "Glob", { pattern: "**/*.ts" }),
      line("3", here, "Bash", { command: "rg unknownName" }),
      line("4", here, "Bash", { command: "rg slugify | head" }),
      line("5", join(here, "nowhere"), "Grep", { pattern: "slugify" }),
      line("6", temp(), "Grep", { pattern: "slugify" }),
      '{"tool_use" broken',
    ];
    writeFileSync(join(projects, "proj-a", "s1.jsonl"), main.join("\n"));
    writeFileSync(
      join(projects, "proj-a", "s1", "subagents", "a.jsonl"),
      [main[0], line("7", here, "Grep", { pattern: "slugify" }, "s2")].join("\n"),
    );
    writeFileSync(join(projects, "proj-old", "s.jsonl"), line("8", here, "Grep", { pattern: "slugify" }));
    const files = transcriptFiles(projects, ["proj-a*"]);
    expect(files).toHaveLength(2);
    const check = directoryCheck({ remote: "acme/app", roots: [] });
    const result = await measureShare(files, new Set(["slugify"]), check);
    expect(result).toMatchObject({
      search_calls: 4,
      identifier_calls: 3,
      symbol_calls: 2,
      share: 0.5,
      share_passed: 0,
      sessions: 2,
      first_day: 20260102,
      repeated_calls_skipped: 1,
      dropped_gone_directory: 1,
      dropped_other_directory: 1,
      lines_unparsed: 1,
      compound_calls_reading_files: 1,
    });
    expect(JSON.stringify(result)).not.toMatch(/slugify|unknownName|proj-|s1|\.ts/);
  });
});

describe("completeness", () => {
  it("draws the same names from the same seed, each once", () => {
    const names = Array.from({ length: 200 }, (_, i) => `n${i}`);
    const drawn = drawNames(names);
    expect(drawn).toEqual(drawNames([...names].reverse().concat(names)));
    expect(new Set(drawn).size).toBe(50);
    expect(drawNames(["b", "a"])).toHaveLength(2);
  });

  it("counts comment, string and document lines apart from code", () => {
    const source = [
      "// é slug here",
      'const a = "é slug";',
      "const é = slug(1);",
      "const b = `x ${slug} y`;",
      "/* slug */ const c = 1;",
      "const d = <p>slug</p>;",
    ].join("\n");
    expect([...lineTypes("a.tsx", source, "slug", [1, 2, 3, 4, 5, 6]).values()]).toEqual([
      "comment_or_string",
      "comment_or_string",
      "code",
      "code",
      "comment_or_string",
      "comment_or_string",
    ]);
    expect(lineTypes("a.py", '# slug\nslug()\nx = "slug"', "slug", [1, 2, 3]).get(2)).toBe("code");
    expect(lineTypes("a.py", '# slug\nslug()\nx = "slug"', "slug", [1, 2, 3]).get(3)).toBe(
      "comment_or_string",
    );
    expect(lineTypes("a.md", "slug", "slug", [1]).get(1)).toBe("document");
  });

  it("covers the definitions and the callers of a fixture symbol", async () => {
    const fx = await materializeFixture("pnpm-turbo");
    try {
      const data = temp();
      const paths = resolvePaths(fx.dir, { HOME: join(data, "home"), CLAUDE_PLUGIN_DATA: data });
      await indexRepo(paths, { layer: "main" });
      const store = openStore(paths.dbPath);
      try {
        const answer = graphAnswer(store, "slugify");
        expect(covers(answer, "apps/web/src/lib/slug.ts", 1)).toBe(true);
        expect(covers(answer, "apps/web/src/components/PostList.tsx", 11)).toBe(true);
        expect(covers(answer, "package.json", 1)).toBe(false);
        expect(graphAnswer(store, "noSuchName").definitions).toEqual([]);
      } finally {
        store.close();
      }
    } finally {
      await fx.cleanup();
    }
  });

  it("pools lines over every name", () => {
    const score = (code_lines: number, covered: number) => ({
      code_lines,
      covered,
      score: covered / code_lines,
      comment_or_string_lines: 0,
      document_lines: 0,
      definitions: 1,
      missed_import_lines: 0,
    });
    expect(pool([score(1, 0), score(19, 19)])).toMatchObject({ pooled: 0.95, passed: 1 });
  });
});

describe("timing", () => {
  it("takes the median and the 95th percentile by nearest rank", () => {
    const times = Array.from({ length: 50 }, (_, i) => 50 - i);
    expect(summary(times)).toEqual({ runs: 50, median_ms: 25, p95_ms: 48 });
  });
});
