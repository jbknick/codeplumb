import fs, { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../config/index.js";
import { type CodePlumbPaths, resolvePaths } from "../paths/index.js";
import { detectWorkspaces } from "../workspace/index.js";
import { discoverFiles, isIndexable, isSensitive, SENSITIVE_PATTERNS } from "./index.js";

// The helper lives outside tsconfig rootDir (src), so load it dynamically by path.
interface MaterializedFixture {
  dir: string;
  git: (args: string[]) => string;
  cleanup(): Promise<void>;
}
const helperPath = "../../test/helpers/fixture.js";
const { materializeFixture } = (await import(/* @vite-ignore */ helperPath)) as {
  materializeFixture: (name: string) => Promise<MaterializedFixture>;
};

const fixtures: MaterializedFixture[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const f of fixtures.splice(0)) await f.cleanup();
});

async function setup(name: "single-pkg" | "pnpm-turbo" | "nx") {
  const fx = await materializeFixture(name);
  fixtures.push(fx);
  const env = { HOME: join(fx.dir, ".home-none"), CLAUDE_PLUGIN_DATA: join(fx.dir, ".data-none") };
  const paths: CodePlumbPaths = resolvePaths(fx.dir, env);
  const config = loadConfig(paths);
  const ws = detectWorkspaces(paths.root, config, paths.repo);
  const write = (rel: string, content = "export const x = 1;\n") => {
    mkdirSync(dirname(join(fx.dir, rel)), { recursive: true });
    writeFileSync(join(fx.dir, rel), content);
  };
  return { fx, paths, config, ws, write };
}

describe("discoverFiles", () => {
  it("pnpm-turbo excludes generated, worktree, d.ts and dist files", async () => {
    const { fx, paths, config, ws, write } = await setup("pnpm-turbo");
    write("apps/web/src/types.d.ts");
    write("packages/ui/dist/index.ts");
    fx.git(["add", "-A", "-f"]);
    const files = discoverFiles(paths, config, ws).map((f) => f.path);
    expect(files).toContain("apps/web/src/routes/index.tsx");
    expect(files).not.toContain("apps/web/src/routeTree.gen.ts");
    expect(files.some((f) => f.startsWith(".claude/worktrees/"))).toBe(false);
    expect(files.some((f) => f.endsWith(".d.ts"))).toBe(false);
    expect(files.some((f) => f.split("/").includes("dist"))).toBe(false);
    expect(files).toEqual([...files].sort());
  });

  it("single-pkg drops secrets and generated files and attaches workspace ids", async () => {
    const { paths, config, ws } = await setup("single-pkg");
    const found = discoverFiles(paths, config, ws);
    const files = found.map((f) => f.path);
    expect(files).toContain("src/greet.ts");
    expect(files).toContain("src/secrets.ts");
    expect(files).not.toContain("src/gen/api.gen.ts");
    for (const f of found) {
      expect(f.workspaceId).toBe(ws[0]?.id);
      expect(f.size).toBeGreaterThan(0);
      expect(f.mtimeMs).toBeGreaterThan(0);
    }
  });

  it("never opens or reads .env or other sensitive files", async () => {
    const { paths, config, ws } = await setup("single-pkg");
    const touched: string[] = [];
    const target = fs as unknown as Record<string, (...a: unknown[]) => unknown>;
    for (const fn of ["readFileSync", "openSync", "createReadStream", "readFile", "open"]) {
      const orig = target[fn];
      vi.spyOn(target as { [k: string]: (...a: unknown[]) => unknown }, fn).mockImplementation(
        (p: unknown, ...rest: unknown[]) => {
          touched.push(String(p));
          return orig?.(p, ...rest);
        },
      );
    }
    discoverFiles(paths, config, ws);
    expect(touched.filter((p) => /\.env|secrets\.json/.test(p))).toEqual([]);
    // Only the head of a source file is read (minified and generated-header signals), never a sensitive file.
    expect(touched.filter((p) => !/\.(ts|tsx|mts|cts)$/.test(p))).toEqual([]);
  });

  it("includes untracked files, omits git-ignored ones", async () => {
    const { fx, paths, config, ws, write } = await setup("single-pkg");
    write("src/brand-new.ts");
    write("ignored/thing.ts");
    writeFileSync(join(fx.dir, ".gitignore"), "ignored/\n", { flag: "a" });
    const files = discoverFiles(paths, config, ws).map((f) => f.path);
    expect(files).toContain("src/brand-new.ts");
    expect(files).not.toContain("ignored/thing.ts");
  });

  it("drops nested git directories, user excludes and files over 1 MB", async () => {
    const { fx, paths, config, ws, write } = await setup("single-pkg");
    write("vendor/lib/index.ts");
    mkdirSync(join(fx.dir, "vendor/lib/.git"), { recursive: true });
    write("src/skipme/a.ts");
    write("src/huge.ts", `export const s = "${"a".repeat(1024 * 1024 + 10)}";\n`);
    const cfg = { ...config, exclude: ["src/skipme/**"] };
    const files = discoverFiles(paths, cfg, ws).map((f) => f.path);
    expect(files).not.toContain("vendor/lib/index.ts");
    expect(files).not.toContain("src/skipme/a.ts");
    expect(files).not.toContain("src/huge.ts");
    expect(files).toContain("src/greet.ts");
  });

  it("isIndexable agrees with discoverFiles on every fixture path", async () => {
    for (const name of ["single-pkg", "pnpm-turbo", "nx"] as const) {
      const { fx, paths, config, ws } = await setup(name);
      writeFileSync(join(fx.dir, "untracked-new.ts"), "export const u = 1;\n");
      writeFileSync(join(fx.dir, "secrets-untracked.ts"), "export const u = 1;\n");
      writeFileSync(join(fx.dir, "secrets-untracked.json"), "{}\n");
      const found = new Set(discoverFiles(paths, config, ws).map((f) => f.path));
      expect(found.has("untracked-new.ts")).toBe(true);
      expect(found.has("secrets-untracked.ts")).toBe(true);
      expect(found.has("secrets-untracked.json")).toBe(false);
      const all = fx
        .git(["ls-files", "-z", "--cached", "--others", "--exclude-standard"])
        .split("\0")
        .filter(Boolean);
      expect(all.length).toBeGreaterThan(0);
      for (const p of all) expect(isIndexable(p, config), `${name}:${p}`).toBe(found.has(p));
    }
  });
});

