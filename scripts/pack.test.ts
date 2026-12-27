import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { npmManifest, packNpm, packPlugin, packProtocol, packRelease } from "./pack.js";
import { checkSync } from "./version.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "codeplumb-pack-"));
  dirs.push(d);
  return d;
};
const put = (root: string, file: string, text: string, mode?: number) => {
  mkdirSync(join(root, file, ".."), { recursive: true });
  writeFileSync(join(root, file), text, mode === undefined ? undefined : { mode });
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/** A small fake repository: plugin/ with a "built" dist, release-deps and a LICENSE, committed at a fixed time. */
function fake(): string {
  const root = tmp();
  put(root, "plugin/bin/codeplumb", "#!/bin/sh\necho codeplumb\n", 0o755);
  put(root, "plugin/dist/cli.js", "console.log('cli');\n");
  put(root, "plugin/dist/mcp.js", "console.log('mcp');\n");
  put(root, "plugin/dist/prompts/describe.md", "prompt\n");
  put(root, "plugin/agents/describer.md", "agent\n");
  put(root, "plugin/skills/map/SKILL.md", "skill\n");
  put(root, "plugin/hooks/hooks.json", "{}\n");
  put(root, "plugin/.claude-plugin/plugin.json", '{"version":"1.2.3"}\n');
  put(root, "plugin/.mcp.json", "{}\n");
  put(root, "plugin/plugin.test.ts", "not shipped\n");
  put(root, "plugin/node_modules/x/index.js", "not shipped\n");
  put(root, "plugin/dist/.DS_Store", "not shipped\n");
  put(root, "LICENSE", "MIT\n");
  put(
    root,
    "scripts/release-deps/package.json",
    `${JSON.stringify({ name: "codeplumb-cli", private: true, type: "module", bin: { codeplumb: "bin/codeplumb" }, dependencies: { zod: "1.0.0" } }, null, 2)}\n`,
  );
  put(root, "scripts/release-deps/package-lock.json", '{"lockfileVersion":3}\n');
  put(
    root,
    "scripts/npm/package.json",
    '{"name":"codeplumb","license":"Apache-2.0","type":"module","bin":{"codeplumb":"bin/codeplumb.js"}}\n',
  );
  put(root, "scripts/npm/codeplumb.js", "#!/usr/bin/env node\n");
  put(root, "README.md", "# CodePlumb\n");
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "t@example.com");
  git(root, "config", "user.name", "t");
  git(root, "config", "commit.gpgsign", "false");
  git(root, "add", "-A");
  execFileSync("git", ["commit", "-q", "-m", "x"], {
    cwd: root,
    env: {
      ...process.env,
      GIT_COMMITTER_DATE: "2026-01-02T03:04:05Z",
      GIT_AUTHOR_DATE: "2026-01-02T03:04:05Z",
    },
  });
  return root;
}

const listing = (tarball: string) =>
  execFileSync("tar", ["-tzf", tarball], { encoding: "utf8" }).trim().split("\n");

