import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { openStore, resolvePaths, saveGroup } from "@codeplumb/core";
import { build } from "tsup";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

interface MaterializedFixture {
  dir: string;
  git: (args: string[]) => string;
  cleanup(): Promise<void>;
}
const helperPath = "../../../core/test/helpers/fixture.js";
const { materializeFixture } = (await import(/* @vite-ignore */ helperPath)) as {
  materializeFixture: (name: string, opts?: { fixedDates?: boolean }) => Promise<MaterializedFixture>;
};

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "../../../..");
const expected = (name: string): string => readFileSync(join(repoRoot, "fixtures", name), "utf8");
let bundleDir: string;
let cli: string;
const tmpDirs: string[] = [];
const fixtures: MaterializedFixture[] = [];

// Bundle the real CLI entry like duplicates.test.ts does, so the test runs the artifact users run.
beforeAll(async () => {
  bundleDir = mkdtempSync(join(tmpdir(), "codeplumb-health-bundle-"));
  mkdirSync(join(bundleDir, ".claude-plugin"));
  copyFileSync(
    join(repoRoot, "plugin/.claude-plugin/plugin.json"),
    join(bundleDir, ".claude-plugin/plugin.json"),
  );
  symlinkSync(join(repoRoot, "node_modules"), join(bundleDir, "node_modules"), "dir");
  // A stub `fetch` is loaded first in every run: the command must not need the network.
  writeFileSync(
    join(bundleDir, "no-network.mjs"),
    'globalThis.fetch = () => { throw new Error("health made a network call"); };\n',
  );
  await build({
    entry: { cli: join(repoRoot, "packages/cli/src/main.ts") },
    outDir: join(bundleDir, "dist"),
    format: ["esm"],
    platform: "node",
    target: "node22",
    external: [
      "better-sqlite3",
      "sqlite-vec",
      "oxc-parser",
      "oxc-resolver",
      "@huggingface/transformers",
      "onnxruntime-node",
    ],
    esbuildOptions(o) {
      o.alias = { "@codeplumb/core": join(repoRoot, "packages/core/src/index.ts") };
    },
    silent: true,
    dts: false,
    config: false,
  });
  cli = join(bundleDir, "dist/cli.js");
}, 60_000);

afterAll(async () => {
  rmSync(bundleDir, { recursive: true, force: true });
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
  for (const f of fixtures.splice(0)) await f.cleanup();
});

function freshData(): string {
  const d = mkdtempSync(join(tmpdir(), "codeplumb-health-data-"));
  tmpDirs.push(d);
  return d;
}

