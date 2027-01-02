import fs from "node:fs";
import path from "node:path";
import { readToml } from "../lang/engine/config.js";
import type { PlanContext, Shard } from "./run.js";

const posix = (p: string): string => p.split(path.sep).join("/");

interface Manifest {
  /** Folder relative to the repo root (`"."` for the root). */
  dir: string;
  workspace: boolean;
  package: boolean;
  members: string[];
  exclude: string[];
}

function readManifest(root: string, dir: string): Manifest | null {
  let text: string;
  try {
    text = fs.readFileSync(path.join(root, dir === "." ? "" : dir, "Cargo.toml"), "utf8");
  } catch {
    return null;
  }
  const t = readToml(text);
  const top = t.keys.get("") ?? [];
  return {
    dir,
    workspace: top.includes("workspace"),
    package: top.includes("package"),
    members: t.values.get("workspace.members") ?? [],
    exclude: t.values.get("workspace.exclude") ?? [],
  };
}

/** One path segment pattern (`*` and `?`) as a regular expression. */
function segmentRegex(seg: string): RegExp {
  const body = seg
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]");
  return new RegExp(`^${body}$`);
}

/** Whether `rel` (a folder relative to the workspace root) matches the glob of a `members` or `exclude` entry. */
function globMatches(glob: string, rel: string): boolean {
  const pat = posix(path.normalize(glob)).replace(/\/$/, "").split("/");
  const parts = rel.split("/");
  const go = (i: number, j: number): boolean => {
    if (i === pat.length) return j === parts.length;
    if (pat[i] === "**") return go(i + 1, j) || (j < parts.length && go(i, j + 1));
    return j < parts.length && segmentRegex(pat[i] ?? "").test(parts[j] ?? "") && go(i + 1, j + 1);
  };
  return go(0, 0);
}

/** Whether the workspace `ws` has the folder `dir` as a member (`members` globs, minus `exclude`). */
function isMember(ws: Manifest, dir: string): boolean {
  if (dir === ws.dir) return false;
  const rel = ws.dir === "." ? dir : dir.startsWith(`${ws.dir}/`) ? dir.slice(ws.dir.length + 1) : null;
  if (rel === null) return false;
  return ws.members.some((g) => globMatches(g, rel)) && !ws.exclude.some((g) => globMatches(g, rel));
}

/** The folders from the file's own up to the repo root (`"."`), nearest first. */
function ancestors(file: string): string[] {
  const out: string[] = [];
  for (let d = posix(path.dirname(file)); ; d = posix(path.dirname(d))) {
    out.push(d === "" ? "." : d);
    if (d === "." || d === "" || d === "/") break;
  }
  return out;
}

const slug = (dir: string): string => {
  const s = dir
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return s === "" ? "root" : s;
};

/**
 * The rust-analyzer configuration a shard reads (`--config-path`): all Cargo features on, so a module behind a feature
 * the default set leaves off (`#[cfg(feature = "cookie")] mod cookie;`) is compiled and gets a document; and, for a
 * target pass, the target to analyze for (`cargo.target`). Written to the run's temporary folder, never into the tree.
 */
function writeConfig(c: PlanContext, target?: RustTarget): string {
  const file = path.join(c.tmpDir, target ? `rust-analyzer-${target.os}.json` : "rust-analyzer.json");
  fs.mkdirSync(c.tmpDir, { recursive: true });
  const cargo = target ? { features: "all", target: target.triple } : { features: "all" };
  fs.writeFileSync(file, `${JSON.stringify({ cargo })}\n`);
  return file;
}

export type RustOs = "linux" | "windows" | "macos";

/** A target rust-analyzer analyzes for besides the host's, and the `cfg` words true for it. */
interface RustTarget {
  os: RustOs;
  triple: string;
  /** Words of a `cfg` predicate that hold on this target (matched in a line that has `cfg(`, `cfg!(` or `cfg_attr(`). */
  words: RegExp[];
}

const UNIX = /\bunix\b/;
const TARGETS: readonly RustTarget[] = [
  { os: "linux", triple: "x86_64-unknown-linux-gnu", words: [UNIX, /target_os\s*=\s*"linux"/] },
  { os: "windows", triple: "x86_64-pc-windows-msvc", words: [/\bwindows\b/] },
  { os: "macos", triple: "aarch64-apple-darwin", words: [UNIX, /target_os\s*=\s*"macos"/] },
];

/** The operating system rust-analyzer analyzes for when no target is set: the host's. */
export function hostOs(): RustOs {
  return process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux";
}