describe("packRelease", () => {
  it("gives the same sha256 on every run, and the .sha256 line matches shasum", () => {
    const root = fake();
    const a = packRelease(root, "1.2.3");
    const bytes = readFileSync(a.tarball);
    const b = packRelease(root, "1.2.3");
    expect(b.sha256).toBe(a.sha256);
    expect(readFileSync(b.tarball).equals(bytes)).toBe(true);
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(a.sha256);
    const line = readFileSync(a.sha256File, "utf8");
    expect(line).toBe(`${a.sha256}  codeplumb-1.2.3.tgz\n`);
    const shasum = execFileSync("shasum", ["-a", "256", a.tarball], { encoding: "utf8" });
    expect(shasum.split(/\s+/)[0]).toBe(a.sha256);
  });

  it("lists one top directory with the sorted expected paths and nothing else", () => {
    const root = fake();
    const { tarball } = packRelease(root, "1.2.3");
    expect(listing(tarball)).toEqual([
      "codeplumb/",
      "codeplumb/.claude-plugin/",
      "codeplumb/.claude-plugin/plugin.json",
      "codeplumb/.mcp.json",
      "codeplumb/LICENSE",
      "codeplumb/agents/",
      "codeplumb/agents/describer.md",
      "codeplumb/bin/",
      "codeplumb/bin/codeplumb",
      "codeplumb/dist/",
      "codeplumb/dist/cli.js",
      "codeplumb/dist/mcp.js",
      "codeplumb/dist/prompts/",
      "codeplumb/dist/prompts/describe.md",
      "codeplumb/hooks/",
      "codeplumb/hooks/hooks.json",
      "codeplumb/package-lock.json",
      "codeplumb/package.json",
      "codeplumb/skills/",
      "codeplumb/skills/map/",
      "codeplumb/skills/map/SKILL.md",
    ]);
  });

  it("extracts with the system tar: modes, ownership, mtime and contents", () => {
    const root = fake();
    const { tarball } = packRelease(root, "1.2.3");
    const out = tmp();
    execFileSync("tar", ["-xzf", tarball, "-C", out]);
    expect(statSync(join(out, "codeplumb/bin/codeplumb")).mode & 0o777).toBe(0o755);
    expect(statSync(join(out, "codeplumb/dist/cli.js")).mode & 0o777).toBe(0o644);
    expect(statSync(join(out, "codeplumb/dist/cli.js")).mtimeMs).toBe(Date.parse("2026-01-02T03:04:05Z"));
    expect(readFileSync(join(out, "codeplumb/dist/cli.js"), "utf8")).toBe("console.log('cli');\n");
    expect(readFileSync(join(out, "codeplumb/package-lock.json"), "utf8")).toBe('{"lockfileVersion":3}\n');
    const verbose = execFileSync("tar", ["-tvzf", tarball], { encoding: "utf8" });
    expect(verbose).toMatch(/^-rwxr-xr-x +(\d+ 0 +0|0\/0) +\d+ .* codeplumb\/bin\/codeplumb$/m);
    const pkg = JSON.parse(readFileSync(join(out, "codeplumb/package.json"), "utf8"));
    expect(pkg).toEqual({
      name: "codeplumb-cli",
      version: "1.2.3",
      private: true,
      type: "module",
      bin: { codeplumb: "bin/codeplumb" },
      dependencies: { zod: "1.0.0" },
    });
  });

  it("changes when a shipped file changes, and not when an unshipped one does", () => {
    const root = fake();
    const first = packRelease(root, "1.2.3").sha256;
    put(root, "plugin/plugin.test.ts", "still not shipped\n");
    expect(packRelease(root, "1.2.3").sha256).toBe(first);
    put(root, "plugin/dist/cli.js", "console.log('changed');\n");
    expect(packRelease(root, "1.2.3").sha256).not.toBe(first);
  });

  it("uses the committer time of the version's tag when it exists", () => {
    const root = fake();
    const atHead = packRelease(root, "1.2.3").sha256;
    execFileSync("git", ["commit", "-q", "--allow-empty", "-m", "later"], {
      cwd: root,
      env: {
        ...process.env,
        GIT_COMMITTER_DATE: "2026-06-01T00:00:00Z",
        GIT_AUTHOR_DATE: "2026-06-01T00:00:00Z",
      },
    });
    git(root, "tag", "-a", "v1.2.3", "-m", "Release v1.2.3", "HEAD~1");
    expect(packRelease(root, "1.2.3").sha256).toBe(atHead);
  });

  it("fails without a built plugin/dist, naming the fix", () => {
    const root = fake();
    rmSync(join(root, "plugin/dist"), { recursive: true });
    expect(() => packRelease(root, "1.2.3")).toThrow("plugin/dist is missing: run pnpm build");
  });
});

interface CentralEntry {
  name: string;
  madeBy: number;
  mode: number;
  flags: number;
  extra: number;
  time: number;
  date: number;
}

