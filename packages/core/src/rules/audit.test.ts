import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { expectProportional } from "../testing/ratio.js";
import { readInstructionFiles, splitRules, staleRefs } from "./audit.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function repo(files: Record<string, string>, links: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "codeplumb-audit-"));
  dirs.push(dir);
  const git = (...a: string[]) => execFileSync("git", a, { cwd: dir, stdio: "ignore" });
  git("init", "-b", "main");
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  for (const [rel, target] of Object.entries(links)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    symlinkSync(target, join(dir, rel));
  }
  git("add", "-A");
  return dir;
}

const CLAUDE = `# Project

@AGENTS.md

Intro paragraph that
continues here.

## Rules

- Never use \`console.log\` in src.
- Run \`pnpm check\` before pushing
  and keep it green.
1. Numbered rule one.

\`\`\`sh
- not a rule inside a fence
\`\`\`

## Other

- See \`docs/MISSING.md\` and \`src/real.ts\`. (enforced by codeplumb rule \`no-log\`)
`;

describe("splitRules", () => {
  it("splits lists, paragraphs and skips fences, headings and imports", () => {
    const rules = splitRules({ path: "CLAUDE.md", text: CLAUDE });
    expect(rules.map((r) => [r.line, r.text, r.section])).toEqual([
      [5, "Intro paragraph that continues here.", "Project"],
      [10, "Never use `console.log` in src.", "Rules"],
      [11, "Run `pnpm check` before pushing and keep it green.", "Rules"],
      [13, "Numbered rule one.", "Rules"],
      [21, "See `docs/MISSING.md` and `src/real.ts`.", "Other"],
    ]);
    expect(rules.every((r) => /^[0-9a-f]{12}$/.test(r.id))).toBe(true);
  });

  it("marks an enforced line and keeps its id", () => {
    const rules = splitRules({ path: "CLAUDE.md", text: CLAUDE });
    const last = rules[rules.length - 1];
    expect(last?.enforced).toBe("no-log");
    const plain = splitRules({ path: "CLAUDE.md", text: "- See `docs/MISSING.md` and `src/real.ts`.\n" });
    expect(plain[0]?.id).toBe(last?.id);
    expect(plain[0]?.enforced).toBeUndefined();
  });

  it("skips front matter", () => {
    const r = splitRules({ path: "a.mdc", text: "---\nglobs: x\n---\n- Do it.\n" });
    expect(r.map((x) => x.text)).toEqual(["Do it."]);
  });
});

describe("readInstructionFiles", () => {
  it("reads tracked files and an @ import once, and rejects escapes and sensitive imports", () => {
    const outside = mkdtempSync(join(tmpdir(), "codeplumb-audit-out-"));
    dirs.push(outside);
    writeFileSync(join(outside, "secret.md"), "- outside\n");
    const dir = repo(
      {
        "CLAUDE.md": "@AGENTS.md\n@.env\n@docs/extra.md\n@docs/extra.md\n- a\n",
        "AGENTS.md": "- b\n",
        "docs/extra.md": "- c\n",
        ".env": "- SECRET=1\n",
        "sub/GEMINI.md": "- g\n",
        ".github/copilot-instructions.md": "- p\n",
        ".cursor/rules/x.mdc": "- m\n",
        ".windsurfrules": "- w\n",
        "README.md": "- not an instruction file\n",
      },
      { "linked/AGENTS.md": join(outside, "secret.md") },
    );
    const paths = readInstructionFiles(dir).map((f) => f.path);
    expect(paths).toEqual([
      ".cursor/rules/x.mdc",
      ".github/copilot-instructions.md",
      ".windsurfrules",
      "AGENTS.md",
      "CLAUDE.md",
      "docs/extra.md",
      "sub/GEMINI.md",
    ]);
  });

  it("reads an absolute @ import inside the real repo root, also via a symlinked root", () => {
    const dir = realpathSync(repo({ "CLAUDE.md": "- a\n", "docs/extra.md": "- c\n" }));
    writeFileSync(join(dir, "CLAUDE.md"), `@${join(dir, "docs/extra.md")}\n- a\n`);
    expect(readInstructionFiles(dir).map((f) => f.path)).toEqual(["CLAUDE.md", "docs/extra.md"]);

    const parent = mkdtempSync(join(tmpdir(), "codeplumb-audit-link-"));
    dirs.push(parent);
    const linked = join(parent, "repo-link");
    symlinkSync(dir, linked);
    expect(readInstructionFiles(linked).map((f) => f.path)).toEqual(["CLAUDE.md", "docs/extra.md"]);
  });

  it("rejects an absolute @ import outside the repo", () => {
    const outside = mkdtempSync(join(tmpdir(), "codeplumb-audit-out-"));
    dirs.push(outside);
    writeFileSync(join(outside, "x.md"), "- outside\n");
    const dir = repo({ "CLAUDE.md": `@${join(realpathSync(outside), "x.md")}\n- a\n` });
    expect(readInstructionFiles(dir).map((f) => f.path)).toEqual(["CLAUDE.md"]);
  });

  it("skips a file over 256 KiB", () => {
    const dir = repo({ "AGENTS.md": `- ${"x".repeat(300 * 1024)}\n`, "CLAUDE.md": "- ok\n" });
    expect(readInstructionFiles(dir).map((f) => f.path)).toEqual(["CLAUDE.md"]);
  });
});