function run(cwd: string, data: string, args: string[]) {
  const r = spawnSync("node", ["--import", join(bundleDir, "no-network.mjs"), cli, ...args], {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, HOME: join(data, "home"), CLAUDE_PLUGIN_DATA: data },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

async function indexed(name: string) {
  const fx = await materializeFixture(name, { fixedDates: true });
  fixtures.push(fx);
  const data = freshData();
  expect(run(fx.dir, data, ["init"]).code).toBe(0);
  return { fx, data };
}

interface Snapshot {
  scopes: { kind: string; id: string }[];
}

describe("codeplumb health", () => {
  it("--json equals the committed file, twice in a row, and with no network", async () => {
    const { fx, data } = await indexed("pnpm-turbo");
    const a = run(fx.dir, data, ["health", "--json"]);
    const b = run(fx.dir, data, ["health", "--json"]);
    expect(a.err).toBe("");
    expect(a.code).toBe(0);
    expect(a.out).toBe(expected("pnpm-turbo.health.json"));
    expect(b.out).toBe(a.out);
    // init writes the reviewable .codeplumb/rules.json on purpose
    expect(fx.git(["status", "--porcelain", "--ignored"]).replace("?? .codeplumb/rules.json\n", "")).toBe("");
  });

  it("keeps descriptions and overviews when a schema bump rebuilds the index (#502)", async () => {
    const { fx, data } = await indexed("pnpm-turbo");
    const paths = resolvePaths(fx.dir, { HOME: join(data, "home"), CLAUDE_PLUGIN_DATA: data });
    const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
    store.db
      .prepare(
        "INSERT INTO descriptions(content_key, behavior, search_terms, name_fits, provenance, model, prompt_version, created_at) VALUES ('k:2', 'adds two numbers', '[]', 1, 'model', 'm', 'p', 't')",
      )
      .run();
    store.db
      .prepare(
        "INSERT INTO overviews(node_id, text, input_key, model, created_at) VALUES ('dir:src', 'text', 'ik', 'm', 't')",
      )
      .run();
    store.setMeta("schema_version", "1"); // the store of an older version
    store.close();
    const r = run(fx.dir, data, ["health"]);
    expect(r.code).toBe(0);
    expect(r.err).toMatch(/kept \d+ function descriptions, 1 overview/);
    const after = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
    try {
      expect(after.db.prepare("SELECT behavior FROM descriptions WHERE content_key = 'k:2'").get()).toEqual({
        behavior: "adds two numbers",
      });
      expect(after.db.prepare("SELECT text FROM overviews WHERE node_id = 'dir:src'").get()).toEqual({
        text: "text",
      });
    } finally {
      after.close();
    }
  });

  it("prints the header, one repo row, then workspace and group rows", async () => {
    const { fx, data } = await indexed("pnpm-turbo");
    const r = run(fx.dir, data, ["health"]);
    expect(r.code).toBe(0);
    const lines = r.out.trimEnd().split("\n");
    expect((lines[0] as string).split(/\s+/)).toEqual([
      "KIND",
      "ID",
      "FUNCTIONS",
      "DUP",
      "CROSS_OUT",
      "CROSS_IN",
      "HUBS",
      "MAX_FAN_IN",
      "LARGE",
      "MAX_LINES",
    ]);
    const kinds = lines.slice(1).map((l) => l.split(/\s+/)[0]);
    expect(kinds.filter((k) => k === "repo")).toHaveLength(1);
    expect(kinds[0]).toBe("repo");
    expect([...kinds]).toEqual(
      [...kinds].sort(
        (x, y) =>
          ["repo", "workspace", "group"].indexOf(x as string) -
          ["repo", "workspace", "group"].indexOf(y as string),
      ),
    );
    const repoRow = (lines[1] as string).split(/\s+/);
    expect(repoRow.slice(0, 2)).toEqual(["repo", "pnpm-turbo"]);
    expect(repoRow[3]).toBe("25.0%");
    expect(r.out).toBe(run(fx.dir, data, ["health"]).out);
  });

  it("--scope keeps only the rows of that kind", async () => {
    const { fx, data } = await indexed("pnpm-turbo");
    const r = run(fx.dir, data, ["health", "--scope", "workspace"]);
    expect(r.code).toBe(0);
    const rows = r.out.trimEnd().split("\n").slice(1);
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(row.startsWith("workspace ")).toBe(true);
    const j = JSON.parse(run(fx.dir, data, ["health", "--json", "--scope", "group"]).out) as Snapshot;
    expect(j.scopes.every((s) => s.kind === "group")).toBe(true);
  });

  it("rejects an unknown --scope", async () => {
    const { fx, data } = await indexed("pnpm-turbo");
    const r = run(fx.dir, data, ["health", "--scope", "team"]);
    expect(r.code).toBe(1);
    expect(r.out).toBe("");
    expect(r.err).toContain("--scope must be one of repo, workspace, group");
  });

  it("gives one group scope per saved group of the overlay-groups fixture", async () => {
    const { fx, data } = await indexed("overlay-groups");
    // groups.json is test data CodePlumb does not read: save both groups first.
    const groups = JSON.parse(
      readFileSync(join(repoRoot, "fixtures/overlay-groups/groups.json"), "utf8"),
    ) as {
      id: string;
    }[];
    const paths = resolvePaths(fx.dir, { HOME: join(data, "home"), CLAUDE_PLUGIN_DATA: data });
    const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
    try {
      for (const g of groups) saveGroup(store, g as Parameters<typeof saveGroup>[1]);
    } finally {
      store.close();
    }
    const a = run(fx.dir, data, ["health", "--json"]);
    expect(a.code).toBe(0);
    expect(a.out).toBe(expected("overlay-groups.health.json"));
    expect(run(fx.dir, data, ["health", "--json"]).out).toBe(a.out);
    const snap = JSON.parse(a.out) as Snapshot;
    expect(snap.scopes.filter((s) => s.kind === "group").map((s) => s.id)).toEqual(
      groups.map((g) => g.id).sort(),
    );
  });

  it("says so, in the text and in the JSON, when the rules file cannot be read and the default limit is used", async () => {
    const { fx, data } = await indexed("pnpm-turbo");
    const note =
      "CodePlumb: .codeplumb/rules.json cannot be read, so the default size limit of 600 lines is used.";
    const good = run(fx.dir, data, ["health"]);
    expect(good.out).not.toContain(note);
    expect(JSON.parse(run(fx.dir, data, ["health", "--json"]).out)).not.toHaveProperty("rules_unreadable");
    writeFileSync(join(fx.dir, ".codeplumb", "rules.json"), "{ not json");
    const text = run(fx.dir, data, ["health"]);
    expect(text.code).toBe(0);
    expect(text.out.trimEnd().split("\n").at(-1)).toBe(note);
    expect(text.out.split("\n").filter((l) => l.includes("cannot be read"))).toHaveLength(1);
    const json = JSON.parse(run(fx.dir, data, ["health", "--json"]).out) as { rules_unreadable?: boolean };
    expect(json.rules_unreadable).toBe(true);
    // A missing rules file is not an error: the default limit, no note.
    rmSync(join(fx.dir, ".codeplumb", "rules.json"));
    expect(run(fx.dir, data, ["health"]).out).not.toContain("cannot be read");
    expect(JSON.parse(run(fx.dir, data, ["health", "--json"]).out)).not.toHaveProperty("rules_unreadable");
  });

  it("--json has the two file-size numbers inside metrics and no local object", async () => {
    const { fx, data } = await indexed("pnpm-turbo");
    const json = JSON.parse(run(fx.dir, data, ["health", "--json"]).out) as {
      scopes: { metrics: Record<string, number>; local?: unknown }[];
    };
    expect(json.scopes.length).toBeGreaterThan(0);
    for (const sc of json.scopes) {
      expect(sc).not.toHaveProperty("local");
      expect(Object.keys(sc.metrics).slice(-2)).toEqual(["large_files", "max_file_lines"]);
    }
  });

  it("a scope with a file that has no recorded line count prints neither key and a dash", async () => {
    const { fx, data } = await indexed("pnpm-turbo");
    const paths = resolvePaths(fx.dir, { HOME: join(data, "home"), CLAUDE_PLUGIN_DATA: data });
    const store = openStore(paths.dbPath);
    try {
      store.db.prepare("UPDATE files SET lines = NULL WHERE path = 'apps/api/src/app.ts'").run();
    } finally {
      store.close();
    }
    const json = JSON.parse(run(fx.dir, data, ["health", "--json"]).out) as {
      scopes: { kind: string; metrics: Record<string, number> }[];
    };
    const repo = json.scopes.find((sc) => sc.kind === "repo");
    expect(repo?.metrics).not.toHaveProperty("large_files");
    expect(repo?.metrics).not.toHaveProperty("max_file_lines");
    expect(repo?.metrics).toHaveProperty("functions");
    const row = (run(fx.dir, data, ["health"]).out.split("\n")[1] as string).trim().split(/\s+/);
    expect(row.slice(-2)).toEqual(["-", "-"]);
  });
});