/** The central directory of a zip, read from the end-of-central-directory record (no zip64, no comment). */
function centralDirectory(bytes: Buffer): CentralEntry[] {
  const end = bytes.length - 22;
  expect(bytes.readUInt32LE(end)).toBe(0x06054b50);
  expect(bytes.readUInt16LE(end + 20)).toBe(0); // no comment
  const count = bytes.readUInt16LE(end + 10);
  let at = bytes.readUInt32LE(end + 16);
  const out: CentralEntry[] = [];
  for (let i = 0; i < count; i++) {
    expect(bytes.readUInt32LE(at)).toBe(0x02014b50);
    const nameLen = bytes.readUInt16LE(at + 28);
    const extra = bytes.readUInt16LE(at + 30) + bytes.readUInt16LE(at + 32);
    out.push({
      name: bytes.toString("utf8", at + 46, at + 46 + nameLen),
      madeBy: bytes.readUInt16LE(at + 4) >> 8,
      mode: bytes.readUInt32LE(at + 38) >>> 16,
      flags: bytes.readUInt16LE(at + 8),
      extra,
      time: bytes.readUInt16LE(at + 12),
      date: bytes.readUInt16LE(at + 14),
    });
    at += 46 + nameLen + extra;
  }
  return out;
}

describe("packPlugin", () => {
  it("gives the same bytes on every run, and the .sha256 line matches shasum", () => {
    const root = fake();
    const a = packPlugin(root, "1.2.3");
    expect(a.tarball).toBe(join(root, "dist/codeplumb-plugin-1.2.3.zip"));
    const bytes = readFileSync(a.tarball);
    const b = packPlugin(root, "1.2.3");
    expect(b.sha256).toBe(a.sha256);
    expect(readFileSync(b.tarball).equals(bytes)).toBe(true);
    expect(readFileSync(a.sha256File, "utf8")).toBe(`${a.sha256}  codeplumb-plugin-1.2.3.zip\n`);
    const shasum = execFileSync("shasum", ["-a", "256", a.tarball], { encoding: "utf8" });
    expect(shasum.split(/\s+/)[0]).toBe(a.sha256);
  });

  it("lists the plugin under codeplumb/, sorted, without package.json or a lockfile, with Unix modes", () => {
    const root = fake();
    const entries = centralDirectory(readFileSync(packPlugin(root, "1.2.3").tarball));
    expect(entries.map((e) => e.name)).toEqual([
      "codeplumb/",
      "codeplumb/.claude-plugin/",
      "codeplumb/.claude-plugin/plugin.json",
      "codeplumb/.mcp.json",
      "codeplumb/LICENSE",
      "codeplumb/agents/",
      "codeplumb/agents/describer.md",
      "codeplumb/bin/",
      "codeplumb/bin/codeplumb",
      "codeplumb/dist/",
      "codeplumb/dist/cli.js",
      "codeplumb/dist/mcp.js",
      "codeplumb/dist/prompts/",
      "codeplumb/dist/prompts/describe.md",
      "codeplumb/hooks/",
      "codeplumb/hooks/hooks.json",
      "codeplumb/skills/",
      "codeplumb/skills/map/",
      "codeplumb/skills/map/SKILL.md",
    ]);
    const mode = (name: string) => entries.find((e) => e.name === name)?.mode;
    expect(mode("codeplumb/bin/codeplumb")).toBe(0o100755);
    expect(mode("codeplumb/dist/cli.js")).toBe(0o100644);
    expect(mode("codeplumb/dist/")).toBe(0o040755);
    for (const e of entries) {
      expect(e.madeBy).toBe(3);
      expect(e.extra).toBe(0);
      expect(e.flags & 0x08).toBe(0); // no data descriptor
      // 2026-01-02 03:04:04 (the commit's 03:04:05 at DOS's 2-second resolution)
      expect(e.date).toBe(((2026 - 1980) << 9) | (1 << 5) | 2);
      expect(e.time).toBe((3 << 11) | (4 << 5) | 2);
    }
  });

  it("ships both dependency sets of plugin/deps, and no package.json or lockfile at the top", () => {
    const root = fake();
    for (const set of ["core", "embed"]) {
      put(root, `plugin/deps/${set}/package.json`, `{"name":"codeplumb-deps-${set}"}\n`);
      put(root, `plugin/deps/${set}/package-lock.json`, '{"lockfileVersion":3}\n');
    }
    put(root, "plugin/deps/core/node_modules/x/index.js", "skipped: node_modules is never packed\n");
    const names = centralDirectory(readFileSync(packPlugin(root, "1.2.3").tarball)).map((e) => e.name);
    expect(names.filter((n) => n.startsWith("codeplumb/deps"))).toEqual([
      "codeplumb/deps/",
      "codeplumb/deps/core/",
      "codeplumb/deps/core/package-lock.json",
      "codeplumb/deps/core/package.json",
      "codeplumb/deps/embed/",
      "codeplumb/deps/embed/package-lock.json",
      "codeplumb/deps/embed/package.json",
    ]);
    expect(names).not.toContain("codeplumb/package.json");
    expect(names).not.toContain("codeplumb/package-lock.json");
  });

  it("extracts with the system unzip: contents and the executable bit", () => {
    const root = fake();
    const { tarball } = packPlugin(root, "1.2.3");
    const out = tmp();
    execFileSync("unzip", ["-q", tarball, "-d", out]);
    expect(statSync(join(out, "codeplumb/bin/codeplumb")).mode & 0o777).toBe(0o755);
    expect(statSync(join(out, "codeplumb/dist/cli.js")).mode & 0o777).toBe(0o644);
    expect(readFileSync(join(out, "codeplumb/dist/cli.js"), "utf8")).toBe("console.log('cli');\n");
    expect(readFileSync(join(out, "codeplumb/bin/codeplumb"), "utf8")).toBe("#!/bin/sh\necho codeplumb\n");
    expect(readFileSync(join(out, "codeplumb/hooks/hooks.json"), "utf8")).toBe("{}\n");
    expect(execFileSync("unzip", ["-tq", tarball], { encoding: "utf8" })).toMatch(/No errors detected/);
  });
});