describe("staleRefs", () => {
  it("accepts an ignored folder that is not there, from the root and from the file's folder", () => {
    const dir = repo({ ".gitignore": ".cache/\n", "pkg/.gitignore": "/out-files/\n", "pkg/AGENTS.md": "x" });
    const text = "Output is in `test/.cache/`, `test/.cache/routers` and `out-files/a`, not in `test/gone/`";
    const refs = staleRefs(dir, [{ id: "r", path: "pkg/AGENTS.md", line: 1, text, section: "" }]);
    expect(refs.map((s) => s.untrusted_ref)).toEqual(["test/gone"]);
  });
  it("accepts a declared dependency's binary after pnpm, and a branch name, but not after npm run", () => {
    const dir = repo({
      "package.json": JSON.stringify({ scripts: { test: "x" }, devDependencies: { vitest: "5.0.0" } }),
      "AGENTS.md": "x",
    });
    const refs = (text: string) =>
      staleRefs(dir, [{ id: "r", path: "AGENTS.md", line: 1, text, section: "" }]).map(
        (s) => s.untrusted_ref,
      );
    expect(refs("Run `pnpm vitest run <file>`, `yarn run vitest`; branch `feat/login-form`")).toEqual([]);
    expect(refs("Run `npm run vitest`")).toEqual(["vitest"]);
    expect(refs("Run `pnpm run vitest`, `pnpm gone`")).toEqual(["vitest", "gone"]);
    expect(refs("See `feat/login.ts`")).toEqual(["feat/login.ts"]);
  });
  it("does not read a protocol method, a media type or another repository as a path", () => {
    const dir = repo({ "src/real.ts": "", "pkg/lib/a.ts": "", "pkg/AGENTS.md": "x" });
    const text =
      "`tools/list`, `notifications/tools/list_changed`, `text/plain`, `acme/website`, `io.example.protocol/ui`, " +
      "`src/gone`, `lib/gone`, `old/sub/`, `old/file.ts`";
    const refs = staleRefs(dir, [{ id: "r", path: "pkg/AGENTS.md", line: 1, text, section: "" }]);
    expect(refs.map((s) => s.untrusted_ref)).toEqual(["src/gone", "lib/gone", "old/sub", "old/file.ts"]);
  });
  it("flags a missing path and a missing script, not existing ones", () => {
    const dir = repo({
      "package.json": JSON.stringify({ scripts: { check: "x", "readme:media": "y" } }),
      "src/real.ts": "",
      "docs/a.md": "",
    });
    const text = [
      "See `docs/MISSING.md`, `src/real.ts`, `src/` and `docs`. Run `pnpm check`, `pnpm readme:media`,",
      "`pnpm gone`, `npm run nope`, `pnpm install`, `pnpm exec biome`, `@scope/pkg`, `src/*.ts` and `a b/c`.",
    ].join(" ");
    const rules = splitRules({ path: "CLAUDE.md", text: `- ${text}\n` });
    const out = staleRefs(dir, rules);
    expect(out.map((s) => [s.kind, s.untrusted_ref])).toEqual([
      ["path", "docs/MISSING.md"],
      ["script", "gone"],
      ["script", "nope"],
    ]);
    expect(out[0]?.ruleId).toBe(rules[0]?.id);
  });

  it("skips package specifiers, bare extensions, git refs, placeholders, package-relative paths, basenames, and gitignored paths", () => {
    const dir = repo({
      ".gitignore": ".cache/\ngenerated/\n",
      ".codeplumb/ignore.json": JSON.stringify({
        version: 1,
        entries: [{ glob: ".agents/**", kind: "vendored", reason: "agent skills", source: "user" }],
      }),
      ".agents/AGENTS.md": "- See `missing/in-ignored.ts`.\n",
      "package.json": JSON.stringify({
        dependencies: { next: "15.0.0", "lucide-react": "1.0.0" },
      }),
      "packages/studio/package.json": JSON.stringify({ name: "@acme/studio" }),
      "packages/studio/src/app.ts": "",
      "src/index.js": "",
      "AGENTS.md": "- ok\n",
    });
    // Ensure ignored files are filtered out by readInstructionFiles.
    expect(readInstructionFiles(dir).map((f) => f.path)).toEqual(["AGENTS.md"]);

    const text = [
      "Ignore `next/dynamic`, `lucide-react/dist/esm/icons/check`, `.d.ts`, `.html`, `.jsx`,",
      "`origin/main`, `origin/master`, `NN-topic.ts`, `path/to/file.ts`, `node_modules/.cache/check`,",
      "`.cache/output.json`, `generated/types.ts`, `ghcr.io/org/app:latest`, `node:fs`,",
      "`src/app.ts`, `index.js`, and flag `src/deleted-module.ts`.",
    ].join(" ");
    const rules = splitRules({ path: "AGENTS.md", text: `- ${text}\n` });
    const out = staleRefs(dir, rules);
    expect(out.map((s) => [s.kind, s.untrusted_ref])).toEqual([["path", "src/deleted-module.ts"]]);
  });

  it("accepts a path written from a nested folder and a script of another package.json", () => {
    const dir = repo({
      "package.json": JSON.stringify({ scripts: { "check:rpc": "x" } }),
      "apps/web/package.json": JSON.stringify({ scripts: { typecheck: "y" } }),
      "apps/web/src/content/demo/cell.tsx": "",
      "apps/web/AGENTS.md": "- ok\n",
    });
    const text =
      "See `demo/cell.tsx`, `content/demo/` and `emo/cell.tsx`. Run `pnpm check:rpc`, `npm run typecheck -w web`, `pnpm gone`.";
    const stale = (path: string) =>
      staleRefs(dir, splitRules({ path, text: `- ${text}\n` })).map((s) => s.untrusted_ref);
    expect(stale("apps/web/AGENTS.md")).toEqual(["emo/cell.tsx", "gone"]);
    expect(stale("AGENTS.md")).toEqual(["emo/cell.tsx", "gone"]);
  });

  describe("linear-time scanning (CodeQL polynomial regex alerts)", () => {
    const N = 50_000;
    const file = (text: string) => ({ path: "AGENTS.md", text });
    /** 8 times the input costs about 8 times as long, not 64. */
    const linear = (make: (n: number) => () => unknown) => expectProportional(make(N / 8), make(N), 8);
    const refs = (dir: string, text: string) => () =>
      staleRefs(dir, [{ id: "r", path: "AGENTS.md", line: 1, text, section: "" }]);
    const slow = { timeout: 120_000, retry: 2 };

    it("many spaces on one line", slow, () => {
      linear((n) => () => splitRules(file(`${" ".repeat(n)}x`)));
      linear((n) => () => splitRules(file(`a${" ".repeat(n)}(enforced by codeplumb rule \`x\`) `)));
    });
    it("list marker followed by many double spaces", slow, () => {
      linear((n) => () => splitRules(file(`* ${"  ".repeat(n)}`)));
      linear((n) => () => splitRules(file(`# ${" ".repeat(n)}x ${"#".repeat(n)} y`)));
    });
    it("a reference of many slashes", slow, () => {
      const dir = repo({ "AGENTS.md": "x\n" });
      linear((n) => refs(dir, `see \`${"/".repeat(n)}\``));
      linear((n) => refs(dir, `see \`a${"/".repeat(n)}b\``));
    });
    it("a reference starting with # and many zeros", slow, () => {
      const dir = repo({ "AGENTS.md": "x\n" });
      linear((n) => refs(dir, `see \`a/b#${"0".repeat(n)}\``));
    });
    it("keeps the parsed shapes", () => {
      const r = splitRules(file("## Title ##\n\n  1.  item one (enforced by codeplumb rule `abc`)  \n- b\n"));
      expect(r.map((c) => [c.section, c.text, c.enforced])).toEqual([
        ["Title", "item one", "abc"],
        ["Title", "b", undefined],
      ]);
    });
  });
});
