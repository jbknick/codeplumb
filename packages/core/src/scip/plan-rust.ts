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
 * The shards of rust-analyzer (spec section 11): one per Cargo root. A root is a `Cargo.toml` with a `[workspace]` table,
 * or one with `[package]` that no root's `members` (less `exclude`) holds. Manifests are the ones above an indexed
 * file, never under `target/`. One root at the repo root, or none found, is today's single shard.
 */
export function planRust(c: PlanContext): Shard[] {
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

  if (roots.length === 0 || (roots.length === 1 && roots[0]?.dir === ".")) {
    return [
      { id: "main", cwd: c.root, args: ["scip", ".", "--output", c.out("main")], files: c.files.length },
    ];
  }

  const used = new Set<string>();
  const ids = roots.map((r) => {
    let id = slug(r.dir);
    for (let n = 2; used.has(id); n++) id = `${slug(r.dir)}-${n}`;
    used.add(id);
    return id;
  });
  const rootDirs = roots.map((r) => r.dir);
  const counts = new Map<string, number>();
  for (const f of c.files) {
    const own = ancestors(f).find((d) => rootDirs.includes(d));
    if (own !== undefined) counts.set(own, (counts.get(own) ?? 0) + 1);
  }
  return roots.map((r, i) => {
    const id = ids[i] ?? "main";
    return {
      id,
      cwd: c.root,
      args: ["scip", r.dir, "--output", c.out(id)],
      files: counts.get(r.dir) ?? 0,
    };
  });
}