/** Stands in for the compiler in the fake repositories: the planted dist is what gets packed. */
const stub = (root: string) => () => join(root, "packages/protocol/dist");
const REPO = join(import.meta.dirname, "..");

/** `fake()` plus a built packages/protocol: sources and tests are not shipped, dist and examples are. */
function fakeWithProtocol(): string {
  const root = fake();
  put(
    root,
    "packages/protocol/package.json",
    `${JSON.stringify({ name: "@codeplumb/protocol", version: "0.0.0", private: true, type: "module", main: "./dist/index.js", exports: { ".": "./dist/index.js", "./testing": "./dist/testing/index.js" }, dependencies: { zod: "4.6.7" }, devDependencies: { "@codeplumb/core": "workspace:*" }, files: ["dist", "examples", "LICENSE"] }, null, 2)}\n`,
  );
  put(root, "packages/protocol/dist/index.js", "export const PROTOCOL_VERSION = 1;\n");
  put(root, "packages/protocol/dist/index.d.ts", "export declare const PROTOCOL_VERSION = 1;\n");
  put(root, "packages/protocol/dist/testing/index.js", "export {};\n");
  put(root, "packages/protocol/dist/testing/index.d.ts", "export {};\n");
  put(root, "packages/protocol/dist/testing/fakeServer.js", "export {};\n");
  put(root, "packages/protocol/dist/testing/fakeServer.d.ts", "export {};\n");
  put(root, "packages/protocol/dist/schemas.test.js", "not shipped\n");
  put(root, "packages/protocol/dist/schemas.test.d.ts", "not shipped\n");
  put(root, "packages/protocol/dist/index.js.map", "not shipped\n");
  put(root, "packages/protocol/dist/tsconfig.tsbuildinfo", "not shipped\n");
  put(root, "packages/protocol/src/index.ts", "not shipped\n");
  put(root, "packages/protocol/examples/view.json", "{}\n");
  put(root, "packages/protocol/examples/main-snapshot.part-1.ndjson.gz", "gz\n");
  put(root, "packages/other/dist/x.js", "not shipped\n");
  git(root, "add", "-A");
  execFileSync("git", ["commit", "-q", "-m", "protocol"], {
    cwd: root,
    env: {
      ...process.env,
      GIT_COMMITTER_DATE: "2026-01-02T03:04:05Z",
      GIT_AUTHOR_DATE: "2026-01-02T03:04:05Z",
    },
  });
  return root;
}