describe("discoverFiles hardening", () => {
  it("rejects files under a symlinked parent directory that points outside the repo", async () => {
    const { fx, paths, config, ws, write } = await setup("single-pkg");
    const outside = mkdtempSync(join(tmpdir(), "codeplumb-outside-"));
    writeFileSync(join(outside, "x.ts"), "export const leaked = 1;\n");
    write("lib/x.ts");
    fx.git(["add", "lib/x.ts"]);
    fs.rmSync(join(fx.dir, "lib"), { recursive: true });
    symlinkSync(outside, join(fx.dir, "lib"));
    try {
      const files = discoverFiles(paths, config, ws).map((f) => f.path);
      expect(files).not.toContain("lib/x.ts");
      expect(files).toContain("src/greet.ts");
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("handles filenames containing a newline", async () => {
    const { paths, config, ws, write } = await setup("single-pkg");
    const name = "src/line\nbreak.ts";
    write(name);
    const files = discoverFiles(paths, config, ws).map((f) => f.path);
    expect(files).toContain(name);
    expect(isIndexable(name, config)).toBe(true);
  });
});

describe("isSensitive / isIndexable", () => {
  it("matches sensitive names case-insensitively", () => {
    for (const p of [
      "src/Secrets.json",
      "SECRETS.yaml",
      "Credentials.yml",
      ".ENV.ts",
      "ID_RSA.ts",
      "X.PEM",
      "a/.Env.Local",
    ])
      expect(isSensitive(p), p).toBe(true);
    for (const p of ["src/Secrets.ts", "SECRETS.ts", "Credentials.ts"]) expect(isSensitive(p), p).toBe(false);
  });

  it("rejects escaping, absolute and drive-letter paths and normalizes dot segments", async () => {
    const { config } = await setup("single-pkg");
    for (const p of [
      "a/../../x.ts",
      "src/../../../etc/x.ts",
      "C:/x.ts",
      "C:\\x.ts",
      "/abs/x.ts",
      "\\abs\\x.ts",
      "../x.ts",
    ])
      expect(isIndexable(p, config), p).toBe(false);
    expect(isIndexable("src/../lib/x.ts", config)).toBe(true);
    expect(isIndexable("src/../.env", config)).toBe(false);
    expect(isIndexable("src/../node_modules/x.ts", config)).toBe(false);
  });

  it("flags sensitive paths by basename and full path", () => {
    const yes = [
      ".env",
      ".env.local",
      "apps/web/.env.production",
      "certs/server.pem",
      "a/b/tls.key",
      "x/cert.p12",
      "id_rsa",
      "id_rsa.pub",
      ".npmrc",
      "config/credentials.json",
      "config/secrets.yaml",
      "credentials",
      "infra/prod.tfvars",
      "config/secrets/prod.yml",
    ];
    for (const p of yes) expect(isSensitive(p), p).toBe(true);
    for (const p of [
      "src/main.ts",
      "src/environment.ts",
      "src/keyboard.ts",
      "server/src/services/secrets.ts",
      "server/src/routes/secrets.ts",
      "src/secrets/provider.ts",
      "src/credentials.ts",
      "pkg/credentials.go",
      "credentials_manager.py",
    ])
      expect(isSensitive(p), p).toBe(false);
    expect(SENSITIVE_PATTERNS).toContain(".env*");
  });

  it("applies extensions, built-ins and user excludes", async () => {
    const { config } = await setup("single-pkg");
    expect(isIndexable("src/a.ts", config)).toBe(true);
    expect(isIndexable("src/a.tsx", config)).toBe(true);
    expect(isIndexable("src/a.mts", config)).toBe(true);
    expect(isIndexable("src/a.cts", config)).toBe(true);
    expect(isIndexable("src/a.js", config)).toBe(true);
    for (const p of ["src/a.jsx", "src/a.mjs", "src/a.cjs"]) expect(isIndexable(p, config), p).toBe(true);
    expect(isIndexable("src/a.d.ts", config)).toBe(false);
    expect(isIndexable("node_modules/x/index.ts", config)).toBe(false);
    expect(isIndexable("packages/a/dist/index.ts", config)).toBe(false);
    expect(isIndexable(".claude/worktrees/w/src/a.ts", config)).toBe(false);
    expect(isIndexable("src/secrets.ts", config)).toBe(true);
    expect(isIndexable("src/a.ts", { ...config, exclude: ["src/**"] })).toBe(false);
    expect(isIndexable("../outside.ts", config)).toBe(false);
  });
});