const CFG_LINE = /\bcfg(?:_attr)?!?\s*\(/;

/**
 * The targets besides the host's whose `cfg` a file names (`#[cfg(windows)] mod windows;` on a macOS host): the
 * modules behind it are not compiled for the host, so they get no document without a pass for that target. A target
 * is named by a word true for it and false for the host; `unix` alone asks for Linux only.
 */
function namedTargets(text: string, host: RustOs): RustOs[] {
  const hostWords = TARGETS.find((t) => t.os === host)?.words ?? [];
  const lines = text.split("\n").filter((l) => CFG_LINE.test(l));
  if (lines.length === 0) return [];
  const out: RustOs[] = [];
  for (const t of TARGETS) {
    if (t.os === host) continue;
    const own = t.words.filter((w) => !hostWords.includes(w) && !(w === UNIX && t.os === "macos"));
    if (lines.some((l) => own.some((w) => w.test(l)))) out.push(t.os);
  }
  return out;
}

/**
 * The shards of rust-analyzer (spec section 11): one per Cargo root. A root is a `Cargo.toml` with a `[workspace]` table,
 * or one with `[package]` that no root's `members` (less `exclude`) holds. Manifests are the ones above an indexed
 * file, never under `target/`. One root at the repo root, or none found, is today's single shard (`main`). A root whose
 * files name the `cfg` of another operating system (see `namedTargets`) also gets a pass for it (`<id>-windows`,
 * `<id>-linux`, `<id>-macos`) after the host's, which stays authoritative for the files both passes index.
 */
export function planRust(c: PlanContext, host: RustOs = hostOs()): Shard[] {
  const dirs = new Set<string>();
  for (const f of c.files) {
    for (const d of ancestors(f)) {
      if (d.split("/").includes("target")) continue;
      dirs.add(d);
    }
  }
  const manifests = [...dirs]
    .sort()
    .map((d) => readManifest(c.root, d))
    .filter((m): m is Manifest => m !== null && (m.workspace || m.package));
  const workspaces = manifests.filter((m) => m.workspace);
  const roots = manifests.filter((m) => m.workspace || !workspaces.some((w) => isMember(w, m.dir)));

  const config = writeConfig(c);
  const argsFor =
    (id: string, configPath: string) =>
    (dir: string): string[] => ["scip", dir, "--output", c.out(id), "--config-path", configPath];
  // The files that name another target's cfg, by the root they belong to and the target.
  const rootDirs = roots.map((r) => r.dir);
  const ownRoot = (f: string): string => ancestors(f).find((d) => rootDirs.includes(d)) ?? ".";
  const named = new Map<string, Map<RustOs, number>>();
  for (const f of c.files) {
    let text: string;
    try {
      text = fs.readFileSync(path.join(c.root, f), "utf8");
    } catch {
      continue;
    }
    for (const os of namedTargets(text, host)) {
      const dir = ownRoot(f);
      const m = named.get(dir) ?? new Map<RustOs, number>();
      m.set(os, (m.get(os) ?? 0) + 1);
      named.set(dir, m);
    }
  }
  const targetPasses = (id: string, dir: string): Shard[] =>
    TARGETS.filter((t) => named.get(dir)?.has(t.os)).map((t) => ({
      id: `${id}-${t.os}`,
      cwd: c.root,
      args: argsFor(`${id}-${t.os}`, writeConfig(c, t))(dir),
      cargo: { dir, argsFor: argsFor(`${id}-${t.os}`, writeConfig(c, t)) },
      files: named.get(dir)?.get(t.os) ?? 0,
    }));

  if (roots.length === 0 || (roots.length === 1 && roots[0]?.dir === ".")) {
    return [
      {
        id: "main",
        cwd: c.root,
        args: argsFor("main", config)("."),
        cargo: { dir: ".", argsFor: argsFor("main", config) },
        files: c.files.length,
      },
      ...targetPasses("main", "."),
    ];
  }

  const used = new Set<string>();
  const ids = roots.map((r) => {
    let id = slug(r.dir);
    for (let n = 2; used.has(id); n++) id = `${slug(r.dir)}-${n}`;
    used.add(id);
    return id;
  });
  const counts = new Map<string, number>();
  for (const f of c.files) {
    const own = ancestors(f).find((d) => rootDirs.includes(d));
    if (own !== undefined) counts.set(own, (counts.get(own) ?? 0) + 1);
  }
  return roots.flatMap((r, i) => {
    const id = ids[i] ?? "main";
    return [
      {
        id,
        cwd: c.root,
        args: argsFor(id, config)(r.dir),
        cargo: { dir: r.dir, argsFor: argsFor(id, config) },
        files: counts.get(r.dir) ?? 0,
      },
      ...targetPasses(id, r.dir),
    ];
  });
}