describe("packProtocol", () => {
  it("writes codeplumb-protocol-<version>.tgz beside the CLI tarball, with a one-line .sha256 that matches", () => {
    const root = fakeWithProtocol();
    const cli = packRelease(root, "1.2.3");
    const p = packProtocol(root, "1.2.3", stub(root));
    expect(p.tarball).toBe(join(root, "dist/codeplumb-protocol-1.2.3.tgz"));
    expect(readdirSync(join(root, "dist")).sort()).toEqual([
      "codeplumb-1.2.3.tgz",
      "codeplumb-1.2.3.tgz.sha256",
      "codeplumb-protocol-1.2.3.tgz",
      "codeplumb-protocol-1.2.3.tgz.sha256",
    ]);
    const line = readFileSync(p.sha256File, "utf8");
    expect(line).toBe(`${p.sha256}  codeplumb-protocol-1.2.3.tgz\n`);
    const shasum = execFileSync("shasum", ["-a", "256", p.tarball], { encoding: "utf8" });
    expect(shasum.split(/\s+/)[0]).toBe(p.sha256);
    expect(readFileSync(cli.sha256File, "utf8")).toBe(`${cli.sha256}  codeplumb-1.2.3.tgz\n`);
  });

  it("lists package.json, LICENSE, the examples and the non-test dist files, and nothing else", () => {
    const root = fakeWithProtocol();
    const files = listing(packProtocol(root, "1.2.3", stub(root)).tarball);
    expect(files).toEqual([
      "package/LICENSE",
      "package/dist/index.d.ts",
      "package/dist/index.js",
      "package/dist/testing/fakeServer.d.ts",
      "package/dist/testing/fakeServer.js",
      "package/dist/testing/index.d.ts",
      "package/dist/testing/index.js",
      "package/examples/main-snapshot.part-1.ndjson.gz",
      "package/examples/view.json",
      "package/package.json",
    ]);
    expect(files.filter((f) => /\.test\./.test(f))).toEqual([]);
  });

  it("writes the manifest with the release version and without devDependencies", () => {
    const root = fakeWithProtocol();
    const out = tmp();
    execFileSync("tar", ["-xzf", packProtocol(root, "1.2.3", stub(root)).tarball, "-C", out]);
    const pkg = JSON.parse(readFileSync(join(out, "package/package.json"), "utf8"));
    expect(pkg.version).toBe("1.2.3");
    expect(pkg.name).toBe("@codeplumb/protocol");
    expect(pkg.dependencies).toEqual({ zod: "4.6.7" });
    expect(pkg).not.toHaveProperty("devDependencies");
    expect(pkg).not.toHaveProperty("private");
    expect(statSync(join(out, "package/dist/index.js")).mtimeMs).toBe(Date.parse("2026-01-02T03:04:05Z"));
  });

  it("gives the same bytes on a second run", () => {
    const root = fakeWithProtocol();
    const a = packProtocol(root, "1.2.3", stub(root));
    const bytes = readFileSync(a.tarball);
    const b = packProtocol(root, "1.2.3", stub(root));
    expect(b.sha256).toBe(a.sha256);
    expect(readFileSync(b.tarball).equals(bytes)).toBe(true);
  });

  it("names the missing build config", () => {
    const root = fake();
    put(root, "packages/protocol/package.json", "{}\n");
    expect(() => packProtocol(root, "1.2.3")).toThrow(/tsconfig\.build\.json is missing/);
  });
});

describe("packages/protocol manifest", () => {
  const read = (file: string) => JSON.parse(readFileSync(join(REPO, file), "utf8"));

  it("carries the root version", () => {
    expect(read("packages/protocol/package.json").version).toBe(read("package.json").version);
    expect(checkSync(REPO)).toEqual([]);
  });

  it("pins zod at the exact version the lockfile resolves", () => {
    const want =
      /^ {2}packages\/protocol:\n {4}dependencies:\n {6}zod:\n {8}specifier: .+\n {8}version: (\S+)$/m.exec(
        readFileSync(join(REPO, "pnpm-lock.yaml"), "utf8"),
      )?.[1];
    expect(want).toMatch(/^\d+\.\d+\.\d+$/);
    expect(read("packages/protocol/package.json").dependencies).toEqual({ zod: want });
  });

  it("lists dist, examples and LICENSE in files and exports both entry points", () => {
    const pkg = read("packages/protocol/package.json");
    expect(pkg.files).toEqual(["dist", "examples", "LICENSE"]);
    expect(Object.keys(pkg.exports)).toEqual([".", "./testing"]);
  });

  it("has a build config that leaves the tests out", () => {
    expect(read("packages/protocol/tsconfig.build.json").exclude).toEqual([
      "src/**/*.test.ts",
      "src/testing/samples.ts",
      "src/ratio.ts",
    ]);
  });
});

describe("packProtocol build", () => {
  it("compiles from tsconfig.build.json, so a stale file in packages/protocol/dist and a test never ship", () => {
    const root = tmp();
    const proto = join(root, "packages/protocol");
    put(root, "LICENSE", "MIT\n");
    put(
      root,
      "packages/protocol/package.json",
      '{"name":"@codeplumb/protocol","version":"0.0.0","type":"module"}\n',
    );
    put(
      root,
      "packages/protocol/tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          module: "NodeNext",
          moduleResolution: "NodeNext",
          target: "ES2023",
          rootDir: "src",
          declaration: true,
        },
        include: ["src"],
      }),
    );
    put(
      root,
      "packages/protocol/tsconfig.build.json",
      readFileSync(join(REPO, "packages/protocol/tsconfig.build.json"), "utf8"),
    );
    put(root, "packages/protocol/src/index.ts", "export const PROTOCOL_VERSION = 1;\n");
    put(root, "packages/protocol/src/index.test.ts", "export const t = 1;\n");
    put(root, "packages/protocol/src/testing/samples.ts", 'export const SHA = "x";\n');
    put(
      root,
      "packages/protocol/src/ratio.ts",
      'import { expect } from "vitest";\nexport const r = expect;\n',
    );
    put(root, "packages/protocol/dist/removed.js", "// output of a source that no longer exists\n");
    put(root, "packages/protocol/dist/index.js", "// old build\n");
    expect(proto).toContain("protocol");
    git(root, "init", "-q", "-b", "main");
    git(root, "config", "user.email", "t@example.com");
    git(root, "config", "user.name", "t");
    git(root, "add", "-A");
    git(root, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "x");
    const files = listing(packProtocol(root, "1.2.3").tarball);
    expect(files).toEqual([
      "package/LICENSE",
      "package/dist/index.d.ts",
      "package/dist/index.js",
      "package/package.json",
    ]);
    expect(files.filter((f) => f.includes("samples"))).toEqual([]);
    expect(files.filter((f) => f.includes("ratio"))).toEqual([]);
  });
});

describe("packNpm", () => {
  it("lists the npm package under package/, sorted, with README, the JS bin and no lockfile", () => {
    const root = fake();
    const a = packNpm(root, "1.2.3");
    expect(readFileSync(a.sha256File, "utf8")).toBe(`${a.sha256}  codeplumb-npm-1.2.3.tgz\n`);
    expect(packNpm(root, "1.2.3").sha256).toBe(a.sha256);
    expect(listing(a.tarball)).toEqual([
      "package/",
      "package/.claude-plugin/",
      "package/.claude-plugin/plugin.json",
      "package/.mcp.json",
      "package/LICENSE",
      "package/README.md",
      "package/agents/",
      "package/agents/describer.md",
      "package/bin/",
      "package/bin/codeplumb",
      "package/bin/codeplumb.js",
      "package/dist/",
      "package/dist/cli.js",
      "package/dist/mcp.js",
      "package/dist/prompts/",
      "package/dist/prompts/describe.md",
      "package/hooks/",
      "package/hooks/hooks.json",
      "package/package.json",
      "package/skills/",
      "package/skills/map/",
      "package/skills/map/SKILL.md",
    ]);
  });

  it("writes the manifest with the version and no dependencies, and both bins executable", () => {
    const root = fake();
    const { tarball } = packNpm(root, "1.2.3");
    const out = tmp();
    execFileSync("tar", ["-xzf", tarball, "-C", out]);
    expect(JSON.parse(readFileSync(join(out, "package/package.json"), "utf8"))).toEqual({
      name: "codeplumb",
      version: "1.2.3",
      license: "Apache-2.0",
      type: "module",
      bin: { codeplumb: "bin/codeplumb.js" },
    });
    expect(statSync(join(out, "package/bin/codeplumb.js")).mode & 0o777).toBe(0o755);
    expect(statSync(join(out, "package/bin/codeplumb")).mode & 0o777).toBe(0o755);
    expect(statSync(join(out, "package/dist/cli.js")).mode & 0o777).toBe(0o644);
  });

  it("builds the real manifest: public, Node 22.14 or newer, the JS bin, and no dependencies", () => {
    const manifest = npmManifest(join(import.meta.dirname, ".."), "9.9.9");
    expect(manifest).toMatchObject({
      name: "codeplumb",
      version: "9.9.9",
      license: "Apache-2.0",
      type: "module",
    });
    expect(manifest.engines).toEqual({ node: ">=22.14" });
    expect(manifest.bin).toEqual({ codeplumb: "bin/codeplumb.js" });
    for (const field of ["private", "dependencies", "optionalDependencies", "scripts"])
      expect(manifest[field]).toBeUndefined();
  });

  it("ships the Apache License 2.0 as the root LICENSE", () => {
    const text = readFileSync(join(import.meta.dirname, "..", "LICENSE"), "utf8");
    expect(
      text.trimStart().startsWith("Apache License\n                           Version 2.0, January 2004"),
    ).toBe(true);
  });

  it("lets every native set's install scripts run under npm's allowScripts policy", () => {
    // npm 12 (Node 26) skips a dependency's install scripts unless the project's allowScripts names it; better-sqlite3
    // and the @ast-grep grammars need theirs. These manifests are the project root of each install (deps/<set>/).
    const dir = join(import.meta.dirname, "release-deps");
    const manifest = (file: string) =>
      JSON.parse(readFileSync(join(dir, file), "utf8")) as { allowScripts?: Record<string, boolean> };
    expect(manifest("core/package.json").allowScripts).toEqual({
      "@ast-grep/lang-csharp": true,
      "@ast-grep/lang-go": true,
      "@ast-grep/lang-java": true,
      "@ast-grep/lang-python": true,
      "@ast-grep/lang-rust": true,
      "better-sqlite3": true,
    });
    expect(manifest("embed/package.json").allowScripts).toEqual({
      "onnxruntime-node": true,
      protobufjs: true,
    });
    expect(manifest("package.json").allowScripts).toEqual({
      ...manifest("core/package.json").allowScripts,
      ...manifest("embed/package.json").allowScripts,
    });
  });

  it("runs from a copy in the data dir: the MCP server for `codeplumb mcp`, the CLI otherwise", () => {
    const pkg = tmp();
    const data = tmp();
    const probe = (name: string) =>
      `console.log(JSON.stringify({ entry: "${name}", argv: process.argv.slice(2), root: process.env.CLAUDE_PLUGIN_ROOT, url: import.meta.url }));\n`;
    put(pkg, "dist/mcp.js", probe("mcp"));
    put(pkg, "dist/bootstrap.js", probe("bootstrap"));
    put(pkg, "bin/codeplumb", "#!/bin/sh\n", 0o755);
    put(pkg, "package.json", '{"type":"module","version":"1.2.3"}\n');
    put(pkg, "bin/codeplumb.js", readFileSync(join(import.meta.dirname, "npm/codeplumb.js"), "utf8"), 0o755);
    const env = {
      ...process.env,
      CLAUDE_PLUGIN_ROOT: "",
      CLAUDE_PLUGIN_DATA: "",
      PLUGIN_DATA: "",
      CODEPLUMB_DATA_DIR: data,
    };
    const run = (...args: string[]) =>
      JSON.parse(
        execFileSync(process.execPath, [join(pkg, "bin/codeplumb.js"), ...args], { encoding: "utf8", env }),
      );
    const mcp = run("mcp");
    const copies = readdirSync(join(data, "npm"));
    expect(copies).toEqual([expect.stringMatching(/^1\.2\.3-[0-9a-f]{12}$/)]);
    const root = join(data, "npm", copies[0] as string);
    const real = realpathSync(root); // tmpdir() is a symlink on macOS
    expect(mcp).toEqual({ entry: "mcp", argv: [], root, url: `file://${join(real, "dist/mcp.js")}` });
    expect(run("search", "x")).toMatchObject({ entry: "bootstrap", argv: ["search", "x"], root });
    expect(readdirSync(join(data, "npm"))).toEqual(copies); // reused, not copied again
    expect(statSync(join(root, "bin/codeplumb")).mode & 0o777).toBe(0o755);
    expect(readdirSync(pkg).sort()).toEqual(["bin", "dist", "package.json"]); // nothing written beside npm's copy
    put(pkg, "dist/cli.js", "// a new build\n");
    run("search", "x");
    expect(readdirSync(join(data, "npm"))).toHaveLength(2);
  });
});
